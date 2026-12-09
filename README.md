# Continuity

**Phone verification with SMS as the last resort, and the security holds on by default.**

**Status: pre-release. Sandbox by default; Twilio Verify live-verified once, the other adapters mock-tested only. Published on npm as [`@promisechain/continuity`](https://www.npmjs.com/package/@promisechain/continuity).**

## What it is

A small TypeScript/Node **server library**, [`@promisechain/continuity`](packages/continuity/), that picks the cheapest adequate proof that a user holds a phone number, and reports the security state of that proof:

- a **router** over verification methods: reuse, carrier silent authentication, reverse WhatsApp, WhatsApp code, MO-SMS, missed call, flash call, and an SMS code **last**;
- **holds** when the SIM changed, when a new device or account appears on a bound number, or when the first proof was weak;
- **damage caps** the app applies while a hold is active;
- **no downgrade** to a weaker proof, and a **pumping breaker** that moves a prefix to reverse flows.

It has the same two-call shape as Twilio Verify: `start`, then `check`.

## Why

SMS codes are phished and relayed, intercepted, redirected by SIM swaps, and abused for SMS-pumping fraud. Many apps already pay far more for SMS than for local or messaging routes. Continuity makes SMS the fallback and adds the SIM-swap-aware holds that a per-call SMS check can't give. The design is in [`docs/DESIGN.md`](docs/DESIGN.md), and the API in [`docs/LIBRARY_API.md`](docs/LIBRARY_API.md).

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
npm pack            # creates promisechain-continuity-0.3.0.tgz
```

Then, in your app: `npm install /path/to/continuity-verify/packages/continuity/promisechain-continuity-0.3.0.tgz`. For local development you can instead point your app at the folder with `npm install /path/to/continuity-verify/packages/continuity`.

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
  providers: [{ name: "twilio", accountSid, authToken, verifySid }], // simulated in sandbox
});

// 1. start: picks the best proof for this number and device
const s = await v.start("+254712345678", { appId: "myapp" });
// s = { id, method: "whatsapp_reverse" | "sms_code" | ..., next: { type: "open_link", url } | { type: "enter_code", length: 6 } | ... }

// 2. check: a code, or nothing for reverse and silent flows (poll until pending is false)
const r = await v.check(s.id, s.next.type === "enter_code" ? { code: userTypedCode } : {});
// r = { verified, simEpochStatus, hold: { active, reason, until }, riskCaps: { level, allowNewPayee, allowCredentialChange } }
```

The example number is a placeholder. **Your app enforces `hold` and `riskCaps`.** The library reports; it decides nothing about the user.

## Security defaults

| Rule | Default |
|---|---|
| Signup-only | `purpose: "recovery"` throws `RECOVERY_NOT_SUPPORTED` and sends nothing |
| Weak-proof hold | 24 h, `reduced` caps |
| Epoch hold (SIM change, new binding) | 72 h, `reversible_only` caps; only the bound device clears it early |

A first verification that is itself still held (for example a code proof in its 24 h weak-proof hold) already counts as the binding, so a new device or another account on that number gets the 72 h epoch hold.
| Device-unknown hold | 24 h, `reduced` caps, when the binding has no device key |
| No downgrade | never a weaker proof than the strongest one the account has |
| Pumping breaker | 200 SMS per prefix per day, then reverse flows |
| Privacy | stores and events hold only keyed hashes of numbers |

Full list, with policy keys: [`docs/LIBRARY_API.md` §6](docs/LIBRARY_API.md).

## Sandbox

The default mode is **sandbox**: fake providers, nothing is sent, nothing is charged. Magic test numbers (`+254700000001` to `+254700000005`), a test clock and `v.sandbox.complete(id)` make every path testable. Live mode must be asked for explicitly and needs a persistent store and real providers. **You choose the provider**: built-in adapters (Twilio Verify, Vonage Verify, Sinch Verification, Africa's Talking) or your own, mixed in `providers: [...]`; the router keeps every safety decision. See [Bring your own provider](packages/continuity/README.md#bring-your-own-provider) and [`docs/CUSTOM_PROVIDERS.md`](docs/CUSTOM_PROVIDERS.md). Africa's Talking's `sandbox: true` setting targets AT's sandbox endpoint.

## Documentation

| Document | Content |
|---|---|
| [`docs/DESIGN.md`](docs/DESIGN.md) | The converged design |
| [`docs/LIBRARY_API.md`](docs/LIBRARY_API.md) | The developer-facing API |
| [`docs/CUSTOM_PROVIDERS.md`](docs/CUSTOM_PROVIDERS.md) | Bring your own provider: the interface, a worked example, mixing providers, the conformance kit, adapter status |
| [`packages/continuity/README.md`](packages/continuity/README.md) | Library README |
| [`CHANGELOG.md`](CHANGELOG.md) | Changes |
| [`LICENSES.md`](LICENSES.md) | Licences: Apache-2.0 for code, CC BY 4.0 for docs and spec |

## Develop

```
cd packages/continuity
npm ci
npm test
npm run typecheck
npm run build
```

Node 20 or 22. CI runs the same steps.

## Contributing and security

See [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`SECURITY.md`](SECURITY.md).
