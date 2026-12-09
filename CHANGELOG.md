# Changelog

All notable changes to `@promisechain/continuity` are recorded here. Versions follow [Semantic Versioning](https://semver.org).

## [Unreleased]

### Security
From an adversarial review on 2026-12-09 (three independent reviewer agents). Each fix has a regression test in `test/adversarial.test.ts` that fails on 0.3.2. Affects 0.3.2 and earlier.
- **A new device could take over a bound number with no notice and no veto.** The "reply NO" notice and veto were set up only for weak first proofs, so a `new_binding` or `sim_changed` hold had neither, and the existing device could approve a claim but not reject it. Once the hold ended, the claim also inherited the bound account. Now every held claim gets a notice and a veto, `check(id, { existingDeviceRejected: true, deviceKeyHash })` from the device bound before vetoes the claim, a claim from a new device never inherits the bound account, and `reuse` with an `accountId` requires a binding of that account.
- **A phished or spoofed reverse proof was not held.** Reverse WhatsApp (when not value-bearing), and MO-SMS or a missed call that a lookup called "unchanged", gave a verification with no hold. A prefilled message or a call can be phished and caller ID can be spoofed, and a SIM lookup can't tell. Reverse proofs are now held 24 h like codes, unless the bound device of the same account proves the number again. **Behaviour change:** a first reverse proof now has `weak_first_proof` and `reduced` caps for 24 h, and its binding commits when the hold ends.
- **Missed calls could prove another verification.** A call carries only the caller's number, and the last missed-call start for a number won it. Now one missed-call verification can be in flight per number; a later start uses another method, or gets `RATE_LIMITED`.
- **The pumping breaker could be overrun by parallel starts.** It read the counter, sent, and counted afterwards: with a budget of 10, 200 parallel starts sent 200 SMS. Each SMS is now reserved with `incr` before it is sent. A failed send keeps its reservation.
- **A slow wrong-code check could turn a finished verification back into a pending one**, losing its veto. Writes from `check` no longer overwrite a record that a parallel call has finalized or closed. This narrows the window to one read and one write; it is not a compare-and-set.
- **Clearing one hold removed the veto of every other claim on the number.** Each held claim now has its own veto slot, and a NO vetoes every claim still held on the number. "No.", "no, it wasn't me" and "not me" also count.
- **Parallel first claims on an unbound number were both treated as first.** The first claim is now taken with `incr`; a racing claim is held as `new_binding`.
- **Parallel checks of a proved verification each ran a lookup and sent a notice.** Only one call finalizes; the others report the stored record, with `pending: true` while it finishes.
- **An unknown or missing `mode` ran the sandbox.** `mode` must be `"sandbox"` or `"live"`, and a real provider without a mode is refused (`INVALID_CONFIG`).
- **The Africa's Talking sandbox endpoint was accepted in live mode.** `africastalking({ sandbox: true })` is now `sandboxOnly`.
- **A provider's own attempt limit (`TOO_MANY_ATTEMPTS`) did not close the verification**, so later checks kept calling the provider. It now closes it.
- **Committing a held binding restarted the reuse window.** The commit now keeps the time of the verification itself.

### Not fixed here (tracked)
- E.164 canonicalisation (trunk-zero variants are separate numbers), a global daily SMS cap, Twilio `verifySid` across instances, provider error mapping and packaging items, and the store adapter findings on #9.

## [0.3.2] - 2026-12-09 (pre-release)

### Security
- **The attempt limit could be exceeded with parallel `check` calls.** `check` read the verification, asked the provider, and only then saved the new attempt count. Overlapping calls all saw the same count: in a test with a provider that answers in 20 ms, 50 parallel wrong codes reached the provider 50 times instead of 5. This happens in a single process, not only across instances. Each `check` now claims its attempt with the store's atomic `incr` before asking the provider. Over the limit, the verification is closed with `TOO_MANY_ATTEMPTS`. Sequential behaviour is unchanged. Found by Grok's review of the roadmap (PR #8). Affects 0.3.1 and earlier.

## [0.3.1] - 2026-12-09 (pre-release)

### Fixed
- **Twilio: a trial-account refusal was reported as an authentication failure.** Twilio answers a send to an unverified number on a trial account with HTTP **403** and code `21608` (seen in a live test on 2026-12-09). The adapter treated every 403 as bad credentials. Now only a 401, code `20003`, or a 403 with no Twilio code is an authentication failure; `21608` maps to `INVALID_PHONE` with the trial-account explanation, and other coded 403s (for example `60410` Fraud Guard) are reported with Twilio's code. The mocks now use the real 403 shape.

### Documentation
- Both READMEs (repository root and the package README shown on npm) gain sections on why to use Continuity, every security measure grouped by threat, keeping SMS costs down with `reuse`, a comparison with a plain SMS code, and how to try or extend it, with a plain status note (pre-release, not audited; only Twilio Verify live-verified).

## [0.3.0] - 2026-12-09 (pre-release)

Fixes from the review of the Africa's Talking adapter (continuity PR #9), merged through continuity-verify PR #3.

### Breaking changes
1. **Send retries are narrowed: no duplicate SMS.** All four adapters (Africa's Talking, Twilio Verify, Vonage, Sinch) no longer retry a send after a timeout, a connection reset or an HTTP 5xx, since the vendor may already have sent the message. A send is retried only when it never reached the vendor (connection refused, host not found, DNS failure, network unreachable, connect timeout) or on HTTP 429. A caller that relied on the old retry now sees a `PROVIDER_ERROR` and can start again. Read-only calls (for example the Twilio service lookup) still retry transient failures; `check` calls are unchanged. The "never reached the vendor" test walks the whole error `cause` chain and every `AggregateError` entry, and any reset, timeout or unknown code anywhere in it counts as possibly sent.
2. **Africa's Talking needs a shared store in production.** `africastalking({ sandbox: false })` now throws `INVALID_CONFIG` unless `store` declares `persistent: true`, because a code kept in one process's memory can't be checked by another instance.
3. **Conformance kit is stricter.** `errors.server_error` and the new `errors.timeout` and `errors.connection_reset` checks now also require at most one send request. A custom provider that resends after a 5xx, a timeout or a reset fails the kit; scenarios you don't arrange are reported as skipped.

### Changed (compatible)
- **`webhookAuth.token` also accepts a list**, for rotation: `webhookAuth: { mode: "url_token", token: [newToken, oldToken] }`. A single string still works, so this is not breaking. Every token must be at least 16 characters; all are compared in constant time.
- Twilio `60212` and Sinch `42901` (per-number limits, HTTP 429) are final: mapped to `RATE_LIMITED` without a retry.

### Added
- **`redactWebhookUrl(url, { secrets? })`** makes a callback URL safe to log: it redacts every `token` query value (any letter case), the last path segment, every path segment, query value or fragment holding something token-like (a run of 16+ URL-safe characters) wherever it sits, any user name or password, and the given secrets wherever they appear.
- **Conformance kit:** new optional `arrange.timeout` and `arrange.connectionReset` scenarios.

### Known follow-up
- The pumping breaker counts only successful `sms_code` starts, so an ambiguous send failure (timeout, reset, 5xx) that did send an SMS is not counted.

## [0.2.0] - 2026-12-09 (pre-release)

The theme: **the provider is chosen by you**, with built-in defaults and room to extend.

### Added
- **Bring your own provider.** New guide [`docs/CUSTOM_PROVIDERS.md`](docs/CUSTOM_PROVIDERS.md) and a README section: the `Provider` interface, error mapping, a 40-line worked example (an in-house HTTP SMS gateway), how mixed `providers: [...]` are routed (by method, `prefixes`, then cheapest `cost`, ties to the first listed, no fail-over), and a plain statement that the router keeps every safety decision (method choice, holds, caps, no-downgrade) so a provider cannot bypass them. The README and guide examples are compiled and run by the test suite.
- **Provider conformance kit**, exported as `@promisechain/continuity/testing`: `runProviderConformance`, `assertProviderConformance`, `formatConformanceReport`. It checks the declared shape, the `start` result and a single send, that `check` accepts the right code and rejects wrong, missing, non-numeric and unknown-reference codes, that backend failures map to `ContinuityError` codes, that no secret or phone number leaks into an error message, and that final errors do not cause a duplicate send. CI runs it against the sandbox fake, Africa's Talking, Twilio, Vonage and Sinch (all mocked) and against the guide's worked example, and checks that it fails deliberately broken providers.
- **Twilio Verify adapter** (`twilioVerify(config)`), `fetch` only (no SDK): SMS codes through Verify v2 `Verifications`, checked with `VerificationCheck`; Twilio error codes mapped to `INVALID_PHONE` (including `21608` trial-unverified and `60200`), `RATE_LIMITED`, `TOO_MANY_ATTEMPTS` and `PROVIDER_ERROR`. Optional `verifySid`; without it the first `start` finds or creates a service by name. Helpers `findTwilioVerifyService`, `createTwilioVerifyService`, `ensureTwilioVerifyService`. **Live-verified once** (2026-12-08: one real SMS through a Twilio trial account, check returned `verified: true`); the rest is mock-tested.
- **Vonage Verify v2 adapter** (`vonageVerify(config)`), `fetch` only: one `sms` channel, Basic auth, RFC 7807 errors mapped to library errors. **Mock-tested only, not live-verified.**
- **Sinch Verification adapter, SMS** (`sinchVerification(config)`), `fetch` only: start and report-by-id, Basic auth, Sinch error codes mapped to library errors. **Mock-tested only, not live-verified.** Application-signed requests are not implemented.
- Not included in these adapters: the "reply NO" notice (the vendors send only their own template), SIM-swap lookup, callbacks, WhatsApp and voice channels.

### Changed
- Africa's Talking is now labelled in the docs and source as **mock-tested only, not live-verified**.
- Error messages built from a vendor's text (Twilio) now have phone-number-like digits removed.
- The READMEs no longer say "sandbox only": sandbox is the default, live mode exists, and each adapter's real status is stated.

### Not included
- **MessageBird / Bird.** MessageBird rebranded as Bird in February 2024. The old MessageBird Verify API (`rest.messagebird.com`) keeps working only for existing MessageBird accounts (Bird now calls that platform the "Connectivity Platform"); a new account at bird.com gets a different API (`api.bird.com`, `AccessKey` auth, workspace-scoped Verify, available to all workspaces since July 2026) with its own keys that do not work on the old API. Building the legacy adapter would only serve people who already have an old account, and the new Bird Verify is a separate adapter that needs its own live check, so neither is shipped now.

## [0.1.2] - 2026-12-08 (pre-release, sandbox only)

### Fixed
- A first verification that is itself held (for example a WhatsApp or SMS code with the 24 h weak-proof hold) now counts as the binding for later verifications of the same number in the same app. It is kept as a provisional binding until its hold clears or it is vetoed. Before, the binding was only stored when the hold cleared, so a new device or another account arriving during that hold got only `weak_first_proof` (24 h, `reduced`) instead of `new_binding` (72 h, `reversible_only`). The provisional binding never enables reuse or raises the no-downgrade floor, and a later held claim does not replace the first one.
- Docs (READMEs, `DESIGN.md`, `LIBRARY_API.md` §15) now say that "bound" includes a provisional binding.

## [0.1.1] - 2026-12-08 (pre-release, sandbox only)

### Fixed
- `Continuity.webhook` now accepts the optional `url` and `remoteIp` fields that the Africa's Talking adapter uses for callback authentication (`url_token` / IP allowlist). They are declared on `WebhookRequest`, so the README Africa's Talking example compiles without a cast.
- Both README quickstarts are copy-paste runnable: `accountSid`, `authToken` and `verifySid` are defined as placeholders, and `userTypedCode` is defined as the sandbox code `000000`.
- The relative `docs/LIBRARY_API.md` link in the package README (broken on the npm page) now uses the full GitHub URL.
- Added `keywords` to `package.json`.
- CHANGELOG: the Africa's Talking adapter and the router error-code change, both shipped in 0.1.0 on npm, moved from `[Unreleased]` into `[0.1.0]`.

## [0.1.0] - 2026-12-07 (pre-release, sandbox only)

### Added
- **Africa's Talking adapter** (`africastalking(config)`), the first real provider connection, using `fetch` only:
  - SMS codes through `POST /version1/messaging` (sandbox or production endpoint, chosen by the required `sandbox` flag); codes are generated by the adapter, stored only as a keyed hash and checked locally, one-time use.
  - "reply NO" notice sends.
  - Incoming SMS callbacks for reverse MO-SMS (with `shortCode`) and for "NO" replies.
  - Inbound voice callbacks for missed calls (with `voiceNumber`); `AFRICASTALKING_REJECT_CALL_XML` for the app's voice route.
  - Delivery reports, classified by `parseCallback` and available through `deliveryStatus` / `onDeliveryReport` (not a proof).
  - Callback authentication, since AT callbacks are unsigned: `webhookAuth` URL token or IP allowlist (or explicit `insecure_none`).
  - Retries with backoff for network errors, timeouts, HTTP 429 and 5xx; AT status codes mapped to `INVALID_PHONE`, `RATE_LIMITED` or `PROVIDER_ERROR`.
- Tests use a mocked `fetch` only; no real network calls or credentials.
- `Continuity` with `start`, `check`, `on`, `webhook` and sandbox helpers.
- First-proof ladder with SMS as the last resort; fake providers; magic sandbox numbers; test clock; in-memory store.
- Security defaults: SIM-swap lookup, weak-proof hold (24 h), epoch hold (72 h), `device_unknown` hold (24 h), damage caps, no-downgrade, pumping breaker, roaming rule, signup-only.
- Error model with stable codes, including `LOOKUP_UNAVAILABLE`.

### Changed
- The router now passes a `ContinuityError` thrown by a provider (for example `INVALID_PHONE` or `RATE_LIMITED`) through with its own code, instead of turning every provider failure into `PROVIDER_ERROR`.
- Published `@promisechain/continuity` v0.1.0 on npm (2026-12-08). Install with `npm install @promisechain/continuity`. Removed `"private": true` and added `repository`, `homepage`, `bugs` and `publishConfig.access: "public"` to `package.json`.

### Fixed
- A verification that brings no device key no longer erases the bound device key.
- `policy.simSwapLookup: "required"` is now enforced (previously ignored).
- Invalid policy values are rejected with `INVALID_CONFIG`. Hold durations (`holdHours`, `epochHoldHours`) must be greater than 0; `holdHours: 0` no longer switches the weak-proof hold off.

### Not included
- AT SIM-swap lookup (the synchronous Insights answer has no last-swap date).
