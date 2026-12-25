# ⚛️ React (Vite)

A `useDevice` hook and a dialer component built on it.

- [`src/useDevice.ts`](src/useDevice.ts) owns one `Device` per component: it creates it on `register()`, mirrors its status, the current call and any incoming call into React state, renews the token on `tokenWillExpire`, and destroys the device on unmount.
- [`src/Dialer.tsx`](src/Dialer.tsx) registers, places and answers calls, and has mute, a DTMF keypad and hang-up.

## Run it

1. Start the [token server](../token-server) on port 3000.
2. Install and start the app:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5173 and click **Register**. To try an incoming call, register a second tab as `bob` and call `client:alice`. Placing any call needs `VOICEML_TWIML_APP_SID` on the token server: the application it names decides what the call does.

`npm run build` type-checks and builds to `dist/`.

## Using the hook

```tsx
const { status, call, incoming, error, register, connect, accept, reject } = useDevice(fetchToken);

<button onClick={register}>Register</button>
<button onClick={() => connect({ To: '+12025550123' })}>Call</button>
{incoming && <button onClick={accept}>Answer</button>}
{call && <button onClick={() => call.disconnect()}>Hang up</button>}
```

Points worth keeping in your own version:

- Create the device and call `register()` from a user gesture: browsers block audio until the user has interacted with the page.
- Keep the `Device` in a ref, not in state, and destroy it in the effect cleanup. In development, React's `StrictMode` runs effects twice; the device is only created from `register()`, so that does no harm.
- Listen for `error` on the device and on every call. An unhandled device `error` is thrown, and a call's failures are raised on the call only.

## Use it outside this repository

`package.json` points at the SDK in this checkout (`file:../..`). In your own project:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
