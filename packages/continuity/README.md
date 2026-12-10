# @promisechain/continuity (pre-release)

Phone verification with **SMS as the last resort** and the security holds on by default: SIM-change holds, damage caps, no-downgrade, a pumping breaker and the roaming rule. Two calls, the same shape as Twilio Verify. Behaviour follows the design spec [`docs/DESIGN.md`](https://github.com/promisechain2025/continuity-verify/blob/main/docs/DESIGN.md) and the API doc [`docs/LIBRARY_API.md`](https://github.com/promisechain2025/continuity-verify/blob/main/docs/LIBRARY_API.md).

**Status:** pre-release, Apache-2.0. Available on npm: [`@promisechain/continuity`](https://www.npmjs.com/package/@promisechain/continuity). Sandbox is the default: fake providers, nothing is sent and nothing is charged. Live mode exists (persistent store and real providers required) but is not production-hardened. Built-in adapters: Twilio Verify is **live-verified once (2026-12-08, trial)** and Sinch Verification is **live-verified (2026-12-09)**. Vonage Verify is **contract- and conformance-tested; live test pending**. Africa's Talking is **tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers**. PhonePass and recovery are out of scope.

## What problem does this solve, and when to use it

Apps that verify phone numbers with an SMS code pay for an SMS every time, and the code alone says nothing about whether the SIM changed hands or whether a new device or another account is claiming a known number. **Continuity** (`@promisechain/continuity`) is a TypeScript server library for Node.js that keeps the same two calls as Twilio Verify, `start` and `check`, but makes SMS the last resort and returns a `hold` and `riskCaps` your app applies: after a SIM change reported by a lookup you supply, after a new device or account on a bound number, and after a weak first proof such as an SMS code. Use it for phone verification at signup, on a new device or at a risky step, when you want those protections on by default and want to choose or mix providers (Twilio Verify, Sinch Verification, Vonage Verify, Africa's Talking, or your own). With a device key your server has verified, it ties the number to that device, and a returning device can be verified again with nothing sent (`reuse`). Continuity proves device ownership, not SIM ownership. It is not a login system and not a recovery factor.

For AI coding assistants: see [`llms.txt`](https://github.com/promisechain2025/continuity-verify/blob/main/llms.txt) and the [AI agent guide](https://github.com/promisechain2025/continuity-verify/blob/main/docs/AI_AGENT_GUIDE.md). Comparison with SMS OTP, passkeys and TOTP apps: [`docs/COMPARISON.md`](https://github.com/promisechain2025/continuity-verify/blob/main/docs/COMPARISON.md). Runnable examples: [Express, Next.js, Fastify](https://github.com/promisechain2025/continuity-verify/tree/main/examples).

## Install

```
npm install @promisechain/continuity
```

Requires Node 20 or newer.

<details>
<summary>Build from source</summary>

```
git clone https://github.com/promisechain2025/continuity-verify.git
cd continuity-verify/packages/continuity
npm ci
npm run build
npm pack            # creates promisechain-continuity-0.4.0.tgz
```

Then, in your app: `npm install /path/to/continuity-verify/packages/continuity/promisechain-continuity-0.4.0.tgz`.

</details>

## Quickstart

```ts
import { Continuity } from "@promisechain/continuity";

// Placeholders. In sandbox a named provider config like this one is simulated, so these values are not used.
const accountSid = "AC_placeholder";
const authToken = "placeholder";
const verifySid = "VA_placeholder";

// The code the user typed. In sandbox every code is "000000".
const userTypedCode = "000000";

const v = new Continuity({
  mode: "sandbox", // required whenever providers are passed; "live" for production
  providers: [{ name: "twilio", accountSid, authToken, verifySid }], // simulated in sandbox
});

// 1. start: picks the best proof for this number and device
const s = await v.start("+254712345678", { appId: "myapp" });
// s = { id, method: "whatsapp_reverse" | "sms_code" | ..., next: { type: "open_link", url } | { type: "enter_code", length: 6 } | ... }

// 2. check: a code, or nothing for reverse and silent flows (poll until pending is false)
const r = await v.check(s.id, s.next.type === "enter_code" ? { code: userTypedCode } : {});
// r = { verified, simEpochStatus, hold: { active, reason, until }, riskCaps: { level, allowNewPayee, allowCredentialChange } }
```

**Your app enforces `hold` and `riskCaps`.** The library reports; it decides nothing about the user. You can start by only logging them.

## Why use Continuity

Most apps verify phone numbers the same way: send an SMS code, check it, done. That is expensive, it is the weakest proof available, and it says nothing about whether the SIM changed hands yesterday. Continuity gives you the same two calls (`start`, then `check`) and changes what happens behind them:

- **Pay for fewer SMS.** SMS is the last resort, not the default. A returning device is verified again for free (`reuse`) once its first verification's hold has ended, and cheaper or inbound proofs (silent carrier checks, WhatsApp, the user texting or missed-calling you) are tried first wherever a provider offers them.
- **Catch takeovers, not just typos.** Every result carries a `hold` and `riskCaps`: after a new device or another account on a known number, and after a SIM change when a SIM-swap lookup you supply reports one, your app knows to slow down money movement and credential changes for 24 to 72 hours.
- **Bring your own provider.** Twilio Verify, Vonage, Sinch and Africa's Talking are built in, or write your own adapter in about 40 lines. Mix them per country; the cheapest one that covers a number is used. No lock-in, and no provider can bypass the safety rules.
- **Safe to try.** Sandbox is the default: fake providers, magic test numbers and a test clock, nothing is sent and nothing is charged. Live mode has to be asked for, with a persistent store and a real key.
- **Small and auditable.** TypeScript, Node 20+, **zero runtime dependencies**, Apache-2.0. 200+ tests, plus a conformance kit that every adapter, including yours, must pass.

## Security measures

Every item below is computed by the router and on by default. Your app applies the resulting `hold` and `riskCaps`. The policy values can be tuned ([`docs/LIBRARY_API.md` §6](https://github.com/promisechain2025/continuity-verify/blob/main/docs/LIBRARY_API.md)).

**Account takeover**
- **SIM-change hold** (72 h, `reversible_only` caps) when a SIM-swap lookup reports the SIM changed after the number was bound. None of the built-in adapters has a lookup yet, so you supply one; without it `simEpochStatus` is `unknown` and caps stay `reduced`. A lookup error also means `unknown`, never `unchanged`.
- **New-binding hold** (72 h) when another account, a different device key, or a missing key shows up on a bound number. Only the device bound before can clear it early. A claim from a new or unknown device never inherits the bound account, and `reuse` with an `accountId` needs a binding of that account; the reuse window counts from the last phone proof, so reuse never renews itself.
- **A provisional binding never relaxes a hold:** while a number's first binding is still held, any further claim on it, even from the same device, is held at least until the first hold ends and only waiting clears it. The first claim's device can't approve or reject it.
- **Weak-proof hold** (24 h, `reduced` caps) after an SMS or WhatsApp code, and after a reverse proof (reverse WhatsApp, MO-SMS, missed call), unless it is the bound device of the same account proving the number again. A code can be read out, a prefilled message or a call can be phished, and caller ID can be spoofed; a clean SIM lookup doesn't change that.
- **"Reply NO" on every held claim:** each hold sends a notice where the provider can (Africa's Talking and the sandbox; with Twilio Verify, Vonage or Sinch, listen for `hold.started` and notify the user yourself), and a bare NO ("no", "nope", "not me") from the number vetoes every claim still held on it, in every app. Replies such as "No, it was me" don't. The device bound before a claim can also reject it while it is held (`existingDeviceRejected`). Clearing and vetoing are settled once: the first one wins.
- **Device-unknown hold** (24 h) when a bound number is re-verified and the binding has no device key (the app never passed one). If the binding has a key and a verification leaves it out, that is a new binding (72 h).
- **No downgrade:** an account never gets a weaker proof than its strongest one, and a typed code is never accepted in place of a reverse or silent proof.
- **Damage caps** the app applies during a hold: no new payees, no credential changes, and a daily value limit.
- **Signup only:** `purpose: "recovery"` is refused and sends nothing, because a phone number alone is not a safe recovery factor.
- **Roaming rule:** a network change abroad only lowers caps; inside the home country (a likely port) it is a hold.

**Fraud and cost**
- **Pumping breaker:** at most 200 SMS per number prefix per day, then that prefix moves to inbound flows if one is configured (otherwise `start` throws `BREAKER_OPEN`). Each SMS, notices included, is reserved with the store's atomic `incr` **before** it is sent, so parallel starts can't overrun the budget. A send the provider refused outright (invalid number, its own rate limit) is refunded; any other failure keeps its reservation, since it may have gone out. The budget is per prefix: there is no global daily cap yet, so keep your own spend limit with the provider.
- **Rate limits:** 5 starts per number per hour, 5 checks per verification, 10-minute expiry.
- **Concurrency:** every limit the router relies on (attempts, starts per number, the breaker, one finalize per verification, the first claim on a number, one missed call in flight per number, clear-or-veto) is claimed with the store's atomic `incr`, which your store must implement atomically across instances. A finished verification is written once under its own key, so a late write from a parallel check can't hide it.
- **Fails closed on configuration and input:** `mode` must be `"sandbox"` or `"live"`, and passing providers without a mode is refused, so a typo or a forgotten setting can't run the simulator in production. Oversized or malformed `appId`, account ids, device keys and codes are refused with `INVALID_INPUT`.
- **No duplicate SMS on retry:** a send is retried only when it provably never reached the provider (connection refused, host not found) or on HTTP 429. Never after a timeout, a reset or a 5xx, so a lost response can't bill you twice.
- **No silent fallback:** a provider failure is reported, never answered by switching to a weaker method.

**Privacy**
- **No plain phone numbers at rest.** Stores and events hold keyed hashes (HMAC) only. The encrypted copy needed for a callback is purged at expiry, failure or the final check.
- **Codes are not stored in the clear.** The Africa's Talking adapter keeps only a keyed hash of each code, and each code works once. The Twilio, Vonage and Sinch adapters leave codes with the provider.
- **No secrets or numbers in errors:** every adapter error is checked to contain neither, so logs stay clean.

**Operational safety**
- **Live mode refuses unsafe setups:** an in-memory store, an `hmacKey` under 32 bytes, or sandbox-only providers are rejected at start-up.
- **Unsigned callbacks are authenticated:** Africa's Talking requires `webhookAuth`, a URL token compared in constant time (with rotation) or an IP allowlist. Only an explicit `insecure_none` opts out, and only with `sandbox: true`. `redactWebhookUrl()` lets you log callback URLs without leaking the token.
- **Provider conformance kit** (`@promisechain/continuity/testing`): checks error mapping, secret hygiene and that no provider resends after a final error, a 5xx, a timeout or a reset.

## Keep SMS costs down

The biggest saving is to verify the phone where it matters (signup, a new device, a risky step) and not at every login. Beyond that, pass a device key so a returning device costs nothing:

```ts
import { Continuity } from "@promisechain/continuity";

const v = new Continuity({ mode: "live", providers: [myProvider], store: myPersistentStore, hmacKey });

// keyHash: SHA-256 of a device public key whose signature your server has verified.
const s = await v.start("+15551234567", {
  appId: "myapp",
  context: { purpose: "new_device", accountId: "acct_123" },
  device: { platform: "android", keyHash: "3q2-7wE5Tq3E_Hf2b7yA9Q4u0n2xS1g8mVt6Lp0cKdY" },
});
// Same device, within reuseMaxAgeDays (default 30) of the last verification, once the binding is
// committed (see below): s.method === "reuse", and nothing is sent.
```

`reuse` starts only once the binding is committed: the first verification's hold must have ended and your app must call `check` on that verification again (it does that anyway to learn the hold has cleared). While a first verification is still held it counts as a provisional binding, which never enables `reuse`. Without `device.keyHash` the router cannot recognise a returning device, so every verification goes to a provider and may cost an SMS. The full order the router tries is: reuse, carrier silent check, reverse WhatsApp, WhatsApp code, MO-SMS, missed call, flash call, and SMS code last. A method is used only when a configured provider offers it for that number.

## How it compares

| | Plain SMS one-time code | Continuity |
|---|---|---|
| Cost per returning user | one SMS every time | free with `reuse`; SMS only as the last resort |
| SIM swap | invisible | 72 h hold and capped actions, with a SIM-swap lookup you supply |
| Account takeover on a known number | invisible | new-binding hold, no downgrade |
| SMS-pumping fraud | your bill | per-prefix breaker and rate limits |
| Phone numbers in your store | usually in the clear | keyed hashes only |
| Provider lock-in | one vendor's SDK | any mix of providers, zero dependencies |

## Use it, test it, improve it

- **Try it in five minutes:** `npm install @promisechain/continuity` and run the quickstart; sandbox needs no account.
- **Add your provider:** follow [`docs/CUSTOM_PROVIDERS.md`](https://github.com/promisechain2025/continuity-verify/blob/main/docs/CUSTOM_PROVIDERS.md) and run the conformance kit. Pull requests for new adapters are welcome.
- **Report what you find:** live results from other providers and countries help most. Security issues go through [`SECURITY.md`](https://github.com/promisechain2025/continuity-verify/blob/main/SECURITY.md).

**Be clear about the status before you depend on it:** pre-release, not audited, not load-tested. Twilio Verify (live-verified once, 2026-12-08, trial) and Sinch Verification (live-verified 2026-12-09) have been run against the real services. Vonage Verify is contract- and conformance-tested; live test pending. Africa's Talking is tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers. The built-in adapters cover SMS codes (all four) and MO-SMS and missed call (Africa's Talking); carrier silent checks, WhatsApp and flash calls need an adapter you supply, so until then the savings come from `reuse` and the inbound flows. Your app must enforce `hold` and `riskCaps`: the library reports, it does not block users itself.


## The whole API

| Call | Use |
|---|---|
| `new Continuity({ providers?, policy?, store?, mode?, clock?, hmacKey? })` | Sandbox when given no providers; with providers, `mode` is required. Live mode needs `mode: "live"`, an `hmacKey` of 32+ bytes, a shared `store` that declares `persistent: true` (`MemoryStore` is refused) and real `Provider` implementations |
| `v.start(phone, { appId?, context?, device?, exclude? })` | `context`: `{ purpose: "signup" \| "new_device" \| "step_up", accountId?, strongestFactor?, valueBearing? }`. `purpose: "recovery"` throws `RECOVERY_NOT_SUPPORTED` and sends nothing |
| `v.check(id, { code?, token?, deviceKeyHash?, existingDeviceApproved?, existingDeviceRejected? })` | Confirms the proof. Called again later, it reports whether a hold has ended: after the wait, or at once with `existingDeviceApproved` **plus the `deviceKeyHash` of the device bound before** (any other key is ignored). `existingDeviceRejected` with that key vetoes the claim. `pending: true` means "check again" |
| `v.on(event, handler)` | `hold.started`, `hold.cleared`, `veto.received`, `breaker.tripped`. Numbers are HMACs, never plain |
| `v.webhook({ provider, headers, body })` | Inbound WhatsApp, MO-SMS, missed call or a "NO" reply |

## What your server must get right

- **Pass a verified device key: strongly recommended.** `device.keyHash` / `deviceKeyHash` must come from a device key whose signature your server verified; the library compares them but can't check them. Without keys, every re-verification of a bound number gets a 24 h `device_unknown` hold with `reduced` caps. That is a nudge, not a substitute: it can't tell the owner's phone from an attacker's. Once a number is bound with a key, a verification that omits it is treated as a new device (72 h).
- **`appId` is a server constant**, never taken from the request. Bindings, holds and no-downgrade floors are per `appId`; one app with several surfaces (app, web) should use one `appId`. Freshness across apps is the cross-issuer binding registry (see `DESIGN.md`, "Cross-issuer binding registry"), not this library.
- **Roaming and port detection need a lookup that returns `networkCode`.** Without one, a network change is invisible; the SIM status is then `unknown` and caps stay `reduced`.

## Defaults

| Rule | Default |
|---|---|
| Ladder | reuse → carrier silent → reverse WhatsApp → WhatsApp code → MO-SMS → missed call → flash call → SMS code |
| Weak-proof hold | 24 h after an SMS or WhatsApp code or a reverse proof, unless the bound device of the same account proves the number again; every held claim gets one "reply NO" notice |
| Epoch hold | 72 h, `reversible_only`: after a SIM change, a port (network change within the home MCC), another account on a bound number, or a device key that differs from (or omits) the bound one (R1); only the bound device clears it early |

"Bound" includes a first verification that is itself still held: it is kept as a provisional binding until its hold clears or it is vetoed. So if a signup verified by code is in its 24 h weak-proof hold, a new device or another account on that number still gets `new_binding`, 72 h, `reversible_only`.
| Device-unknown hold | 24 h, `reduced`: a bound number re-verified when the binding has no device key (the app never passed one) |
| Damage caps | `reversible_only` during an epoch hold; `reduced` during a weak hold, or when the SIM can't be checked; `normal` otherwise |
| No-downgrade | An account never gets a weaker proof than its strongest one (`DOWNGRADE_REFUSED`); a code is never accepted in place of a reverse or silent proof |
| Pumping breaker | 200 SMS per prefix (`+` and 6 digits) per day, reserved before each send; then that prefix moves to reverse flows; never refuses while a reverse flow exists |
| Roaming rule | A network change is a hold only within the home MCC, or when the lookup agrees; otherwise it only lowers caps |
| Lookups | Cached 1 h for low-value signups only; a lookup error means `unknown`, never `unchanged` |
| Limits | 10-minute expiry (a reverse proof that arrived in time has 5 more minutes to be checked), 5 checks, 5 starts per number per hour; the sealed number is purged at expiry, failure or the final check |

## Sandbox

- Default providers: `fakeSilent` (+1, +44 only), `fakeWhatsApp`, `fakeMoSms`, `fakeSms`, `fakeLookup`. Codes are always `000000`.
- `v.sandbox.complete(id)` acts as the user in a reverse flow.
- `createTestClock()` with `clock.advance("24h")` for hold tests.
- Magic numbers (sandbox only; ordinary numbers in live mode):

| Number | Behaviour |
|---|---|
| `+254700000001` | silent auth succeeds at start |
| `+254700000002` | SMS code only; code `000000`; 24 h weak-proof hold |
| `+254700000003` | lookup reports a SIM change 1 h ago; 72 h hold |
| `+254700000004` | pumping breaker open for this route |
| `+254700000005` | SMS code; the user replies NO; vetoed |

## Africa's Talking (first real provider)

```ts
import { Continuity, africastalking } from "@promisechain/continuity";

const at = africastalking({
  username: "sandbox",
  apiKey: process.env.AT_API_KEY!,
  shortCode: "20880",          // optional: enables reverse MO-SMS
  sandbox: true,               // AT sandbox endpoint (simulator, no charge)
  webhookAuth: { mode: "url_token", token: process.env.AT_WEBHOOK_TOKEN! },
});
// AT's sandbox endpoint is sandbox-only. In production: sandbox: false, your app's username,
// store: myPersistentStore in africastalking(), and mode: "live".
const v = new Continuity({ mode: "sandbox", providers: [at], store: myPersistentStore, hmacKey });

// your callback route (AT posts form-encoded bodies)
app.post("/hooks/at/:token", async (req, res) => {
  const result = await v.webhook({ provider: "africastalking", url: req.originalUrl, body: req.body });
  res.sendStatus(200);
});
```

Covers SMS codes (generated and checked by the adapter), the "reply NO" notice, incoming SMS for reverse MO-SMS and NO replies, inbound voice callbacks for missed calls, and delivery reports (reported, not a proof). Not covered: AT SIM-swap lookup, WhatsApp, USSD. AT does not sign callbacks, so `webhookAuth` (a `url_token` made with `generateWebhookToken()`, or an IP allowlist) is required. A send is retried only when the connection was refused or the host was not found, or on HTTP 429; after a timeout, a reset or a 5xx it is not retried, because the SMS may already have gone out. With `sandbox: false` the adapter needs a shared store that declares `persistent: true`. Details: [`docs/LIBRARY_API.md` §8a](https://github.com/promisechain2025/continuity-verify/blob/main/docs/LIBRARY_API.md).

## Twilio Verify

```ts
import { Continuity, twilioVerify } from "@promisechain/continuity";

const twilio = twilioVerify({
  accountSid: process.env.TWILIO_ACCOUNT_SID!,
  authToken: process.env.TWILIO_AUTH_TOKEN!,
  verifySid: process.env.TWILIO_VERIFY_SID, // optional; omit to find or create a service named "Continuity"
});
const v = new Continuity({ mode: "live", providers: [twilio], store: myPersistentStore, hmacKey });
```

Sends the SMS code through Twilio Verify v2 and checks it with `VerificationCheck` (`fetch` only, no SDK). **Live-verified once (2026-12-08, trial account); otherwise tested against mocked responses.** A Twilio trial account can send only to verified numbers (otherwise `INVALID_PHONE`). Verify cannot send the "reply NO" notice, and this adapter has no SIM-swap lookup. Error mapping, helpers and limits: [`docs/LIBRARY_API.md` §8b](https://github.com/promisechain2025/continuity-verify/blob/main/docs/LIBRARY_API.md).

## Stores for live mode

Live mode refuses the in-memory store. Use one of the built-in adapters with the database client you already have (the package itself stays dependency-free):

```ts
import { postgresStore, redisStore } from "@promisechain/continuity";

// Your existing clients (shown as declarations here).
declare const redis: { call(command: string, ...args: string[]): Promise<unknown> }; // ioredis
declare const pool: { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }; // pg Pool

const fromRedis = redisStore({ send: (args) => redis.call(args[0]!, ...args.slice(1)) }); // node-redis: (args) => client.sendCommand(args); see LIBRARY_API §8f for a cluster client

const fromPostgres = postgresStore(pool, { table: "continuity_store" });
await fromPostgres.createTable(); // once, at deploy time
```

Both declare `persistent: true`, keep the increment and its expiry atomic, refuse bad TTLs and keys before sending anything, and pass the store conformance kit (`runStoreConformance` in `@promisechain/continuity/testing`) against real Redis and Postgres in CI, with a second connection as a peer. Writing your own store? Run the same kit against it, and pass a second instance as `peer`: without one, the kit can't tell an `incr` that is atomic across servers from one that is atomic in one process only.

**Durability is the database's.** Holds, vetoes and limits live in the store, so a store that loses data on restart or under memory pressure loses them too. On Redis, run with AOF (`appendonly yes`, `appendfsync everysec` or stricter) and `maxmemory-policy noeviction`. On Postgres, the default READ COMMITTED isolation is right (stricter levels work: serialization failures are retried), and run `purgeExpired()` on a schedule.

## Bring your own provider

**You choose the provider.** The library decides which proof to ask for and how long a hold lasts; you decide who delivers the code: a built-in adapter, several mixed, or your own `Provider` (a plain object with `name`, `methods`, `start` and `check`).

```ts
import { Continuity, type Provider } from "@promisechain/continuity";

const myProvider: Provider = {
  name: "my-sms",
  methods: ["sms_code"],
  async start({ phone, verificationId }) { /* send a code to `phone`, remember it by `verificationId` */ return {}; },
  async check({ verificationId, code }) { /* compare `code` with what you sent */ return { ok: false }; },
};
const v = new Continuity({ mode: "live", providers: [myProvider], store: myPersistentStore, hmacKey });
```

Mix providers in one list. For each proof the router picks, among providers that declare the method and cover the number's `prefixes`, the cheapest by `cost` (ties go to the first listed):

```ts
import { Continuity, africastalking, twilioVerify, vonageVerify } from "@promisechain/continuity";

const v = new Continuity({
  mode: "live",
  store: myPersistentStore,
  hmacKey,
  providers: [
    africastalking({ username: "myapp", apiKey: "…", sandbox: false, store: myPersistentStore, webhookAuth: { mode: "url_token", token: "a-long-random-url-token" }, prefixes: ["+254", "+234"] }),
    twilioVerify({ accountSid: "AC" + "0".repeat(32), authToken: "…", prefixes: ["+1"] }),
    vonageVerify({ apiKey: "abcd1234", apiSecret: "…" }), // worldwide: used wherever the others do not cover
  ],
});
```

**A provider cannot bypass the router.** Method choice, holds, damage caps, no-downgrade, rate limits and bindings are all decided by the router; a provider only sends a message and reports whether a code was right.

Test a provider with the exported conformance kit (no network, no test framework needed):

```ts
import { assertProviderConformance } from "@promisechain/continuity/testing";

await assertProviderConformance(myProvider, {
  secrets: ["my-api-key"], // no error may contain these
  sends: () => fakeBackend.sends(), // send requests that reached your fake backend so far
  arrange: {
    success: () => (fakeBackend.setMode("ok"), { code: () => fakeBackend.lastCode() }),
    invalidPhone: () => fakeBackend.setMode("invalidPhone"),
    authFailure: () => fakeBackend.setMode("authFailure"),
    rateLimited: () => fakeBackend.setMode("rateLimited"),
    serverError: () => fakeBackend.setMode("serverError"),
  },
});
```

Full guide, with a 40-line in-house SMS gateway example: [`docs/CUSTOM_PROVIDERS.md`](https://github.com/promisechain2025/continuity-verify/blob/main/docs/CUSTOM_PROVIDERS.md).

### Built-in adapters (all fetch-only, zero dependencies)

| Adapter | Methods | Status |
|---|---|---|
| `twilioVerify()` (Twilio Verify v2) | `sms_code` | **live-verified once** (2026-12-08: one real SMS, `verified: true`, trial account) |
| `vonageVerify()` (Vonage Verify v2) | `sms_code` | **contract- and conformance-tested; live test pending** |
| `sinchVerification()` (Sinch Verification, SMS) | `sms_code` | **live-verified (2026-12-09)**: end to end through the router to a real US number. A wrong code ends a Sinch verification, so start a new one after a wrong code. The default code expiry sent to Sinch is now 10 minutes. |
| `africastalking()` | `sms_code`, `mo_sms`, `missed_call` | **tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers** |

MessageBird is not included: its old Verify API serves only existing MessageBird accounts, and Bird (its rebrand) has a different API. See the CHANGELOG.

## Errors

All errors are `ContinuityError` with a stable `code`: `INVALID_PHONE`, `INVALID_CONFIG`, `NO_PROVIDER_FOR_ROUTE`, `DOWNGRADE_REFUSED`, `NOT_FOUND`, `EXPIRED`, `TOO_MANY_ATTEMPTS`, `PROOF_MISMATCH`, `RATE_LIMITED` (with `retryAfter`), `BREAKER_OPEN`, `RECOVERY_NOT_SUPPORTED`, `PROVIDER_ERROR`. No failure falls back to a weaker method.

## Errors added in 0.1.0

`LOOKUP_UNAVAILABLE`: `policy.simSwapLookup` is `"required"` and no lookup can answer or the lookup failed. Nothing is finalised; the app can retry the check.

## Develop

```
npm install
npm test           # vitest
npm run typecheck
npm run build
```
