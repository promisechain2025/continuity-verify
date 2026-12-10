import { beforeEach, describe, expect, it, vi } from "vitest";
import { Continuity, ContinuityError, VONAGE_VERIFY_BASE_URL, createTestClock, vonageVerify, type VonageVerifyConfig } from "../src/index.js";
import { PersistentTestStore } from "./helpers.js";
import { jsonRes, mockFetch } from "./mock-fetch.js";

const KEY = "abcd1234";
const SECRET = "vonage-secret-xyz-9876";
const REQ = "c11236f4-00bf-4b89-84ba-88b25df97315";
const US = "+12067348669";

const prob = (status: number, code: string, title = "Problem", detail = "detail", extra: object = {}) =>
  jsonRes(status, { type: `https://developer.vonage.com/api-errors#${code}`, title, detail, instance: "trace", ...extra }, { "content-type": "application/problem+json" });
const started = (id = REQ) => jsonRes(202, { request_id: id });
const cfg = (fetch: typeof globalThis.fetch, extra: Partial<VonageVerifyConfig> = {}): VonageVerifyConfig => ({ apiKey: KEY, apiSecret: SECRET, fetch, sleep: async () => {}, ...extra });
const startReq = { phone: US, method: "sms_code" as const, verificationId: "ver_1" };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("real network disabled in tests"))));
});

describe("vonageVerify: config", () => {
  const f = mockFetch([]).fn;
  it("validates credentials and options", () => {
    expect(() => vonageVerify(cfg(f, { apiKey: "" }))).toThrow(/apiKey/);
    expect(() => vonageVerify(cfg(f, { apiSecret: " " }))).toThrow(/apiSecret/);
    expect(() => vonageVerify(cfg(f, { brand: "x".repeat(19) }))).toThrow(/brand/);
    expect(() => vonageVerify(cfg(f, { brand: "a:b" }))).toThrow(/brand/);
    expect(() => vonageVerify(cfg(f, { codeLength: 3 }))).toThrow(/codeLength/);
    expect(() => vonageVerify(cfg(f, { locale: "not a locale" }))).toThrow(/locale/);
    expect(() => vonageVerify(cfg(f, { maxRetries: 6 }))).toThrow(/maxRetries/);
    expect(() => vonageVerify({} as never)).toThrow(ContinuityError);
  });
  it("is a real provider for sms_code only, worldwide, with no notice or lookup", () => {
    const p = vonageVerify(cfg(f));
    expect(p).toMatchObject({ name: "vonage-verify", methods: ["sms_code"] });
    expect(p.sandboxOnly).toBeUndefined();
    expect(p.prefixes).toBeUndefined();
    expect(p.sendNotice).toBeUndefined();
    expect(p.lookupSimSwap).toBeUndefined();
  });
});

