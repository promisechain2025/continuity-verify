import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { systemClock } from "../clock.js";
import { MemoryStore, type Store } from "../store.js";
import { ContinuityError } from "../errors.js";
import { isE164 } from "../phone.js";
import { neverReachedServer } from "./http.js";
import type {
  InboundEvent,
  Method,
  Provider,
  ProviderCheckRequest,
  ProviderStartRequest,
  ProviderStartResult,
  WebhookRequest,
} from "../types.js";

/**
 * Africa's Talking adapter: the first real provider connection.
 * STATUS: tested against mocked AT responses and the provider conformance kit; not live-tested
 * (AT delivers only to African numbers). Pre-release.
 *
 * Uses the public REST API with `fetch` only (no SDK). Endpoints and callback
 * fields follow developers.africastalking.com:
 *  - send SMS: POST /version1/messaging (form-encoded; `apiKey` header)
 *      sandbox https://api.sandbox.africastalking.com , live https://api.africastalking.com
 *  - incoming SMS callback (two-way / short code): date, from, id, text, to, cost, networkCode, linkId?
 *  - delivery report callback: id, status, phoneNumber, networkCode, failureReason?, retryCount?
 *  - voice callback (inbound calls): isActive, sessionId, direction, callerNumber, destinationNumber, ...
 *
 * Africa's Talking does not sign its callbacks. See `webhookAuth` below.
 */

export const AFRICASTALKING_SMS_URL = {
  sandbox: "https://api.sandbox.africastalking.com/version1/messaging",
  live: "https://api.africastalking.com/version1/messaging",
} as const;

/**
 * XML the app's voice callback route must return for an inbound call so AT
 * rejects it before answering. Whether a rejected call is free for the caller
 * is not stated in AT's docs and must be checked in the AT sandbox before
 * relying on missed calls.
 */
export const AFRICASTALKING_REJECT_CALL_XML =
  '<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>';

/** Countries where Africa's Talking sells SMS (calling-code prefixes). Override with `prefixes`. */
export const AFRICASTALKING_DEFAULT_PREFIXES = [
  "+254", // Kenya
  "+234", // Nigeria
  "+256", // Uganda
  "+255", // Tanzania
  "+250", // Rwanda
  "+265", // Malawi
  "+260", // Zambia
  "+233", // Ghana
  "+251", // Ethiopia
];

export type AfricasTalkingWebhookAuth =
  | {
      /**
       * A long random secret placed in the callback URL registered with AT, for
       * example https://api.example.com/hooks/at/<secret>. The app passes the URL
       * it received as `url` on the webhook request (see `AfricasTalkingWebhookRequest`).
       */
      mode: "url_token";
      /**
       * The secret, or several during a rotation: register the new URL with AT,
       * then pass `[newToken, oldToken]` until AT uses only the new one.
       */
      token: string | string[];
    }
  | {
      /**
       * The connecting peer's IP must be in one of these IPs or CIDRs (IPv4 or
       * IPv6). AT does not publish callback IP ranges, so ask AT support for
       * them. Pass the socket's remote address as `remoteIp`; never trust
       * X-Forwarded-For unless your own proxy sets it.
       */
      mode: "ip_allowlist";
      allow: string[];
    }
  | {
      /** Accept unsigned callbacks. Only for a sandbox behind a tunnel you control. */
      mode: "insecure_none";
    };

