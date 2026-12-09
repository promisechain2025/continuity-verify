import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  africastalking,
  ContinuityError,
  fakeSms,
  sinchVerification,
  twilioVerify,
  vonageVerify,
  type Provider,
} from "../src/index.js";
import {
  assertProviderConformance,
  formatConformanceReport,
  runProviderConformance,
  type ConformanceOptions,
} from "../src/testing.js";
import {
  AT_FAKE,
  SINCH_FAKE,
  TWILIO_FAKE,
  VONAGE_FAKE,
  africasTalkingBackend,
  fakeSmsBackend,
  sinchBackend,
  twilioBackend,
  vonageBackend,
  type FakeBackend,
} from "./backends.js";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("real network disabled in tests"))));
});

const sleep = async () => {};

function optionsFor(b: FakeBackend, secrets: string[]): ConformanceOptions {
  return {
    secrets,
    sends: () => b.sends(),
    arrange: {
      success: () => (b.setMode("ok"), { code: () => b.lastCode() }),
      invalidPhone: () => b.setMode("invalidPhone"),
      authFailure: () => b.setMode("authFailure"),
      rateLimited: () => b.setMode("rateLimited"),
      serverError: () => b.setMode("serverError"),
      timeout: () => b.setMode("timeout"),
      connectionReset: () => b.setMode("connectionReset"),
    },
  };
}

/** Every built-in adapter must pass every check, with nothing skipped. */
const adapters: Array<{ name: string; build: (b: FakeBackend) => Provider; backend: () => FakeBackend; secrets: string[] }> = [
  {
    name: "twilio-verify (mocked)",
    backend: twilioBackend,
    secrets: [TWILIO_FAKE.authToken, TWILIO_FAKE.accountSid],
    build: (b) => twilioVerify({ ...TWILIO_FAKE, fetch: b.fetch, sleep }),
  },
  {
    name: "vonage-verify (mocked)",
    backend: vonageBackend,
    secrets: [VONAGE_FAKE.apiSecret, VONAGE_FAKE.apiKey],
    build: (b) => vonageVerify({ ...VONAGE_FAKE, fetch: b.fetch, sleep }),
  },
  {
    name: "sinch-verification (mocked)",
    backend: sinchBackend,
    secrets: [SINCH_FAKE.applicationSecret, SINCH_FAKE.applicationKey],
    build: (b) => sinchVerification({ ...SINCH_FAKE, fetch: b.fetch, sleep }),
  },
  {
    name: "africastalking (mocked)",
    backend: africasTalkingBackend,
    secrets: [AT_FAKE.apiKey],
    build: (b) =>
      africastalking({ ...AT_FAKE, sandbox: true, webhookAuth: { mode: "url_token", token: "t".repeat(32) }, fetch: b.fetch, sleep }),
  },
];

describe("provider conformance kit: built-in adapters against mocked backends", () => {
  for (const a of adapters) {
    it(`${a.name} passes every check, none skipped`, async () => {
      const b = a.backend();
      const report = await runProviderConformance(a.build(b), optionsFor(b, a.secrets));
      expect(formatConformanceReport(report)).toContain("passed");
      expect(report.results.filter((r) => r.status === "fail")).toEqual([]);
      expect(report.results.filter((r) => r.status === "skip")).toEqual([]);
      expect(report.passed).toBe(true);
      // The failure scenarios were really exercised.
      expect(report.results.map((r) => r.id)).toEqual(
        expect.arrayContaining([
          "start.result",
          "check.accepts_right_code",
          "check.rejects_wrong_code",
          "errors.invalid_phone",
          "errors.invalid_phone.no_duplicate_send",
          "errors.auth_failure.no_duplicate_send",
          "errors.rate_limited",
          "errors.server_error.no_secret_leak",
        ]),
      );
    });
  }

  it("the built-in sandbox fake passes (with the checks a fake cannot meet skipped, and listed)", async () => {
    const p = fakeSms({ name: "kit-fake-sms" });
    const fb = fakeSmsBackend(p);
    const report = await assertProviderConformance(p, {
      secrets: [],
      sends: fb.sends,
      arrange: { success: () => ({ code: fb.code }) },
      skip: {
        "start.rejects_bad_phone": "the sandbox fake accepts any number",
        "check.rejects_garbage": "the sandbox fake accepts its code for any reference",
      },
    });
    const skipped = report.results.filter((r) => r.status === "skip").map((r) => r.id);
    expect(skipped).toEqual(
      expect.arrayContaining(["start.rejects_bad_phone", "check.rejects_garbage", "errors.invalid_phone", "errors.rate_limited"]),
    );
    expect(report.results.find((r) => r.id === "check.accepts_right_code")?.status).toBe("pass");
  });
});

