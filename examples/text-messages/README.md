# 💬 Text messages (`device.messages`)

One HTML page and one ES module ([`main.js`](main.js)) that use the SDK to:

- register a device and check that it carries texts (`device.messages.isSupported`)
- take the texts that arrive, SMS and messages between extensions, and list them by sender
- save each text before the handler returns, and recognise one that is delivered again after a reload
- send a text to a phone number or an extension, and send it again under the same ID when it failed
- show delivery and read receipts as they arrive, in any order
- tell a sender that a text was read

These are texts outside a call. For messages within one, see [`call-video-and-messages`](../call-video-and-messages).

## Run it

1. Start the [token server](../token-server) on port 3000. Texts need no TwiML application.
2. Install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5174 and click **Register**. The dev server forwards `/api` to the token server.
4. Open a second tab, register it as `bob`, and send a text to `alice` from it. An extension such as `1001` or a phone number such as `+12025550123` goes in the same field.

## What you should see

| You do | The page shows |
| --- | --- |
| Send a text from `bob` to `alice` | `bob`: **sent**, then **delivered** once `alice`'s page saved it. `alice`: the text under `bob` |
| Click **Mark as read** as `alice` | `bob`: **read** |
| Send an SMS | **sent**, and no more: phones reached by SMS send no receipts |
| Turn off **Take texts on this page** as `alice`, then send `alice` a text | `bob`: **sent**. `alice`: nothing, the platform keeps the text |
| Turn it on again as `alice`, sign out and register | The kept text arrives with the registration |
| Send to something that is no address | **not sent**, with the reason and **Send again** |

A failure is named in words, with its reason: unsupported, not registered, denied, refused, or no clear answer. After no clear answer the text may have gone out, so **Send again** uses the same ID and the recipient's application can tell that it is the same text.

## The code in brief

```js
import { Device } from '@voicetel.com/voiceml-rtc';

const device = new Device(token);
device.on('error', (error) => console.error(error.code, error.message));

// Before register(): stored texts arrive with the registration.
device.messages.setHandler((message) => store.addReceived(message));
device.messages.on('receipt', ({ id, status }) => console.log(id, status));
await device.register();

const id = crypto.randomUUID();
await device.messages.send('+12025550123', 'On my way', { id });
```

[`text-store.js`](text-store.js) saves the texts and [`text-status.js`](text-status.js) decides which status to show. Both have tests beside them: run `node --test *.test.mjs`.

## Limits

- **The platform lets go of a text once the handler returns.** If the handler throws, or takes longer than 4 seconds, the platform keeps the text and delivers it again after a later registration.
- **A text can be delivered more than once**, to several devices or after a reload. The page compares `from` and `id` with its saved texts. A text without an ID of its own gets a new one with each delivery, so its repeat is listed twice.
- **Sent is not delivered.** Receipts come from the recipient's application, and some send none.
- **The device must be registered to send.** Without an answer, `send()` rejects after 15 seconds.
- Texts between extensions stay within one SIP domain.
- Texts are saved unencrypted in this browser's `localStorage`, for each identity. Signing out hides them; **Forget saved texts** deletes them. A real application would keep them in its own store.

See [Text messages](../../docs/messaging.md) for the whole API.

## Use it outside this repository

The `package.json` here points at the SDK in this checkout (`file:../..`) so the example always builds against the current source. In your own project, install the published package instead, and copy [`token-refresh.js`](../browser-quickstart/token-refresh.js) from the quickstart:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
