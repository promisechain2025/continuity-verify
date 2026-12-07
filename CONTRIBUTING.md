# Contributing

Thanks for your interest. The project is **pre-release and sandbox only**. Bug reports, questions and pull requests are welcome through GitHub issues and pull requests.

## Working on the library

The library lives in `packages/continuity/`.

```
cd packages/continuity
npm ci
npm test           # vitest
npm run typecheck
npm run build
```

- Node 20 or 22.
- Tests use **sandbox providers only**. Never add real provider credentials, and never send a real SMS or message from a test or from CI.
- Keep the public API small: two required calls, `start` and `check`.

## Security rules that must not regress

Every change must keep these, and add a test if it touches them:

1. **Signup-only:** `purpose: "recovery"` throws `RECOVERY_NOT_SUPPORTED` and sends nothing.
2. **No downgrade:** never fall back silently to a weaker proof.
3. **SIM-epoch hold:** a SIM change since the binding is a hold, not a refusal.
4. **Damage caps:** epoch holds give `reversible_only`; weak proofs and unchecked SIMs give `reduced`.
5. **Privacy:** store and events hold only keyed hashes of numbers.

## Documentation

- [`docs/DESIGN.md`](docs/DESIGN.md): the design.
- [`docs/LIBRARY_API.md`](docs/LIBRARY_API.md): the API.

## Licences

Code is Apache-2.0. Documentation and the specification are CC BY 4.0 (see `LICENSES.md`).
