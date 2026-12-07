# Security policy

**Status:** pre-release, sandbox only. The library has not had an independent security review.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through **GitHub private vulnerability reporting**: open the repository's [Security tab](https://github.com/promisechain2025/continuity-verify/security) and choose **Report a vulnerability**, or go straight to [Report a vulnerability](https://github.com/promisechain2025/continuity-verify/security/advisories/new).

Please include:
- the version or commit you tested;
- steps to reproduce, or a proof of concept that uses only sandbox providers;
- what you think the impact is.

We aim to acknowledge a report within 5 working days and to agree a fix and disclosure timeline with you.

## Scope notes

- The library compares `deviceKeyHash` values that the integrating app supplies. It cannot verify that a device key belongs to the device. Verifying device signatures (attestation, WebAuthn) is planned for v1.
- Holds and damage caps are **reported** to the app. The app must enforce them.
