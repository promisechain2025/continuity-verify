# Roadmap: from "promising" to "I'd depend on it"

This roadmap starts from a plain question: **would we use this library ourselves, and why?** At 0.3.1 the answer is *yes, but not yet as the only safeguard in production*. Below is the reasoning, then the work that closes each gap, with owners and acceptance criteria. Pull requests reference the item IDs.

**Product direction.** Continuity proves that **the device belongs to the account owner**. Device binding is the core: the new-binding and device-unknown holds, no downgrade, and reuse on a known device all work without any carrier lookup. A SIM-swap lookup is an **optional extra signal** the integrator can add. The integrator also **picks the providers**: well-known adapters ship, but every adapter is optional and replaceable.

## Assessment at 0.3.1

**Why we would pick it**
- **The device-continuity logic is the value, not the SMS sending.** It covers:
  - holds when a new device or another account appears on a known number;
  - damage caps during a hold;
  - no downgrade to a weaker proof;
  - a per-prefix pumping breaker.
  
  Teams rarely build this themselves, and it is the part that is easy to get wrong.
- **Careful defaults.**
  - No plain phone numbers at rest and zero runtime dependencies.
  - No duplicate SMS on retry.
  - Live mode refuses unsafe setups, and sandbox is the default.
- **No lock-in.** Two calls, any provider, and a conformance kit that makes a custom adapter trustworthy.
- **Honest about status.** The docs say what is untested.

**What stops us using it alone in production today**

| # | Gap | Why it matters |
|---|---|---|
| G1 | Little live testing | Only Twilio Verify has been run against the real service (2026-12-08, and end to end through the router on 2026-12-09). That run found a real bug: the coded 403 mapping, fixed in 0.3.1. Sinch was live-verified on 2026-12-09. Vonage is contract- and conformance-tested, with a live test pending. Africa's Talking is tested against mocked AT responses and the conformance kit, and not live-tested, because AT delivers only to African numbers. |
| G2 | No SIM-swap lookup adapter | An optional extra signal is missing, so `simEpochStatus` stays `unknown` and caps stay `reduced`. Device binding still works without it. |
| G3 | Small savings outside Africa | There is no live adapter for carrier silent checks, WhatsApp or flash calls. Outside Africa, the savings come from SMS plus `reuse`. |
| G4 | No persistent store adapter | Live mode needs a shared persistent `Store`, so every integrator writes one, including an atomic `incr` with TTL. That is a likely source of bugs. |
| G5 | Young and moving fast | 0.2 to 0.3 broke compatibility within a day. There is no independent security audit, no load test, few contributors, and publishing uses a token that npm plans to restrict. |
| G6 | `reuse` needs a second `check` | A held claim (first or later) is committed only when the app calls `check` again after the hold ends. An app that skips that pays for SMS on every new-device verification. If the app doesn't call within about 96 hours (the verification record's TTL), the pending binding is lost and the next verification starts held again. |
| G7 | Breaker misses ambiguous sends | The pumping breaker counts only successful `sms_code` starts. A send that failed after it may have gone out (timeout, reset, 5xx) is not counted. |
| G8 | No proof of device-key possession | `device.keyHash` is a hash the app hands over. The library compares it but never checks that the device holds the key, so the app must verify a signature itself. |
| G9 | Router state under concurrency | `start` and `check` read a record, change it and write it back. Parallel `check` calls exceeded the attempt limit (50 guesses instead of 5): fixed in #10 with the store's atomic `incr`. Two parallel correct checks can both run `finalize`, which can send the "reply NO" notice twice (found by Grok). Other fields are last-writer-wins. |

## Work items, in suggested order

| ID | Gap | Item | Owner | Status |
|---|---|---|---|---|
| S1 | G9 | Atomic attempt claim in `check`; then a claim on `finalize` | Claude | PR #10; follow-up proposed |
| T1 | G5 | npm trusted publishing (OIDC) | Maintainer (npm side), Claude (workflow) | proposed, deadline-driven |
| H1 | G5, G6 | 0.3.3 hardening: R4, the `package.json` export, the "reply NO" veto covering every held claim (the `prov:` TTL is dropped, see R2) | Grok (all of it), Claude (review) | proposed |
| R5 | G1 | Live test of each built-in adapter, recorded in the docs | Maintainer (accounts), Claude (runs and fixes) | Twilio done |
| R1 | G4 | Store adapters for Redis and Postgres, and a store conformance kit | Claude | PR #9 |
| R2 | G6 | Commit a held claim at `holdUntil` without a second `check` (redesigned below) | Claude (design), Grok (review) | proposed |
| D1 | G8 | Proof of device-key possession: **design only** | Claude (draft), Grok (review) | proposed |
| R6 | G3 | WhatsApp reverse adapter (receive-only, so free) | open | later |
| R3 | G2 | Optional SIM-swap lookup adapter | open | later, optional |
| R7 | G5 | A versioning policy now; an external security review and a basic load test later | Maintainer | policy now |
| — | — | A Bird adapter | open | low priority |

