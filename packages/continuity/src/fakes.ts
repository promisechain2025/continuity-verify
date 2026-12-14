import type {
  InboundEvent,
  Method,
  Provider,
  ProviderConfig,
  SimLookup,
  WebhookRequest,
} from "./types.js";

/** The only code the sandbox accepts. */
export const SANDBOX_CODE = "000000";

/** Business-side numbers the sandbox shows in `next` (not real numbers). */
export const SANDBOX_TARGETS = {
  whatsapp: "+15550100001",
  moSms: "+15550100002",
  missedCall: "+15550100003",
} as const;

/**
 * Magic test numbers, active in sandbox mode only. In live mode they are
 * ordinary numbers with no special behaviour.
 */
export const MAGIC = {
  /** Silent (carrier) verification succeeds at start. */
  SILENT_OK: "+254700000001",
  /** Only an SMS code is possible; the code is 000000. */
  CODE_ONLY: "+254700000002",
  /** The SIM lookup reports a change 1 hour ago. */
  SIM_CHANGED: "+254700000003",
  /** The pumping breaker is open for this number's route. */
  BREAKER: "+254700000004",
  /** SMS code path (000000); the user then replies NO to the notice. */
  VETO: "+254700000005",
} as const;

export interface OutboxEntry {
  provider: string;
  to: string;
  kind: "code" | "notice";
  text: string;
}

/** Messages "sent" by fake providers, for tests. Shared by all fakes in the process. */
export const sandboxOutbox: OutboxEntry[] = [];

const DEFAULT_COST: Partial<Record<Method, number>> = {
  carrier_silent: 0.05,
  whatsapp_reverse: 0,
  whatsapp_code: 0.004,
  mo_sms: 0,
  missed_call: 0,
  flash_call: 0.01,
  sms_code: 0.0095,
};

function isInbound(x: unknown): x is InboundEvent {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  if (o.type === "missed_call") return typeof o.from === "string";
  return (
    o.type === "message" &&
    (o.channel === "whatsapp" || o.channel === "sms") &&
    typeof o.from === "string" &&
    typeof o.text === "string"
  );
}

export interface FakeOptions {
  name?: string;
  prefixes?: string[];
  cost?: Partial<Record<Method, number>>;
}

/** Generic fake. The named helpers below are what most tests use. */
export function fakeProvider(
  opts: FakeOptions & {
    name: string;
    methods: Method[];
    lookup?: (phone: string) => SimLookup;
    /** false: no `sendNotice`, like a real adapter that can't send one. Default true. */
    notice?: boolean;
  },
): Provider {
  const p: Provider = {
    name: opts.name,
    methods: opts.methods,
    cost: { ...DEFAULT_COST, ...opts.cost },
    sandboxOnly: true,
    async start(req) {
      switch (req.method) {
        case "sms_code":
        case "whatsapp_code":
          sandboxOutbox.push({ provider: opts.name, to: req.phone, kind: "code", text: SANDBOX_CODE });
          return { ref: req.verificationId };
        case "whatsapp_reverse":
          return { target: SANDBOX_TARGETS.whatsapp };
        case "mo_sms":
          return { target: SANDBOX_TARGETS.moSms };
        case "missed_call":
          return { target: SANDBOX_TARGETS.missedCall };
        case "carrier_silent":
        case "flash_call":
          return { proved: true };
        default:
          return {};
      }
    },
    async check(req) {
      if (req.code !== undefined) return { ok: req.code === SANDBOX_CODE };
      return { ok: req.token === "sandbox-ok" };
    },
    async sendNotice(phone, text) {
      sandboxOutbox.push({ provider: opts.name, to: phone, kind: "notice", text });
    },
    async parseWebhook(req: WebhookRequest) {
      return isInbound(req.body) ? req.body : null;
    },
  };
  if (opts.prefixes) p.prefixes = opts.prefixes;
  if (opts.notice === false) delete p.sendNotice;
  if (opts.lookup) {
    const answer = opts.lookup;
    p.lookupSimSwap = async (phone) => answer(phone);
  }
  return p;
}

export const fakeSms = (o: FakeOptions = {}) =>
  fakeProvider({ ...o, name: o.name ?? "fakeSms", methods: ["sms_code"] });

export const fakeWhatsApp = (o: FakeOptions = {}) =>
  fakeProvider({ ...o, name: o.name ?? "fakeWhatsApp", methods: ["whatsapp_reverse", "whatsapp_code"] });

/** Carrier silent auth. Defaults to +1 and +44 only: TS.43 checks list no African region (DESIGN.md §3). */
export const fakeSilent = (o: FakeOptions = {}) =>
  fakeProvider({ prefixes: ["+1", "+44"], ...o, name: o.name ?? "fakeSilent", methods: ["carrier_silent"] });

export const fakeMoSms = (o: FakeOptions = {}) =>
  fakeProvider({ ...o, name: o.name ?? "fakeMoSms", methods: ["mo_sms", "missed_call"] });

export const fakeLookup = (
  o: FakeOptions & { answer?: (phone: string) => SimLookup } = {},
) =>
  fakeProvider({
    ...o,
    name: o.name ?? "fakeLookup",
    methods: [],
    lookup: o.answer ?? (() => ({ lastSimChangeAt: null })),
  });

/** The provider set used in sandbox when none is configured. */
export function defaultSandboxProviders(): Provider[] {
  return [fakeSilent(), fakeWhatsApp(), fakeMoSms(), fakeSms(), fakeLookup()];
}

/**
 * What each named provider config can do, for sandbox simulation. Where a built-in adapter exists,
 * the simulation offers the same methods, SIM lookup and notice as that adapter in live mode: none of
 * them has a SIM lookup, and only Africa's Talking can send the "reply NO" notice. So sandbox shows
 * the same simEpochStatus (`unknown`), caps and notices as production. Not simulated: the vendor's
 * code length (every sandbox code is "000000") and its own attempt or expiry rules.
 */
const KNOWN: Record<string, { methods: Method[]; lookup: boolean; notice: boolean }> = {
  twilio: { methods: ["sms_code"], lookup: false, notice: false }, // twilioVerify()
  vonage: { methods: ["sms_code"], lookup: false, notice: false }, // vonageVerify()
  sinch: { methods: ["sms_code"], lookup: false, notice: false }, // sinchVerification()
  africastalking: { methods: ["sms_code", "mo_sms", "missed_call"], lookup: false, notice: true }, // africastalking()
  // No built-in adapter yet.
  firebase_pnv: { methods: ["carrier_silent"], lookup: false, notice: false },
  telnyx: { methods: ["sms_code"], lookup: false, notice: true },
  whatsapp: { methods: ["whatsapp_reverse", "whatsapp_code"], lookup: false, notice: true },
};

export function knownProviderNames(): string[] {
  return Object.keys(KNOWN);
}

/** Sandbox stand-in for a named config such as `{ name: "twilio", accountSid, ... }`. Never sends. */
export function simulateConfig(cfg: ProviderConfig): Provider | null {
  const k = KNOWN[cfg.name];
  if (!k) return null;
  const opts: Parameters<typeof fakeProvider>[0] = { name: cfg.name, methods: k.methods, notice: k.notice };
  if (k.lookup) opts.lookup = () => ({ lastSimChangeAt: null });
  return fakeProvider(opts);
}
