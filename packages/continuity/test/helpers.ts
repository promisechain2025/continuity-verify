import { Continuity, createTestClock, MemoryStore, type Clock, type ContinuityOptions } from "../src/index.js";

/** Stands in for a real database in live-mode tests. */
export class PersistentTestStore extends MemoryStore {
  override readonly persistent: boolean = true;
  constructor(clock: Clock) {
    super(clock);
  }
}

export function make(opts: ContinuityOptions = {}) {
  const clock = createTestClock();
  const store = new MemoryStore(clock);
  const v = new Continuity({ clock, store, ...(opts.providers ? { mode: "sandbox" as const } : {}), ...opts });
  const events: Array<{ name: string; e: unknown }> = [];
  for (const name of ["hold.started", "hold.cleared", "veto.received", "breaker.tripped"] as const) {
    v.on(name, (e) => events.push({ name, e }));
  }
  return { v, clock, store, events };
}

export const KE = "+254712345678";
export const KE2 = "+254712345679";
export const US = "+14155550123";
