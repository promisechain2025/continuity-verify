# DESIGN: verify once, route cheaply, reuse everywhere

Status: **converged design.** This is the technical specification behind the `@promisechain/continuity` library (`packages/continuity/`, pre-release, sandbox only). Where this document and the library differ, the library's behaviour is documented in [`LIBRARY_API.md`](LIBRARY_API.md).

## 1. The goal

Replace SMS verification with something **cheaper and more trusted**, worldwide, for phone-number checks at signup, new device and step-up. Two laws shape every choice:

1. **Reach needs receiver-pays-nothing.** Someone must be able to prove "this is my number" with no data plan and no new app.
2. **Uniqueness needs a certifying root** (Douceur, 2002). Without one, uniqueness is only a price. We don't chase it.

## 2. The design in four lines

1. **A router (v2.4)** picks the cheapest adequate proof of phone possession per user and market, with **SMS as the last resort**.
2. **Four invariants** make weak paths safe: no downgrade, damage caps, SIM-change holds, no changes over paths we can't SIM-check.
3. **A device-bound credential (PhonePass, phase 2)** turns one proof into a reusable, signed claim any app checks locally for about $0.
4. **It is for signup and re-verification, never for recovery.** Recovery stays with the app's own policy.

## 3. First-proof ladder (per user, per market; the app can reorder by cost)

