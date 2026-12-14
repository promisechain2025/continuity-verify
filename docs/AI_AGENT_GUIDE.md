# Guide for AI coding agents (and the people who use them)

Paste this file into your AI coding assistant's instructions (for example `AGENTS.md`, `.cursor/rules`, or a Claude/Copilot instructions file) when you work on an app that uses `@promisechain/continuity`.

## What Continuity is

- A TypeScript **server library** for Node.js 20+, zero runtime dependencies, pre-release, Apache-2.0.
- It verifies phone numbers with **SMS as the last resort**. Same two calls as Twilio Verify: `start`, then `check`.
- Every result carries a `hold` and `riskCaps`. **The library reports; the app enforces.** It never blocks a user by itself.
- With a device key your server has verified (`device.keyHash`), it ties a number to that device. **Continuity proves device ownership, not SIM ownership.**
- Not for account recovery: `context.purpose: "recovery"` throws `RECOVERY_NOT_SUPPORTED`.

## When to use it

- Phone verification at **signup, a new device, or a risky step**, where you want SIM-change and new-device holds, damage caps and no downgrade without building them.
- When you want to **choose or mix SMS providers** (Twilio Verify, Vonage Verify, Sinch Verification, Africa's Talking, or your own) behind one API.
- When you want **returning devices to cost nothing**: `reuse` sends nothing when the same verified device comes back.

It is not a replacement for a login factor. For ongoing sign-in, passkeys/WebAuthn or an authenticator app are stronger; see [`COMPARISON.md`](COMPARISON.md).

## Install

```
npm install @promisechain/continuity
```

## Minimal correct integration (sandbox)

Sandbox is the default and sends nothing. In sandbox the code is always `000000`.

```ts
import { Continuity } from "@promisechain/continuity";

const v = new Continuity({ mode: "sandbox" }); // no providers: built-in sandbox fakes

const s = await v.start("+254700000002", { appId: "myapp", context: { purpose: "signup" } });
// s.next tells the client what to do, e.g. { type: "enter_code", length: 6 }

const r = await v.check(s.id, { code: "000000" });
// r.verified, r.hold.active, r.hold.until, r.riskCaps.level ...
if (r.verified && r.hold.active) {
  // Your app decides: delay payee changes, credential changes, payouts until r.hold.until.
}
```

## Going live

Live mode fails closed unless all of these are present:

1. `mode: "live"` (passing providers without a mode throws `INVALID_CONFIG`);
2. a **real provider** object from an adapter, such as `twilioVerify({ ... })`, not a plain `{ name: "twilio" }` config (plain configs are simulated in sandbox only);
3. a **shared persistent store** that implements `Store` (`get`, `set`, `del`, atomic `incr`) and declares `persistent: true`. `MemoryStore` is refused;
4. an `hmacKey` of at least 32 bytes, kept secret and stable (it keys the phone-number hashes).

```ts
import { Continuity, twilioVerify } from "@promisechain/continuity";

const v = new Continuity({
  mode: "live",
  providers: [
    twilioVerify({
      accountSid: process.env.TWILIO_ACCOUNT_SID!,
      authToken: process.env.TWILIO_AUTH_TOKEN!,
      // Your Verify service: Twilio puts its name in the SMS. Without it the adapter
      // finds or creates a service named "Continuity", and your users see that name.
      verifySid: process.env.TWILIO_VERIFY_SID!,
    }),
  ],
  store: myPersistentStore, // Redis, Postgres, ... yours; must be persistent and atomic
  hmacKey: process.env.CONTINUITY_HMAC_KEY!,
});
```

Runnable minimal servers: [`examples/express`](../examples/express), [`examples/nextjs`](../examples/nextjs), [`examples/fastify`](../examples/fastify).

## Provider choice: the library user picks

- The app's developer decides which provider(s) to configure. Continuity ships built-in adapters and stays extendable: any object implementing `Provider` works.
- With several providers, the router uses the cheapest one that offers the chosen method and covers the number (`prefixes`, `cost`).
- Testing status of the built-in adapters (keep this wording when you describe them):
  - Twilio Verify: **live-verified once (2026-12-08, trial)**.
  - Sinch Verification: **live-verified (2026-12-09)**. A wrong code leaves a Sinch verification open (live-tested 2026-12-14; the router's 5-attempt limit applies); a `FAIL`, `DENIED` or `ABORTED` status closes it and `check` throws `TOO_MANY_ATTEMPTS`: start a new one then. The adapter sends a 10-minute code expiry by default. Sinch's SMS code is 4 digits, and `next.length` reports 4.
  - Vonage Verify: **contract- and conformance-tested; live test pending**.
  - Africa's Talking: **tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers**.

### What each built-in adapter turns on

Tell your user this before recommending a provider: several headline protections need a SIM-swap lookup or a notice channel, and most built-in adapters have neither.

| Adapter | SIM-change hold | "Reply NO" veto | Caps after a clean verification |
|---|---|---|---|
| `twilioVerify`, `vonageVerify`, `sinchVerification` | never fires (no SIM lookup) | none (no notice) | stay `reduced` (`sim_unchecked`) |
| `africastalking` | never fires (no SIM lookup) | yes | stay `reduced` (`sim_unchecked`) |
| any of the above plus your own `lookupSimSwap` provider | yes | as above | can reach `normal` |

New-device, new-account and weak-proof holds, no-downgrade, rate limits and the pumping breaker work with every adapter.

## Handling results

- `s.next`: `{ type: "none" }` (reuse, already verified), `{ type: "enter_code", length }`, `{ type: "open_link", url }`, `{ type: "call_number", number }`, `{ type: "wait_silent" }`.
- `r.verified === false` with `r.pending === true` means "not yet": check again later.
- `r.vetoed === true`: the number replied NO or the existing device rejected the claim. Do not trust it.
- `r.simEpochStatus === "unknown"` is **not** "safe": no SIM-swap lookup answered (none of the built-in adapters has one yet).
- Call `check(id)` again after a hold ends so the binding commits.
- Errors are `ContinuityError` with a stable `code` (`INVALID_PHONE`, `RATE_LIMITED`, `EXPIRED`, `TOO_MANY_ATTEMPTS`, `INVALID_CONFIG`, ...). There is **no silent fallback** to a weaker method.

## Common mistakes

1. **Forgetting `mode`** when passing providers, or using a plain provider config in live mode.
2. **Using `MemoryStore` in live mode**, or a store whose `incr` is not atomic across instances.
3. **Ignoring `hold` and `riskCaps`.** Verifying the code is not the whole result.
4. **Treating `simEpochStatus: "unknown"` as unchanged.**
5. **Taking `appId` from the request.** It is a server constant; bindings and holds are per `appId`.
6. **Passing an unverified device key.** `device.keyHash` must be the hash of a device public key whose signature your server checked.
7. **Using phone verification for recovery.** It is refused.
8. **Retrying a failed send yourself.** The adapters already avoid duplicate SMS; a blind retry can send twice.
9. **Expecting a code length of 6 everywhere.** Use `next.length` (Sinch's default is 4).
10. **Omitting `verifySid` (Twilio) or `brand` (Vonage).** The default name in the SMS is "Continuity", not your app's.
11. **Promising SIM-swap protection with Twilio, Vonage or Sinch alone.** None of them gives the router a SIM lookup; see the table above.
12. **Mapping every `ContinuityError` to HTTP 500.** `DOWNGRADE_REFUSED` (403), `PROOF_MISMATCH` (400), `BREAKER_OPEN` (503), `RATE_LIMITED` (429, with `retryAfter`) and `TOO_MANY_ATTEMPTS` (410: closed, start a new verification) are expected outcomes; the examples show a full mapping.
