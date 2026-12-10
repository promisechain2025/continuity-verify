import { beforeEach, describe, expect, it } from "vitest";
import {
  Continuity,
  MAGIC,
  MemoryStore,
  SANDBOX_CODE,
  createTestClock,
  fakeLookup,
  fakeMoSms,
  fakeSilent,
  fakeSms,
  fakeWhatsApp,
  sandboxOutbox,
  type SimLookup,
} from "../src/index.js";
import { KE, PersistentTestStore, US, make } from "./helpers.js";

beforeEach(() => {
  sandboxOutbox.length = 0;
});

/**
 * Completes a first claim and commits its binding. A first proof by code or by a reverse flow is
 * held for 24 h (it can be phished or relayed), so the binding commits once the hold has ended and
 * the app checks again.
 */
async function commitFirst(v: Continuity, clock: { advance(d: string): void }, id: string, proof: { deviceKeyHash?: string } = {}) {
  const r = await v.check(id, proof);
  expect(r.verified).toBe(true);
  if (r.hold.active) {
    clock.advance("24h");
    expect((await v.check(id)).hold.active).toBe(false);
  }
}

describe("magic numbers (sandbox)", () => {
  it("001 verifies instantly by silent auth", async () => {
    const { v } = make();
    const s = await v.start(MAGIC.SILENT_OK);
    expect(s.method).toBe("carrier_silent");
    expect(s.next).toEqual({ type: "none" });
    const r = await v.check(s.id);
    expect(r).toMatchObject({ verified: true, hold: { active: false } });
  });

  it("002 needs code 000000 and starts a 24 h weak-proof hold with a notice", async () => {
    const { v, clock, events } = make();
    const s = await v.start(MAGIC.CODE_ONLY, { appId: "myapp" });
    expect(s.method).toBe("sms_code");
    const r = await v.check(s.id, { code: SANDBOX_CODE });
    expect(r.verified).toBe(true);
    expect(r.simEpochStatus).toBe("unchanged");
    expect(r.hold).toMatchObject({ active: true, reason: "weak_first_proof" });
    expect(r.hold.until!.getTime() - clock.now()).toBe(24 * 3_600_000);
    expect(r.riskCaps).toMatchObject({ level: "reduced", allowNewPayee: false, allowCredentialChange: false });
    const notice = sandboxOutbox.find((m) => m.kind === "notice");
    expect(notice?.text).toMatch(/Reply NO/);
    expect(events.map((x) => x.name)).toContain("hold.started");
  });

  it("003 reports a SIM change and starts a 72 h epoch hold", async () => {
    const { v, clock } = make();
    const s = await v.start(MAGIC.SIM_CHANGED);
    await v.sandbox.complete(s.id);
    const r = await v.check(s.id);
    expect(r.simEpochStatus).toBe("changed");
    expect(r.hold).toMatchObject({ active: true, reason: "sim_changed" });
    expect(r.hold.until!.getTime() - clock.now()).toBe(72 * 3_600_000);
    expect(r.riskCaps).toMatchObject({ level: "reversible_only", allowNewPayee: false, allowCredentialChange: false });
  });

  it("005 replies NO: the verification is vetoed", async () => {
    const { v, events } = make();
    const s = await v.start(MAGIC.VETO);
    const r = await v.check(s.id, { code: SANDBOX_CODE });
    expect(r).toMatchObject({ verified: false, vetoed: true, hold: { active: false } });
    expect(events.map((x) => x.name)).toEqual(["hold.started", "veto.received", "hold.cleared"]);
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("magic numbers do nothing special in live mode", async () => {
    const clock = createTestClock();
    const live = { ...fakeSms(), sandboxOnly: false };
    const silent = { ...fakeSilent({ prefixes: ["+1"] }), sandboxOnly: false };
    const v = new Continuity({ mode: "live", clock, store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), providers: [live, silent] });
    const s = await v.start(MAGIC.SILENT_OK);
    expect(s.method).toBe("sms_code");
    expect(() => v.sandbox).toThrow();
  });
});

describe("live mode configuration", () => {
  const clock = createTestClock();
  const store = new PersistentTestStore(clock);
  const real = { ...fakeSms(), sandboxOnly: false };
  it("needs an hmacKey of 32+ bytes", () => {
    expect(() => new Continuity({ mode: "live", store, providers: [real] })).toThrow(/hmacKey/);
    expect(() => new Continuity({ mode: "live", store, providers: [real], hmacKey: "short" })).toThrow(/hmacKey/);
  });
  it("needs an explicit store", () => {
    expect(() => new Continuity({ mode: "live", providers: [real], hmacKey: "k".repeat(32) })).toThrow(/store/);
  });
  it("refuses MemoryStore (r35 issue 7)", () => {
    expect(
      () => new Continuity({ mode: "live", store: new MemoryStore(clock), providers: [real], hmacKey: "k".repeat(32) }),
    ).toThrow(/persistent/);
  });
  it("refuses fake providers and plain configs", () => {
    expect(() => new Continuity({ mode: "live", store, hmacKey: "k".repeat(32), providers: [fakeSms()] })).toThrow(/sandbox-only/);
    expect(() => new Continuity({ mode: "live", store, hmacKey: "k".repeat(32), providers: [{ name: "twilio" }] })).toThrow(/simulated in sandbox only/);
  });
});

describe("holds", () => {
  it("a weak-proof hold clears after 24 h and only then writes the binding", async () => {
    const { v, clock, events } = make({ providers: [fakeSms(), fakeLookup()] });
    const s = await v.start(KE, { device: { keyHash: "devA" } });
    expect((await v.check(s.id, { code: SANDBOX_CODE })).hold.active).toBe(true);

    // During the hold the same device can't reuse: no binding yet.
    const again = await v.start(KE, { device: { keyHash: "devA" } });
    expect(again.method).toBe("sms_code");

    clock.advance("24h");
    const r = await v.check(s.id);
    expect(r.hold.active).toBe(false);
    expect(r.riskCaps.level).toBe("normal");
    expect(events.filter((x) => x.name === "hold.cleared")).toMatchObject([{ e: { by: "wait" } }]);

    const reuse = await v.start(KE, { device: { keyHash: "devA" } });
    expect(reuse.method).toBe("reuse");
  });

  it("only the bound device clears a hold at once (r35 issue 2)", async () => {
    let answer: SimLookup = { lastSimChangeAt: null };
    const { v, clock, events } = make({ providers: [fakeWhatsApp(), fakeLookup({ answer: () => answer })] });
    const a = await v.start(KE, { context: { accountId: "a1" }, device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id, { deviceKeyHash: "devA" });
    events.length = 0;

    clock.advance("1h");
    answer = { lastSimChangeAt: new Date(clock.now() - 60_000) };
    const b = await v.start(KE, { context: { purpose: "new_device", accountId: "a1" }, device: { keyHash: "devB" } });
    await v.sandbox.complete(b.id);
    const held = await v.check(b.id, { deviceKeyHash: "devB" });
    expect(held.hold).toMatchObject({
      active: true,
      reasons: ["sim_changed", "new_binding", "weak_first_proof"],
      clearedBy: ["existing_device", "wait"],
    });

    // The flag alone, or with the new device's key, does nothing.
    expect((await v.check(b.id, { existingDeviceApproved: true })).hold.active).toBe(true);
    expect((await v.check(b.id, { existingDeviceApproved: true, deviceKeyHash: "devB" })).hold.active).toBe(true);
    // The bound device clears it.
    const r = await v.check(b.id, { existingDeviceApproved: true, deviceKeyHash: "devA" });
    expect(r.hold.active).toBe(false);
    expect(events.find((x) => x.name === "hold.cleared")).toMatchObject({ e: { by: "existing_device" } });
  });

  it("a fresh signup has no existing device, so only time clears its hold", async () => {
    const { v } = make();
    const s = await v.start(MAGIC.SIM_CHANGED, { device: { keyHash: "devA" } });
    await v.sandbox.complete(s.id);
    const r = await v.check(s.id, { deviceKeyHash: "devA" });
    expect(r.hold.clearedBy).toEqual(["wait"]);
    expect((await v.check(s.id, { existingDeviceApproved: true, deviceKeyHash: "devA" })).hold.active).toBe(true);
  });

  it("MO-SMS without a lookup confirmation gets the 24 h hold (spoofable sender)", async () => {
    const { v } = make({ providers: [fakeMoSms()] });
    const s = await v.start(KE);
    await v.sandbox.complete(s.id);
    const r = await v.check(s.id);
    expect(r).toMatchObject({ verified: true, simEpochStatus: "unknown", hold: { active: true, reason: "weak_first_proof" } });
  });

  it("MO-SMS is held 24 h even when a lookup confirms the SIM: a clean lookup says nothing about who asked", async () => {
    const { v } = make({ providers: [fakeMoSms(), fakeLookup()] });
    const s = await v.start(KE);
    await v.sandbox.complete(s.id);
    expect((await v.check(s.id)).hold).toMatchObject({ active: true, reason: "weak_first_proof" });
  });

  it("a first reverse WhatsApp proof is held 24 h with a notice, value-bearing or not (a wa.me link can be phished)", async () => {
    const { v } = make({ providers: [fakeWhatsApp(), fakeLookup()] });
    const plain = await v.start(KE);
    await v.sandbox.complete(plain.id);
    expect((await v.check(plain.id)).hold.reason).toBe("weak_first_proof");

    const valued = await v.start("+254712345670", { context: { valueBearing: true } });
    await v.sandbox.complete(valued.id);
    expect((await v.check(valued.id)).hold.reason).toBe("weak_first_proof");
  });

  it("invariant 4: an unchecked SIM never allows credential or payee changes", async () => {
    const { v, clock } = make({ providers: [fakeWhatsApp()] });
    const a = await v.start(KE, { context: { accountId: "a1" }, device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id, { deviceKeyHash: "devA" });
    // The bound device of the same account proves the number again: no hold, but no lookup either.
    const s = await v.start(KE, { context: { accountId: "a1" }, device: { keyHash: "devA" }, exclude: ["reuse"] });
    await v.sandbox.complete(s.id);
    const r = await v.check(s.id, { deviceKeyHash: "devA" });
    expect(r.hold.active).toBe(false);
    expect(r.simEpochStatus).toBe("unknown");
    expect(r.riskCaps).toMatchObject({ level: "reduced", allowNewPayee: false, allowCredentialChange: false, because: ["sim_unchecked"] });
  });

  it("a lookup error means unknown, never unchanged", async () => {
    const broken = fakeLookup({ answer: () => { throw new Error("down"); } });
    const { v } = make({ providers: [fakeWhatsApp(), broken] });
    const s = await v.start(KE);
    await v.sandbox.complete(s.id);
    expect((await v.check(s.id)).simEpochStatus).toBe("unknown");
  });
});

describe("no-downgrade", () => {
  it("refuses phone proofs for an account that holds a passkey", async () => {
    const { v } = make();
    await expect(
      v.start(KE, { context: { purpose: "step_up", accountId: "acct1", strongestFactor: "passkey" } }),
    ).rejects.toMatchObject({ code: "DOWNGRADE_REFUSED" });
  });

  it("an account verified by silent auth can't step up by SMS later", async () => {
    const { v } = make({ providers: [fakeSilent({ prefixes: ["+1"] }), fakeSms(), fakeLookup()] });
    const s = await v.start(US, { context: { accountId: "a1" }, device: { keyHash: "devA" } });
    await v.check(s.id);
    await expect(
      v.start(US, { context: { purpose: "step_up", accountId: "a1" }, device: { keyHash: "devB" }, exclude: ["carrier_silent"] }),
    ).rejects.toMatchObject({ code: "DOWNGRADE_REFUSED" });
  });

  it("a code is never accepted in place of a reverse proof", async () => {
    const { v } = make();
    const s = await v.start(KE);
    await expect(v.check(s.id, { code: SANDBOX_CODE })).rejects.toMatchObject({ code: "PROOF_MISMATCH" });
  });
});

describe("R1 new binding and reuse", () => {
  it("a new device on an existing account is a 72 h hold, not a silent approval", async () => {
    const { v, clock } = make({ providers: [fakeWhatsApp(), fakeLookup()] });
    const a = await v.start(KE, { context: { accountId: "a1" }, device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id, { deviceKeyHash: "devA" });

    const b = await v.start(KE, { context: { purpose: "new_device", accountId: "a1" }, device: { keyHash: "devB" } });
    await v.sandbox.complete(b.id);
    const r = await v.check(b.id, { deviceKeyHash: "devB" });
    expect(r.hold).toMatchObject({ active: true, reason: "new_binding" });
    expect(r.riskCaps.level).toBe("reversible_only");
  });

  it("signing up a second account on a bound number is a new binding", async () => {
    const { v } = make({ providers: [fakeWhatsApp(), fakeLookup()] });
    const a = await v.start(KE, { context: { accountId: "a1" } });
    await v.sandbox.complete(a.id);
    await v.check(a.id);
    const b = await v.start(KE, { context: { accountId: "a2" } });
    await v.sandbox.complete(b.id);
    expect((await v.check(b.id)).hold.reason).toBe("new_binding");
  });

  it("reuse on the same device is free; after a SIM change it is held", async () => {
    let answer: SimLookup = { lastSimChangeAt: null };
    const clock = createTestClock();
    const v = new Continuity({ clock, store: new MemoryStore(clock), providers: [fakeWhatsApp(), fakeLookup({ answer: () => answer })] });
    const a = await v.start(KE, { device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id, { deviceKeyHash: "devA" });

    clock.advance("2h");
    const r1 = await v.start(KE, { device: { keyHash: "devA" } });
    expect(r1).toMatchObject({ method: "reuse", next: { type: "none" } });
    expect((await v.check(r1.id)).hold.active).toBe(false);

    clock.advance("2h");
    answer = { lastSimChangeAt: new Date(clock.now() - 60_000) };
    const r2 = await v.start(KE, { device: { keyHash: "devA" }, context: { purpose: "step_up" } });
    expect(r2.method).toBe("reuse");
    const res = await v.check(r2.id);
    expect(res).toMatchObject({ simEpochStatus: "changed", hold: { active: true, reason: "reuse_after_epoch" } });
  });

  it("reuse expires after 30 days", async () => {
    const { v, clock } = make({ providers: [fakeWhatsApp(), fakeLookup()] });
    const a = await v.start(KE, { device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await v.check(a.id, { deviceKeyHash: "devA" });
    clock.advance("31d");
    expect((await v.start(KE, { device: { keyHash: "devA" } })).method).toBe("whatsapp_reverse");
  });
});

describe("roaming rule", () => {
  async function bindThenCheck(networkLater: string) {
    let net = "63902";
    const { v, clock } = make({
      providers: [fakeWhatsApp(), fakeLookup({ answer: () => ({ lastSimChangeAt: null, networkCode: net }) })],
    });
    const a = await v.start(KE, { device: { keyHash: "d" } , context: { accountId: "a1" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id, { deviceKeyHash: "d" });
    net = networkLater;
    const b = await v.start(KE, { device: { keyHash: "d" }, context: { purpose: "step_up", accountId: "a1" }, exclude: ["reuse"] });
    await v.sandbox.complete(b.id);
    return v.check(b.id, { deviceKeyHash: "d" });
  }

  it("a network change within the home MCC (a port) is an epoch hold", async () => {
    const r = await bindThenCheck("63903");
    expect(r).toMatchObject({ simEpochStatus: "changed", hold: { active: true, reason: "sim_changed" } });
  });

  it("a foreign network (a roamer) only lowers the caps", async () => {
    const r = await bindThenCheck("62130");
    expect(r.hold.active).toBe(false);
    expect(r.riskCaps).toMatchObject({ level: "reduced", because: ["roaming"] });
  });

  it("no network change: normal caps", async () => {
    const r = await bindThenCheck("63902");
    expect(r.riskCaps.level).toBe("normal");
  });
});

describe("webhooks", () => {
  it("accepts the nonce only from the number being verified", async () => {
    const { v } = make();
    const s = await v.start(KE);
    const url = s.next.type === "open_link" ? s.next.url : "";
    const text = decodeURIComponent(url.split("text=")[1]!);
    const phisher = await v.webhook({ provider: "fakeWhatsApp", body: { type: "message", channel: "whatsapp", from: "+254799999999", text } });
    expect(phisher).toEqual({ handled: false, reason: "sender_mismatch" });
    expect((await v.check(s.id)).pending).toBe(true);

    const wrongChannel = await v.webhook({ provider: "fakeMoSms", body: { type: "message", channel: "sms", from: KE, text } });
    expect(wrongChannel.reason).toBe("wrong_channel");

    const ok = await v.webhook({ provider: "fakeWhatsApp", body: { type: "message", channel: "whatsapp", from: KE, text } });
    expect(ok).toMatchObject({ handled: true, event: "proof" });
    expect((await v.check(s.id)).verified).toBe(true);
  });

  it("ignores late proofs, unknown providers and junk", async () => {
    const { v, clock } = make();
    const s = await v.start(KE);
    const text = decodeURIComponent((s.next as { url: string }).url.split("text=")[1]!);
    clock.advance("11m");
    expect((await v.webhook({ provider: "fakeWhatsApp", body: { type: "message", channel: "whatsapp", from: KE, text } })).reason).toBe("expired");
    expect((await v.webhook({ provider: "nosuch", body: {} })).reason).toBe("unknown_provider");
    expect((await v.webhook({ provider: "fakeWhatsApp", body: { hello: 1 } })).reason).toBe("not_a_proof");
  });

  it("missed call proves possession from the calling number", async () => {
    const { v } = make({ providers: [fakeMoSms(), fakeLookup()], policy: { allowMethods: ["missed_call"] } });
    const s = await v.start(KE);
    expect(s.next).toEqual({ type: "call_number", number: "+15550100003" });
    expect(await v.webhook({ provider: "fakeMoSms", body: { type: "missed_call", from: KE } })).toMatchObject({ handled: true });
    expect((await v.check(s.id)).verified).toBe(true);
  });

  it("a NO reply during a weak hold vetoes it", async () => {
    const { v } = make({ providers: [fakeSms(), fakeLookup()] });
    const s = await v.start(KE);
    await v.check(s.id, { code: SANDBOX_CODE });
    const res = await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: KE, text: " no " } });
    expect(res).toMatchObject({ handled: true, event: "veto" });
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("reverse flows are bound to the starting device", async () => {
    const { v } = make();
    const s = await v.start(KE, { device: { keyHash: "devA" } });
    await v.sandbox.complete(s.id);
    await expect(v.check(s.id)).rejects.toMatchObject({ code: "PROOF_MISMATCH" });
    await expect(v.check(s.id, { deviceKeyHash: "devX" })).rejects.toMatchObject({ code: "PROOF_MISMATCH" });
    expect((await v.check(s.id, { deviceKeyHash: "devA" })).verified).toBe(true);
  });
});

describe("privacy", () => {
  it("the store and events never hold a plain number", async () => {
    const { v, store, events } = make();
    const nums = [KE, MAGIC.CODE_ONLY, MAGIC.SIM_CHANGED, MAGIC.VETO];
    for (const n of nums) {
      const s = await v.start(n);
      if (s.method === "sms_code") await v.check(s.id, { code: SANDBOX_CODE });
      else {
        await v.sandbox.complete(s.id);
        await v.check(s.id);
      }
    }
    const dump = store.dump() + JSON.stringify(events);
    for (const n of nums) {
      expect(dump).not.toContain(n);
      expect(dump).not.toContain(n.slice(1));
      expect(dump).not.toContain(n.slice(4)); // national significant number
    }
  });

  it("a throwing event handler doesn't break verification", async () => {
    const { v } = make();
    v.on("hold.started", () => {
      throw new Error("boom");
    });
    const s = await v.start(MAGIC.CODE_ONLY);
    expect((await v.check(s.id, { code: SANDBOX_CODE })).verified).toBe(true);
  });
});

describe("round 35 fixes", () => {
  async function bound(v: Continuity, clock: { advance(d: string): void }) {
    const a = await v.start(KE, { context: { accountId: "a1" }, device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id, { deviceKeyHash: "devA" });
  }
  const lookupOk = () => ({ providers: [fakeWhatsApp(), fakeLookup()] });

  it("issue 1a: default purpose, same account, another device is held, and the binding doesn't move", async () => {
    const { v, clock } = make(lookupOk());
    await bound(v, clock);
    const b = await v.start(KE, { context: { accountId: "a1" }, device: { keyHash: "devB" } });
    await v.sandbox.complete(b.id);
    const r = await v.check(b.id, { deviceKeyHash: "devB" });
    expect(r.hold).toMatchObject({ active: true, reason: "new_binding" });
    expect(r.riskCaps.level).toBe("reversible_only");

    const c = await v.start("+254712345678", { context: { purpose: "new_device", accountId: "a1" }, device: { keyHash: "devB" } });
    await v.sandbox.complete(c.id);
    expect((await v.check(c.id, { deviceKeyHash: "devB" })).hold.reason).toBe("new_binding");
  });

  it("issue 1b: new_device that omits the device key is held", async () => {
    const { v, clock } = make(lookupOk());
    await bound(v, clock);
    const b = await v.start(KE, { context: { purpose: "new_device", accountId: "a1" } });
    await v.sandbox.complete(b.id);
    expect((await v.check(b.id)).hold).toMatchObject({ active: true, reason: "new_binding" });
  });

  it("issue 1c / r37 (b): no device key on either side is device_unknown, 24 h, reduced", async () => {
    const { v, clock } = make(lookupOk());
    const a = await v.start(KE, { context: { accountId: "a1" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id);
    for (const purpose of ["new_device", "step_up", "signup"] as const) {
      const b = await v.start(KE, { context: { purpose, accountId: "a1" } });
      await v.sandbox.complete(b.id);
      const r = await v.check(b.id);
      // With no device key on either side, a reverse proof can't show it is the same device.
      expect(r.hold).toMatchObject({
        active: true,
        reason: "device_unknown",
        reasons: ["device_unknown", "weak_first_proof"],
        clearedBy: ["wait"],
      });
      expect(r.hold.until!.getTime() - clock.now()).toBe(24 * 3_600_000);
      expect(r.riskCaps).toMatchObject({ level: "reduced", allowNewPayee: false, allowCredentialChange: false });
    }
  });

  it("r37 (b): a key given now but none at binding is device_unknown too", async () => {
    const { v } = make(lookupOk());
    const a = await v.start(KE, { context: { accountId: "a1" } });
    await v.sandbox.complete(a.id);
    await v.check(a.id);
    const b = await v.start(KE, { context: { purpose: "new_device", accountId: "a1" }, device: { keyHash: "devB" } });
    await v.sandbox.complete(b.id);
    expect((await v.check(b.id, { deviceKeyHash: "devB" })).hold.reason).toBe("device_unknown");
  });

  it("r37 (b): a proven different key stays new_binding, 72 h, reversible_only", async () => {
    const { v, clock } = make(lookupOk());
    await bound(v, clock);
    const b = await v.start(KE, { context: { purpose: "new_device", accountId: "a1" }, device: { keyHash: "devB" } });
    await v.sandbox.complete(b.id);
    const r = await v.check(b.id, { deviceKeyHash: "devB" });
    expect(r.hold).toMatchObject({ active: true, reason: "new_binding" });
    expect(r.hold.until!.getTime() - clock.now()).toBe(72 * 3_600_000);
    expect(r.riskCaps.level).toBe("reversible_only");
  });

  it("r37 (b): another account with no keys is still new_binding", async () => {
    const { v } = make(lookupOk());
    const a = await v.start(KE, { context: { accountId: "a1" } });
    await v.sandbox.complete(a.id);
    await v.check(a.id);
    const b = await v.start(KE, { context: { accountId: "a2" } });
    await v.sandbox.complete(b.id);
    expect((await v.check(b.id)).hold.reason).toBe("new_binding");
  });

  it("r37 (b): a SIM change without device keys is still 72 h, reversible_only", async () => {
    let answer: SimLookup = { lastSimChangeAt: null };
    const { v, clock } = make({ providers: [fakeWhatsApp(), fakeLookup({ answer: () => answer })] });
    const a = await v.start(KE, { context: { accountId: "a1" } });
    await v.sandbox.complete(a.id);
    await commitFirst(v, clock, a.id);
    clock.advance("1h");
    answer = { lastSimChangeAt: new Date(clock.now() - 60_000) };
    const b = await v.start(KE, { context: { purpose: "step_up", accountId: "a1" } });
    await v.sandbox.complete(b.id);
    const r = await v.check(b.id);
    expect(r.hold.reasons).toEqual(["sim_changed", "device_unknown", "weak_first_proof"]);
    expect(r.hold.until!.getTime() - clock.now()).toBe(72 * 3_600_000);
    expect(r.riskCaps.level).toBe("reversible_only");
  });

  it("issue 1: the proven same device is not held", async () => {
    const { v, clock } = make(lookupOk());
    await bound(v, clock);
    const b = await v.start(KE, { context: { purpose: "step_up", accountId: "a1" }, device: { keyHash: "devA" }, exclude: ["reuse"] });
    await v.sandbox.complete(b.id);
    expect((await v.check(b.id, { deviceKeyHash: "devA" })).hold.active).toBe(false);
  });

  it("issue 3 (decided: documented): bindings are per appId", async () => {
    const { v } = make(lookupOk());
    const a = await v.start(KE, { appId: "app1", device: { keyHash: "devA" } });
    await v.sandbox.complete(a.id);
    await v.check(a.id, { deviceKeyHash: "devA" });
    const b = await v.start(KE, { appId: "app2", device: { keyHash: "devB" } });
    await v.sandbox.complete(b.id);
    // app2 has no binding for the number: a first claim there (24 h), never new_binding from app1.
    expect((await v.check(b.id, { deviceKeyHash: "devB" })).hold.reasons).toEqual(["weak_first_proof"]);
  });

  it("issue 4: a NO reply works for the whole 72 h hold", async () => {
    const { v, clock } = make({ providers: [fakeSms()] });
    // SMS code with a SIM change: weak + epoch, 72 h.
    const s = await v.start(MAGIC.SIM_CHANGED);
    expect(s.method).toBe("sms_code");
    const r = await v.check(s.id, { code: SANDBOX_CODE });
    expect(r.hold.reasons).toEqual(["sim_changed", "weak_first_proof"]);
    clock.advance("30h");
    const res = await v.webhook({ provider: "fakeSms", body: { type: "message", channel: "sms", from: MAGIC.SIM_CHANGED, text: "NO" } });
    expect(res).toMatchObject({ handled: true, event: "veto" });
  });

  it("issue 5: SMS on a user retry is checked against the breaker", async () => {
    const { v, events } = make({ providers: [fakeSms(), fakeMoSms(), fakeLookup()], policy: { smsBudgetPerPrefixPerDay: 1 } });
    const retry = { exclude: ["mo_sms" as const, "missed_call" as const] };
    for (const [i, want] of [[1, "sms_code"], [2, "mo_sms"], [3, "mo_sms"]] as const) {
      const n = `+25471200000${i}`;
      expect((await v.start(n)).method).toBe("mo_sms"); // first try: reverse
      expect((await v.start(n, retry)).method).toBe(want); // retry: SMS only while budget lasts
    }
    expect(sandboxOutbox.filter((m) => m.kind === "code")).toHaveLength(1);
    expect(events.filter((x) => x.name === "breaker.tripped")).toHaveLength(1);
  });

  it("issue 6: the sealed number is purged on expiry and failure, and unchecked records age out", async () => {
    const { v, clock, store } = make();
    const expired = await v.start(MAGIC.CODE_ONLY);
    const failed = await v.start("+254712000009", { exclude: ["whatsapp_reverse", "whatsapp_code", "mo_sms", "missed_call"] });
    const abandoned = await v.start(KE);
    for (let i = 0; i < 5; i++) await v.check(failed.id, { code: "111111" });
    clock.advance("11m");
    await expect(v.check(expired.id, { code: SANDBOX_CODE })).rejects.toMatchObject({ code: "EXPIRED" });
    await expect(v.check(expired.id, { code: SANDBOX_CODE })).rejects.toMatchObject({ code: "EXPIRED" });
    const recs = JSON.parse(store.dump()) as Array<[string, { v: string }]>;
    const sealedIn = (id: string) => recs.some(([k, e]) => k === `ver:${id}` && JSON.parse(e.v).phoneSealed);
    expect(sealedIn(expired.id)).toBe(false);
    expect(sealedIn(failed.id)).toBe(false);
    clock.advance("5m"); // past expiry + grace
    expect(await store.get(`ver:${abandoned.id}`)).toBeUndefined();
  });

  it("issue 8: a reverse proof that arrived in time has a 5-minute grace, then expires", async () => {
    const { v, clock } = make();
    const a = await v.start(KE);
    await v.sandbox.complete(a.id);
    clock.advance("11m");
    expect((await v.check(a.id)).verified).toBe(true);
    const b = await v.start("+254712000008");
    await v.sandbox.complete(b.id);
    clock.advance("16m");
    await expect(v.check(b.id)).rejects.toMatchObject({ code: expect.stringMatching(/EXPIRED|NOT_FOUND/) });
  });
});