export interface AfricasTalkingConfig {
  /** App username. Always "sandbox" for the AT sandbox. */
  username: string;
  /** API key generated in the same environment (sandbox and live keys differ). */
  apiKey: string;
  /** Registered alphanumeric sender ID or short code for outbound SMS. Omit for AT's default sender. */
  senderId?: string;
  /** Two-way short code users text to prove possession (reverse MO-SMS). Enables `mo_sms`. */
  shortCode?: string;
  /** AT voice number users call for a missed-call proof. Enables `missed_call`. */
  voiceNumber?: string;
  /** true: AT sandbox endpoint (simulator, no delivery, no charge). false: AT production. */
  sandbox: boolean;
  /** Required to accept callbacks: AT callbacks are unsigned. */
  webhookAuth: AfricasTalkingWebhookAuth;
  /**
   * Where SMS codes are kept (hashed) between start and check. **Required when
   * `sandbox` is false**, and it must declare `persistent: true` (the router's
   * live store works): with several server instances, a code sent by one must be
   * checkable by another. In sandbox it defaults to a process-local memory store.
   */
  store?: Store;
  /** Code lifetime. Keep in step with the router's `policy.expiryMinutes` (default 10). */
  codeTtlMinutes?: number;
  /** Digits in the SMS code. Keep in step with `policy.codeLength` (default 6). */
  codeLength?: number;
  /** Builds the code SMS. Default: "<code> is your verification code. It expires in N minutes. Never share it." */
  codeMessage?: (code: string, ttlMinutes: number) => string;
  /** E.164 prefixes covered. Default: AFRICASTALKING_DEFAULT_PREFIXES. */
  prefixes?: string[];
  /** Per-method cost in USD for least-cost routing. */
  cost?: Partial<Record<Method, number>>;
  /**
   * Retries after the first try. Only failures that prove nothing was sent are retried: a
   * connection that never opened, or HTTP 429. Timeouts and 5xx are not, since the SMS may
   * already be on its way. Default 2.
   */
  maxRetries?: number;
  /** Per-request timeout. Default 10 000 ms. */
  timeoutMs?: number;
  /** Base backoff between tries (doubles each retry). Default 250 ms. */
  retryBackoffMs?: number;
  /** Called for each delivery report callback. Reports are not proofs. */
  onDeliveryReport?: (report: AfricasTalkingDeliveryReport) => void;
  /** Test seam. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

/** The library's WebhookRequest plus the two fields AT callback authentication needs. */
export interface AfricasTalkingWebhookRequest extends WebhookRequest {
  /** Full URL AT called, including the secret path or query token (url_token mode). */
  url?: string;
  /** Peer IP of the connection, from the socket (ip_allowlist mode). */
  remoteIp?: string;
}

export type DeliveryState = "delivered" | "pending" | "failed";

export interface AfricasTalkingDeliveryReport {
  /** AT message id, the `messageId` returned when the SMS was sent. */
  messageId: string;
  status: string;
  state: DeliveryState;
  phoneNumber?: string;
  networkCode?: string;
  failureReason?: string;
  retryCount?: number;
}

export type AfricasTalkingCallback =
  | { kind: "incoming_sms"; event: InboundEvent }
  | { kind: "delivery_report"; report: AfricasTalkingDeliveryReport }
  | { kind: "voice_inbound"; event: InboundEvent }
  | { kind: "ignored"; reason: string };

export interface AfricasTalkingProvider extends Provider {
  readonly name: "africastalking";
  readonly sandbox: boolean;
  /** Authenticates and classifies a callback. `parseWebhook` returns only its proof event. */
  parseCallback(req: AfricasTalkingWebhookRequest): Promise<AfricasTalkingCallback>;
  /** Last delivery report seen for an AT message id (in memory, this process only). */
  deliveryStatus(messageId: string): AfricasTalkingDeliveryReport | undefined;
}

const ACCEPTED_STATUS = new Set([100, 101, 102]);
const RECIPIENT_STATUS: Record<number, string> = {
  401: "RiskHold",
  402: "InvalidSenderId",
  403: "InvalidPhoneNumber",
  404: "UnsupportedNumberType",
  405: "InsufficientBalance",
  406: "UserInBlacklist",
  407: "CouldNotRoute",
  409: "DoNotDisturbRejection",
  500: "InternalServerError",
  501: "GatewayError",
  502: "RejectedByGateway",
};
const DELIVERY_STATE: Record<string, DeliveryState> = {
  Success: "delivered",
  Sent: "pending",
  Submitted: "pending",
  Buffered: "pending",
  Rejected: "failed",
  Failed: "failed",
  AbsentSubscriber: "failed",
  Expired: "failed",
};
const MAX_DELIVERY_RECORDS = 10_000;

interface CodeRecord {
  mac: string;
  messageId?: string;
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHmac("sha256", "continuity/cmp").update(a).digest();
  const hb = createHmac("sha256", "continuity/cmp").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function ipToBigInt(ip: string): { n: bigint; bits: number } | null {
  const v = isIP(ip);
  if (v === 4) {
    return { n: ip.split(".").reduce((acc, o) => (acc << 8n) | BigInt(Number(o)), 0n), bits: 32 };
  }
  if (v === 6) {
    // Expand "::" and IPv4-mapped tails.
    let s = ip;
    const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (v4) {
      const parts = v4[1]!.split(".").map(Number);
      const hex = ((parts[0]! << 8) | parts[1]!).toString(16) + ":" + ((parts[2]! << 8) | parts[3]!).toString(16);
      s = s.slice(0, v4.index) + hex;
    }
    const [head, tail] = s.split("::");
    const h = head ? head.split(":") : [];
    const t = tail !== undefined && tail ? tail.split(":") : [];
    const fill = tail !== undefined ? 8 - h.length - t.length : 0;
    const groups = [...h, ...Array(Math.max(0, fill)).fill("0"), ...t];
    if (groups.length !== 8) return null;
    return { n: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || "0", 16)), 0n), bits: 128 };
  }
  return null;
}

