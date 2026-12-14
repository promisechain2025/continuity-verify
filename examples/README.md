# Examples

Tiny servers that use `@promisechain/continuity`. Each one runs in **sandbox** by default: fake providers, nothing is sent, and in sandbox the code is always `000000`. Each README shows how to switch to live mode.

| Example | Routes |
|---|---|
| [`express`](express) | `POST /verify/start`, `POST /verify/check` |
| [`nextjs`](nextjs) | `POST /api/verify/start`, `POST /api/verify/check` (App Router route handlers) |
| [`fastify`](fastify) | `POST /verify/start`, `POST /verify/check` |

All three share one small module per example, `continuity.ts`, which creates the router once.

The examples use the library from this repo. Their `start`, `dev`, `build` and `typecheck` scripts first run `ensure-lib.mjs`, which builds `packages/continuity` when `dist/` is missing or older than `src/`. npm and pnpm run those `pre*` scripts; Yarn 2+ skips them, so with Yarn run `npm run build` in `packages/continuity` first.
