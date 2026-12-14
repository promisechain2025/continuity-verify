import { Continuity, ContinuityError } from "@promisechain/continuity";

// Sandbox by default: nothing is sent, and the code is "000000".
// For live mode see README.md in this folder.
export const continuity = new Continuity({ mode: "sandbox" });

/** Maps library errors to HTTP status codes. */
export function httpStatus(e: unknown): number {
  if (!(e instanceof ContinuityError)) return 500;
  switch (e.code) {
    case "INVALID_PHONE":
    case "INVALID_INPUT":
    case "PROOF_MISMATCH": // e.g. a code sent for a flow that takes none
      return 400;
    case "DOWNGRADE_REFUSED": // the account holds a stronger factor: ask for it instead
    case "RECOVERY_NOT_SUPPORTED":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "EXPIRED":
    case "TOO_MANY_ATTEMPTS": // this verification is closed: start a new one (don't back off and retry it)
      return 410;
    case "NO_PROVIDER_FOR_ROUTE": // no configured provider covers this number or device
      return 422;
    case "RATE_LIMITED":
      return 429;
    case "PROVIDER_ERROR":
      return 502;
    case "BREAKER_OPEN": // SMS budget for this prefix spent today, and no inbound flow configured
    case "LOOKUP_UNAVAILABLE":
      return 503;
    default: // INVALID_CONFIG: a bug in this server's setup
      return 500;
  }
}

/** Seconds to wait before retrying, when the library gives one (RATE_LIMITED, some PROVIDER_ERROR). */
export const retryAfter = (e: unknown): number | undefined => (e instanceof ContinuityError ? e.retryAfter : undefined);

export const errorBody = (e: unknown) => ({
  error: e instanceof ContinuityError ? e.code : "INTERNAL",
  ...(retryAfter(e) !== undefined ? { retryAfter: retryAfter(e) } : {}),
});
