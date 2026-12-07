import { describe, expect, it } from "vitest";
import {
  Continuity,
  MemoryStore,
  createTestClock,
  fakeLookup,
  fakeWhatsApp,
} from "../src/index.js";

const KE = "+254712345678";

function make(providers: any[] = [fakeWhatsApp(), fakeLookup()], policy: any = {}) {
  const clock = createTestClock();
  const store = new MemoryStore(clock);
  const v = new Continuity({ clock, store, providers, policy });
  return { v, clock, store };
}

async function run(v: Continuity, opts: any = {}, proof: any = {}) {
  const s = await v.start(KE, opts);
  await v.sandbox.complete(s.id);
  return { id: s.id, r: await v.check(s.id, proof) };
}

describe("a verification without a device key never erases the bound key", () => {
  it("after the 72 h hold expires, a second keyless attempt is still a 72 h new_binding", async () => {
    const { v, clock } = make();
    await run(v, { context: { accountId: "a1" }, device: { keyHash: "devA" } }, { deviceKeyHash: "devA" });

    const first = await run(v, { context: { accountId: "a1" } }); // attacker omits the key
    expect(first.r.hold).toMatchObject({ active: true, reason: "new_binding" });

    clock.advance("73h");
    await v.check(first.id); // the hold ends by waiting; the pending binding is applied

    const second = await run(v, { context: { accountId: "a1" } });
    expect(second.r.hold).toMatchObject({ active: true, reason: "new_binding" });
    expect(second.r.riskCaps.level).toBe("reversible_only");

    // The owner, on the bound device, is not held.
    const owner = await run(
      v,
      { context: { purpose: "step_up", accountId: "a1" }, device: { keyHash: "devA" } },
      { deviceKeyHash: "devA" },
    );
    expect(owner.r.hold.active).toBe(false);
  });
});

describe('policy.simSwapLookup = "required"', () => {
  it("fails with LOOKUP_UNAVAILABLE when no lookup provider covers the number", async () => {
    const { v } = make([fakeWhatsApp()], { simSwapLookup: "required" });
    const s = await v.start(KE);
    await v.sandbox.complete(s.id);
    await expect(v.check(s.id)).rejects.toMatchObject({ code: "LOOKUP_UNAVAILABLE" });
  });

  it("fails with LOOKUP_UNAVAILABLE when the lookup errors", async () => {
    const broken = fakeLookup({ answer: () => { throw new Error("down"); } });
    const { v } = make([fakeWhatsApp(), broken], { simSwapLookup: "required" });
    const s = await v.start(KE);
    await v.sandbox.complete(s.id);
    await expect(v.check(s.id)).rejects.toMatchObject({ code: "LOOKUP_UNAVAILABLE" });
  });

  it("succeeds when a lookup answers", async () => {
    const { v } = make([fakeWhatsApp(), fakeLookup()], { simSwapLookup: "required" });
    const s = await v.start(KE);
    await v.sandbox.complete(s.id);
    expect((await v.check(s.id)).simEpochStatus).toBe("unchanged");
  });
});

describe("policy validation", () => {
  it("rejects negative or zero values that would switch a hold off", () => {
    expect(() => new Continuity({ policy: { epochHoldHours: 0 } })).toThrow(/epochHoldHours/);
    expect(() => new Continuity({ policy: { holdHours: -1 } })).toThrow(/holdHours/);
    expect(() => new Continuity({ policy: { expiryMinutes: Number.NaN } })).toThrow(/expiryMinutes/);
    expect(() => new Continuity({ policy: { prefixDigits: 0 } })).toThrow(/prefixDigits/);
  });
  it("rejects holdHours 0, which would switch the weak-proof hold off", () => {
    expect(() => new Continuity({ policy: { holdHours: 0 } })).toThrow(/holdHours/);
    try {
      new Continuity({ policy: { holdHours: 0 } });
    } catch (e) {
      expect(e).toMatchObject({ code: "INVALID_CONFIG" });
    }
  });
  it("rejects epochHoldHours 0 and accepts the default policy", () => {
    expect(() => new Continuity({ policy: { epochHoldHours: 0 } })).toThrow(/epochHoldHours/);
    expect(() => new Continuity()).not.toThrow();
  });
});
