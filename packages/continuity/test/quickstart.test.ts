import { expect, it } from "vitest";
import { Continuity, SANDBOX_CODE } from "../src/index.js";

it("the README quickstart runs as written", async () => {
  const accountSid = "AC_test", authToken = "x", verifySid = "VA_test", userTypedCode = SANDBOX_CODE;
  const v = new Continuity({
    providers: [{ name: "twilio", accountSid, authToken, verifySid }],
  });
  const s = await v.start("+254712345678", { appId: "myapp" });
  expect(s.method).toBe("whatsapp_code"); // Twilio alone: WhatsApp template before SMS
  const r = await v.check(s.id, s.next.type === "enter_code" ? { code: userTypedCode } : {});
  expect(r.verified).toBe(true);
  expect(r.hold).toMatchObject({ active: true, reason: "weak_first_proof" });
});