| # | Proof | Cost to the app | User action | Notes |
|---|---|---|---|---|
| 1 | **Reuse an existing fresh proof** (a current carrier TS.43 token, Truecaller verification where installed, an unexpired PhonePass credential) | $0 to cents | none or 1 tap | TS.43 phone-number checks list 15 regions and none in Africa (Firebase PNV, Dec 2026) |
| 2 | **Carrier TS.43 / silent authentication** | about $0.02–0.11 per success (Firebase PNV) or per carrier API | none | Only where a carrier or aggregator supports it |
| 3 | **Reverse WhatsApp (F12):** the app shows a `wa.me` link (QR on desktop) with prefilled text carrying a **nonce derived from the new device key**; the user taps Send; **the confirmation is shown in the app; the issuer does not reply on WhatsApp** | **$0 at any volume** (Meta doesn't charge for user-to-business messages). An *optional* WhatsApp reply counts toward the 1,000 free service messages per business number per month, then the service rate (Kenya $0.004, Nigeria $0.0067) | 2 taps and an app switch | Not relayable (the phisher must get the victim to send a specific text); works on Android, iOS and web. Proves the WhatsApp account, not the current SIM: add a SIM-swap lookup and a hold for value-bearing signups |
| 3b | **WhatsApp zero-tap or autofill code** (outbound auth template) | Kenya **$0.004**, Nigeria **$0.0067**, South Africa $0.0095 per delivered message (Meta, 1 Oct 2026) | none on native Android; iOS 26 keyboard suggestion | Needs Meta's OTP Android SDK, a registered package name and signature hash, and fallback buttons. See the international-rate caveat in §8 |
| 4 | **Device-bound MO-SMS or missed call:** the user sends a text or rings the issuer; the text carries a nonce tied to the device key's hash; accepted within about 60 s from the claimed number | near zero | 1 action | Not relayable. Caller ID and MO sender can be spoofed on permissive routes, so pair with a SIM-swap lookup where one exists; **where none confirms it, apply the same 24 h hold as row 5** (notice SMS optional) |
| 4b | **Passive flash call (Android)** | cents | none | Google Play bans READ_CALL_LOG for flash-call verification from **27 Jan 2027**; use the Incoming Call Retriever API (a call from a declared number range) |
| 5 | **SMS code, last resort** | local SMS about $0.0095–0.014 (Kenya, Nigeria); Twilio $0.3134 / $0.3868 | type or autofill | Always with a **SIM-swap lookup, a 24 h hold before the credential is valid for new signups, and one notice SMS: "reply NO to cancel"**. A relayed code is not a SIM swap, so the notice is the victim's veto. **In phase 1 (no credential yet)** the hold means the new account starts under F7 damage caps for 24 h |

**What the library does today (0.5):** rows 4 and 5 get the 24 h hold and the notice where the provider can send one (among the built-in adapters only Africa's Talking can). The SIM-swap lookup runs only when you supply one: no built-in adapter has one yet, so without it `simEpochStatus` is `unknown` and caps stay `reduced`. A missed call proves only a caller ID, so the library ranks it below an SMS code for no-downgrade and puts it after the SMS code in the ladder, as a fallback when SMS can't be used.

Order rules: attestation first where available (App Attest, Play Integrity, Private Access Tokens); never use an SMS code where a non-relayable proof exists; when a circuit breaker trips on a prefix, switch that prefix to reverse flows (3, 4), never refuse.

## 4. The credential (PhonePass), phase 2

- **Key:** a non-exportable key in the Secure Enclave or StrongBox, created at the first proof.
- **Format:** **SD-JWT VC** for Android and Chrome; **mdoc** for iOS. Both **batch-issued, one credential and key per relying app**, so apps can't link a user by key or signature.
- **Claims:** pairwise ID `HMAC(k_issuer, number ‖ app)`; `country`; `verified_at`; `method` (which rung of the ladder); `sim_epoch` (last SIM-change date seen); `bound_since`; a status-list index. The number itself is disclosed only if the app must text the user.
- **Presentation:** only through origin-asserting platform APIs: the W3C Digital Credentials API (Chrome 141+, Safari 26) with OpenID4VP, or Android Credential Manager. The holder signs the app's nonce and audience with the device key, so a phishing page gets a presentation useless at the real app. No custom redirects, no QR relay. Where no such API exists, fall back to the router.
- **Verification:** the app checks the issuer signature, the key binding and the status list locally: **no SMS, about $0 marginal cost.**
- **Status and freshness:** IETF Token Status List (draft in the RFC Editor queue); the holder refreshes on its own randomised schedule before the age limit, not at presentation, so the issuer never learns which app or when. **Maximum age 30 days for new-signup presentations** until Kenya and Nigeria number-recycling periods are verified, **enforced by `exp` ≤ the maximum age**, so an un-refreshed credential (for example on the old holder's phone after the number is recycled) dies on its own.
- **Issuer storage:** only `HMAC(k_issuer, number)`, a status list and binding history. No plain numbers.
- **iOS:** third-party apps can provide mdocs on iOS 26 with the "Digital Credentials API – Mobile Document Provider" entitlement and a listed docType. Apple approves extra types on request; **no public approval of a phone-possession type found.** Until approved, cross-app presentation on iOS falls back to the router; reuse inside one host app (App Attest, in-app presentation) still works.

### Rules R1–R5

- **R1:** `bound_since` is mandatory. A relying app treats any binding **newer than its stored one as a new device on an existing account** and runs its own recovery (hold, alerts, veto). PhonePass speeds up **signup, never recovery.** The app also stores `method`: a rebinding with a weaker first proof is a downgrade.
- **R2:** several bindings per number, each approved by an existing device (with user verification) or by the hold; rate-limited per number; every binding listed in the holder with one-tap revoke.
- **R3:** lazy refresh with a recycle and SIM check whenever a presentation is older than the market's recycling period (CAMARA Number Recycling; the FCC database in the US, where carriers wait at least 45 days before reassigning).
- **R4:** batch issuance per app; the issuer registry holds only HMACs; status lists fetched in bulk.
- **R5:** presentation only through origin-asserting platform APIs.

### Cross-issuer binding registry

"One binding per number" and its hold only work **across issuers** if there is a place that sees bindings made by different issuers. A **neutral cross-issuer binding registry** holds only `HMAC(k_registry, number)` → binding events, and answers "is there a newer binding elsewhere?" It is a privacy-preserving form of cross-app velocity detection (SIM-swap spree detection). Library v0 does not implement the registry; its bindings, holds and no-downgrade floors are per `appId`.

## 5. Invariants (always on, with or without the credential)

1. **No downgrade:** an account never accepts a weaker factor than its strongest enrolled one, except through slow recovery.
2. **Damage caps by assurance (F7):** a path that can't be strengthened (USSD + PIN with no carrier data) may only do low-value or reversible actions; limits rise with clean tenure and SIM-epoch freshness; a new payee or device added from a weak path gets a 24 h cooling-off.
3. **An epoch change is a hold, not death:** a passkey or device key on an existing device clears it instantly; accounts with no other credential go to slow recovery (72 h, or 7 days with no independent veto channel).
4. **No change over an unchecked path:** a path the system cannot SIM-check may not change credentials, recovery factors, payees or devices, and may only move value to **existing payees** under the F7 cap.

## 6. Fixes F1–F12 (what each does)

| # | Fix | One line |
|---|---|---|
| F1 / F1-U | **SIM-epoch gate**; the USSD variant | Store the line's last SIM-change date at enrolment. USSD gives only session, service code, MSISDN and network, so the lookup runs **asynchronously at the first callback**, gates only at commit, and **no answer = no coverage** (F7 caps, no credential change). Only `HMAC(k_app, hashed IMSI)` is stored. Lookups only above a small value or on any credential, payee or device change; "same SIM" cached at most 1 h for low-value actions, never for credential changes |
| F2 | Session locality; no typed codes after signup | Phone-line factors and PINs authorise sessions only on that SIM; a new device needs a passkey over FIDO hybrid (Bluetooth proximity) or slow recovery |
| F3 | Pumping budget | The SMS tail fires only if no cheaper path exists, the number's country matches the device's SIM and network country, and the per-prefix daily spend breaker isn't tripped; a trip switches to reverse flows, never refuses |
| F4 | Cheap repeats | After signup, logins use device keys at $0; paid paths only at signup and recovery. Headline metric: cost per check; report per verified user and per active user alongside |
| F5 | Portability and multiple providers | Passkeys move between managers (FIDO CXP/CXF); at least two messaging channels and two aggregators; user-owned roots (recovery code, guardians, roaming keys); **works with attestation absent**, falling back to price gates |
| F6 | Lower effort | Explicit passkey creation on the signup screen; silent auth and WhatsApp zero-tap where they exist; measure the completion cost of the passkey sheet |
| F7 | Damage caps | See invariant 2 |
| F8 | SIM-applet key (operator plugin) | Keys live in the SIM (as in Estonia's Mobiil-ID): a swapped SIM has no key. Needs an operator |
| F9 | Agent recovery card | Printed one-time code issued after an ID check, stored only as a hash, single-use; it can only **start** a 7-day hold, never log in |
| F10 | In-person veto | Any agent or carrier shop can accept a veto with ID during the hold (72 h where there's no coverage) |
| F11 | Card usable only in person | Per-market option; makes a remote phisher's job impossible where an agent is reachable, but removes remote recovery for people far from agents |
| F12 | Reverse WhatsApp | See ladder row 3 |

**Holds as built in library v0** (`packages/continuity/`, see `LIBRARY_API.md` §15):

| Hold | Length | Caps |
|---|---|---|
| Epoch: SIM change, port, new binding (another account, a different device key, or a bound key omitted) | **72 h** | `reversible_only` |
| `device_unknown`: the binding has no device key | **24 h** | `reduced` |
| Weak first proof: SMS or WhatsApp code; MO-SMS or missed call not confirmed by a lookup | **24 h** | `reduced` |

A first verification that is itself held (for example a code proof with the 24 h weak-proof hold) still counts as the binding for later verifications: it is kept as a provisional binding until its hold clears or it is vetoed, so a new device or another account during that time is still a 72 h `new_binding`.

Only the device bound before the hold can clear it early. The "reply NO" veto works until the hold ends. The library is for **signup, new device and step-up only, never recovery**.

**Roaming rule (for the free port signal):** USSD callbacks carry `networkCode`. A change since enrolment is an epoch hold **only when the network changes within the home country's MCC, or when the lookup agrees.** Any other change (a roamer) only lowers the F7 cap for that session. **Freezes** are rate-limited per account and per source; unfreezing is at an agent or with an existing credential; a freeze never moves value.

## 7. What it does not cover (stated plainly)

- **Uniqueness is limited.** Only a certifying root moves it, and we dropped the ID-match credential from phases 1–2: it can't count as customer-due-diligence reliance (FATF R17 limits reliance to supervised financial institutions), so regulated fintechs would still pay their own match. Revisit only with a regulated issuer.
- **Privacy is not maximal:** full privacy needs carrier standards (a pairwise ID and a pairwise SIM-epoch claim in PNPV/FIDO) that don't exist yet. Lookups should go through an aggregator, not directly to an operator.
- **Independence is limited:** the OS duopoly and carrier-owned numbers cap it.
- **SIM clones** (stolen Ki) keep the IMSI and swap date; only F7 and invariant 4 limit them.
- **Feature phones** have no wallet. Two variants: an issuer-held credential confirmed by USSD or STK prompt and PIN (cents per check), or the F8 applet where an operator provides it.
- **Authorised push-payment scams and household coercion** (a shared phone approving over hybrid) are not solved by verification; they belong in the threat model and F7 caps.

## 8. Cost model (per verified message or check; judgment unless cited)

**Prices (cited):**
- Twilio SMS: Kenya **$0.3134**, Nigeria **$0.3868**, US $0.0083 per segment; Twilio Verify adds **$0.05** per successful verification.
- Local providers: Kenya about **$0.0095** (live table, Oct 2026), Nigeria about **$0.014**; Africa's Talking KES 0.60–0.90 and ₦4–7 (third-party, Jul 2026); Telnyx about **$0.004** (third-party). One vendor quotes carrier-direct at $0.03–0.06, so least-cost routing saves **about 80–99%**, not always 97–99%.
- WhatsApp authentication: Kenya **$0.004**, Nigeria **$0.0067**, South Africa $0.0095 (Meta, 1 Oct 2026).
- **Caveat: authentication-international rate.** A business based in another country that sends **more than 750K messages outside service windows in 30 days** across the markets with such a rate (**Nigeria and South Africa, not Kenya**) pays about **$0.075 to Nigeria** and **$0.02 to South Africa**. For a large foreign-based sender in Nigeria, WhatsApp is about **5× local SMS**, so WhatsApp is not the cheapest channel there. The router must price per market.
- Since 1 Oct 2026 Meta charges for service (free-form) messages beyond 1,000 per business number per month.
- Firebase PNV: $0.018–0.108 per success, 15 regions, none in Africa.
- Safaricom SIM-Swap-Check: KES 1.20 → 0.50 per call (commercial agreement; 3-month window).

## 9. Prior art, in one table

| Prior art | Relation |
|---|---|
| Truecaller SDK | Closest: cross-app reuse on one device (India); centralised; the app receives number and name |
| Firebase PNV, Android phone-number credential | Carrier TS.43 token → signed JWT, per check per app. A good first proof, not reusable |
| Prove Unify / Prove Key | Device-bound after one check, proprietary, per integration |
| Sign in with Google/Apple, passkeys | Reuse an account or per-app device keys; no "this number is yours now" claim |
| EUDI wallet, Apple/Google digital IDs | The same technical stack, government attributes |
| ZenKey (US carriers, ended 2022) | Failed on a two-sided cold start: a few thousand downloads, no relying parties, a separate app |
| Vonage Verify v2, Twilio Fraud Guard, Firebase | Fallback workflows and pumping protection already exist; SMS-last ordering is easy to copy |

**What is genuinely new is the combination:** a user-held, device-bound phone credential with a SIM-epoch freshness claim, the one-binding-per-number hold across apps, lookups paid once per user rather than per app, and an open multi-issuer format.

## 10. Rollout

1. **Phase 1:** the v2.4 router as a server library, with the invariants, F3, F12 and the SIM-epoch gate where lookups exist. **Library v0 implements this in sandbox** (`packages/continuity/`).
2. **Phase 2:** PhonePass (issuer, holder, status list, SD-JWT VC then mdoc).
3. **Phase 3 (only with a regulated issuer):** ID-bound claims, F8 applets, PNPV.

## 11. Open facts

- Whether Apple approves a phone-possession docType (decides iOS cross-app reuse).
- Whether Safaricom or Africa's Talking hashed IMSIs are salted per requester.
- Kenya and Nigeria number-recycling periods.
- Real completion per path in the target market (all current evidence is vendor or anecdotal).

## 12. Sources (selection)

Twilio rate cards (KE, NG) and Verify pricing; eSMS Africa and Africa's Talking price comparisons; Meta WhatsApp rate card (1 Oct 2026) and authentication-international rates page; Firebase PNV pricing and carrier list; Google Play call-log policy and Incoming Call Retriever; W3C Digital Credentials API, Chrome and WebKit posts; IETF SD-JWT VC and Token Status List; Apple IdentityDocumentServices docs; CAMARA SIM Swap, KYC Match and Number Recycling; Safaricom SIM-Swap-Check and Mobile Number Validation; FCC Reassigned Numbers Database; Truecaller SDK FAQ; ZenKey reporting (Light Reading, The Verge); FIDO Passkey Index 2026; GSMA and Omdia on feature phones and Number Verification.
