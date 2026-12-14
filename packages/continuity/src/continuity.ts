import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { type Clock, systemClock } from "./clock.js";
import { ContinuityError } from "./errors.js";
import {
  MAGIC,
  defaultSandboxProviders,
  fakeSilent,
  knownProviderNames,
  simulateConfig,
} from "./fakes.js";
import { hmacPhone, homeMccs, isE164, prefixOf, sha256 } from "./phone.js";
import { resolvePolicy } from "./policy.js";
import { MemoryStore, type Store } from "./store.js";
import {
  CODE_METHODS,
  LADDER,
  METHOD_STRENGTH,
  REVERSE_METHODS,
  type CheckProof,
  type CheckResult,
  type ClearedBy,
  type ContinuityOptions,
  type DeviceInfo,
  type EventName,
  type EventPayloads,
  type Factor,
  type Hold,
  type HoldReason,
  type InboundEvent,
  type Method,
  type Mode,
  type Next,
  type Policy,
  type Provider,
  type ProviderConfig,
  type Purpose,
  type RiskCaps,
  type SimEpochStatus,
  type SimLookup,
  type StartOptions,
  type StartResult,
  type WebhookRequest,
  type WebhookResult,
} from "./types.js";

const HOUR = 3_600_000;
/** A reverse proof that arrived in time must be checked within this grace after expiry. */
const PROOF_GRACE_MS = 5 * 60_000;
const DAY = 24 * HOUR;

/** Holds that come from a change of SIM or device, not from a weak proof. */
const EPOCH_REASONS: HoldReason[] = ["sim_changed", "reuse_after_epoch", "new_binding"];
const SEVERITY: HoldReason[] = ["sim_changed", "reuse_after_epoch", "new_binding", "device_unknown", "weak_first_proof"];

const FACTOR_STRENGTH: Record<Factor, number> = {
  passkey: 4,
  device_key: 4,
  none: 0,
  ...METHOD_STRENGTH,
};

type Magic = keyof typeof MAGIC;

interface Binding {
  accountId?: string;
  deviceKeyHash?: string;
  boundAt: number;
  lastVerifiedAt: number;
  lastStrength: number;
  strongest: number;
  networkCode?: string;
}

/**
 * A binding claimed by a verification that is still held. It is not committed (so it never enables
 * reuse or raises the no-downgrade floor), but later verifications of the same number in the same
 * app are compared against it, so a new device or another account during the hold is still
 * `new_binding`. Dropped when that verification is vetoed; replaced by the committed binding when
 * its hold clears.
 */
interface ProvisionalBinding {
  binding: Binding;
  /** The verification whose pending binding this is. */
  ownerId: string;
}

interface Verification {
  id: string;
  appId: string;
  phoneHash: string;
  /** AES-GCM sealed number, kept only until the check is final (lookup and notice need it). */
  phoneSealed?: string;
  prefix: string;
  purpose: Purpose;
  accountId?: string;
  valueBearing: boolean;
  method: Method;
  strength: number;
  provider?: string;
  ref?: string;
  nonce?: string;
  deviceKeyHash?: string;
  magic?: Magic;
  status: "pending" | "proved" | "final" | "vetoed" | "failed" | "expired";
  attempts: number;
  createdAt: number;
  expiresAt: number;
  // set when final
  simEpochStatus?: SimEpochStatus;
  roaming?: boolean;
  reasons?: HoldReason[];
  holdActive?: boolean;
  holdUntil?: number;
  /** Device key of the binding that existed before this verification: the only device that may clear its hold. */
  existingDeviceKeyHash?: string;
  pendingBinding?: Binding;
}

type Handler<E extends EventName> = (e: EventPayloads[E]) => void;

export class Continuity {
  readonly mode: Mode;
  readonly policy: Policy;
  private readonly providers: Provider[];
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly hmacKey: Uint8Array;
  private readonly sealKey: Buffer;
  private readonly handlers = new Map<EventName, Set<Handler<EventName>>>();

  /**
   * Creates the router. Sandbox by default. `mode: "live"` needs an `hmacKey` of 32+ bytes,
   * a store that declares `persistent: true`, and real (non-sandbox) providers.
   */
  constructor(opts: ContinuityOptions = {}) {
    const mode: unknown = opts.mode;
    if (mode !== undefined && mode !== "sandbox" && mode !== "live") {
      // Fail closed: a typo or an env value such as "production" must never run the sandbox.
      throw new ContinuityError("INVALID_CONFIG", `mode must be "sandbox" or "live", got ${JSON.stringify(mode)}`);
    }
    if (mode === undefined && (opts.providers ?? []).some((p) => !isProvider(p) || !p.sandboxOnly)) {
      // Providers with no mode are almost always a forgotten mode: "live", which would otherwise
      // run with an in-memory store, a random per-process key and (for a plain provider config)
      // simulated sends where 000000 verifies any number.
      throw new ContinuityError(
        "INVALID_CONFIG",
        'providers were passed without a mode: set mode: "live" for production, or mode: "sandbox" to test',
      );
    }
    this.mode = mode ?? "sandbox";
    this.policy = resolvePolicy(opts.policy);
    this.clock = opts.clock ?? systemClock;

    if (this.mode === "live") {
      const key = opts.hmacKey === undefined ? undefined : toBytes(opts.hmacKey);
      if (!key || key.length < 32) {
        throw new ContinuityError("INVALID_CONFIG", "live mode needs an hmacKey of at least 32 bytes");
      }
      if (!opts.store || opts.store.persistent !== true) {
        throw new ContinuityError(
          "INVALID_CONFIG",
          "live mode needs a shared store that declares persistent: true; MemoryStore would lose holds and no-downgrade floors on restart",
        );
      }
      if (!opts.providers || opts.providers.length === 0) {
        throw new ContinuityError("INVALID_CONFIG", "live mode needs at least one provider");
      }
      for (const p of opts.providers) {
        if (!isProvider(p)) {
          throw new ContinuityError(
            "INVALID_CONFIG",
            `provider "${p.name}": a plain provider config is simulated in sandbox only; in live mode pass a Provider implementation such as africastalking({ ... })`,
          );
        }
        if (p.sandboxOnly) {
          throw new ContinuityError("INVALID_CONFIG", `provider "${p.name}" is sandbox-only`);
        }
      }
      this.hmacKey = key;
      this.providers = opts.providers as Provider[];
      this.store = opts.store;
    } else {
      this.hmacKey = opts.hmacKey === undefined ? randomBytes(32) : toBytes(opts.hmacKey);
      this.providers = (opts.providers ?? []).length
        ? (opts.providers ?? []).map((p) => {
            if (isProvider(p)) return p;
            const sim = simulateConfig(p);
            if (!sim) {
              throw new ContinuityError(
                "INVALID_CONFIG",
                `unknown provider "${p.name}"; known: ${knownProviderNames().join(", ")}`,
              );
            }
            return sim;
          })
        : defaultSandboxProviders();
      this.store = opts.store ?? new MemoryStore(this.clock);
    }
    this.sealKey = Buffer.from(hkdfSync("sha256", this.hmacKey, Buffer.alloc(0), "continuity/seal", 32));
  }

