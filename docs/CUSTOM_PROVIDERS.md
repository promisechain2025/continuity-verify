# Bring your own provider

**You choose the provider.** Continuity decides *what to ask for* (which proof, how long a hold lasts, what the user may do meanwhile). **You decide who delivers it**: a built-in adapter, several of them mixed, or a `Provider` you write in an afternoon. A provider only moves a code or a message; it never decides anything about the user.

Status: pre-release (0.5.0). The built-in adapters and their honest status are in [section 9](#9-built-in-adapters-and-their-status).

## 1. What a provider is

A provider is a plain object that implements `Provider` (exported from `@promisechain/continuity`):

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Unique label, used in errors, events and webhook routing. |
| `methods` | yes | The proofs it can run: `sms_code`, `whatsapp_code`, `whatsapp_reverse`, `mo_sms`, `missed_call`, `carrier_silent`, `flash_call`. Declare only what it really does. |
| `start(req)` | for any proof | Begin a proof. `req` is `{ phone, method, verificationId, nonce? }`. Returns `{ ref?, target?, proved? }`. |
| `check(req)` | for code proofs | Test what the user typed. `req` is `{ method, verificationId, ref?, code?, token? }`. Returns `{ ok }`. |
| `prefixes` | no | E.164 prefixes it covers (`["+254", "+1"]`). Omit for worldwide. |
| `cost` | no | USD per method, for least-cost choice (default 1). |
| `sendNotice(phone, text)` | no | Can send the "reply NO" notice; each notice counts against the prefix's SMS budget. If no provider has it, no notice is sent: listen for `hold.started` and notify the user another way. |
| `lookupSimSwap(phone)` | no | A SIM-swap / network lookup. If no provider has it, the SIM status is `unknown` and caps stay `reduced`. |
| `parseWebhook(req)` | no | Turns an inbound callback (WhatsApp reply, MO-SMS, missed call) into an event. Must verify the vendor's signature. |
| `sandboxOnly` | no | `true` for fakes. Live mode refuses these. |

Most providers need only `name`, `methods`, `start` and `check`.

### `start`: what it must do

- **Send at most one code per call.** Never loop or retry a send on an error that says the number or the credentials are wrong (a *final* error). Retry a send only when it provably never reached the vendor (connection refused, host not found, DNS failure) or on HTTP 429, a bounded number of times. Do not retry a send after a timeout, a reset or an HTTP 5xx: the message may have gone out, and a retry sends a second one.
- **Validate the number** is E.164 (`+` and 7 to 15 digits) and throw `INVALID_PHONE` before calling anything.
- **Return a JSON-safe result.** `ref` is an opaque string the router stores and hands back to `check` (for example the vendor's verification id). `target` is the business number for reverse flows. `proved: true` is for proofs that finished at `start` (carrier silent).
- If **you** generate the code (a gateway that only sends text), store only a keyed hash, bound to `verificationId`, with a TTL, in a shared store. If the **vendor** generates and checks the code (Twilio Verify, Vonage Verify, Sinch Verification), keep no code state.

### `check`: what it must do

- Return `{ ok: true }` only for the right code. A wrong code is `{ ok: false }`, not an error. The router counts attempts (5 per verification); the vendor may count too.
- If the vendor has **ended** the verification and will refuse every later code (its own attempt limit, or its expiry), throw `ContinuityError("TOO_MANY_ATTEMPTS")`. The router then closes it and stops calling you, instead of offering attempts the vendor will refuse.
- Return `{ ok: false }` for a missing code, a non-numeric code, or an unknown reference, without calling the vendor when possible.
- Do not retry a lost response on `check`: the code may already have been accepted.
- Make a code one-time use.

### Mapping errors to the library's error types

Throw `ContinuityError` (never a raw `Error` or a vendor error object) so the router can pass it through with its own code. Put the provider name in `provider`, and keep **credentials and phone numbers out of the message**: errors end up in logs.

| Situation | Throw |
|---|---|
| The number is malformed, refused, unreachable, a landline, or (on a trial account) unverified | `INVALID_PHONE` |
| Vendor or per-number rate limit; HTTP 429 | `RATE_LIMITED` (with `retryAfter` seconds if the vendor says) |
| Too many wrong codes at the vendor | `TOO_MANY_ATTEMPTS` |
| Bad provider configuration found at construction | `INVALID_CONFIG` |
| Bad credentials, no balance, HTTP 5xx, timeout, network error, an answer you cannot understand | `PROVIDER_ERROR` |

The full list of error codes is in [`LIBRARY_API.md` §10](LIBRARY_API.md). A failure never makes the router fall back to a weaker proof or to another provider.

## 2. Worked example: an in-house HTTP SMS gateway

Your company runs a gateway: `POST {url}/send` with `{ to, text }` and a bearer token answers `200` on success, `400` for a bad number, `429` for a limit. The gateway only sends text, so this provider makes the code and keeps a keyed hash of it.

```ts
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { ContinuityError, type ErrorCode, type Provider, type Store } from "@promisechain/continuity";

export function acmeSms(cfg: { url: string; token: string; macKey: string; store: Store }): Provider {
  const fail = (code: ErrorCode, msg: string) => new ContinuityError(code, `acme-sms: ${msg}`, { provider: "acme-sms" });
  const mac = (id: string, code: string) => createHmac("sha256", cfg.macKey).update(`${id}|${code}`).digest("hex");
  return {
    name: "acme-sms",
    methods: ["sms_code"],
    prefixes: ["+1"], // optional: this gateway only serves US and Canada
    async start({ phone, verificationId }) {
      if (!/^\+[1-9]\d{6,14}$/.test(phone)) throw fail("INVALID_PHONE", "not an E.164 number");
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      await cfg.store.set(`acme:${verificationId}`, mac(verificationId, code), 10 * 60_000); // keep only a keyed hash
      const res = await fetch(`${cfg.url}/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ to: phone, text: `${code} is your Acme code. Never share it.` }),
      }).catch(() => undefined);
      if (res?.ok) return {};
      await cfg.store.del(`acme:${verificationId}`); // a failed start leaves the router nothing to check this code against
      if (!res) throw fail("PROVIDER_ERROR", "gateway unreachable");
      if (res.status === 400) throw fail("INVALID_PHONE", "gateway refused the number");
      if (res.status === 429) throw fail("RATE_LIMITED", "gateway rate limit");
      throw fail("PROVIDER_ERROR", `gateway answered HTTP ${res.status}`); // never put the token in a message
    },
    async check({ verificationId, code }) {
      const want = await cfg.store.get<string>(`acme:${verificationId}`);
      if (!want || !code) return { ok: false };
      const a = Buffer.from(mac(verificationId, code.replace(/\s+/g, "")));
      const ok = a.length === Buffer.byteLength(want) && timingSafeEqual(a, Buffer.from(want));
      if (ok) await cfg.store.del(`acme:${verificationId}`); // one-time use
      return { ok };
    },
  };
}
```

Plug it in:

```ts
import { Continuity, type Store } from "@promisechain/continuity";
import { acmeSms } from "./acme-sms.js";

