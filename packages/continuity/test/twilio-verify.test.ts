import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Continuity,
  ContinuityError,
  TWILIO_VERIFY_BASE_URL,
  createTwilioVerifyService,
  ensureTwilioVerifyService,
  findTwilioVerifyService,
  twilioVerify,
  type TwilioVerifyConfig,
} from "../src/index.js";
import { PersistentTestStore } from "./helpers.js";
import { createTestClock } from "../src/index.js";

const SID = "AC" + "a".repeat(32);
const TOKEN = "test-auth-token-not-real";
const SVC = "VA" + "b".repeat(32);
const VER = "VE" + "c".repeat(32);
const US = "+12067348669";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: URLSearchParams;
}
type Reply = Response | Error;

/** Mocked fetch: answers from a queue, records every request. Never touches the network. */
function mockFetch(replies: Reply[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: new URLSearchParams(String(init?.body ?? "")),
    });
    const r = replies.shift();
    if (!r) throw new Error("mock fetch: no reply queued");
    if (r instanceof Error) throw r;
    return r;
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const verification = (status = "pending", sid = VER) => json(201, { sid, service_sid: SVC, status, channel: "sms", to: US });
const check = (status: string, valid = status === "approved") => json(200, { sid: VER, status, valid, to: US });
const twErr = (http: number, code: number, message = "error") =>
  json(http, { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status: http });

function cfg(fetch: typeof globalThis.fetch, extra: Partial<TwilioVerifyConfig> = {}): TwilioVerifyConfig {
  return { accountSid: SID, authToken: TOKEN, verifySid: SVC, fetch, sleep: async () => {}, ...extra };
}

const startReq = { phone: US, method: "sms_code" as const, verificationId: "ver_1" };

beforeEach(() => {
  // Any accidental use of global fetch fails the test: no real network in tests.
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("real network disabled in tests"))));
});

describe("twilioVerify: config", () => {
  const f = mockFetch([]).fn;
  it("validates the account SID, auth token, service SID and options", () => {
    expect(() => twilioVerify(cfg(f, { accountSid: "nope" }))).toThrow(/Account SID/);
    expect(() => twilioVerify(cfg(f, { authToken: " " }))).toThrow(/authToken is required/);
    expect(() => twilioVerify(cfg(f, { verifySid: "VA123" }))).toThrow(/Verify Service SID/);
    expect(() => twilioVerify(cfg(f, { serviceName: "x".repeat(31) }))).toThrow(/serviceName/);
    expect(() => twilioVerify(cfg(f, { maxRetries: 9 }))).toThrow(/maxRetries/);
    expect(() => twilioVerify({} as never)).toThrow(ContinuityError);
    try {
      twilioVerify(cfg(f, { authToken: "" }));
    } catch (e) {
      expect(e).toMatchObject({ code: "INVALID_CONFIG", provider: "twilio-verify" });
    }
  });

  it("is a real (non-sandbox) provider that runs the sms_code method worldwide", () => {
    const p = twilioVerify(cfg(f));
    expect(p).toMatchObject({ name: "twilio-verify", methods: ["sms_code"], serviceSid: SVC });
    expect(p.sandboxOnly).toBeUndefined();
    expect(p.prefixes).toBeUndefined();
    expect(p.sendNotice).toBeUndefined(); // Verify cannot send free text
    expect(twilioVerify(cfg(f, { prefixes: ["+1"] })).prefixes).toEqual(["+1"]);
  });

  it("is accepted by live mode", () => {
    const clock = createTestClock();
    expect(
      () => new Continuity({ mode: "live", providers: [twilioVerify(cfg(f))], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock }),
    ).not.toThrow();
  });
});

