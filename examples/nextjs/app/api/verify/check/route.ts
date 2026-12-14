import { continuity, errorBody, httpStatus, retryAfter } from "../../../../continuity";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { id?: string; code?: string };
    const r = await continuity.check(String(body.id ?? ""), typeof body.code === "string" ? { code: body.code } : {});
    // Your app enforces hold and riskCaps; here they are just returned.
    return Response.json({ verified: r.verified, pending: r.pending ?? false, hold: r.hold, riskCaps: r.riskCaps });
  } catch (e) {
    const wait = retryAfter(e);
    return Response.json(errorBody(e), {
      status: httpStatus(e),
      ...(wait !== undefined ? { headers: { "Retry-After": String(wait) } } : {}),
    });
  }
}
