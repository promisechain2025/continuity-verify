import { beforeEach, describe, expect, it } from "vitest";
import {
  ContinuityError,
  MAGIC,
  SANDBOX_CODE,
  fakeLookup,
  fakeMoSms,
  fakeSms,
  fakeWhatsApp,
  sandboxOutbox,
} from "../src/index.js";
import { KE, KE2, US, make } from "./helpers.js";

beforeEach(() => {
  sandboxOutbox.length = 0;
});

describe("ladder", () => {
  it("picks reverse WhatsApp for a Kenyan number by default (no silent auth in Africa)", async () => {
    const { v } = make();
    const s = await v.start(KE, { appId: "myapp" });
    expect(s.method).toBe("whatsapp_reverse");
    expect(s.next.type).toBe("open_link");
    if (s.next.type === "open_link") expect(s.next.url).toMatch(/^https:\/\/wa\.me\/15550100001\?text=Verify%20[A-Z2-7]{8}$/);
    expect(sandboxOutbox).toHaveLength(0); // nothing paid goes out
  });

  it("picks carrier silent auth where a provider covers it", async () => {
    const { v } = make();
    const s = await v.start(US);
    expect(s.method).toBe("carrier_silent");
    expect(s.next).toEqual({ type: "none" });
    const r = await v.check(s.id);
    expect(r.verified).toBe(true);
    expect(r.hold.active).toBe(false);
  });

  it("uses MO-SMS on a feature phone (no WhatsApp, no silent)", async () => {
    const { v } = make();
    const s = await v.start(KE, { device: { platform: "feature_phone" } });
    expect(s.method).toBe("mo_sms");
    expect(s.next.type).toBe("open_link");
  });

  it("never picks an SMS code while a non-relayable proof is available", async () => {
    const { v } = make();
    for (const device of [{}, { platform: "android" as const }, { platform: "ios" as const }, { platform: "feature_phone" as const }]) {
      const s = await v.start(`+2547123400${Object.keys(device).length}${device.platform?.length ?? 0}`, { device });
      expect(s.method).not.toBe("sms_code");
    }
  });

  it("falls to an SMS code only when nothing else can reach the user", async () => {
    const { v } = make({ providers: [fakeSms()] });
    const s = await v.start(KE);
    expect(s.method).toBe("sms_code");
    expect(s.next).toEqual({ type: "enter_code", length: 6 });
  });

  it("respects policy.allowMethods", async () => {
    const { v } = make({ policy: { allowMethods: ["mo_sms", "sms_code"] } });
    expect((await v.start(KE)).method).toBe("mo_sms");
  });

  it("refuses with NO_PROVIDER_FOR_ROUTE, never a silent fallback", async () => {
    const { v } = make({ providers: [fakeSms({ prefixes: ["+234"] })] });
    await expect(v.start(KE)).rejects.toMatchObject({ code: "NO_PROVIDER_FOR_ROUTE" });
  });

  it("F3: no SMS when the device SIM is from another country", async () => {
    const { v } = make({ providers: [fakeSms()] });
    await expect(v.start(KE, { device: { simMcc: "621" } })).rejects.toMatchObject({ code: "NO_PROVIDER_FOR_ROUTE" });
    expect((await v.start(KE2, { device: { simMcc: "639" } })).method).toBe("sms_code");
  });

  it("rejects non-E.164 numbers", async () => {
    const { v } = make();
    for (const bad of ["0712345678", "+0712345678", "+25471", "254712345678", ""]) {
      await expect(v.start(bad)).rejects.toMatchObject({ code: "INVALID_PHONE" });
    }
  });

  it("errors are ContinuityError with a stable code", async () => {
    const { v } = make();
    const e = await v.start("nope").catch((x) => x);
    expect(e).toBeInstanceOf(ContinuityError);
    expect(e.code).toBe("INVALID_PHONE");
  });

  it("simulates named provider configs in sandbox (quickstart)", async () => {
    const { v } = make({ providers: [{ name: "twilio", accountSid: "AC_test", authToken: "x", verifySid: "VA_test" }] });
    const s = await v.start(KE, { appId: "myapp", device: { whatsapp: false } });
    expect(s.method).toBe("sms_code");
    const r = await v.check(s.id, { code: SANDBOX_CODE });
    expect(r.verified).toBe(true);
  });

  it("rejects unknown provider names", () => {
    expect(() => make({ providers: [{ name: "nosuch" }] })).toThrow(/unknown provider/);
  });
});

