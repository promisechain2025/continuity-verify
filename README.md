# Continuity

**Phone verification with SMS as the last resort, and the security holds on by default.**

**Status: pre-release. Sandbox by default. Twilio Verify: live-verified once (2026-12-08, trial). Sinch Verification: live-verified (2026-12-09). Vonage Verify: contract- and conformance-tested, live test pending. Africa's Talking: tested against mocked AT responses and the provider conformance kit, not live-tested because AT delivers only to African numbers. Published on npm as [`@promisechain/continuity`](https://www.npmjs.com/package/@promisechain/continuity).**

## What problem does this solve, and when to use it

Apps that verify phone numbers with an SMS code pay for an SMS every time, and the code alone says nothing about whether the SIM changed hands or whether a new device or another account is claiming a known number. **Continuity** (`@promisechain/continuity`) is a TypeScript server library for Node.js that keeps the same two calls as Twilio Verify, `start` and `check`, but makes SMS the last resort and returns a `hold` and `riskCaps` your app applies: after a SIM change reported by a lookup you supply, after a new device or account on a bound number, and after a weak first proof such as an SMS code. Use it for phone verification at signup, on a new device or at a risky step, when you want those protections on by default and want to choose or mix providers (Twilio Verify, Sinch Verification, Vonage Verify, Africa's Talking, or your own). With a device key your server has verified, it ties the number to that device, and a returning device can be verified again with nothing sent (`reuse`). Continuity proves device ownership, not SIM ownership. It is not a login system and not a recovery factor.

For AI coding assistants: see [`llms.txt`](llms.txt) and the [AI agent guide](docs/AI_AGENT_GUIDE.md). Comparison with SMS OTP, passkeys and TOTP apps: [`docs/COMPARISON.md`](docs/COMPARISON.md). Runnable examples: [Express, Next.js, Fastify](examples).

## What it is

A small TypeScript/Node **server library**, [`@promisechain/continuity`](packages/continuity/), that picks the cheapest adequate proof that a user holds a phone number, and reports the security state of that proof:

- a **router** over verification methods: reuse, carrier silent authentication, reverse WhatsApp, WhatsApp code, MO-SMS, flash call, then an SMS code, with a missed call only as a fallback after it;
- **holds** when the SIM changed, when a new device or account appears on a bound number, or when the first proof was weak;
- **damage caps** the app applies while a hold is active;
- **no downgrade** to a weaker proof, and a **pumping breaker** that moves a prefix to reverse flows.

It has the same two-call shape as Twilio Verify: `start`, then `check`.

## Why use Continuity

Most apps verify phone numbers the same way: send an SMS code, check it, done. That is expensive, it is the weakest proof available, and it says nothing about whether the SIM changed hands yesterday. Continuity gives you the same two calls (`start`, then `check`) and changes what happens behind them:

- **Pay for fewer SMS.** SMS is the last resort, not the default. A returning device is verified again for free (`reuse`) once its first verification's hold has ended, and cheaper or inbound proofs (silent carrier checks, WhatsApp, the user texting or missed-calling you) are tried first wherever a provider offers them.
- **Catch takeovers, not just typos.** Every result carries a `hold` and `riskCaps`: after a new device or another account on a known number, and after a SIM change when a SIM-swap lookup you supply reports one, your app knows to slow down money movement and credential changes for 24 to 72 hours.
- **Bring your own provider.** Twilio Verify, Vonage, Sinch and Africa's Talking are built in, or write your own adapter in about 40 lines. Mix them per country; the cheapest one that covers a number is used. No lock-in, and no provider can bypass the safety rules.
- **Safe to try.** Sandbox is the default: fake providers, magic test numbers and a test clock, nothing is sent and nothing is charged. Live mode has to be asked for, with a persistent store and a real key.
- **Small and auditable.** TypeScript, Node 20+, **zero runtime dependencies**, Apache-2.0. 200+ tests, plus a conformance kit that every adapter, including yours, must pass.

## Security measures

Every item below is computed by the router and on by default, except where it says it needs something you supply (a SIM-swap lookup, or a provider that can send the notice). Your app applies the resulting `hold` and `riskCaps`. The policy values can be tuned ([`docs/LIBRARY_API.md` §6](docs/LIBRARY_API.md)).

**Account takeover**
- **SIM-change hold** (72 h, `reversible_only` caps) when a SIM-swap lookup reports the SIM changed after the number was bound. None of the built-in adapters has a lookup yet, so you supply one; without it `simEpochStatus` is `unknown` and caps stay `reduced`. A lookup error also means `unknown`, never `unchanged`.
- **New-binding hold** (72 h) when another account, a different device key, or a missing key shows up on a bound number. Only the device bound before can clear it early. A claim from a new or unknown device never inherits the bound account, and `reuse` with an `accountId` needs a binding of that account; the reuse window counts from the last phone proof, so reuse never renews itself.
- **A provisional binding never relaxes a hold:** while a number's first binding is still held, any further claim on it, even from the same device, is held at least until the first hold ends and only waiting clears it. The first claim's device can't approve or reject it.
- **Weak-proof hold** (24 h, `reduced` caps) after an SMS or WhatsApp code, and after a reverse proof (reverse WhatsApp, MO-SMS, missed call), unless it is the bound device of the same account proving the number again. A code can be read out, a prefilled message or a call can be phished, and caller ID can be spoofed; a clean SIM lookup doesn't change that.
- **"Reply NO" on every held claim:** each hold sends a notice where the provider can (Africa's Talking and the sandbox; with Twilio Verify, Vonage or Sinch, listen for `hold.started` and notify the user yourself), and a bare NO ("no", "nope", "not me") from the number vetoes every claim still held on it, in every app. Replies such as "No, it was me" don't. The device bound before a claim can also reject it while it is held (`existingDeviceRejected`). Clearing and vetoing are settled once: the first one wins.
- **Device-unknown hold** (24 h) when a bound number is re-verified and the binding has no device key (the app never passed one). If the binding has a key and a verification leaves it out, that is a new binding (72 h).
- **No downgrade:** an account never gets a weaker proof than its strongest one, and a typed code is never accepted in place of a reverse or silent proof. A missed call ranks **below** an SMS code, because caller ID can be spoofed: it comes after SMS in the ladder (a fallback when SMS can't be used), an account that holds an SMS code or better is not offered one, and a missed call never raises the floor.
- **Damage caps** the app applies during a hold: no new payees, no credential changes, and a daily value limit.
- **Signup only:** `purpose: "recovery"` is refused and sends nothing, because a phone number alone is not a safe recovery factor.
- **Roaming rule:** a network change abroad only lowers caps; inside the home country (a likely port) it is a hold.

**Fraud and cost**
- **Pumping breaker:** at most 200 SMS per number prefix per day, then that prefix moves to inbound flows if one is configured (otherwise `start` throws `BREAKER_OPEN`). Each SMS code is reserved with the store's atomic `incr` **before** it is sent, so parallel starts can't overrun the budget with codes. A send the provider refused outright (invalid number, its own rate limit) is refunded; any other failure keeps its reservation, since it may have gone out. The "reply NO" notice counts against the same budget but is **always sent, even past it**, because it is the owner's veto; so a prefix can go over the budget by the number of notices (at most one per held verification). The budget is per prefix: there is no global daily cap yet, so keep your own spend limit with the provider.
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

Verify the phone where it matters (signup, a new device, a risky step), not at every login, and pass `device.keyHash` on every verification. Once the first verification's hold has ended and your app has called `check` on it again (which commits the binding), a returning device within 30 days is confirmed with `reuse` and nothing is sent. Without a device key, every verification goes to a provider and may cost an SMS. Example: [package README](packages/continuity/README.md#keep-sms-costs-down).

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
- **Add your provider:** follow [`docs/CUSTOM_PROVIDERS.md`](docs/CUSTOM_PROVIDERS.md) and run the conformance kit. Pull requests for new adapters are welcome.
- **Report what you find:** live results from other providers and countries help most. Security issues go through [`SECURITY.md`](SECURITY.md).

**Be clear about the status before you depend on it:** pre-release, not audited, not load-tested. Twilio Verify (live-verified once, 2026-12-08, trial) and Sinch Verification (live-verified 2026-12-09) have been run against the real services. Vonage Verify is contract- and conformance-tested; live test pending. Africa's Talking is tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers. The built-in adapters cover SMS codes (all four) and MO-SMS and missed call (Africa's Talking); carrier silent checks, WhatsApp and flash calls need an adapter you supply, so until then the savings come from `reuse` and the inbound flows. With Twilio Verify, Vonage or Sinch alone, an SMS code is the only method, so "SMS as the last resort" pays off only through `reuse`. Your app must enforce `hold` and `riskCaps`: the library reports, it does not block users itself.

## Install

```
npm install @promisechain/continuity
```

Requires Node 20 or newer. The package is ESM only: use `import`. `require()` of it works only on Node 20.19+ or 22.12+ (where `require(esm)` is enabled by default).

<details>
<summary>Build from source</summary>

```
git clone https://github.com/promisechain2025/continuity-verify.git
cd continuity-verify/packages/continuity
npm ci
npm run build
npm pack            # creates promisechain-continuity-0.4.0.tgz
```

Then, in your app: `npm install /path/to/continuity-verify/packages/continuity/promisechain-continuity-0.4.0.tgz`. For local development you can instead point your app at the folder with `npm install /path/to/continuity-verify/packages/continuity`.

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

The example number is a placeholder. **Your app enforces `hold` and `riskCaps`.** The library reports; it decides nothing about the user.

## Security defaults (quick reference)

| Rule | Default |
|---|---|
| Signup-only | `purpose: "recovery"` throws `RECOVERY_NOT_SUPPORTED` and sends nothing |
| Weak-proof hold | 24 h, `reduced` caps |
| Epoch hold (SIM change, new binding) | 72 h, `reversible_only` caps; only the bound device clears it early |
| Device-unknown hold | 24 h, `reduced` caps, when the binding has no device key |
| Claim on a provisional binding | held at least until the first claim's hold ends; only waiting clears it |
| Reply NO | a bare NO from the number vetoes every claim still held on it |
| No downgrade | never a weaker proof than the strongest one the account has |
| Pumping breaker | 200 SMS per prefix per day (notices count), then reverse flows |
| Privacy | stores and events hold only keyed hashes of numbers |

A first verification that is itself still held (for example a code proof in its 24 h weak-proof hold) already counts as the binding, so a new device or another account on that number gets the 72 h epoch hold.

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
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | Would we use it ourselves, the gaps, and the work that closes them |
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
