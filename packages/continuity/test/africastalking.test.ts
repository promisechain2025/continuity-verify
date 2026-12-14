import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AFRICASTALKING_SMS_URL,
  Continuity,
  ContinuityError,
  africastalking,
  createTestClock,
  redactWebhookUrl,
  fakeWhatsApp,
  MemoryStore,
  type AfricasTalkingConfig,
} from "../src/index.js";
import { KE, PersistentTestStore } from "./helpers.js";

const KEY = "test-api-key-not-real";
const TOKEN = "t".repeat(32);

interface Call {
  url: string;
  headers: Record<string, string>;
  body: URLSearchParams;
}

type Reply = Response | Error;

/** What Node's fetch throws when the TCP connection is refused: nothing reached the server. */
function refused(): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
}

/** Mocked fetch: answers from a queue, records every request. Never touches the network. */
function mockFetch(replies: Reply[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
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

function atJson(statusCode: number, http = 201, messageId = "ATXid_123"): Response {
  return new Response(
    JSON.stringify({
      SMSMessageData: {
        Message: "Sent to 1/1 Total Cost: KES 0.8000",
        Recipients: [{ statusCode, number: KE, status: statusCode < 400 ? "Success" : "Failed", cost: "KES 0.8000", messageId }],
      },
    }),
    { status: http, headers: { "content-type": "application/json" } },
  );
}

function cfg(fetch: typeof globalThis.fetch, extra: Partial<AfricasTalkingConfig> = {}): AfricasTalkingConfig {
  return {
    username: "sandbox",
    apiKey: KEY,
    sandbox: true,
    webhookAuth: { mode: "url_token", token: TOKEN },
    fetch,
    sleep: async () => {},
    ...extra,
  };
}

/** Pulls the 6-digit code out of the SMS the mock "sent". */
function sentCode(c: Call): string {
  const m = /\b(\d{6})\b/.exec(c.body.get("message") ?? "");
  if (!m) throw new Error("no code in message");
  return m[1]!;
}

const hookUrl = `https://api.example.com/hooks/at/${TOKEN}`;

beforeEach(() => {
  // Any accidental use of global fetch fails the test: no real network in tests.
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("real network disabled in tests"))));
});

describe("africastalking: config", () => {
  const f = mockFetch([]).fn;
  it("requires username, apiKey, explicit sandbox and webhookAuth", () => {
    expect(() => africastalking({ ...cfg(f), username: "" })).toThrow(/username/);
    expect(() => africastalking({ ...cfg(f), apiKey: "" })).toThrow(/apiKey/);
    expect(() => africastalking({ ...cfg(f), sandbox: undefined as unknown as boolean })).toThrow(/sandbox must be/);
    expect(() => africastalking({ ...cfg(f), webhookAuth: undefined as never })).toThrow(/webhookAuth is required/);
  });
  it("rejects a sandbox/username mismatch", () => {
    expect(() => africastalking(cfg(f, { username: "myapp" }))).toThrow(/always "sandbox"/);
    expect(() => africastalking(cfg(f, { sandbox: false }))).toThrow(/set sandbox: true/);
  });
  it("validates the webhook secret and allowlist", () => {
    expect(() => africastalking(cfg(f, { webhookAuth: { mode: "url_token", token: "short" } }))).toThrow(/16 characters/);
    expect(() => africastalking(cfg(f, { webhookAuth: { mode: "ip_allowlist", allow: [] } }))).toThrow(/at least one/);
    expect(() => africastalking(cfg(f, { webhookAuth: { mode: "ip_allowlist", allow: ["nope"] } }))).toThrow(/not an IP/);
  });
  it("advertises mo_sms and missed_call only when the numbers are configured", () => {
    expect(africastalking(cfg(f)).methods).toEqual(["sms_code"]);
    expect(africastalking(cfg(f, { shortCode: "20880", voiceNumber: "+254711082300" })).methods).toEqual([
      "sms_code",
      "mo_sms",
      "missed_call",
    ]);
  });
  it("is a real provider when sandbox is false (usable in live mode) and covers AT's SMS countries by default", () => {
    const p = africastalking(cfg(f, { sandbox: false, username: "myapp", store: new PersistentTestStore(createTestClock()) }));
    expect(p.sandboxOnly).toBe(false);
    expect(p.prefixes).toContain("+254");
    expect(p.prefixes).toContain("+234");
    expect(p.prefixes).toContain("+251");
  });

  it("routes an Ethiopian number to Africa's Talking by default, and not a number outside its prefixes", async () => {
    const m = mockFetch([atJson(101)]);
    const clock = createTestClock();
    const at = africastalking(cfg(m.fn, { sandbox: false, username: "myapp", store: new PersistentTestStore(clock) }));
    const v = new Continuity({ mode: "live", providers: [at], store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), clock });
    const s = await v.start("+251911234567", { appId: "demo" });
    expect(s.method).toBe("sms_code");
    expect(m.calls).toHaveLength(1);
    await expect(v.start("+12025550123", { appId: "demo" })).rejects.toMatchObject({ code: "NO_PROVIDER_FOR_ROUTE" });
  });
});

