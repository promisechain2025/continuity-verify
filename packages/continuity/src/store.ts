import type { Clock } from "./clock.js";

/**
 * Minimal key-value store. Values must be JSON-serialisable. The library never
 * writes a plain phone number into it, only keyed hashes.
 *
 * In live mode use a shared, persistent store: holds, no-downgrade floors and
 * breakers live here, so an in-memory store would forget them on restart.
 */
export interface Store {
  /** Must be true for live mode: the data survives restarts and is shared by every instance. */
  readonly persistent?: boolean;
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Atomically add 1 and return the new value. The TTL is set on first increment. */
  incr(key: string, ttlMs: number): Promise<number>;
}

export class MemoryStore implements Store {
  /** Never persistent: live mode refuses it. */
  readonly persistent: boolean = false;
  private data = new Map<string, { v: string; exp: number | null }>();
  constructor(private clock: Clock) {}

  private live(key: string) {
    const e = this.data.get(key);
    if (!e) return undefined;
    if (e.exp !== null && e.exp <= this.clock.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const e = this.live(key);
    return e ? (JSON.parse(e.v) as T) : undefined;
  }

  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.data.set(key, { v: JSON.stringify(value), exp: ttlMs ? this.clock.now() + ttlMs : null });
  }

  async del(key: string): Promise<void> {
    this.data.delete(key);
  }

  async incr(key: string, ttlMs: number): Promise<number> {
    const e = this.live(key);
    const n = e ? Number(JSON.parse(e.v)) + 1 : 1;
    this.data.set(key, { v: JSON.stringify(n), exp: e ? e.exp : this.clock.now() + ttlMs });
    return n;
  }

  /** For tests: everything currently stored, serialised. */
  dump(): string {
    return JSON.stringify([...this.data.entries()]);
  }
}
