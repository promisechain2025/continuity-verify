import type { Next } from "./types.js";

export type ErrorCode =
  | "INVALID_PHONE"
  | "INVALID_CONFIG"
  | "INVALID_INPUT"
  | "NO_PROVIDER_FOR_ROUTE"
  | "DOWNGRADE_REFUSED"
  | "NOT_FOUND"
  | "EXPIRED"
  | "TOO_MANY_ATTEMPTS"
  | "PROOF_MISMATCH"
  | "RATE_LIMITED"
  | "BREAKER_OPEN"
  | "RECOVERY_NOT_SUPPORTED"
  | "LOOKUP_UNAVAILABLE"
  | "PROVIDER_ERROR";

export class ContinuityError extends Error {
  readonly code: ErrorCode;
  readonly retryAfter?: number;
  readonly provider?: string;
  readonly next?: Next;

  constructor(
    code: ErrorCode,
    message?: string,
    extra: { retryAfter?: number; provider?: string; next?: Next } = {},
  ) {
    super(message ?? code);
    this.name = "ContinuityError";
    this.code = code;
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter;
    if (extra.provider !== undefined) this.provider = extra.provider;
    if (extra.next !== undefined) this.next = extra.next;
  }
}
