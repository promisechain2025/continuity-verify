import { describe, expect, it } from "vitest";
import { Continuity, MemoryStore, SANDBOX_CODE, createTestClock, fakeSms } from "../src/index.js";

// Mirrors /tmp/cdemo/demo2.mjs: published 0.1.1 with a simulated Twilio config (code proofs only),
// default store, one instance, one number, appId "demo".
const PHONE = "+15102393636";

function demo() {
  const clock = createTestClock();
  const store = new MemoryStore(clock);
  const v = new Continuity({ mode: "sandbox", clock, store, providers: [{ name: "twilio", accountSid: "AC_x", authToken: "x", verifySid: "VA_x" }] });
  const run = async (opts: Record<string, unknown>) => {
    const s = await v.start(PHONE, { appId: "demo", ...opts } as any);
    const r = await v.check(s.id, s.next.type === "enter_code" ? { code: SANDBOX_CODE } : {});
    return { id: s.id, method: s.method, r };
  };
  return { v, clock, store, run };
}

const H = 3_600_000;

describe("a held first verification still counts as the binding for later verifications", () => {
  it("demo2: new device and another account during the 24 h weak hold are new_binding, 72 h, reversible_only", async () => {
    const { clock, run } = demo();
    const a = await run({ context: { purpose: "signup", accountId: "yosief" }, device: { keyHash: "devA" } });
    expect(a.method).toBe("whatsapp_code");
    expect(a.r).toMatchObject({ verified: true, hold: { active: true, reasons: ["weak_first_proof"] } });

    const b = await run({ context: { purpose: "step_up", accountId: "yosief" }, device: { keyHash: "devA" } });
    expect(b.r.hold).toMatchObject({ active: true, reasons: ["weak_first_proof"] });
    expect(b.r.riskCaps.level).toBe("reduced");

    const c = await run({ context: { purpose: "new_device", accountId: "yosief" }, device: { keyHash: "devB" } });
    // The first claim is itself still held, so it doesn't count as "the existing device": only time clears this.
    expect(c.r.hold).toMatchObject({ active: true, reasons: ["new_binding", "weak_first_proof"], clearedBy: ["wait"] });
    expect(c.r.hold.until!.getTime() - clock.now()).toBe(72 * H);
    expect(c.r.riskCaps.level).toBe("reversible_only");

    const d = await run({ context: { purpose: "signup", accountId: "someone_else" }, device: { keyHash: "devC" } });
    expect(d.r.hold).toMatchObject({ active: true, reasons: ["new_binding", "weak_first_proof"] });
    expect(d.r.hold.until!.getTime() - clock.now()).toBe(72 * H);
    expect(d.r.riskCaps.level).toBe("reversible_only");
  });

  it("a still-held first claim can't clear or reject another claim; once committed, its device can", async () => {
    const { run, v, clock } = demo();
    const a = await run({ context: { purpose: "signup", accountId: "yosief" }, device: { keyHash: "devA" } });
    const c = await run({ context: { purpose: "new_device", accountId: "yosief" }, device: { keyHash: "devB" } });
    expect((await v.check(c.id, { existingDeviceApproved: true, deviceKeyHash: "devA" })).hold.active).toBe(true);
    expect((await v.check(c.id, { existingDeviceRejected: true, deviceKeyHash: "devA" })).vetoed).toBeUndefined();

    clock.advance("25h");
    expect((await v.check(a.id)).hold.active).toBe(false); // devA's binding is committed
    const d = await run({ context: { purpose: "new_device", accountId: "yosief" }, device: { keyHash: "devD" } });
    expect(d.r.hold.clearedBy).toEqual(["existing_device", "wait"]);
    expect((await v.check(d.id, { existingDeviceApproved: true, deviceKeyHash: "devD" })).hold.active).toBe(true);
    expect((await v.check(d.id, { existingDeviceApproved: true, deviceKeyHash: "devA" })).hold.active).toBe(false);
  });

  it("a later held claim does not replace the first claim", async () => {
    const { run } = demo();
    await run({ context: { purpose: "signup", accountId: "yosief" }, device: { keyHash: "devA" } });
    await run({ context: { purpose: "new_device", accountId: "yosief" }, device: { keyHash: "devB" } });
    // devB comes back: still compared with devA, so still new_binding.
    const again = await run({ context: { purpose: "new_device", accountId: "yosief" }, device: { keyHash: "devB" } });
    expect(again.r.hold.reasons).toContain("new_binding");
    // devA comes back: same as the first claim, only the weak hold.
    const owner = await run({ context: { purpose: "step_up", accountId: "yosief" }, device: { keyHash: "devA" } });
    expect(owner.r.hold.reasons).toEqual(["weak_first_proof"]);
  });

  it("once the first weak hold clears, the binding is committed and reuse works for that device", async () => {
    const { run, clock, v } = demo();
    const a = await run({ context: { purpose: "signup", accountId: "yosief" }, device: { keyHash: "devA" } });
    clock.advance("25h");
    expect((await v.check(a.id)).hold.active).toBe(false);
    const s = await v.start(PHONE, { appId: "demo", context: { purpose: "step_up", accountId: "yosief" }, device: { keyHash: "devA" } });
    expect(s.method).toBe("reuse");
  });

  it("a 'reply NO' veto of the first claim drops it, so the next verification is a fresh signup", async () => {
    const clock = createTestClock();
    const store = new MemoryStore(clock);
    const v = new Continuity({ mode: "sandbox", clock, store, providers: [fakeSms()] });
    const a = await v.start(PHONE, { appId: "demo", context: { accountId: "yosief" }, device: { keyHash: "devA" } });
    expect((await v.check(a.id, { code: SANDBOX_CODE })).hold.reasons).toEqual(["weak_first_proof"]);
    const res = await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: PHONE, text: "NO" } });
    expect(res).toMatchObject({ handled: true, event: "veto" });

    const b = await v.start(PHONE, { appId: "demo", context: { accountId: "someone_else" }, device: { keyHash: "devC" } });
    const r = await v.check(b.id, { code: SANDBOX_CODE });
    expect(r.hold.reasons).toEqual(["weak_first_proof"]);
  });

  it("provisional bindings are per appId", async () => {
    const { run } = demo();
    await run({ context: { purpose: "signup", accountId: "yosief" }, device: { keyHash: "devA" } });
    const other = await run({ appId: "other-app", context: { purpose: "signup", accountId: "x" }, device: { keyHash: "devZ" } });
    expect(other.r.hold.reasons).toEqual(["weak_first_proof"]);
  });
});
