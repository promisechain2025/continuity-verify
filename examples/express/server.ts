import express from "express";
import { continuity, errorBody, httpStatus } from "./continuity.js";

const app = express();
app.use(express.json());

app.post("/verify/start", async (req, res) => {
  try {
    const s = await continuity.start(String(req.body?.phone ?? ""), { appId: "example", context: { purpose: "signup" } });
    res.json({ id: s.id, method: s.method, next: s.next });
  } catch (e) {
    res.status(httpStatus(e)).json(errorBody(e));
  }
});

app.post("/verify/check", async (req, res) => {
  try {
    const r = await continuity.check(String(req.body?.id ?? ""), typeof req.body?.code === "string" ? { code: req.body.code } : {});
    // Your app enforces hold and riskCaps; here they are just returned.
    res.json({ verified: r.verified, pending: r.pending ?? false, hold: r.hold, riskCaps: r.riskCaps });
  } catch (e) {
    res.status(httpStatus(e)).json(errorBody(e));
  }
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`http://localhost:${port}`));
