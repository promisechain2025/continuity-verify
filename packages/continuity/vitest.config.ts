import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Lets README snippets that import the published names "@promisechain/continuity" and
// "@promisechain/continuity/testing" resolve to the TypeScript sources, so the snippet tests work
// before `dist/` is built (CI runs tests before build). The more specific name comes first.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@promisechain\/continuity\/testing$/, replacement: fileURLToPath(new URL("./src/testing.ts", import.meta.url)) },
      { find: /^@promisechain\/continuity$/, replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
    ],
  },
});
