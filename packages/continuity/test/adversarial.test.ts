// Regression tests for the adversarial review of 2026-12-09. Each test is the reviewer's repro,
// turned round to assert the fixed behaviour; each one failed on 0.3.1 + #10.
import { beforeEach, describe, expect, it } from "vitest";
import {
  Continuity,
  ContinuityError,
  MemoryStore,
  createTestClock,
  fakeLookup,
  fakeMoSms,
  fakeSms,
  fakeWhatsApp,
  sandboxOutbox,
  type Provider,
} from "../src/index.js";

const KE = "+254712345678";
const K_VICTIM = "victim-device-key-hash";
const K_ATTACKER = "attacker-device-key-hash";

beforeEach(() => {
  sandboxOutbox.length = 0;
});

function mk(providers?: Provider[], policy = {}) {
  const clock = createTestClock();
  const store = new MemoryStore(clock);
  const v = new Continuity({ mode: "sandbox", clock, store, policy, ...(providers ? { providers } : {}) });
  const events: Array<{ name: string; e: any }> = [];
  for (const n of ["hold.started", "hold.cleared", "veto.received", "breaker.tripped"] as const) {
    v.on(n, (e) => events.push({ name: n, e }));
  }
  return { v, clock, store, events };
}

const notices = () => sandboxOutbox.filter((o) => o.kind === "notice" && o.to === KE).length;
const no = (v: Continuity, text = "NO") =>
  v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text } });

/** The victim's account V is bound to the victim's device, committed. */
async function victimBound(v: Continuity, clock: { advance(d: string): void }) {
  const s = await v.start(KE, { appId: "app", context: { purpose: "signup", accountId: "V" }, device: { keyHash: K_VICTIM } });
  await v.sandbox.complete(s.id);
  await v.check(s.id, { deviceKeyHash: K_VICTIM });
  clock.advance("24h");
  expect((await v.check(s.id)).hold.active).toBe(false);
}

describe("F1: a new device on a bound number", () => {
  it("gets a notice and a veto, and a NO from the number stops it", async () => {
    const { v, clock } = mk([fakeWhatsApp(), fakeSms(), fakeLookup()]);
    await victimBound(v, clock);
    const before = notices();
    const sA = await v.start(KE, { appId: "app", context: { purpose: "signup" }, device: { keyHash: K_ATTACKER } });
    await v.sandbox.complete(sA.id);
    const rA = await v.check(sA.id, { deviceKeyHash: K_ATTACKER });
    expect(rA.hold.reasons).toContain("new_binding");
    expect(notices()).toBe(before + 1);

    expect(await no(v)).toMatchObject({ handled: true, id: sA.id, event: "veto" });
    clock.advance("72h");
    const after = await v.check(sA.id);
    expect(after.vetoed).toBe(true);
    // The victim's binding stands: the victim's device still gets reuse.
    const sV = await v.start(KE, { appId: "app", context: { purpose: "new_device", accountId: "V" }, device: { keyHash: K_VICTIM } });
    expect(sV.method).toBe("reuse");
  });

  it("the existing device can reject the claim", async () => {
    const { v, clock, events } = mk([fakeWhatsApp(), fakeSms(), fakeLookup()]);
    await victimBound(v, clock);
    const sA = await v.start(KE, { appId: "app", device: { keyHash: K_ATTACKER } });
    await v.sandbox.complete(sA.id);
    await v.check(sA.id, { deviceKeyHash: K_ATTACKER });
    // A rejection from any other device does nothing.
    expect((await v.check(sA.id, { existingDeviceRejected: true, deviceKeyHash: K_ATTACKER })).vetoed).toBeUndefined();
    const r = await v.check(sA.id, { existingDeviceRejected: true, deviceKeyHash: K_VICTIM });
    expect(r.vetoed).toBe(true);
    expect(events.some((x) => x.name === "hold.cleared" && x.e.by === "veto")).toBe(true);
  });

  it("an unvetoed claim with no account never inherits the victim's account, so it gets no reuse on it", async () => {
    const { v, clock } = mk([fakeWhatsApp(), fakeSms(), fakeLookup()]);
    await victimBound(v, clock);
    const sA = await v.start(KE, { appId: "app", context: { purpose: "signup" }, device: { keyHash: K_ATTACKER } });
    await v.sandbox.complete(sA.id);
    await v.check(sA.id, { deviceKeyHash: K_ATTACKER });
    clock.advance("72h");
    expect((await v.check(sA.id)).hold.active).toBe(false);
    const sA3 = await v.start(KE, { appId: "app", context: { purpose: "new_device", accountId: "V" }, device: { keyHash: K_ATTACKER } });
    expect(sA3.method).not.toBe("reuse");
  });
});