describe("signup-only rule", () => {
  it("throws RECOVERY_NOT_SUPPORTED and sends nothing", async () => {
    const { v, store } = make();
    await expect(v.start(MAGIC.CODE_ONLY, { context: { purpose: "recovery" } })).rejects.toMatchObject({
      code: "RECOVERY_NOT_SUPPORTED",
    });
    expect(sandboxOutbox).toHaveLength(0);
    expect(store.dump()).toBe("[]");
  });
});

describe("rate limits, expiry, attempts", () => {
  it("rate-limits starts per number", async () => {
    const { v } = make();
    for (let i = 0; i < 5; i++) await v.start(KE);
    await expect(v.start(KE)).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfter: 3600 });
  });

  it("expires after 10 minutes", async () => {
    const { v, clock } = make();
    const s = await v.start(MAGIC.CODE_ONLY);
    clock.advance("11m");
    await expect(v.check(s.id, { code: SANDBOX_CODE })).rejects.toMatchObject({ code: "EXPIRED" });
  });

  it("allows 5 attempts", async () => {
    const { v } = make();
    const s = await v.start(MAGIC.CODE_ONLY);
    for (let i = 4; i >= 0; i--) {
      const r = await v.check(s.id, { code: "123456" });
      expect(r.verified).toBe(false);
      expect(r.attemptsLeft).toBe(i);
    }
    await expect(v.check(s.id, { code: SANDBOX_CODE })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("unknown id is NOT_FOUND", async () => {
    const { v } = make();
    await expect(v.check("ver_nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("pumping breaker (F3)", () => {
  const onlySmsAndMo = () => ({
    providers: [fakeSms(), fakeMoSms(), fakeLookup()],
    policy: { smsBudgetPerPrefixPerDay: 2 },
  });
  const skipReverse = { exclude: ["mo_sms" as const, "missed_call" as const] };

  it("switches a tripped prefix to a reverse flow and never refuses", async () => {
    const { v, events } = make(onlySmsAndMo());
    expect((await v.start("+254712000001", skipReverse)).method).toBe("sms_code");
    expect((await v.start("+254712000002", skipReverse)).method).toBe("sms_code");
    const third = await v.start("+254712000003", skipReverse);
    expect(third.method).toBe("mo_sms");
    await v.start("+254712000004", skipReverse);
    expect(events.filter((x) => x.name === "breaker.tripped")).toHaveLength(1);
    // another prefix is unaffected
    expect((await v.start("+254799000001", skipReverse)).method).toBe("sms_code");
  });

  it("resets the next day", async () => {
    const { v, clock } = make(onlySmsAndMo());
    await v.start("+254712000001", skipReverse);
    await v.start("+254712000002", skipReverse);
    clock.advance("1d");
    expect((await v.start("+254712000003", skipReverse)).method).toBe("sms_code");
  });

  it("BREAKER_OPEN only when no reverse flow is configured at all", async () => {
    const { v } = make({ providers: [fakeSms()] });
    await expect(v.start(MAGIC.BREAKER)).rejects.toMatchObject({ code: "BREAKER_OPEN" });
  });

  it("magic BREAKER number trips the breaker in sandbox", async () => {
    const { v, events } = make({ providers: [fakeSms(), fakeWhatsApp()] });
    const s = await v.start(MAGIC.BREAKER, { exclude: ["whatsapp_reverse", "whatsapp_code"] });
    expect(s.method).toBe("whatsapp_reverse");
    expect(events.map((x) => x.name)).toContain("breaker.tripped");
  });
});
