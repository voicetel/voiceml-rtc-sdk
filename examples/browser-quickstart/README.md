# 🌐 Browser quickstart (HTML + ES module)

One HTML page and one ES module ([`main.js`](main.js)) that use the SDK to:

- register a device, so it can receive calls
- place a call
- take an incoming call (accept or reject it)
- mute and unmute
- send DTMF from a keypad
- hang up
- renew the token before it expires, with one fetch at a time, a reported endpoint failure, and no late update after sign-out

[Vite](https://vite.dev) serves the page and resolves the package import. It has no framework.

## Run it

1. Start the [token server](../token-server) on port 3000.
2. Install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5173 and click **Register**. The dev server forwards `/api` to the token server.
4. To try an incoming call, open a second tab, register it as `bob`, and call `client:alice` from it. Placing any call, to a `client:` or to a phone number, needs `VOICEML_TWIML_APP_SID` on the token server: the application it names decides what the call does.

Browsers only allow the microphone on `https://` pages and on `localhost`.

## The code in brief

```js
import { Device } from '@voicetel.com/voiceml-rtc';

const device = new Device(token);
device.on('error', (error) => console.error(error.code, error.message));
device.on('incoming', (call) => call.accept());
await device.register();

const call = await device.connect({ params: { To: '+12025550123' } });
call.mute(true);
call.sendDigits('1234#');
call.disconnect();
```

## Use it outside this repository

The `package.json` here points at the SDK in this checkout (`file:../..`) so the example always builds against the current source. In your own project, install the published package instead:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