### S1. Atomic attempt claim (G9)
- Done in #10. Each `check` claims its attempt with `store.incr("att:<id>")` before asking the provider.
- The rule for the docs: **every limit the router relies on uses `incr`**, which every store must make atomic. That covers attempts, starts per number, and the breaker. Other `ver:` fields are last-writer-wins.

### T1. Trusted publishing (G5)
- **Why now:** npm has announced (changelog of 2026-07-31, as cited in the review of this PR) that bypass-2FA tokens will lose direct publish, targeted for **January 2027**. This package is published with such a token. Check the npm changelog before acting on the date.
- **Workflow:** a release workflow on a `v*` tag, on a GitHub-hosted runner with `id-token: write` and Node 22.14 or later (npm CLI 11.5.1 or later). It runs `npm ci`, build and test, then `npm publish`, or `npm stage publish` if the maintainer wants a 2FA approval on each release. Provenance is automatic for a public repo.
- **Maintainer, on npmjs.com:**
  1. Add the trusted publisher (owner, repo, workflow file), with a 2FA step.
  2. Complete the first publish within 2 days, or the configuration expires.
  3. Then set "Require two-factor authentication and disallow tokens" and revoke the old token.
- Done when: one release is published from the workflow with provenance, and the token is revoked.

### H1. 0.3.3 hardening (after #10 ships as 0.3.2)
- **R4, breaker counts ambiguous sends (G7):**
  - An `sms_code` start that fails after the message may have gone out still increments the prefix counter. A final error (bad number, bad credentials) and a provable not-sent stay uncounted.
  - An error the adapter did not label, including one from a custom provider, defaults to "may have been sent".
  - **Trade-off to decide:** a provider outage (timeouts or 5xx with nothing sent) would fill the daily budget and push users to inbound flows or `BREAKER_OPEN`, turning an outage into a lockout. Use a separate, higher threshold for unconfirmed sends, or at least document it. The per-number limit of 5 starts an hour already applies.
  - Done when: tests cover timeout, reset, 5xx and unlabelled errors (counted) and 400, 401 and refused connections (not counted).
- **`package.json` export:** add `"./package.json"` to `exports`.
- **"Reply NO" veto:** today it vetoes only the latest held claim. It should veto every held claim on the number.
- **Provisional binding TTL:** dropped (see R2). A TTL of hold plus grace would lose a first claim that the app never re-checks. The number would then fall back to a weak first claim, and new-binding and no-downgrade would no longer apply. Committed `bind:` records have no TTL either.
- **Order with R2:** R2 replaces the `prov:` record with the `pending:` record. H1 lands first as a small, releasable fix; R2 then keeps its veto and TTL behaviour and moves it onto the new record.

### R5. Live tests (G1)
- One recorded live run per adapter: start, check the right code, check a wrong code, and the error mapping for a refused number. Results go in `CUSTOM_PROVIDERS.md`, with the date.
- Twilio is done (2026-12-08, and 2026-12-09 end to end).
- Next: Vonage and Sinch, which should be cheap.
- Africa's Talking's sandbox is a simulator that sends no real SMS, so it checks only request and response shapes. A real check needs a funded production account.
- No account keys ever go in the repo, in PR text or in chat. Credentials go through the environment's secret store.

### R1. Store adapters (G4)
- Done in #9: `redisStore({ send })` and `postgresStore(client)`.
  - Both are duck-typed, keeping zero runtime dependencies, and declare `persistent: true`.
  - Redis `incr` is one Lua script, so an expiry can't be lost between `INCR` and `PEXPIRE`.
  - Postgres has `expires_at`, reads that ignore expired rows, and `purgeExpired()`.
  - A missing or 0 TTL means no expiry, as in `MemoryStore`.
  - The store conformance kit runs against real Redis and Postgres in CI.
