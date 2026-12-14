// The examples depend on the library in this repo (file:../../packages/continuity), which ships
// only its TypeScript sources. Build it when dist/ is missing (a fresh clone) or older than the
// sources (after a pull). npm and pnpm run this from the pre* scripts; Yarn 2+ does not run pre*
// scripts, so with Yarn run `npm run build` in packages/continuity yourself.
import { execSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const lib = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "continuity");
const built = join(lib, "dist", "index.js");

function newestMtime(dir) {
  let newest = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs);
  }
  return newest;
}

const stale = !existsSync(built) || newestMtime(join(lib, "src")) > statSync(built).mtimeMs;
if (stale) {
  console.log("Building @promisechain/continuity (dist/ is missing or older than src/)...");
  if (!existsSync(join(lib, "node_modules"))) execSync("npm ci", { cwd: lib, stdio: "inherit" });
  execSync("npm run build", { cwd: lib, stdio: "inherit" });
}
