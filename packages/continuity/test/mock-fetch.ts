import { vi } from "vitest";

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Raw request body. */
  raw: string;
  /** Parsed JSON body, when it is JSON. */
  json: any;
}
export type Reply = Response | Error;

/** Mocked fetch: answers from a queue, records every request. Never touches the network. */
export function mockFetch(replies: Reply[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    let parsed: any;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      raw,
      json: parsed,
    });
    const r = replies.shift();
    if (!r) throw new Error("mock fetch: no reply queued");
    if (r instanceof Error) throw r;
    return r;
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

export const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
