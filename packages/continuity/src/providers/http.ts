import { ContinuityError, type ErrorCode } from "../errors.js";

/**
 * Small internal HTTP helper shared by the Vonage and Sinch adapters (not exported from the package).
 * Zero dependencies: global `fetch`, a per-request timeout, bounded retries, and error messages that
 * never contain credentials or phone numbers.
 */

export interface HttpClientOptions {
  /** Provider name used to prefix errors, for example "vonage-verify". */
  provider: string;
  /** Human label for messages, for example "Vonage". */
  label: string;
  /** Authorization header value. Never logged. */
  authorization: string;
  fetch?: typeof fetch | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  timeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  backoffMs?: number | undefined;
}

export interface HttpRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  json?: unknown;
  headers?: Record<string, string>;
  /** Which failures may be retried (see `RetryMode`). Use "send" for any request that sends a message. */
  retry: RetryMode;
  /** Returns true for a response that is a final answer even though it is a 429 or 5xx (never retried, mapped by the caller). */
  isFinal?: (status: number, body: unknown) => boolean;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  /** Parsed JSON body, or undefined when the body was empty or not JSON. */
  body: any;
}

/** Strips anything that looks like a phone number from a vendor-supplied message and shortens it. */
export function redact(text: string, max = 160): string {
  return text.replace(/\+?\d[\d\s().-]{5,}\d/g, "[number]").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Connection errors that happen before any byte of the request reaches the provider
 * (Node's fetch puts the code on `cause`). Only these are safe to retry for a request
 * that sends a message: after a timeout, a reset or a 5xx the message may already be
 * on its way, and a retry would send (and bill) it twice.
 */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function neverReachedServer(e: unknown): boolean {
  // Look through the `cause` chain and through AggregateError members (Node's
  // happy-eyeballs connect can report one error per address tried). Depth-bounded.
  // An AggregateError counts only when every member it carries is a not-sent code.
  const seen = new Set<unknown>();
  const walk = (x: unknown, depth: number): boolean => {
    if (!x || typeof x !== "object" || depth > 5 || seen.has(x)) return false;
    seen.add(x);
    const o = x as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof o.code === "string" && NOT_SENT_CODES.has(o.code)) return true;
    if (Array.isArray(o.errors) && o.errors.length > 0 && o.errors.every((m) => walk(m, depth + 1))) return true;
    return walk(o.cause, depth + 1);
  };
  return walk((e as { cause?: unknown } | undefined)?.cause, 0);
}

/**
 * Retry rules shared by the adapters:
 * - "transient": network errors, timeouts, HTTP 429 and 5xx (safe only for reads and checks);
 * - "send": only failures that prove nothing was sent: a connection that never opened, or HTTP 429;
 * - "rate_limit_only": HTTP 429 only;
 * - "none": never.
 */
export type RetryMode = "transient" | "send" | "rate_limit_only" | "none";

export function retryNetworkError(mode: RetryMode, e: unknown): boolean {
  return mode === "transient" || (mode === "send" && neverReachedServer(e));
}

export function retryStatus(mode: RetryMode, status: number): boolean {
  if (status === 429) return mode !== "none";
  return status >= 500 && mode === "transient";
}

export function providerError(provider: string, code: ErrorCode, message: string, retryAfter?: number): ContinuityError {
  return new ContinuityError(code, `${provider}: ${message}`, {
    provider,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

export function makeHttpClient(o: HttpClientOptions) {
  const fetchImpl = o.fetch ?? globalThis.fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = o.timeoutMs ?? 10_000;
  const maxRetries = o.maxRetries ?? 1;
  const backoff = o.backoffMs ?? 250;

  return async function request(r: HttpRequest): Promise<HttpResponse> {
    let last: ContinuityError | undefined;
    const tries = r.retry === "none" ? 0 : maxRetries;
    for (let attempt = 0; attempt <= tries; attempt++) {
      if (attempt > 0) await sleep(backoff * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await fetchImpl(r.url, {
          method: r.method,
          headers: {
            Authorization: o.authorization,
            Accept: "application/json",
            ...(r.json !== undefined ? { "Content-Type": "application/json" } : {}),
            ...(r.headers ?? {}),
          },
          ...(r.json !== undefined ? { body: JSON.stringify(r.json) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        last = providerError(o.provider, "PROVIDER_ERROR", (e as { name?: string })?.name === "TimeoutError" ? "request timed out" : "network error");
        if (retryNetworkError(r.retry, e)) continue;
        throw last;
      }
      const text = await res.text().catch(() => "");
      let body: any;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      if ((res.status === 429 || res.status >= 500) && !r.isFinal?.(res.status, body)) {
        const ra = Number(res.headers.get("retry-after"));
        last =
          res.status === 429
            ? providerError(o.provider, "RATE_LIMITED", `${o.label} rate-limited the request`, Number.isFinite(ra) && ra > 0 ? ra : undefined)
            : providerError(o.provider, "PROVIDER_ERROR", `${o.label} answered HTTP ${res.status}`);
        if (retryStatus(r.retry, res.status)) continue;
        throw last;
      }
      return { status: res.status, ok: res.ok, body };
    }
    throw last ?? providerError(o.provider, "PROVIDER_ERROR", "request failed");
  };
}
