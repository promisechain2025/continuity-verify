/** Proofs of phone possession, in default ladder order (DESIGN.md §3). */
export const LADDER = [
  "reuse",
  "carrier_silent",
  "whatsapp_reverse",
  "whatsapp_code",
  "mo_sms",
  "missed_call",
  "flash_call",
  "sms_code",
] as const;

export type Method = (typeof LADDER)[number];

/** Reverse flows: the user sends something to us, so nothing paid goes out and no code can be relayed. */
export const REVERSE_METHODS: readonly Method[] = ["whatsapp_reverse", "mo_sms", "missed_call"];

/** Methods where a typed code is the proof (relayable by a phisher). */
export const CODE_METHODS: readonly Method[] = ["whatsapp_code", "sms_code"];

/**
 * Strength used by no-downgrade. Higher is stronger. `reuse` inherits the
 * strength of the proof being reused, so it is not listed here.
 *
 * A missed call ranks below an SMS code: its only proof is the caller ID in the provider's
 * callback, which can be spoofed. It stays in the ladder (it costs nothing and is held like any
 * first proof), but it never raises the no-downgrade floor, and an account whose strongest factor
 * is an SMS code or better is not offered one.
 */
export const METHOD_STRENGTH: Record<Exclude<Method, "reuse">, number> = {
  carrier_silent: 3,
  whatsapp_reverse: 2,
  mo_sms: 2,
  missed_call: 0,
  flash_call: 2,
  whatsapp_code: 1,
  sms_code: 1,
};

/** Factors an account may already hold, for the no-downgrade floor. */
export type Factor = "passkey" | "device_key" | Exclude<Method, "reuse"> | "none";

export type Purpose = "signup" | "new_device" | "step_up";

export type Mode = "sandbox" | "live";

export interface DeviceInfo {
  platform?: "android" | "ios" | "web" | "feature_phone";
  /** false when the device has no WhatsApp. Unknown (undefined) is treated as available. */
  whatsapp?: boolean;
  /** SHA-256 (hex or base64url) of the device's public key. Binds reverse-flow nonces to this device. */
  keyHash?: string;
  /** MCC of the SIM in the device, if the client can read it (F3 country check). */
  simMcc?: string;
}

export interface StartOptions {
  appId?: string;
  context?: {
    purpose?: Purpose | "recovery";
    /** The app's account id, for no-downgrade and R1 new-binding checks. */
    accountId?: string;
    /** Strongest factor the account already holds (no-downgrade floor). */
    strongestFactor?: Factor;
    /** Value-bearing signup: run the SIM lookup and hold on reverse WhatsApp too. */
    valueBearing?: boolean;
  };
  device?: DeviceInfo;
  /** Methods the user has said they can't use (for a retry). Never widens the choice. */
  exclude?: Method[];
}

export type Next =
  | { type: "none" }
  | { type: "enter_code"; length: number }
  | { type: "open_link"; url: string }
  | { type: "call_number"; number: string }
  | { type: "wait_silent" };

export interface StartResult {
  id: string;
  method: Method;
  next: Next;
  expiresAt: Date;
  attemptsLeft: number;
}

export type SimEpochStatus = "unchanged" | "changed" | "unknown";

export type HoldReason =
  | "sim_changed"
  | "reuse_after_epoch"
  | "new_binding"
  /** A bound number re-verified where the app never gave the bound device's key: 24 h, reduced caps. */
  | "device_unknown"
  | "weak_first_proof";

export type ClearedBy = "existing_device" | "wait" | "veto";

export interface Hold {
  active: boolean;
  /** Most severe active reason, or null. */
  reason: HoldReason | null;
  reasons: HoldReason[];
  until: Date | null;
  /** What can end the hold early or on time. */
  clearedBy: ClearedBy[];
}

export type CapsLevel = "normal" | "reduced" | "reversible_only";

export interface RiskCaps {
  level: CapsLevel;
  allowNewPayee: boolean;
  allowCredentialChange: boolean;
  /** Daily value limit for this level, if the policy sets one. */
  dailyValue?: number;
  currency?: string;
  /** Why the caps are what they are (for logs). */
  because: string[];
}

export interface CheckResult {
  id: string;
  verified: boolean;
  /** Reverse flows: the user hasn't acted yet. */
  pending?: boolean;
  /** The user replied NO to the notice. */
  vetoed?: boolean;
  method: Method;
  simEpochStatus: SimEpochStatus;
  hold: Hold;
  riskCaps: RiskCaps;
  attemptsLeft: number;
}

export interface CheckProof {
  /** Typed or autofilled code (sms_code, whatsapp_code). */
  code?: string;
  /** Result token from a client-side silent or flash-call flow. */
  token?: string;
  /** Must match the keyHash given at start, if one was given. */
  deviceKeyHash?: string;
  /** The app confirms an existing device (passkey or device key) approved this. Clears holds that allow it. */
  existingDeviceApproved?: boolean;
  /**
   * The app confirms the existing device (with its `deviceKeyHash`) **rejected** this claim.
   * Vetoes the held claim, like a "NO" reply from the number.
   */
  existingDeviceRejected?: boolean;
}

