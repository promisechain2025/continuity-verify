import { isE164 } from "../phone.js";
import type { Method, Provider, ProviderCheckRequest, ProviderStartRequest, ProviderStartResult } from "../types.js";
import { makeHttpClient, providerError, redact } from "./http.js";

/**
 * Sinch Verification (SMS) adapter. STATUS: live-verified (2026-12-09), end to end through the router. Pre-release.
 *
 * Official docs used (checked 2026-12-09):
 *  - Verification API reference (start, report by id, statuses, auth methods): https://developers.sinch.com/docs/verification/api-reference/verification
 *  - Start a verification: https://developers.sinch.com/docs/verification/api-reference/verification/tag/Verifications/
 *  - Report a verification with ID: https://developers.sinch.com/docs/verification/api-reference/verification/verifications-report/reportverificationbyid
 *  - Machine-readable spec with the error codes (4xxxx/5xxxx): https://developers.sinch.com/_bundle/docs/verification/api-reference/verification.json?download
 *  - Result and reason codes: https://support.sinch.com/hc/en-us/articles/56257335304851-Verification-Result-and-Reason-Codes
 *
 * Calls (host https://verification.api.sinch.com, HTTP Basic auth with the application key and secret):
 *  - start: POST /verification/v1/verifications   { identity: { type: "number", endpoint }, method: "sms", smsOptions: { expiry } }
 *           answers { id }; the verification id is stored as `ref`. `expiry` defaults to "00:10:00".
 *           The answer's `_links` may point to a regional host (for example dc-euc1-std.verification.api.sinch.com);
 *           the global host worked for the report in the live test (2026-12-09), so the links are not followed.
 *  - check: PUT  /verification/v1/verifications/id/{id}   { method: "sms", sms: { code } }
 *           answers { status: "SUCCESSFUL" | "FAIL" | "PENDING" | ... }
 *
 * Authentication: Basic only. Sinch calls Basic "recommended for prototyping" and application-signed
 * requests "recommended for production"; signed requests are NOT implemented here, and if your Sinch
 * app's minimum auth level is set to signed requests, this adapter will be refused (mapped to PROVIDER_ERROR).
 * Sinch generates, sends and checks the code. No `sendNotice`, no SIM lookup, no callbacks.
 *
 * A wrong code (error 40003) is { ok: false } and the verification stays open: Sinch's docs call a wrong code an
 * expected result, not a failure of the verification, and leave the attempt limit to the app (the router's
 * maxAttempts). A FAIL, DENIED or ABORTED status is terminal at Sinch (attempts used up, expired or cancelled), so it
 * throws TOO_MANY_ATTEMPTS, as Vonage's "expired" does: the router closes the verification and stops calling Sinch.
 * Live-tested 2026-12-14 (US number, 10-minute expiry): a wrong code got HTTP 400 / 40003 and the status stayed PENDING;
 * the right code about 8 minutes after start got SUCCESSFUL. (0.4.0 said one wrong code ends a Sinch verification; the
 * FAILs behind that came from Sinch's old default expiry of about 20 seconds.)
 */

export const SINCH_VERIFICATION_BASE_URL = "https://verification.api.sinch.com/verification/v1";

/** Default code validity sent as `smsOptions.expiry`. */
export const SINCH_DEFAULT_EXPIRY = "00:10:00";
const MIN_EXPIRY_SECONDS = 30;
const MAX_EXPIRY_SECONDS = 60 * 60;

const pad = (n: number) => String(n).padStart(2, "0");

/** Turns `expiry` (HH:MM:SS string or whole minutes) into a validated HH:MM:SS string. */
function normaliseExpiry(v: string | number | undefined, bad: (m: string) => Error): string {
  if (v === undefined) return SINCH_DEFAULT_EXPIRY;
  let seconds: number;
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw bad("expiry as a number must be a whole number of minutes");
    seconds = v * 60;
  } else if (typeof v === "string" && /^\d{2}:\d{2}:\d{2}$/.test(v)) {
    const [h, m, sec] = v.split(":").map(Number) as [number, number, number];
    if (m > 59 || sec > 59) throw bad("expiry must be HH:MM:SS with minutes and seconds below 60");
    seconds = h * 3600 + m * 60 + sec;
  } else {
    throw bad('expiry must be "HH:MM:SS" or a whole number of minutes');
  }
  if (seconds < MIN_EXPIRY_SECONDS || seconds > MAX_EXPIRY_SECONDS) {
    throw bad("expiry must be between 30 seconds and 1 hour");
  }
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

