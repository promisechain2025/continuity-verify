import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(pkgDir, "../..");
const tsc = join(pkgDir, "node_modules", "typescript", "bin", "tsc");

function tsBlocks(mdPath: string): string[] {
  const md = readFileSync(mdPath, "utf8");
  return [...md.matchAll(/```ts\n(.*?)```/gs)].map((m) => m[1]!);
}

const quickstarts = {
  "root README": tsBlocks(join(repoRoot, "README.md"))[0]!,
  "package README": tsBlocks(join(pkgDir, "README.md"))[0]!,
};
const atSnippet = tsBlocks(join(pkgDir, "README.md")).find((b) => b.includes("africastalking("))!;

/**
 * Temp project whose tsconfig maps the published name "@promisechain/continuity" to this package's
 * TypeScript sources, so snippets type-check even when dist/ is not built yet (CI tests before build).
 */
function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "continuity-readme-"));
  execFileSync("mkdir", ["-p", join(dir, "node_modules")]);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "readme-snippets", private: true, type: "module" }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["node"],
        typeRoots: [join(pkgDir, "node_modules", "@types")],
        paths: { "@promisechain/continuity": [join(pkgDir, "src", "index.ts")] },
      },
      include: ["*.ts"],
    }),
  );
  return dir;
}

function typecheck(dir: string): { ok: boolean; output: string } {
  try {
    const output = execFileSync(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
    return { ok: true, output };
  } catch (e: any) {
    return { ok: false, output: String(e.stdout ?? "") + String(e.stderr ?? "") };
  }
}

describe("README snippets", () => {
  it("both quickstarts are identical and define their placeholders", () => {
    expect(quickstarts["root README"]).toBe(quickstarts["package README"]);
    for (const name of ["accountSid", "authToken", "verifySid", "userTypedCode"]) {
      expect(quickstarts["root README"]).toMatch(new RegExp(`const ${name} = "`));
    }
    expect(quickstarts["root README"]).toContain('const userTypedCode = "000000"');
  });

  for (const [name, snippet] of Object.entries(quickstarts)) {
    it(`${name} quickstart type-checks and runs as written (literal snippet)`, async () => {
      const dir = makeProject();
      try {
        writeFileSync(join(dir, "quickstart.ts"), snippet);
        const tc = typecheck(dir);
        expect(tc.output).toBe("");
        expect(tc.ok).toBe(true);

        // Run the literal snippet unchanged; capture the variables it declares.
        const probe = "\n;(globalThis as any).__quickstart = { s, r };\n";
        writeFileSync(join(dir, "quickstart-probe.ts"), snippet + probe);
        // Vitest (Vite) transforms the probe file and resolves "@promisechain/continuity" via the alias
        // in vitest.config.ts, so this runs without a prior build.
        await import(pathToFileURL(join(dir, "quickstart-probe.ts")).href);
        const { s, r } = (globalThis as any).__quickstart;
        expect(s.method).toBe("whatsapp_code");
        expect(s.next).toMatchObject({ type: "enter_code" });
        expect(r.verified).toBe(true);
        expect(r.hold).toMatchObject({ active: true, reason: "weak_first_proof" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("package README Africa's Talking example (incl. the webhook call with url) type-checks", () => {
    expect(atSnippet).toContain('v.webhook({ provider: "africastalking", url: req.originalUrl, body: req.body })');
    const dir = makeProject();
    try {
      const prelude = [
        'import type { Store } from "@promisechain/continuity";',
        "declare const myPersistentStore: Store;",
        "declare const hmacKey: Uint8Array;",
        "declare const app: { post(path: string, handler: (req: any, res: any) => Promise<void>): void };",
        "",
      ].join("\n");
      writeFileSync(join(dir, "africastalking.ts"), prelude + atSnippet);
      const tc = typecheck(dir);
      expect(tc.output).toBe("");
      expect(tc.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