declare const store: Store; // a shared, persistent store (live mode refuses MemoryStore)
declare const hmacKey: Uint8Array; // 32+ random bytes

const v = new Continuity({
  mode: "live",
  store,
  hmacKey,
  providers: [acmeSms({ url: "https://sms.acme.internal", token: "…", macKey: "a-long-random-secret", store })],
});
```

The code store here is the same shared `Store` the router uses, so every server instance can check a code another instance started.

## 3. Mixing providers: `providers: [...]`

Pass as many providers as you like, built-in and custom together. For each proof the ladder wants, the router:

1. keeps only the providers whose `methods` include it and whose `prefixes` cover the number (no `prefixes` means worldwide);
2. picks the **cheapest** by `cost[method]` (default 1); on a tie, the **first one listed**.

So `prefixes` and `cost` are how you route: for example Africa's Talking for `+254` and `+234`, your gateway for `+1`, and a worldwide adapter as the rest. Further rules:

- **One provider per proof.** The chosen provider handles `start` and `check` for that verification. There is no automatic fail-over to the next provider when one errors: the error reaches your code (as a library error), and you decide. A provider that errors is never replaced by a weaker proof either.
- **Notices, lookups and webhooks are chosen separately.** The "reply NO" notice goes through the first provider (covering the number) that has `sendNotice`. The SIM lookup uses the first that has `lookupSimSwap`. An inbound webhook is routed by the provider `name` you pass to `v.webhook`.
- A provider with no `sendNotice` (all of the Verify-style adapters) sends no notice; the 24-hour hold still applies.

```ts
import { Continuity, twilioVerify, vonageVerify, type Provider, type Store } from "@promisechain/continuity";