describe("F2: reverse proofs can be phished or spoofed", () => {
  it("a missed call with a clean lookup is still held, with a notice", async () => {
    const { v } = mk([fakeMoSms(), fakeLookup()]);
    const s = await v.start(KE, { appId: "app", exclude: ["mo_sms"] });
    expect(s.method).toBe("missed_call");
    await v.webhook({ provider: "fakeMoSms", body: { type: "missed_call", from: KE } });
    const r = await v.check(s.id);
    expect(r.verified).toBe(true);
    expect(r.hold.reasons).toEqual(["weak_first_proof"]);
    expect(r.riskCaps.level).not.toBe("normal");
    expect(notices()).toBe(1);
  });
});

describe("F3: one missed-call verification in flight per number", () => {
  it("a second start for the number does not get a missed call, so the victim's call proves the victim's own", async () => {
    const { v } = mk([fakeMoSms(), fakeSms()]);
    // A missed call comes after the SMS code in the ladder, so the victim's start excludes SMS to get one.
    const sV = await v.start(KE, { appId: "wallet", device: { keyHash: K_VICTIM }, exclude: ["mo_sms", "sms_code"] });
    expect(sV.method).toBe("missed_call");
    const sA = await v.start(KE, { appId: "other-app", device: { keyHash: K_ATTACKER }, exclude: ["mo_sms"] });
    expect(sA.method).not.toBe("missed_call");
    const w = await v.webhook({ provider: "fakeMoSms", body: { type: "missed_call", from: KE } });
    expect(w).toMatchObject({ handled: true, id: sV.id });
  });

  it("with no other method, the second start is refused instead", async () => {
    const { v } = mk([fakeMoSms()]);
    await v.start(KE, { exclude: ["mo_sms"] });
    await expect(v.start(KE, { exclude: ["mo_sms"] })).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("falling back from a blocked missed call to SMS still goes through the breaker", async () => {
    let sent = 0;
    const sms: Provider = {
      name: "sms",
      methods: ["sms_code"],
      async start() {
        sent++;
        return {};
      },
      async check() {
        return { ok: false };
      },
    };
    const { v } = mk([fakeMoSms(), sms], { smsBudgetPerPrefixPerDay: 1 });
    expect((await v.start("+254712345600", { exclude: ["mo_sms", "missed_call"] })).method).toBe("sms_code");
    expect((await v.start(KE, { exclude: ["mo_sms"] })).method).toBe("missed_call");
    const second = await v.start(KE, { exclude: ["mo_sms"] });
    expect(second.method).not.toBe("missed_call");
    expect(second.method).not.toBe("sms_code");
    expect(sent).toBe(1);
  });

  it("once the call has proved it, the number can start a missed call again", async () => {
    const { v } = mk([fakeMoSms()]);
    const s1 = await v.start(KE, { exclude: ["mo_sms"] });
    await v.webhook({ provider: "fakeMoSms", body: { type: "missed_call", from: KE } });
    await v.check(s1.id);
    expect((await v.start(KE, { exclude: ["mo_sms"] })).method).toBe("missed_call");
  });
});

describe("F4: the SMS breaker reserves before sending", () => {
  it("budget 10, 200 parallel starts on one prefix: at most 10 SMS", async () => {
    let sent = 0;
    const sms: Provider = {
      name: "sms",
      methods: ["sms_code"],
      async start() {
        await new Promise((r) => setTimeout(r, 5));
        sent++;
        return {};
      },
      async check() {
        return { ok: false };
      },
    };
    const clock = createTestClock();
    const v = new Continuity({ mode: "sandbox", clock, store: new MemoryStore(clock), providers: [sms], policy: { smsBudgetPerPrefixPerDay: 10 } });
    const nums = Array.from({ length: 200 }, (_, i) => `+2547123${String(i).padStart(5, "0")}`);
    const out = await Promise.allSettled(nums.map((n) => v.start(n, { appId: "x" })));
    expect(sent).toBe(10);
    expect(out.filter((o) => o.status === "rejected" && (o.reason as ContinuityError).code === "BREAKER_OPEN").length).toBe(190);
  });
});

describe("F5: a slow wrong-code check can't undo a finished verification", () => {
  it("the record stays final and the NO reply still vetoes it", async () => {
    let releaseWrong!: () => void;
    const wrongGate = new Promise<void>((r) => (releaseWrong = r));
    const p: Provider = {
      name: "gate",
      methods: ["sms_code"],
      async start() {
        return {};
      },
      async check({ code }) {
        if (code !== "123456") await wrongGate;
        return { ok: code === "123456" };
      },
      async sendNotice() {},
      async parseWebhook(req) {
        return req.body as never;
      },
    };
    const { v } = mk([p, fakeLookup()]);
    const s = await v.start(KE, { appId: "app" });
    const wrong = v.check(s.id, { code: "999999" });
    const right = await v.check(s.id, { code: "123456" });
    expect(right.verified).toBe(true);
    releaseWrong();
    expect((await wrong).verified).toBe(true);
    expect((await v.check(s.id)).verified).toBe(true);
    expect(await v.webhook({ provider: "gate", body: { type: "message", channel: "sms", from: KE, text: "NO" } })).toMatchObject({
      handled: true,
      id: s.id,
    });
  });
});

describe("F6: one claim ending never removes another claim's veto", () => {
  it("the victim's own hold clearing leaves the NO reply to the attacker's claim working", async () => {
    const { v, clock } = mk([fakeSms(), fakeLookup()]);
    const sV = await v.start(KE, { appId: "app", device: { keyHash: K_VICTIM } });
    await v.check(sV.id, { code: "000000" });
    clock.advance("23h");
    const sA = await v.start(KE, { appId: "app", device: { keyHash: K_ATTACKER } });
    const rA = await v.check(sA.id, { code: "000000" });
    expect(rA.hold.reasons).toEqual(["new_binding", "weak_first_proof"]);
    clock.advance("1h");
    expect((await v.check(sV.id)).hold.active).toBe(false);
    expect(await no(v)).toMatchObject({ handled: true, id: sA.id });
    expect((await v.check(sA.id)).vetoed).toBe(true);
  });

  it("a NO vetoes every claim still held on the number, across apps", async () => {
    const { v } = mk([fakeSms(), fakeLookup()]);
    const a = await v.start(KE, { appId: "a1" });
    await v.check(a.id, { code: "000000" });
    const b = await v.start(KE, { appId: "a2" });
    await v.check(b.id, { code: "000000" });
    expect((await no(v)).handled).toBe(true);
    expect((await v.check(a.id)).vetoed).toBe(true);
    expect((await v.check(b.id)).vetoed).toBe(true);
  });

  it.each(["No.", "NO", "n", "Not me", "\uFF2E\uFF2F", "\u200BNO", '"no"', "nope!"])("%j is a veto", async (text) => {
    const { v } = mk([fakeSms(), fakeLookup()]);
    const s = await v.start(KE);
    await v.check(s.id, { code: "000000" });
    expect((await no(v, text)).handled).toBe(true);
  });
});

describe("F7: mode fails closed", () => {
  it("an unknown mode is refused", () => {
    expect(() => new Continuity({ mode: "production" as never })).toThrow(/mode must be "sandbox" or "live"/);
  });
  it("a real provider without a mode is refused", () => {
    const real: Provider = { name: "real", methods: ["sms_code"], async start() { return {}; }, async check() { return { ok: true }; } };
    expect(() => new Continuity({ providers: [real] })).toThrow(/without a mode/);
    expect(new Continuity({ mode: "sandbox", providers: [real] }).mode).toBe("sandbox");
  });
});

describe("F8: one finalize per verification", () => {
  it("20 parallel polls of a proved record run one lookup and send one notice", async () => {
    let lookups = 0;
    let sent = 0;
    const lk: Provider = {
      name: "lk",
      methods: [],
      async lookupSimSwap() {
        lookups++;
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("lookup timeout");
      },
    };
    const mo = { ...fakeMoSms(), sendNotice: async () => { sent++; } };
    const { v } = mk([mo, lk], { simSwapLookup: "auto" });
    const s = await v.start(KE, { appId: "a", context: { purpose: "new_device" } });
    await v.sandbox.complete(s.id);
    const results = await Promise.all(Array.from({ length: 20 }, () => v.check(s.id)));
    expect(lookups).toBe(1);
    expect(sent).toBe(1);
    // Every caller either sees the result or is told to check again.
    for (const r of results) expect(r.verified || r.pending).toBe(true);
    expect((await v.check(s.id)).verified).toBe(true);
  });
});

describe("F10: parallel first claims on an unbound number", () => {
  it("only one is the first claim; the other is held as new_binding", async () => {
    const lk: Provider = {
      name: "lk",
      methods: [],
      async lookupSimSwap() {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("timeout");
      },
    };
    const { v } = mk([fakeSms(), lk]);
    const sV = await v.start(KE, { appId: "app", device: { keyHash: K_VICTIM } });
    const sA = await v.start(KE, { appId: "app", device: { keyHash: K_ATTACKER } });
    const [rV, rA] = await Promise.all([v.check(sV.id, { code: "000000" }), v.check(sA.id, { code: "000000" })]);
    const reasons = [rV.hold.reasons, rA.hold.reasons];
    expect(reasons).toContainEqual(["weak_first_proof"]);
    expect(reasons).toContainEqual(["new_binding", "weak_first_proof"]);
  });
});

describe("provider-side attempt limit", () => {
  it("closes the verification, so later checks don't call the provider again", async () => {
    let calls = 0;
    const p: Provider = {
      name: "p",
      methods: ["sms_code"],
      async start() {
        return {};
      },
      async check() {
        calls++;
        throw new ContinuityError("TOO_MANY_ATTEMPTS", "provider says too many");
      },
    };
    const { v } = mk([p]);
    const s = await v.start(KE);
    await expect(v.check(s.id, { code: "1" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    await expect(v.check(s.id, { code: "2" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    expect(calls).toBe(1);
  });
});

describe("commit keeps the verification time", () => {
  it("a binding committed late doesn't restart the reuse window", async () => {
    const { v, clock } = mk([fakeSms(), fakeLookup()], { reuseMaxAgeDays: 2 });
    const s = await v.start(KE, { device: { keyHash: "devA" } });
    expect((await v.check(s.id, { code: "000000" })).hold.active).toBe(true);
    clock.advance("25h");
    expect((await v.check(s.id)).hold.active).toBe(false); // committed 25 h after the proof
    expect((await v.start(KE, { device: { keyHash: "devA" } })).method).toBe("reuse");
    clock.advance("24h"); // 49 h after the proof, 24 h after the commit
    expect((await v.start(KE, { device: { keyHash: "devA" } })).method).not.toBe("reuse");
  });
});
