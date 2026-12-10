import { ContinuityError } from "../errors.js";
import { isE164 } from "../phone.js";
import type { Method, Provider, ProviderCheckRequest, ProviderStartRequest, ProviderStartResult } from "../types.js";
import { makeHttpClient, providerError, redact } from "./http.js";

/**
 * Vonage Verify v2 adapter. STATUS: contract- and conformance-tested; live test pending. Pre-release.
 *
 * Official docs used (checked 2026-12-09):
 *  - API reference (endpoints, JSON bodies, Basic auth): https://developer.vonage.com/en/api/verify.v2
 *  - Error format (RFC 7807 problem+json, `type` ends in the error code) and the generic and Verify error codes:
 *    https://developer.vonage.com/en/api-errors
 *
 * Calls (HTTP Basic auth with the API key and secret, JSON bodies):
 *  - start: POST https://api.nexmo.com/v2/verify   { brand, code_length, workflow: [{ channel: "sms", to }] }
 *           answers { request_id }; the request id is stored as `ref`.
 *  - check: POST https://api.nexmo.com/v2/verify/{request_id}   { code }   answers { status: "completed" }
 *
 * Vonage generates, sends and checks the code. The workflow has the single `sms` channel, so there is
 * no voice or other fallback and no second automatic send. The adapter has no `sendNotice`, no SIM lookup
 * and no webhook. Silent Authentication, WhatsApp and voice workflows are not used by this adapter.
 * Vonage allows one in-flight verification per number: a second start returns `concurrent`
 * (mapped to RATE_LIMITED).
 */

export const VONAGE_VERIFY_BASE_URL = "https://api.nexmo.com/v2/verify";