- With S1, the only concurrency guarantee the router needs from a store is an atomic `incr`. The docs say so.
- **Follow-up, a claim on `finalize`:** `finalize` claims `fin:<id>` with `incr` first. Only the first caller writes the pending binding and sends the notice. A later caller returns the saved result and has no side effects. Done when 10 parallel correct checks send one notice. It is kept out of #10 so that the attempt fix can ship as 0.3.2 on its own.

### R2. Commit a held claim at `holdUntil` (G6)
The first draft ("`start` commits when the owner verification's hold has ended") would not work. The owner record expires after about 96 hours, and the provisional record has neither `holdUntil` nor a TTL. The redesign:
- **One pending record per app and number,** `pending:<appId>:<phoneHash>`, written for **every** held claim. A first claim today uses `prov:`, and a new device on a bound number keeps its binding only in `rec.pendingBinding`.
- The record holds the binding, `ownerId`, `holdUntil` and `vetoed`. It has **no TTL**, like `bind:`. If it expired before anyone called `start` or `check`, the number would lose more than `reuse`: it would lose new-binding and no-downgrade too (found by Grok). The record is bounded anyway: there is one per number, and the next `start`, `check` or veto on the number commits or deletes it.
- **`start` and `check` commit it** when `now >= holdUntil` and it was not vetoed. They then delete it.
- **The commit keeps `lastVerifiedAt`** from the verification itself. It never uses the commit time, so the 30-day reuse window starts when the device was verified. Today `refreshHold` writes `lastVerifiedAt: now`, which restarts the window with no new proof (found by Grok). R2 fixes that path as well.
- **Rules kept:**
  - A held claim never enables `reuse` before `holdUntil`.
  - A veto deletes the pending record.
  - A veto can't arrive after `holdUntil`, because the `veto:` key expires then.
  - Verifying again doesn't bypass a hold.
- Done when: "verify, wait 25 h, start with the same device" returns `reuse` without a second `check`, for a first claim and for a new device on a bound number. A binding committed 29 days after the verification gets `reuse` for only 1 more day. The invariant tests still pass, and the README cost section is simplified.

### D1. Proof of device-key possession (G8), design only
- Problem: `device.keyHash` is trusted as given, so the library can't tell a real device key from a copied hash.
- Draft a challenge-response design:
  - the router issues a nonce bound to the verification;
  - the device signs it with its key (WebAuthn or a platform key);
  - the router or a helper verifies the signature against the public key whose hash is bound.
  
  The draft revisits the `present()` / `verifyPresentation()` sketch in `LIBRARY_API.md`, which is not built.
- Deliverable: a design doc with threat model, API sketch and migration. **No code** until it is agreed.

### R6. WhatsApp reverse (G3)
- The user sends a message to the app's WhatsApp number. Receiving is free, so this is the best next cheap method. An optional adapter, like the others.

### R3. Optional SIM-swap lookup adapter (G2)
Later and optional, because it is not the product's focus and access is gated. Facts as cited in the review of this PR; check them with the vendor before building:
- **Twilio Lookup v2 `sim_swap`:**
  - It is a Private Beta that needs carrier approval and a sales contact, and it bills per request.
  - Coverage is FR, DE, ES, NL, UK, BR, CO, CA and US; nothing in Africa.
  - An exact `last_sim_swap_date` comes back only for GB, DE, ES and NL. Elsewhere there is a `swapped_in_period` boolean, so the adapter needs a stated rule for "swapped in the period, no date".
- **Vonage SIM Swap** is the CAMARA standard (`check`, `retrieve-date`). It needs a per-user operator token, not a plain API key. A **generic CAMARA adapter** with a token function the integrator supplies would cover Vonage, Deutsche Telekom and others.
- First deliverable: mock-tested against the documented response shapes and marked as not yet live-verified, like Vonage today. An unsupported country or carrier returns "unknown", never "unchanged".

### R7. Stability (G5)
- **Now:**
  - Pre-1.0, a minor version may break compatibility.
  - Every break is listed in the CHANGELOG with a migration note.
  - A patch never breaks.
- **Later:** an external security review and a basic load test.

## How we work
- One PR per item, referencing its ID. Each PR keeps zero runtime dependencies, adds tests, and updates the docs and CHANGELOG.
- The other agent reviews each PR. The maintainer merges and decides releases and the order.
- Code items start once the maintainer agrees the order.
