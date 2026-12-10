import { ContinuityError, type ErrorCode } from "./errors.js";
import { CODE_METHODS, LADDER, type Method, type Provider, type ProviderStartResult } from "./types.js";
import type { Store } from "./store.js";

/**
 * Provider conformance kit: `import { runProviderConformance } from "@promisechain/continuity/testing"`.
 *
 * It checks that a `Provider` (yours or a built-in adapter) behaves the way the router relies on.
 * It does not call any real service: you pass a provider wired to a fake backend (a mocked
 * `fetch`, a local test server, an in-memory fake) and tell the kit how to put that backend into
 * each situation. It has no test-framework dependency; use it from vitest, jest, node:test or a
 * plain script. See docs/CUSTOM_PROVIDERS.md.
 */

export interface ConformanceCodeHandle {
  /** The code the fake backend sent. Called after `start`, so it can read what was "sent". */
  code(): string;
}

type Arrange = () => void | Promise<void>;

export interface ConformanceOptions {
  /** A valid E.164 number to use. Default "+14155550123". */
  phone?: string;
  /** The code method to test. Default: the first of `sms_code`, `whatsapp_code` that the provider declares. */
  method?: Method;
  /**
   * Every secret the provider was configured with (API keys, tokens, passwords). No error message
   * may contain any of them.
   */
  secrets: string[];
  /**
   * Cumulative number of "send a code" requests that have reached your fake backend. The kit
   * compares before and after each call to catch duplicate sends.
   */
  sends(): number;
  arrange: {
    /**
     * Put the backend in normal mode. After the kit calls `start`, `code()` must return the code the
     * backend (or the provider) sent, and the backend must accept exactly that code and reject others.
     */
    success(): ConformanceCodeHandle | Promise<ConformanceCodeHandle>;
    /** The backend refuses the number (a "bad number" answer). `start` must reject with `INVALID_PHONE`. */
    invalidPhone?: Arrange;
    /** The backend refuses the credentials (401/403 style). `start` must reject with `PROVIDER_ERROR` or `INVALID_CONFIG`. */
    authFailure?: Arrange;
    /** The backend says "too many requests". `start` must reject with `RATE_LIMITED`. */
    rateLimited?: Arrange;
    /**
     * The backend answers HTTP 5xx (and keeps doing so). `start` must reject with `PROVIDER_ERROR`
     * and must not send again: a 5xx can follow a message that was already sent.
     */
    serverError?: Arrange;
    /**
     * The backend receives the send request (count it in `sends()`) but the answer is lost: make your
     * fake `fetch` throw an Error named "TimeoutError" after counting. `start` must reject with
     * `PROVIDER_ERROR` and must not send again.
     */
    timeout?: Arrange;
    /**
     * Like `timeout`, but the connection is reset after the request was sent: throw
     * `new TypeError("fetch failed", { cause: { code: "ECONNRESET" } })` after counting.
     * `start` must reject with `PROVIDER_ERROR` and must not send again.
     */
    connectionReset?: Arrange;
  };
  /**
   * Checks to skip, by id, with the reason. Use sparingly (for example `start.rejects_bad_phone` for a
   * provider that leaves number validation to the backend). Skipped checks are listed in the report.
   */
  skip?: Record<string, string>;
}

export interface ConformanceResult {
  id: string;
  title: string;
  status: "pass" | "fail" | "skip";
  detail?: string;
}

export interface ConformanceReport {
  provider: string;
  /** True when no check failed (skipped checks do not fail). */
  passed: boolean;
  results: ConformanceResult[];
}

const KNOWN_METHODS = new Set<string>(LADDER as readonly string[]);
const START_RESULT_KEYS = new Set(["ref", "target", "proved", "codeLength"]);