/** True if `ip` is inside `entry` (a single IP or CIDR). Different families never match. */
export function ipMatches(ip: string, entry: string): boolean {
  const [net, lenStr] = entry.split("/");
  const a = ipToBigInt(ip.trim());
  const b = ipToBigInt((net ?? "").trim());
  if (!a || !b || a.bits !== b.bits) return false;
  const len = lenStr === undefined ? a.bits : Number(lenStr);
  if (!Number.isInteger(len) || len < 0 || len > a.bits) return false;
  const shift = BigInt(a.bits - len);
  return a.n >> shift === b.n >> shift;
}

function formFields(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof body === "string") {
    for (const [k, v] of new URLSearchParams(body)) out[k] = v;
  } else if (body instanceof URLSearchParams) {
    for (const [k, v] of body) out[k] = v;
  } else if (body && typeof body === "object") {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number") out[k] = String(v);
    }
  }
  return out;
}

function tokenFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url, "http://placeholder.invalid");
    const q = u.searchParams.get("token");
    if (q) return q;
    const segs = u.pathname.split("/").filter(Boolean);
    return segs.length ? decodeURIComponent(segs[segs.length - 1]!) : null;
  } catch {
    return null;
  }
}

function normalizeFrom(from: string): string {
  // A raw (not percent-encoded) "+" in a form body decodes to a space.
  const t = from.replace(/^ +(?=\d)/, "+").trim();
  return /^\d{8,15}$/.test(t) ? `+${t}` : t;
}

