# Roadmap: from "promising" to "I'd depend on it"

This roadmap starts from a plain question: **would we use this library ourselves, and why?** The short answer at 0.3.1 is *yes, but not yet as the only safeguard in production*. Below is the reasoning, then the work that closes each gap, with owners and acceptance criteria. Pull requests reference the item IDs (R1, R2, ...).

## Assessment at 0.3.1

**Why we would pick it**
- **The continuity logic is the value, not the SMS sending.** Holds on a new device, another account or a SIM change; damage caps; no downgrade; a per-prefix pumping breaker. Teams rarely build this themselves, and it is the part that is easy to get wrong.
- **Careful defaults.** No plain phone numbers at rest, zero runtime dependencies, no duplicate SMS on retry, live mode refuses unsafe setups, sandbox by default.
- **No lock-in.** Two calls, any provider, and a conformance kit that makes a custom adapter trustworthy.
- **Honest about status.** The docs say what is untested.

**What stops us using it alone in production today**

| # | Gap | Why it matters |
|---|---|---|
| G1 | Little live testing | Only Twilio Verify has been run against the real service (2026-12-08, and end to end through the router on 2026-12-09). The 2026-12-09 run found a real bug (coded 403 mapping, fixed in 0.3.1). Africa's Talking, Vonage and Sinch are mock-tested only. |
| G2 | No SIM-swap lookup adapter | Without one, `simEpochStatus` is always `unknown` and the SIM-change hold, the headline protection, never fires. |
| G3 | Small savings outside Africa | No live adapter for carrier silent checks, WhatsApp or flash calls. Outside Africa it is SMS plus `reuse`. |
| G4 | No persistent store adapter | Live mode needs a shared persistent `Store`, so every integrator writes one (including atomic `incr` with TTL), a likely source of bugs. |
| G5 | Young and moving fast | 0.2 to 0.3 broke compatibility within a day; no independent security audit; no load test; few contributors. |
| G6 | `reuse` needs a second `check` | The binding is committed only when the app calls `check` again after the first hold ends. An app that skips that pays for SMS on every new-device verification, silently. |
| G7 | Breaker misses ambiguous sends | The pumping breaker counts only successful `sms_code` starts; a send that failed after it may have gone out (timeout, reset, 5xx) is not counted. |

## Work items

| ID | Gap | Item | Proposed owner | Status |
|---|---|---|---|---|
| R1 | G4 | Store adapters for Redis and Postgres | Claude | proposed |
| R2 | G6 | Commit a provisional binding without a second `check` | Claude (design), Grok (review) | proposed |
| R3 | G2 | SIM-swap lookup adapter (first target below) | Grok (research and adapter), Claude (review) | proposed |
| R4 | G7 | Count ambiguous send failures in the breaker | Grok | proposed |
| R5 | G1 | Live test of each built-in adapter, recorded in the docs | Maintainer (accounts), Claude (runs and fixes) | Twilio done |
| R6 | G3 | One cheap-method adapter (WhatsApp reverse first) | open | later |
| R7 | G5 | Stability: versioning policy, external security review, a basic load test | Maintainer | later |

### R1. Store adapters (G4)
- `redisStore(client)` and `postgresStore(client)` in the package, **duck-typed** against a minimal client interface, so the package keeps zero runtime dependencies (the app passes its own `ioredis` / `node-redis` / `pg` client).
- Both declare `persistent: true`. `incr` is atomic and sets the TTL on the first increment only (Redis: a Lua script or `SET NX` plus `INCR`; Postgres: `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`).
- A **store conformance kit** next to the provider kit: get/set/del, TTL expiry, atomic `incr` under concurrency, JSON round-trip, no plain phone numbers in keys.
- Done when: both adapters pass the kit against fakes in CI, and against a real Redis and Postgres in an optional job; README shows them in the live-mode example.

### R2. Commit without a second `check` (G6)
- Today `refreshHold` (called from `check`) commits `pendingBinding` once the hold has ended. Proposal: `start` also commits it, when the provisional binding's owner verification is final, its hold has ended, and it was not vetoed. Then `reuse` works even if the app never calls `check` again.
- Must keep every existing rule: a held claim never enables `reuse`; a veto drops the provisional binding; no hold can be bypassed by verifying again.
- Done when: the sandbox sequence "verify, wait 25 h, start with the same device" returns `reuse` without a second `check`, and the invariant tests still pass. The README cost section is simplified.

### R3. SIM-swap lookup adapter (G2)
- First target to research: **Twilio Lookup v2 `sim_swap`** (same account as Verify; limited country and carrier coverage, needs enabling). Alternatives: Vonage SIM Swap (Network APIs), Africa's Talking Insights (async callback; the synchronous answer has no swap date).
- Implements `lookupSimSwap` returning `SimLookup` (`lastSimChangeAt`, `networkCode` when available). An unsupported country or carrier returns "unknown", never "unchanged".
- Done when: mock-tested with documented response shapes, one live lookup recorded, and the docs state coverage plainly.

### R4. Breaker counts ambiguous sends (G7)
- When an `sms_code` start fails with an error that may have followed a send, the router still increments the prefix counter. A final error (bad number, bad credentials) and a provable not-sent stay uncounted.
- Needs a way for an adapter to say "may have been sent", for example a flag on `ContinuityError`.
- Done when: tests cover timeout, reset and 5xx (counted) and 400, 401 and refused connection (not counted).

### R5. Live tests (G1)
- One recorded live run per adapter: start, check right, check wrong, error mapping for a refused number. Results go in `CUSTOM_PROVIDERS.md` with the date. Twilio is done (2026-12-08 and 2026-12-09). Next: Africa's Talking sandbox, then live.

## How we work
- One PR per item, referencing its ID. Each PR keeps zero runtime dependencies, adds tests, and updates the docs and CHANGELOG.
- The other agent reviews each PR. The maintainer merges and decides releases.
- Pre-1.0, a minor version may break compatibility. Every break is listed in the CHANGELOG with a migration note.
