import { continuity, errorBody, httpStatus, retryAfter } from "../../../../continuity";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { phone?: string };
    const s = await continuity.start(String(body.phone ?? ""), { appId: "example", context: { purpose: "signup" } });
    return Response.json({ id: s.id, method: s.method, next: s.next });
  } catch (e) {
    const wait = retryAfter(e);
    return Response.json(errorBody(e), {
      status: httpStatus(e),
      ...(wait !== undefined ? { headers: { "Retry-After": String(wait) } } : {}),
    });
  }
}
