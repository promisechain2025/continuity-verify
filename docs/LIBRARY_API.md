# LIBRARY API: Continuity verification library

Status: **the API of library v0** (`packages/continuity/`, pre-release, **sandbox only**). Source of truth for the design: `docs/DESIGN.md` (ladder, invariants, F1–F12, roaming rule).

## 1. Goal

A developer swaps SMS verification for the v2.4 router in **two calls, the same shape as Twilio Verify**, with the security holds on by default and no policy file to write. Nothing about the design is exposed unless asked for.

- **Server SDK first:** TypeScript/Node (Apache-2.0), then Python with the same method names.
- **Client snippets** (not SDKs in v0): Android, iOS, web.
- **Integrate in 15 lines or fewer**; a Twilio Verify migration in 5.
- **Safe defaults:** first-proof ladder, SIM-swap lookup, 24 h hold, damage caps, no-downgrade, pumping budget.
- **Signup and re-verification only, never account recovery.** The library refuses recovery use (see §7).

## 2. The whole API (Phase 1)

| Call | What it does | Twilio Verify equivalent |
|---|---|---|
| `new Continuity({ providers, policy?, store?, mode?, clock?, hmacKey? })` | Creates the router. Runs in **sandbox** when given no providers; with providers, `mode` is required. Live needs `mode: "live"`, an `hmacKey` (32+ bytes), a shared `store` that declares `persistent: true` (`MemoryStore` is refused) and implements `incr` atomically across instances, and real providers | `Twilio(sid, token).verify.v2.services(SID)` |
| `v.start(phone, { appId?, context?, device?, exclude? })` | Picks the best available proof for this number and device and starts it | `verifications.create({ to, channel })` |
| `v.check(id, proof?)` | Confirms the proof (typed code, silent result, inbound message). Returns verified, SIM status, hold, caps. Called again later it reports whether a hold has ended; `{ existingDeviceApproved: true, deviceKeyHash }` clears it at once, **only if `deviceKeyHash` is the key of the device bound before this verification**; `{ existingDeviceRejected: true, deviceKeyHash }` with that key vetoes it | `verificationChecks.create({ to, code })` |
| `v.on(event, handler)` | Events for holds, vetoes and risk changes | none |
| `v.webhook(request)` | Turns a provider callback (inbound WhatsApp, MO-SMS, missed call, "NO" reply) into a result | none |

**Phase 2 (PhonePass), added later, same object:** `v.present({ appId })` (client-side helper that asks the wallet for a credential) and `v.verifyPresentation(token)` (checks it locally for about $0).

That's five Phase 1 calls. Everything else is data in and data out.

## 3. Quickstart (14 lines)

```ts
import { Continuity } from "@promisechain/continuity";

const v = new Continuity({
  mode: "sandbox", // required with providers; "live" in production
  providers: [{ name: "twilio", accountSid, authToken, verifySid }], // add a local route later
});

// 1. start (same first step as Twilio Verify)
const s = await v.start("+2547...", { appId: "myapp" });
// s = { id, method: "sms_code", next: { type: "enter_code" } }

// 2. check (same second step as Twilio Verify)
const r = await v.check(s.id, { code: userTypedCode });
// r = { verified: true, method: "sms_code", simEpochStatus: "unknown",
//       hold: { active: true, until }, riskCaps: { level: "reduced", ... } }
```

**Migrating from Twilio Verify:** change the import and constructor, and replace `verifications.create` with `v.start` and `verificationChecks.create` with `v.check`. Keep the Twilio credentials; the library sends through them as one provider.

## 4. What `start` returns

```
{ id, method, next, expiresAt, attemptsLeft }
```

- **`method`**: the proof the router chose: `reuse`, `carrier_silent`, `whatsapp_reverse`, `whatsapp_code`, `mo_sms`, `missed_call`, `flash_call`, `sms_code`.
- **`next`** tells the client what to do, so the client never needs to know routing:
  - `{ type: "none" }`: already verified (reuse);
  - `{ type: "enter_code", length }`;
  - `{ type: "open_link", url }`: a `wa.me` link or `sms:` link carrying the device-bound nonce;
  - `{ type: "call_number", number }`;
  - `{ type: "wait_silent" }`: silent or flash call on the client.
- **Choice rule (defaults):** follow the ladder in `DESIGN.md` §3 for this market and device; never choose a typed SMS code while a non-relayable proof is available; if the pumping breaker trips on a prefix, switch that prefix to a reverse flow, **never refuse**.

## 5. What `check` returns

```
{ verified, method, simEpochStatus, hold, riskCaps }
```

