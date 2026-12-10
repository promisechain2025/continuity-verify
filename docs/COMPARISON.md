# Comparison: Continuity, SMS OTP / Twilio Verify, passkeys, TOTP apps

An honest, short comparison to help you (or an AI assistant) pick the right tool. Continuity is pre-release. Prices change and differ by country and vendor, so this page describes **what you pay for**, not amounts.

## Summary

| | Continuity | SMS OTP (raw gateway or Twilio Verify) | Passkeys / WebAuthn | TOTP authenticator apps |
|---|---|---|---|---|
| What it proves | That the user received or sent a proof tied to a phone number, and, when your server passes a verified device key, that the same device comes back. **Continuity proves device ownership, not SIM ownership.** | That someone received a code sent to that phone number at that moment | That the user holds the private key of a registered passkey (on a device, or synced by a platform) | That the user holds the shared secret stored in the app |
| When it fits | Signup, new device, risky steps where a phone number matters | Signup and step-up where a phone number is needed | Sign-in, and phishing-resistant step-up | Sign-in step-up |
| Phishing / code relay | Codes can be relayed; reverse flows (the user texts or calls you) are harder to relay. Weak proofs get a 24 h hold | Codes can be relayed or read out by a social-engineering attacker | Designed to be phishing-resistant: the credential is bound to the site's origin | Codes can be relayed or read out |
| SIM swap | A SIM-change hold (72 h) **only if you supply a SIM-swap lookup**; none of the built-in adapters has one yet, so the status is `unknown` | Not detected by the code check itself | Not exposed to SIM swap (no SMS involved) | Not exposed to SIM swap (no SMS involved) |
| Cost | Provider fees for whatever proof is sent; **nothing sent** for `reuse` when the same verified device returns. Adds your store | Provider fees per SMS or verification | No per-use vendor fee for the protocol itself | No per-use vendor fee |
| User experience | Two calls on your server; the client follows `next` (enter a code, open a link, call a number, or nothing) | User types a code from an SMS | Biometric or device PIN prompt; needs a registered passkey | User opens an app and types a rotating code |
| Setup | Node 20+ library; live mode needs a persistent store, an `hmacKey` and a provider | Provider account and SDK or API | Relying-party server plus browser/OS support; account recovery design | Secret storage, enrolment and recovery design |
| Recovery | Refuses `purpose: "recovery"`: a phone number alone is not a safe recovery factor | Often misused for recovery, which is a known takeover path | Needs separate recovery (for example another passkey) | Needs backup codes or separate recovery |

## How they fit together

They are not mutually exclusive:

- **Passkeys or TOTP** are strong for **sign-in**. Your app can tell Continuity that an account already holds a passkey (`context.strongestFactor: "passkey"` on `start`), and Continuity then refuses a weaker phone proof for that account (no downgrade).
- **Phone verification** is often needed to **collect or confirm a phone number** at signup or for step-up. Continuity does that with SMS as the last resort and adds holds and caps.
- Continuity can send its SMS codes **through Twilio Verify** (or Sinch, Vonage, Africa's Talking). It is a layer above the provider, not a different delivery network.

## Testing status of Continuity's built-in adapters

As stated in the README:

- Twilio Verify: **live-verified once (2026-12-08, trial)**.
- Sinch Verification: **live-verified (2026-12-09)**.
- Vonage Verify: **contract- and conformance-tested; live test pending**.
- Africa's Talking: **tested against mocked AT responses and the provider conformance kit; not live-tested, because AT delivers only to African numbers**.

Continuity is pre-release and not production-hardened. Evaluate it in sandbox first.
