import { randomInt, randomUUID } from "node:crypto";
import { SANDBOX_CODE, sandboxOutbox, type Provider } from "../src/index.js";

/**
 * Fake vendor backends for the conformance tests: a stateful `fetch` that behaves like the real
 * service for the calls an adapter makes, and can be put into a failure mode. Never touches the network.
 */
export type Mode = "ok" | "invalidPhone" | "authFailure" | "rateLimited" | "serverError" | "timeout" | "connectionReset";

export interface FakeBackend {
  fetch: typeof fetch;
  setMode(m: Mode): void;
  /** Cumulative "send a code" requests received. */
  sends(): number;
  /** The code of the latest successful send. */
  lastCode(): string;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const digits = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

function make(route: (req: { method: string; url: URL; body: any; form: URLSearchParams }, st: { mode: Mode; codes: Map<string, string>; last: string; sent: () => void }) => Response): FakeBackend {
  const st = { mode: "ok" as Mode, codes: new Map<string, string>(), last: "", count: 0 };
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    let body: any;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }
    // In "timeout" / "connectionReset" mode the send request arrives (and is counted), then the
    // answer is lost. Other requests behave as in "ok" mode.
    const lose = st.mode === "timeout" || st.mode === "connectionReset" ? st.mode : undefined;
    const before = st.count;
    if (lose) st.mode = "ok";
    let res: Response;
    try {
      res = route(
        { method: init?.method ?? "GET", url: new URL(String(input)), body, form: new URLSearchParams(raw) },
        Object.assign(st, { sent: () => void st.count++ }),
      );
    } finally {
      if (lose) st.mode = lose;
    }
    if (lose && st.count > before) {
      if (lose === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    }
    return res;
  };
  return {
    fetch: fn as unknown as typeof fetch,
    setMode: (m) => void (st.mode = m),
    sends: () => st.count,
    lastCode: () => st.last,
  };
}

const SVC = "VA" + "b".repeat(32);
export const TWILIO_FAKE = { accountSid: "AC" + "a".repeat(32), authToken: "twilio-secret-token-1234", verifySid: SVC };

export function twilioBackend(): FakeBackend {
  return make((req, st) => {
    const p = req.url.pathname;
    if (p.endsWith("/Verifications") && req.method === "POST") {
      st.sent();
      switch (st.mode) {
        case "invalidPhone": return json(403, { code: 21608, message: `The number ${req.form.get("To")} is unverified. During trial, the recipient must be a verified tester.`, status: 403 });
        case "authFailure": return json(401, { code: 20003, message: "Authenticate", status: 401 });
        case "rateLimited": return json(429, { code: 20429, message: "Too many requests", status: 429 });
        case "serverError": return json(503, {});
        default: {
          const sid = "VE" + randomUUID().replace(/-/g, "").slice(0, 32);
          st.codes.set(sid, (st.last = digits()));
          return json(201, { sid, status: "pending", channel: "sms" });
        }
      }
    }
    if (p.endsWith("/VerificationCheck")) {
      const code = st.codes.get(req.form.get("VerificationSid") ?? "");
      if (code === undefined) return json(404, { code: 20404, message: "not found", status: 404 });
      const good = req.form.get("Code") === code;
      return json(200, { sid: req.form.get("VerificationSid"), status: good ? "approved" : "pending", valid: good });
    }
    return json(404, {});
  });
}

export const VONAGE_FAKE = { apiKey: "abcd1234", apiSecret: "vonage-secret-xyz-9876" };

