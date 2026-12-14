// Regression tests for the third review (0.4.0, 2026-12-14). Each test is the reviewer's repro,
// turned round to assert the fixed behaviour.
import { beforeEach, describe, expect, it } from "vitest";
import {
  Continuity,
  ContinuityError,
  METHOD_STRENGTH,
  MemoryStore,
  createTestClock,
  fakeMoSms,
  fakeSms,
  sandboxOutbox,
  type Provider,
} from "../src/index.js";

const KE = "+254712345678";

beforeEach(() => {
  sandboxOutbox.length = 0;
});

function mk(providers: Provider[] | Array<Record<string, unknown>>, policy = {}) {
  const clock = createTestClock();
  const v = new Continuity({ mode: "sandbox", clock, store: new MemoryStore(clock), policy, providers: providers as Provider[] });
  return { v, clock };
}

describe("missed call ranks below an SMS code (caller ID can be spoofed)", () => {
  it("strength order", () => {
    expect(METHOD_STRENGTH.missed_call).toBeLessThan(METHOD_STRENGTH.sms_code);
    expect(METHOD_STRENGTH.mo_sms).toBeGreaterThan(METHOD_STRENGTH.sms_code);
  });

  it("an account whose strongest factor is a missed call can still use an SMS code", async () => {
    const { v } = mk([fakeSms()]);
    const s = await v.start(KE, { appId: "app", context: { purpose: "step_up", strongestFactor: "missed_call" } });
    expect(s.method).toBe("sms_code");
  });

  it("an account that holds an SMS code or better is not offered a missed call", async () => {
    const { v } = mk([fakeSms(), fakeMoSms()], { allowMethods: ["missed_call", "sms_code"] });
    const s = await v.start(KE, { appId: "app", context: { purpose: "step_up", strongestFactor: "sms_code" } });
    expect(s.method).toBe("sms_code");
  });

  it("a number first bound by a missed call does not refuse SMS later (the binding's floor stays low)", async () => {
    const { v, clock } = mk([fakeSms(), fakeMoSms()], { allowMethods: ["missed_call", "sms_code"] });
    const ctx = { appId: "app", context: { purpose: "signup" as const, accountId: "acct1" }, device: { keyHash: "devA" } };
    const s = await v.start(KE, { ...ctx, exclude: ["sms_code"] });
    expect(s.method).toBe("missed_call");
    await v.webhook({ provider: "fakeMoSms", body: { type: "missed_call", from: KE } });
    const r = await v.check(s.id, { deviceKeyHash: "devA" });
    expect(r.verified).toBe(true);
    expect(r.hold.reasons).toContain("weak_first_proof");
    clock.advance("25h");
    expect((await v.check(s.id, { deviceKeyHash: "devA" })).hold.active).toBe(false);
    // Later step-up on the same account, where only SMS is available.
    const s2 = await v.start(KE, {
      appId: "app",
      context: { purpose: "step_up", accountId: "acct1" },
      device: { keyHash: "devA" },
      exclude: ["missed_call", "reuse"],
    });
    expect(s2.method).toBe("sms_code");
  });
});

describe("missed call is last in the ladder", () => {
  it("with SMS and missed call both available, a signup gets the SMS code", async () => {
    const { v } = mk([fakeSms(), fakeMoSms()], { allowMethods: ["missed_call", "sms_code"] });
    expect((await v.start(KE, { appId: "app", context: { purpose: "signup" } })).method).toBe("sms_code");
  });

  it("when the prefix's SMS budget is spent, it falls back to a missed call", async () => {
    const { v } = mk([fakeSms(), fakeMoSms()], { allowMethods: ["missed_call", "sms_code"], smsBudgetPerPrefixPerDay: 1 });
    expect((await v.start("+254712345600", { appId: "app" })).method).toBe("sms_code");
    expect((await v.start(KE, { appId: "app" })).method).toBe("missed_call");
  });
});

describe("a provider that ends the verification (throws TOO_MANY_ATTEMPTS)", () => {
  it("closes it: later checks throw TOO_MANY_ATTEMPTS without calling the provider", async () => {
    let calls = 0;
    const p: Provider = {
      name: "closing",
      methods: ["sms_code"],
      async start() {
        return { ref: "r1" };
      },
      async check() {
        calls++;
        throw new ContinuityError("TOO_MANY_ATTEMPTS", "vendor closed it", { provider: "closing" });
      },
    };
    const { v } = mk([p]);
    const s = await v.start(KE, { appId: "app" });
    await expect(v.check(s.id, { code: "123456" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    await expect(v.check(s.id, { code: "123456" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    expect(calls).toBe(1);
  });
});

describe("sandbox simulation of a named config has the real adapter's methods, lookup and notice", () => {
  for (const name of ["twilio", "vonage", "sinch"]) {
    it(`${name}: SMS code only, no SIM lookup, no notice`, async () => {
      const { v } = mk([{ name }]);
      const s = await v.start(KE, { appId: "app", context: { purpose: "signup", accountId: "a1" }, device: { keyHash: "k1" } });
      expect(s.method).toBe("sms_code");
      const r = await v.check(s.id, { code: "000000" });
      expect(r.verified).toBe(true);
      expect(r.simEpochStatus).toBe("unknown");
      expect(r.riskCaps.level).toBe("reduced");
      expect(sandboxOutbox.filter((x) => x.kind === "notice")).toHaveLength(0);
    });
  }

  it("africastalking: sends the notice, has no SIM lookup", async () => {
    const { v } = mk([{ name: "africastalking" }], { allowMethods: ["sms_code"] });
    const s = await v.start(KE, { appId: "app", context: { purpose: "signup", accountId: "a1" } });
    const r = await v.check(s.id, { code: "000000" });
    expect(r.verified).toBe(true);
    expect(r.simEpochStatus).toBe("unknown");
    expect(sandboxOutbox.filter((x) => x.kind === "notice")).toHaveLength(1);
  });
});