export interface VonageVerifyConfig {
  /** Vonage API key (from the Vonage dashboard). */
  apiKey: string;
  /** Vonage API secret. Never logged or put in an error. */
  apiSecret: string;
  /** Brand shown in the message, 1-18 characters, none of / { } : $. Default "Continuity". */
  brand?: string;
  /** Code length 4-10. Default 6. */
  codeLength?: number;
  /** Message language such as "en-us". Default: Vonage's default. */
  locale?: string;
  /** E.164 prefixes covered. Default: worldwide (Vonage decides what it can reach). */
  prefixes?: string[];
  /** Per-method cost in USD for least-cost routing. */
  cost?: Partial<Record<Method, number>>;
  /** Retries after the first try. Default 1. A send (`start`) is retried only if it never reached the vendor (connection refused, host not found, DNS failure, network unreachable) or on HTTP 429, never after a timeout, a reset or a 5xx. */
  maxRetries?: number;
  /** Per-request timeout. Default 10 000 ms. */
  timeoutMs?: number;
  /** Base backoff between tries (doubles each retry). Default 250 ms. */
  retryBackoffMs?: number;
  /** Test seam. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

export interface VonageVerifyProvider extends Provider {
  readonly name: "vonage-verify";
}

const NAME = "vonage-verify";
const REQUEST_ID = /^[0-9a-fA-F-]{8,64}$/;

/** The error code of a Vonage problem+json body: the part of `type` after "#" (or its last path segment). */
function problem(body: unknown): { code?: string; title?: string; detail?: string; params?: string } {
  if (!body || typeof body !== "object") return {};
  const b = body as { type?: unknown; title?: unknown; detail?: unknown; invalid_parameters?: unknown };
  const out: { code?: string; title?: string; detail?: string; params?: string } = {};
  // Some Vonage problem bodies list the offending fields; only their names are read, never their values.
  if (Array.isArray(b.invalid_parameters)) {
    out.params = b.invalid_parameters
      .map((p) => (p && typeof (p as { name?: unknown }).name === "string" ? (p as { name: string }).name : ""))
      .join(" ")
      .slice(0, 200);
  }
  if (typeof b.type === "string") {
    const m = /[#/]([A-Za-z0-9:_-]+)\/?$/.exec(b.type);
    if (m) out.code = m[1]!.toLowerCase();
  }
  if (typeof b.title === "string") out.title = redact(b.title, 120);
  if (typeof b.detail === "string") out.detail = redact(b.detail, 160);
  return out;
}

const AUTH_CODES = new Set([
  "unauthorized",
  "forbidden",
  "invalid-api-key",
  "unprovisioned",
  "account-suspended",
  "invalid-signature",
  "invalid-ip",
  "jwt-expired",
  "jwt-revoked",
  "multiple-auth-methods",
]);

/** Throws the library error for a failed Vonage response. */
function throwFor(status: number, body: unknown): never {
  const { code, title, detail, params } = problem(body);
  if (status === 401 || (code && AUTH_CODES.has(code))) {
    throw providerError(NAME, "PROVIDER_ERROR", `authentication or permission failed${code ? ` (${code})` : ""}; check the API key and secret and that Verify is enabled`);
  }
  if (code === "low-balance") throw providerError(NAME, "PROVIDER_ERROR", "the Vonage account balance is too low (low-balance)");
  if (code === "throttled" || status === 429) throw providerError(NAME, "RATE_LIMITED", "Vonage rate-limited the request (throttled)");
  if (code === "concurrent" || status === 409) {
    // One in-flight verification per number: the earlier one must expire or finish first.
    throw providerError(NAME, "RATE_LIMITED", "a verification to this number is already in progress (concurrent)", 60);
  }
  if (code === "expired") throw providerError(NAME, "TOO_MANY_ATTEMPTS", "too many wrong codes; the verification is closed (expired)");
  if (code === "invalid-params" || status === 422) {
    // The `to` number is the only caller-controlled input that Vonage can refuse; other bad parameters are config errors.
    if (/\bto\b|number|msisdn|phone/i.test(`${title ?? ""} ${detail ?? ""} ${params ?? ""}`)) {
      throw providerError(NAME, "INVALID_PHONE", `Vonage rejected the number (${code ?? "invalid-params"})`);
    }
    throw providerError(NAME, "PROVIDER_ERROR", `Vonage rejected a parameter (${code ?? `HTTP ${status}`})${detail ? `: ${detail}` : ""}`);
  }
  const label = code ? `Vonage error ${code}` : `Vonage answered HTTP ${status}`;
  throw providerError(NAME, "PROVIDER_ERROR", title ? `${label}: ${title}` : label);
}

export function vonageVerify(cfg: VonageVerifyConfig): VonageVerifyProvider {
  const bad = (m: string) => providerError(NAME, "INVALID_CONFIG", m);
  if (!cfg || typeof cfg !== "object") throw bad("config is required");
  if (typeof cfg.apiKey !== "string" || !/^[A-Za-z0-9]{4,32}$/.test(cfg.apiKey)) throw bad("apiKey must be your Vonage API key (letters and digits)");
  if (typeof cfg.apiSecret !== "string" || !cfg.apiSecret.trim()) throw bad("apiSecret is required");
  const brand = cfg.brand ?? "Continuity";
  if (typeof brand !== "string" || brand.length < 1 || brand.length > 18 || !/^[^/{}:$]*$/.test(brand)) {
    throw bad("brand must be 1-18 characters and must not contain / { } : $");
  }
  const codeLength = cfg.codeLength ?? 6;
  if (!Number.isInteger(codeLength) || codeLength < 4 || codeLength > 10) throw bad("codeLength must be an integer from 4 to 10");
  if (cfg.locale !== undefined && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(cfg.locale)) throw bad("locale must look like en-us");
  const maxRetries = cfg.maxRetries ?? 1;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) throw bad("maxRetries must be an integer from 0 to 5");

  const request = makeHttpClient({
    provider: NAME,
    label: "Vonage",
    authorization: `Basic ${Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString("base64")}`,
    fetch: cfg.fetch,
    sleep: cfg.sleep,
    timeoutMs: cfg.timeoutMs,
    maxRetries,
    backoffMs: cfg.retryBackoffMs,
  });

  return {
    name: NAME,
    methods: ["sms_code"],
    ...(cfg.prefixes ? { prefixes: cfg.prefixes } : {}),
    ...(cfg.cost ? { cost: cfg.cost } : {}),

    async start(req: ProviderStartRequest): Promise<ProviderStartResult> {
      if (!isE164(req.phone)) throw providerError(NAME, "INVALID_PHONE", "phone must be E.164");
      if (req.method !== "sms_code") throw providerError(NAME, "PROVIDER_ERROR", `method ${req.method} is not supported by this adapter`);
      const r = await request({
        method: "POST",
        url: VONAGE_VERIFY_BASE_URL,
        json: {
          brand,
          code_length: codeLength,
          ...(cfg.locale ? { locale: cfg.locale } : {}),
          // Vonage wants the number without a leading "+".
          workflow: [{ channel: "sms", to: req.phone.slice(1) }],
        },
        // Sends an SMS: never retried after it may have reached Vonage.
        retry: "send",
      });
      if (!r.ok) throwFor(r.status, r.body);
      const id = (r.body as { request_id?: unknown } | undefined)?.request_id;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) throw providerError(NAME, "PROVIDER_ERROR", "unexpected response: no request_id");
      return { ref: id, codeLength };
    },

    async check(req: ProviderCheckRequest): Promise<{ ok: boolean }> {
      if (req.method !== "sms_code" || typeof req.code !== "string" || !req.ref || !REQUEST_ID.test(req.ref)) return { ok: false };
      const code = req.code.replace(/\s+/g, "");
      if (!/^\d{4,10}$/.test(code)) return { ok: false };
      // A lost response is not retried (the code may already be accepted); only a 429 is.
      const r = await request({
        method: "POST",
        url: `${VONAGE_VERIFY_BASE_URL}/${encodeURIComponent(req.ref)}`,
        json: { code },
        retry: "rate_limit_only",
      });
      if (r.ok) return { ok: (r.body as { status?: unknown } | undefined)?.status === "completed" };
      const { code: pc } = problem(r.body);
      // Wrong code, or the request is unknown / finished: a plain "no", the router counts the attempt.
      if (pc === "invalid-code" || pc === "request-not-found" || pc === "not-found" || pc === "invalid-id" || r.status === 404) return { ok: false };
      throwFor(r.status, r.body);
    },
  };
}