describe("africastalking: sending SMS codes", () => {
  it("posts a form-encoded SMS to the AT sandbox with the apiKey header", async () => {
    const m = mockFetch([atJson(101)]);
    const p = africastalking(cfg(m.fn, { senderId: "MYAPP" }));
    const res = await p.start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });
    expect(res).toEqual({ ref: "ATXid_123", codeLength: 6 });
    expect(m.calls).toHaveLength(1);
    const c = m.calls[0]!;
    expect(c.url).toBe(AFRICASTALKING_SMS_URL.sandbox);
    expect(c.headers.apiKey).toBe(KEY);
    expect(c.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(c.body.get("username")).toBe("sandbox");
    expect(c.body.get("to")).toBe(KE);
    expect(c.body.get("from")).toBe("MYAPP");
    expect(c.body.get("bulkSMSMode")).toBe("1");
    expect(sentCode(c)).toMatch(/^\d{6}$/);
  });

  it("uses the production endpoint when sandbox is false", async () => {
    const m = mockFetch([atJson(102)]);
    const p = africastalking(cfg(m.fn, { sandbox: false, username: "myapp", store: new PersistentTestStore(createTestClock()) }));
    await p.start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });
    expect(m.calls[0]!.url).toBe(AFRICASTALKING_SMS_URL.live);
  });

  it("production needs a shared persistent store (a code from one instance must check on another)", () => {
    const m = mockFetch([]);
    expect(() => africastalking(cfg(m.fn, { sandbox: false, username: "myapp" }))).toThrow(/persistent: true/);
    expect(() =>
      africastalking(cfg(m.fn, { sandbox: false, username: "myapp", store: new MemoryStore(createTestClock()) })),
    ).toThrow(/persistent: true/);
  });

  it("two production instances sharing a store check each other's codes", async () => {
    const store = new PersistentTestStore(createTestClock());
    const m = mockFetch([atJson(101)]);
    const a = africastalking(cfg(m.fn, { sandbox: false, username: "myapp", store }));
    const b = africastalking(cfg(m.fn, { sandbox: false, username: "myapp", store }));
    await a.start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });
    expect(await b.check!({ method: "sms_code", verificationId: "ver_1", code: sentCode(m.calls[0]!) })).toEqual({ ok: true });
  });

  it("omits from when no senderId is set", async () => {
    const m = mockFetch([atJson(100)]);
    await africastalking(cfg(m.fn)).start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });
    expect(m.calls[0]!.body.has("from")).toBe(false);
  });

  it("checks the typed code locally, one time only", async () => {
    const m = mockFetch([atJson(101)]);
    const p = africastalking(cfg(m.fn));
    await p.start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });
    const code = sentCode(m.calls[0]!);
    const wrong = code === "111111" ? "222222" : "111111";
    expect(await p.check!({ method: "sms_code", verificationId: "ver_1", code: wrong })).toEqual({ ok: false });
    expect(await p.check!({ method: "sms_code", verificationId: "ver_2", code })).toEqual({ ok: false });
    expect(await p.check!({ method: "sms_code", verificationId: "ver_1", code })).toEqual({ ok: true });
    expect(await p.check!({ method: "sms_code", verificationId: "ver_1", code })).toEqual({ ok: false }); // replay
    expect(m.calls).toHaveLength(1); // check never calls AT
  });

  it("expires codes after codeTtlMinutes", async () => {
    vi.useFakeTimers();
    try {
      const m = mockFetch([atJson(101)]);
      const p = africastalking(cfg(m.fn, { codeTtlMinutes: 10 }));
      await p.start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });
      vi.advanceTimersByTime(11 * 60_000);
      expect(await p.check!({ method: "sms_code", verificationId: "ver_1", code: sentCode(m.calls[0]!) })).toEqual({ ok: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the short code / voice number as the reverse-flow target and sends nothing", async () => {
    const m = mockFetch([]);
    const p = africastalking(cfg(m.fn, { shortCode: "20880", voiceNumber: "+254711082300" }));
    expect(await p.start!({ phone: KE, method: "mo_sms", verificationId: "v", nonce: "ABCDEFGH" })).toEqual({ target: "20880" });
    expect(await p.start!({ phone: KE, method: "missed_call", verificationId: "v" })).toEqual({ target: "+254711082300" });
    expect(m.calls).toHaveLength(0);
  });

  it("sends the 'reply NO' notice as a plain SMS", async () => {
    const m = mockFetch([atJson(101)]);
    await africastalking(cfg(m.fn)).sendNotice!(KE, "Your number was just used to sign up. Not you? Reply NO.");
    expect(m.calls[0]!.body.get("message")).toContain("Reply NO");
  });
});

