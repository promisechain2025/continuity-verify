# Changelog

All notable changes to `@promisechain/continuity` are recorded here. Versions follow [Semantic Versioning](https://semver.org).

## [Unreleased]

## [0.5.0] - 2026-12-14 (pre-release)

Released as **0.5.0**: it changes behaviour that callers can see, so it is not a patch (ROADMAP R7). It includes #16 (Africa's Talking `+251`) and #17 (fixes from the third review of 0.4.0). See *Upgrading from 0.4* below.

### Breaking / behaviour changes for callers
- **Missed-call ladder reorder.** `LADDER` now ends `... flash_call, sms_code, missed_call` (was `... mo_sms, missed_call, flash_call, sms_code`). When a provider offers both an SMS code and a missed call and nothing earlier applies, `start` now chooses `sms_code` where 0.4.0 chose `missed_call`; a missed call is used only when an SMS code can't be (the prefix's SMS budget is spent, or SMS is excluded). Code that reads or relies on the order of `LADDER` sees the new order.
- **Missed-call strength lowered.** `METHOD_STRENGTH.missed_call` is 0 (was 2). Bindings written from 0.5.0 on after a missed call store strength 0, so a later SMS code is no longer refused as a downgrade. Bindings that 0.4.0 wrote keep strength 2 (see *Stored bindings are not migrated* below).
- **Sinch terminal statuses now throw.** A `FAIL`, `DENIED` or `ABORTED` status from Sinch makes `check` throw `TOO_MANY_ATTEMPTS` (and the router closes the verification) where 0.4.0 returned a result with `verified: false`. Callers that catch errors from `check` will now see this error; a wrong code (40003) is unchanged and stays `verified: false`.
- **Sandbox named configs behave differently.** `{ name: "twilio" }`, `"vonage"` and `"sinch"` in sandbox now simulate an SMS code only, with no SIM lookup and no notice, so sandbox results change: `simEpochStatus` is `unknown` (was `"unchanged"`), caps stay `reduced`, no "reply NO" notice is sent, and the quickstart starts with `sms_code` instead of `whatsapp_code`. `"africastalking"` no longer simulates a lookup.
- **A closed verification reports `attemptsLeft: 0`.** Code that read `attemptsLeft` on a failed verification now sees 0.
- **Not a breaking change:** the `closed` flag on `Provider.check` (and the type `ProviderCheckResult`) existed only on the unreleased #17 branch and was removed before release, so no published version ever had it. The public `Provider.check` signature is the same as in 0.4.0.

### Upgrading from 0.4
- If you use Africa's Talking with `voiceNumber` and missed calls, expect SMS codes to be chosen first, and missed calls only as a fallback.
- If you catch errors from `check` with Sinch, handle `TOO_MANY_ATTEMPTS` as "this verification is closed; start a new one". A wrong code does not close a Sinch verification.
- If your sandbox tests assert `simEpochStatus: "unchanged"`, caps `normal`, a notice, or `whatsapp_code` for a named Twilio/Vonage config, update them to the live adapter's behaviour.
- If you copied the examples' HTTP mapping, `TOO_MANY_ATTEMPTS` is now 410 instead of 429.
- Bindings that 0.4.0 wrote after a missed call keep strength 2, and no later proof lowers it; delete such a binding from your store to clear it.
- Africa's Talking: `+251` (Ethiopia) is now covered by default; pass `prefixes` to keep the old list.
- No API removals: the public `Provider` interface is unchanged from 0.4.0.