  // ---------------------------------------------------------------- start

  /**
   * Picks the best available proof for this number and device and starts it.
   * `phone` is E.164. `context.purpose: "recovery"` throws `RECOVERY_NOT_SUPPORTED`.
   * Returns the verification `id`, the chosen `method` and what the client should do (`next`).
   */
  async start(phone: string, opts: StartOptions = {}): Promise<StartResult> {
    if (opts.context?.purpose === "recovery") {
      throw new ContinuityError(
        "RECOVERY_NOT_SUPPORTED",
        "Continuity is for signup, new device and step-up only; recovery stays with the app's own policy",
      );
    }
    if (typeof phone !== "string" || !isE164(phone)) {
      throw new ContinuityError("INVALID_PHONE", "phone must be E.164, for example +254712345678");
    }
    checkText("appId", opts.appId, 128);
    checkText("context.accountId", opts.context?.accountId, 256);
    checkText("device.keyHash", opts.device?.keyHash, 256);
    const now = this.clock.now();
    const appId = opts.appId ?? "default";
    const purpose: Purpose = opts.context?.purpose ?? "signup";
    const phoneHash = hmacPhone(this.hmacKey, phone);
    const magic = this.magicOf(phone);

    const starts = await this.store.incr(`rl:${phoneHash}`, HOUR);
    if (starts > this.policy.maxStartsPerNumberPerHour) {
      throw new ContinuityError("RATE_LIMITED", "too many verifications for this number", {
        retryAfter: 3600,
      });
    }

    const binding = await this.store.get<Binding>(bindKey(appId, phoneHash));
    const floor = this.floor(purpose, opts, binding);
    const device = opts.device ?? {};
    const exclude = new Set(opts.exclude ?? []);
    const prefix = prefixOf(phone, this.policy.prefixDigits);

    const accountId = opts.context?.accountId;
    const candidates = (ignoreExclude: boolean) =>
      this.candidates(phone, device, binding, floor, now, magic, ignoreExclude ? new Set() : exclude, accountId);

    let list = candidates(false);
    if (list.length === 0) {
      const anyIgnoringFloor = this.candidates(phone, device, binding, 0, now, magic, exclude, accountId);
      if (anyIgnoringFloor.length > 0) {
        throw new ContinuityError(
          "DOWNGRADE_REFUSED",
          "this account holds a stronger factor than any phone proof available here; use it, or the app's recovery",
        );
      }
      throw new ContinuityError(
        "NO_PROVIDER_FOR_ROUTE",
        "no configured provider can verify this number on this device; nothing was sent",
      );
    }

    // Settle the method with two claims, each taken with the store's atomic incr before anything
    // is sent, so parallel starts can't all see room:
    //  - Pumping breaker (F3), on the method actually chosen after every filter (policy, device,
    //    exclude, floor): one SMS is reserved from the prefix's daily budget. An SMS code is never
    //    sent on a tripped prefix; switch to a reverse flow. A reservation is kept if the send fails,
    //    unless the provider refused it outright (INVALID_PHONE, RATE_LIMITED): then it is refunded.
    //  - Missed call: a call carries nothing but the caller's number, so two missed-call
    //    verifications in flight for one number can't be told apart. The first claims the
    //    number; a later one uses another method, or is refused.
    let smsReserved = false;
    let missedCallBlocked = false;
    let missedCallClaimed = false;
    for (;;) {
      const method = list[0]!.method;
      if (method === "sms_code" && !smsReserved) {
        smsReserved = true;
        if (await this.breakerReserve(prefix, magic, now)) {
          await this.emitBreaker(prefix, now);
          list = list.filter((c) => c.method !== "sms_code");
          if (list.length === 0) {
            // Never refuse while a reverse flow exists, even one the user asked to skip.
            list = candidates(true).filter(
              (c) => REVERSE_METHODS.includes(c.method) && !(missedCallBlocked && c.method === "missed_call"),
            );
          }
          if (list.length === 0) {
            throw new ContinuityError(
              "BREAKER_OPEN",
              "SMS budget for this prefix is spent today and no reverse flow is configured",
            );
          }
          continue;
        }
      }
      if (method === "missed_call" && !missedCallClaimed && !missedCallBlocked) {
        const claims = await this.store.incr(`mcc:${phoneHash}`, this.policy.expiryMinutes * 60_000 + PROOF_GRACE_MS);
        missedCallClaimed = claims === 1;
        if (claims > 1) {
          missedCallBlocked = true;
          list = list.filter((c) => c.method !== "missed_call");
          if (list.length === 0) {
            throw new ContinuityError("RATE_LIMITED", "a missed-call verification is already in flight for this number", {
              retryAfter: Math.ceil((this.policy.expiryMinutes * 60_000 + PROOF_GRACE_MS) / 1000),
            });
          }
          continue;
        }
      }
      break;
    }

    const choice = list[0]!;
    const id = `ver_${randomBytes(12).toString("base64url")}`;
    const rec: Verification = {
      id,
      appId,
      phoneHash,
      phoneSealed: this.seal(phone),
      prefix,
      purpose,
      valueBearing: opts.context?.valueBearing ?? false,
      method: choice.method,
      strength: choice.strength,
      status: "pending",
      attempts: 0,
      createdAt: now,
      expiresAt: now + this.policy.expiryMinutes * 60_000,
    };
    if (opts.context?.accountId !== undefined) rec.accountId = opts.context.accountId;
    if (device.keyHash !== undefined) rec.deviceKeyHash = device.keyHash;
    if (magic) rec.magic = magic;

    let next: Next;
    if (choice.method === "reuse") {
      rec.status = "proved";
      next = { type: "none" };
    } else {
      const provider = choice.provider!;
      rec.provider = provider.name;
      if (REVERSE_METHODS.includes(choice.method)) {
        rec.nonce = this.nonce(id, device.keyHash);
        await this.store.set(`nonce:${rec.nonce}`, id, this.inFlightTtl(rec, now));
      }
      let res;
      try {
        res = (await provider.start?.({
          phone,
          method: choice.method,
          verificationId: id,
          ...(rec.nonce !== undefined ? { nonce: rec.nonce } : {}),
        })) ?? {};
      } catch (e) {
        // Nothing is in flight: release the number for another missed call.
        if (choice.method === "missed_call") await this.store.del(`mcc:${phoneHash}`);
        // An SMS the provider refused outright was never sent: refund its breaker reservation.
        // Anything else (a timeout, a reset, a 5xx) may have gone out and keeps it.
        if (smsReserved && choice.method === "sms_code" && e instanceof ContinuityError && NOT_SENT.includes(e.code)) {
          await this.store.incr(`brkref:${prefix}:${dayOf(now)}`, 2 * DAY);
        }
        // No fallback to a weaker method: the app decides what to do.
        // A ContinuityError from a real adapter (INVALID_PHONE, RATE_LIMITED, ...) keeps its code.
        if (e instanceof ContinuityError) throw e;
        throw new ContinuityError("PROVIDER_ERROR", `provider "${provider.name}" failed to start`, {
          provider: provider.name,
        });
      }
      if (res.ref !== undefined) rec.ref = res.ref;
      if (res.proved) rec.status = "proved";
      next = this.nextFor(choice.method, rec, res.target, res.codeLength);
      if (choice.method === "missed_call") {
        await this.store.set(`mc:${phoneHash}`, id, this.inFlightTtl(rec, now));
      }
    }

    await this.save(rec);
    return {
      id,
      method: rec.method,
      next,
      expiresAt: new Date(rec.expiresAt),
      attemptsLeft: this.policy.maxAttempts,
    };
  }

