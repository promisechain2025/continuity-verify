import { afterAll, describe, expect, it } from "vitest";
import { Continuity, ContinuityError, postgresStore, redisStore, REDIS_INCR_SCRIPT, twilioVerify, type Store } from "../src/index.js";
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
/** Real servers: a longer TTL and fewer parallel calls, so loaded CI runners and connection limits don't flake. */
const real = { ttlMs: 1000, waitMs: 2500, concurrency: 20 };
const expectPass = (r: Awaited<ReturnType<typeof runStoreConformance>>) => {
  if (!r.passed) throw new Error(formatConformanceReport(r));
  expect(r.results.filter((x) => x.status === "skip")).toEqual([]);
};

describe("redisStore", () => {
  it("passes the store conformance kit (fake Redis), with a peer instance", async () => {
    const r = fakeRedis();
    expectPass(await runStoreConformance(redisStore({ send: r.send }), { name: "redis (fake)", peer: redisStore({ send: r.send }), ...fast }));
  });

  it("refuses a bad TTL or key before sending anything", async () => {
    const r = fakeRedis();
    const s = redisStore({ send: r.send });
    for (const ttl of [NaN, Infinity, 0, -1, 1e20]) {
      await expect(s.incr("k", ttl)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(s.set("k", 1, ttl)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    for (const key of ["a\u0000b", "\ud800", ""]) await expect(s.get(key)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(r.calls).toEqual([]);
    expect(() => redisStore({ send: r.send, prefix: "p\u0000" })).toThrow(ContinuityError);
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

  it("refuses a bad TTL or key before querying", async () => {
    let queries = 0;
    const s = postgresStore({ query: async () => (queries++, { rows: [] }) });
    for (const ttl of [NaN, Infinity, 0, -1, 1e16]) {
      await expect(s.incr("k", ttl)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(s.set("k", 1, ttl)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    await expect(s.get("a\u0000b")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(queries).toBe(0);
  });

  it("retries a write refused with a serialization failure (40001)", async () => {
    let calls = 0;
    const s = postgresStore({
      query: async () => {
        if (++calls <= 2) throw Object.assign(new Error("could not serialize access due to concurrent update"), { code: "40001" });
        return { rows: [{ n: "1" }] };
      },
    });
    expect(await s.incr("k", 1000)).toBe(1);
    expect(calls).toBe(3);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    const s = postgresStore({ query: async () => (calls++, Promise.reject(Object.assign(new Error("boom"), { code: "23505" }))) });
    await expect(s.incr("k", 1000)).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });
});

describe("the store conformance kit catches broken stores", () => {
  /** Backed by a shared map, like two servers on one database, but with the given incr. */
  function mapStore(shared: Map<string, { v: string; exp: number | null }>, opts: { atomicIncr: boolean; keepTtl?: boolean }): Store {
    let lock = Promise.resolve();
    const live = (k: string) => {
      const e = shared.get(k);
      if (e && e.exp !== null && e.exp <= Date.now()) shared.delete(k);
      return shared.get(k);
    };
    return {
      persistent: true,
      async get(k) {
        const e = live(k);
        return e ? JSON.parse(e.v) : undefined;
      },
      async set(k, v, ttl) {
        const old = live(k);
        shared.set(k, { v: JSON.stringify(v), exp: ttl ? Date.now() + ttl : opts.keepTtl && old ? old.exp : null });
      },
      async del(k) {
        shared.delete(k);
      },
      async incr(k, ttl) {
        if (opts.atomicIncr) {
          const e = live(k);
          const n = (e ? Number(JSON.parse(e.v)) : 0) + 1;
          shared.set(k, { v: String(n), exp: e ? e.exp : Date.now() + ttl });
          return n;
        }
        // GET, then SET behind a per-instance mutex: atomic in one process only.
        const run = lock.then(async () => {
          const e = live(k);
          await new Promise((r) => setTimeout(r, 1));
          const n = (e ? Number(JSON.parse(e.v)) : 0) + 1;
          shared.set(k, { v: String(n), exp: e ? e.exp : Date.now() + ttl });
          return n;
        });
        lock = run.then(() => undefined);
        return run;
      },
    };
  }
  const failed = (r: Awaited<ReturnType<typeof runStoreConformance>>) => r.results.filter((x) => x.status === "fail").map((x) => x.id);

  it("an incr that is atomic in one process only fails the peer check", async () => {
    const shared = new Map();
    const r = await runStoreConformance(mapStore(shared, { atomicIncr: false }), { peer: mapStore(shared, { atomicIncr: false }), concurrency: 20, ...fast });
    expect(failed(r)).toEqual(["store.incr_atomic_peer"]);
  });

  it("a per-process Map marked persistent fails the sharing check", async () => {
    const r = await runStoreConformance(mapStore(new Map(), { atomicIncr: true }), { peer: mapStore(new Map(), { atomicIncr: true }), ...fast });
    expect(failed(r)).toContain("store.shared");
  });

  it("a set that keeps the old TTL fails", async () => {
    const r = await runStoreConformance(mapStore(new Map(), { atomicIncr: true, keepTtl: true }), fast);
    expect(failed(r)).toEqual(["store.set_clears_ttl"]);
  });

  it("without a peer, the cross-instance checks are reported as skipped, not passed", async () => {
    const r = await runStoreConformance(mapStore(new Map(), { atomicIncr: false }), fast);
    expect(r.results.filter((x) => x.status === "skip").map((x) => x.id)).toEqual(["store.shared", "store.incr_atomic_peer"]);
  });
});

// Real servers: set REDIS_URL / DATABASE_URL (CI does, in the "stores" job). Skipped otherwise.
describe.skipIf(!process.env.REDIS_URL)("redisStore against a real Redis (REDIS_URL)", () => {
  const client = process.env.REDIS_URL ? respClient(process.env.REDIS_URL) : undefined;
  const client2 = process.env.REDIS_URL ? respClient(process.env.REDIS_URL) : undefined;
  afterAll(() => (client?.close(), client2?.close()));

  it("passes the store conformance kit, with a peer on a second connection", async () => {
    const prefix = `ct${Date.now().toString(36)}:`;
    expectPass(
      await runStoreConformance(redisStore({ send: client!.send, prefix }), { name: "redis (real)", peer: redisStore({ send: client2!.send, prefix }), ...real }),
    );
  }, 30_000);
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
    expectPass(await runStoreConformance(store, { name: "postgres (real)", peer: postgresStore(psqlClient(process.env.DATABASE_URL!), { table }), ...real }));
    await store.set("gone-soon", 1, 50);
    await new Promise((r) => setTimeout(r, 200));
    expect(await store.purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(await store.get("gone-soon")).toBeUndefined();
  }, 60_000);

  it("incr stays exact under REPEATABLE READ and SERIALIZABLE (serialization failures are retried)", async () => {
    for (const level of ["repeatable read", "serializable"]) {
      const store = postgresStore(psqlClient(process.env.DATABASE_URL!, { PGOPTIONS: `-c default_transaction_isolation=${level.replace(" ", "\\ ")}` }), { table });
      const k = `iso:${level}:${Date.now()}`;
      const got = await Promise.all(Array.from({ length: 20 }, () => store.incr(k, 60_000)));
      expect([...got].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    }
  }, 60_000);
});
