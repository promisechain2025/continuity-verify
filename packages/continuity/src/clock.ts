/** One clock for every time-based rule (holds, expiry, caches, rate limits). */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses "90s", "10m", "24h", "7d" or a number of milliseconds. */
export function parseDuration(d: string | number): number {
  if (typeof d === "number") return d;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(d.trim());
  if (!m) throw new Error(`bad duration: ${d}`);
  return Number(m[1]) * (UNITS[m[2] as string] as number);
}

export interface TestClock extends Clock {
  advance(d: string | number): void;
  set(t: Date | number): void;
}

export function createTestClock(start: Date | number = Date.UTC(2026, 11, 7, 12, 0, 0)): TestClock {
  let t = typeof start === "number" ? start : start.getTime();
  return {
    now: () => t,
    advance: (d) => {
      t += parseDuration(d);
    },
    set: (v) => {
      t = typeof v === "number" ? v : v.getTime();
    },
  };
}