describe("provider conformance kit: it catches broken providers", () => {
  const SECRET = "super-secret-key-1234";
  /** A deliberately bad provider, wired to a tiny in-memory backend. */
  function badProvider(over: Partial<Provider> & { mode?: "raw" | "leak" | "dupe" | "resend" | "badshape" } = {}) {
    let sends = 0;
    let code = "";
    let failing: "none" | "invalidPhone" | "authFailure" | "rateLimited" | "serverError" | "timeout" | "connectionReset" = "none";
    const mode = over.mode;
    const p: Provider = {
      name: "bad",
      methods: ["sms_code"],
      async start(req) {
        if (!/^\+[1-9]\d{6,14}$/.test(req.phone)) throw new ContinuityError("INVALID_PHONE", "bad number");
        if (failing !== "none") {
          sends++;
          if (mode === "dupe") sends++; // retries a final error: a second send
          if (mode === "resend" && ["serverError", "timeout", "connectionReset"].includes(failing)) sends++; // retries an ambiguous failure
          if (mode === "raw") throw new TypeError("boom");
          const msg = mode === "leak" ? `failed for ${req.phone} with key ${SECRET}` : "failed";
          const codeFor = { invalidPhone: "INVALID_PHONE", authFailure: "PROVIDER_ERROR", rateLimited: "RATE_LIMITED", serverError: "PROVIDER_ERROR", timeout: "PROVIDER_ERROR", connectionReset: "PROVIDER_ERROR" } as const;
          throw new ContinuityError(codeFor[failing], msg);
        }
        sends++;
        code = "123456";
        return mode === "badshape" ? ({ ref: 42, extra: true } as never) : { ref: "r1" };
      },
      async check(req) {
        return { ok: req.code === code };
      },
      ...over,
    };
    const opts: ConformanceOptions = {
      secrets: [SECRET],
      sends: () => sends,
      arrange: {
        success: () => ((failing = "none"), { code: () => code }),
        invalidPhone: () => void (failing = "invalidPhone"),
        authFailure: () => void (failing = "authFailure"),
        rateLimited: () => void (failing = "rateLimited"),
        serverError: () => void (failing = "serverError"),
        timeout: () => void (failing = "timeout"),
        connectionReset: () => void (failing = "connectionReset"),
      },
    };
    return { p, opts };
  }

  const failed = (r: Awaited<ReturnType<typeof runProviderConformance>>) => r.results.filter((x) => x.status === "fail").map((x) => x.id);

  it("a correct hand-written provider passes", async () => {
    const { p, opts } = badProvider();
    expect(failed(await runProviderConformance(p, opts))).toEqual([]);
  });

  it("flags a raw Error instead of a ContinuityError", async () => {
    const { p, opts } = badProvider({ mode: "raw" });
    const f = failed(await runProviderConformance(p, opts));
    expect(f).toContain("errors.invalid_phone");
    expect(f).toContain("errors.server_error");
  });

  it("flags a secret and a phone number in an error message", async () => {
    const { p, opts } = badProvider({ mode: "leak" });
    expect(failed(await runProviderConformance(p, opts))).toContain("errors.auth_failure.no_secret_leak");
  });

  it("flags a duplicate send on a final error", async () => {
    const { p, opts } = badProvider({ mode: "dupe" });
    const f = failed(await runProviderConformance(p, opts));
    expect(f).toContain("errors.invalid_phone.no_duplicate_send");
    expect(f).toContain("errors.auth_failure.no_duplicate_send");
  });

  it("flags a resend after a 5xx, a timeout or a reset (the first message may already be out)", async () => {
    const { p, opts } = badProvider({ mode: "resend" });
    const f = failed(await runProviderConformance(p, opts));
    expect(f).toEqual(["errors.server_error.no_duplicate_send", "errors.timeout.no_duplicate_send", "errors.connection_reset.no_duplicate_send"]);
  });

  it("flags a bad start result shape", async () => {
    const { p, opts } = badProvider({ mode: "badshape" });
    expect(failed(await runProviderConformance(p, opts))).toContain("start.result");
  });

  it("flags a provider that accepts a wrong code or any garbage", async () => {
    const { p, opts } = badProvider({ check: async () => ({ ok: true }) });
    const f = failed(await runProviderConformance(p, opts));
    expect(f).toContain("check.rejects_wrong_code");
    expect(f).toContain("check.rejects_garbage");
  });

  it("flags an invalid declared shape and a missing start", async () => {
    const { p, opts } = badProvider({ methods: ["sms_code", "carrier_pigeon" as never], prefixes: ["254"], cost: { sms_code: -1 } });
    const r = await runProviderConformance(p, opts);
    expect(failed(r)).toContain("shape");
    const none = await runProviderConformance({ name: "x", methods: [] }, opts);
    expect(none.passed).toBe(false);
  });

  it("assertProviderConformance throws one readable error listing the failures", async () => {
    const { p, opts } = badProvider({ mode: "raw" });
    await expect(assertProviderConformance(p, opts)).rejects.toThrow(/FAIL {2}errors\.invalid_phone/);
  });

  it("honours skip with a stated reason, and reports it", async () => {
    const { p, opts } = badProvider({ check: async () => ({ ok: true }) });
    const r = await runProviderConformance(p, { ...opts, skip: { "check.rejects_wrong_code": "demo", "check.rejects_garbage": "demo" } });
    expect(r.results.find((x) => x.id === "check.rejects_wrong_code")).toMatchObject({ status: "skip", detail: "skipped: demo" });
    expect(failed(r)).toEqual([]);
  });
});
