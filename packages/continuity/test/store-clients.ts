import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import type { PgQueryable } from "../src/index.js";

/**
 * Test-only database clients with no npm dependencies, so the store adapters can be run against
 * real Redis and Postgres servers in CI. Not shipped.
 */

/** Minimal RESP2 client: one connection, commands answered in order. */
export function respClient(url: string): { send(args: string[]): Promise<unknown>; close(): void } {
  const u = new URL(url);
  const sock: Socket = connect(Number(u.port || 6379), u.hostname);
  const waiting: Array<{ ok: (v: unknown) => void; fail: (e: Error) => void }> = [];
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const r = parse(buf, 0);
      if (!r) break;
      buf = buf.subarray(r.end);
      const w = waiting.shift();
      if (r.value instanceof Error) w?.fail(r.value);
      else w?.ok(r.value);
    }
  });
  sock.on("error", (e) => waiting.splice(0).forEach((w) => w.fail(e)));
  return {
    send(args) {
      return new Promise((ok, fail) => {
        waiting.push({ ok, fail });
        let out = `*${args.length}\r\n`;
        for (const a of args) out += `$${Buffer.byteLength(a)}\r\n${a}\r\n`;
        sock.write(out);
      });
    },
    close: () => void sock.end(),
  };
}

function parse(b: Buffer, i: number): { value: unknown; end: number } | null {
  const nl = b.indexOf("\r\n", i);
  if (nl < 0) return null;
  const line = b.toString("utf8", i + 1, nl);
  const next = nl + 2;
  switch (String.fromCharCode(b[i]!)) {
    case "+": return { value: line, end: next };
    case "-": return { value: new Error(line), end: next };
    case ":": return { value: Number(line), end: next };
    case "$": {
      const len = Number(line);
      if (len < 0) return { value: null, end: next };
      if (b.length < next + len + 2) return null;
      return { value: b.toString("utf8", next, next + len), end: next + len + 2 };
    }
    case "*": {
      const n = Number(line);
      if (n < 0) return { value: null, end: next };
      const arr: unknown[] = [];
      let at = next;
      for (let k = 0; k < n; k++) {
        const r = parse(b, at);
        if (!r) return null;
        arr.push(r.value);
        at = r.end;
      }
      return { value: arr, end: at };
    }
    default: throw new Error("bad RESP reply");
  }
}

/** PgQueryable over the psql CLI: each query is one psql run, parameters sent with \bind. */
export function psqlClient(url: string, env: Record<string, string> = {}): PgQueryable {
  const quote = (v: unknown) => `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/\n/g, "\\n")}'`;
  return {
    query(text, params = []) {
      const script = params.length ? `${text} \\bind ${params.map(quote).join(" ")} \\g\n` : `${text};\n`;
      return new Promise((ok, fail) => {
        const p = spawn("psql", [url, "-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("error", fail);
        p.on("close", (code) => (code === 0 ? ok({ rows: csvRows(out) }) : fail(new Error(err.trim() || `psql exited ${code}`))));
        p.stdin.end(script);
      });
    },
  };
}

function csvRows(text: string): Array<Record<string, unknown>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n") row.push(cell), rows.push(row), (row = []), (cell = "");
    else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const [head, ...body] = rows;
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
