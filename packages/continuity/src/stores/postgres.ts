import { ContinuityError } from "../errors.js";
import type { Store } from "../store.js";

/**
 * The one method this adapter needs from a Postgres client. A `pg` `Pool` or `Client`, and most
 * other drivers, already have it, so this package never imports a Postgres library.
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
  /** Deletes expired rows and returns how many. Expired rows are already invisible; run this on a schedule to reclaim space. */
  purgeExpired(): Promise<number>;
}

const IDENT = /^([A-Za-z_][A-Za-z0-9_]{0,62}\.)?[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * Postgres-backed `Store` for live mode. One table `(k text primary key, v jsonb, expires_at timestamptz)`.
 * TTLs use the database clock (`now()`); `incr` is a single `INSERT ... ON CONFLICT DO UPDATE`, so it is atomic.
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
  const live = "(expires_at IS NULL OR expires_at > now())";
  const msInterval = (p: string) => `now() + (${p}::bigint * interval '1 millisecond')`;

  return {
    persistent: true,
    async createTable() {
      await client.query(`CREATE TABLE IF NOT EXISTS ${t} (k text PRIMARY KEY, v jsonb NOT NULL, expires_at timestamptz)`);
      await client.query(`CREATE INDEX IF NOT EXISTS ${index} ON ${t} (expires_at) WHERE expires_at IS NOT NULL`);
    },
    async purgeExpired() {
      const r = await client.query(`WITH d AS (DELETE FROM ${t} WHERE expires_at IS NOT NULL AND expires_at <= now() RETURNING 1) SELECT count(*)::int AS n FROM d`);
      return Number(r.rows[0]?.n ?? 0);
    },
    async get<T>(key: string): Promise<T | undefined> {
      const r = await client.query(`SELECT v::text AS v FROM ${t} WHERE k = $1 AND ${live}`, [key]);
      const v = r.rows[0]?.v;
      return v === undefined || v === null ? undefined : (JSON.parse(String(v)) as T);
    },
    async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
      // "0" means no expiry (every parameter stays a plain string, which any driver can send).
      const ttl = ttlMs ? String(Math.max(1, Math.ceil(ttlMs))) : "0";
      await client.query(
        `INSERT INTO ${t} (k, v, expires_at) VALUES ($1, $2::jsonb, CASE WHEN $3::bigint = 0 THEN NULL ELSE ${msInterval("$3")} END)
         ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires_at = EXCLUDED.expires_at`,
        [key, JSON.stringify(value), ttl],
      );
    },
    async del(key: string): Promise<void> {
      await client.query(`DELETE FROM ${t} WHERE k = $1`, [key]);
    },
    async incr(key: string, ttlMs: number): Promise<number> {
      // A row that has expired but not been purged yet counts as absent: restart at 1 with a fresh expiry.
      const r = await client.query(
        `INSERT INTO ${t} AS s (k, v, expires_at) VALUES ($1, '1'::jsonb, ${msInterval("$2")})
         ON CONFLICT (k) DO UPDATE SET
           v = CASE WHEN s.expires_at IS NOT NULL AND s.expires_at <= now() THEN '1'::jsonb
                    ELSE to_jsonb((s.v #>> '{}')::bigint + 1) END,
           expires_at = CASE WHEN s.expires_at IS NOT NULL AND s.expires_at <= now() THEN EXCLUDED.expires_at
                             ELSE s.expires_at END
         RETURNING (v #>> '{}') AS n`,
        [key, String(Math.max(1, Math.ceil(ttlMs)))],
      );
      const n = Number(r.rows[0]?.n);
      if (!Number.isSafeInteger(n)) throw new ContinuityError("PROVIDER_ERROR", "postgresStore: incr returned a non-integer");
      return n;
    },
  };
}