export function vonageBackend(): FakeBackend {
  return make((req, st) => {
    const p = req.url.pathname;
    if (p === "/v2/verify" && req.method === "POST") {
      st.sent();
      switch (st.mode) {
        case "invalidPhone": return json(422, { type: "https://developer.vonage.com/api-errors#invalid-params", title: "Invalid params", detail: "The value of one or more parameters is invalid", invalid_parameters: [{ name: "workflow[0].to", reason: `${req.body?.workflow?.[0]?.to} is not valid` }] }, { "content-type": "application/problem+json" });
        case "authFailure": return json(401, { type: "https://developer.vonage.com/api-errors#unauthorized", title: "Unauthorized", detail: "You did not provide correct credentials." });
        case "rateLimited": return json(429, { type: "https://developer.vonage.com/api-errors#throttled", title: "Rate Limit Hit", detail: "Please wait, then retry your request" });
        case "serverError": return json(500, {});
        default: {
          const id = randomUUID();
          st.codes.set(id, (st.last = digits()));
          return json(202, { request_id: id });
        }
      }
    }
    const m = /^\/v2\/verify\/([^/]+)$/.exec(p);
    if (m && req.method === "POST") {
      const code = st.codes.get(m[1]!);
      if (code === undefined) return json(404, { type: "https://developer.vonage.com/api-errors/verify#request-not-found", title: "Not Found", detail: "Request not found" });
      if (req.body?.code !== code) return json(400, { type: "https://developer.vonage.com/api-errors/verify#invalid-code", title: "Invalid Code", detail: "The code you provided does not match the expected value." });
      return json(200, { request_id: m[1], status: "completed" });
    }
    return json(404, {});
  });
}

export const SINCH_FAKE = { applicationKey: "sinch-app-key-0001", applicationSecret: "sinch-secret-abcdef==" };

export function sinchBackend(): FakeBackend {
  return make((req, st) => {
    const p = req.url.pathname;
    if (p === "/verification/v1/verifications" && req.method === "POST") {
      st.sent();
      switch (st.mode) {
        case "invalidPhone": return json(400, { errorCode: 40001, message: `Number ${req.body?.identity?.endpoint} is invalid. Too short.` });
        case "authFailure": return json(401, { errorCode: 40100, message: "Invalid authorization header" });
        case "rateLimited": return json(429, { errorCode: 42901, message: "Cannot initiate verification to the same number too quickly" });
        case "serverError": return json(503, { errorCode: 50300, message: "Service is temporarily unavailable, please try again later." });
        default: {
          const id = String(randomInt(1_000_000, 9_999_999));
          st.codes.set(id, (st.last = digits()));
          return json(200, { id, method: "sms", sms: { template: "Your code is {{CODE}}", interceptionTimeout: 120 } });
        }
      }
    }
    const m = /^\/verification\/v1\/verifications\/id\/([^/]+)$/.exec(p);
    if (m && req.method === "PUT") {
      const code = st.codes.get(m[1]!);
      if (code === undefined) return json(404, { errorCode: 40400, message: "Requested resource was not found." });
      if (req.body?.sms?.code !== code) return json(400, { errorCode: 40003, message: "Invalid identity or code." });
      return json(200, { id: m[1], method: "sms", status: "SUCCESSFUL" });
    }
    return json(404, {});
  });
}

/** Africa's Talking: the adapter makes the code itself, so the fake reads it out of the SMS text. */
export const AT_FAKE = { username: "sandbox", apiKey: "at-secret-api-key-5555" };

export function africasTalkingBackend(): FakeBackend {
  return make((req, st) => {
    if (req.url.pathname === "/version1/messaging" && req.method === "POST") {
      st.sent();
      const recipient = (statusCode: number, status: string) =>
        json(201, { SMSMessageData: { Message: "Sent to 1/1", Recipients: [{ statusCode, number: req.form.get("to"), status, cost: "KES 0.8", messageId: "ATXid_" + randomUUID() }] } });
      switch (st.mode) {
        case "invalidPhone": return recipient(403, "InvalidPhoneNumber");
        case "authFailure": return json(401, "The supplied authentication is invalid");
        case "rateLimited": return json(429, {});
        case "serverError": return json(500, {});
        default:
          st.last = /\b(\d{6})\b/.exec(req.form.get("message") ?? "")?.[1] ?? "";
          return recipient(101, "Success");
      }
    }
    return json(404, {});
  });
}

/** Sandbox fakes: "sends" are entries in the shared outbox; there are no failure modes. */
export function fakeSmsBackend(p: Provider) {
  return {
    sends: () => sandboxOutbox.filter((e) => e.provider === p.name && e.kind === "code").length,
    code: () => SANDBOX_CODE,
  };
}
