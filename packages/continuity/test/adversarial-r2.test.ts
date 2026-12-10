// Regression tests for the second review round of PR #12 (2026-12-09). Each test is the
// reviewer's repro, turned round to assert the fixed behaviour.
import { beforeEach, describe, expect, it } from "vitest";
import {
  Continuity,
  ContinuityError,
  MemoryStore,
  africastalking,
  createTestClock,
  fakeLookup,
  fakeMoSms,
  fakeProvider,
  fakeSilent,
  fakeSms,
  sandboxOutbox,
  type Provider,
  type Store,
} from "../src/index.js";

const KE = "+254712345678";
const KA = "attacker-key";
const KV = "victim-key";

beforeEach(() => {
  sandboxOutbox.length = 0;
});

function mk(providers?: Provider[], policy = {}, store?: Store) {
  const clock = createTestClock();
  const st = store ?? new MemoryStore(clock);
  const v = new Continuity({ mode: "sandbox", clock, store: st, policy, ...(providers ? { providers } : {}) });
  const events: Array<{ name: string; e: any }> = [];
  for (const n of ["hold.started", "hold.cleared", "veto.received", "breaker.tripped"] as const) {
    v.on(n, (e) => events.push({ name: n, e }));
  }
  return { v, clock, store: st, events };
}
const no = (v: Continuity, text = "NO") =>
  v.webhook({ provider: "fakeMoSms", body: { type: "message", channel: "sms", from: KE, text } });
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A gate a test can close to hold one store write "in flight" (models network latency). */
class GatedStore extends MemoryStore {
  gate: Promise<void> | null = null;
  match: ((k: string, v: any) => boolean) | null = null;
  hits = 0;
  override async set<T>(key: string, value: T, ttl?: number) {
    if (this.match && this.match(key, value)) {
      this.match = null;
      this.hits++;
      await this.gate;
    }
    return super.set(key, value, ttl);
  }
}

describe("F-A: a provisional binding never relaxes a later claim's hold", () => {
  it("reverse: a second phished proof from the same device is still held, and NO undoes both", async () => {
    const { v } = mk([fakeMoSms(), fakeLookup()]);
    const s1 = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    expect(s1.method).toBe("mo_sms");
    await v.sandbox.complete(s1.id);
    expect((await v.check(s1.id, { deviceKeyHash: KA })).hold.reasons).toEqual(["weak_first_proof"]);
    const s2 = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.sandbox.complete(s2.id);
    const r2 = await v.check(s2.id, { deviceKeyHash: KA });
    expect(r2.verified).toBe(true);
    expect(r2.hold.active).toBe(true);
    expect(r2.riskCaps.level).not.toBe("normal");
    expect(r2.riskCaps.allowNewPayee).toBe(false);
    expect((await no(v)).handled).toBe(true);
    expect((await v.check(s1.id)).vetoed).toBe(true);
    expect((await v.check(s2.id)).vetoed).toBe(true);
    expect((await v.start(KE, { appId: "app", device: { keyHash: KA } })).method).not.toBe("reuse");
  });

  it("code: the claimant's own key is not an 'existing device' that can clear the hold", async () => {
    const { v } = mk([fakeSms(), fakeLookup()]);
    const s1 = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.check(s1.id, { code: "000000" });
    const s2 = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    const r2 = await v.check(s2.id, { code: "000000" });
    expect(r2.hold.active).toBe(true);
    expect(r2.hold.clearedBy).toEqual(["wait"]);
    const tried = await v.check(s2.id, { existingDeviceApproved: true, deviceKeyHash: KA });
    expect(tried.hold.active).toBe(true);
    expect(tried.riskCaps.level).not.toBe("normal");
  });

  it("a claim against a provisional binding is held at least as long as the provisional owner", async () => {
    const { v, clock } = mk([fakeMoSms(), fakeSms(), fakeLookup()]);
    const sA = await v.start(KE, { appId: "app", device: { keyHash: KA }, exclude: ["mo_sms", "missed_call"] });
    await v.check(sA.id, { code: "000000" }); // 24 h weak_first_proof
    clock.advance("23h");
    const sB = await v.start(KE, { appId: "app", device: { keyHash: KA }, exclude: ["mo_sms", "missed_call"] });
    const rB = await v.check(sB.id, { code: "000000" });
    expect(rB.hold.active).toBe(true);
    clock.advance("2h"); // the first claim's hold has ended; the second one has not
    expect((await v.check(sB.id)).hold.active).toBe(true);
  });

  it("an attacker's provisional device can't reject the real owner's later claim", async () => {
    const { v } = mk([fakeSms(), fakeLookup()]);
    const sA = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.check(sA.id, { code: "000000" });
    const sV = await v.start(KE, { appId: "app", device: { keyHash: KV } });
    await v.check(sV.id, { code: "000000" });
    const r = await v.check(sV.id, { existingDeviceRejected: true, deviceKeyHash: KA });
    expect(r.vetoed).not.toBe(true);
  });
});

