import { ContinuityError } from "../errors.js";
import type { Store } from "../store.js";
import { checkKey, ttlArg } from "./common.js";

/**
 * The one method this adapter needs from a Postgres client. A `pg` `Pool` or `Client` has it; for
 * other drivers, wrap their query call in this shape. This package never imports a Postgres library.
 */
export interface PgQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface PostgresStoreOptions {
  /** Table name, optionally schema-qualified. Default "continuity_store". Letters, digits and _ only. */
  table?: string;
}

export interface PostgresStore extends Store {
  /** Creates the table and its expiry index if they don't exist. Run it once at deploy time. */
  createTable(): Promise<void>;
  /** Deletes expired rows (in batches of 10,000) and returns how many. Expired rows are already invisible; run this on a schedule to reclaim space. */
  purgeExpired(): Promise<number>;
}

const IDENT = /^([A-Za-z_][A-Za-z0-9_]{0,62}\.)?[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * Postgres-backed `Store` for live mode. One table `(k text primary key, v text, expires_at timestamptz)`;
 * values are JSON text (not `jsonb`, which refuses `\u0000` and lone surrogates that the other stores keep).
 * TTLs use the database clock (`clock_timestamp()`); `incr` is a single `INSERT ... ON CONFLICT DO UPDATE`,
 * so it is atomic under READ COMMITTED, the default. Under REPEATABLE READ or SERIALIZABLE, Postgres can
 * refuse a concurrent write with a serialization failure (40001); every write is retried a few times.
 *
 * ```ts
 * import pg from "pg";
 * const store = postgresStore(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
 * await store.createTable(); // once
 * ```
 */
export function postgresStore(client: PgQueryable, opts: PostgresStoreOptions = {}): PostgresStore {
  if (!client || typeof client.query !== "function") {
    throw new ContinuityError("INVALID_CONFIG", "postgresStore needs a client with query(text, params), such as a pg Pool");
  }
  const table = opts.table ?? "continuity_store";
  if (!IDENT.test(table)) {
    throw new ContinuityError("INVALID_CONFIG", "postgresStore table must be a plain identifier, optionally schema-qualified (letters, digits, _)");
  }
  const t = table;
  const index = `${table.replace(/^.*\./, "")}_expires_idx`;
  const live = "(expires_at IS NULL OR expires_at > clock_timestamp())";
  const msInterval = (p: string) => `clock_timestamp() + (${p}::bigint * interval '1 millisecond')`;
  const k = (key: string) => checkKey("postgresStore", key);
  /** Retries a write on a serialization failure or deadlock (40001, 40P01), which only stricter isolation levels raise. */
  async function write(text: string, params: unknown[]) {
    for (let i = 0; ; i++) {
      try {
        return await client.query(text, params);
      } catch (e) {
        const code = (e as { code?: unknown })?.code;
        const retryable = code === "40001" || code === "40P01" || /could not serialize access|deadlock detected/.test(String((e as Error)?.message));
        if (!retryable || i >= 7) throw e;
        await new Promise((r) => setTimeout(r, Math.random() * 5 * 2 ** i));
      }
    }
  }

  return {
    persistent: true,
    async createTable() {
      await client.query(`CREATE TABLE IF NOT EXISTS ${t} (k text PRIMARY KEY, v text NOT NULL, expires_at timestamptz)`);
      await client.query(`CREATE INDEX IF NOT EXISTS ${index} ON ${t} (expires_at) WHERE expires_at IS NOT NULL`);
    },
    async purgeExpired() {
      let total = 0;
      for (;;) {
        const r = await write(
          `WITH d AS (DELETE FROM ${t} WHERE k IN (SELECT k FROM ${t} WHERE expires_at IS NOT NULL AND expires_at <= clock_timestamp() LIMIT 10000) RETURNING 1) SELECT count(*)::int AS n FROM d`,
          [],
        );
        const n = Number(r.rows[0]?.n ?? 0);
        total += n;
        if (n < 10000) return total;
      }
    },
    async get<T>(key: string): Promise<T | undefined> {
      const r = await client.query(`SELECT v FROM ${t} WHERE k = $1 AND ${live}`, [k(key)]);
      const v = r.rows[0]?.v;
      return v === undefined || v === null ? undefined : (JSON.parse(String(v)) as T);
    },
    async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
      // "0" means no expiry (every parameter stays a plain string, which any driver can send).
      // A set without a TTL clears any earlier TTL.
      const ttl = ttlMs === undefined ? "0" : ttlArg("postgresStore", ttlMs);
      await write(
        `INSERT INTO ${t} (k, v, expires_at) VALUES ($1, $2, CASE WHEN $3::bigint = 0 THEN NULL ELSE ${msInterval("$3")} END)
         ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires_at = EXCLUDED.expires_at`,
        [k(key), JSON.stringify(value), ttl],
      );
    },
    async del(key: string): Promise<void> {
      await write(`DELETE FROM ${t} WHERE k = $1`, [k(key)]);
    },
    async incr(key: string, ttlMs: number): Promise<number> {
      // A row that has expired but not been purged yet counts as absent: restart at 1 with a fresh expiry.
      const r = await write(
        `INSERT INTO ${t} AS s (k, v, expires_at) VALUES ($1, '1', ${msInterval("$2")})
         ON CONFLICT (k) DO UPDATE SET
           v = CASE WHEN s.expires_at IS NOT NULL AND s.expires_at <= clock_timestamp() THEN '1'
                    ELSE (s.v::bigint + 1)::text END,
           expires_at = CASE WHEN s.expires_at IS NOT NULL AND s.expires_at <= clock_timestamp() THEN EXCLUDED.expires_at
                             ELSE s.expires_at END
         RETURNING v AS n`,
        [k(key), ttlArg("postgresStore", ttlMs)],
      );
      const n = Number(r.rows[0]?.n);
      if (!Number.isSafeInteger(n)) throw new ContinuityError("PROVIDER_ERROR", "postgresStore: incr returned a non-integer");
      return n;
    },
  };
}