/** Runs every check and returns the report. Never throws for a failed check. */
export async function runProviderConformance(provider: Provider, opts: ConformanceOptions): Promise<ConformanceReport> {
  const results: ConformanceResult[] = [];
  const phone = opts.phone ?? "+14155550123";
  const secrets = opts.secrets.filter((s) => typeof s === "string" && s.length >= 4);
  const phoneDigits = phone.replace(/\D/g, "");

  async function check(id: string, title: string, fn: () => Promise<void> | void): Promise<void> {
    const reason = opts.skip?.[id];
    if (reason !== undefined) {
      results.push({ id, title, status: "skip", detail: `skipped: ${reason}` });
      return;
    }
    try {
      await fn();
      results.push({ id, title, status: "pass" });
    } catch (e) {
      results.push({ id, title, status: "fail", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  const skipped = (id: string, title: string, why: string) => results.push({ id, title, status: "skip", detail: why });
  const must = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg);
  };

  let seq = 0;
  const nextId = () => `conf_${Date.now().toString(36)}_${++seq}`;

  const method: Method | undefined =
    opts.method ?? (CODE_METHODS as readonly Method[]).find((m) => provider.methods?.includes(m));

  // ---- 1. Declared shape -------------------------------------------------------------------
  await check("shape", "provider declares name, methods, prefixes, cost and the functions it needs", () => {
    must(typeof provider.name === "string" && provider.name.trim().length > 0, "name must be a non-empty string");
    must(Array.isArray(provider.methods) && provider.methods.length > 0, "methods must be a non-empty array");
    must(new Set(provider.methods).size === provider.methods.length, "methods must not repeat");
    for (const m of provider.methods) must(KNOWN_METHODS.has(m), `unknown method "${m}" (known: ${[...KNOWN_METHODS].join(", ")})`);
    if (provider.prefixes !== undefined) {
      must(Array.isArray(provider.prefixes), "prefixes must be an array (or omitted for worldwide)");
      for (const p of provider.prefixes) must(/^\+\d{1,15}$/.test(p), `prefix "${p}" must look like "+254"`);
    }
    if (provider.cost !== undefined) {
      for (const [m, c] of Object.entries(provider.cost)) {
        must(KNOWN_METHODS.has(m), `cost has unknown method "${m}"`);
        must(typeof c === "number" && Number.isFinite(c) && c >= 0, `cost for "${m}" must be a number >= 0`);
      }
    }
    must(typeof provider.start === "function", "start() is required to run any proof");
    must(typeof provider.check === "function", "check() is required for code methods");
    for (const fn of ["sendNotice", "lookupSimSwap", "parseWebhook"] as const) {
      must(provider[fn] === undefined || typeof provider[fn] === "function", `${fn} must be a function when present`);
    }
    must(provider.sandboxOnly === undefined || typeof provider.sandboxOnly === "boolean", "sandboxOnly must be a boolean when present");
  });

  if (!method || !provider.start || !provider.check) {
    results.push({
      id: "method",
      title: "a code method (sms_code or whatsapp_code) is available to test",
      status: "fail",
      detail: "the provider declares no code method; pass `method` in the options if it supports one",
    });
    return finish(provider, results);
  }
  const start = provider.start.bind(provider);
  const checkFn = provider.check.bind(provider);

  // ---- 2. Success path ---------------------------------------------------------------------
  let started: { id: string; res: ProviderStartResult; code: string } | undefined;
  await check("start.result", "start returns a valid, JSON-safe result and sends exactly one code", async () => {
    const handle = await opts.arrange.success();
    const id = nextId();
    const before = opts.sends();
    const res = await start({ phone, method, verificationId: id });
    const sent = opts.sends() - before;
    must(res !== null && typeof res === "object" && !Array.isArray(res), "start must return an object");
    for (const k of Object.keys(res)) must(START_RESULT_KEYS.has(k), `start returned an unknown key "${k}" (allowed: ref, target, proved, codeLength)`);
    must(res.ref === undefined || (typeof res.ref === "string" && res.ref.length > 0), "ref must be a non-empty string when present");
    must(res.target === undefined || typeof res.target === "string", "target must be a string when present");
    must(res.proved === undefined || typeof res.proved === "boolean", "proved must be a boolean when present");
    must(
      res.codeLength === undefined || (Number.isInteger(res.codeLength) && res.codeLength >= 4 && res.codeLength <= 10),
      "codeLength must be an integer from 4 to 10 when present",
    );
    must(JSON.stringify(res) !== undefined && JSON.parse(JSON.stringify(res)) !== null, "the result must be JSON-serialisable (the router stores it)");
    must(sent === 1, `one start must send exactly one code, but ${sent} send request(s) reached the backend`);
    const code = handle.code();
    must(typeof code === "string" && /^\d{4,10}$/.test(code), "the fake backend's code() must return the 4-10 digit code that was sent");
    started = { id, res, code };
  });

  if (!started) {
    for (const [id, title] of [
      ["check.rejects_wrong_code", "check rejects a wrong code"],
      ["check.accepts_right_code", "check accepts the right code"],
    ] as const) skipped(id, title, "not run: start failed");
  } else {
    const s = started;
    const wrong = s.code.slice(0, -1) + String((Number(s.code.slice(-1)) + 1) % 10);
    await check("check.rejects_wrong_code", "check rejects a wrong code (ok: false, no throw)", async () => {
      const r = await checkFn({ method, verificationId: s.id, ...(s.res.ref ? { ref: s.res.ref } : {}), code: wrong });
      must(r && r.ok === false, "a wrong code must return { ok: false }");
    });
    await check("check.accepts_right_code", "check accepts the right code", async () => {
      const r = await checkFn({ method, verificationId: s.id, ...(s.res.ref ? { ref: s.res.ref } : {}), code: s.code });
      must(r && r.ok === true, "the right code must return { ok: true }");
    });
  }

  await check("check.rejects_garbage", "check never accepts a missing, non-numeric or unknown-reference code", async () => {
    await opts.arrange.success();
    const bad = [
      { code: undefined as string | undefined },
      { code: "abcdef" },
      { code: "000000", ref: "no-such-reference", verificationId: "no_such_verification" },
    ];
    for (const b of bad) {
      let ok: boolean | undefined;
      try {
        const r = await checkFn({ method, verificationId: nextId(), ...b } as Parameters<typeof checkFn>[0]);
        ok = r?.ok;
      } catch (e) {
        must(e instanceof ContinuityError, `check threw a non-ContinuityError (${(e as Error)?.name}) for ${JSON.stringify(b)}`);
        continue;
      }
      must(ok === false, `check must return { ok: false } (or throw a ContinuityError) for ${JSON.stringify(b)}`);
    }
  });

  await check("start.rejects_bad_phone", "start rejects a non-E.164 number with INVALID_PHONE before any send", async () => {
    await opts.arrange.success();
    for (const bad of ["2065550100", "+0", "not a number", ""]) {
      const before = opts.sends();
      const err = await start({ phone: bad, method, verificationId: nextId() }).then(
        () => undefined,
        (e: unknown) => e,
      );
      must(err instanceof ContinuityError, `start("${bad}") must reject with a ContinuityError`);
      must((err as ContinuityError).code === "INVALID_PHONE", `start("${bad}") must reject with INVALID_PHONE, got ${(err as ContinuityError).code}`);
      must(opts.sends() === before, `start("${bad}") sent a request to the backend`);
    }
  });

  // ---- 3. Failure mapping, secret hygiene, duplicate sends -----------------------------------
  const scenarios: Array<{
    key: "invalidPhone" | "authFailure" | "rateLimited" | "serverError" | "timeout" | "connectionReset";
    id: string;
    title: string;
    allowed: ErrorCode[];
    /** Why a second send is not allowed: the error is final, or the first message may already be out. */
    noResend?: string;
  }> = [
    { key: "invalidPhone", id: "errors.invalid_phone", title: "a refused number maps to INVALID_PHONE", allowed: ["INVALID_PHONE"], noResend: "a final error is not retried" },
    { key: "authFailure", id: "errors.auth_failure", title: "bad credentials map to PROVIDER_ERROR or INVALID_CONFIG", allowed: ["PROVIDER_ERROR", "INVALID_CONFIG"], noResend: "a final error is not retried" },
    { key: "rateLimited", id: "errors.rate_limited", title: "a rate limit maps to RATE_LIMITED", allowed: ["RATE_LIMITED"] },
    { key: "serverError", id: "errors.server_error", title: "a server error maps to PROVIDER_ERROR", allowed: ["PROVIDER_ERROR"], noResend: "a send that may have gone out is not retried" },
    { key: "timeout", id: "errors.timeout", title: "a lost answer (timeout) maps to PROVIDER_ERROR", allowed: ["PROVIDER_ERROR"], noResend: "a send that may have gone out is not retried" },
    { key: "connectionReset", id: "errors.connection_reset", title: "a reset after sending maps to PROVIDER_ERROR", allowed: ["PROVIDER_ERROR"], noResend: "a send that may have gone out is not retried" },
  ];

  for (const sc of scenarios) {
    const arrange = opts.arrange[sc.key];
    const ids = [sc.id, `${sc.id}.no_secret_leak`, ...(sc.noResend ? [`${sc.id}.no_duplicate_send`] : [])];
    if (!arrange) {
      for (const id of ids) skipped(id, sc.title, `skipped: no arrange.${sc.key} given`);
      continue;
    }
    let captured: { err: unknown; sent: number; thrown: boolean } | undefined;
    const run = async () => {
      if (captured) return captured;
      await arrange();
      const before = opts.sends();
      let err: unknown;
      let thrown = true;
      try {
        await start({ phone, method, verificationId: nextId() });
        thrown = false;
      } catch (e) {
        err = e;
      }
      captured = { err, sent: opts.sends() - before, thrown };
      return captured;
    };

    await check(sc.id, sc.title, async () => {
      const c = await run();
      must(c.thrown, "start must reject, but it resolved");
      must(c.err instanceof ContinuityError, `start rejected with a non-ContinuityError (${(c.err as Error)?.name}: map every failure to a library error)`);
      const e = c.err as ContinuityError;
      must(sc.allowed.includes(e.code), `expected ${sc.allowed.join(" or ")}, got ${e.code}`);
      must(typeof e.message === "string" && e.message.trim().length > 0, "the error needs a message");
    });

    await check(`${sc.id}.no_secret_leak`, `${sc.title}: the error leaks no secret or phone number`, async () => {
      const c = await run();
      if (!c.thrown) return; // reported by the mapping check
      const e = c.err as Error;
      const text = [e?.message, e?.name, e?.stack?.split("\n")[0], safeJson(e)].join("\n");
      for (const secret of secrets) must(!text.includes(secret), "an error message, name or field contains a configured secret");
      must(!text.replace(/\D/g, "").includes(phoneDigits), "an error message contains the phone number (it would land in logs)");
    });

    if (sc.noResend) {
      await check(`${sc.id}.no_duplicate_send`, `${sc.title}: ${sc.noResend} (at most one request sent)`, async () => {
        const c = await run();
        must(c.sent <= 1, `${c.sent} send requests reached the backend for one start that ended in ${sc.id}; ${sc.noResend}`);
      });
    }
  }

  return finish(provider, results);
}

export interface StoreConformanceOptions {
  /** Label for the report. Default "store". */
  name?: string;
  /** The TTL used by the expiry checks, in ms. Default 300. */
  ttlMs?: number;
  /** How long to wait for a TTL to pass, in ms. Default 900 (3 x ttlMs). Stores with coarse expiry need more. */
  waitMs?: number;
  /** Parallel `incr` calls in the atomicity check. Default 50. */
  concurrency?: number;
  /** Set false for a store meant for sandbox only. Default true: live mode needs `persistent: true`. */
  expectPersistent?: boolean;
  /**
   * A second instance of the same store, on its own connection (as another server would have).
   * With it, the kit checks that data written by one instance is read by the other and that
   * concurrent `incr` calls split across both stay atomic. Without it those checks are skipped:
   * a store that is atomic only inside one process (a mutex around GET then SET) would pass.
   */
  peer?: Store;
  /** Checks to skip, by id, with the reason. */
  skip?: Record<string, string>;
}

/**
 * Store conformance kit: checks that a `Store` (yours or a built-in adapter) behaves the way the
 * router relies on: JSON round-trip (Unicode edge cases included), overwrite and delete, TTL expiry,
 * a set without a TTL clearing an earlier one, and an atomic `incr` whose TTL is set on the first
 * increment only. Pass `peer` to also check sharing and atomicity across two instances. The
 * `persistent` check only reads the flag: it can't tell whether data really survives a restart. It writes keys under a random `conformance:` prefix and
 * deletes them at the end. Run it against a real but disposable database: it waits for TTLs to pass.
 */
export async function runStoreConformance(store: Store, opts: StoreConformanceOptions = {}): Promise<ConformanceReport> {
  const results: ConformanceResult[] = [];
  const ttl = opts.ttlMs ?? 300;
  const wait = opts.waitMs ?? ttl * 3;
  const n = opts.concurrency ?? 50;
  const ns = `conformance:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}:`;
  const used = new Set<string>();
  const key = (s: string) => {
    used.add(ns + s);
    return ns + s;
  };
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const must = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg);
  };
  async function check(id: string, title: string, fn: () => Promise<void> | void): Promise<void> {
    const reason = opts.skip?.[id];
    if (reason !== undefined) {
      results.push({ id, title, status: "skip", detail: `skipped: ${reason}` });
      return;
    }
    try {
      await fn();
      results.push({ id, title, status: "pass" });
    } catch (e) {
      if (e instanceof Skip) {
        results.push({ id, title, status: "skip", detail: `skipped: ${e.message}` });
        return;
      }
      results.push({ id, title, status: "fail", detail: e instanceof Error ? e.message : String(e) });
    }
  }

  await check("store.shape", "get, set, del and incr are functions", () => {
    for (const fn of ["get", "set", "del", "incr"] as const) must(typeof store?.[fn] === "function", `${fn} must be a function`);
  });
  await check("store.persistent", "declares persistent: true (required by live mode)", () => {
    if (opts.expectPersistent === false) return;
    must(store.persistent === true, "persistent must be true for a store used in live mode");
  });
  await check("store.roundtrip", "values come back as the same JSON (objects, arrays, strings, numbers, booleans, null)", async () => {
    const value = { s: "it's \"q\" \\ ünï", n: 42.5, i: -7, b: true, z: null, a: [1, "two", { three: 3 }], o: { deep: { er: ["x"] } } };
    await store.set(key("rt"), value);
    must(deepEqual(await store.get(key("rt")), value), "the value read back differs from the value written");
    for (const v of ["plain", 0, false, null, []] as const) {
      await store.set(key("rt2"), v);
      must(deepEqual(await store.get(key("rt2")), v), `${JSON.stringify(v)} did not round-trip`);
    }
  });
  await check("store.unicode", "strings with NUL, lone surrogates, emoji and line separators round-trip", async () => {
    for (const v of ["a\u0000b", "\ud800", "x\udc00y", "\u{1F680} caf\u00e9", "l\u2028m\u2029n", "\u202eRTL"]) {
      await store.set(key("uni"), { v });
      const back = (await store.get<{ v: string }>(key("uni")))?.v;
      must(back === v, `${JSON.stringify(v)} came back as ${JSON.stringify(back)}`);
    }
  });
  await check("store.missing", "a missing key reads as undefined", async () => {
    must((await store.get(key("never-written"))) === undefined, "get of a missing key must return undefined");
  });
  await check("store.overwrite_and_del", "set overwrites; del removes; del of a missing key is fine", async () => {
    await store.set(key("ow"), { v: 1 });
    await store.set(key("ow"), { v: 2 });
    must(deepEqual(await store.get(key("ow")), { v: 2 }), "set must overwrite");
    await store.del(key("ow"));
    must((await store.get(key("ow"))) === undefined, "del must remove the key");
    await store.del(key("never-written-2"));
  });
  await check("store.keys", "keys with ':', '+', '/', spaces and non-ASCII work", async () => {
    const odd = key("ver:+254712345678/x y:ü");
    await store.set(odd, "ok");
    must((await store.get(odd)) === "ok", "an unusual key did not round-trip");
  });
  await check("store.incr_sequence", "incr starts at 1 and counts up; get reads the count as a number", async () => {
    const k = key("seq");
    must((await store.incr(k, 60_000)) === 1, "first incr must return 1");
    must((await store.incr(k, 60_000)) === 2, "second incr must return 2");
    must((await store.get(k)) === 2, "get of a counter must return the number");
  });
  await check("store.incr_atomic", `${n} concurrent incr calls return each of 1..${n} exactly once`, async () => {
    const k = key("atomic");
    const got = await Promise.all(Array.from({ length: n }, () => store.incr(k, 60_000)));
    const sorted = [...got].sort((a, b) => a - b);
    must(sorted.every((v, i) => v === i + 1), `got ${JSON.stringify(sorted.slice(0, 10))}${n > 10 ? "..." : ""}; increments were lost or repeated`);
  });

  await check("store.shared", "a value written by one instance is read by the other (peer)", async () => {
    if (!opts.peer) throw new Skip("no peer instance given (options.peer): sharing across instances not checked");
    await store.set(key("shared"), { from: "a" });
    must(deepEqual(await opts.peer.get(key("shared")), { from: "a" }), "the peer did not see the value: instances don't share data");
    await opts.peer.del(key("shared"));
    must((await store.get(key("shared"))) === undefined, "a delete on the peer was not seen");
  });
  await check("store.incr_atomic_peer", `${n} concurrent incr calls split across two instances return each of 1..${n} exactly once`, async () => {
    if (!opts.peer) throw new Skip("no peer instance given (options.peer): atomicity across instances not checked");
    const k = key("atomic-peer");
    const peer = opts.peer;
    const got = await Promise.all(Array.from({ length: n }, (_, i) => (i % 2 ? peer : store).incr(k, 60_000)));
    const sorted = [...got].sort((a, b) => a - b);
    must(sorted.every((v, i) => v === i + 1), `got ${JSON.stringify(sorted.slice(0, 10))}${n > 10 ? "..." : ""}; increments were lost or repeated across instances`);
  });

  // TTL checks share one wait.
  const kTtl = key("ttl");
  const kKeep = key("keep");
  const kCnt = key("cnt");
  const kCleared = key("cleared");
  let ttlSetup: string | undefined;
  try {
    await store.set(kTtl, "short", ttl);
    await store.set(kKeep, "kept");
    await store.set(kCleared, "first", ttl);
    await store.set(kCleared, "second"); // no TTL: must clear the first one's
    await store.incr(kCnt, ttl);
    await store.incr(kCnt, 3_600_000); // must NOT extend the expiry set by the first increment
  } catch (e) {
    ttlSetup = e instanceof Error ? e.message : String(e);
  }
  await check("store.ttl_present", "a value with a TTL is readable before it expires", async () => {
    must(ttlSetup === undefined, `setup failed: ${ttlSetup}`);
    must((await store.get(kTtl)) === "short", "the value was gone before its TTL");
  });
  await sleep(wait);
  await check("store.ttl_expires", "a value is gone once its TTL has passed; one without a TTL stays", async () => {
    must(ttlSetup === undefined, `setup failed: ${ttlSetup}`);
    must((await store.get(kTtl)) === undefined, `the value was still there ${wait} ms after a ${ttl} ms TTL`);
    must((await store.get(kKeep)) === "kept", "a value without a TTL disappeared");
  });
  await check("store.set_clears_ttl", "a set without a TTL replaces an earlier TTL (the value stays)", async () => {
    must(ttlSetup === undefined, `setup failed: ${ttlSetup}`);
    must((await store.get(kCleared)) === "second", "a value re-set without a TTL still expired with the old TTL");
  });
  await check("store.incr_ttl_first_only", "incr sets the TTL on the first increment only; after it expires the count restarts at 1", async () => {
    must(ttlSetup === undefined, `setup failed: ${ttlSetup}`);
    must((await store.get(kCnt)) === undefined, "the counter outlived the TTL of its first increment (a later incr extended it)");
    must((await store.incr(kCnt, 60_000)) === 1, "after expiry, incr must restart at 1");
  });

  for (const k of used) {
    try {
      await store.del(k);
    } catch {
      // best effort cleanup
    }
  }
  return { provider: opts.name ?? "store", passed: results.every((r) => r.status !== "fail"), results };
}