describe("F-B: a device_unknown claim never inherits the bound account", () => {
  it("keyless binding of account V, then a keyed signup with no account: no reuse as V", async () => {
    const { v, clock } = mk([fakeSms(), fakeLookup()]);
    const sV = await v.start(KE, { appId: "app", context: { accountId: "V" } });
    await v.check(sV.id, { code: "000000" });
    clock.advance("24h");
    await v.check(sV.id);
    const sA = await v.start(KE, { appId: "app", context: { purpose: "signup" }, device: { keyHash: KA } });
    await v.check(sA.id, { code: "000000" });
    clock.advance("72h");
    await v.check(sA.id);
    const s = await v.start(KE, { appId: "app", context: { purpose: "step_up", accountId: "V" }, device: { keyHash: KA } });
    expect(s.method).not.toBe("reuse");
  });
});

describe("F-C: a failed finalize releases its fences", () => {
  it("a lookup failure under simSwapLookup=required can be retried, and doesn't make the number look claimed", async () => {
    let fail = true;
    const lk = fakeProvider({
      name: "flakyLookup",
      methods: [],
      lookup: () => {
        if (fail) {
          fail = false;
          throw new Error("timeout");
        }
        return { lastSimChangeAt: null };
      },
    });
    const { v } = mk([fakeMoSms(), lk], { simSwapLookup: "required" });
    const s = await v.start(KE, { appId: "app", device: { keyHash: KV } });
    await v.sandbox.complete(s.id);
    await expect(v.check(s.id, { deviceKeyHash: KV })).rejects.toThrow(/required/);
    const r = await v.check(s.id, { deviceKeyHash: KV });
    expect(r.verified).toBe(true);
    expect(r.hold.reasons).toEqual(["weak_first_proof"]); // still the first claim, not new_binding
  });
});

describe("F-D: a slow wrong-code write can't overwrite a finished verification", () => {
  it("the record stays final and the NO reply still vetoes it", async () => {
    let releaseWrong!: (b: { ok: boolean }) => void;
    const sms = fakeSms();
    const realCheck = sms.check!;
    sms.check = async (req) => (req.code === "111111" ? new Promise((r) => (releaseWrong = r)) : realCheck(req));
    const clock = createTestClock();
    const st = new GatedStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store: st, providers: [sms, fakeLookup()] });
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    const wrong = v.check(s.id, { code: "111111" });
    await tick();
    let release!: () => void;
    st.gate = new Promise((r) => (release = r));
    st.match = (k, val) => k === `ver:${s.id}` && val.status === "pending";
    releaseWrong({ ok: false });
    await tick();
    const right = await v.check(s.id, { code: "000000" });
    expect(right.verified).toBe(true);
    expect(right.hold.active).toBe(true);
    release();
    await wrong.catch(() => undefined);
    const vr = await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text: "NO" } });
    expect(vr).toMatchObject({ handled: true, id: s.id, event: "veto" });
    expect((await v.check(s.id)).vetoed).toBe(true);
  });
});