export interface SinchVerificationConfig {
  /** Sinch Verification application key. */
  applicationKey: string;
  /** Sinch Verification application secret. Never logged or put in an error. */
  applicationSecret: string;
  /**
   * How long the SMS code stays valid, sent as `smsOptions.expiry`. A string `HH:MM:SS`, or a whole
   * number of minutes. Default 10 minutes (`"00:10:00"`). Allowed: 30 seconds to 1 hour.
   * Always sent: without it Sinch used its own very short default in a live test (2026-12-09), and the
   * code was marked "Expired" about 20 seconds after start.
   */
  expiry?: string | number;
  /**
   * Digits in the SMS code, reported as `next.length` of `{ type: "enter_code" }`. Default 4
   * (Sinch's default SMS code, 4 digits in the live test of 2026-12-09). Set it if your Sinch app sends another length.
   */
  codeLength?: number;
  /** SMS language for the `Accept-Language` header, such as "en-US". Default: the app's default. */
  locale?: string;
  /** E.164 prefixes covered. Default: worldwide (Sinch decides what it can reach). */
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

export interface SinchVerificationProvider extends Provider {
  readonly name: "sinch-verification";
}

const NAME = "sinch-verification";
const VERIFICATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

function sinchError(body: unknown): { code?: number; message?: string } {
  if (!body || typeof body !== "object") return {};
  const b = body as { errorCode?: unknown; message?: unknown };
  const out: { code?: number; message?: string } = {};
  if (typeof b.errorCode === "number") out.code = b.errorCode;
  if (typeof b.message === "string") out.message = redact(b.message, 160);
  return out;
}

/** Throws the library error for a failed Sinch response (error codes from the OpenAPI spec). */
function throwFor(status: number, body: unknown): never {
  const { code, message } = sinchError(body);
  if (status === 401 || (code !== undefined && code >= 40100 && code < 40200)) {
    throw providerError(NAME, "PROVIDER_ERROR", `authentication failed${code ? ` (${code})` : ""}; check the application key and secret and the app's minimum authentication level`);
  }
  switch (code) {
    case 40001: // number invalid (for example "too short"), or the method is not enabled for the number
    case 40002:
    case 40005: // missing leading plus
    case 40300: // identity is blacklisted
    case 42201: // no route to destination
      throw providerError(NAME, "INVALID_PHONE", `Sinch refused the number (${code})`);
    case 40200:
      throw providerError(NAME, "PROVIDER_ERROR", "the Sinch account has not enough credit (40200)");
    case 42900:
    case 42901: // cannot initiate verification to the same number too quickly
      throw providerError(NAME, "RATE_LIMITED", `Sinch limited this request (${code})`);
    default:
  }
  if (status === 429) throw providerError(NAME, "RATE_LIMITED", "Sinch rate-limited the request");
  const label = code !== undefined ? `Sinch error ${code}` : `Sinch answered HTTP ${status}`;
  throw providerError(NAME, "PROVIDER_ERROR", message ? `${label}: ${message}` : label);
}

export function sinchVerification(cfg: SinchVerificationConfig): SinchVerificationProvider {
  const bad = (m: string) => providerError(NAME, "INVALID_CONFIG", m);
  if (!cfg || typeof cfg !== "object") throw bad("config is required");
  if (typeof cfg.applicationKey !== "string" || !cfg.applicationKey.trim() || /[:\s]/.test(cfg.applicationKey)) {
    throw bad("applicationKey is required (the Sinch Verification application key)");
  }
  if (typeof cfg.applicationSecret !== "string" || !cfg.applicationSecret.trim()) throw bad("applicationSecret is required");
  if (cfg.locale !== undefined && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(cfg.locale)) throw bad("locale must look like en-US");
  const expiry = normaliseExpiry(cfg.expiry, bad);
  const codeLength = cfg.codeLength ?? 4;
  if (!Number.isInteger(codeLength) || codeLength < 4 || codeLength > 10) throw bad("codeLength must be an integer from 4 to 10");
  const maxRetries = cfg.maxRetries ?? 1;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) throw bad("maxRetries must be an integer from 0 to 5");

  const request = makeHttpClient({
    provider: NAME,
    label: "Sinch",
    authorization: `Basic ${Buffer.from(`${cfg.applicationKey}:${cfg.applicationSecret}`).toString("base64")}`,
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
        url: `${SINCH_VERIFICATION_BASE_URL}/verifications`,
        json: { identity: { type: "number", endpoint: req.phone }, method: "sms", smsOptions: { expiry } },
        ...(cfg.locale ? { headers: { "Accept-Language": cfg.locale } } : {}),
        // Sends an SMS: never retried after it may have reached Sinch.
        retry: "send",
        // 42901 is a per-number velocity limit: a retry 250 ms later can't lift it.
        isFinal: (status, body) => status === 429 && sinchError(body).code === 42901,
      });
      if (!r.ok) throwFor(r.status, r.body);
      const id = (r.body as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string" || !VERIFICATION_ID.test(id)) throw providerError(NAME, "PROVIDER_ERROR", "unexpected response: no verification id");
      return { ref: id, codeLength };
    },

    async check(req: ProviderCheckRequest): Promise<{ ok: boolean }> {
      if (req.method !== "sms_code" || typeof req.code !== "string" || !req.ref || !VERIFICATION_ID.test(req.ref)) return { ok: false };
      const code = req.code.replace(/\s+/g, "");
      if (!/^\d{4,10}$/.test(code)) return { ok: false };
      // A lost response is not retried (the code may already be accepted); only a 429 is.
      const r = await request({
        method: "PUT",
        url: `${SINCH_VERIFICATION_BASE_URL}/verifications/id/${encodeURIComponent(req.ref)}`,
        json: { method: "sms", sms: { code } },
        retry: "rate_limit_only",
      });
      if (r.ok) {
        const status = (r.body as { status?: unknown } | undefined)?.status;
        if (status === "ERROR") throw providerError(NAME, "PROVIDER_ERROR", "Sinch could not complete the verification (ERROR)");
        // FAIL, DENIED and ABORTED are terminal at Sinch: no later code can pass.
        if (status === "FAIL" || status === "DENIED" || status === "ABORTED") {
          throw providerError(
            NAME,
            "TOO_MANY_ATTEMPTS",
            `Sinch ended this verification (${status}: attempts used up, expired or cancelled); start a new one`,
          );
        }
        // PENDING (or anything unknown) is "not verified" and still open.
        return { ok: status === "SUCCESSFUL" };
      }
      const { code: ec } = sinchError(r.body);
      // 40003 "Invalid identity or code" is a wrong code; 40400 means the verification is unknown or finished.
      if (ec === 40003 || ec === 40400 || r.status === 404) return { ok: false };
      throwFor(r.status, r.body);
    },
  };
}
