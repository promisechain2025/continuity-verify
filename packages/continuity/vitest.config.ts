import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Lets README snippets that import the published name "@promisechain/continuity" resolve to the
// TypeScript sources, so the snippet tests work before `dist/` is built (CI runs tests before build).
export default defineConfig({
  resolve: {
    alias: {
      "@promisechain/continuity": fileURLToPath(new URL("./src/index.ts", import.meta.url)),
    },
  },
});
