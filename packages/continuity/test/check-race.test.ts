import { describe, expect, it } from "vitest";
import { Continuity, createTestClock, type Provider } from "../src/index.js";

/** A provider whose check takes a while, so parallel checks overlap (as they do over a real network). */
function slowProvider(right = "123456") {
  const seen: string[] = [];
  const p: Provider = {
    name: "slow",
    methods: ["sms_code"],
    async start() {
      return { ref: "r1" };
    },
    async check({ code }) {
      seen.push(code ?? "");
      await new Promise((r) => setTimeout(r, 20));
      return { ok: code === right };
    },
  };
  return { p, seen };
}

describe("check: attempt limit under concurrency", () => {
  it("50 parallel wrong codes reach the provider at most maxAttempts (5) times", async () => {
    const { p, seen } = slowProvider();
    const v = new Continuity({ mode: "sandbox", clock: createTestClock(), providers: [p] });
    const s = await v.start("+15551234567", { appId: "x" });
    const out = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => v.check(s.id, { code: String(200000 + i) })));
    expect(seen.length).toBe(5);
    const refused = out.filter((o) => o.status === "rejected" && (o.reason as { code?: string }).code === "TOO_MANY_ATTEMPTS");
    expect(refused.length).toBe(45);
    // The verification is closed: even the right code is refused now.
    await expect(v.check(s.id, { code: "123456" })).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    expect(seen.length).toBe(5);
  });

  it("sequential behaviour is unchanged: 4 wrong codes, then the right one verifies", async () => {
    const { p } = slowProvider();
    const v = new Continuity({ mode: "sandbox", clock: createTestClock(), providers: [p] });
    const s = await v.start("+15551234567", { appId: "x" });
    for (let i = 0; i < 4; i++) expect((await v.check(s.id, { code: "000001" })).attemptsLeft).toBe(4 - i);
    const r = await v.check(s.id, { code: "123456" });
    expect(r.verified).toBe(true);
    expect(r.attemptsLeft).toBe(0);
  });
});