describe("twilioVerify: start", () => {
  it("POSTs a Verification with To and Channel=sms, basic auth, and returns the verification SID as ref", async () => {
    const m = mockFetch([verification()]);
    const p = twilioVerify(cfg(m.fn));
    await expect(p.start!(startReq)).resolves.toEqual({ ref: VER });
    expect(m.calls).toHaveLength(1);
    const c = m.calls[0]!;
    expect(c.method).toBe("POST");
    expect(c.url).toBe(`${TWILIO_VERIFY_BASE_URL}/Services/${SVC}/Verifications`);
    expect(c.body.get("To")).toBe(US);
    expect(c.body.get("Channel")).toBe("sms");
    expect(c.headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`);
  });

  it("rejects non-E.164 numbers and unsupported methods before calling Twilio", async () => {
    const m = mockFetch([]);
    const p = twilioVerify(cfg(m.fn));
    await expect(p.start!({ ...startReq, phone: "2067348669" })).rejects.toMatchObject({ code: "INVALID_PHONE" });
    await expect(p.start!({ ...startReq, method: "mo_sms" })).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(m.calls).toHaveLength(0);
  });

  it("without a verifySid, finds the named service, remembers it, and uses it", async () => {
    const m = mockFetch([
      json(200, { services: [{ sid: "VA" + "d".repeat(32), friendly_name: "Other" }, { sid: SVC, friendly_name: "Continuity test", code_length: 6 }], meta: { next_page_url: null } }),
      verification(),
      verification("pending", "VE" + "e".repeat(32)),
    ]);
    const { verifySid: _drop, ...rest } = cfg(m.fn, { serviceName: "Continuity test" });
    const p = twilioVerify(rest);
    expect(p.serviceSid).toBeUndefined();
    await p.start!(startReq);
    expect(m.calls[0]!.method).toBe("GET");
    expect(m.calls[0]!.url).toBe(`${TWILIO_VERIFY_BASE_URL}/Services?PageSize=100`);
    expect(m.calls[1]!.url).toBe(`${TWILIO_VERIFY_BASE_URL}/Services/${SVC}/Verifications`);
    expect(p.serviceSid).toBe(SVC);
    await p.start!({ ...startReq, verificationId: "ver_2" });
    expect(m.calls).toHaveLength(3); // no second lookup
  });

  it("without a verifySid and no matching service, creates one", async () => {
    const m = mockFetch([
      json(200, { services: [], meta: { next_page_url: null } }),
      json(201, { sid: SVC, friendly_name: "Continuity", code_length: 6 }),
      verification(),
    ]);
    const { verifySid: _drop, ...rest } = cfg(m.fn);
    await twilioVerify(rest).start!(startReq);
    expect(m.calls[1]!.method).toBe("POST");
    expect(m.calls[1]!.url).toBe(`${TWILIO_VERIFY_BASE_URL}/Services`);
    expect(m.calls[1]!.body.get("FriendlyName")).toBe("Continuity");
  });

  it("maps trial-unverified and invalid-number errors to INVALID_PHONE, with no secrets in the message", async () => {
    for (const code of [21608, 60200, 21211, 21614, 60205]) {
      const m = mockFetch([twErr(400, code, "Twilio's own message")]);
      const e = (await twilioVerify(cfg(m.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
      expect(e).toBeInstanceOf(ContinuityError);
      expect(e.code).toBe("INVALID_PHONE");
      expect(e.provider).toBe("twilio-verify");
      expect(e.message).toContain(String(code));
      expect(e.message).not.toContain(TOKEN);
      expect(e.message).not.toContain(SID);
    }
    const m = mockFetch([twErr(403, 21608)]); // the real shape: Twilio answers HTTP 403 (seen live 2026-12-09)
    const e = (await twilioVerify(cfg(m.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e.message).toMatch(/trial/i);
  });

  it("maps rate limits: HTTP 429 and codes 20429, 60203, 60212 to RATE_LIMITED (retried only where safe)", async () => {
    const m429 = mockFetch([twErr(429, 20429), twErr(429, 20429)]);
    const e1 = (await twilioVerify(cfg(m429.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e1).toMatchObject({ code: "RATE_LIMITED" });
    expect(m429.calls).toHaveLength(2); // one retry by default

    const m429b = mockFetch([json(429, { code: 20429, message: "slow down" }, { "retry-after": "7" })]);
    const e2 = (await twilioVerify(cfg(m429b.fn, { maxRetries: 0 })).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e2).toMatchObject({ code: "RATE_LIMITED", retryAfter: 7 });

    const m3 = mockFetch([twErr(429, 60203, "Max send attempts reached"), verification()]);
    const e3 = (await twilioVerify(cfg(m3.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e3).toMatchObject({ code: "RATE_LIMITED", retryAfter: 600 });
    expect(m3.calls).toHaveLength(1); // a per-number limit is final: no retry, so no extra SMS

    const m4 = mockFetch([twErr(429, 60212), verification()]);
    expect(await twilioVerify(cfg(m4.fn)).start!(startReq).catch((x) => x)).toMatchObject({ code: "RATE_LIMITED" });
    expect(m4.calls).toHaveLength(1); // concurrent requests for one number: final, not retried
  });

  it("a send is retried only when nothing was sent (refused connection, 429); maxRetries: 0 never retries", async () => {
    const refused = mockFetch([Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), verification()]);
    await expect(twilioVerify(cfg(refused.fn)).start!(startReq)).resolves.toEqual({ ref: VER });
    expect(refused.calls).toHaveLength(2);

    // After a 5xx, a reset or a timeout the SMS may already be on its way: no second send.
    for (const failure of [json(503, {}), new Error("socket hang up"), Object.assign(new Error("t"), { name: "TimeoutError" })]) {
      const m = mockFetch([failure, verification()]);
      await expect(twilioVerify(cfg(m.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
      expect(m.calls).toHaveLength(1);
    }

    const none = mockFetch([Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), verification()]);
    await expect(twilioVerify(cfg(none.fn, { maxRetries: 0 })).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(none.calls).toHaveLength(1);

    const timeout = mockFetch([Object.assign(new Error("t"), { name: "TimeoutError" })]);
    const e = (await twilioVerify(cfg(timeout.fn, { maxRetries: 0 })).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(e.message).toMatch(/timed out/);
  });

  it("a 403 that carries a Twilio code is mapped by the code, not reported as an authentication failure", async () => {
    const trial = mockFetch([twErr(403, 21608, "During trial, the recipient must be a verified tester.")]);
    const e1 = (await twilioVerify(cfg(trial.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e1).toMatchObject({ code: "INVALID_PHONE" });
    expect(e1.message).toMatch(/trial/i);
    expect(e1.message).not.toMatch(/authentication/i);
    expect(trial.calls).toHaveLength(1);

    const fraud = mockFetch([twErr(403, 60410, "Fraud Guard blocked this request")]);
    const e2 = (await twilioVerify(cfg(fraud.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e2).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(e2.message).toContain("60410");
    expect(e2.message).not.toMatch(/authentication/i);
  });

  it("authentication failures are PROVIDER_ERROR and never echo credentials", async () => {
    for (const reply of [twErr(401, 20003, "Authenticate"), json(403, {})]) {
      const m = mockFetch([reply]);
      const e = (await twilioVerify(cfg(m.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
      expect(e).toMatchObject({ code: "PROVIDER_ERROR" });
      expect(e.message).toMatch(/authentication failed/);
      expect(e.message).not.toContain(TOKEN);
    }
  });

  it("other Twilio errors become PROVIDER_ERROR with Twilio's code", async () => {
    const m = mockFetch([twErr(400, 60410, "Delivery attempt blocked")]);
    const e = (await twilioVerify(cfg(m.fn)).start!(startReq).catch((x) => x)) as ContinuityError;
    expect(e).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(e.message).toContain("60410");
  });

  it("an unexpected verification status is a PROVIDER_ERROR", async () => {
    const m = mockFetch([verification("canceled")]);
    await expect(twilioVerify(cfg(m.fn)).start!(startReq)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });
});

describe("twilioVerify: check", () => {
  const req = (code: string, ref: string | null = VER) => ({ method: "sms_code" as const, verificationId: "ver_1", code, ...(ref ? { ref } : {}) });

  it("POSTs VerificationCheck with the verification SID and the code; approved means ok", async () => {
    const m = mockFetch([check("approved")]);
    await expect(twilioVerify(cfg(m.fn)).check!(req("123456"))).resolves.toEqual({ ok: true });
    const c = m.calls[0]!;
    expect(c.url).toBe(`${TWILIO_VERIFY_BASE_URL}/Services/${SVC}/VerificationCheck`);
    expect(c.body.get("VerificationSid")).toBe(VER);
    expect(c.body.get("Code")).toBe("123456");
    expect(c.body.get("To")).toBeNull();
  });

  it("strips spaces from the typed code", async () => {
    const m = mockFetch([check("approved")]);
    await twilioVerify(cfg(m.fn)).check!(req("123 456"));
    expect(m.calls[0]!.body.get("Code")).toBe("123456");
  });

  it("pending (wrong code) is not ok", async () => {
    const m = mockFetch([check("pending")]);
    await expect(twilioVerify(cfg(m.fn)).check!(req("000000"))).resolves.toEqual({ ok: false });
  });

  it("an expired, already-approved or unknown verification (404 / 20404) is not ok", async () => {
    const m = mockFetch([twErr(404, 20404, "The requested resource was not found")]);
    await expect(twilioVerify(cfg(m.fn)).check!(req("123456"))).resolves.toEqual({ ok: false });
  });

  it("max attempts (status max_attempts_reached or code 60202) is TOO_MANY_ATTEMPTS", async () => {
    const a = mockFetch([check("max_attempts_reached")]);
    await expect(twilioVerify(cfg(a.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    const b = mockFetch([twErr(429, 60202, "Max check attempts reached")]);
    await expect(twilioVerify(cfg(b.fn, { maxRetries: 0 })).check!(req("123456"))).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("does not call Twilio for things that cannot be a code, a missing ref, or another method", async () => {
    const m = mockFetch([]);
    const p = twilioVerify(cfg(m.fn));
    expect(await p.check!(req("abcdef"))).toEqual({ ok: false });
    expect(await p.check!(req("12"))).toEqual({ ok: false });
    expect(await p.check!(req("123456", null))).toEqual({ ok: false });
    expect(await p.check!({ method: "mo_sms", verificationId: "x", ref: VER })).toEqual({ ok: false });
    expect(m.calls).toHaveLength(0);
  });

  it("a network error on check is not retried (the code may already be approved) and is a PROVIDER_ERROR", async () => {
    const m = mockFetch([new Error("reset"), check("approved")]);
    await expect(twilioVerify(cfg(m.fn)).check!(req("123456"))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(m.calls).toHaveLength(1);
  });

  it("a rate-limited check is retried once", async () => {
    const m = mockFetch([twErr(429, 20429), check("approved")]);
    await expect(twilioVerify(cfg(m.fn)).check!(req("123456"))).resolves.toEqual({ ok: true });
    expect(m.calls).toHaveLength(2);
  });
});

describe("twilio verify service helpers", () => {
  const auth = (fetch: typeof globalThis.fetch) => ({ accountSid: SID, authToken: TOKEN, fetch });

  it("createTwilioVerifyService POSTs FriendlyName and CodeLength", async () => {
    const m = mockFetch([json(201, { sid: SVC, friendly_name: "Continuity test", code_length: 6 })]);
    await expect(createTwilioVerifyService(auth(m.fn), { friendlyName: "Continuity test", codeLength: 6 })).resolves.toEqual({
      sid: SVC,
      friendlyName: "Continuity test",
      codeLength: 6,
    });
    expect(m.calls[0]!.body.get("FriendlyName")).toBe("Continuity test");
    expect(m.calls[0]!.body.get("CodeLength")).toBe("6");
  });

  it("findTwilioVerifyService follows pages on Twilio's Verify host only and matches the exact name", async () => {
    const next = `${TWILIO_VERIFY_BASE_URL}/Services?PageSize=100&Page=1&PageToken=abc`;
    const m = mockFetch([
      json(200, { services: [{ sid: "VA" + "1".repeat(32), friendly_name: "Continuity" }], meta: { next_page_url: next } }),
      json(200, { services: [{ sid: SVC, friendly_name: "Continuity test", code_length: 6 }], meta: { next_page_url: null } }),
    ]);
    expect((await findTwilioVerifyService(auth(m.fn), "Continuity test"))?.sid).toBe(SVC);
    expect(m.calls[1]!.url).toBe(next);

    const evil = mockFetch([json(200, { services: [], meta: { next_page_url: "https://evil.example/Services" } })]);
    expect(await findTwilioVerifyService(auth(evil.fn), "Continuity test")).toBeUndefined();
    expect(evil.calls).toHaveLength(1);
  });

  it("ensureTwilioVerifyService reuses an existing service and creates only when missing", async () => {
    const have = mockFetch([json(200, { services: [{ sid: SVC, friendly_name: "Continuity test", code_length: 6 }], meta: {} })]);
    expect((await ensureTwilioVerifyService(auth(have.fn), "Continuity test")).sid).toBe(SVC);
    expect(have.calls).toHaveLength(1);

    const none = mockFetch([json(200, { services: [], meta: {} }), json(201, { sid: SVC, friendly_name: "Continuity test", code_length: 6 })]);
    expect((await ensureTwilioVerifyService(auth(none.fn), "Continuity test")).sid).toBe(SVC);
    expect(none.calls).toHaveLength(2);
  });

  it("validates credentials and surfaces auth errors without leaking them", async () => {
    await expect(findTwilioVerifyService({ accountSid: "bad", authToken: TOKEN }, "x")).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    const m = mockFetch([twErr(401, 20003)]);
    const e = (await findTwilioVerifyService(auth(m.fn), "x").catch((x) => x)) as ContinuityError;
    expect(e.message).toMatch(/authentication failed/);
    expect(e.message).not.toContain(TOKEN);
  });
});

describe("twilioVerify through the router (live mode, mocked Twilio)", () => {
  function live(fetchFn: typeof fetch, extra: Partial<TwilioVerifyConfig> = {}) {
    const clock = createTestClock();
    const store = new PersistentTestStore(clock);
    const v = new Continuity({ mode: "live", providers: [twilioVerify(cfg(fetchFn, extra))], store, hmacKey: "k".repeat(32), clock });
    return { v, clock };
  }

  it("next.length: configured codeLength, else the service's code_length when found by name, else policy.codeLength", async () => {
    const services = (len: number) => json(200, { services: [{ sid: SVC, friendly_name: "Continuity", code_length: len }], meta: {} });
    const a = mockFetch([verification()]);
    expect((await live(a.fn, { codeLength: 4 }).v.start(US, { appId: "demo" })).next).toEqual({ type: "enter_code", length: 4 });
    const b = mockFetch([services(5), verification()]);
    expect((await live(b.fn, { verifySid: undefined }).v.start(US, { appId: "demo" })).next).toEqual({ type: "enter_code", length: 5 });
    const c = mockFetch([verification()]);
    expect((await live(c.fn).v.start(US, { appId: "demo" })).next).toEqual({ type: "enter_code", length: 6 });
    expect(() => twilioVerify(cfg(c.fn, { codeLength: 11 }))).toThrow(/codeLength/);
  });

  it("start sends via Twilio, check verifies, and the weak-proof hold applies with no extra SMS", async () => {
    const m = mockFetch([verification(), check("approved")]);
    const { v } = live(m.fn);
    const s = await v.start(US, { appId: "demo", context: { accountId: "yosief" } });
    expect(s).toMatchObject({ method: "sms_code", next: { type: "enter_code", length: 6 } });
    const r = await v.check(s.id, { code: "123456" });
    expect(r.verified).toBe(true);
    expect(r.hold).toMatchObject({ active: true, reason: "weak_first_proof" });
    expect(r.riskCaps.level).toBe("reduced");
    // One Verifications call and one VerificationCheck; no notice SMS.
    expect(m.calls.map((c) => c.url.split("/").pop())).toEqual(["Verifications", "VerificationCheck"]);
  });

  it("a wrong code is not verified, and the router counts the attempt", async () => {
    const m = mockFetch([verification(), check("pending")]);
    const { v } = live(m.fn);
    const s = await v.start(US);
    const r = await v.check(s.id, { code: "000000" });
    expect(r).toMatchObject({ verified: false, attemptsLeft: 4 });
  });

  it("a trial-unverified number surfaces as INVALID_PHONE from start", async () => {
    const m = mockFetch([twErr(400, 21608, "unverified")]);
    const { v } = live(m.fn);
    await expect(v.start(US)).rejects.toMatchObject({ code: "INVALID_PHONE", provider: "twilio-verify" });
  });
});