/** Creates an Africa's Talking provider. Nothing is sent until the router calls it. */
export function africastalking(cfg: AfricasTalkingConfig): AfricasTalkingProvider {
  const bad = (m: string) => new ContinuityError("INVALID_CONFIG", `africastalking: ${m}`, { provider: "africastalking" });
  if (!cfg || typeof cfg !== "object") throw bad("config is required");
  if (typeof cfg.username !== "string" || !cfg.username.trim()) throw bad("username is required");
  if (typeof cfg.apiKey !== "string" || !cfg.apiKey.trim()) throw bad("apiKey is required");
  if (typeof cfg.sandbox !== "boolean") throw bad("sandbox must be true or false (never inferred from the username)");
  if (cfg.sandbox && cfg.username !== "sandbox") throw bad('the AT sandbox username is always "sandbox"');
  if (!cfg.sandbox && cfg.username === "sandbox") throw bad('username "sandbox" is the AT sandbox; set sandbox: true');
  const auth = cfg.webhookAuth;
  if (!auth || typeof auth !== "object") {
    throw bad("webhookAuth is required: AT callbacks are unsigned; use url_token, ip_allowlist or insecure_none");
  }
  if (auth.mode === "url_token") {
    const tokens = Array.isArray(auth.token) ? auth.token : [auth.token];
    if (tokens.length === 0 || tokens.some((t) => typeof t !== "string" || t.length < 16)) {
      throw bad("webhookAuth.token must be a string (or a list of strings) of at least 16 characters each");
    }
  } else if (auth.mode === "ip_allowlist") {
    if (!Array.isArray(auth.allow) || auth.allow.length === 0) throw bad("webhookAuth.allow must list at least one IP or CIDR");
    for (const e of auth.allow) {
      const [net, len] = e.split("/");
      if (!isIP(net ?? "") || (len !== undefined && !/^\d{1,3}$/.test(len))) throw bad(`webhookAuth.allow entry "${e}" is not an IP or CIDR`);
    }
  } else if (auth.mode !== "insecure_none") {
    throw bad('webhookAuth.mode must be "url_token", "ip_allowlist" or "insecure_none"');
  }
  if (!cfg.sandbox && auth.mode === "insecure_none") {
    // Anyone who can reach the callback URL could forge a proof or a "NO": never in production.
    throw bad('webhookAuth.mode "insecure_none" is for the AT sandbox only; use url_token or ip_allowlist');
  }
  if (!cfg.sandbox && (!cfg.store || cfg.store.persistent !== true)) {
    throw bad(
      "sandbox: false needs a shared store that declares persistent: true (for example the router's live store); a code kept in one process's memory can't be checked by another instance",
    );
  }
  for (const n of ["voiceNumber", "shortCode"] as const) {
    const val = cfg[n];
    if (val !== undefined && !/^\+?[0-9A-Za-z]{3,20}$/.test(val)) throw bad(`${n} is not a valid number or short code`);
  }
  const codeLength = cfg.codeLength ?? 6;
  if (!Number.isInteger(codeLength) || codeLength < 4 || codeLength > 10) throw bad("codeLength must be an integer from 4 to 10");
  const ttlMinutes = cfg.codeTtlMinutes ?? 10;
  if (!(ttlMinutes > 0)) throw bad("codeTtlMinutes must be positive");
  const maxRetries = cfg.maxRetries ?? 2;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) throw bad("maxRetries must be an integer from 0 to 5");
  const timeoutMs = cfg.timeoutMs ?? 10_000;
  const backoff = cfg.retryBackoffMs ?? 250;

  const url = cfg.sandbox ? AFRICASTALKING_SMS_URL.sandbox : AFRICASTALKING_SMS_URL.live;
  const store = cfg.store ?? new MemoryStore(systemClock);
  const fetchImpl = cfg.fetch ?? globalThis.fetch;
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const from = cfg.senderId ?? undefined;
  // Codes are stored only as a keyed hash, bound to the verification id. The MAC key is
  // random per adapter instance unless a shared code store is given; then it is derived
  // from the API key so every instance sharing that store computes the same MAC.
  const macKey = cfg.store
    ? createHmac("sha256", cfg.apiKey).update("continuity/africastalking/code").digest()
    : randomBytes(32);
  const delivery = new Map<string, AfricasTalkingDeliveryReport>();

  const err = (code: ConstructorParameters<typeof ContinuityError>[0], m: string, retryAfter?: number) =>
    new ContinuityError(code, `africastalking: ${m}`, {
      provider: "africastalking",
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });

  const codeMac = (verificationId: string, code: string) =>
    createHmac("sha256", macKey).update(`${verificationId}|${code}`).digest("base64url");

  function generateCode(): string {
    let s = "";
    for (let i = 0; i < codeLength; i++) s += String(randomInt(0, 10));
    return s;
  }

  /**
   * POST to AT. Retries only failures that prove nothing was sent (a connection that never
   * opened, or HTTP 429), so a user never gets the same SMS twice. Never puts the API key in an error.
   */
  async function postSms(to: string, message: string): Promise<{ messageId?: string }> {
    const form = new URLSearchParams({ username: cfg.username, to, message, bulkSMSMode: "1" });
    if (from) form.set("from", from);
    let lastError: ContinuityError | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) await sleep(backoff * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            apiKey: cfg.apiKey,
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const name = (e as { name?: string })?.name;
        lastError = err(
          "PROVIDER_ERROR",
          name === "TimeoutError" ? "request timed out; the SMS may have been sent, so it was not retried" : "network error",
        );
        // Every request here sends an SMS: retry only if the connection never opened.
        if (neverReachedServer(e)) continue;
        throw lastError;
      }
      const text = await res.text().catch(() => "");
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get("retry-after"));
        lastError =
          res.status === 429
            ? err("RATE_LIMITED", "Africa's Talking rate-limited the request", Number.isFinite(ra) && ra > 0 ? ra : undefined)
            : err("PROVIDER_ERROR", `Africa's Talking answered HTTP ${res.status}; the SMS may have been sent, so it was not retried`);
        // 429 means the request was refused, so nothing was sent; a 5xx may follow a send.
        if (res.status === 429) continue;
        throw lastError;
      }
      if (res.status === 401 || res.status === 403) {
        throw err("PROVIDER_ERROR", "authentication failed (check username and API key, and that both are from the same environment)");
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
      const recips = (data as { SMSMessageData?: { Recipients?: Array<Record<string, unknown>> } } | undefined)
        ?.SMSMessageData?.Recipients;
      if (!res.ok && res.status !== 409) {
        throw err("PROVIDER_ERROR", `Africa's Talking answered HTTP ${res.status}`);
      }
      const r = Array.isArray(recips) ? recips[0] : undefined;
      if (!r) throw err("PROVIDER_ERROR", "unexpected response: no recipient result");
      const sc = Number(r.statusCode);
      if (ACCEPTED_STATUS.has(sc)) {
        const id = typeof r.messageId === "string" && r.messageId !== "None" ? r.messageId : undefined;
        return id ? { messageId: id } : {};
      }
      const label = RECIPIENT_STATUS[sc] ?? `statusCode ${Number.isFinite(sc) ? sc : "unknown"}`;
      if (sc === 403 || sc === 404) throw err("INVALID_PHONE", `recipient rejected: ${label}`);
      throw err("PROVIDER_ERROR", `recipient rejected: ${label}`);
    }
    throw lastError ?? err("PROVIDER_ERROR", "request failed");
  }

  function authenticate(req: AfricasTalkingWebhookRequest) {
    if (auth.mode === "insecure_none") return;
    if (auth.mode === "url_token") {
      const got = tokenFromUrl(req.url);
      // Compare against every accepted token, with no early exit, so timing doesn't reveal which matched.
      const accepted = Array.isArray(auth.token) ? auth.token : [auth.token];
      let ok = false;
      if (got) for (const t of accepted) ok = safeEqual(got, t) || ok;
      if (!ok) throw err("PROVIDER_ERROR", "callback rejected: missing or wrong URL token");
      return;
    }
    const ip = req.remoteIp?.trim();
    if (!ip || !auth.allow.some((e) => ipMatches(ip, e))) {
      throw err("PROVIDER_ERROR", "callback rejected: source IP not in the allowlist");
    }
  }

  function rememberDelivery(r: AfricasTalkingDeliveryReport) {
    if (delivery.size >= MAX_DELIVERY_RECORDS) {
      const first = delivery.keys().next().value;
      if (first !== undefined) delivery.delete(first);
    }
    delivery.set(r.messageId, r);
    try {
      cfg.onDeliveryReport?.(r);
    } catch {
      // A failing listener must not break callback handling.
    }
  }

  const methods: Method[] = ["sms_code"];
  if (cfg.shortCode) methods.push("mo_sms");
  if (cfg.voiceNumber) methods.push("missed_call");

  const provider: AfricasTalkingProvider = {
    name: "africastalking",
    sandbox: cfg.sandbox,
    // The AT sandbox is a simulator that sends nothing: live mode must refuse it.
    sandboxOnly: cfg.sandbox,
    methods,
    prefixes: cfg.prefixes ?? [...AFRICASTALKING_DEFAULT_PREFIXES],
    ...(cfg.cost ? { cost: cfg.cost } : {}),

    async start(req: ProviderStartRequest): Promise<ProviderStartResult> {
      if (!isE164(req.phone)) throw err("INVALID_PHONE", "phone must be E.164");
      switch (req.method) {
        case "sms_code": {
          const code = generateCode();
          // Store the keyed hash before sending so a check can never race an unsent code.
          const rec: CodeRecord = { mac: codeMac(req.verificationId, code) };
          await store.set(`at:code:${req.verificationId}`, rec, ttlMinutes * 60_000);
          const text = cfg.codeMessage
            ? cfg.codeMessage(code, ttlMinutes)
            : `${code} is your verification code. It expires in ${ttlMinutes} minutes. Never share it.`;
          try {
            const sent = await postSms(req.phone, text);
            if (sent.messageId) await store.set(`at:code:${req.verificationId}`, { ...rec, messageId: sent.messageId }, ttlMinutes * 60_000);
            return sent.messageId ? { ref: sent.messageId, codeLength } : { codeLength };
          } catch (e) {
            // The router saves nothing and returns no verification id when start throws,
            // so a kept code could never be checked: drop it. If AT did send the SMS
            // (timeout, reset or 5xx), that code is unusable and the user starts again.
            await store.del(`at:code:${req.verificationId}`);
            throw e;
          }
        }
        case "mo_sms":
          if (!cfg.shortCode) throw err("PROVIDER_ERROR", "mo_sms needs shortCode");
          return { target: cfg.shortCode };
        case "missed_call":
          if (!cfg.voiceNumber) throw err("PROVIDER_ERROR", "missed_call needs voiceNumber");
          return { target: cfg.voiceNumber };
        default:
          throw err("PROVIDER_ERROR", `method ${req.method} is not supported by this adapter`);
      }
    },

    async check(req: ProviderCheckRequest): Promise<{ ok: boolean }> {
      if (req.method !== "sms_code" || typeof req.code !== "string") return { ok: false };
      const rec = await store.get<CodeRecord>(`at:code:${req.verificationId}`);
      if (!rec) return { ok: false }; // expired, already used, or never sent
      const typed = req.code.replace(/\s+/g, "");
      const ok = safeEqual(codeMac(req.verificationId, typed), rec.mac);
      if (ok) await store.del(`at:code:${req.verificationId}`); // one-time use
      return { ok };
    },

    async sendNotice(phone: string, text: string): Promise<void> {
      if (!isE164(phone)) throw err("INVALID_PHONE", "phone must be E.164");
      await postSms(phone, text);
    },

    async parseCallback(req: AfricasTalkingWebhookRequest): Promise<AfricasTalkingCallback> {
      authenticate(req);
      const f = formFields(req.body);

      // Voice callback: an inbound call to our AT voice number.
      if (f.sessionId !== undefined && f.callerNumber !== undefined) {
        if ((f.direction ?? "").toLowerCase() !== "inbound") return { kind: "ignored", reason: "outbound_call" };
        if (
          cfg.voiceNumber &&
          f.destinationNumber !== undefined &&
          normalizeFrom(f.destinationNumber).replace(/^\+/, "") !== cfg.voiceNumber.replace(/^\+/, "")
        ) {
          return { kind: "ignored", reason: "other_voice_number" };
        }
        if (f.isActive !== "1") return { kind: "ignored", reason: "final_voice_event" };
        const caller = normalizeFrom(f.callerNumber);
        if (!isE164(caller)) return { kind: "ignored", reason: "caller_not_e164" };
        return { kind: "voice_inbound", event: { type: "missed_call", from: caller } };
      }

      // Delivery report.
      if (f.status !== undefined && f.id !== undefined && f.text === undefined) {
        const report: AfricasTalkingDeliveryReport = {
          messageId: f.id,
          status: f.status,
          state: DELIVERY_STATE[f.status] ?? "pending",
        };
        if (f.phoneNumber !== undefined) report.phoneNumber = f.phoneNumber;
        if (f.networkCode !== undefined) report.networkCode = f.networkCode;
        if (f.failureReason !== undefined) report.failureReason = f.failureReason;
        if (f.retryCount !== undefined && Number.isFinite(Number(f.retryCount))) report.retryCount = Number(f.retryCount);
        rememberDelivery(report);
        return { kind: "delivery_report", report };
      }

      // Incoming SMS (two-way or premium short code).
      if (f.from !== undefined && f.text !== undefined) {
        if (cfg.shortCode && f.to !== undefined && f.to.replace(/^\+/, "") !== cfg.shortCode.replace(/^\+/, "")) {
          return { kind: "ignored", reason: "other_short_code" };
        }
        return {
          kind: "incoming_sms",
          event: { type: "message", channel: "sms", from: normalizeFrom(f.from), text: f.text },
        };
      }
      return { kind: "ignored", reason: "unrecognised_callback" };
    },

    async parseWebhook(req: WebhookRequest): Promise<InboundEvent | null> {
      const c = await provider.parseCallback(req as AfricasTalkingWebhookRequest);
      if (c.kind === "incoming_sms" || c.kind === "voice_inbound") return c.event;
      return null;
    },

    deliveryStatus(messageId: string) {
      return delivery.get(messageId);
    },
  };
  return provider;
}

