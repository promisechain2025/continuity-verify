import { afterAll, describe, expect, it } from "vitest";
import { Continuity, ContinuityError, postgresStore, redisStore, REDIS_INCR_SCRIPT, twilioVerify } from "../src/index.js";
import { formatConformanceReport, runStoreConformance } from "../src/testing.js";
import { psqlClient, respClient } from "./store-clients.js";

/** In-memory stand-in for a Redis server: GET, SET [PX], DEL and the adapter's INCR script. */
function fakeRedis() {
  const data = new Map<string, { v: string; exp: number | null }>();
  const calls: string[][] = [];
  const live = (k: string) => {
    const e = data.get(k);
    if (e && e.exp !== null && e.exp <= Date.now()) data.delete(k);
    return data.get(k);
  };
  const send = async (args: string[]): Promise<unknown> => {
    calls.push(args);
    const [cmd, k, ...rest] = args;
    switch (cmd) {
      case "GET":
        return live(k!)?.v ?? null;
      case "SET": {
        data.set(k!, { v: rest[0]!, exp: rest[1] === "PX" ? Date.now() + Number(rest[2]) : null });
        return "OK";
      }
      case "DEL":
        return data.delete(k!) ? 1 : 0;
      case "EVAL": {
        if (k !== REDIS_INCR_SCRIPT) throw new Error("unknown script");
        const key = rest[1]!;
        const e = live(key);
        const n = (e ? Number(e.v) : 0) + 1;
        data.set(key, { v: String(n), exp: e ? e.exp : Date.now() + Number(rest[2]) });
        return n;
      }
      default:
        throw new Error(`fake redis: ${cmd} not supported`);
    }
  };
  return { send, calls };
}

const fast = { ttlMs: 80, waitMs: 250 };
const expectPass = (r: Awaited<ReturnType<typeof runStoreConformance>>) => {
  if (!r.passed) throw new Error(formatConformanceReport(r));
  expect(r.results.filter((x) => x.status === "skip")).toEqual([]);
};

describe("redisStore", () => {
  it("passes the store conformance kit (fake Redis)", async () => {
    expectPass(await runStoreConformance(redisStore({ send: fakeRedis().send }), { name: "redis (fake)", ...fast }));
  });

  it("sends prefixed keys, JSON values, PX expiries and the INCR script", async () => {
    const r = fakeRedis();
    const s = redisStore({ send: r.send, prefix: "app1:" });
    await s.set("a", { x: 1 }, 1500.2);
    await s.set("b", "y");
    await s.incr("c", 60_000);
    expect(r.calls).toEqual([
      ["SET", "app1:a", '{"x":1}', "PX", "1501"],
      ["SET", "app1:b", '"y"'],
      ["EVAL", REDIS_INCR_SCRIPT, "1", "app1:c", "60000"],
    ]);
  });

  it("rejects a missing send function and a non-integer INCR reply", async () => {
    expect(() => redisStore({} as never)).toThrow(ContinuityError);
    const s = redisStore({ send: async () => "not-a-number" });
    await expect(s.incr("k", 1000)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("is accepted by live mode (persistent: true)", () => {
    const store = redisStore({ send: fakeRedis().send });
    const provider = twilioVerify({ accountSid: "AC" + "0".repeat(32), authToken: "t".repeat(32), fetch: async () => new Response("{}") });
    expect(() => new Continuity({ mode: "live", store, hmacKey: new Uint8Array(32).fill(7), providers: [provider] })).not.toThrow();
  });
});

describe("postgresStore", () => {
  it("rejects a client without query() and an unsafe table name", () => {
    expect(() => postgresStore({} as never)).toThrow(ContinuityError);
    for (const table of ["a-b", "x; DROP TABLE y", "1abc", "a.b.c", ""]) {
      expect(() => postgresStore({ query: async () => ({ rows: [] }) }, { table })).toThrow(/plain identifier/);
    }
    expect(() => postgresStore({ query: async () => ({ rows: [] }) }, { table: "app.continuity_kv" })).not.toThrow();
  });

  it("sends only string parameters (any driver can bind them)", async () => {
    const seen: unknown[][] = [];
    const s = postgresStore({
      query: async (_t, p = []) => {
        seen.push(p);
        return { rows: [{ n: "1", v: '"x"' }] };
      },
    });
    await s.set("k", { a: 1 });
    await s.set("k", "v", 250);
    await s.get("k");
    await s.incr("k", 1000);
    await s.del("k");
    for (const p of seen) for (const v of p) expect(typeof v).toBe("string");
    expect(seen[0]).toEqual(["k", '{"a":1}', "0"]);
    expect(seen[1]).toEqual(["k", '"v"', "250"]);
  });
});

// Real servers: set REDIS_URL / DATABASE_URL (CI does, in the "stores" job). Skipped otherwise.
describe.skipIf(!process.env.REDIS_URL)("redisStore against a real Redis (REDIS_URL)", () => {
  const client = process.env.REDIS_URL ? respClient(process.env.REDIS_URL) : undefined;
  afterAll(() => client?.close());

  it("passes the store conformance kit", async () => {
    const prefix = `ct${Date.now().toString(36)}:`;
    expectPass(await runStoreConformance(redisStore({ send: client!.send, prefix }), { name: "redis (real)" }));
  });
});

describe.skipIf(!process.env.DATABASE_URL)("postgresStore against a real Postgres (DATABASE_URL)", () => {
  const db = process.env.DATABASE_URL ? psqlClient(process.env.DATABASE_URL) : undefined;
  const table = `continuity_test_${Date.now().toString(36)}`;
  afterAll(async () => {
    await db?.query(`DROP TABLE IF EXISTS ${table}`);
  });

  it("creates its table, passes the store conformance kit, and purges expired rows", async () => {
    const store = postgresStore(db!, { table });
    await store.createTable();
    await store.createTable(); // idempotent
    expectPass(await runStoreConformance(store, { name: "postgres (real)" }));
    await store.set("gone-soon", 1, 50);
    await new Promise((r) => setTimeout(r, 200));
    expect(await store.purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(await store.get("gone-soon")).toBeUndefined();
  }, 30_000);
});