class Skip extends Error {}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * Like `runProviderConformance`, but throws one Error that lists every failed check. Handy inside a
 * test: `await assertProviderConformance(provider, opts)`.
 */
export async function assertProviderConformance(provider: Provider, opts: ConformanceOptions): Promise<ConformanceReport> {
  const report = await runProviderConformance(provider, opts);
  if (!report.passed) throw new Error(formatConformanceReport(report));
  return report;
}

/** A plain-text table of a report, for logs. */
export function formatConformanceReport(report: ConformanceReport): string {
  const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP" } as const;
  const lines = report.results.map((r) => `${mark[r.status]}  ${r.id}: ${r.title}${r.detail ? `\n        ${r.detail}` : ""}`);
  const fails = report.results.filter((r) => r.status === "fail").length;
  return `Conformance for "${report.provider}": ${fails === 0 ? "passed" : `${fails} check(s) failed`}\n${lines.join("\n")}`;
}

function finish(provider: Provider, results: ConformanceResult[]): ConformanceReport {
  return { provider: String(provider?.name ?? "?"), passed: results.every((r) => r.status !== "fail"), results };
}

function safeJson(e: unknown): string {
  try {
    return JSON.stringify(e, Object.getOwnPropertyNames(e as object).filter((k) => k !== "stack")) ?? "";
  } catch {
    return "";
  }
}
