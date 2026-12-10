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
      return 400;
    case "NOT_FOUND":
      return 404;
    case "EXPIRED":
      return 410;
    case "RATE_LIMITED":
    case "TOO_MANY_ATTEMPTS":
      return 429;
    default:
      return 500;
  }
}

export const errorBody = (e: unknown) => ({ error: e instanceof ContinuityError ? e.code : "INTERNAL" });