describe("Grok F4 / F7: late writes can't undo a finished verification", () => {
  it("a redelivered proof webhook that read the record before it finished changes nothing", async () => {
    const clock = createTestClock();
    const st = new GatedStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store: st, providers: [fakeMoSms(), fakeLookup()] });
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    // Hold the first delivery's "proved" write; the redelivery proves and the check finalizes.
    let release!: () => void;
    st.gate = new Promise((r) => (release = r));
    st.match = (k, val) => k === `ver:${s.id}` && val.status === "proved";
    const first = v.sandbox.complete(s.id);
    await tick();
    await v.sandbox.complete(s.id);
    const r = await v.check(s.id, { deviceKeyHash: KA });
    expect(r.verified).toBe(true);
    release();
    await first;
    expect((await no(v)).handled).toBe(true);
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("six parallel right codes: one finalizes, none closes it as failed", async () => {
    const { v } = mk([fakeSms(), fakeLookup()]);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    const out = await Promise.allSettled(Array.from({ length: 6 }, () => v.check(s.id, { code: "000000" })));
    for (const o of out) {
      if (o.status === "fulfilled") expect(o.value.verified || o.value.pending).toBe(true);
      else expect((o.reason as ContinuityError).code).toBe("TOO_MANY_ATTEMPTS");
    }
    const after = await v.check(s.id);
    expect(after.verified).toBe(true);
    expect(after.hold.active).toBe(true);
    const w = await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text: "NO" } });
    expect(w.handled).toBe(true);
  });

  it("five wrong codes in parallel still close it as failed", async () => {
    const { v } = mk([fakeSms(), fakeLookup()]);
    const s = await v.start(KE, { appId: "app" });
    await Promise.allSettled(Array.from({ length: 7 }, () => v.check(s.id, { code: "111111" })));
    await expect(v.check(s.id, { code: "000000" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });
});

describe("Grok F3 / M20: a NO at the end of a hold", () => {
  it("a NO at or after holdUntil is not reported as handled, and the binding commits", async () => {
    const { v, clock } = mk([fakeSms(), fakeMoSms(), fakeLookup()]);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA }, exclude: ["mo_sms", "missed_call"] });
    await v.check(s.id, { code: "000000" });
    clock.advance("24h");
    expect((await no(v)).handled).toBe(false);
    const r = await v.check(s.id);
    expect(r.vetoed).not.toBe(true);
    expect(r.hold.active).toBe(false);
  });

  it("a NO 1 ms before holdUntil wins, and the time-based commit then changes nothing", async () => {
    const { v, clock } = mk([fakeSms(), fakeMoSms(), fakeLookup()]);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA }, exclude: ["mo_sms", "missed_call"] });
    await v.check(s.id, { code: "000000" });
    clock.advance(24 * 3_600_000 - 1);
    expect((await no(v)).handled).toBe(true);
    clock.advance(1);
    expect((await v.check(s.id)).vetoed).toBe(true);
    expect((await v.start(KE, { appId: "app", device: { keyHash: KA } })).method).not.toBe("reuse");
  });
});

describe("F-E: a veto and an existing-device approval are settled once", () => {
  it("a NO that lands while the approval is committing either wins outright or is not reported as handled for that claim", async () => {
    const clock = createTestClock();
    const st = new GatedStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store: st, providers: [fakeSms(), fakeLookup()] });
    const vetoed: string[] = [];
    v.on("veto.received", (e) => vetoed.push(e.id));
    const s0 = await v.start(KE, { appId: "app", device: { keyHash: KV } });
    await v.check(s0.id, { code: "000000" });
    clock.advance("24h");
    await v.check(s0.id);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.check(s.id, { code: "000000" });
    let release!: () => void;
    st.gate = new Promise((r) => (release = r));
    st.match = (k) => k.startsWith("bind:");
    const approving = v.check(s.id, { existingDeviceApproved: true, deviceKeyHash: KV });
    await tick();
    await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text: "NO" } });
    release();
    await approving;
    const after = await v.check(s.id);
    // The approval took the fence first, so the claim is cleared and the NO did not veto it.
    expect(vetoed).not.toContain(s.id);
    expect(after.vetoed).not.toBe(true);
    expect(after.hold.active).toBe(false);
  });

  it("a NO that takes the fence first vetoes, and a later approval changes nothing", async () => {
    const { v, clock } = mk([fakeSms(), fakeLookup()]);
    const s0 = await v.start(KE, { appId: "app", device: { keyHash: KV } });
    await v.check(s0.id, { code: "000000" });
    clock.advance("24h");
    await v.check(s0.id);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.check(s.id, { code: "000000" });
    const w = await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text: "NO" } });
    expect(w.handled).toBe(true);
    const after = await v.check(s.id, { existingDeviceApproved: true, deviceKeyHash: KV });
    expect(after.vetoed).toBe(true);
    expect((await v.start(KE, { appId: "app", device: { keyHash: KA } })).method).not.toBe("reuse");
  });
});