/** Random URL token for `webhookAuth: { mode: "url_token" }` (32 bytes, base64url). */
export function generateWebhookToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Returns `url` safe to log in url_token mode, where the token in the URL is the
 * callback's only credential. It always replaces, with "[redacted]":
 * - the value of every query parameter named `token` (any letter case);
 * - the last non-empty path segment;
 * - every path segment, query value and fragment that contains something token-like (a run of 16 or
 *   more of A-Z a-z 0-9 _ -, as `generateWebhookToken()` makes), wherever it is;
 * - any user name and password in the URL.
 * Pass the accepted tokens as `secrets` to also redact them exactly wherever else they appear
 * (for example a token with other characters). Relative URLs stay relative;
 * a URL that can't be parsed becomes "[unparseable url]".
 */
const TOKEN_LIKE = /[A-Za-z0-9_-]{16,}/;
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function redactWebhookUrl(url: string, opts: { secrets?: readonly string[] } = {}): string {
  const R = "[redacted]";
  try {
    let input = url;
    for (const secret of opts.secrets ?? []) {
      if (typeof secret !== "string" || !secret) continue;
      for (const form of new Set([secret, encodeURIComponent(secret)])) input = input.split(form).join(R);
    }
    const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
    const u = new URL(input, "http://placeholder.invalid");
    u.username = "";
    u.password = "";
    const params = [...u.searchParams];
    const hide = ([k, v]: [string, string]) => k.toLowerCase() === "token" || TOKEN_LIKE.test(v);
    if (params.some(hide)) {
      const q = new URLSearchParams();
      for (const [k, v] of params) q.append(k, hide([k, v]) ? R : v);
      u.search = q.toString();
    }
    if (u.hash && TOKEN_LIKE.test(safeDecode(u.hash))) u.hash = R;
    const segs = u.pathname.split("/");
    // Every segment holding something token-like (including "SECRET;v=1" or "SECRET%2F"), wherever it sits...
    for (let i = 0; i < segs.length; i++) {
      if (segs[i] && TOKEN_LIKE.test(safeDecode(segs[i]!))) segs[i] = R;
    }
    // ...and always the last non-empty segment, the documented place for the token.
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i]) {
        segs[i] = R;
        break;
      }
    }
    u.pathname = segs.join("/");
    const out = decodeURI(u.toString());
    return absolute ? out : out.replace("http://placeholder.invalid", "");
  } catch {
    return "[unparseable url]";
  }
}