declare const store: Store;
declare const hmacKey: Uint8Array;
declare const myGateway: Provider;

const v = new Continuity({
  mode: "live",
  store,
  hmacKey,
  providers: [
    myGateway, // covers +1 only, cheapest there
    twilioVerify({ accountSid: "AC" + "0".repeat(32), authToken: "…", prefixes: ["+44", "+49"], cost: { sms_code: 0.05 } }),
    vonageVerify({ apiKey: "abcd1234", apiSecret: "…", brand: "YourApp", cost: { sms_code: 0.06 } }), // worldwide; brand is shown in the SMS
  ],
});
```

## 4. What the router keeps: a provider cannot bypass it

A provider moves messages. **All safety decisions stay in the router**, whichever provider you plug in:

- **Method choice**: which proof is asked for, in the ladder order, subject to device and country rules. A provider cannot ask for a weaker proof, skip one, or choose another provider's method.
- **Holds**: an SMS or WhatsApp code always gets the 24-hour `weak_first_proof` hold, whatever the vendor says about delivery or "verified". `check` returning `{ ok: true }` proves *a code was right*, nothing more; any value other than `ok: true` is a failure. Throw `ContinuityError("INVALID_PHONE")` or `("RATE_LIMITED")` from `start` only when nothing was sent: those refund the breaker reservation.
- **Damage caps** (`riskCaps`): derived from holds and the SIM status. A provider has no way to raise them.
- **No-downgrade**: an account that holds a stronger factor is never given a weaker proof (`DOWNGRADE_REFUSED`); a code never stands in for a reverse or silent proof.
- **Pumping breaker, rate limits, attempt limits, expiry, bindings, device keys**: all counted and enforced by the router, in your store.
- **Only the router emits events and writes bindings.** A provider returns `{ ok }`; it cannot write a binding or clear a hold.

A provider that returns `ok: true` wrongly can make a wrong code count as right (that is a bug in the provider, which the conformance kit below tests for), but it still cannot change what the proof is worth: the hold and the caps for a code proof apply regardless.

## 5. Test your provider: the conformance kit

```ts
import { assertProviderConformance } from "@promisechain/continuity/testing";
```

`runProviderConformance(provider, options)` returns a report; `assertProviderConformance` throws one readable error listing every failed check. Point your provider at a **fake backend** (a mocked `fetch`, a local test server): the kit never calls a real service. It has no test-framework dependency.

It checks that:

| Check id | What it verifies |
|---|---|
| `shape` | name, methods, prefixes, cost and the functions the provider needs are valid |
| `start.result` | `start` returns an object with only `ref` / `target` / `proved`, JSON-safe, and sends **exactly one** code |
| `check.accepts_right_code` / `check.rejects_wrong_code` | the right code is accepted; a wrong one gives `{ ok: false }` without throwing |
| `check.rejects_garbage` | a missing, non-numeric or unknown-reference code is never accepted |
| `start.rejects_bad_phone` | a non-E.164 number is `INVALID_PHONE` and nothing is sent |
| `errors.invalid_phone`, `errors.auth_failure`, `errors.rate_limited`, `errors.server_error`, `errors.timeout`, `errors.connection_reset` | each backend failure becomes a `ContinuityError` with an allowed code |
| `errors.*.no_secret_leak` | no configured secret, and not the phone number, appears in the error |
| `errors.invalid_phone.no_duplicate_send`, `errors.auth_failure.no_duplicate_send` | a final error is not retried: at most one send request reaches the backend |
| `errors.server_error.no_duplicate_send`, `errors.timeout.no_duplicate_send`, `errors.connection_reset.no_duplicate_send` | a send that may have gone out (5xx, lost answer, reset after sending) is not retried: at most one send request reaches the backend |

You tell the kit how to drive your backend. This runs the worked example above against a fake gateway:

```ts
import { MemoryStore, systemClock } from "@promisechain/continuity";
import { assertProviderConformance } from "@promisechain/continuity/testing";
import { acmeSms } from "./acme-sms.js";