describe("F-F: only a bare NO vetoes", () => {
  it.each(["No, it was me", "no worries that was me", "No problem", "NO STOP"])("%s does not veto", async (text) => {
    const { v } = mk([fakeSms(), fakeMoSms(), fakeLookup()]);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KV }, exclude: ["mo_sms", "missed_call"] });
    await v.check(s.id, { code: "000000" });
    const r = await no(v, text);
    expect(r.event).not.toBe("veto");
    expect((await v.check(s.id)).vetoed).not.toBe(true);
  });
});

describe("F-G: reuse doesn't renew itself", () => {
  it("reuse counts from the last phone proof, not the last reuse", async () => {
    const { v, clock } = mk([fakeSms(), fakeLookup()], { reuseMaxAgeDays: 30 });
    const s = await v.start(KE, { appId: "app", context: { accountId: "V" }, device: { keyHash: KV } });
    await v.check(s.id, { code: "000000" });
    clock.advance("24h");
    await v.check(s.id);
    clock.advance("20d");
    const r1 = await v.start(KE, { appId: "app", context: { accountId: "V" }, device: { keyHash: KV } });
    expect(r1.method).toBe("reuse");
    await v.check(r1.id);
    clock.advance("10d"); // 31 days after the code, 10 after the reuse
    const r2 = await v.start(KE, { appId: "app", context: { accountId: "V" }, device: { keyHash: KV } });
    expect(r2.method).not.toBe("reuse");
  });
});

