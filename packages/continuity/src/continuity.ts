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
    this.mode = opts.mode ?? "sandbox";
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

    const candidates = (ignoreExclude: boolean) =>
      this.candidates(phone, device, binding, floor, now, magic, ignoreExclude ? new Set() : exclude);

    let list = candidates(false);
    if (list.length === 0) {
      const anyIgnoringFloor = this.candidates(phone, device, binding, 0, now, magic, exclude);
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

    // Pumping breaker (F3): checked on the method actually chosen, after every
    // filter (policy, device, exclude, floor). An SMS code is never sent on a
    // tripped prefix; switch to a reverse flow.
    const chosen = list[0]!.method;
    if (chosen === "sms_code" && (await this.breakerOpen(prefix, magic))) {
      await this.emitBreaker(prefix, now);
      list = list.filter((c) => c.method !== "sms_code");
      if (list.length === 0) {
        // Never refuse while a reverse flow exists, even one the user asked to skip.
        list = candidates(true).filter((c) => REVERSE_METHODS.includes(c.method));
      }
      if (list.length === 0) {
        throw new ContinuityError(
          "BREAKER_OPEN",
          "SMS budget for this prefix is spent today and no reverse flow is configured",
        );
      }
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
        // No fallback to a weaker method: the app decides what to do.
        // A ContinuityError from a real adapter (INVALID_PHONE, RATE_LIMITED, ...) keeps its code.
        if (e instanceof ContinuityError) throw e;
        throw new ContinuityError("PROVIDER_ERROR", `provider "${provider.name}" failed to start`, {
          provider: provider.name,
        });
      }
      if (res.ref !== undefined) rec.ref = res.ref;
      if (choice.method === "sms_code") {
        await this.store.incr(`brk:${prefix}:${dayOf(now)}`, 2 * DAY);
      }
      if (res.proved) rec.status = "proved";
      next = this.nextFor(choice.method, rec, res.target);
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
    const rec = await this.store.get<Verification>(`ver:${id}`);
    if (!rec) throw new ContinuityError("NOT_FOUND", "unknown or expired verification id");
    const now = this.clock.now();

    if (rec.status === "vetoed") return this.result(rec);
    if (rec.status === "final") {
      await this.refreshHold(rec, proof, now);
      return this.result(rec);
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
        if (rec.attempts >= this.policy.maxAttempts) {
          await this.close(rec, "failed");
          throw new ContinuityError("TOO_MANY_ATTEMPTS", "too many attempts; start a new one");
        }
        // Claim the attempt atomically before asking the provider. `rec` was read before this
        // call and is saved only after the provider answers, so parallel checks would all see the
        // same count; the store's atomic incr gives each call its own attempt number.
        const attempt = await this.store.incr(`att:${rec.id}`, this.inFlightTtl(rec, now));
        if (attempt > this.policy.maxAttempts) {
          rec.attempts = Math.max(rec.attempts, this.policy.maxAttempts);
          await this.close(rec, "failed");
          throw new ContinuityError("TOO_MANY_ATTEMPTS", "too many attempts; start a new one");
        }
        rec.attempts = Math.max(rec.attempts + 1, attempt);
        const provider = this.providerNamed(rec.provider);
        let ok = false;
        try {
          ok = (
            await provider?.check?.({
              method: rec.method,
              verificationId: rec.id,
              ...(rec.ref !== undefined ? { ref: rec.ref } : {}),
              ...(proof.code !== undefined ? { code: proof.code } : {}),
              ...(proof.token !== undefined ? { token: proof.token } : {}),
            })
          )?.ok ?? false;
        } catch (e) {
          await this.save(rec);
          if (e instanceof ContinuityError) throw e;
          throw new ContinuityError("PROVIDER_ERROR", `provider "${rec.provider}" failed to check`, {
            ...(rec.provider !== undefined ? { provider: rec.provider } : {}),
          });
        }
        if (!ok) {
          if (rec.attempts >= this.policy.maxAttempts) await this.close(rec, "failed");
          else await this.save(rec);
          return this.result(rec);
        }
        rec.status = "proved";
      } else {
        // Reverse flow: waiting for the user's message or call.
        return this.result(rec);
      }
    }

    await this.finalize(rec, now);
    return this.result(rec);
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

    if (ev.type === "message" && ev.channel === "sms" && /^\s*no\s*$/i.test(ev.text)) {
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
    const rec = await this.store.get<Verification>(`ver:${id}`);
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
    return { handled: true, id: rec.id, event: "proof" };
  }

  private async veto(fromHash: string): Promise<WebhookResult> {
    const id = await this.store.get<string>(`veto:${fromHash}`);
    const rec = id ? await this.store.get<Verification>(`ver:${id}`) : undefined;
    if (!rec || rec.status !== "final" || !rec.holdActive) return { handled: false, reason: "no_match" };
    rec.status = "vetoed";
    rec.holdActive = false;
    delete rec.pendingBinding;
    delete rec.phoneSealed;
    await this.save(rec);
    await this.store.del(`veto:${fromHash}`);
    const prov = await this.store.get<ProvisionalBinding>(provKey(rec.appId, fromHash));
    if (prov?.ownerId === rec.id) await this.store.del(provKey(rec.appId, fromHash));
    this.emit("veto.received", { id: rec.id, phone: rec.phoneHash });
    this.emit("hold.cleared", { id: rec.id, phone: rec.phoneHash, by: "veto" });
    return { handled: true, id: rec.id, event: "veto" };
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
        const rec = await this.store.get<Verification>(`ver:${id}`);
        if (!rec?.phoneSealed) return { handled: false, reason: "no_match" };
        const from = this.unseal(rec.phoneSealed);
        if (rec.method === "missed_call") return this.inbound({ type: "missed_call", from });
        const channel = rec.method === "whatsapp_reverse" ? "whatsapp" : "sms";
        return this.inbound({ type: "message", channel, from, text: `Verify ${rec.nonce ?? ""}` });
      },
    };
  }

  // ---------------------------------------------------------------- internals

  private async finalize(rec: Verification, now: number) {
    const phone = rec.phoneSealed ? this.unseal(rec.phoneSealed) : undefined;
    const committed = await this.store.get<Binding>(bindKey(rec.appId, rec.phoneHash));
    const provisional = committed ? undefined : await this.store.get<ProvisionalBinding>(provKey(rec.appId, rec.phoneHash));
    const binding = committed ?? provisional?.binding;
    const lookup = phone ? await this.lookup(rec, phone, now) : null;

    let status: SimEpochStatus = "unknown";
    let roaming = false;
    if (lookup) {
      const t = lookup.lastSimChangeAt ? new Date(lookup.lastSimChangeAt).getTime() : null;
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
        rec.existingDeviceKeyHash = binding.deviceKeyHash;
        if (otherAccount || rec.deviceKeyHash !== binding.deviceKeyHash) reasons.push("new_binding");
      } else if (otherAccount) {
        reasons.push("new_binding");
      } else {
        reasons.push("device_unknown");
      }
    }
    const confirmed = status === "unchanged";
    if (CODE_METHODS.includes(rec.method)) reasons.push("weak_first_proof");
    else if ((rec.method === "mo_sms" || rec.method === "missed_call") && !confirmed) reasons.push("weak_first_proof");
    else if (rec.method === "whatsapp_reverse" && rec.valueBearing && !confirmed) reasons.push("weak_first_proof");

    const epoch = reasons.some((r) => EPOCH_REASONS.includes(r));
    rec.status = "final";
    rec.simEpochStatus = status;
    rec.roaming = roaming;
    rec.reasons = sortReasons(reasons);
    rec.holdActive = reasons.length > 0;
    if (rec.holdActive) {
      rec.holdUntil = now + (epoch ? this.policy.epochHoldHours : this.policy.holdHours) * HOUR;
    }

    const newBinding: Binding = {
      boundAt: binding && !reasons.includes("new_binding") ? binding.boundAt : now,
      lastVerifiedAt: now,
      lastStrength: rec.strength,
      strongest: Math.max(binding?.strongest ?? 0, rec.strength),
      ...(rec.accountId !== undefined ? { accountId: rec.accountId } : binding?.accountId !== undefined ? { accountId: binding.accountId } : {}),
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
      if (!committed && !provisional) {
        await this.store.set(provKey(rec.appId, rec.phoneHash), { binding: newBinding, ownerId: rec.id });
      }
    } else {
      await this.store.set(bindKey(rec.appId, rec.phoneHash), newBinding);
      await this.store.del(provKey(rec.appId, rec.phoneHash));
    }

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
      if (rec.reasons.includes("weak_first_proof") && this.policy.notice && phone) {
        await this.sendNotice(rec, phone);
      }
    }
  }

  private async sendNotice(rec: Verification, phone: string) {
    const p = this.providers.find((x) => x.sendNotice && covers(x, phone));
    await this.store.set(`veto:${rec.phoneHash}`, rec.id, Math.max(1, (rec.holdUntil ?? 0) - this.clock.now()));
    if (p) {
      try {
        await p.sendNotice!(
          phone,
          `Your number was just used to sign up${rec.appId !== "default" ? ` for ${rec.appId}` : ""}. Not you? Reply NO.`,
        );
      } catch {
        // The notice is optional where the provider can't send it (DESIGN.md §3 row 4).
      }
    }
    if (this.mode === "sandbox" && rec.magic === "VETO") {
      await this.inbound({ type: "message", channel: "sms", from: phone, text: "NO" });
      Object.assign(rec, await this.store.get<Verification>(`ver:${rec.id}`));
    }
  }

  private async refreshHold(rec: Verification, proof: CheckProof, now: number) {
    if (!rec.holdActive) return;
    let by: ClearedBy | null = null;
    if (this.deviceCanClear(rec, proof)) by = "existing_device";
    else if (rec.holdUntil !== undefined && now >= rec.holdUntil) by = "wait";
    if (!by) return;
    rec.holdActive = false;
    if (rec.pendingBinding) {
      await this.store.set(bindKey(rec.appId, rec.phoneHash), { ...rec.pendingBinding, lastVerifiedAt: now });
      delete rec.pendingBinding;
      await this.store.del(provKey(rec.appId, rec.phoneHash));
    }
    await this.store.del(`veto:${rec.phoneHash}`);
    await this.save(rec);
    this.emit("hold.cleared", { id: rec.id, phone: rec.phoneHash, by });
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

  private async breakerOpen(prefix: string, magic: Magic | undefined): Promise<boolean> {
    if (this.mode === "sandbox" && magic === "BREAKER") return true;
    const n = (await this.store.get<number>(`brk:${prefix}:${dayOf(this.clock.now())}`)) ?? 0;
    return n >= this.policy.smsBudgetPerPrefixPerDay;
  }

  private async emitBreaker(prefix: string, now: number) {
    const day = dayOf(now);
    const key = `brkevt:${prefix}:${day}`;
    if (await this.store.get(key)) return;
    await this.store.set(key, 1, 2 * DAY);
    this.emit("breaker.tripped", { prefix, day });
  }

  private nextFor(method: Method, rec: Verification, target?: string): Next {
    switch (method) {
      case "sms_code":
      case "whatsapp_code":
        return { type: "enter_code", length: this.policy.codeLength };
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
      attemptsLeft: Math.max(0, this.policy.maxAttempts - rec.attempts),
    };
    if (rec.status === "pending" || (rec.status === "proved" && !verified)) {
      if (!CODE_METHODS.includes(rec.method)) out.pending = true;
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
    return (
      proof.existingDeviceApproved === true &&
      rec.existingDeviceKeyHash !== undefined &&
      proof.deviceKeyHash === rec.existingDeviceKeyHash
    );
  }

  /** Records still in flight live only until expiry plus the proof grace, so a sealed number can't outlive them. */
  private inFlightTtl(rec: Verification, now: number): number {
    return Math.max(1, rec.expiresAt + PROOF_GRACE_MS - now);
  }

  private async close(rec: Verification, status: "failed" | "expired") {
    rec.status = status;
    delete rec.phoneSealed;
    await this.save(rec);
  }

  private ttl(): number {
    return (Math.max(this.policy.holdHours, this.policy.epochHoldHours) + 24) * HOUR;
  }

  private async save(rec: Verification) {
    const inFlight = rec.status === "pending" || rec.status === "proved";
    await this.store.set(`ver:${rec.id}`, rec, inFlight ? this.inFlightTtl(rec, this.clock.now()) : this.ttl());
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
