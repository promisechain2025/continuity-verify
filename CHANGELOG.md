# Changelog

All notable changes to `@promisechain/continuity` are recorded here. Versions follow [Semantic Versioning](https://semver.org).

## [0.1.0] - 2026-12-07 (pre-release, sandbox only, unpublished)

### Added
- `Continuity` with `start`, `check`, `on`, `webhook` and sandbox helpers.
- First-proof ladder with SMS as the last resort; fake providers; magic sandbox numbers; test clock; in-memory store.
- Security defaults: SIM-swap lookup, weak-proof hold (24 h), epoch hold (72 h), `device_unknown` hold (24 h), damage caps, no-downgrade, pumping breaker, roaming rule, signup-only.
- Error model with stable codes, including `LOOKUP_UNAVAILABLE`.

### Fixed
- A verification that brings no device key no longer erases the bound device key.
- `policy.simSwapLookup: "required"` is now enforced (previously ignored).
- Invalid policy values are rejected with `INVALID_CONFIG`. Hold durations (`holdHours`, `epochHoldHours`) must be greater than 0; `holdHours: 0` no longer switches the weak-proof hold off.
