import { continuity, errorBody, httpStatus } from "../../../../continuity";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { phone?: string };
    const s = await continuity.start(String(body.phone ?? ""), { appId: "example", context: { purpose: "signup" } });
    return Response.json({ id: s.id, method: s.method, next: s.next });
  } catch (e) {
    return Response.json(errorBody(e), { status: httpStatus(e) });
  }
}
