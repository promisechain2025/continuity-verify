import { ContinuityError } from "../errors.js";

/** The longest TTL a built-in store accepts: 10 years. Every TTL the router uses is far shorter. */
export const MAX_STORE_TTL_MS = 10 * 365 * 24 * 3_600_000;

/**
 * A TTL in whole milliseconds, as a string any driver can bind. Checked before anything is sent,
 * so a NaN, an infinite or a huge TTL never reaches the database: Redis would apply INCR and then
 * fail PEXPIRE (a counter with no expiry, for good), and Postgres overflows its interval type.
 */
export function ttlArg(store: string, ttlMs: number): string {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_STORE_TTL_MS) {
    throw new ContinuityError("INVALID_INPUT", `${store}: a TTL must be a finite number of ms above 0 and at most ${MAX_STORE_TTL_MS}`);
  }
  return String(Math.max(1, Math.ceil(ttlMs)));
}

/**
 * Keys go to the database as UTF-8 text. NUL is refused by Postgres, and a lone surrogate would be
 * replaced by U+FFFD on the way, so two different keys could become one: refuse both.
 */
export function checkKey(store: string, key: string): string {
  if (typeof key !== "string" || key.length === 0 || /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(key)) {
    throw new ContinuityError("INVALID_INPUT", `${store}: keys must be non-empty strings without NUL or lone surrogates`);
  }
  return key;
}