  // ---------------------------------------------------------------- check

  /**
   * Confirms the proof (a typed `code`, a silent-flow `token`, or nothing for reverse flows)
   * and returns `verified`, `simEpochStatus`, `hold` and `riskCaps`.
   * Called again after the result is final, it reports whether a hold has ended
   * (by time, or at once with `existingDeviceApproved` plus the bound device's `deviceKeyHash`).
   */
  async check(id: string, proof: CheckProof = {}): Promise<CheckResult> {
    checkText("id", id, 64, true);
    checkText("code", proof.code, 16);
    checkText("token", proof.token, 512);
    checkText("deviceKeyHash", proof.deviceKeyHash, 256);
    const rec = await this.load(id);
    if (!rec) throw new ContinuityError("NOT_FOUND", "unknown or expired verification id");
    const now = this.clock.now();

    if (rec.status === "vetoed") return this.result(rec);
    if (rec.status === "final") {
      return this.result(await this.refreshHold(rec, proof, now));
    }
    if (rec.status === "failed") {
      throw new ContinuityError("TOO_MANY_ATTEMPTS", "this verification is closed; start a new one");
    }
    if (rec.status === "expired") {
      throw new ContinuityError("EXPIRED", "verification expired; start a new one");
    }
    const expired =
      (rec.status === "pending" && now > rec.expiresAt) ||
      (rec.status === "proved" && now > rec.expiresAt + PROOF_GRACE_MS);
    if (expired) {
      await this.close(rec, "expired");
      throw new ContinuityError("EXPIRED", "verification expired; start a new one");
    }

    const isCode = CODE_METHODS.includes(rec.method);
    if (isCode && proof.code === undefined && rec.status === "pending") {
      throw new ContinuityError("PROOF_MISMATCH", `method ${rec.method} needs { code }`);
    }
    if (!isCode && proof.code !== undefined) {
      // A code is never accepted in place of a stronger proof (no downgrade).
      throw new ContinuityError("PROOF_MISMATCH", `method ${rec.method} does not take a code`);
    }
    if (
      REVERSE_METHODS.includes(rec.method) &&
      rec.deviceKeyHash !== undefined &&
      proof.deviceKeyHash !== rec.deviceKeyHash
    ) {
      throw new ContinuityError(
        "PROOF_MISMATCH",
        "this verification is bound to the device that started it; pass the same deviceKeyHash",
      );
    }

    if (rec.status === "pending") {
      if (isCode || (rec.method === "carrier_silent" || rec.method === "flash_call")) {
        if (proof.code === undefined && proof.token === undefined) {
          return this.result(rec);
        }
        // Over the limit: refuse, but don't close here. An earlier attempt may still be waiting
        // for the provider with the right code; the record closes once every attempt is wrong.
        if (rec.attempts >= this.policy.maxAttempts) {
          throw new ContinuityError("TOO_MANY_ATTEMPTS", "too many attempts; start a new one");
        }
        // Claim the attempt atomically before asking the provider. `rec` was read before this
        // call and is saved only after the provider answers, so parallel checks would all see the
        // same count; the store's atomic incr gives each call its own attempt number.
        const attempt = await this.store.incr(`att:${rec.id}`, this.inFlightTtl(rec, now));
        if (attempt > this.policy.maxAttempts) {
          throw new ContinuityError("TOO_MANY_ATTEMPTS", "too many attempts; start a new one");
        }
        rec.attempts = Math.max(rec.attempts + 1, attempt);
        const provider = this.providerNamed(rec.provider);
        let ok = false;
        let closedByProvider = false;
        try {
          const answer = await provider?.check?.({
            method: rec.method,
            verificationId: rec.id,
            ...(rec.ref !== undefined ? { ref: rec.ref } : {}),
            ...(proof.code !== undefined ? { code: proof.code } : {}),
            ...(proof.token !== undefined ? { token: proof.token } : {}),
          });
          ok = answer?.ok === true;
          closedByProvider = !ok && answer?.closed === true;
        } catch (e) {
          // The provider's own attempt limit closes the verification too, so later checks
          // don't keep calling it.
          if (e instanceof ContinuityError && e.code === "TOO_MANY_ATTEMPTS") await this.close(rec, "failed");
          else await this.saveInFlight(rec);
          if (e instanceof ContinuityError) throw e;
          throw new ContinuityError("PROVIDER_ERROR", `provider "${rec.provider}" failed to check`, {
            ...(rec.provider !== undefined ? { provider: rec.provider } : {}),
          });
        }
        if (!ok) {
          // `rec` was read before the provider call; a parallel check may have finalized or
          // closed it since. Never write this stale copy over a record that has moved on.
          // Close as failed only when every allowed attempt has been answered wrong, so no right
          // code can still be in flight.
          // The provider may also have ended the verification itself (`closed`): then no right
          // code can pass any more, so close it now instead of offering attempts it will refuse.
          const wrong = await this.store.incr(`wrong:${rec.id}`, this.inFlightTtl(rec, now));
          const moved =
            closedByProvider || wrong >= this.policy.maxAttempts
              ? await this.close(rec, "failed")
              : await this.saveInFlight(rec);
          return this.result(moved ?? rec);
        }
        rec.status = "proved";
      } else {
        // Reverse flow: waiting for the user's message or call.
        return this.result(rec);
      }
    }

    return this.result(await this.finalize(rec, now));
  }

  // ---------------------------------------------------------------- events

