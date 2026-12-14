// The examples depend on the library in this repo (file:../../packages/continuity), which ships
// only its TypeScript sources. On a fresh clone there is no dist/ yet, so build it once.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const lib = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "continuity");
if (!existsSync(join(lib, "dist", "index.js"))) {
  console.log("Building @promisechain/continuity (first run on a fresh clone)...");
  if (!existsSync(join(lib, "node_modules"))) execSync("npm ci", { cwd: lib, stdio: "inherit" });
  execSync("npm run build", { cwd: lib, stdio: "inherit" });
}
