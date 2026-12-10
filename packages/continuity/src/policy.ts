import { ContinuityError } from "./errors.js";
import type { Policy } from "./types.js";
import { LADDER } from "./types.js";

export const DEFAULT_POLICY: Policy = {
  holdHours: 24,
  epochHoldHours: 72,
  simChangeWindowHours: 168,
  simSwapLookup: "auto",
  lookupCacheMinutes: 60,
  allowMethods: [...LADDER],
  caps: {
    reduced: { dailyValue: 50, currency: "USD" },
    reversible_only: { dailyValue: 0, currency: "USD" },
  },
  smsBudgetPerPrefixPerDay: 200,
  prefixDigits: 6,
  expiryMinutes: 10,
  maxAttempts: 5,
  maxStartsPerNumberPerHour: 5,
  reuseMaxAgeDays: 30,
  codeLength: 6,
  notice: true,
};

/** Fails fast on values that would silently switch a security hold off. */
function validatePolicy(p: Policy) {
  const positive: Array<keyof Policy> = [
    "holdHours", "epochHoldHours", "simChangeWindowHours", "lookupCacheMinutes", "prefixDigits",
    "expiryMinutes", "maxAttempts", "maxStartsPerNumberPerHour", "reuseMaxAgeDays", "codeLength",
  ];
  const nonNegative: Array<keyof Policy> = ["smsBudgetPerPrefixPerDay"];
  for (const k of positive) {
    const v = p[k] as number;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      throw new ContinuityError("INVALID_CONFIG", `policy.${k} must be a positive number`);
    }
  }
  for (const k of nonNegative) {
    const v = p[k] as number;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new ContinuityError("INVALID_CONFIG", `policy.${k} must be zero or a positive number`);
    }
  }
  // Upper bounds: store TTLs are derived from these, and values far past any sane setting
  // overflow some stores' interval or integer types after an SMS has already gone out.
  const max: Partial<Record<keyof Policy, number>> = {
    holdHours: 24 * 90, epochHoldHours: 24 * 90, simChangeWindowHours: 24 * 365, lookupCacheMinutes: 60 * 24 * 7,
    expiryMinutes: 60 * 24, maxAttempts: 100, maxStartsPerNumberPerHour: 10_000, reuseMaxAgeDays: 365, codeLength: 12,
  };
  for (const [k, m] of Object.entries(max) as Array<[keyof Policy, number]>) {
    if ((p[k] as number) > m) throw new ContinuityError("INVALID_CONFIG", `policy.${k} must be at most ${m}`);
  }
  if (!Number.isInteger(p.prefixDigits) || p.prefixDigits < 1 || p.prefixDigits > 14) {
    throw new ContinuityError("INVALID_CONFIG", "policy.prefixDigits must be an integer from 1 to 14");
  }
  if (!["auto", "off", "required"].includes(p.simSwapLookup)) {
    throw new ContinuityError("INVALID_CONFIG", 'policy.simSwapLookup must be "auto", "off" or "required"');
  }
}

export function resolvePolicy(p: Partial<Policy> = {}): Policy {
  const caps: Policy["caps"] = { ...DEFAULT_POLICY.caps, ...p.caps };
  const out: Policy = { ...DEFAULT_POLICY, ...p, caps };
  validatePolicy(out);
  return out;
}