describe("F-H: the missed-call lock tells the caller how long it lasts", () => {
  it("retryAfter covers the lock: once it has passed, a missed call can start again", async () => {
    const { v, clock } = mk([fakeMoSms()], { allowMethods: ["missed_call"] });
    await v.start(KE, { appId: "other-app" });
    let wait = 0;
    try {
      await v.start(KE, { appId: "app", device: { keyHash: KV } });
    } catch (e) {
      expect(e).toBeInstanceOf(ContinuityError);
      expect((e as ContinuityError).code).toBe("RATE_LIMITED");
      wait = (e as ContinuityError).retryAfter ?? 0;
    }
    expect(wait).toBeGreaterThan(0);
    clock.advance(`${wait - 1}s`);
    await expect(v.start(KE, { appId: "app" })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    clock.advance("2s");
    expect((await v.start(KE, { appId: "app" })).method).toBe("missed_call");
  });
});

describe("F-I: sends the provider refused are refunded to the breaker", () => {
  it("INVALID_PHONE rejections don't close the prefix for real users", async () => {
    const bad = fakeSms({ name: "rejecting" });
    let reject = true;
    const realStart = bad.start!;
    bad.start = async (req) => {
      if (reject) throw new ContinuityError("INVALID_PHONE", "unallocated");
      return realStart(req);
    };
    const { v, events } = mk([bad, fakeLookup()], { smsBudgetPerPrefixPerDay: 10 });
    for (let i = 0; i < 20; i++) {
      await expect(v.start(`+2547123400${String(i).padStart(2, "0")}`)).rejects.toMatchObject({ code: "INVALID_PHONE" });
    }
    reject = false;
    expect((await v.start(KE)).method).toBe("sms_code");
    expect(events.some((e) => e.name === "breaker.tripped")).toBe(false);
  });

  it("a send that may have gone out (a timeout) keeps its reservation", async () => {
    const flaky = fakeSms({ name: "flaky" });
    flaky.start = async () => {
      throw new Error("socket hang up");
    };
    const { v } = mk([flaky, fakeLookup()], { smsBudgetPerPrefixPerDay: 2 });
    for (let i = 0; i < 2; i++) {
      await expect(v.start(`+2547123400${String(i).padStart(2, "0")}`)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    }
    await expect(v.start(KE)).rejects.toMatchObject({ code: "BREAKER_OPEN" });
  });

  it("the breaker event fires once per prefix per day", async () => {
    const { v, events } = mk([fakeSms(), fakeLookup()], { smsBudgetPerPrefixPerDay: 1 });
    await v.start("+254712340000");
    for (let i = 1; i < 5; i++) await v.start(`+2547123400${String(i).padStart(2, "0")}`).catch(() => undefined);
    expect(events.filter((e) => e.name === "breaker.tripped").length).toBe(1);
  });
});

describe("F-J: providers need an explicit mode", () => {
  it("a plain provider config with no mode is refused", () => {
    expect(
      () => new Continuity({ providers: [{ name: "twilio", accountSid: "AC1234", authToken: "live-secret", verifySid: "VA1" }] }),
    ).toThrow(/without a mode/);
  });
  it("no providers and no mode is still the sandbox", () => {
    expect(new Continuity().mode).toBe("sandbox");
  });
});

describe("F-K: notices count against the SMS budget", () => {
  it("reverse-proof notices fill the prefix's budget, so SMS codes stop before the budget is exceeded", async () => {
    const { v } = mk([fakeMoSms(), fakeSms(), fakeLookup()], { smsBudgetPerPrefixPerDay: 2 });
    for (let i = 0; i < 2; i++) {
      const s = await v.start(`+2547123400${String(i).padStart(2, "0")}`);
      expect(s.method).toBe("mo_sms");
      await v.sandbox.complete(s.id);
      await v.check(s.id);
    }
    expect(sandboxOutbox.filter((o) => o.kind === "notice").length).toBe(2);
    // The prefix's budget is spent: no SMS code goes out (start falls back to a reverse flow).
    expect((await v.start(KE, { exclude: ["mo_sms", "missed_call"] })).method).not.toBe("sms_code");
    expect(sandboxOutbox.filter((o) => o.kind === "code").length).toBe(0);
  });
});

describe("notice and veto rules", () => {
  it("a new_binding claim alone (no weak proof) still gets a notice and a NO vetoes it", async () => {
    const US = "+14155550123";
    const { v, clock } = mk([fakeSilent(), fakeMoSms(), fakeLookup()]);
    const s0 = await v.start(US, { appId: "app", device: { keyHash: KV } });
    expect(s0.method).toBe("carrier_silent");
    await v.check(s0.id, { deviceKeyHash: KV });
    clock.advance("72h");
    await v.check(s0.id);
    sandboxOutbox.length = 0;
    const s = await v.start(US, { appId: "app", device: { keyHash: KA } });
    const r = await v.check(s.id, { deviceKeyHash: KA });
    expect(r.hold.reasons).toEqual(["new_binding"]);
    expect(sandboxOutbox.filter((o) => o.kind === "notice").length).toBe(1);
    const w = await v.webhook({ provider: "fakeMoSms", body: { type: "message", channel: "sms", from: US, text: "NO" } });
    expect(w.handled).toBe(true);
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("notice: false sends nothing, but NO still vetoes", async () => {
    const { v } = mk([fakeSms(), fakeMoSms(), fakeLookup()], { notice: false });
    const s = await v.start(KE, { appId: "app", device: { keyHash: KV }, exclude: ["mo_sms", "missed_call"] });
    await v.check(s.id, { code: "000000" });
    expect(sandboxOutbox.filter((o) => o.kind === "notice").length).toBe(0);
    expect((await no(v)).handled).toBe(true);
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("a veto registered under the 0.3 key (veto:<hash>) is still honoured", async () => {
    const clock = createTestClock();
    const store = new MemoryStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store, providers: [fakeSms(), fakeMoSms(), fakeLookup()] });
    const s = await v.start(KE, { appId: "app", device: { keyHash: KV }, exclude: ["mo_sms", "missed_call"] });
    await v.check(s.id, { code: "000000" });
    // Move this claim's slot to where 0.3 kept it, as a record written before the upgrade would be.
    const dump = JSON.parse(store.dump()) as Array<[string, unknown]>;
    const slots = dump.filter(([k]) => /^veto(N)?:/.test(k));
    for (const [k] of slots) await store.del(k);
    const hash = slots.find(([k]) => k.startsWith("vetoN:"))![0].split(":")[1]!;
    await store.set(`veto:${hash}`, [s.id], 72 * 3_600_000);
    expect((await no(v)).handled).toBe(true);
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("the app id is left out of the notice unless it is a plain short name", async () => {
    const { v } = mk([fakeSms(), fakeMoSms(), fakeLookup()]);
    const s1 = await v.start(KE, { appId: "Wallet", device: { keyHash: KV }, exclude: ["mo_sms", "missed_call"] });
    await v.check(s1.id, { code: "000000" });
    const s2 = await v.start("+254712345679", { appId: "Call +1 555 0100 now: https://x", exclude: ["mo_sms", "missed_call"] });
    await v.check(s2.id, { code: "000000" });
    const texts = sandboxOutbox.filter((o) => o.kind === "notice").map((o) => o.text);
    expect(texts[0]).toContain("for Wallet");
    expect(texts[1]).not.toContain("https");
  });

  it("an existing device can't reject a claim after its hold has ended", async () => {
    const { v, clock } = mk([fakeSms(), fakeLookup()]);
    const s0 = await v.start(KE, { appId: "app", device: { keyHash: KV } });
    await v.check(s0.id, { code: "000000" });
    clock.advance("24h");
    await v.check(s0.id);
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.check(s.id, { code: "000000" });
    clock.advance("73h");
    const r = await v.check(s.id, { existingDeviceRejected: true, deviceKeyHash: KV });
    expect(r.vetoed).not.toBe(true);
  });
});

describe("provider answers", () => {
  it("only ok === true verifies a code", async () => {
    const p: Provider = {
      name: "loose",
      methods: ["sms_code"],
      async start() {
        return {};
      },
      async check() {
        return { ok: "false" as never };
      },
    };
    const { v } = mk([p]);
    const s = await v.start(KE);
    const r = await v.check(s.id, { code: "123456" }).catch((e: ContinuityError) => e);
    expect(r instanceof ContinuityError ? r.code : (r as any).verified).not.toBe(true);
  });

  it("an unreadable SIM-change answer is unknown, not unchanged", async () => {
    const lk = fakeProvider({ name: "odd", methods: [], lookup: () => ({ lastSimChangeAt: "yesterday" as never }) });
    const { v } = mk([fakeMoSms(), lk], { simSwapLookup: "required" });
    const s = await v.start(KE, { appId: "app", context: { purpose: "new_device" } });
    await v.sandbox.complete(s.id);
    const r = await v.check(s.id).catch((e: ContinuityError) => e);
    // Either the required lookup refuses, or the claim is treated as unknown: never as a clean number.
    if (r instanceof ContinuityError) expect(r.code).toBe("LOOKUP_UNAVAILABLE");
    else expect(r.simEpochStatus).not.toBe("unchanged");
  });
});

describe("input limits", () => {
  const { v } = mk([fakeSms(), fakeLookup()]);
  it.each([
    ["appId", { appId: "x".repeat(129) }],
    ["appId", { appId: "a\u0000b" }],
    ["appId", { appId: "" }],
    ["accountId", { context: { accountId: "\ud800" } }],
    ["keyHash", { device: { keyHash: "k\n" } }],
  ])("start refuses a bad %s", async (_f, opts) => {
    await expect(v.start(KE, opts as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
  it("check refuses an oversized code or a non-string id", async () => {
    const s = await v.start("+254712345670");
    await expect(v.check(s.id, { code: "1".repeat(17) })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(v.check(42 as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
  it("well-formed text, emoji included, is accepted", async () => {
    await expect(v.start("+254712345671", { appId: "Café 🚀", context: { accountId: "user-1" } })).resolves.toBeDefined();
  });
});

describe("Africa's Talking in live mode", () => {
  it("refuses insecure_none callbacks outside the AT sandbox", () => {
    const store = { ...new MemoryStore(createTestClock()), persistent: true } as unknown as Store;
    expect(() =>
      africastalking({ username: "u", apiKey: "k", sandbox: false, store, webhookAuth: { mode: "insecure_none" } } as never),
    ).toThrow(/insecure_none/);
  });
});

describe("policy upper bounds", () => {
  it.each([
    ["holdHours", 1e10],
    ["epochHoldHours", 24 * 91],
    ["expiryMinutes", 1e12],
    ["reuseMaxAgeDays", 366],
    ["codeLength", 13],
  ])("%s = %s is refused before anything is sent", (k, val) => {
    expect(() => new Continuity({ policy: { [k]: val } })).toThrow(/must be at most/);
  });
  it("the defaults and the documented maxima are accepted", () => {
    expect(() => new Continuity({ policy: { holdHours: 24 * 90, epochHoldHours: 24 * 90, expiryMinutes: 1440 } })).not.toThrow();
  });
});

describe("no sealed number is left behind", () => {
  it("a stale in-flight write after the record is final doesn't keep the sealed number", async () => {
    let releaseWrong!: (b: { ok: boolean }) => void;
    const sms = fakeSms();
    const realCheck = sms.check!;
    sms.check = async (req) => (req.code === "111111" ? new Promise((r) => (releaseWrong = r)) : realCheck(req));
    const clock = createTestClock();
    const store = new MemoryStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store, providers: [sms, fakeLookup()] });
    const s = await v.start(KE, { appId: "app" });
    const wrong = v.check(s.id, { code: "111111" });
    await tick();
    expect((await v.check(s.id, { code: "000000" })).verified).toBe(true);
    releaseWrong({ ok: false });
    await wrong;
    expect(await store.get(`ver:${s.id}`)).toBeUndefined();
    expect(store.dump()).not.toContain("phoneSealed");
  });
});

/** Throws once on the first write whose key matches. */
class FailOnceStore extends MemoryStore {
  failOn: ((k: string, v: any) => boolean) | null = null;
  override async set<T>(key: string, value: T, ttl?: number) {
    if (this.failOn && this.failOn(key, value)) {
      this.failOn = null;
      throw new Error("store timeout");
    }
    return super.set(key, value, ttl);
  }
}

describe("Grok N1: a clear or veto whose write fails is finished later, not lost", () => {
  async function held() {
    const clock = createTestClock();
    const store = new FailOnceStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store, providers: [fakeSms(), fakeLookup()] });
    const s = await v.start(KE, { appId: "app", device: { keyHash: KA } });
    await v.check(s.id, { code: "000000" });
    const NO = () => v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text: "NO" } });
    return { v, clock, store, s, NO };
  }

  it("a NO whose save throws once still vetoes on redelivery", async () => {
    const { v, store, s, NO } = await held();
    store.failOn = (k, val) => k === `end:${s.id}` && val.status === "vetoed";
    await expect(NO()).rejects.toThrow(/store timeout/);
    expect((await NO()).handled).toBe(true);
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("a NO whose save throws once is finished by the next check, even after holdUntil", async () => {
    const { v, clock, store, s, NO } = await held();
    store.failOn = (k, val) => k === `end:${s.id}` && val.status === "vetoed";
    await expect(NO()).rejects.toThrow(/store timeout/);
    clock.advance("25h");
    const r = await v.check(s.id);
    expect(r.vetoed).toBe(true);
    expect((await v.start(KE, { appId: "app", device: { keyHash: KA } })).method).not.toBe("reuse");
  });

  it("a wait-commit whose binding write throws once commits on the next check, and a NO can't win after it", async () => {
    const { v, clock, store, s, NO } = await held();
    clock.advance("24h");
    store.failOn = (k) => k.startsWith("bind:");
    await expect(v.check(s.id)).rejects.toThrow(/store timeout/);
    const r = await v.check(s.id);
    expect(r.hold.active).toBe(false);
    expect(r.vetoed).not.toBe(true);
    expect((await NO()).handled).toBe(false);
    expect((await v.start(KE, { appId: "app", device: { keyHash: KA } })).method).toBe("reuse");
  });

  it("a commit whose record save throws after the binding landed is never turned into a veto", async () => {
    const { v, clock, store, s, NO } = await held();
    clock.advance("24h");
    store.failOn = (k, val) => k === `end:${s.id}` && val.holdActive === false;
    await expect(v.check(s.id)).rejects.toThrow(/store timeout/);
    expect((await NO()).handled).toBe(false);
    const r = await v.check(s.id);
    expect(r.hold.active).toBe(false);
    expect(r.vetoed).not.toBe(true);
  });
});

describe("Grok D1: the documented Africa's Talking setups construct", () => {
  const store = new MemoryStore(createTestClock());
  const persistent = Object.assign(Object.create(Object.getPrototypeOf(store)), store, { persistent: true }) as Store;
  it("sandbox endpoint with mode: sandbox", () => {
    const at = africastalking({ username: "sandbox", apiKey: "k", shortCode: "20880", sandbox: true, webhookAuth: { mode: "url_token", token: "t".repeat(32) } });
    expect(() => new Continuity({ mode: "sandbox", providers: [at], store: persistent, hmacKey: "k".repeat(32) })).not.toThrow();
    expect(() => new Continuity({ mode: "live", providers: [at], store: persistent, hmacKey: "k".repeat(32) })).toThrow(/sandbox-only/);
  });
  it("production endpoint with mode: live", () => {
    const at = africastalking({ username: "myapp", apiKey: "k", sandbox: false, store: persistent, webhookAuth: { mode: "url_token", token: "t".repeat(32) } });
    expect(() => new Continuity({ mode: "live", providers: [at], store: persistent, hmacKey: "k".repeat(32) })).not.toThrow();
  });
});