describe("africastalking: errors and retries", () => {
  const start = (p: ReturnType<typeof africastalking>) => p.start!({ phone: KE, method: "sms_code", verificationId: "ver_1" });

  it("maps recipient status codes", async () => {
    const cases: Array<[number, string]> = [
      [403, "INVALID_PHONE"],
      [404, "INVALID_PHONE"],
      [405, "PROVIDER_ERROR"],
      [406, "PROVIDER_ERROR"],
      [401, "PROVIDER_ERROR"],
      [402, "PROVIDER_ERROR"],
    ];
    for (const [sc, code] of cases) {
      const m = mockFetch([atJson(sc)]);
      await expect(start(africastalking(cfg(m.fn)))).rejects.toMatchObject({ code, provider: "africastalking" });
      expect(m.calls).toHaveLength(1); // recipient rejections are not retried
    }
  });

  it("parses a 409 DoNotDisturb response body", async () => {
    const m = mockFetch([atJson(409, 409)]);
    await expect(start(africastalking(cfg(m.fn)))).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      message: expect.stringContaining("DoNotDisturbRejection"),
    });
  });

  it("maps HTTP 401 to PROVIDER_ERROR without retrying and never leaks the API key", async () => {
    const m = mockFetch([new Response("The supplied authentication is invalid", { status: 401 })]);
    const e = await start(africastalking(cfg(m.fn))).catch((x) => x);
    expect(e).toBeInstanceOf(ContinuityError);
    expect(e.code).toBe("PROVIDER_ERROR");
    expect(e.message).toMatch(/authentication failed/);
    expect(String(e.message) + String(e.stack)).not.toContain(KEY);
    expect(m.calls).toHaveLength(1);
  });

  it("retries only failures that prove nothing was sent: a refused connection and HTTP 429", async () => {
    const m = mockFetch([refused(), new Response("", { status: 429 }), atJson(101)]);
    const p = africastalking(cfg(m.fn));
    await start(p);
    expect(m.calls).toHaveLength(3);
    expect(new Set(m.calls.map(sentCode)).size).toBe(1);
  });

  it("never retries after the SMS may have been sent: 5xx, timeout, reset or unknown network error", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    for (const failure of [new Response("oops", { status: 503 }), new Response("", { status: 500 }), timeout, reset, new TypeError("fetch failed")]) {
      const m = mockFetch([failure, atJson(101)]);
      const p = africastalking(cfg(m.fn, { maxRetries: 2 }));
      await expect(start(p)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
      expect(m.calls).toHaveLength(1);
      // The code is forgotten, so a later check can't pass on an unconfirmed send.
      expect(await p.check!({ method: "sms_code", verificationId: "ver_1", code: sentCode(m.calls[0]!) })).toEqual({ ok: false });
    }
  });

  it("gives up after maxRetries and forgets the code", async () => {
    const m = mockFetch([refused(), refused(), refused()]);
    const p = africastalking(cfg(m.fn, { maxRetries: 2 }));
    await expect(start(p)).rejects.toMatchObject({ code: "PROVIDER_ERROR", message: expect.stringContaining("network error") });
    expect(m.calls).toHaveLength(3);
    expect(await p.check!({ method: "sms_code", verificationId: "ver_1", code: sentCode(m.calls[0]!) })).toEqual({ ok: false });
  });

  it("the notice is not resent after a timeout either", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const m = mockFetch([timeout, atJson(101)]);
    await expect(africastalking(cfg(m.fn)).sendNotice!(KE, "Reply NO")).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(m.calls).toHaveLength(1);
  });

  it("maps HTTP 429 to RATE_LIMITED with retryAfter", async () => {
    const r = () => new Response("", { status: 429, headers: { "retry-after": "30" } });
    const m = mockFetch([r(), r()]);
    await expect(start(africastalking(cfg(m.fn, { maxRetries: 1 })))).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfter: 30 });
    expect(m.calls).toHaveLength(2);
  });


  it("rejects a non-JSON success body", async () => {
    const m = mockFetch([new Response("<html>", { status: 201 })]);
    await expect(start(africastalking(cfg(m.fn)))).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });
});

