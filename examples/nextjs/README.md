# Next.js example (App Router route handlers)

Two route handlers: `POST /api/verify/start` and `POST /api/verify/check`. Runs in **sandbox**: nothing is sent, and the code is `000000`.

```
npm install
npm run dev
```

```
curl -s -X POST localhost:3000/api/verify/start -H 'content-type: application/json' -d '{"phone":"+254700000002"}'
# {"id":"ver_...","method":"sms_code","next":{"type":"enter_code","length":6}}
curl -s -X POST localhost:3000/api/verify/check -H 'content-type: application/json' -d '{"id":"ver_...","code":"000000"}'
```

Typecheck: `npm run typecheck`. Build: `npm run build`.

The router lives in `continuity.ts` at the project root, so it is created once per server process. In sandbox an in-memory store is fine. In live mode use one shared persistent store for every instance (see below); serverless platforms start many instances.

## Live mode

Replace the sandbox router in `continuity.ts` with a live one. You choose the provider; this shows Twilio Verify:

```ts
import { Continuity, twilioVerify, type Store } from "@promisechain/continuity";

// myPersistentStore: your Redis/Postgres store implementing Store (get, set, del, atomic incr) with persistent: true.
declare const myPersistentStore: Store;

export const continuity = new Continuity({
  mode: "live",
  providers: [
    twilioVerify({
      accountSid: process.env.TWILIO_ACCOUNT_SID!,
      authToken: process.env.TWILIO_AUTH_TOKEN!,
      // Your Verify service: Twilio puts its name in the SMS. Without it the adapter
      // finds or creates a service named "Continuity", and your users see that name.
      verifySid: process.env.TWILIO_VERIFY_SID!,
    }),
  ],
  store: myPersistentStore,
  hmacKey: process.env.CONTINUITY_HMAC_KEY!, // at least 32 bytes, secret and stable
});
```
