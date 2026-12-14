import Fastify, { type FastifyReply } from "fastify";
import { continuity, errorBody, httpStatus, retryAfter } from "./continuity.js";

const app = Fastify();
type Body = { phone?: string; id?: string; code?: string };

function fail(reply: FastifyReply, e: unknown) {
  const wait = retryAfter(e);
  if (wait !== undefined) reply.header("Retry-After", String(wait));
  return reply.code(httpStatus(e)).send(errorBody(e));
}

app.post<{ Body: Body }>("/verify/start", async (req, reply) => {
  try {
    const s = await continuity.start(String(req.body?.phone ?? ""), { appId: "example", context: { purpose: "signup" } });
    return { id: s.id, method: s.method, next: s.next };
  } catch (e) {
    return fail(reply, e);
  }
});

app.post<{ Body: Body }>("/verify/check", async (req, reply) => {
  try {
    const r = await continuity.check(String(req.body?.id ?? ""), typeof req.body?.code === "string" ? { code: req.body.code } : {});
    // Your app enforces hold and riskCaps; here they are just returned.
    return { verified: r.verified, pending: r.pending ?? false, hold: r.hold, riskCaps: r.riskCaps };
  } catch (e) {
    return fail(reply, e);
  }
});

await app.listen({ port: Number(process.env.PORT ?? 3000) });