- **`verified`**: did this check prove possession? It can be `false` with `pending: true` if the user hasn't acted yet (reverse flows), or while a parallel call is finishing the same verification: check again.
- **`vetoed`**: `true` once the number replied NO or the existing device rejected the claim. The binding is dropped and the claim must not be trusted.
- **`simEpochStatus`**: `unchanged` | `changed` | `unknown`. `unknown` means no lookup coverage; it is **not** "safe".
- **`hold`**: `{ active, reason, reasons, until, clearedBy }`. Reasons, most severe first: `sim_changed`, `reuse_after_epoch`, `new_binding`, `device_unknown`, `weak_first_proof`. `clearedBy`: `existing_device` (only with the bound device's key), `wait`. Hold lengths: epoch reasons (`sim_changed`, `reuse_after_epoch`, `new_binding`) **72 h**; `device_unknown` and `weak_first_proof` **24 h**. Roaming is not a hold: it appears in `riskCaps.because`.
- **`riskCaps`**: the F7 damage caps the app should apply now: `{ level: "normal" | "reduced" | "reversible_only", allowNewPayee: bool, allowCredentialChange: bool, dailyValue?, currency?, because: string[] }`. `reversible_only` during an epoch hold; `reduced` during a weak hold, when the SIM can't be checked (`sim_unchecked`, invariant 4) or when roaming (`roaming`).

**The library decides nothing about the user; it reports.** The app enforces `hold` and `riskCaps` in its own logic, so an app can start by only logging them.

## 6. Built-in defaults (no policy needed)

| Default | Rule | Policy key |
|---|---|---|
| First-proof ladder | reuse → carrier silent → reverse WhatsApp → WhatsApp code → MO-SMS → missed call → flash call → SMS code last | `allowMethods` |
| SIM-swap lookup | Run where a provider offers it. Cached 1 h for low-value signups only, never for new device or step-up. A lookup error means `unknown`, never `unchanged`. `"required"` makes a missing or failed lookup an error (`LOOKUP_UNAVAILABLE`) | `simSwapLookup`, `lookupCacheMinutes` |
| Weak-proof hold | **24 h**, `reduced` caps: after an SMS or WhatsApp code, and after a reverse proof (reverse WhatsApp, MO-SMS, missed call) unless the bound device of the same account proves the number again. Every held claim gets one "reply NO" notice where a provider can send it (`policy.notice`; otherwise listen for `hold.started`), and a bare NO ("no", "n", "nope", "not me", any case or punctuation) vetoes every claim still held on the number | `holdHours`, `notice` |
| Epoch hold | **72 h**, `reversible_only` caps: after a SIM change, a port (network change within the home MCC), another account on a bound number, or a device key that differs from (or is omitted against) the bound one. Only the bound device clears it early | `epochHoldHours` |
| Device-unknown hold | **24 h**, `reduced` caps: a bound number re-verified when the binding has no device key | `holdHours` |
| No downgrade | An account never gets a weaker proof than its strongest one (`DOWNGRADE_REFUSED`); a code is never accepted in place of a reverse or silent proof | `context.strongestFactor` |
| No change over an unchecked path | Where the SIM can't be checked: `reduced` caps, no new payee, no credential change | — |
| Roaming rule | A network change is a hold only within the home MCC, or when the lookup agrees; otherwise it only lowers the caps. Needs a lookup that returns `networkCode` | — |
| Pumping budget | 200 SMS codes per prefix (`+` and 6 digits) per UTC day; a tripped prefix moves to a reverse flow, and never refuses while a reverse flow exists. Counts SMS codes and notices, reserved with the store's atomic `incr` before each send. A send the provider refused outright (`INVALID_PHONE`, `RATE_LIMITED`) is refunded; any other failed send keeps its reservation. One missed-call verification in flight per number | `smsBudgetPerPrefixPerDay`, `prefixDigits` |
| Limits | 10-minute expiry (a reverse proof that arrived in time has 5 more minutes to be checked); 5 checks; 5 starts per number per hour | `expiryMinutes`, `maxAttempts`, `maxStartsPerNumberPerHour` |
| Signup-only | See §7 | — |

Invalid policy values are rejected with `INVALID_CONFIG`. Hold durations (`holdHours`, `epochHoldHours`) must be greater than 0, so a hold cannot be switched off through policy, and at most 2,160 (90 days). Other upper bounds: `expiryMinutes` 1,440, `reuseMaxAgeDays` 365, `simChangeWindowHours` 8,760, `lookupCacheMinutes` 10,080, `maxAttempts` 100, `maxStartsPerNumberPerHour` 10,000, `codeLength` 12.

**Re-check after the hold.** A held binding commits when `check(id)` is called after the hold ends, and records live for the longest hold plus 24 h. Call `check(id)` again within that time (for example from a job keyed on `hold.started`'s `until`), or the binding never commits and the next verification of the number starts afresh.

Override with `policy`:

```ts
policy: {
  holdHours: 24,
  epochHoldHours: 72,
  simSwapLookup: "auto",               // "auto" | "off" | "required"
  allowMethods: ["whatsapp_reverse", "mo_sms", "sms_code"],
  caps: { reduced: { dailyValue: 50, currency: "USD" } },
  smsBudgetPerPrefixPerDay: 200,
}
```

## 7. Signup-only rule (never recovery)

- `start` takes `context: { purpose: "signup" | "new_device" | "step_up" }`, default `"signup"`.
- If `purpose: "recovery"` is passed, the library **throws `ContinuityError("RECOVERY_NOT_SUPPORTED")`** and does not send anything. Recovery stays with the app's policy.
- For `new_device` on an existing account, a newer binding is reported as `hold.reason = "new_binding"` (R1), never as a silent approval.

## 8. Providers

Phase 1 adapters (v0 implements fake/sandbox providers plus the first real adapter, Africa's Talking, §8a):

| Provider | Use |
|---|---|
| Twilio (Verify / SMS) | drop-in migration path; also international comparison. Verify adapter: §8b (pre-release) |
| Vonage (Verify v2) | WhatsApp-first fallback workflows |
| Firebase PNV | carrier silent authentication where supported |
| Telnyx, Africa's Talking | local-cost SMS routes; Africa's Talking SIM-swap insights |
| WhatsApp (Cloud API) | reverse WhatsApp (inbound) and auth templates |

Each provider implements the same small interface (`Provider` in `src/types.ts`): `methods` and `prefixes` (which proofs, in which countries), `cost`, `start(req)`, `check(req)`, `sendNotice?(phone, text)`, `lookupSimSwap?(number)`, `parseWebhook?(request)`. In sandbox, a plain config such as `{ name: "twilio", ... }` is simulated by a fake. The router orders them by cost and capability per market; it does not hard-code any vendor.

### 8a. Africa's Talking adapter (first real provider)

`africastalking(config)` returns a `Provider` that talks to Africa's Talking's public REST API with `fetch` (no SDK). It is not marked sandbox-only, so it can be used in live mode. `sandbox: true` points it at AT's **sandbox** endpoint (the simulator; nothing is delivered to real phones, nothing is charged).

```ts
import { Continuity, africastalking } from "@promisechain/continuity";

const at = africastalking({
  username: "sandbox",            // always "sandbox" in the AT sandbox
  apiKey: process.env.AT_API_KEY!, // the sandbox app's API key
  senderId: undefined,             // optional registered sender ID for outbound SMS
  shortCode: "20880",              // optional two-way short code: enables reverse MO-SMS
  voiceNumber: "+254711082300",    // optional AT voice number: enables missed call
  sandbox: true,
  webhookAuth: { mode: "url_token", token: process.env.AT_WEBHOOK_TOKEN! },
});

const v = new Continuity({
  mode: "sandbox",                 // AT's sandbox endpoint is sandbox-only. In production: sandbox: false,
                                   // your app's username, store: myPersistentStore, and mode: "live"
  providers: [at],
  store: myPersistentStore,
  hmacKey: process.env.CONTINUITY_HMAC_KEY!,
});
```

**Config**

| Key | Meaning |
|---|---|
| `username`, `apiKey` | AT app username and API key. Sandbox and live keys are separate. `sandbox: true` requires `username: "sandbox"`; `sandbox: false` refuses it |
| `sandbox` | **required**, never inferred: `true` → `https://api.sandbox.africastalking.com/version1/messaging`; `false` → `https://api.africastalking.com/version1/messaging` |
| `senderId?` | `from` on outbound SMS (registered alphanumeric sender ID or short code). Omitted: AT's default sender |
| `shortCode?` | two-way / premium short code users text to. Enables `mo_sms`; becomes `next.url` (`sms:<shortCode>?body=Verify <nonce>`) |
| `voiceNumber?` | AT voice number users call. Enables `missed_call`; becomes `next.number` |
| `webhookAuth` | **required**: `{ mode: "url_token", token }` (≥ 16 chars; a list of tokens is accepted during rotation), `{ mode: "ip_allowlist", allow: [ip or CIDR] }` or `{ mode: "insecure_none" }` |
| `store?` | where SMS codes are kept (as a keyed hash) between start and check. **Required when `sandbox: false`**, and it must declare `persistent: true` (the router's live store works): a code held in one process's memory can't be checked by another instance. Default with `sandbox: true`: process memory |
| `codeTtlMinutes?`, `codeLength?` | default 10 and 6; keep in step with `policy.expiryMinutes` and `policy.codeLength` |
| `codeMessage?` | `(code, ttlMinutes) => string` for the SMS text |
| `prefixes?`, `cost?` | routing coverage (default: +254, +234, +256, +255, +250, +265, +260, +233) and per-method cost |
| `maxRetries?`, `timeoutMs?`, `retryBackoffMs?` | default 2 retries, 10 s timeout, 250 ms backoff doubling. A send is retried only if it never reached AT (connection refused, host not found, DNS failure, network unreachable, connect timeout) or on HTTP 429 |
| `onDeliveryReport?` | called for each delivery-report callback |

**What it covers**

| Library need | AT feature | Status |
|---|---|---|
| `sms_code` send | `POST /version1/messaging`, form-encoded, `apiKey` header, `bulkSMSMode=1` | **covered**. The adapter generates the code, sends it, and stores only `HMAC(code, verificationId)`; `check` compares locally, one-time use |
| Notice ("reply NO to cancel") | same send endpoint | **covered** (`sendNotice`) |
| `mo_sms` receive | Incoming Messages callback (`from`, `text`, `to`, …) → `{ type: "message", channel: "sms" }` | **covered** when `shortCode` is set |
| "NO" reply webhook | the same Incoming Messages callback | **covered**; the router vetoes the hold |
| `missed_call` | Voice callback for an inbound call (`isActive=1`, `direction=Inbound`, `callerNumber`) → `{ type: "missed_call" }` | **covered** when `voiceNumber` is set. The app's voice callback route must answer AT with `AFRICASTALKING_REJECT_CALL_XML` (`<Response><Reject/></Response>`) so the call is not answered. Whether a rejected call is free for the caller is not stated by AT; check it in the AT sandbox before relying on it |
| Delivery status | Delivery Reports callback (`id`, `status`, `phoneNumber`, `failureReason`, …) | **parsed, not a proof**: `at.parseCallback(req)` returns `{ kind: "delivery_report", report }`, `at.deliveryStatus(messageId)` and `onDeliveryReport`. The router ignores it |
| SIM-swap lookup | AT Insights SIM Swap (`insights.africastalking.com/v1/sim-swap`) | **not covered**: the synchronous answer has no last-swap date (it arrives on a separate async callback), so it can't fill `SimLookup.lastSimChangeAt` yet |
| WhatsApp | — | not covered (AT is not used for WhatsApp here) |
| USSD | — | not covered |

**Callbacks are unsigned.** AT's documentation describes no signature or HMAC on its callbacks. The adapter therefore requires `webhookAuth`:

- `url_token`: put a long random secret (`generateWebhookToken()`) in the callback URL registered in the AT dashboard, as the last path segment (`https://api.example.com/hooks/at/<secret>`) or `?token=<secret>`. Pass the URL your route received as `url`: `v.webhook({ provider: "africastalking", url: req.url, body })`. Compared in constant time against every accepted token.
  - **The token is a secret inside a URL**, so access logs, proxies and error trackers can record it. Log `redactWebhookUrl(url, { secrets: [token] })` instead of the raw URL. It replaces every `token` query value (any letter case), the last path segment, every path segment, query value or fragment that contains something token-like (a run of 16 or more of `A-Z a-z 0-9 _ -`, wherever it sits) and any user name or password with `[redacted]`, and also redacts the accepted tokens exactly wherever else they appear (needed only for a token with other characters). Keep the token out of request logs at your proxy as well.
  - **Rotation:** pass `token: [newToken, oldToken]`, change the URL in the AT dashboard, then drop the old token once callbacks arrive on the new one.
- `ip_allowlist`: pass the socket's peer address as `remoteIp`. AT does not publish callback IP ranges, so get them from AT. Don't trust `X-Forwarded-For` unless your own proxy sets it.
- `insecure_none`: accepts anything; only with `sandbox: true` (refused otherwise), for a sandbox behind a tunnel you control.

A rejected callback throws `ContinuityError("PROVIDER_ERROR")` from `v.webhook`, so it can never prove a number or veto a hold. Serve callbacks over HTTPS only.

**Errors** (all `ContinuityError`, `provider: "africastalking"`, no secrets in the message):

| AT result | Code | Retried |
|---|---|---|
| recipient `statusCode` 403 InvalidPhoneNumber, 404 UnsupportedNumberType | `INVALID_PHONE` | no |
| recipient 401 RiskHold, 402 InvalidSenderId, 405 InsufficientBalance, 406 UserInBlacklist, 407 CouldNotRoute, 409 DoNotDisturbRejection, 5xx | `PROVIDER_ERROR` | no |
| HTTP 401/403 (bad username or API key) | `PROVIDER_ERROR` | no |
| HTTP 429 | `RATE_LIMITED` (with `retryAfter` if AT sends it) | yes |
| connection refused, host not found, DNS failure, network unreachable, connect timeout (the request never reached AT) | `PROVIDER_ERROR` | yes |
| HTTP 5xx, timeout, connection reset or any other network error (AT may have sent the SMS) | `PROVIDER_ERROR` | **no** |

The router passes an adapter's `ContinuityError` through with its own code (previously every provider failure became `PROVIDER_ERROR`). A failure never falls back to a weaker method.

**No duplicate sends:** a timeout, reset or 5xx may mean AT accepted the message, so the adapter does not retry it and the user is not sent a second SMS. The start fails with `PROVIDER_ERROR`; the user can ask for a new code, which the router counts as a new start. Trade-off: if AT did send that SMS, the code in it can't be used. A failed `start` returns no verification id and the router saves nothing, so the adapter drops the stored code rather than keep one that nothing can check. The app should say "if you got a code, ignore it and request a new one".

**Pumping breaker and holds** are the router's and apply unchanged: the breaker counts each SMS-code start and, when tripped, moves the prefix to MO-SMS or missed call (AT then sends nothing); SMS-code and unconfirmed MO-SMS / missed-call proofs get the 24 h weak-proof hold and the notice.

### 8b. Twilio Verify adapter (live-verified once)

`twilioVerify(config)` returns a `Provider` for the `sms_code` method that talks to Twilio's **Verify v2** REST API with `fetch` and HTTP basic auth (no SDK, zero runtime dependencies). Twilio generates, sends and checks the code, so the adapter keeps no code state. It is not marked sandbox-only, so it can be used in live mode. **Status: live-verified once** (2026-12-08, 8:47 PM CT: one real SMS to the maintainer's phone through a Twilio trial account; the check returned `verified: true`). Everything else, including every error mapping below, is tested against mocked responses only. Not load-tested.

```ts
import { Continuity, twilioVerify } from "@promisechain/continuity";

const twilio = twilioVerify({
  accountSid: process.env.TWILIO_ACCOUNT_SID!, // "AC" + 32 hex
  authToken: process.env.TWILIO_AUTH_TOKEN!,
  verifySid: process.env.TWILIO_VERIFY_SID,    // optional "VA" + 32 hex; omit to find or create a service
  serviceName: "Continuity",                   // used when verifySid is omitted (max 30 chars, no personal data)
  maxRetries: 1,                               // optional: retries only requests that never reached Twilio, and 429
});
const v = new Continuity({ mode: "live", providers: [twilio], store: myPersistentStore, hmacKey });
```

| What | How |
|---|---|
| `start` | `POST /v2/Services/{VA...}/Verifications` with `To` and `Channel=sms`. The verification SID (`VE...`) is stored as `ref` |
| `check` | `POST /v2/Services/{VA...}/VerificationCheck` with `VerificationSid` and `Code`. `approved` is a pass; `pending` (wrong code), `canceled`, expired, or "already approved / not found" (`20404`) are a plain fail. A non-numeric code never reaches Twilio |
| Service | With `verifySid` it is used directly. Without it, the first `start` finds a service whose friendly name is `serviceName` or creates one, then reuses it. Helpers: `findTwilioVerifyService`, `createTwilioVerifyService`, `ensureTwilioVerifyService` |
| Hold | An SMS code is a weak first proof, so the router's 24 h `weak_first_proof` hold and `reduced` caps apply as for any code |

Error mapping (the message carries Twilio's code, never credentials):

| Twilio | Library error |
|---|---|
| `21608` (trial account, number not verified), `60200` (invalid parameter), `21211`, `21214`, `21614`, `60205` (landline) | `INVALID_PHONE` |
| HTTP 429, `20429`, `60203` (max sends; `retryAfter` 600), `60212` | `RATE_LIMITED`. `60203`, `60202` and `60212` are per-number limits: final, never retried |
| `60202` or status `max_attempts_reached` on check | `TOO_MANY_ATTEMPTS` |
| `401`, `20003`, or a `403` with no Twilio code | `PROVIDER_ERROR` ("authentication failed"). A `403` that carries a code is mapped by the code: Twilio answers a trial account sending to an unverified number with HTTP 403 and `21608` |
| Anything else (for example `60410` Fraud Guard block, `21408` region not enabled) | `PROVIDER_ERROR` with Twilio's code and message |

Limits, stated plainly:
- **Trial accounts** can send only to numbers verified in the Twilio console.
- **No "reply NO" notice.** Verify only sends its own template, so the adapter has no `sendNotice` and the router sends no notice for a Twilio code. The 24 h hold still applies; the app needs its own way to tell the user.
- **No SIM-swap lookup** (`lookupSimSwap`) in this adapter, so the SIM status is `unknown` and caps stay `reduced`.
- **Retries on `start`** (default 1) happen only when the request never reached Twilio (connection refused, host not found, DNS failure, network unreachable, connect timeout) or on a 429 without a per-number code. A timeout, reset or 5xx is not retried, because Twilio may have sent the SMS. Looking up the Verify service sends no SMS, so it is also retried on timeouts and 5xx; creating one is never retried, so a lost response can't create two services. A 429 with `60202`, `60203` or `60212` (too many concurrent requests for one number) is final and not retried. `check` is not retried on network errors, because the code may already have been approved.
- Twilio Verify's own limits apply (for example 5 sends per number per 10 minutes). The router's pumping breaker counts only the library's own `sms_code` starts.

### 8c. Vonage Verify v2 adapter (contract- and conformance-tested; live test pending)

`vonageVerify({ apiKey, apiSecret, brand?, codeLength?, locale?, prefixes?, cost?, maxRetries? })` runs `sms_code` through Vonage Verify v2 (`POST https://api.nexmo.com/v2/verify` with a single `sms` channel in the workflow, then `POST /v2/verify/{request_id}` with the code; HTTP Basic auth). Vonage generates, sends and checks the code. **Status: contract- and conformance-tested; live test pending.** Docs used: <https://developer.vonage.com/en/api/verify.v2> and <https://developer.vonage.com/en/api-errors>. The start request is retried only if it never reached the vendor, or on HTTP 429; never after a timeout, a reset or a 5xx, so a lost response can't cause a second SMS.

| Vonage answer | Library error |
|---|---|
| `invalid-params` naming the `to` number (or its detail mentions a number) | `INVALID_PHONE` |
| `throttled` / HTTP 429 | `RATE_LIMITED` |
| `concurrent` (one in-flight verification per number) | `RATE_LIMITED`, `retryAfter` 60 |
| `expired` (too many wrong codes) on check | `TOO_MANY_ATTEMPTS` |
| `unauthorized`, `forbidden`, `invalid-api-key`, `unprovisioned`, `account-suspended`, `low-balance` | `PROVIDER_ERROR` |
| check: `invalid-code`, `request-not-found`, `not-found` | not an error: `{ ok: false }` |

Limits: no `sendNotice`, no SIM lookup, no webhook; Silent Authentication, WhatsApp and voice workflows are not used. The adapter has not seen Vonage's real answer for an invalid number (it reads the `to` hint from the problem body); report any difference.

### 8d. Sinch Verification adapter, SMS (live-verified 2026-12-09)

`sinchVerification({ applicationKey, applicationSecret, expiry?, codeLength?, locale?, prefixes?, cost?, maxRetries? })` runs `sms_code` through the Sinch Verification API (`POST https://verification.api.sinch.com/verification/v1/verifications` with `method: "sms"`, then `PUT .../verifications/id/{id}` with the code). Sinch generates, sends and checks the code. **Status: live-verified (2026-12-09)**: end to end through the router to a real US number, with the 10-minute `expiry` below; start and report both succeeded and the check returned `verified: true`. Docs used: <https://developers.sinch.com/docs/verification/api-reference/verification>, the report endpoint <https://developers.sinch.com/docs/verification/api-reference/verification/verifications-report/reportverificationbyid> and the spec <https://developers.sinch.com/_bundle/docs/verification/api-reference/verification.json?download>. The start request is retried only if it never reached the vendor, or on HTTP 429; never after a timeout, a reset or a 5xx, so a lost response can't cause a second SMS.

| Sinch answer | Library error |
|---|---|
| `40001`, `40002`, `40005`, `40300` (blacklisted), `42201` (no route) | `INVALID_PHONE` |
| `42901` (same number too quickly), `42900`, HTTP 429 | `RATE_LIMITED`. `42901` is a per-number limit: final, never retried; `42900` and a plain 429 are retried up to `maxRetries` |
| `401` / `401xx` (bad auth), `40200` (no credit), `5xx` | `PROVIDER_ERROR` |
| check: status `SUCCESSFUL` | `{ ok: true }` |
| check: `FAIL`, `PENDING`, `DENIED`, `ABORTED`, error `40003` (wrong code), `40400` (unknown id) | `{ ok: false }` |
| check: status `ERROR` | `PROVIDER_ERROR` |

**Basic authentication only.** Sinch recommends application-signed requests for production; they are not implemented, and an app whose minimum authentication level is "signed" will be refused (`PROVIDER_ERROR`). No `sendNotice`, no SIM lookup, no callbacks.

**Code validity (`expiry`).** Every start sends `smsOptions: { expiry }`, default `"00:10:00"` (10 minutes). Pass `HH:MM:SS` or whole minutes, from 30 seconds to 1 hour; anything else throws `INVALID_CONFIG`. Without it, a live test on 2026-12-09 saw Sinch use a very short default and mark the verification "Expired" about 20 seconds after start.

**Code length hint.** Sinch's default SMS code is 4 digits, so `start` answers `next: { type: "enter_code", length: 4 }`. Set `codeLength` if your Sinch app sends another length. Providers can report it through the optional `codeLength` of their start result; Vonage and Africa's Talking report their `codeLength`, and Twilio the `codeLength` you configure or the `code_length` of the service it finds by name. Without a report, the hint is `policy.codeLength` (6).

**One wrong code ends a Sinch verification.** In the live test a wrong code got error 40003 and Sinch then marked the verification `FAIL`, so the right code sent afterwards was refused. The library counts it as one wrong attempt and leaves the verification open; start a new verification after a wrong Sinch code.

**Regional hosts.** The start answer's `_links` may point to a regional host (for example `dc-euc1-std.verification.api.sinch.com`). The global host worked for the report in the live test, so the adapter does not follow the links.

### 8e. Your own provider, and the conformance kit

Any object that implements `Provider` can go in `providers: [...]`, mixed freely with the built-ins. The router picks, per proof, the cheapest provider that declares the method and covers the number. All safety decisions stay in the router. See [`CUSTOM_PROVIDERS.md`](CUSTOM_PROVIDERS.md) for the contract, a 40-line worked example, mixing rules and the adapter status table.

`@promisechain/continuity/testing` exports `runProviderConformance(provider, options)` (returns a report), `assertProviderConformance(provider, options)` (throws on failure) and `formatConformanceReport(report)`. It checks the provider's declared shape, that `start` returns a valid result and sends exactly one code, that `check` accepts the right code and rejects wrong, missing, non-numeric and unknown-reference codes, that backend failures become `ContinuityError`s with the right code, that no secret or phone number appears in an error message, and that neither a final error (bad number, bad credentials) nor a failure after the message may have gone out (5xx, timeout, connection reset) is retried into a duplicate send.

### 8f. Stores for live mode

Live mode needs a shared store that declares `persistent: true`. Two adapters ship with the package, both **duck-typed**, so the package still has no runtime dependencies: you pass the client you already use.

| Adapter | You pass | How it works |
|---|---|---|
| `redisStore({ send, prefix? })` | `send(args)`, a function that runs one Redis command. ioredis: `(a) => redis.call(a[0]!, ...a.slice(1))`; node-redis v4+: `(a) => client.sendCommand(a)`; a node-redis **cluster** client needs the key to route: `(a) => cluster.sendCommand(a[0] === "EVAL" ? a[3] : a[1], false, a)` | JSON values under `prefix` (default `continuity:`); TTL with `SET ... PX` (Redis time); `incr` is one Lua script (`REDIS_INCR_SCRIPT`), so the increment and its first expiry are atomic |
| `postgresStore(client, { table? })` | anything with `query(text, params)` returning `{ rows }`, such as a `pg` `Pool` (wrap other drivers in that shape) | One table `(k text primary key, v text, expires_at timestamptz)`, values as JSON text (`jsonb` would refuse `\u0000` and lone surrogates); `createTable()` once, `purgeExpired()` on a schedule (deletes in batches of 10,000). TTL uses the database clock (`clock_timestamp()`); `incr` is one `INSERT ... ON CONFLICT DO UPDATE`. Writes are retried on serialization failures (40001, 40P01), which only REPEATABLE READ or SERIALIZABLE raise. Parameters are plain strings, so any driver can bind them |

**Store conformance kit.** `runStoreConformance(store, options)` from `@promisechain/continuity/testing` checks a store, built-in or your own:
- `persistent: true` (the flag only: the kit can't restart your database);
- JSON round-trip, Unicode edge cases (NUL, lone surrogates, emoji, line separators), overwrite and delete, and unusual keys;
- TTL expiry, and a set without a TTL clearing an earlier one;
- atomic `incr` under concurrency;
- `incr` sets its TTL on the first increment only;
- with `peer` (a second instance on its own connection): data is shared, and `incr` calls split across both instances stay atomic. Without `peer` these two checks are reported as skipped.

It uses a random key prefix, waits for TTLs to pass, and cleans up after itself.

Both adapters refuse, with `INVALID_INPUT` and before sending anything, a TTL that is not a finite number of ms above 0 and at most 10 years, and a key that is empty or contains NUL or a lone surrogate. **Durability is the database's:** on Redis use AOF (`appendonly yes`) and `maxmemory-policy noeviction`, or a restart or an eviction forgets holds, vetoes and limits. CI runs both adapters against real Redis 7 and Postgres 16. Status: tested against real servers (local and CI), not load-tested.

## 9. Webhooks and events

```ts
v.on("hold.started",  (e) => { /* e.id, e.phone(hashed), e.reason, e.until */ });
v.on("hold.cleared",  (e) => { /* by existing_device | wait | veto */ });
v.on("veto.received", (e) => { /* user replied NO */ });
v.on("breaker.tripped", (e) => { /* prefix moved to reverse flows */ });

// in your HTTP route for provider callbacks
const result = await v.webhook(req);
```

Numbers in events are **HMACs**, never plain numbers (the issuer stores only a keyed hash).

## 10. Error model

All errors are `ContinuityError` with a stable `code`, never a raw provider error:

| Code | Meaning |
|---|---|
| `INVALID_PHONE` | not E.164 |
| `NO_PROVIDER_FOR_ROUTE` | no configured provider can reach this number; **no silent SMS fallback** |
| `EXPIRED` | verification too old (default 10 minutes) |
| `TOO_MANY_ATTEMPTS` | 5 checks per verification by default |
| `RATE_LIMITED` | more than 5 starts for one number in an hour, a missed-call verification already in flight for the number (when no other method is available), or the provider's own limit; `retryAfter` given where known |
| `BREAKER_OPEN` | SMS budget for the prefix is spent today and no reverse flow is configured |
| `RECOVERY_NOT_SUPPORTED` | signup-only rule (§7) |
| `INVALID_CONFIG` | a `mode` other than `"sandbox"` or `"live"`; providers passed without a `mode`; live mode without `hmacKey`, a persistent store or real providers; a sandbox-only provider in live mode; unknown provider name; invalid policy value |
| `INVALID_INPUT` | `appId` over 128 characters, `accountId` or a device key hash over 256, `code` over 16, `token` over 512, `id` over 64, or any of them empty, with control characters or with lone surrogates |
| `LOOKUP_UNAVAILABLE` | `policy.simSwapLookup` is `"required"` and no lookup can answer (or it failed); nothing is finalised, and the app can retry |
| `DOWNGRADE_REFUSED` | the account holds a stronger factor than any phone proof available here |
| `PROOF_MISMATCH` | a code for a non-code method, or a reverse flow checked from another device |
| `NOT_FOUND` | unknown or purged verification id |
| `PROVIDER_ERROR` | provider failed; `provider` and a safe message, no secrets |

Failures **never** fall back to a weaker method silently (no-downgrade).

## 11. Test and sandbox mode

- **Default mode is `sandbox`**; live mode must be asked for with `mode: "live"` (it is never inferred from the provider list, so a config typo can't flip production). Nothing is sent, nothing is charged.
- **Fake providers** ship with the library: `fakeSms`, `fakeWhatsApp`, `fakeSilent`, `fakeMoSms`, `fakeLookup`.
- **Magic test numbers**, **sandbox only** (ordinary numbers in live mode): `+254700000001` verified instantly (silent); `...002` needs a code `000000` (24 h hold); `...003` reports `simEpochStatus: "changed"` and starts a **72 h** hold; `...004` trips the pumping breaker; `...005` takes the SMS-code path and replies NO (veto). These sit in a real Kenyan mobile range, which is harmless only because live mode ignores them.
- **Clock control:** `testClock.advance("24h")` for hold tests. All time-based behaviour (holds, expiry, cache) uses one injected clock.
- **No real provider credentials and no live sends** in tests or CI.

## 12. Client snippets (illustrative)

**Android (Kotlin)**
```kotlin
val s = api.start(phone)
when (s.next.type) {
  "enter_code"       -> showCodeBox()
  "open_link"        -> openUrl(s.next.url)      // WhatsApp or SMS app
  "call_number"      -> dial(s.next.number)
  "wait_silent"      -> waitForSilentResult()
}
val r = api.check(s.id, code)
if (r.hold.active) showHoldNotice(r.hold.until)
```

**iOS (Swift)**
```swift
let s = try await api.start(phone: phone)
switch s.next.type { case "open_link": open(s.next.url); case "enter_code": showCode(); default: break }
let r = try await api.check(id: s.id, code: code)
```

**Web**
```js
const s = await fetch("/verify/start", { method: "POST", body: JSON.stringify({ phone }) }).then(r => r.json());
if (s.next.type === "open_link") window.open(s.next.url, "_blank");
```
The browser never holds provider credentials; your server calls the library.

## 13. Phase 2: PhonePass (later, same object)

```ts
// client
const token = await v.present({ appId: "myapp" });      // platform wallet, origin-asserting API only

// server
const p = await v.verifyPresentation(token);            // local check: signature, key binding, status; no SMS, ~$0
// p = { verified, pairwiseId, method, simEpochStatus, boundSince, hold, riskCaps }
```

Rules it must keep: R1 `bound_since` mandatory (a newer binding is a new device on an existing account, so PhonePass is signup-only); R5 presentation only through origin-asserting platform APIs; freshness by `exp`; iOS falls back to the router until a phone-possession docType is approved.

## 14. Packaging and licence

- Package: **`@promisechain/continuity`** (Node 20+). `continuity` is taken on npm by an unrelated package, so the scoped name is used. Published on npm.
- Licence: **Apache-2.0** for the code; documentation and the specification are CC BY 4.0 (see `LICENSES.md`).
- Zero runtime dependencies.

## 15. Bindings, device keys and holds (as built in v0)

**A binding** records, per `appId` and number: when it was bound, the last proof's strength, the account, the device key (if the app gave one) and the network code. The **committed** binding is written **only when no hold is active**; otherwise it waits and is applied when the hold clears (or dropped on a veto). This stops re-verifying from laundering a hold. While it waits, the first claim on a number that has no committed binding is kept as a **provisional binding**: later verifications of that number in the same app are compared against it, so a new device or another account that arrives during the first verification's hold (for example the 24 h weak-proof hold after a code) is still `new_binding`, 72 h, `reversible_only`. A provisional binding never enables reuse or raises the no-downgrade floor, is dropped if its verification is vetoed, and becomes the committed binding when its hold clears. So "bound" in the table below means committed or provisional. A verification that brings no device key never erases a bound key.

**`appId` is a server constant**, never taken from the request. Bindings, holds and no-downgrade floors are per `appId`.

Once a number is bound in an app:

| Case | Reason | Hold | Caps |
|---|---|---|---|
| Same device key as the binding | none | none | per SIM status |
| Different key, or the binding has a key and this verification omits it | `new_binding` | 72 h | `reversible_only` |
| Another account | `new_binding` | 72 h | `reversible_only` |
| The binding has no key (the app never passed one) | `device_unknown` | 24 h | `reduced` |
| A SIM change (any of the above) | `sim_changed` (or `reuse_after_epoch`) added | 72 h | `reversible_only` |

Other hold facts:
- **Weak first proof** (SMS or WhatsApp code, reverse WhatsApp, MO-SMS or missed call, whatever a lookup says), unless the device of the committed binding, for the same account, proves the number again: `weak_first_proof`, 24 h, `reduced`. A prefilled message or a call can be phished and caller ID can be spoofed.
- **Provisional bindings never relax a hold:** a claim made while the number's first binding is still provisional is held, even from the same device, at least until the provisional claim's own hold ends; only waiting clears it, and the provisional device can neither approve nor reject it. A claim from a new or unknown device never inherits the bound account.
- **Clearing early:** `check(id, { existingDeviceApproved: true, deviceKeyHash })` clears a hold only when `deviceKeyHash` is the key of the device of the **committed** binding before this verification. A fresh signup has no existing device, so `clearedBy` is `["wait"]`.
- **Rejecting:** `check(id, { existingDeviceRejected: true, deviceKeyHash })` with that same key vetoes the claim, until `holdUntil`.
- **Veto:** a bare "NO" reply vetoes every claim still held on the number. The veto is accepted until `holdUntil`, so it also works during a 72 h hold. Clearing and vetoing are settled once per verification (`settle:<id>`): whichever comes first wins, and the other changes nothing.
- **Expiry:** a verification expires 10 minutes after `start`. A reverse proof that arrived in time can still be checked for 5 more minutes. Expired and failed records are purged with their sealed number.

**Limit, stated plainly:** `deviceKeyHash` is supplied by the app's server. The library compares it but cannot verify the device's signature. A client SDK or attestation check is v1.

## 16. Scope of v0 and the v1 backlog

v0 is **feature-complete for sandbox scope**: `start`, `check`, `on`, `webhook`, the router with the default ladder, fake providers, magic numbers, in-memory store, injected clock, and the built-in defaults, each with tests.

Out of scope for v0, planned for v1:
1. Client SDK plus attestation (verify a WebAuthn or App Attest assertion inside `check`).
2. A wider roaming / home-MCC table.
3. A Python SDK with the same method names.
4. Real provider adapters behind live mode: **Africa's Talking is in (§8a)**; Twilio, Vonage, Firebase, Telnyx and WhatsApp are still to come. Also for AT: SIM-swap lookup.
