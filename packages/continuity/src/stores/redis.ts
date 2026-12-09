import { ContinuityError } from "../errors.js";
import type { Store } from "../store.js";
import { checkKey, ttlArg } from "./common.js";

/**
 * Redis-backed `Store` for live mode. Zero dependencies: you pass a function that sends one
 * Redis command with the client you already use, so this package never imports a Redis library.
 *
 * ```ts
 * // ioredis
 * const store = redisStore({ send: (args) => redis.call(args[0]!, ...args.slice(1)) });
 * // node-redis v4 or later (a single client; for a cluster client, pass the key so it can route:
 * // (args) => cluster.sendCommand(args[0] === "EVAL" ? args[3] : args[1], false, args))
 * const store = redisStore({ send: (args) => client.sendCommand(args) });
 * ```
 *
 * Values are stored as JSON strings. TTLs use Redis time
 * (`SET ... PX`). `incr` is one Lua script on one key, so the increment and the first-time expiry
 * are atomic, and it is Cluster-safe. Durability is Redis's: run it with AOF (`appendonly yes`)
 * and `maxmemory-policy noeviction`, or a restart or eviction forgets holds and limits.
 */
export interface RedisStoreOptions {
  /** Sends one command (for example `["GET", "key"]`) and resolves with Redis's reply. */
  send(args: string[]): Promise<unknown>;
  /** Prepended to every key. Default "continuity:". Use one prefix per app and environment. */
  prefix?: string;
}

/** INCR, and on the first increment set the expiry. Returns the new value. */
export const REDIS_INCR_SCRIPT =
  "local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return n";

export function redisStore(opts: RedisStoreOptions): Store {
  if (!opts || typeof opts.send !== "function") {
    throw new ContinuityError("INVALID_CONFIG", "redisStore needs a send(args) function that runs one Redis command");
  }
  const prefix = opts.prefix ?? "continuity:";
  if (typeof prefix !== "string") throw new ContinuityError("INVALID_CONFIG", "redisStore prefix must be a string");
  if (prefix !== "") checkKey("redisStore", prefix);
  const k = (key: string) => prefix + checkKey("redisStore", key);

  return {
    persistent: true,
    async get<T>(key: string): Promise<T | undefined> {
      const v = await opts.send(["GET", k(key)]);
      if (v === null || v === undefined) return undefined;
      return JSON.parse(typeof v === "string" ? v : String(v)) as T;
    },
    async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
      const json = JSON.stringify(value); // lone surrogates come out escaped
      // A set without a TTL clears any earlier TTL (plain SET does), as MemoryStore does.
      await opts.send(ttlMs === undefined ? ["SET", k(key), json] : ["SET", k(key), json, "PX", ttlArg("redisStore", ttlMs)]);
    },
    async del(key: string): Promise<void> {
      await opts.send(["DEL", k(key)]);
    },
    async incr(key: string, ttlMs: number): Promise<number> {
      const n = Number(await opts.send(["EVAL", REDIS_INCR_SCRIPT, "1", k(key), ttlArg("redisStore", ttlMs)]));
      if (!Number.isSafeInteger(n)) throw new ContinuityError("PROVIDER_ERROR", "redisStore: INCR returned a non-integer");
      return n;
    },
  };
}