/** SIM lookup answer from a provider. `null` lastSimChangeAt means "no change on record". */
export interface SimLookup {
  lastSimChangeAt: Date | null;
  /** MCC+MNC currently serving the line, if known. */
  networkCode?: string;
}

export interface ProviderStartRequest {
  phone: string;
  method: Method;
  verificationId: string;
  /** For reverse flows: the text the user must send. */
  nonce?: string;
}

export interface ProviderStartResult {
  /** Opaque provider reference, stored for check. */
  ref?: string;
  /** Business number or link target for reverse flows. */
  target?: string;
  /** Silent flows that already completed at start. */
  proved?: boolean;
  /**
   * Digits in the code this provider sent, when the provider knows it. The router reports it as
   * `next.length` of `{ type: "enter_code" }`; without it the hint is `policy.codeLength`.
   */
  codeLength?: number;
}

export interface ProviderCheckRequest {
  method: Method;
  ref?: string;
  code?: string;
  token?: string;
  verificationId: string;
}

export type InboundEvent =
  | { type: "message"; channel: "whatsapp" | "sms"; from: string; text: string }
  | { type: "missed_call"; from: string };

export interface WebhookRequest {
  /** Name of the provider whose callback this is. */
  provider: string;
  headers?: Record<string, string | undefined>;
  body: unknown;
  /**
   * Full URL the provider called, including any secret path segment or query token.
   * Used by adapters that authenticate callbacks with a URL token (Africa's Talking `url_token` mode).
   */
  url?: string;
  /** Peer IP of the connection, from the socket. Used by adapters with an IP allowlist. */
  remoteIp?: string;
}

export interface ProviderCheckResult {
  ok: boolean;
  /** The provider has ended this verification; no later code can pass. */
  closed?: boolean;
}

/** The provider interface. Real adapters (Twilio, Africa's Talking, ...) implement this later. */
export interface Provider {
  name: string;
  /** Proofs this provider can run. */
  methods: Method[];
  /** E.164 prefixes covered ("+254"). Omit for worldwide. */
  prefixes?: string[];
  /** Cost in USD per method, for least-cost choice. */
  cost?: Partial<Record<Method, number>>;
  /** True for fake providers; refused in live mode. */
  sandboxOnly?: boolean;
  start?(req: ProviderStartRequest): Promise<ProviderStartResult>;
  /**
   * `ok: false` for a wrong or expired code (never throw for that). Add `closed: true` when the
   * provider has ended the verification and will refuse every later code (Sinch does after one
   * wrong code): the router then closes it too, so the app is told to start a new one.
   */
  check?(req: ProviderCheckRequest): Promise<ProviderCheckResult>;
  /** Plain-text notice ("reply NO to cancel"). */
  sendNotice?(phone: string, text: string): Promise<void>;
  lookupSimSwap?(phone: string): Promise<SimLookup>;
  /** Must verify the provider's signature in live adapters. Returns null if not a proof event. */
  parseWebhook?(req: WebhookRequest): Promise<InboundEvent | null>;
}

/** Plain provider config, as in the quickstart. Simulated in sandbox; real adapters are not in v0. */
export interface ProviderConfig {
  name: string;
  [key: string]: unknown;
}

export interface Policy {
  /** Hold after a weak first proof (SMS code, unconfirmed MO-SMS or missed call). */
  holdHours: number;
  /** Hold after a SIM change or a new binding (invariant 3; slow recovery is the app's). */
  epochHoldHours: number;
  /** A SIM change this recent at signup counts as "changed". */
  simChangeWindowHours: number;
  simSwapLookup: "auto" | "off" | "required";
  /** Lookup answers are cached this long for low-value signups only, never for new_device or step_up. */
  lookupCacheMinutes: number;
  allowMethods: Method[];
  caps: Partial<Record<CapsLevel, { dailyValue: number; currency: string }>>;
  smsBudgetPerPrefixPerDay: number;
  /** Digits after "+" that form a pumping prefix (country code plus the next digits). */
  prefixDigits: number;
  expiryMinutes: number;
  maxAttempts: number;
  maxStartsPerNumberPerHour: number;
  reuseMaxAgeDays: number;
  codeLength: number;
  /** Send "reply NO to cancel" when a weak-proof hold starts. */
  notice: boolean;
}

export interface ContinuityOptions {
  providers?: Array<Provider | ProviderConfig>;
  policy?: Partial<Policy>;
  store?: import("./store.js").Store;
  mode?: Mode;
  clock?: import("./clock.js").Clock;
  /** Key for HMAC of phone numbers. Required in live mode (at least 32 bytes). */
  hmacKey?: string | Uint8Array;
}

export type EventName = "hold.started" | "hold.cleared" | "veto.received" | "breaker.tripped";

export interface EventPayloads {
  "hold.started": { id: string; phone: string; reason: HoldReason; reasons: HoldReason[]; until: Date };
  "hold.cleared": { id: string; phone: string; by: ClearedBy };
  "veto.received": { id: string; phone: string };
  "breaker.tripped": { prefix: string; day: string };
}

export interface WebhookResult {
  handled: boolean;
  id?: string;
  event?: "proof" | "veto";
  /** Why an event was ignored (for logs). */
  reason?: "unknown_provider" | "not_a_proof" | "no_match" | "sender_mismatch" | "expired" | "wrong_channel";
}