export async function checkAcmeSms() {
  let mode: "ok" | "badNumber" | "denied" | "limited" | "down" | "timeout" | "reset" = "ok";
  let sends = 0;
  let lastText = "";
  // A fake gateway standing in for POST {url}/send.
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    sends++;
    lastText = JSON.parse(init.body).text;
    // The request arrived, then the answer was lost: the SMS may be out.
    if (mode === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    if (mode === "reset") throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    const status: Record<string, number> = { ok: 200, badNumber: 400, denied: 401, limited: 429, down: 503 };
    return new Response("{}", { status: status[mode] });
  }) as typeof fetch;

  const token = "gateway-token-1234";
  const macKey = "a-long-random-secret";
  const provider = acmeSms({ url: "https://sms.acme.internal", token, macKey, store: new MemoryStore(systemClock) });

  return assertProviderConformance(provider, {
    secrets: [token, macKey], // none of these may appear in an error
    sends: () => sends, // how many send requests reached the backend so far
    arrange: {
      success: () => ((mode = "ok"), { code: () => /\d{6}/.exec(lastText)![0] }),
      invalidPhone: () => void (mode = "badNumber"),
      authFailure: () => void (mode = "denied"),
      rateLimited: () => void (mode = "limited"),
      serverError: () => void (mode = "down"),
      timeout: () => void (mode = "timeout"),
      connectionReset: () => void (mode = "reset"),
    },
  });
}
```

`arrange.success()` must put the backend in normal mode and return the code that was sent (read after `start` runs). The failure arrangements are optional; a missing one shows up as a skipped check in the report. `skip: { "<check id>": "reason" }` skips a check you cannot meet, with the reason in the report. Run it in CI next to your other tests; this repository runs it against the sandbox fakes, Africa's Talking, Twilio, Vonage and Sinch (all mocked).

## 6. Checklist before you rely on a provider

1. The conformance kit passes with nothing important skipped.
2. You tried it once against the vendor's real API, with a number of your own (the kit cannot know the vendor's real error bodies). Note the date in your own docs.
3. Retries are bounded, and a send is never retried after a timeout, a reset or a 5xx (a lost response can mean the message went out).
4. Secrets come from your environment or a secret store, never from source.
5. `prefixes` and `cost` say where it should be used.

## 7. Packaging your adapter

An adapter is an ordinary function that returns a `Provider`. Keep it dependency-free (`fetch` and `node:crypto` go a long way), accept `fetch` as an optional config field so tests need no network, and publish it under your own package name. Open an issue if you want it listed here.

## 8. What providers cannot do

No provider can: change a hold or a cap, write a binding, raise the strength of a proof, read another provider's codes, or see the keyed hashes the router stores. The router passes a provider only what a proof needs: the number, the method, the verification id (and a nonce for reverse flows).

## 9. Built-in adapters and their status

| Adapter | Import | Methods | Status |
|---|---|---|---|
| Twilio Verify v2 | `twilioVerify()` | `sms_code` | **Live-verified once** (2026-12-08, 8:47 PM CT: one real SMS to the maintainer's phone through a Twilio trial account, check returned `verified: true`). Not load-tested. |
| Vonage Verify v2 | `vonageVerify()` | `sms_code` | **Contract- and conformance-tested; live test pending.** |
| Sinch Verification (SMS) | `sinchVerification()` | `sms_code` | **Live-verified (2026-12-09)**, end to end through the router to a real US number. Also live-verified to an Ethiopian number (+251) on 2026-12-13, end to end through the router. Basic auth only. |
| Africa's Talking | `africastalking()` | `sms_code`, `mo_sms`, `missed_call` | **Tested against mocked AT responses and the provider conformance kit; not live-tested**, because AT delivers only to African numbers. |
| Sandbox fakes | `fakeSms()` and others | all | Sandbox only; nothing is sent. |
| MessageBird / Bird | not included | | The old MessageBird Verify API (`rest.messagebird.com`) works only for existing MessageBird accounts; new accounts on bird.com use a different Bird API with its own keys. Not shipped; a Bird adapter would be a new, separate adapter. See the CHANGELOG. |

"Contract- and conformance-tested" (earlier called "mock-tested") means the request shapes, the success path and every mapped error are tested against recorded-style fake responses written from the vendor's public API documentation. It does **not** prove the vendor's real answers match: report any difference you meet.