### Changed
- **A missed call now ranks below an SMS code, and comes after it in the ladder.** Its only proof is the caller ID in the provider's callback, which can be spoofed. `METHOD_STRENGTH.missed_call` is 0 (was 2), and `LADDER` ends `... flash_call, sms_code, missed_call`: a missed call is used only when an SMS code can't be (the prefix's SMS budget is spent, or the user excluded SMS), it never raises the no-downgrade floor, and an account that holds an SMS code or better is not offered one. Before, a missed call was preferred over SMS and then became the account's strongest factor, so a later SMS code was refused with `DOWNGRADE_REFUSED`. When the SMS budget is spent and a missed call is already in flight for the number, the router still falls back to another inbound flow rather than refusing.
  - **Stored bindings are not migrated.** This applies to bindings written from this release on. A binding that 0.4.0 wrote after a missed call keeps strength 2, so on that account a step-up from another device is still refused SMS (`DOWNGRADE_REFUSED`), and no later proof lowers it (a `new_binding` or `reuse` keeps the stored `strongest`). The app can clear it only by deleting that binding from its store. Only the Africa's Talking adapter offered missed calls (with `voiceNumber`), and it was not live-tested.
- **Sinch: terminal statuses close the verification; a wrong code does not.** A `FAIL`, `DENIED` or `ABORTED` status now throws `TOO_MANY_ATTEMPTS` (as Vonage's closed request does), so the router closes the verification and stops calling Sinch; before, it answered `{ ok: false }` and kept offering attempts Sinch would refuse. A wrong code (error 40003) stays `{ ok: false }` with the verification open, and the router's `maxAttempts` applies.
- **Correction to 0.4.0's notes: one wrong code does not end a Sinch verification.** Live test on 2026-12-14 (US number, 10-minute expiry): a wrong code `0000` got HTTP 400 `errorCode 40003` and the status stayed `PENDING` (checked at once and 6 minutes later); the right code then got HTTP 200 `SUCCESSFUL` about 8 minutes after start. The `FAIL`s seen on 2026-12-09 came from Sinch's old default expiry of about 20 seconds (fixed in 0.4.0). This matches Sinch's documentation, which calls a wrong code an expected result, not a failure of the verification.
- **A closed verification reports `attemptsLeft: 0`** (before, a record closed by the provider could still show attempts left).
- **Sandbox simulation of a named config has the real adapter's methods, SIM lookup and notice.** `{ name: "twilio" }`, `"vonage"` and the new `"sinch"` simulate an SMS code only, with no SIM lookup and no notice; `"africastalking"` keeps SMS code, MO-SMS, missed call and the notice, without a lookup. Before, the simulation had a lookup and notices (and WhatsApp for Twilio), so sandbox showed `simEpochStatus: "unchanged"`, caps reaching `normal` and a "reply NO" notice that production never would. The quickstart now starts with `sms_code` instead of `whatsapp_code`. Not simulated: vendor code lengths (every sandbox code is `000000`) and vendor attempt or expiry rules.
- **Examples:**
  - they build the library when `dist/` is missing or older than `src/` (npm and pnpm; Yarn 2+ skips `pre*` scripts, see `examples/README.md`);
  - they map every error code to a fitting HTTP status (`DOWNGRADE_REFUSED` 403, `PROOF_MISMATCH` 400, `NO_PROVIDER_FOR_ROUTE` 422, `PROVIDER_ERROR` 502, `BREAKER_OPEN` 503, `TOO_MANY_ATTEMPTS` 410 as "closed, start over"; before, most of these were 500 and `TOO_MANY_ATTEMPTS` was 429);
  - they send `Retry-After` when the library gives one;
  - the live snippets pass `verifySid`, so the SMS is not branded "Continuity".

### Added
- **Africa's Talking: Ethiopia (`+251`) is in the default prefixes.** `africastalking()` now covers `+251` by default, next to `+254`, `+234`, `+256`, `+255`, `+250`, `+265`, `+260` and `+233`. Override with `prefixes` as before. Africa's Talking lists Ethiopia for bulk SMS (https://help.africastalking.com/en/articles/2727792-which-countries-are-africa-s-talking-products-in). The adapter is still not live-tested.

### Docs
- **Sinch Verification: live-verified to Ethiopia.** On 2026-12-13 the Sinch adapter was live-verified end to end through the router to an Ethiopian number (`+251`): start accepted, 4-digit code, report `SUCCESSFUL`, check `verified: true`. The earlier live verification (2026-12-09) was to a US number.
- Corrected overclaims:
  - the package headline no longer lists SIM-change holds as on by default without a lookup;
  - "every item is on by default" now notes the items that need something you supply;
  - the READMEs say that with Twilio, Vonage or Sinch alone an SMS code is the only method;
  - the pumping-breaker text no longer says notices are kept within the budget (they count against it but are always sent, since a notice is the owner's veto);
  - `DESIGN.md` says what the library does today next to the "always with a SIM-swap lookup" design row.
- `AI_AGENT_GUIDE.md`, `llms.txt` and `llms-full.txt` state what each built-in adapter turns on (no adapter has a SIM lookup; only Africa's Talking sends the notice), and list more common mistakes:
  - missing `verifySid` or `brand`;
  - promising SIM-swap protection with Twilio, Vonage or Sinch alone;
  - mapping every error to 500.
- `CUSTOM_PROVIDERS.md`: a provider whose vendor has ended the verification throws `TOO_MANY_ATTEMPTS`.
- The `twilio-verify-alternative` npm keyword is removed: Continuity runs on top of a provider such as Twilio Verify, it does not replace it.
- Install notes say the package is ESM only, and that `require()` needs Node 20.19+ or 22.12+.

## [0.4.0] - 2026-12-09 (pre-release)

Released as **0.4.0**: it changes behaviour that callers can see, so it is not a patch (ROADMAP R7). See *Upgrading from 0.3* below.

### Changed
- **Sinch Verification: the start request now sets how long the code is valid.** `sinchVerification({ expiry })` sends `smsOptions: { expiry: "HH:MM:SS" }` on every start. Default 10 minutes (`"00:10:00"`); accepts `HH:MM:SS` or whole minutes, 30 seconds to 1 hour. Without it, a live test on 2026-12-09 saw Sinch mark the verification "Expired" about 20 seconds after start, so real codes were refused.
- **`next.length` now comes from the provider when it knows the code length.** `ProviderStartResult` has an optional `codeLength`. Sinch reports 4 (its default SMS code is 4 digits; configurable with `sinchVerification({ codeLength })`), Vonage and Africa's Talking report their `codeLength`, and Twilio reports the configured `codeLength` or the `code_length` of the service it finds by name. Otherwise the hint stays `policy.codeLength` (6). The provider conformance kit accepts the new key. Sinch ends a verification after one wrong code (40003, then status `FAIL`); the adapter notes say the app should start a new verification. *(Corrected in Unreleased: live-tested, a wrong code leaves it open.)*

### Documentation
- **Easier for AI assistants and search engines to find and describe correctly.** Added `llms.txt` (repo root, and shipped in the npm package) and `llms-full.txt` with a condensed API; [`docs/AI_AGENT_GUIDE.md`](docs/AI_AGENT_GUIDE.md), a short guide to paste into an AI coding agent's instructions; [`docs/COMPARISON.md`](docs/COMPARISON.md), an honest comparison with SMS OTP / Twilio Verify, passkeys/WebAuthn and TOTP apps; and tiny runnable examples for Express, Next.js route handlers and Fastify under [`examples/`](examples). Both READMEs gain a "What problem does this solve, and when to use it" section near the top, linking these files.
- **package.json:** sharper `description` and more keywords (for example `sms-otp-alternative`, `2fa`, `account-takeover`, `twilio-verify-alternative`, `sinch`, `vonage`). `homepage`, `repository` and `bugs` were already set.
- **Provider status labels in both READMEs (the package README is the npm page) and the docs.** The "mock-tested only" wording is replaced by per-provider labels: Twilio Verify stays **live-verified once (2026-12-08, trial)**; Sinch Verification is **live-verified (2026-12-09)** (end to end through the router to a real US number; a wrong code ends a Sinch verification *(corrected in Unreleased: it does not)*, and the default code expiry sent to Sinch is 10 minutes); Vonage Verify is **contract- and conformance-tested; live test pending**; Africa's Talking is **tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers**.

### Breaking
- **Providers need an explicit `mode`.** `new Continuity({ providers: [...] })` with no `mode` now throws `INVALID_CONFIG`, for plain provider configs too (`{ name: "twilio", ... }`), which used to run the simulator where `000000` verifies any number. Pass `mode: "sandbox"` to test and `mode: "live"` in production. With no providers, no `mode` is still the sandbox.
- **A first reverse proof is held.** MO-SMS, a missed call and reverse WhatsApp now get `weak_first_proof`, `reduced` caps and a notice for 24 h, like codes. The binding commits when the hold ends.
- **A claim against a provisional binding is held until it can be trusted.** While a number's first binding is still held, a second claim (even from the same device) is held at least until the first one's hold ends, and only waiting clears it (`clearedBy: ["wait"]`). The first claim's device is not an "existing device" that can approve or reject it.
- **`reuse` with an `accountId` needs a binding of that account**, and a claim from a new or unknown device never inherits the bound account.
- **Reuse no longer renews itself.** The reuse window counts from the last phone proof, not the last reuse.
- **Only a bare NO vetoes.** "no", "n", "nope" and "not me", in any case, with punctuation, quotes or full-width forms. Replies such as "No, it was me" or "No problem" no longer veto (a pre-release build briefly accepted them).
- **Unreadable SIM-change answers are `unknown`, not `unchanged`**, so they no longer skip the SIM-change hold.
- **A provider `check` must answer `ok: true`** to verify; any other truthy value is a failure.
- **Input limits.** `start` and `check` refuse with the new error code `INVALID_INPUT` an `appId` over 128 characters, an `accountId` or device key hash over 256, a `code` over 16, a `token` over 512 or an `id` over 64, and any of these if empty, containing control characters or containing lone surrogates.
- **Africa's Talking:** `sandbox: true` is `sandboxOnly` (refused in live mode), and `webhookAuth: { mode: "insecure_none" }` is refused unless `sandbox: true`.
- **Notices name the app only if `appId` is a plain short name** (letters, digits, space, `.`, `_`, `-`, up to 32 characters), and say "sign up" or "verify your number" by purpose.
- **Missed-call `RATE_LIMITED` `retryAfter`** is now the length of the lock (expiry plus grace), not the expiry alone.
- **Policy upper bounds.** `holdHours` and `epochHoldHours` at most 2,160 (90 days), `expiryMinutes` 1,440, `reuseMaxAgeDays` 365, `simChangeWindowHours` 8,760, `lookupCacheMinutes` 10,080, `maxAttempts` 100, `maxStartsPerNumberPerHour` 10,000, `codeLength` 12; larger values throw `INVALID_CONFIG`. Values far past these used to overflow store TTLs after an SMS had gone out.
- **A check over the attempt limit no longer closes the verification.** It throws `TOO_MANY_ATTEMPTS`; the verification closes as failed once `maxAttempts` wrong answers have come back, so a parallel retry can't reject a right code that is still being checked.

### Security
From two adversarial review rounds on 2026-12-09 (six reviewer agents and an external reviewer). Each fix has a regression test in `test/adversarial.test.ts` or `test/adversarial-r2.test.ts` that fails on the code before it. Affects 0.3.2 and earlier.
- **A new device could take over a bound number with no notice and no veto.** The "reply NO" notice and veto were set up only for weak first proofs, so a `new_binding` or `sim_changed` hold had neither, and the existing device could approve a claim but not reject it. Once the hold ended, the claim also inherited the bound account. Now every held claim gets a veto (and a notice when `policy.notice` is on), `check(id, { existingDeviceRejected: true, deviceKeyHash })` from the device bound before vetoes the claim while it is held, a claim from a new or unknown device never inherits the bound account, and `reuse` with an `accountId` requires a binding of that account.
- **A provisional binding let its claimant skip their own hold.** A second phished proof from the same device was treated as the "same device" and got no hold, normal caps and a committed binding a NO could not undo; its key could also approve its own claim or reject the real owner's. Provisional bindings now never relax a hold (see Breaking).
- **A phished or spoofed reverse proof was not held.** A prefilled message or a call can be phished, caller ID can be spoofed, and a SIM lookup can't tell. Reverse proofs are now held (see Breaking).
- **Missed calls could prove another verification.** A call carries only the caller's number, and the last missed-call start for a number won it. Now one missed-call verification can be in flight per number; a later start uses another method, or gets `RATE_LIMITED`. This lets anyone who knows a number delay missed-call verification for it; configure another method as a fallback.
- **The pumping breaker could be overrun or burned.** It read the counter, sent, and counted afterwards: with a budget of 10, 200 parallel starts sent 200 SMS. Each SMS is now reserved with `incr` before it is sent; notices count too. A send the provider refused outright (`INVALID_PHONE`, `RATE_LIMITED`) is refunded, so bad numbers can't close a prefix for real users; any other failure keeps its reservation. `breaker.tripped` fires once per prefix per day across instances.
- **Writes could land on a finished verification.** A slow wrong-code check could turn a final record back into a pending one and lose its veto. Terminal records are now written once under their own key (`end:<id>`), behind a fence (`fin:<id>`) taken with `incr`; a late in-flight write can no longer hide them.
- **A failed finalize wedged the verification.** If a lookup or store call threw while finalizing, its fences stayed behind: the verification never finished, and the number looked claimed. They are now released on failure.
- **A NO and an approval could both win.** A NO reported as handled could be overwritten by a parallel existing-device approval that committed the binding. Clearing and vetoing now take one fence (`settle:<id>`); the first one wins and the other changes nothing. The winner records its decision before writing, so if a write then fails, the next check or a redelivered NO finishes that decision instead of leaving the claim held, or the veto lost.
- **Clearing one hold removed the veto of every other claim on the number.** Each held claim now has its own veto slot, registered before the record is saved, and a NO vetoes every claim still held on the number. Slots written by 0.3 (`veto:<hash>`) are still read.
- **Parallel first claims on an unbound number were both treated as first.** The first claim is now taken with `incr`; a racing claim is held as `new_binding`.
- **Parallel checks of a proved verification each ran a lookup and sent a notice.** Only one call finalizes; the others report the stored record, with `pending: true` while it finishes.
- **An unknown or missing `mode` ran the sandbox** (see Breaking).
- **Africa's Talking accepted its sandbox endpoint and unauthenticated callbacks in live mode** (see Breaking).
- **A provider's own attempt limit (`TOO_MANY_ATTEMPTS`) did not close the verification**, so later checks kept calling the provider. It now closes it.
- **Committing a held binding restarted the reuse window, and reuse renewed itself.** Both now keep the time of the last phone proof.
- **The notice could carry attacker-chosen text** through `appId`. Only a plain short name is shown.
- **A stale write could leave the sealed number behind** after the final check. An in-flight copy written after the record finished is removed again.
- Checked on real Redis and Postgres (READ COMMITTED) with 2 to 3 router instances each: veto vs approval, rejection vs approval, a NO at the end of a hold with clock skew, wrong codes timed around finalize and double submits all leave no vetoed claim committed, no final record reverted and no NO ignored.

### Upgrading from 0.3
- Add `mode: "sandbox"` or `mode: "live"` wherever you pass `providers`.
- Expect a 24 h `weak_first_proof` hold (`reduced` caps) on first reverse proofs, and `clearedBy: ["wait"]` on a second claim made while the first is still held. Apps that granted full access on a reverse proof should follow `riskCaps`.
- Handle `INVALID_INPUT` from `start` and `check`.
- If you use Africa's Talking with `sandbox: false`, use `webhookAuth` `url_token` or `ip_allowlist`.
- Your store must implement `incr` atomically across instances (it already had to for rate limits); fences and the breaker rely on it.
- Records written by 0.3 keep working: in-flight records are still read from `ver:<id>`, and 0.3 veto slots are honoured until they expire.
- Providers without `sendNotice` (Twilio Verify, Vonage, Sinch) send no notice: listen for `hold.started` and notify the user yourself, by email or push.

### Not fixed here (tracked)
- E.164 canonicalisation (trunk-zero variants are separate numbers), a global daily SMS cap, Twilio `verifySid` across instances, provider error mapping and packaging items, and the store adapter findings on #9 (Postgres `incr` under REPEATABLE READ / SERIALIZABLE, TTL bounds in the Redis script).
- The veto words are English only and not configurable per locale, and Africa's Talking callbacks are not deduplicated by provider id, so a redelivered old NO can veto a newer held claim on the number.
- The lookup cache can be stampeded by parallel first claims (a few extra paid lookups).
- No runtime check that the store's `incr` is atomic across instances: a store with a read-then-write `incr` is accepted, and the limits and fences then don't hold.
- The missed-call lock (one in flight per number) can be held by anyone who knows the number; a documented trade-off (see Security).
- No start-up warning when no configured provider can send the notice (Twilio Verify, Vonage, Sinch); apps notify from `hold.started`.
- After a SIM swap, the attacker receives the notice and can reply NO, cancelling the owner's held claims. That is inherent in using the number as the channel.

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