describe("africastalking: callbacks", () => {
  const p = () => africastalking(cfg(mockFetch([]).fn, { shortCode: "20880", voiceNumber: "+254711082300" }));

  it("parses an incoming SMS (raw form body) as an MO-SMS proof", async () => {
    const body = "date=2026-12-07+12%3A00%3A00&from=%2B254712345678&id=ATXid_in1&linkId=&text=Verify+ABCDEFGH&to=20880&networkCode=63902";
    const c = await p().parseCallback({ provider: "africastalking", url: hookUrl, body });
    expect(c).toEqual({ kind: "incoming_sms", event: { type: "message", channel: "sms", from: KE, text: "Verify ABCDEFGH" } });
  });

  it("restores a raw (not percent-encoded) + in the sender", async () => {
    const c = await p().parseCallback({ provider: "africastalking", url: hookUrl, body: "from=+254712345678&text=NO&to=20880" });
    expect(c).toMatchObject({ kind: "incoming_sms", event: { from: KE, text: "NO" } });
  });

  it("parses a parsed-object body and adds + to bare international numbers", async () => {
    const c = await p().parseCallback({ provider: "africastalking", url: hookUrl, body: { from: "254712345678", text: "NO", to: "20880" } });
    expect(c).toEqual({ kind: "incoming_sms", event: { type: "message", channel: "sms", from: KE, text: "NO" } });
  });

  it("ignores messages to another short code", async () => {
    const c = await p().parseCallback({ provider: "africastalking", url: hookUrl, body: { from: KE, text: "hi", to: "99999" } });
    expect(c).toEqual({ kind: "ignored", reason: "other_short_code" });
  });

  it("classifies delivery reports and exposes them by message id", async () => {
    const seen: string[] = [];
    const a = africastalking(cfg(mockFetch([]).fn, { onDeliveryReport: (r) => seen.push(r.status) }));
    const c = await a.parseCallback({
      provider: "africastalking",
      url: hookUrl,
      body: "id=ATXid_123&status=Failed&phoneNumber=%2B254712345678&networkCode=63902&failureReason=DeliveryFailure&retryCount=1",
    });
    expect(c).toMatchObject({ kind: "delivery_report", report: { messageId: "ATXid_123", state: "failed", failureReason: "DeliveryFailure", retryCount: 1 } });
    expect(a.deliveryStatus("ATXid_123")?.status).toBe("Failed");
    await a.parseCallback({ provider: "africastalking", url: hookUrl, body: { id: "ATXid_9", status: "Success", phoneNumber: KE } });
    expect(a.deliveryStatus("ATXid_9")?.state).toBe("delivered");
    expect(seen).toEqual(["Failed", "Success"]);
    expect(await a.parseWebhook!({ provider: "africastalking", url: hookUrl, body: { id: "x", status: "Success" } })).toBeNull();
  });

  it("treats an active inbound voice call as a missed call, and ignores final and outbound events", async () => {
    const a = p();
    const inbound = "isActive=1&sessionId=ATVId_1&direction=Inbound&callerNumber=%2B254712345678&destinationNumber=%2B254711082300";
    expect(await a.parseCallback({ provider: "africastalking", url: hookUrl, body: inbound })).toEqual({
      kind: "voice_inbound",
      event: { type: "missed_call", from: KE },
    });
    const fin = "isActive=0&sessionId=ATVId_1&direction=Inbound&callerNumber=%2B254712345678&durationInSeconds=0";
    expect(await a.parseCallback({ provider: "africastalking", url: hookUrl, body: fin })).toMatchObject({ kind: "ignored" });
    const out = "isActive=1&sessionId=ATVId_2&direction=Outbound&callerNumber=%2B254712345678";
    expect(await a.parseCallback({ provider: "africastalking", url: hookUrl, body: out })).toMatchObject({ kind: "ignored", reason: "outbound_call" });
  });

  it("ignores inbound calls to a different AT voice number", async () => {
    const c = await p().parseCallback({
      provider: "africastalking",
      url: hookUrl,
      body: "isActive=1&sessionId=ATVId_3&direction=Inbound&callerNumber=%2B254712345678&destinationNumber=%2B254711099999",
    });
    expect(c).toEqual({ kind: "ignored", reason: "other_voice_number" });
  });

  it("url_token: accepts the secret as the last path segment or ?token=, rejects missing or wrong", async () => {
    const a = p();
    const body = { from: KE, text: "Verify ABCDEFGH" };
    await expect(a.parseCallback({ provider: "africastalking", url: hookUrl, body })).resolves.toMatchObject({ kind: "incoming_sms" });
    await expect(a.parseCallback({ provider: "africastalking", url: `https://x.test/h?token=${TOKEN}`, body })).resolves.toMatchObject({ kind: "incoming_sms" });
    await expect(a.parseCallback({ provider: "africastalking", url: "https://x.test/h/wrong", body })).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    await expect(a.parseCallback({ provider: "africastalking", body })).rejects.toMatchObject({ message: expect.stringContaining("URL token") });
  });

  it("ip_allowlist: accepts listed IPs and CIDRs, rejects others and a missing IP", async () => {
    const a = africastalking(cfg(mockFetch([]).fn, { webhookAuth: { mode: "ip_allowlist", allow: ["196.201.214.0/24", "41.0.0.1"] } }));
    const body = { from: KE, text: "Verify ABCDEFGH" };
    await expect(a.parseCallback({ provider: "africastalking", remoteIp: "196.201.214.7", body })).resolves.toMatchObject({ kind: "incoming_sms" });
    await expect(a.parseCallback({ provider: "africastalking", remoteIp: "41.0.0.1", body })).resolves.toMatchObject({ kind: "incoming_sms" });
    await expect(a.parseCallback({ provider: "africastalking", remoteIp: "8.8.8.8", body })).rejects.toMatchObject({ message: expect.stringContaining("allowlist") });
    await expect(a.parseCallback({ provider: "africastalking", body })).rejects.toMatchObject({ message: expect.stringContaining("allowlist") });
  });

  it.each([
    ["1.2.3.4", "1.2.3.0/24", true],
    ["1.2.4.4", "1.2.3.0/24", false],
    ["2001:db8::1", "2001:db8::/32", true],
    ["2001:db9::1", "2001:db8::/32", false],
  ])("ipMatches %s in %s -> %s", async (a, b, e) => {
    const { ipMatches } = await import("../src/index.js");
    expect(ipMatches(a, b)).toBe(e);
  });
});