describe("vonageVerify: start", () => {
  it("POSTs a JSON workflow with a single sms channel, Basic auth, and the number without +", async () => {
    const m = mockFetch([started()]);
    await expect(vonageVerify(cfg(m.fn, { brand: "Acme", codeLength: 6, locale: "en-us" })).start!(startReq)).resolves.toEqual({ ref: REQ, codeLength: 6 });
    const c = m.calls[0]!;
    expect(c.method).toBe("POST");
    expect(c.url).toBe(VONAGE_VERIFY_BASE_URL);
    expect(c.headers.Authorization).toBe(`Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`);
    expect(c.headers["Content-Type"]).toBe("application/json");
    expect(c.json).toEqual({ brand: "Acme", code_length: 6, locale: "en-us", workflow: [{ channel: "sms", to: "12067348669" }] });
    expect(JSON.stringify(c.json)).not.toContain("voice");
  });

  it("rejects bad numbers and other methods before calling Vonage", async () => {
    const m = mockFetch([]);
    const p = vonageVerify(cfg(m.fn));
    await expect(p.start!({ ...startReq, phone: "12067348669" })).rejects.toMatchObject({ code: "INVALID_PHONE" });
    await expect(p.start!({ ...startReq, method: "mo_sms" })).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(m.calls).toHaveLength(0);
  });

  it("a response without a request_id is a PROVIDER_ERROR", async () => {
    const m = mockFetch([jsonRes(202, {})]);
    await expect(vonageVerify(cfg(m.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("maps errors to library codes, never leaking credentials or the number", async () => {
    const cases: Array<[Response, string]> = [
      [prob(422, "invalid-params", "Invalid params", "The value of one or more parameters is invalid", { invalid_parameters: [{ name: "workflow[0].to", reason: "12067348669 is invalid" }] }), "INVALID_PHONE"],
      [prob(422, "invalid-params", "Invalid params", "brand is too long", { invalid_parameters: [{ name: "brand" }] }), "PROVIDER_ERROR"],
      [prob(401, "unauthorized", "Unauthorized"), "PROVIDER_ERROR"],
      [prob(403, "forbidden", "Forbidden"), "PROVIDER_ERROR"],
      [prob(403, "low-balance", "Low balance", "Your balance is 0"), "PROVIDER_ERROR"],
      [prob(409, "concurrent", "Conflict", "Concurrent verifications to the same number are not allowed"), "RATE_LIMITED"],
      [prob(429, "throttled", "Rate Limit Hit"), "RATE_LIMITED"],
      [prob(400, "something-new", "New thing", "for 12067348669"), "PROVIDER_ERROR"],
    ];
    for (const [reply, code] of cases) {
      const m = mockFetch([reply, reply]);
      const e = (await vonageVerify(cfg(m.fn, { maxRetries: 0 })).start!(startReq).catch((x) => x)) as ContinuityError;
      expect(e).toBeInstanceOf(ContinuityError);
      expect(e.code).toBe(code);
      expect(e.provider).toBe("vonage-verify");
      expect(e.message).not.toContain(SECRET);
      expect(e.message).not.toContain("12067348669");
    }
    const m = mockFetch([prob(409, "concurrent")]);
    expect(await vonageVerify(cfg(m.fn)).start!(startReq).catch((x) => x)).toMatchObject({ code: "RATE_LIMITED", retryAfter: 60 });
  });

  it("a send is retried only on 429 or a refused connection, never a 5xx, reset, timeout or 4xx; maxRetries 0 never retries", async () => {
    const a = mockFetch([jsonRes(429, {}), Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), started()]);
    await expect(vonageVerify(cfg(a.fn, { maxRetries: 2 })).start!(startReq)).resolves.toEqual({ ref: REQ, codeLength: 6 });
    expect(a.calls).toHaveLength(3);
    for (const failure of [jsonRes(503, {}), new Error("reset"), Object.assign(new Error("t"), { name: "TimeoutError" })]) {
      const m = mockFetch([failure, started()]);
      await expect(vonageVerify(cfg(m.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
      expect(m.calls).toHaveLength(1);
    }
    const b = mockFetch([prob(401, "unauthorized"), started()]);
    await expect(vonageVerify(cfg(b.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(b.calls).toHaveLength(1);
    const c = mockFetch([new Error("reset"), started()]);
    await expect(vonageVerify(cfg(c.fn, { maxRetries: 0 })).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(c.calls).toHaveLength(1);
    const d = mockFetch([jsonRes(429, {}, { "retry-after": "9" })]);
    expect(await vonageVerify(cfg(d.fn, { maxRetries: 0 })).start!(startReq).catch((x) => x)).toMatchObject({ code: "RATE_LIMITED", retryAfter: 9 });
    const t = mockFetch([Object.assign(new Error("t"), { name: "TimeoutError" })]);
    expect(((await vonageVerify(cfg(t.fn, { maxRetries: 0 })).start!(startReq).catch((x) => x)) as Error).message).toMatch(/timed out/);
  });
});

describe("vonageVerify: check", () => {
  const req = (code: string | undefined, ref: string | null = REQ) => ({ method: "sms_code" as const, verificationId: "ver_1", ...(code !== undefined ? { code } : {}), ...(ref ? { ref } : {}) });

  it("POSTs the code to /v2/verify/{request_id}; completed is ok", async () => {
    const m = mockFetch([jsonRes(200, { request_id: REQ, status: "completed" })]);
    await expect(vonageVerify(cfg(m.fn)).check!(req("123 456"))).resolves.toEqual({ ok: true });
    expect(m.calls[0]!.url).toBe(`${VONAGE_VERIFY_BASE_URL}/${REQ}`);
    expect(m.calls[0]!.method).toBe("POST");
    expect(m.calls[0]!.json).toEqual({ code: "123456" });
  });

  it("a wrong code (invalid-code), or an unknown or finished request, is { ok: false }", async () => {
    for (const reply of [prob(400, "invalid-code"), prob(404, "request-not-found"), prob(404, "not-found"), jsonRes(404, {})]) {
      const m = mockFetch([reply]);
      await expect(vonageVerify(cfg(m.fn)).check!(req("000000"))).resolves.toEqual({ ok: false });
    }
  });

  it("an unexpected 200 status is not ok", async () => {
    const m = mockFetch([jsonRes(200, { request_id: REQ, status: "in progress" })]);
    await expect(vonageVerify(cfg(m.fn)).check!(req("123456"))).resolves.toEqual({ ok: false });
  });

  it("too many wrong codes (expired) is TOO_MANY_ATTEMPTS", async () => {
    const m = mockFetch([prob(410, "expired", "Gone", "Too many wrong codes")]);
    await expect(vonageVerify(cfg(m.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("does not call Vonage for input that cannot be a code, a bad ref, or another method", async () => {
    const m = mockFetch([]);
    const p = vonageVerify(cfg(m.fn));
    expect(await p.check!(req("abcdef"))).toEqual({ ok: false });
    expect(await p.check!(req(undefined))).toEqual({ ok: false });
    expect(await p.check!(req("123456", null))).toEqual({ ok: false });
    expect(await p.check!(req("123456", "../../etc"))).toEqual({ ok: false });
    expect(await p.check!({ method: "mo_sms", verificationId: "x", ref: REQ, code: "123456" })).toEqual({ ok: false });
    expect(m.calls).toHaveLength(0);
  });

  it("a network error on check is not retried; a 429 is retried once", async () => {
    const a = mockFetch([new Error("reset"), jsonRes(200, { status: "completed" })]);
    await expect(vonageVerify(cfg(a.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(a.calls).toHaveLength(1);
    const b = mockFetch([prob(429, "throttled"), jsonRes(200, { status: "completed" })]);
    await expect(vonageVerify(cfg(b.fn)).check!(req("123456"))).resolves.toEqual({ ok: true });
    expect(b.calls).toHaveLength(2);
  });
});

describe("vonageVerify through the router (live mode, mocked Vonage)", () => {
  it("start, check, weak-proof hold, and no notice SMS", async () => {
    const m = mockFetch([started(), jsonRes(200, { request_id: REQ, status: "completed" })]);
    const clock = createTestClock();
    const v = new Continuity({ mode: "live", providers: [vonageVerify(cfg(m.fn))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start(US, { appId: "demo", context: { accountId: "a1" } });
    expect(s).toMatchObject({ method: "sms_code", next: { type: "enter_code" } });
    const r = await v.check(s.id, { code: "123456" });
    expect(r.verified).toBe(true);
    expect(r.hold).toMatchObject({ active: true, reason: "weak_first_proof" });
    expect(m.calls).toHaveLength(2);
  });

  it("next.length is the code_length sent to Vonage", async () => {
    const m = mockFetch([started(), started()]);
    const clock = createTestClock();
    const mk = (extra = {}) => new Continuity({ mode: "live", providers: [vonageVerify(cfg(m.fn, extra))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    expect((await mk().start(US, { appId: "demo" })).next).toEqual({ type: "enter_code", length: 6 });
    expect((await mk({ codeLength: 4 }).start(US, { appId: "demo" })).next).toEqual({ type: "enter_code", length: 4 });
  });
});
