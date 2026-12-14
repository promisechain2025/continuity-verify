# Express example

Two routes: `POST /verify/start` and `POST /verify/check`. Runs in **sandbox**: nothing is sent, and the code is `000000`.

```
npm install
npm start            # http://localhost:3000 (PORT to change)
```

```
curl -s -X POST localhost:3000/verify/start -H 'content-type: application/json' -d '{"phone":"+254700000002"}'
# {"id":"ver_...","method":"sms_code","next":{"type":"enter_code","length":6}}
curl -s -X POST localhost:3000/verify/check -H 'content-type: application/json' -d '{"id":"ver_...","code":"000000"}'
```

Typecheck: `npm run typecheck`.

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
