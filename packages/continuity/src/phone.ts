import { createHash, createHmac } from "node:crypto";

const E164 = /^\+[1-9]\d{7,14}$/;

export function isE164(phone: string): boolean {
  return E164.test(phone);
}

/**
 * Home MCCs by calling code, for the roaming rule. Small on purpose: an unknown
 * market falls back to the conservative reading (a network change alone only
 * lowers caps; a hold needs the lookup to agree).
 */
const HOME_MCCS: Record<string, string[]> = {
  "1": ["310", "311", "312", "313", "314", "315", "316", "302"],
  "27": ["655"],
  "44": ["234", "235"],
  "91": ["404", "405", "406"],
  "233": ["620"],
  "234": ["621"],
  "251": ["636"],
  "254": ["639"],
  "255": ["640"],
  "256": ["641"],
};

export function callingCode(phone: string): string | null {
  const digits = phone.slice(1);
  for (let len = 3; len >= 1; len--) {
    const cc = digits.slice(0, len);
    if (HOME_MCCS[cc]) return cc;
  }
  return null;
}

export function homeMccs(phone: string): string[] | null {
  const cc = callingCode(phone);
  return cc ? (HOME_MCCS[cc] ?? null) : null;
}

/** The pumping-breaker prefix: "+" and the first `digits` digits. */
export function prefixOf(phone: string, digits: number): string {
  return phone.slice(0, 1 + digits);
}

export function hmacPhone(key: Uint8Array, phone: string): string {
  return createHmac("sha256", key).update(phone).digest("base64url");
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("base64url");
}
