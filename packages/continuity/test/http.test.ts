import { describe, expect, it } from "vitest";
import { neverReachedServer } from "../src/providers/http.js";

const fetchFailed = (cause: unknown) => Object.assign(new TypeError("fetch failed"), { cause });

describe("neverReachedServer", () => {
  it("accepts not-sent codes on cause, deeper in the cause chain, and in AggregateError members", () => {
    expect(neverReachedServer(fetchFailed({ code: "ECONNREFUSED" }))).toBe(true);
    expect(neverReachedServer(fetchFailed({ cause: { code: "ENOTFOUND" } }))).toBe(true);
    const agg = new AggregateError([Object.assign(new Error("v6"), { code: "ECONNREFUSED" }), Object.assign(new Error("v4"), { code: "EHOSTUNREACH" })]);
    expect(neverReachedServer(fetchFailed(agg))).toBe(true);
  });

  it("is conservative: anything that may have reached the server is false", () => {
    expect(neverReachedServer(fetchFailed({ code: "ECONNRESET" }))).toBe(false);
    expect(neverReachedServer(new TypeError("fetch failed"))).toBe(false);
    expect(neverReachedServer(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe(false);
    expect(neverReachedServer(undefined)).toBe(false);
    // One member that may have connected makes the whole AggregateError unsafe.
    const mixed = new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" }), Object.assign(new Error("b"), { code: "ECONNRESET" })]);
    expect(neverReachedServer(fetchFailed(mixed))).toBe(false);
    expect(neverReachedServer(fetchFailed(new AggregateError([])))).toBe(false);
    // A cyclic cause chain terminates.
    const loop: { code?: string; cause?: unknown } = {};
    loop.cause = loop;
    expect(neverReachedServer(fetchFailed(loop))).toBe(false);
  });
});
