import { beforeEach, describe, expect, it, vi } from "vitest";
import { Continuity, ContinuityError, SINCH_VERIFICATION_BASE_URL, createTestClock, sinchVerification, type SinchVerificationConfig } from "../src/index.js";
import { PersistentTestStore } from "./helpers.js";
import { jsonRes, mockFetch } from "./mock-fetch.js";

const KEY = "sinch-app-key-0001";
const SECRET = "sinch-secret-abcdef==";
const VID = "01a0f775-e360-c702-f711-000000000000";
const US = "+12067348669";

const err = (status: number, errorCode: number, message = "message") => jsonRes(status, { errorCode, message, reference: "ref" });
const started = (id = VID) => jsonRes(200, { id, method: "sms", sms: { template: "Your code is {{CODE}}", interceptionTimeout: 120 } });
const report = (status: string) => jsonRes(200, { id: VID, method: "sms", status });
const cfg = (fetch: typeof globalThis.fetch, extra: Partial<SinchVerificationConfig> = {}): SinchVerificationConfig => ({ applicationKey: KEY, applicationSecret: SECRET, fetch, sleep: async () => {}, ...extra });
const startReq = { phone: US, method: "sms_code" as const, verificationId: "ver_1" };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("real network disabled in tests"))));
});

describe("sinchVerification: config", () => {
  const f = mockFetch([]).fn;
  it("validates credentials and options", () => {
    expect(() => sinchVerification(cfg(f, { applicationKey: "" }))).toThrow(/applicationKey/);
    expect(() => sinchVerification(cfg(f, { applicationKey: "a:b" }))).toThrow(/applicationKey/);
    expect(() => sinchVerification(cfg(f, { applicationSecret: "" }))).toThrow(/applicationSecret/);
    expect(() => sinchVerification(cfg(f, { locale: "x y" }))).toThrow(/locale/);
    expect(() => sinchVerification(cfg(f, { maxRetries: -1 }))).toThrow(/maxRetries/);
    expect(() => sinchVerification({} as never)).toThrow(ContinuityError);
  });
  it("is a real provider for sms_code only, worldwide, with no notice or lookup", () => {
    const p = sinchVerification(cfg(f));
    expect(p).toMatchObject({ name: "sinch-verification", methods: ["sms_code"] });
    expect(p.sandboxOnly).toBeUndefined();
    expect(p.sendNotice).toBeUndefined();
    expect(p.lookupSimSwap).toBeUndefined();
  });
});

