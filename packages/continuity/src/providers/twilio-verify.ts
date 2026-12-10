import { ContinuityError } from "../errors.js";
import { isE164 } from "../phone.js";
import { redact, retryNetworkError, retryStatus, type RetryMode } from "./http.js";
import type {
  Method,
  Provider,
  ProviderCheckRequest,
  ProviderStartRequest,
  ProviderStartResult,
} from "../types.js";

/**
 * Twilio Verify adapter. STATUS: live-verified once (2026-12-08: one real SMS to the maintainer's
 * phone through a Twilio trial account, check returned verified=true); everything else is mock-tested.
 * Pre-release.
 *
 * Official docs: https://www.twilio.com/docs/verify/api (Verification: .../verification, VerificationCheck: .../verification-check,
 * errors: https://www.twilio.com/docs/api/errors).
 *
 * Uses the public Verify v2 REST API with `fetch` and HTTP basic auth only (no SDK):
 *  - start: POST /v2/Services/{ServiceSid}/Verifications   (To, Channel=sms)
 *  - check: POST /v2/Services/{ServiceSid}/VerificationCheck (VerificationSid, Code)
 *  - services: POST/GET /v2/Services (helpers below)
 *
 * Twilio generates, sends, stores and checks the code, so this adapter keeps no code
 * state of its own. It cannot send the free-text "reply NO" notice (Verify only sends
 * its own template), so it has no `sendNotice`; the router then sends no notice.
 *
 * A Twilio trial account can send only to numbers verified in the Twilio console. Sending
 * to another number fails and is reported as `INVALID_PHONE`.
 */

export const TWILIO_VERIFY_BASE_URL = "https://verify.twilio.com/v2";