  /**
   * Subscribes to `hold.started`, `hold.cleared`, `veto.received` or `breaker.tripped`.
   * Numbers in events are keyed hashes. Returns a function that unsubscribes.
   */
  on<E extends EventName>(event: E, handler: (e: EventPayloads[E]) => void): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<EventName>);
    return () => set.delete(handler as Handler<EventName>);
  }

  private emit<E extends EventName>(event: E, payload: EventPayloads[E]) {
    for (const h of this.handlers.get(event) ?? []) {
      try {
        h(payload);
      } catch {
        // A failing handler must not leave a verification half-written.
      }
    }
  }

  // ---------------------------------------------------------------- webhook

  /**
   * Turns a provider callback into a result. Live adapters must verify the
   * provider's signature inside `parseWebhook`.
   */
  /**
   * Turns a provider callback (inbound WhatsApp, MO-SMS, missed call, or a "NO" reply) into a result.
   * `req.provider` names the provider whose `parseWebhook` reads it.
   */
  async webhook(req: WebhookRequest): Promise<WebhookResult> {
    const provider = this.providerNamed(req.provider);
    if (!provider?.parseWebhook) return { handled: false, reason: "unknown_provider" };
    const ev = await provider.parseWebhook(req);
    if (!ev) return { handled: false, reason: "not_a_proof" };
    return this.inbound(ev);
  }

  private async inbound(ev: InboundEvent): Promise<WebhookResult> {
    if (!isE164(ev.from)) return { handled: false, reason: "no_match" };
    const fromHash = hmacPhone(this.hmacKey, ev.from);
    const now = this.clock.now();

    if (ev.type === "message" && ev.channel === "sms" && isVetoText(ev.text)) {
      return this.veto(fromHash);
    }

    let id: string | undefined;
    if (ev.type === "missed_call") {
      id = await this.store.get<string>(`mc:${fromHash}`);
    } else {
      const m = /\b([A-Z2-7]{8})\b/.exec(ev.text.toUpperCase());
      if (m) id = await this.store.get<string>(`nonce:${m[1]}`);
    }
    if (!id) return { handled: false, reason: "no_match" };
    const rec = await this.load(id);
    if (!rec || rec.status !== "pending") return { handled: false, reason: "no_match" };

    const wantChannel =
      rec.method === "whatsapp_reverse" ? "whatsapp" : rec.method === "mo_sms" ? "sms" : "call";
    const gotChannel = ev.type === "missed_call" ? "call" : ev.channel;
    if (wantChannel !== gotChannel) return { handled: false, reason: "wrong_channel" };
    // The proof must come from the number being verified: a phisher sending
    // the victim's nonce from another number proves nothing.
    if (fromHash !== rec.phoneHash) return { handled: false, reason: "sender_mismatch" };
    if (now > rec.expiresAt) return { handled: false, reason: "expired" };

    rec.status = "proved";
    await this.save(rec);
    if (ev.type === "missed_call") {
      await this.store.del(`mc:${fromHash}`);
      await this.store.del(`mcc:${fromHash}`);
    }
    return { handled: true, id: rec.id, event: "proof" };
  }

  /**
   * A "NO" from the number vetoes **every** claim on it that is still held, in every app.
   * Each held claim registered itself in a per-day slot when it was finalized (see
   * `registerVeto`), so one claim ending never removes another claim's veto.
   */
  private async veto(fromHash: string): Promise<WebhookResult> {
    const now = this.clock.now();
    const days = Math.ceil(Math.max(this.policy.holdHours, this.policy.epochHoldHours) / 24) + 1;
    const ids: string[] = [];
    // A claim held by 0.3.2 or earlier kept a single pointer.
    const legacy = await this.store.get<string>(`veto:${fromHash}`);
    if (legacy) ids.push(legacy);
    for (let d = 0; d <= days; d++) {
      const day = dayOf(now - d * DAY);
      const n = (await this.store.get<number>(`vetoN:${fromHash}:${day}`)) ?? 0;
      for (let i = 1; i <= n; i++) {
        const id = await this.store.get<string>(`veto:${fromHash}:${day}:${i}`);
        if (id) ids.push(id);
      }
    }
    let first: string | undefined;
    for (const id of new Set(ids)) {
      const rec = await this.load(id);
      if (!rec || rec.phoneHash !== fromHash) continue;
      if (await this.vetoRecord(rec, now)) first ??= rec.id;
    }
    return first ? { handled: true, id: first, event: "veto" } : { handled: false, reason: "no_match" };
  }

  /** Vetoes one held claim: it never commits, and its provisional binding is dropped. */
  private async vetoRecord(rec: Verification, now: number): Promise<boolean> {
    if (rec.status !== "final" || !rec.holdActive) return false;
    if (rec.holdUntil !== undefined && now >= rec.holdUntil) return false;
    // Same fence as clearing the hold: a veto that loses to a commit changes nothing and reports
    // nothing; one that wins means the commit never happens. A veto recorded earlier whose
    // writes failed is finished here (a redelivered NO).
    if ((await this.settle(rec.id, "veto")) !== "veto") return false;
    await this.applyVeto(rec);
    return true;
  }

  /**
   * Takes the clear-or-veto fence `settle:<id>` and records the decision in `settled:<id>`
   * before any side effect, so a decision whose writes fail (a store error, a crash) is finished
   * by the next caller instead of wedging the claim: the writes are idempotent. Returns the
   * decision to carry out, or null when another caller holds the fence and hasn't recorded one.
   */
  private async settle(id: string, want: Settled): Promise<Settled | null> {
    if ((await this.store.incr(`settle:${id}`, this.ttl())) === 1) {
      try {
        await this.store.set(`settled:${id}`, want, this.ttl());
      } catch (e) {
        await this.store.del(`settle:${id}`);
        throw e;
      }
      return want;
    }
    return (await this.store.get<Settled>(`settled:${id}`)) ?? null;
  }

  private async applyVeto(rec: Verification): Promise<void> {
    rec.status = "vetoed";
    rec.holdActive = false;
    delete rec.pendingBinding;
    delete rec.phoneSealed;
    await this.save(rec);
    const prov = await this.store.get<ProvisionalBinding>(provKey(rec.appId, rec.phoneHash));
    if (prov?.ownerId === rec.id) {
      await this.store.del(provKey(rec.appId, rec.phoneHash));
      await this.store.del(claimKey(rec.appId, rec.phoneHash));
    }
    this.emit("veto.received", { id: rec.id, phone: rec.phoneHash });
    this.emit("hold.cleared", { id: rec.id, phone: rec.phoneHash, by: "veto" });
  }

  // ---------------------------------------------------------------- sandbox helpers

  /** Sandbox-only helpers that act as the user. Throws in live mode. */
  get sandbox() {
    if (this.mode !== "sandbox") {
      throw new ContinuityError("INVALID_CONFIG", "sandbox helpers are not available in live mode");
    }
    return {
      /** Simulate the user completing a reverse flow (sends the right message from the right number). */
      complete: async (id: string): Promise<WebhookResult> => {
        const rec = await this.load(id);
        if (!rec?.phoneSealed) return { handled: false, reason: "no_match" };
        const from = this.unseal(rec.phoneSealed);
        if (rec.method === "missed_call") return this.inbound({ type: "missed_call", from });
        const channel = rec.method === "whatsapp_reverse" ? "whatsapp" : "sms";
        return this.inbound({ type: "message", channel, from, text: `Verify ${rec.nonce ?? ""}` });
      },
    };
  }

  // ---------------------------------------------------------------- internals

  private async finalize(rec: Verification, now: number): Promise<Verification> {
    // Only one caller makes the terminal transition (final, failed or expired): `fin:<id>` is the
    // fence, shared with close(). Parallel checks of a proved record would otherwise each run a
    // paid lookup and send a notice. Later callers report the stored record, which may still be
    // finishing ("pending: true", check again).
    if ((await this.store.incr(`fin:${rec.id}`, this.ttl())) > 1) {
      const cur = (await this.load(rec.id)) ?? rec;
      return cur.status === "pending" ? { ...cur, status: "proved" } : cur;
    }
    let claimTaken = false;
    try {
      const out = await this.finalizeClaimed(rec, now, () => (claimTaken = true));
      return out;
    } catch (e) {
      // Release the fences, so one transient failure (a lookup timeout, a store error) doesn't
      // wedge this verification or make the next first claim on the number look like a race.
      await this.store.del(`fin:${rec.id}`);
      if (claimTaken) await this.store.del(claimKey(rec.appId, rec.phoneHash));
      throw e;
    }
  }

  private async finalizeClaimed(rec: Verification, now: number, tookClaim: () => void): Promise<Verification> {
    const phone = rec.phoneSealed ? this.unseal(rec.phoneSealed) : undefined;
    const committed = await this.store.get<Binding>(bindKey(rec.appId, rec.phoneHash));
    let provisional = committed ? undefined : await this.store.get<ProvisionalBinding>(provKey(rec.appId, rec.phoneHash));
    let committedBinding = committed;
    // Claims on an unbound number race to be first. The first one keeps the provisional
    // binding; a claim that loses the race is checked against it, or held as new_binding when
    // the winner hasn't written it yet.
    let firstClaim = false;
    let racedFirstClaim = false;
    if (!committed && !provisional) {
      firstClaim = (await this.store.incr(claimKey(rec.appId, rec.phoneHash), this.ttl())) === 1;
      if (firstClaim) {
        tookClaim();
      } else {
        committedBinding = await this.store.get<Binding>(bindKey(rec.appId, rec.phoneHash));
        if (!committedBinding) provisional = await this.store.get<ProvisionalBinding>(provKey(rec.appId, rec.phoneHash));
        racedFirstClaim = !committedBinding && !provisional;
      }
    }
    const binding = committedBinding ?? provisional?.binding;
    // A provisional binding is a claim that is itself still held. It may add holds to later
    // claims, but it never relaxes one: it doesn't name "the existing device" (which could
    // otherwise approve its own hold or reject the owner's claim), it never grants the
    // same-device exemption, and a claim made against it is held at least as long as it is.
    const isCommitted = committedBinding !== undefined;
    let provisionalHoldUntil: number | undefined;
    if (!isCommitted && provisional) {
      const owner = await this.load(provisional.ownerId);
      if (owner?.holdActive && owner.holdUntil !== undefined) provisionalHoldUntil = owner.holdUntil;
    }
    const lookup = phone ? await this.lookup(rec, phone, now) : null;

    let status: SimEpochStatus = "unknown";
    let roaming = false;
    const changedAt = lookup ? simChangeTime(lookup) : undefined;
    if (lookup && changedAt !== undefined) {
      // `undefined` = the answer is missing or unreadable: the status stays unknown.
      const t = changedAt;
      if (binding) {
        status = t !== null && t > binding.boundAt ? "changed" : "unchanged";
      } else {
        status = t !== null && now - t < this.policy.simChangeWindowHours * HOUR ? "changed" : "unchanged";
      }
      // Roaming rule: a network change is an epoch change only within the home
      // MCC (a port), or when the lookup agrees; otherwise it only lowers caps.
      if (binding?.networkCode && lookup.networkCode && lookup.networkCode !== binding.networkCode) {
        const homes = phone ? homeMccs(phone) : null;
        const mcc = lookup.networkCode.slice(0, 3);
        if (homes?.includes(mcc)) status = "changed";
        else if (status !== "changed") roaming = true;
      }
    }

    const reasons: HoldReason[] = [];
    if (status === "changed") reasons.push(rec.method === "reuse" ? "reuse_after_epoch" : "sim_changed");
    if (binding) {
      // R1, failing closed, whatever the purpose. The library can't tell a
      // re-signup from a takeover; the app clears the hold with the existing
      // device, or it ends with time.
      //  - another account, or a key that differs from the bound one: new_binding (72 h)
      //  - the bound device had a key but this verification omits it: new_binding
      //    (an app that passes keys doesn't drop them; an attacker might)
      //  - the binding has no key (the app never passed one): device_unknown (24 h)
      //  - the same key: no device hold
      const otherAccount =
        binding.accountId !== undefined && rec.accountId !== undefined && binding.accountId !== rec.accountId;
      if (binding.deviceKeyHash !== undefined) {
        if (isCommitted) rec.existingDeviceKeyHash = binding.deviceKeyHash;
        if (otherAccount || rec.deviceKeyHash !== binding.deviceKeyHash) reasons.push("new_binding");
      } else if (otherAccount) {
        reasons.push("new_binding");
      } else {
        reasons.push("device_unknown");
      }
    } else if (racedFirstClaim) {
      reasons.push("new_binding");
    }
    // The device key is the bound one (committed bindings only).
    const sameDevice =
      isCommitted && binding?.deviceKeyHash !== undefined && rec.deviceKeyHash === binding.deviceKeyHash;
    // A code can be read out, and a reverse proof can be phished just as easily: the user is
    // talked into sending a prefilled message or ringing a number, and caller ID can be spoofed.
    // A clean SIM lookup says nothing about who asked for the proof. So both are held, unless
    // this is the bound device proving the number again for the same account (or attaching an
    // account to a binding that has none).
    const sameDeviceAndAccount =
      sameDevice && (binding!.accountId === undefined || binding!.accountId === rec.accountId);
    if (CODE_METHODS.includes(rec.method)) reasons.push("weak_first_proof");
    else if (REVERSE_METHODS.includes(rec.method) && !sameDeviceAndAccount) reasons.push("weak_first_proof");
    // A claim against a provisional binding is held, whatever its method.
    if (!isCommitted && provisional && reasons.length === 0) reasons.push("weak_first_proof");

    const epoch = reasons.some((r) => EPOCH_REASONS.includes(r));
    rec.status = "final";
    rec.simEpochStatus = status;
    rec.roaming = roaming;
    rec.reasons = sortReasons(reasons);
    rec.holdActive = reasons.length > 0;
    if (rec.holdActive) {
      rec.holdUntil = Math.max(
        now + (epoch ? this.policy.epochHoldHours : this.policy.holdHours) * HOUR,
        provisionalHoldUntil ?? 0,
      );
    }

    const newBinding: Binding = {
      boundAt: binding && !reasons.includes("new_binding") ? binding.boundAt : now,
      // `reuse` proves nothing new about the number, so it never renews the reuse window.
      lastVerifiedAt: rec.method === "reuse" && binding ? binding.lastVerifiedAt : now,
      lastStrength: rec.strength,
      strongest: Math.max(binding?.strongest ?? 0, rec.strength),
      // The bound account is kept only by the bound device itself. A claim from any other device
      // (or with no key) never inherits it: otherwise a signup with no account would, once its
      // hold ended, carry the previous owner's account with it.
      ...(rec.accountId !== undefined
        ? { accountId: rec.accountId }
        : sameDevice && binding?.accountId !== undefined
          ? { accountId: binding.accountId }
          : {}),
      // A verification that brings no device key must not erase the bound key:
      // otherwise an attacker could strip it and turn a 72 h hold into a 24 h one.
      ...(rec.deviceKeyHash !== undefined
        ? { deviceKeyHash: rec.deviceKeyHash }
        : binding?.deviceKeyHash !== undefined
          ? { deviceKeyHash: binding.deviceKeyHash }
          : {}),
      ...(lookup?.networkCode !== undefined ? { networkCode: lookup.networkCode } : binding?.networkCode !== undefined ? { networkCode: binding.networkCode } : {}),
    };
    if (status === "changed") newBinding.boundAt = now; // the new SIM epoch starts once the hold clears

    // The committed binding is written only when no hold is active, so a hold
    // can't be bypassed by verifying again; it is applied when the hold clears.
    // While it waits, the first claim on an unbound number is kept as a
    // provisional binding, so later verifications are still checked against it.
    if (rec.holdActive) {
      rec.pendingBinding = newBinding;
      if (firstClaim) {
        await this.store.set(provKey(rec.appId, rec.phoneHash), { binding: newBinding, ownerId: rec.id });
      }
      // Register the veto before the record says "final": a failure after this point can't
      // leave a held claim that nobody can veto. Every held claim gets one, notice or not.
      await this.registerVeto(rec, now);
    } else {
      await this.store.set(bindKey(rec.appId, rec.phoneHash), newBinding);
      await this.store.del(provKey(rec.appId, rec.phoneHash));
    }
    if (rec.method === "missed_call") await this.store.del(`mcc:${rec.phoneHash}`);

    delete rec.phoneSealed;
    await this.save(rec);

    if (rec.holdActive) {
      this.emit("hold.started", {
        id: rec.id,
        phone: rec.phoneHash,
        reason: rec.reasons[0]!,
        reasons: rec.reasons,
        until: new Date(rec.holdUntil!),
      });
      // Every held claim gets a notice, not only weak first proofs: a new device on a bound
      // number is the takeover case the owner most needs to hear about.
      if (this.policy.notice && phone) {
        await this.sendNotice(rec, phone, now);
      }
    }
    return rec;
  }

  /** Registers a held claim for a veto in its own slot, so other claims on the number keep theirs. */
  private async registerVeto(rec: Verification, now: number) {
    const day = dayOf(now);
    const slot = await this.store.incr(`vetoN:${rec.phoneHash}:${day}`, this.ttl());
    await this.store.set(`veto:${rec.phoneHash}:${day}:${slot}`, rec.id, Math.max(1, (rec.holdUntil ?? 0) - now));
  }

  private async sendNotice(rec: Verification, phone: string, now: number) {
    const p = this.providers.find((x) => x.sendNotice && covers(x, phone));
    const what = rec.purpose === "signup" ? "sign up" : "verify your number";
    // The app id goes into an SMS: only a plain short name is shown.
    const app = rec.appId !== "default" && SAFE_APP_NAME.test(rec.appId) ? ` for ${rec.appId}` : "";
    if (p) {
      // A notice is an SMS too: it counts against the prefix's daily budget (it is still sent).
      await this.store.incr(`brk:${rec.prefix}:${dayOf(now)}`, 2 * DAY);
      try {
        await p.sendNotice!(phone, `Your number was just used to ${what}${app}. Not you? Reply NO.`);
      } catch {
        // The notice is optional where the provider can't send it (DESIGN.md §3 row 4).
      }
    }
    if (this.mode === "sandbox" && rec.magic === "VETO") {
      await this.inbound({ type: "message", channel: "sms", from: phone, text: "NO" });
      Object.assign(rec, await this.load(rec.id));
    }
  }

  private async refreshHold(rec: Verification, proof: CheckProof, now: number): Promise<Verification> {
    if (!rec.holdActive) return rec;
    // A clear or veto was decided but its writes did not all land: finish it.
    const decided = await this.store.get<Settled>(`settled:${rec.id}`);
    if (decided) return this.applySettled(rec, decided);
    const ended = rec.holdUntil !== undefined && now >= rec.holdUntil;
    // The device bound before this claim can reject it while it is held, just as the number
    // can reply NO.
    if (proof.existingDeviceRejected === true && !ended && this.isExistingDevice(rec, proof)) {
      await this.vetoRecord(rec, now);
      return (await this.load(rec.id)) ?? rec;
    }
    let by: ClearedBy | null = null;
    if (this.deviceCanClear(rec, proof)) by = "existing_device";
    else if (ended) by = "wait";
    if (!by) return rec;
    // Clearing and vetoing are decided by one fence, `settle:<id>`: whichever comes first wins,
    // and the other changes nothing.
    const d = await this.settle(rec.id, by);
    if (!d) return (await this.load(rec.id)) ?? rec;
    return this.applySettled(rec, d);
  }

  private async applySettled(rec: Verification, d: Settled): Promise<Verification> {
    if (d === "veto") {
      await this.applyVeto(rec);
      return (await this.load(rec.id)) ?? rec;
    }
    const by: ClearedBy = d;
    rec.holdActive = false;
    if (rec.pendingBinding) {
      // Keep the time of the verification itself: committing later must not restart the
      // reuse window without a new proof.
      await this.store.set(bindKey(rec.appId, rec.phoneHash), rec.pendingBinding);
      delete rec.pendingBinding;
      const prov = await this.store.get<ProvisionalBinding>(provKey(rec.appId, rec.phoneHash));
      if (prov?.ownerId === rec.id) await this.store.del(provKey(rec.appId, rec.phoneHash));
    }
    // Veto slots are not deleted here: other held claims on the number keep their veto, and a
    // cleared claim can no longer be vetoed (the settle fence).
    await this.save(rec);
    this.emit("hold.cleared", { id: rec.id, phone: rec.phoneHash, by });
    return rec;
  }

  private async lookup(rec: Verification, phone: string, now: number): Promise<SimLookup | null> {
    if (this.policy.simSwapLookup === "off") return null;
    if (this.mode === "sandbox" && rec.magic === "SIM_CHANGED") {
      return { lastSimChangeAt: new Date(now - HOUR) };
    }
    const p = this.providers.find((x) => x.lookupSimSwap && covers(x, phone));
    if (!p) {
      if (this.policy.simSwapLookup === "required") {
        throw new ContinuityError("LOOKUP_UNAVAILABLE", "policy.simSwapLookup is \"required\" but no provider can look up this number");
      }
      return null;
    }
    // Cached only for low-value signups, never for new device or step-up (F1).
    const cacheable = rec.purpose === "signup" && !rec.valueBearing;
    const key = `lk:${rec.phoneHash}`;
    if (cacheable) {
      const hit = await this.store.get<SimLookup>(key);
      if (hit) return hit;
    }
    try {
      const ans = await p.lookupSimSwap!(phone);
      if (cacheable) await this.store.set(key, ans, this.policy.lookupCacheMinutes * 60_000);
      return ans;
    } catch {
      if (this.policy.simSwapLookup === "required") {
        throw new ContinuityError("LOOKUP_UNAVAILABLE", "policy.simSwapLookup is \"required\" and the SIM-swap lookup failed", {
          provider: p.name,
        });
      }
      return null; // no answer = no coverage, never "unchanged"
    }
  }

  private floor(purpose: Purpose, opts: StartOptions, binding: Binding | undefined): number {
    let f = FACTOR_STRENGTH[opts.context?.strongestFactor ?? "none"] ?? 0;
    if (purpose !== "signup" && binding) {
      const sameAccount =
        opts.context?.accountId === undefined ||
        binding.accountId === undefined ||
        binding.accountId === opts.context.accountId;
      if (sameAccount) f = Math.max(f, binding.strongest);
    }
    return f;
  }

  private candidates(
    phone: string,
    device: DeviceInfo,
    binding: Binding | undefined,
    floor: number,
    now: number,
    magic: Magic | undefined,
    exclude: Set<Method>,
    accountId?: string,
  ): Array<{ method: Method; strength: number; provider?: Provider }> {
    const out: Array<{ method: Method; strength: number; provider?: Provider }> = [];
    const allow = new Set(this.policy.allowMethods);
    const sandboxMagic = this.mode === "sandbox" ? magic : undefined;

    for (const method of LADDER) {
      if (!allow.has(method) || exclude.has(method)) continue;
      if ((sandboxMagic === "CODE_ONLY" || sandboxMagic === "VETO") && method !== "sms_code") continue;
      if (method === "reuse") {
        if (
          binding?.deviceKeyHash !== undefined &&
          device.keyHash === binding.deviceKeyHash &&
          // Reuse vouches for a device on this number, not for an account: when the app names an
          // account, the binding must already belong to it.
          (accountId === undefined || binding.accountId === accountId) &&
          now - binding.lastVerifiedAt <= this.policy.reuseMaxAgeDays * DAY &&
          binding.lastStrength >= floor
        ) {
          out.push({ method, strength: binding.lastStrength });
        }
        continue;
      }
      const strength = METHOD_STRENGTH[method];
      if (strength < floor) continue;
      if (!this.deviceCan(method, device)) continue;
      if (method === "sms_code" && device.simMcc) {
        // F3: the SMS tail fires only when the device's SIM is from the number's country.
        const homes = homeMccs(phone);
        if (homes && !homes.includes(device.simMcc)) continue;
      }
      let provider = this.cheapest(method, phone);
      if (!provider && sandboxMagic === "SILENT_OK" && method === "carrier_silent") {
        provider = fakeSilent({ prefixes: [phone] });
      }
      if (provider) out.push({ method, strength, provider });
    }
    if (sandboxMagic === "SILENT_OK") {
      const silent = out.find((c) => c.method === "carrier_silent");
      if (silent) return [silent, ...out.filter((c) => c !== silent)];
    }
    return out;
  }

  private deviceCan(method: Method, d: DeviceInfo): boolean {
    const feature = d.platform === "feature_phone";
    switch (method) {
      case "whatsapp_reverse":
      case "whatsapp_code":
        return !feature && d.whatsapp !== false;
      case "carrier_silent":
        return !feature;
      case "flash_call":
        return d.platform === "android";
      default:
        return true;
    }
  }

  private cheapest(method: Method, phone: string): Provider | undefined {
    let best: Provider | undefined;
    let bestCost = Infinity;
    for (const p of this.providers) {
      if (!p.methods.includes(method) || !covers(p, phone)) continue;
      const c = p.cost?.[method] ?? 1;
      if (c < bestCost) {
        best = p;
        bestCost = c;
      }
    }
    return best;
  }

  /** Claims one SMS from the prefix's daily budget. Returns true when the budget is spent (breaker open). */
  private async breakerReserve(prefix: string, magic: Magic | undefined, now: number): Promise<boolean> {
    if (this.mode === "sandbox" && magic === "BREAKER") return true;
    const day = dayOf(now);
    const n = await this.store.incr(`brk:${prefix}:${day}`, 2 * DAY);
    if (n <= this.policy.smsBudgetPerPrefixPerDay) return false;
    // Over budget: count back sends the provider refused outright (see start), so a burst of
    // bad numbers can't close a prefix for real users. A refund read late only makes this stricter.
    const refunded = (await this.store.get<number>(`brkref:${prefix}:${day}`)) ?? 0;
    return n - refunded > this.policy.smsBudgetPerPrefixPerDay;
  }

  private async emitBreaker(prefix: string, now: number) {
    const day = dayOf(now);
    // incr, not get-then-set: concurrent trips across instances emit once.
    if ((await this.store.incr(`brkevt:${prefix}:${day}`, 2 * DAY)) !== 1) return;
    this.emit("breaker.tripped", { prefix, day });
  }

  private nextFor(method: Method, rec: Verification, target?: string, providerCodeLength?: number): Next {
    switch (method) {
      case "sms_code":
      case "whatsapp_code": {
        // A provider that knows the length of the code it sent (Sinch's default is 4 digits) wins over the policy.
        const length =
          Number.isInteger(providerCodeLength) && providerCodeLength! >= 1 && providerCodeLength! <= 15
            ? providerCodeLength!
            : this.policy.codeLength;
        return { type: "enter_code", length };
      }
      case "whatsapp_reverse":
        return {
          type: "open_link",
          url: `https://wa.me/${(target ?? "").replace(/^\+/, "")}?text=${encodeURIComponent(`Verify ${rec.nonce}`)}`,
        };
      case "mo_sms":
        return { type: "open_link", url: `sms:${target ?? ""}?body=${encodeURIComponent(`Verify ${rec.nonce}`)}` };
      case "missed_call":
        return { type: "call_number", number: target ?? "" };
      case "carrier_silent":
      case "flash_call":
        return rec.status === "proved" ? { type: "none" } : { type: "wait_silent" };
      default:
        return { type: "none" };
    }
  }

  private result(rec: Verification): CheckResult {
    const verified = rec.status === "final";
    const reasons = rec.holdActive ? (rec.reasons ?? []) : [];
    const hold: Hold = {
      active: !!rec.holdActive,
      reason: reasons[0] ?? null,
      reasons,
      until: rec.holdActive && rec.holdUntil !== undefined ? new Date(rec.holdUntil) : null,
      clearedBy: rec.holdActive ? (rec.existingDeviceKeyHash !== undefined ? ["existing_device", "wait"] : ["wait"]) : [],
    };
    const out: CheckResult = {
      id: rec.id,
      verified,
      method: rec.method,
      simEpochStatus: rec.simEpochStatus ?? "unknown",
      hold,
      riskCaps: this.caps(rec, verified, reasons),
      attemptsLeft: rec.status === "failed" ? 0 : Math.max(0, this.policy.maxAttempts - rec.attempts),
    };
    // "pending": check again. A proved record is still being finalized (by a parallel check).
    if (rec.status === "proved" || (rec.status === "pending" && !CODE_METHODS.includes(rec.method))) {
      out.pending = true;
    }
    if (rec.status === "vetoed") out.vetoed = true;
    return out;
  }

  /** F7 damage caps and invariant 4, from what is known now. */
  private caps(rec: Verification, verified: boolean, reasons: HoldReason[]): RiskCaps {
    const make = (level: RiskCaps["level"], payee: boolean, cred: boolean, because: string[]): RiskCaps => {
      const c: RiskCaps = { level, allowNewPayee: payee, allowCredentialChange: cred, because };
      const lim = this.policy.caps[level];
      if (lim) {
        c.dailyValue = lim.dailyValue;
        c.currency = lim.currency;
      }
      return c;
    };
    if (!verified) return make("reversible_only", false, false, [rec.status === "vetoed" ? "vetoed" : "not_verified"]);
    if (reasons.some((r) => EPOCH_REASONS.includes(r))) return make("reversible_only", false, false, reasons);
    if (reasons.length) return make("reduced", false, false, reasons);
    if (rec.simEpochStatus === "unknown") return make("reduced", false, false, ["sim_unchecked"]);
    if (rec.roaming) return make("reduced", true, true, ["roaming"]);
    return make("normal", true, true, []);
  }

  private providerNamed(name: string | undefined): Provider | undefined {
    if (name === undefined) return undefined;
    return this.providers.find((p) => p.name === name) ?? (name === "fakeSilent" && this.mode === "sandbox" ? fakeSilent() : undefined);
  }

  private magicOf(phone: string): Magic | undefined {
    if (this.mode !== "sandbox") return undefined;
    for (const [k, v] of Object.entries(MAGIC)) if (v === phone) return k as Magic;
    return undefined;
  }

  private nonce(id: string, keyHash?: string): string {
    const raw = sha256(`${keyHash ?? randomBytes(16).toString("hex")}|${id}`);
    return base32(Buffer.from(raw, "base64url")).slice(0, 8);
  }

  /** Only a proof from the device bound before this verification can clear its hold (invariant 3). */
  private deviceCanClear(rec: Verification, proof: CheckProof): boolean {
    return proof.existingDeviceApproved === true && this.isExistingDevice(rec, proof);
  }

  private isExistingDevice(rec: Verification, proof: CheckProof): boolean {
    return rec.existingDeviceKeyHash !== undefined && proof.deviceKeyHash === rec.existingDeviceKeyHash;
  }

  /** Records still in flight live only until expiry plus the proof grace, so a sealed number can't outlive them. */
  private inFlightTtl(rec: Verification, now: number): number {
    return Math.max(1, rec.expiresAt + PROOF_GRACE_MS - now);
  }

  /**
   * Closes an in-flight record (failed or expired). Takes the same terminal fence as finalize,
   * so a parallel finalize and close can't both land: returns the stored record instead if
   * another call already made the terminal transition.
   */
  private async close(rec: Verification, status: "failed" | "expired"): Promise<Verification | undefined> {
    if ((await this.store.incr(`fin:${rec.id}`, this.ttl())) > 1) return this.load(rec.id);
    rec.status = status;
    delete rec.phoneSealed;
    await this.save(rec);
    if (rec.method === "missed_call") await this.store.del(`mcc:${rec.phoneHash}`);
    return undefined;
  }

  /**
   * Saves an in-flight copy and returns the terminal copy if one exists. An in-flight write can
   * never undo a terminal one: terminal records live under `end:<id>`, which `load` prefers.
   */
  private async saveInFlight(rec: Verification): Promise<Verification | undefined> {
    await this.save(rec);
    return this.store.get<Verification>(`end:${rec.id}`);
  }

  private ttl(): number {
    return (Math.max(this.policy.holdHours, this.policy.epochHoldHours) + 24) * HOUR;
  }

  /** The record: the terminal copy (`end:`) wins over the in-flight copy (`ver:`). */
  private async load(id: string): Promise<Verification | undefined> {
    return (await this.store.get<Verification>(`end:${id}`)) ?? (await this.store.get<Verification>(`ver:${id}`));
  }

  /**
   * In-flight records (pending, proved) go to `ver:<id>`; terminal ones (final, vetoed, failed,
   * expired) to `end:<id>`. Only the holder of a fence writes `end:` (fin: for the terminal
   * transition, settle: for veto or clear), so a stale in-flight write can't erase a result.
   */
  private async save(rec: Verification) {
    const inFlight = rec.status === "pending" || rec.status === "proved";
    if (inFlight) {
      await this.store.set(`ver:${rec.id}`, rec, this.inFlightTtl(rec, this.clock.now()));
      // A stale in-flight write that lands after the terminal one must not leave the sealed
      // number behind: drop the in-flight copy again.
      if (await this.store.get(`end:${rec.id}`)) await this.store.del(`ver:${rec.id}`);
    } else {
      await this.store.set(`end:${rec.id}`, rec, this.ttl());
      await this.store.del(`ver:${rec.id}`);
    }
  }

  private seal(phone: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.sealKey, iv);
    const ct = Buffer.concat([c.update(phone, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
  }

  private unseal(s: string): string {
    const b = Buffer.from(s, "base64url");
    const d = createDecipheriv("aes-256-gcm", this.sealKey, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
  }
}

function isProvider(p: Provider | ProviderConfig): p is Provider {
  return Array.isArray((p as Provider).methods);
}

function covers(p: Provider, phone: string): boolean {
  return !p.prefixes || p.prefixes.some((x) => phone.startsWith(x));
}

function bindKey(appId: string, phoneHash: string) {
  return `bind:${appId}:${phoneHash}`;
}

function provKey(appId: string, phoneHash: string) {
  return `prov:${appId}:${phoneHash}`;
}

/**
 * Caller-supplied strings end up in store keys, records and (appId) SMS text: bound their length
 * and refuse control characters and lone surrogates, which some stores and carriers mangle.
 */
function checkText(field: string, value: unknown, max: number, required = false): void {
  if (value === undefined && !required) return;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  ) {
    throw new ContinuityError("INVALID_INPUT", `${field} must be a non-empty string of at most ${max} printable characters`);
  }
}

/** What the clear-or-veto fence decided: a veto, or a clear and by whom. */
type Settled = "veto" | ClearedBy;

/** Provider error codes that prove nothing was sent. */
const NOT_SENT: readonly string[] = ["INVALID_PHONE", "RATE_LIMITED"];

function claimKey(appId: string, phoneHash: string) {
  return `claim:${appId}:${phoneHash}`;
}

/**
 * Is this SMS a veto? Only a short, exact reply counts ("NO", "No.", "n", "not me", "nope"),
 * after Unicode normalisation (full-width letters), with zero-width characters, quotes and
 * trailing punctuation removed. "No problem, it was me" is not a veto: one veto cancels every
 * claim held on the number, so a loose match would let the owner cancel their own.
 */
function isVetoText(text: string): boolean {
  const t = text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/["'`\u2018\u2019\u201C\u201D]/g, "")
    .replace(/[.!?,;:\s]+$/u, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return VETO_REPLIES.has(t);
}
const VETO_REPLIES = new Set(["no", "n", "nope", "not me"]);

/** App ids shown in a notice SMS: short plain names only. */
const SAFE_APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/;

/**
 * When the SIM last changed, from a lookup answer: a time in ms, `null` for "no change on
 * record", or `undefined` when the answer is missing or unreadable (the status stays unknown).
 */
function simChangeTime(l: SimLookup): number | null | undefined {
  if (l.lastSimChangeAt === null) return null;
  if (l.lastSimChangeAt === undefined) return undefined;
  const t = new Date(l.lastSimChangeAt as Date | string | number).getTime();
  return Number.isFinite(t) ? t : undefined;
}

function dayOf(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

function sortReasons(r: HoldReason[]): HoldReason[] {
  return [...new Set(r)].sort((a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b));
}

function toBytes(k: string | Uint8Array): Uint8Array {
  return typeof k === "string" ? Buffer.from(k, "utf8") : k;
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}
