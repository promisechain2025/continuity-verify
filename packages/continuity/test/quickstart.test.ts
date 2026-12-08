import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function quickstart(mdPath: string): string {
  const md = readFileSync(mdPath, "utf8");
  return [...md.matchAll(/```ts\n(.*?)```/gs)][0]![1]!;
}

// The full type-check and run of the literal README quickstart is in readme-snippets.test.ts.
it("both README quickstarts are copy-paste runnable: placeholders and userTypedCode are defined", () => {
  for (const p of [join(pkgDir, "README.md"), join(pkgDir, "../../README.md")]) {
    const q = quickstart(p);
    expect(q).toContain('import { Continuity } from "@promisechain/continuity";');
    expect(q).toMatch(/const accountSid = "/);
    expect(q).toMatch(/const authToken = "/);
    expect(q).toMatch(/const verifySid = "/);
    expect(q).toContain('const userTypedCode = "000000"');
  }
});
