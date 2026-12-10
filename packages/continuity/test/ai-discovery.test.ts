import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(pkgDir, "../..");
const read = (p: string) => readFileSync(p, "utf8");

describe("AI discovery files", () => {
  it("llms.txt and llms-full.txt in the package are identical to the repo-root copies", () => {
    for (const f of ["llms.txt", "llms-full.txt"]) {
      expect(read(join(pkgDir, f))).toBe(read(join(repoRoot, f)));
    }
  });

  it("llms.txt follows the convention: H1 first, then a blockquote summary", () => {
    const lines = read(join(repoRoot, "llms.txt")).split("\n").filter((l) => l.trim() !== "");
    expect(lines[0]).toMatch(/^# /);
    expect(lines[1]).toMatch(/^> /);
  });

  it("the package ships llms.txt and llms-full.txt", () => {
    const pkg = JSON.parse(read(join(pkgDir, "package.json"))) as { files: string[] };
    expect(pkg.files).toEqual(expect.arrayContaining(["llms.txt", "llms-full.txt"]));
  });

  it("relative links in llms.txt and llms-full.txt point to files that exist", () => {
    for (const f of ["llms.txt", "llms-full.txt"]) {
      const md = read(join(repoRoot, f));
      for (const m of md.matchAll(/\]\(([^)]+)\)/g)) {
        const target = m[1]!;
        if (/^https?:/.test(target)) continue;
        expect(existsSync(join(repoRoot, target)), `${f}: missing ${target}`).toBe(true);
      }
    }
  });
});