describe("sinchVerification: start", () => {
  it("POSTs identity and method sms with Basic auth (and Accept-Language when set)", async () => {
    const m = mockFetch([started(), started()]);
    await expect(sinchVerification(cfg(m.fn)).start!(startReq)).resolves.toEqual({ ref: VID, codeLength: 4 });
    const c = m.calls[0]!;
    expect(c.method).toBe("POST");
    expect(c.url).toBe(`${SINCH_VERIFICATION_BASE_URL}/verifications`);
    expect(c.url).toBe("https://verification.api.sinch.com/verification/v1/verifications");
    expect(c.headers.Authorization).toBe(`Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`);
    expect(c.headers["Accept-Language"]).toBeUndefined();
    expect(c.json).toEqual({ identity: { type: "number", endpoint: US }, method: "sms", smsOptions: { expiry: "00:10:00" } });
    await sinchVerification(cfg(m.fn, { locale: "es-ES" })).start!(startReq);
    expect(m.calls[1]!.headers["Accept-Language"]).toBe("es-ES");
  });

  it("rejects bad numbers and other methods before calling Sinch", async () => {
    const m = mockFetch([]);
    const p = sinchVerification(cfg(m.fn));
    await expect(p.start!({ ...startReq, phone: "2067348669" })).rejects.toMatchObject({ code: "INVALID_PHONE" });
    await expect(p.start!({ ...startReq, method: "flash_call" })).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(m.calls).toHaveLength(0);
  });

  it("a response without an id is a PROVIDER_ERROR", async () => {
    const m = mockFetch([jsonRes(200, {})]);
    await expect(sinchVerification(cfg(m.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("maps Sinch error codes, never leaking credentials or the number", async () => {
    const cases: Array<[Response, string]> = [
      [err(400, 40001, "Number +12067348669 is invalid. Too short."), "INVALID_PHONE"],
      [err(400, 40005, "Phone number missing leading plus sign"), "INVALID_PHONE"],
      [err(403, 40300, "Identity is blacklisted."), "INVALID_PHONE"],
      [err(422, 42201, "No route to destination."), "INVALID_PHONE"],
      [err(401, 40100, "Invalid authorization header"), "PROVIDER_ERROR"],
      [err(401, 40107, "Invalid authorization"), "PROVIDER_ERROR"],
      [err(402, 40200, "Not enough credit"), "PROVIDER_ERROR"],
      [err(429, 42901, "Cannot initiate verification to the same number too quickly"), "RATE_LIMITED"],
      [err(429, 42900, "Request capacity exceeded"), "RATE_LIMITED"],
      [err(409, 40900, "Reference already defined for +12067348669"), "PROVIDER_ERROR"],
    ];
    for (const [reply, code] of cases) {
      const m = mockFetch([reply, reply]);
      const e = (await sinchVerification(cfg(m.fn, { maxRetries: 0 })).start!(startReq).catch((x) => x)) as ContinuityError;
      expect(e).toBeInstanceOf(ContinuityError);
      expect(e.code).toBe(code);
      expect(e.provider).toBe("sinch-verification");
      expect(e.message).not.toContain(SECRET);
      expect(e.message).not.toContain("12067348669");
    }
  });

  it("a per-number velocity limit (42901) is final; a request-capacity 429 (42900) is retried", async () => {
    const perNumber = mockFetch([err(429, 42901, "too quickly"), jsonRes(200, { id: "1234567890" })]);
    await expect(sinchVerification(cfg(perNumber.fn)).start!(startReq)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(perNumber.calls).toHaveLength(1);
    const capacity = mockFetch([err(429, 42900, "capacity"), err(429, 42900, "capacity")]);
    await expect(sinchVerification(cfg(capacity.fn)).start!(startReq)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(capacity.calls).toHaveLength(2);
  });

  it("a send is retried only on a refused connection, never a 5xx, reset or 4xx; maxRetries 0 never retries", async () => {
    const a = mockFetch([Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), started()]);
    await expect(sinchVerification(cfg(a.fn)).start!(startReq)).resolves.toEqual({ ref: VID, codeLength: 4 });
    expect(a.calls).toHaveLength(2);
    const five = mockFetch([err(503, 50300), started()]);
    await expect(sinchVerification(cfg(five.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(five.calls).toHaveLength(1);
    const b = mockFetch([err(400, 40001), started()]);
    await expect(sinchVerification(cfg(b.fn)).start!(startReq)).rejects.toMatchObject({ code: "INVALID_PHONE" });
    expect(b.calls).toHaveLength(1);
    const c = mockFetch([new Error("reset"), started()]);
    await expect(sinchVerification(cfg(c.fn, { maxRetries: 0 })).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(c.calls).toHaveLength(1);
  });
});

describe("sinchVerification: expiry (smsOptions.expiry)", () => {
  const body = (m: ReturnType<typeof mockFetch>) => m.calls[0]!.json as { smsOptions?: { expiry?: string } };

  it("always sends an expiry, 10 minutes by default", async () => {
    const m = mockFetch([started()]);
    await sinchVerification(cfg(m.fn)).start!(startReq);
    expect(body(m).smsOptions).toEqual({ expiry: "00:10:00" });
  });

  it("accepts HH:MM:SS strings and whole minutes", async () => {
    for (const [expiry, sent] of [["00:05:30", "00:05:30"], ["00:00:30", "00:00:30"], ["01:00:00", "01:00:00"], [5, "00:05:00"], [60, "01:00:00"]] as const) {
      const m = mockFetch([started()]);
      await sinchVerification(cfg(m.fn, { expiry })).start!(startReq);
      expect(body(m).smsOptions).toEqual({ expiry: sent });
    }
  });

  it("refuses values that are not HH:MM:SS or whole minutes, and values outside 30 seconds to 1 hour", async () => {
    const f = mockFetch([]).fn;
    for (const expiry of ["10:00", "0:10:00", "00:60:00", "00:10:60", "00:00:29", "01:00:01", "abc", "", 0, 0.5, 61, -5, Number.NaN, null]) {
      expect(() => sinchVerification(cfg(f, { expiry: expiry as never }))).toThrow(/expiry/);
    }
  });
});

describe("sinchVerification: code length hint", () => {
  it("reports 4 digits by default, or the configured length", async () => {
    const m = mockFetch([started(), started()]);
    await expect(sinchVerification(cfg(m.fn)).start!(startReq)).resolves.toMatchObject({ codeLength: 4 });
    await expect(sinchVerification(cfg(m.fn, { codeLength: 6 })).start!(startReq)).resolves.toMatchObject({ codeLength: 6 });
    const f = mockFetch([]).fn;
    for (const codeLength of [3, 11, 4.5, Number.NaN]) {
      expect(() => sinchVerification(cfg(f, { codeLength }))).toThrow(/codeLength/);
    }
  });

  it("the router shows next.length 4 for Sinch, and policy.codeLength when a provider reports nothing", async () => {
    const m = mockFetch([started()]);
    const clock = createTestClock();
    const v = new Continuity({ mode: "live", providers: [sinchVerification(cfg(m.fn))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start(US, { appId: "demo", context: { purpose: "signup" } });
    expect(s.next).toEqual({ type: "enter_code", length: 4 });
  });
});

describe("sinchVerification: check", () => {
  const req = (code: string | undefined, ref: string | null = VID) => ({ method: "sms_code" as const, verificationId: "ver_1", ...(code !== undefined ? { code } : {}), ...(ref ? { ref } : {}) });

  it("PUTs the code by verification id; SUCCESSFUL is ok", async () => {
    const m = mockFetch([report("SUCCESSFUL")]);
    await expect(sinchVerification(cfg(m.fn)).check!(req("12 34 56"))).resolves.toEqual({ ok: true });
    expect(m.calls[0]!.method).toBe("PUT");
    expect(m.calls[0]!.url).toBe(`${SINCH_VERIFICATION_BASE_URL}/verifications/id/${VID}`);
    expect(m.calls[0]!.json).toEqual({ method: "sms", sms: { code: "123456" } });
  });

  it("PENDING, a wrong code (40003) and an unknown id (40400, 404) are { ok: false }; FAIL, DENIED and ABORTED throw TOO_MANY_ATTEMPTS", async () => {
    for (const reply of [report("PENDING"), err(400, 40003, "Invalid identity or code."), err(404, 40400, "Requested resource was not found."), jsonRes(404, {})]) {
      const m = mockFetch([reply]);
      await expect(sinchVerification(cfg(m.fn)).check!(req("000000"))).resolves.toEqual({ ok: false });
    }
    // Terminal at Sinch: no later code can pass.
    for (const st of ["FAIL", "DENIED", "ABORTED"]) {
      const m = mockFetch([report(st)]);
      await expect(sinchVerification(cfg(m.fn)).check!(req("000000"))).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS", provider: "sinch-verification" });
    }
  });

  it("status ERROR is a PROVIDER_ERROR, and an auth failure on check is not hidden", async () => {
    const a = mockFetch([report("ERROR")]);
    await expect(sinchVerification(cfg(a.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    const b = mockFetch([err(401, 40100)]);
    await expect(sinchVerification(cfg(b.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("does not call Sinch for input that cannot be a code, a bad id, or another method", async () => {
    const m = mockFetch([]);
    const p = sinchVerification(cfg(m.fn));
    expect(await p.check!(req("abcdef"))).toEqual({ ok: false });
    expect(await p.check!(req(undefined))).toEqual({ ok: false });
    expect(await p.check!(req("123456", null))).toEqual({ ok: false });
    expect(await p.check!(req("123456", "a/b"))).toEqual({ ok: false });
    expect(await p.check!({ method: "mo_sms", verificationId: "x", ref: VID, code: "123456" })).toEqual({ ok: false });
    expect(m.calls).toHaveLength(0);
  });

  it("a network error on check is not retried; a 429 is retried once", async () => {
    const a = mockFetch([new Error("reset"), report("SUCCESSFUL")]);
    await expect(sinchVerification(cfg(a.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(a.calls).toHaveLength(1);
    const b = mockFetch([err(429, 42900), report("SUCCESSFUL")]);
    await expect(sinchVerification(cfg(b.fn)).check!(req("123456"))).resolves.toEqual({ ok: true });
    expect(b.calls).toHaveLength(2);
  });
});

describe("sinchVerification through the router (live mode, mocked Sinch)", () => {
  it("start, check, weak-proof hold, and no notice SMS", async () => {
    const m = mockFetch([started(), report("SUCCESSFUL")]);
    const clock = createTestClock();
    const v = new Continuity({ mode: "live", providers: [sinchVerification(cfg(m.fn))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start(US, { appId: "demo", context: { accountId: "a1" } });
    expect(s).toMatchObject({ method: "sms_code", next: { type: "enter_code" } });
    const r = await v.check(s.id, { code: "123456" });
    expect(r.verified).toBe(true);
    expect(r.hold).toMatchObject({ active: true, reason: "weak_first_proof" });
    expect(m.calls).toHaveLength(2);
  });

  it("a wrong code (40003) keeps the verification open; the right code afterwards verifies", async () => {
    const m = mockFetch([started(), err(400, 40003, "Invalid identity or code."), report("SUCCESSFUL")]);
    const clock = createTestClock();
    const v = new Continuity({ mode: "live", providers: [sinchVerification(cfg(m.fn))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start(US, { appId: "demo", context: { purpose: "signup" } });
    const wrong = await v.check(s.id, { code: "0000" });
    expect(wrong.verified).toBe(false);
    expect(wrong.attemptsLeft).toBe(4);
    expect((await v.check(s.id, { code: "1234" })).verified).toBe(true);
    expect(m.calls.map((c) => c.method)).toEqual(["POST", "PUT", "PUT"]);
  });

  it("a FAIL status closes the verification: TOO_MANY_ATTEMPTS, and later checks don't call Sinch", async () => {
    const m = mockFetch([started(), err(400, 40003, "Invalid identity or code."), report("FAIL")]);
    const clock = createTestClock();
    const v = new Continuity({ mode: "live", providers: [sinchVerification(cfg(m.fn))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start(US, { appId: "demo", context: { purpose: "signup" } });
    expect((await v.check(s.id, { code: "0000" })).attemptsLeft).toBe(4);
    await expect(v.check(s.id, { code: "1234" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    await expect(v.check(s.id, { code: "1234" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    await expect(v.check(s.id)).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    expect(m.calls.map((c) => c.method)).toEqual(["POST", "PUT", "PUT"]);
  });

  it("a PENDING answer keeps the verification open", async () => {
    const m = mockFetch([started(), report("PENDING"), report("SUCCESSFUL")]);
    const clock = createTestClock();
    const v = new Continuity({ mode: "live", providers: [sinchVerification(cfg(m.fn))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start(US, { appId: "demo", context: { purpose: "signup" } });
    const first = await v.check(s.id, { code: "1111" });
    expect(first.verified).toBe(false);
    expect(first.attemptsLeft).toBe(4);
    expect((await v.check(s.id, { code: "1234" })).verified).toBe(true);
  });
});
