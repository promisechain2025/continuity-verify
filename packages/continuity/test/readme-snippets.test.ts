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
const PRELUDE = [
  'import type { Store } from "@promisechain/continuity";',
  "declare const myPersistentStore: Store;",
  "declare const hmacKey: Uint8Array;",
  "declare const app: { post(path: string, handler: (req: any, res: any) => Promise<void>): void };",
  "",
].join("\n");

/** Names a README example uses without defining; declared only when the example does not define them. */
function preludeFor(block: string): string {
  const extra: string[] = [];
  if (/\bmyProvider\b/.test(block) && !/const myProvider\b/.test(block)) extra.push('import type { Provider } from "@promisechain/continuity";', "declare const myProvider: Provider;");
  if (/\bfakeBackend\b/.test(block)) extra.push("declare const fakeBackend: { sends(): number; setMode(m: string): void; lastCode(): string };");
  return PRELUDE + extra.join("\n") + "\n";
}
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
        paths: {
          "@promisechain/continuity": [join(pkgDir, "src", "index.ts")],
          "@promisechain/continuity/testing": [join(pkgDir, "src", "testing.ts")],
        },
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
        // The simulated Twilio config does what twilioVerify() does live: SMS code only, no lookup.
        expect(s.method).toBe("sms_code");
        expect(s.next).toMatchObject({ type: "enter_code" });
        expect(r.verified).toBe(true);
        expect(r.simEpochStatus).toBe("unknown");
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

  it("every other package README ts example type-checks (placeholders come from a shared prelude)", () => {
    const blocks = tsBlocks(join(pkgDir, "README.md")).slice(1);
    expect(blocks.length).toBeGreaterThanOrEqual(5);
    const dir = makeProject();
    try {
      blocks.forEach((b, i) => writeFileSync(join(dir, `readme-${i}.ts`), preludeFor(b) + b));
      const tc = typecheck(dir);
      expect(tc.output).toBe("");
      expect(tc.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the README 'Bring your own provider' section exists and states the router keeps the safety decisions", () => {
    const md = readFileSync(join(pkgDir, "README.md"), "utf8");
    expect(md).toContain("## Bring your own provider");
    expect(md).toMatch(/cannot bypass the router/);
    expect(md).toContain("@promisechain/continuity/testing");
    expect(md).toContain("docs/CUSTOM_PROVIDERS.md");
  });
});

describe("docs/CUSTOM_PROVIDERS.md examples", () => {
  const docBlocks = tsBlocks(join(repoRoot, "docs", "CUSTOM_PROVIDERS.md"));

  it("all examples type-check, with the worked example as ./acme-sms", () => {
    const worked = docBlocks.find((b) => b.includes("export function acmeSms("))!;
    expect(worked).toBeDefined();
    expect(worked.split("\n").length).toBeLessThanOrEqual(45); // "about 40 lines"
    const dir = makeProject();
    try {
      writeFileSync(join(dir, "acme-sms.ts"), worked);
      docBlocks.forEach((b, i) => {
        if (b !== worked) writeFileSync(join(dir, `doc-${i}.ts`), b);
      });
      const tc = typecheck(dir);
      expect(tc.output).toBe("");
      expect(tc.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the worked example passes the conformance kit exactly as the guide shows it", async () => {
    const worked = docBlocks.find((b) => b.includes("export function acmeSms("))!;
    const conf = docBlocks.find((b) => b.includes("export async function checkAcmeSms("))!;
    const dir = makeProject();
    const realFetch = globalThis.fetch;
    try {
      writeFileSync(join(dir, "acme-sms.ts"), worked);
      writeFileSync(join(dir, "conformance.ts"), conf);
      const mod = await import(pathToFileURL(join(dir, "conformance.ts")).href);
      const report = await mod.checkAcmeSms();
      expect(report.passed).toBe(true);
      expect(report.results.filter((r: { status: string }) => r.status === "skip")).toEqual([]);
      expect(report.results.length).toBeGreaterThanOrEqual(15);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("states the key promises plainly", () => {
    const md = readFileSync(join(repoRoot, "docs", "CUSTOM_PROVIDERS.md"), "utf8");
    expect(md).toMatch(/\*\*You choose the provider\.\*\*/);
    expect(md).toMatch(/All safety decisions stay in the router/);
    expect(md).toMatch(/Live-verified once/);
    expect(md).toMatch(/live test pending/);
    expect(md).not.toMatch(/Mock-tested only/);
  });
});