export interface TwilioVerifyConfig {
  /** Twilio Account SID, "AC" followed by 32 hex characters. */
  accountSid: string;
  /** Twilio Auth Token for that account. Never logged or put in an error. */
  authToken: string;
  /**
   * Verify Service SID ("VA" + 32 hex). Optional: when omitted, the first `start` finds a
   * service whose friendly name is `serviceName`, or creates one, and reuses it afterwards.
   */
  verifySid?: string;
  /** Friendly name used to find or create the service when `verifySid` is omitted. Default "Continuity". Must not contain personal data. */
  serviceName?: string;
  /**
   * Digits in the codes of your Verify service, reported as `next.length` of `{ type: "enter_code" }`. Hint only: it is not sent to Twilio.
   * Default: the `code_length` Twilio reports when the adapter finds or creates the service by `serviceName`; with `verifySid`
   * (no lookup) it falls back to `policy.codeLength` (6, Twilio's default too).
   */
  codeLength?: number;
  /** E.164 prefixes covered. Default: worldwide (Twilio decides what it can reach). */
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

export interface TwilioVerifyProvider extends Provider {
  readonly name: "twilio-verify";
  /** The Verify Service SID in use, once known (set from the config or after the first `start`). */
  readonly serviceSid: string | undefined;
}

export interface TwilioVerifyServiceInfo {
  sid: string;
  friendlyName: string;
  codeLength: number;
}

export interface TwilioVerifyServiceAuth {
  accountSid: string;
  authToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/;
const SERVICE_SID = /^VA[0-9a-fA-F]{32}$/;
const MAX_SERVICE_PAGES = 20;

/**
 * Twilio error codes (the `code` field of an error body) mapped to library errors.
 * Anything not listed becomes `PROVIDER_ERROR` with Twilio's own code and message.
 */
const INVALID_PHONE_CODES: Record<number, string> = {
  21211: "the number is not a valid phone number",
  21214: "the number cannot be reached",
  21608:
    "Twilio trial accounts can only send to verified numbers; verify this number in the Twilio console or upgrade the account",
  21614: "the number is not a mobile number that can receive SMS",
  60200: "Twilio rejected the number (invalid parameter); on a trial account the number may not be verified",
  60205: "SMS is not supported by this (landline) number",
};
const RATE_LIMITED_CODES = new Set([20429, 60203, 60212]);

/** Reads Twilio's `{ code, message, status }` error body, if it is one. */
function twilioErrorBody(text: string): { code?: number; message?: string } {
  try {
    const j = JSON.parse(text) as { code?: unknown; message?: unknown };
    const out: { code?: number; message?: string } = {};
    if (typeof j.code === "number") out.code = j.code;
    if (typeof j.message === "string") out.message = redact(j.message, 200);
    return out;
  } catch {
    return {};
  }
}

function basicAuth(accountSid: string, authToken: string): string {
  return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
}

function twilioError(
  code: ConstructorParameters<typeof ContinuityError>[0],
  message: string,
  retryAfter?: number,
): ContinuityError {
  return new ContinuityError(code, `twilio-verify: ${message}`, {
    provider: "twilio-verify",
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

function validateAuth(a: { accountSid?: unknown; authToken?: unknown }) {
  if (typeof a.accountSid !== "string" || !ACCOUNT_SID.test(a.accountSid)) {
    throw twilioError("INVALID_CONFIG", "accountSid must be a Twilio Account SID (AC followed by 32 hex characters)");
  }
  if (typeof a.authToken !== "string" || !a.authToken.trim()) throw twilioError("INVALID_CONFIG", "authToken is required");
}

interface RequestOptions {
  method: "GET" | "POST";
  url: string;
  form?: Record<string, string>;
  /** Which failures may be retried (see `RetryMode` in ./http.ts). Use "send" for any request that sends a message. */
  retry: RetryMode;
}

/** One HTTP call to Twilio with the shared error mapping. Never puts credentials in an error. */
function makeClient(
  auth: { accountSid: string; authToken: string },
  opts: { fetch?: typeof fetch | undefined; sleep?: ((ms: number) => Promise<void>) | undefined; timeoutMs?: number | undefined; maxRetries?: number | undefined; backoffMs?: number | undefined },
) {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxRetries = opts.maxRetries ?? 1;
  const backoff = opts.backoffMs ?? 250;
  const header = basicAuth(auth.accountSid, auth.authToken);

  return async function request(o: RequestOptions): Promise<{ status: number; data: any; err?: { code?: number; message?: string } }> {
    let last: ContinuityError | undefined;
    const tries = o.retry === "none" ? 0 : maxRetries;
    for (let attempt = 0; attempt <= tries; attempt++) {
      if (attempt > 0) await sleep(backoff * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await fetchImpl(o.url, {
          method: o.method,
          headers: {
            Authorization: header,
            Accept: "application/json",
            ...(o.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
          },
          ...(o.form ? { body: new URLSearchParams(o.form).toString() } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        last = twilioError("PROVIDER_ERROR", (e as { name?: string })?.name === "TimeoutError" ? "request timed out" : "network error");
        if (retryNetworkError(o.retry, e)) continue;
        throw last;
      }
      const text = await res.text().catch(() => "");
      // A 429 that carries one of these codes is a final answer (a per-number limit that a
      // retry cannot lift), not a request-rate limit, so it is mapped instead of retried.
      // 60212: too many concurrent requests for this number (a duplicate start, not a rate).
      const finalCode = res.status === 429 ? twilioErrorBody(text).code : undefined;
      if (finalCode === 60202 || finalCode === 60203 || finalCode === 60212) return { status: res.status, data: undefined, err: twilioErrorBody(text) };
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get("retry-after"));
        last =
          res.status === 429
            ? twilioError("RATE_LIMITED", "Twilio rate-limited the request", Number.isFinite(ra) && ra > 0 ? ra : undefined)
            : twilioError("PROVIDER_ERROR", `Twilio answered HTTP ${res.status}`);
        if (retryStatus(o.retry, res.status)) continue;
        throw last;
      }
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
      if (res.ok) return { status: res.status, data };
      return { status: res.status, data, err: twilioErrorBody(text) };
    }
    throw last ?? twilioError("PROVIDER_ERROR", "request failed");
  };
}

/** Throws the library error for a failed Twilio response. */
function throwFor(r: { status: number; err?: { code?: number; message?: string } }): never {
  const { code, message } = r.err ?? {};
  // Twilio uses HTTP 403 for more than bad credentials: a trial account sending to an
  // unverified number answers 403 with code 21608 (seen live). So only a 401, code 20003,
  // or a 403 that carries no Twilio code is an authentication failure; any other code is
  // mapped (or reported) by its own meaning.
  if (r.status === 401 || code === 20003 || (r.status === 403 && code === undefined)) {
    throw twilioError("PROVIDER_ERROR", "authentication failed (check the Account SID and Auth Token)");
  }
  if (code !== undefined && INVALID_PHONE_CODES[code]) throw twilioError("INVALID_PHONE", `${INVALID_PHONE_CODES[code]} (Twilio ${code})`);
  if (code !== undefined && RATE_LIMITED_CODES.has(code)) {
    // 60203: at most 5 sends per number per 10 minutes.
    throw twilioError("RATE_LIMITED", `Twilio limited this request (${code})`, code === 60203 ? 600 : undefined);
  }
  if (code === 60202) throw twilioError("TOO_MANY_ATTEMPTS", "Twilio reports the maximum check attempts for this verification (60202)");
  const label = code !== undefined ? `Twilio error ${code}` : `Twilio answered HTTP ${r.status}`;
  throw twilioError("PROVIDER_ERROR", message ? `${label}: ${message}` : label);
}

function serviceInfo(j: any): TwilioVerifyServiceInfo {
  return { sid: String(j.sid), friendlyName: String(j.friendly_name ?? ""), codeLength: Number(j.code_length ?? 6) };
}

/** Creates a Verify Service. `friendlyName` must not contain personal data; Twilio puts it in the SMS. */
export async function createTwilioVerifyService(
  auth: TwilioVerifyServiceAuth,
  opts: { friendlyName: string; codeLength?: number },
): Promise<TwilioVerifyServiceInfo> {
  validateAuth(auth);
  const form: Record<string, string> = { FriendlyName: opts.friendlyName };
  if (opts.codeLength !== undefined) form.CodeLength = String(opts.codeLength);
  const request = makeClient(auth, { fetch: auth.fetch, timeoutMs: auth.timeoutMs });
  const r = await request({ method: "POST", url: `${TWILIO_VERIFY_BASE_URL}/Services`, form, retry: "none" });
  if (r.err) throwFor(r);
  if (!r.data || typeof r.data.sid !== "string" || !SERVICE_SID.test(r.data.sid)) {
    throw twilioError("PROVIDER_ERROR", "unexpected response when creating a Verify service");
  }
  return serviceInfo(r.data);
}

/** Finds the first Verify Service with this exact friendly name, or returns undefined. */
export async function findTwilioVerifyService(
  auth: TwilioVerifyServiceAuth,
  friendlyName: string,
): Promise<TwilioVerifyServiceInfo | undefined> {
  validateAuth(auth);
  const request = makeClient(auth, { fetch: auth.fetch, timeoutMs: auth.timeoutMs });
  let url: string | null = `${TWILIO_VERIFY_BASE_URL}/Services?PageSize=100`;
  for (let page = 0; url && page < MAX_SERVICE_PAGES; page++) {
    const r = await request({ method: "GET", url, retry: "transient" });
    if (r.err) throwFor(r);
    const list: any[] = Array.isArray(r.data?.services) ? r.data.services : [];
    const hit = list.find((s) => s?.friendly_name === friendlyName && typeof s.sid === "string" && SERVICE_SID.test(s.sid));
    if (hit) return serviceInfo(hit);
    const next: unknown = r.data?.meta?.next_page_url;
    // Credentials only ever go to Twilio's Verify host, whatever a response says.
    url = typeof next === "string" && next.startsWith(`${TWILIO_VERIFY_BASE_URL}/`) ? next : null;
  }
  return undefined;
}

/** Reuses the Verify Service called `friendlyName`, creating it if it does not exist. */
export async function ensureTwilioVerifyService(
  auth: TwilioVerifyServiceAuth,
  friendlyName: string,
  codeLength?: number,
): Promise<TwilioVerifyServiceInfo> {
  const found = await findTwilioVerifyService(auth, friendlyName);
  if (found) return found;
  return createTwilioVerifyService(auth, { friendlyName, ...(codeLength !== undefined ? { codeLength } : {}) });
}

/** Creates a Twilio Verify provider. Nothing is sent until the router calls `start`. */
export function twilioVerify(cfg: TwilioVerifyConfig): TwilioVerifyProvider {
  if (!cfg || typeof cfg !== "object") throw twilioError("INVALID_CONFIG", "config is required");
  validateAuth(cfg);
  if (cfg.verifySid !== undefined && (typeof cfg.verifySid !== "string" || !SERVICE_SID.test(cfg.verifySid))) {
    throw twilioError("INVALID_CONFIG", "verifySid must be a Verify Service SID (VA followed by 32 hex characters)");
  }
  const serviceName = cfg.serviceName ?? "Continuity";
  if (typeof serviceName !== "string" || !serviceName.trim() || serviceName.length > 30) {
    throw twilioError("INVALID_CONFIG", "serviceName must be 1 to 30 characters");
  }
  const maxRetries = cfg.maxRetries ?? 1;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw twilioError("INVALID_CONFIG", "maxRetries must be an integer from 0 to 5");
  }

  const request = makeClient(cfg, {
    fetch: cfg.fetch,
    sleep: cfg.sleep,
    timeoutMs: cfg.timeoutMs,
    maxRetries,
    backoffMs: cfg.retryBackoffMs,
  });
  if (cfg.codeLength !== undefined && (!Number.isInteger(cfg.codeLength) || cfg.codeLength < 4 || cfg.codeLength > 10)) {
    throw twilioError("INVALID_CONFIG", "codeLength must be an integer from 4 to 10");
  }
  let serviceSid = cfg.verifySid;
  let serviceCodeLength = cfg.codeLength;
  let resolving: Promise<string> | undefined;

  function resolveService(): Promise<string> {
    if (serviceSid) return Promise.resolve(serviceSid);
    resolving ??= ensureTwilioVerifyService(cfg, serviceName)
      .then((s) => {
        if (serviceCodeLength === undefined && Number.isInteger(s.codeLength) && s.codeLength >= 4 && s.codeLength <= 10) {
          serviceCodeLength = s.codeLength;
        }
        return (serviceSid = s.sid);
      })
      .finally(() => {
        resolving = undefined;
      });
    return resolving;
  }

  const provider: TwilioVerifyProvider = {
    name: "twilio-verify",
    get serviceSid() {
      return serviceSid;
    },
    methods: ["sms_code"],
    ...(cfg.prefixes ? { prefixes: [...cfg.prefixes] } : {}),
    ...(cfg.cost ? { cost: cfg.cost } : {}),

    async start(req: ProviderStartRequest): Promise<ProviderStartResult> {
      if (!isE164(req.phone)) throw twilioError("INVALID_PHONE", "phone must be E.164");
      if (req.method !== "sms_code") throw twilioError("PROVIDER_ERROR", `method ${req.method} is not supported by this adapter`);
      const sid = await resolveService();
      const r = await request({
        method: "POST",
        url: `${TWILIO_VERIFY_BASE_URL}/Services/${sid}/Verifications`,
        form: { To: req.phone, Channel: "sms" },
        // Sends an SMS: never retried after it may have reached Twilio.
        retry: "send",
      });
      if (r.err) throwFor(r);
      const status = r.data?.status;
      const ref = r.data?.sid;
      if (status !== "pending" || typeof ref !== "string") {
        throw twilioError("PROVIDER_ERROR", `unexpected verification status "${typeof status === "string" ? status : "unknown"}"`);
      }
      return { ref, ...(serviceCodeLength !== undefined ? { codeLength: serviceCodeLength } : {}) };
    },

    async check(req: ProviderCheckRequest): Promise<{ ok: boolean }> {
      if (req.method !== "sms_code" || typeof req.code !== "string" || !req.ref) return { ok: false };
      const code = req.code.replace(/\s+/g, "");
      // Don't spend one of Twilio's check attempts on something that cannot be a code.
      if (!/^\d{4,10}$/.test(code)) return { ok: false };
      const sid = await resolveService();
      const r = await request({
        method: "POST",
        url: `${TWILIO_VERIFY_BASE_URL}/Services/${sid}/VerificationCheck`,
        form: { VerificationSid: req.ref, Code: code },
        retry: "rate_limit_only",
      });
      // 20404: the verification expired, was already approved, or never existed.
      if (r.err?.code === 20404 || r.status === 404) return { ok: false };
      if (r.err) throwFor(r);
      const status = r.data?.status;
      if (status === "max_attempts_reached") throw twilioError("TOO_MANY_ATTEMPTS", "Twilio reports the maximum check attempts for this verification");
      return { ok: status === "approved" && r.data?.valid !== false };
    },
  };
  return provider;
}
