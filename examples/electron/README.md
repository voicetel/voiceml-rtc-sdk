# 🖥️ Electron

A minimal Electron shell: one window that registers, places and answers calls.

- [`main.mjs`](main.mjs) — the main process. It opens the window, grants the microphone to the app's own pages, and fetches tokens from the token server when the page asks.
- [`preload.cjs`](preload.cjs) — exposes `window.voiceml.getToken(identity)` to the page, and nothing else.
- [`src/renderer.ts`](src/renderer.ts) — the page. The SDK runs here as in any browser, with no Node.js access.

The renderer is built with Vite and loaded from disk.

## Run it

1. Start the [token server](../token-server) on port 3000, or set `VOICEML_TOKEN_URL` to your own endpoint.
2. Install and start:

   ```bash
   npm install
   npm start
   ```

`npm run build` type-checks and builds the renderer without starting Electron.

## Notes for a real app

- **Keep the defaults:** `contextIsolation`, `sandbox` and no `nodeIntegration`. The SDK needs none of Node's APIs.
- **Grant only the microphone,** and only to your own pages, as `setPermissionRequestHandler` does here. On macOS, a packaged app also needs `NSMicrophoneUsageDescription` in its `Info.plist`.
- **Closing the window:** the SDK's `closeProtection` asks before a page with a call is closed; in Electron you may prefer to handle the window's `close` event in the main process.
- Electron 20 or later is supported; see the [runtime support table](../../README.md#requirements).

## Use it outside this repository

`package.json` points at the SDK in this checkout (`file:../..`). In your own project:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