describe("africastalking through the router", () => {
  function live(fetch: typeof globalThis.fetch, extra: Partial<AfricasTalkingConfig> = {}, policy = {}) {
    const clock = createTestClock();
    const at = africastalking(cfg(fetch, extra));
    const v = new Continuity({ mode: "sandbox", clock, store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), providers: [at], policy });
    return { v, at, clock };
  }

  it("next.length is the adapter's codeLength (the digits it generates)", async () => {
    const m = mockFetch([atJson(101), atJson(101)]);
    expect((await live(m.fn).v.start(KE)).next).toEqual({ type: "enter_code", length: 6 });
    expect((await live(m.fn, { codeLength: 5 }).v.start(KE)).next).toEqual({ type: "enter_code", length: 5 });
  });

  it("SMS code end to end: sent by AT, checked locally, weak-proof hold of 24 h", async () => {
    const m = mockFetch([atJson(101), atJson(101)]);
    const { v, clock } = live(m.fn);
    const s = await v.start(KE);
    expect(s.method).toBe("sms_code");
    const code = sentCode(m.calls[0]!);
    expect((await v.check(s.id, { code: code === "000000" ? "000001" : "000000" })).verified).toBe(false);
    const r = await v.check(s.id, { code });
    expect(r.verified).toBe(true);
    expect(r.hold.active).toBe(true);
    expect(r.hold.reason).toBe("weak_first_proof");
    expect(r.hold.until!.getTime() - clock.now()).toBe(24 * 3_600_000);
    expect(r.riskCaps.level).toBe("reduced");
  });

  it("the 'reply NO' notice goes out through AT, and a NO reply vetoes the hold", async () => {
    const m = mockFetch([atJson(101), atJson(101)]);
    const { v } = live(m.fn, { shortCode: "20880" });
    const s = await v.start(KE, { exclude: ["mo_sms"] });
    expect(s.method).toBe("sms_code");
    const r = await v.check(s.id, { code: sentCode(m.calls[0]!) });
    expect(r.verified).toBe(true);
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]!.body.get("message")).toContain("Reply NO");
    const w = await v.webhook({ provider: "africastalking", url: hookUrl, body: { from: KE, text: "NO", to: "20880" } });
    expect(w).toMatchObject({ handled: true, event: "veto" });
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("MO-SMS: the user texts the nonce to the short code; a wrong sender is rejected", async () => {
    const m = mockFetch([atJson(101), atJson(101), atJson(101)]); // for the notice
    const { v } = live(m.fn, { shortCode: "20880" });
    const s = await v.start(KE, { device: { platform: "feature_phone" } });
    expect(s.method).toBe("mo_sms");
    expect(s.next).toMatchObject({ type: "open_link" });
    const nonce = s.next.type === "open_link" ? decodeURIComponent(s.next.url.split("body=")[1]!).replace("Verify ", "") : "";
    expect(s.next.type === "open_link" && s.next.url.startsWith("sms:20880")).toBe(true);
    const bad = await v.webhook({ provider: "africastalking", url: hookUrl, body: { from: "+254712345679", text: `Verify ${nonce}`, to: "20880" } });
    expect(bad).toMatchObject({ handled: false, reason: "sender_mismatch" });
    const ok = await v.webhook({ provider: "africastalking", url: hookUrl, body: `from=%2B254712345678&text=Verify+${nonce}&to=20880` });
    expect(ok).toMatchObject({ handled: true, event: "proof" });
    const r = await v.check(s.id);
    expect(r.verified).toBe(true);
    expect(r.hold.reason).toBe("weak_first_proof"); // no SIM lookup confirms it
    // The MO-SMS proof itself sends nothing; the one paid message is the "reply NO" notice.
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]!.body.get("message")).toContain("Reply NO");
  });

  it("missed call: an inbound AT voice callback proves the number", async () => {
    const m = mockFetch([]);
    const { v } = live(m.fn, { voiceNumber: "+254711082300" }, { allowMethods: ["missed_call"] });
    const s = await v.start(KE);
    expect(s.method).toBe("missed_call");
    expect(s.next).toEqual({ type: "call_number", number: "+254711082300" });
    const w = await v.webhook({
      provider: "africastalking",
      url: hookUrl,
      body: "isActive=1&sessionId=ATVId_1&direction=Inbound&callerNumber=%2B254712345678&destinationNumber=%2B254711082300",
    });
    expect(w).toMatchObject({ handled: true, event: "proof" });
    expect((await v.check(s.id)).verified).toBe(true);
  });

  it("a forged callback (wrong URL token) is rejected before it can prove anything", async () => {
    const { v } = live(mockFetch([]).fn, { shortCode: "20880" });
    const s = await v.start(KE, { device: { platform: "feature_phone" } });
    const nonce = s.next.type === "open_link" ? decodeURIComponent(s.next.url.split("body=")[1]!).replace("Verify ", "") : "";
    await expect(
      v.webhook({ provider: "africastalking", url: "https://x.test/h/forged", body: { from: KE, text: `Verify ${nonce}` } }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect((await v.check(s.id)).verified).toBe(false);
  });

  it("pumping breaker: a tripped prefix moves to a reverse flow and AT sends no SMS", async () => {
    const m = mockFetch([atJson(101), atJson(101)]);
    const { v } = live(m.fn, { shortCode: "20880" }, { smsBudgetPerPrefixPerDay: 2 });
    const tripped: unknown[] = [];
    v.on("breaker.tripped", (e) => tripped.push(e));
    const skipMo = { exclude: ["mo_sms" as const] };
    // Same prefix (+254712), users who skip MO-SMS get codes until the budget of 2 is spent.
    expect((await v.start("+254712000001", skipMo)).method).toBe("sms_code");
    expect((await v.start("+254712000002", skipMo)).method).toBe("sms_code");
    const third = await v.start("+254712000003", skipMo);
    expect(third.method).toBe("mo_sms"); // switched to the reverse flow, never refused
    expect(m.calls).toHaveLength(2); // no third SMS
    expect(tripped).toHaveLength(1);
  });

  it("pumping breaker with no reverse flow: BREAKER_OPEN and nothing sent", async () => {
    const m = mockFetch([]);
    const { v } = live(m.fn, {}, { smsBudgetPerPrefixPerDay: 0 });
    await expect(v.start(KE)).rejects.toMatchObject({ code: "BREAKER_OPEN" });
    expect(m.calls).toHaveLength(0);
  });

  it("holds: a SIM change reported by a lookup still gives the 72 h epoch hold", async () => {
    const m = mockFetch([atJson(101)]);
    const clock = createTestClock();
    const at = africastalking(cfg(m.fn));
    const lookup = {
      name: "lookup",
      methods: [],
      lookupSimSwap: async () => ({ lastSimChangeAt: new Date(clock.now() - 3_600_000) }),
    };
    const v = new Continuity({ mode: "sandbox", clock, store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), providers: [at, lookup] });
    const s = await v.start(KE);
    const r = await v.check(s.id, { code: sentCode(m.calls[0]!) });
    expect(r.simEpochStatus).toBe("changed");
    expect(r.hold.reason).toBe("sim_changed");
    expect(r.hold.until!.getTime() - clock.now()).toBe(72 * 3_600_000);
    expect(r.riskCaps.level).toBe("reversible_only");
  });

  it("keeps an adapter's own error code (INVALID_PHONE) instead of hiding it as PROVIDER_ERROR", async () => {
    const m = mockFetch([atJson(403)]);
    const { v } = live(m.fn);
    await expect(v.start(KE)).rejects.toMatchObject({ code: "INVALID_PHONE", provider: "africastalking" });
  });

  it("live mode refuses the AT sandbox endpoint, which is a simulator that sends nothing", () => {
    const clock = createTestClock();
    const at = africastalking(cfg(mockFetch([]).fn));
    expect(at.sandboxOnly).toBe(true);
    expect(
      () => new Continuity({ mode: "live", clock, store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), providers: [at] }),
    ).toThrow(/sandbox-only/);
  });

  it("live mode runs AT production (sandbox: false) end to end: code, notice, NO", async () => {
    const m = mockFetch([atJson(101), atJson(101)]);
    const clock = createTestClock();
    const store = new PersistentTestStore(clock);
    const at = africastalking(cfg(m.fn, { sandbox: false, username: "myapp", store, shortCode: "20880" }));
    expect(at.sandboxOnly).toBe(false);
    const v = new Continuity({ mode: "live", clock, store, hmacKey: "k".repeat(32), providers: [at] });
    const s = await v.start(KE, { appId: "Wallet", exclude: ["mo_sms"] });
    expect(s.method).toBe("sms_code");
    expect(m.calls[0]!.url).not.toContain("sandbox");
    const r = await v.check(s.id, { code: sentCode(m.calls[0]!) });
    expect(r.verified).toBe(true);
    expect(r.hold.reason).toBe("weak_first_proof");
    expect(m.calls[1]!.body.get("message")).toBe("Your number was just used to sign up for Wallet. Not you? Reply NO.");
    const w = await v.webhook({ provider: "africastalking", url: hookUrl, body: { from: KE, text: "NO", to: "20880" } });
    expect(w).toMatchObject({ handled: true, event: "veto", id: s.id });
    expect((await v.check(s.id)).vetoed).toBe(true);
  });

  it("a provider failure never falls back to a weaker method", async () => {
    const m = mockFetch([new Response("", { status: 500 }), new Response("", { status: 500 }), new Response("", { status: 500 })]);
    const clock = createTestClock();
    const at = africastalking(cfg(m.fn));
    const v = new Continuity({ mode: "sandbox", clock, store: new PersistentTestStore(clock), hmacKey: "k".repeat(32), providers: [at] });
    await expect(v.start(KE)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("a shared code store lets another instance check the code", async () => {
    const shared = new MemoryStore(createTestClock());
    const m1 = mockFetch([atJson(101)]);
    const a = africastalking(cfg(m1.fn, { store: shared }));
    const b = africastalking(cfg(mockFetch([]).fn, { store: shared }));
    await a.start!({ phone: KE, method: "sms_code", verificationId: "ver_shared" });
    expect(await b.check!({ method: "sms_code", verificationId: "ver_shared", code: sentCode(m1.calls[0]!) })).toEqual({ ok: true });
  });

  it("a plain { name: 'africastalking' } config in sandbox is still simulated (no network)", async () => {
    const clock = createTestClock();
    const v = new Continuity({ mode: "sandbox", clock, store: new MemoryStore(clock), providers: [{ name: "africastalking" }, fakeWhatsApp()] });
    const s = await v.start(KE);
    expect(s.id).toMatch(/^ver_/);
  });
});

describe("africastalking: URL token rotation and redaction", () => {
  const OLD = "o".repeat(32);
  const body = { from: KE, to: "12345", text: "NO", date: "2026-12-09", id: "1" };

  it("accepts any token in a rotation list, and nothing else", async () => {
    const p = africastalking(cfg(mockFetch([]).fn, { webhookAuth: { mode: "url_token", token: [TOKEN, OLD] } }));
    for (const t of [TOKEN, OLD]) {
      await expect(p.parseCallback({ provider: "africastalking", url: `https://api.example.com/hooks/at/${t}`, body })).resolves.toMatchObject({ kind: "incoming_sms" });
    }
    await expect(
      p.parseCallback({ provider: "africastalking", url: `https://api.example.com/hooks/at/${"x".repeat(32)}`, body }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("refuses an empty or short token list", () => {
    const f = mockFetch([]).fn;
    expect(() => africastalking(cfg(f, { webhookAuth: { mode: "url_token", token: [] } }))).toThrow(/token/);
    expect(() => africastalking(cfg(f, { webhookAuth: { mode: "url_token", token: [TOKEN, "short"] } }))).toThrow(/16 characters/);
  });

  it("redactWebhookUrl hides the path or query token", () => {
    expect(redactWebhookUrl(`https://api.example.com/hooks/at/${TOKEN}`)).toBe("https://api.example.com/hooks/at/[redacted]");
    expect(redactWebhookUrl(`https://api.example.com/hooks/at?token=${TOKEN}&x=1`)).toBe("https://api.example.com/hooks/[redacted]?token=[redacted]&x=1");
    expect(redactWebhookUrl(`/hooks/at/${TOKEN}/`)).toBe("/hooks/at/[redacted]/");
    expect(redactWebhookUrl(`/hooks/at/${TOKEN}`)).not.toContain(TOKEN);
  });

  it("redactWebhookUrl hides a token-like value in any query parameter, the fragment, or a segment with extras", () => {
    const S = "Ab3_-xYz9876543210QwErTy";
    for (const u of [
      `https://x/hooks/at#${S}`,
      `https://x/hooks/at?t=${S}`,
      `https://x/hooks/at?key=${S}&token=a`,
      `https://x/hooks/${S};v=1/delivery`,
      `https://x/hooks/${encodeURIComponent(S + "/")}/delivery`,
    ]) {
      expect(redactWebhookUrl(u), u).not.toContain(S);
    }
    // Short, ordinary values are kept so the log stays useful.
    expect(redactWebhookUrl("https://x/hooks/at/abc?id=42&status=Success#top")).toBe("https://x/hooks/at/[redacted]?id=42&status=Success#top");
  });

  it("redactWebhookUrl leaves no token behind in the reviewed edge cases", () => {
    const S = "SECRETSECRETSECRET1234";
    const leaks = [
      `https://x/hooks/at?Token=${S}`,
      `https://x/hooks/at?TOKEN=${S}&token=${S}`,
      `https://x/hooks/at/${S}?token=`,
      `https://x/hooks/at/${S}?token=other`,
      `https://user:${S}@x/hooks/at/abc`,
      `https://${S}@x/hooks/at/abc`,
      `/hooks/at/${S}?Token=`,
    ];
    for (const u of leaks) expect(redactWebhookUrl(u), u).not.toContain(S);
    // A token that is not the last segment is still redacted when it looks like a token (16+ URL-safe characters)...
    expect(redactWebhookUrl(`https://x/hooks/${S}/delivery`)).not.toContain(S);
    expect(redactWebhookUrl(`https://x/${S}/hooks/${"b".repeat(20)}/at`)).toBe("https://x/[redacted]/hooks/[redacted]/[redacted]");
    // ...and an unusual one (not token-like, not last) needs the accepted tokens passed as secrets.
    expect(redactWebhookUrl("https://x/hooks/odd.tok/delivery")).toContain("odd.tok");
    expect(redactWebhookUrl("https://x/hooks/odd.tok/delivery", { secrets: ["odd.tok"] })).not.toContain("odd.tok");
    expect(redactWebhookUrl(`https://x/hooks/${S}/delivery`, { secrets: [S, ""] })).toBe("https://x/hooks/[redacted]/[redacted]");
    expect(redactWebhookUrl(`https://x/a?b=${encodeURIComponent(S + "/+")}`, { secrets: [S + "/+"] })).not.toContain(S);
  });
});
