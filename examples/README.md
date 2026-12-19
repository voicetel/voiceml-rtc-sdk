# 🧪 VoiceML RTC SDK examples

Small, runnable examples of `@voicetel.com/voiceml-rtc`. Each folder has its own README.

| Example | What it shows |
| --- | --- |
| [`token-server`](token-server) | A dependency-free Node server that mints short-lived VoiceML access tokens. **Start here:** every other example gets its token from it |
| [`browser-quickstart`](browser-quickstart) | Plain HTML and an ES module: register, place a call, take an incoming call, mute, DTMF, hang up |
| [`cloudflare-turn`](cloudflare-turn) | Calls relayed through Cloudflare Realtime TURN on networks that block UDP: the token server returns TURN credentials with the token |
| [`cdn-script-tag`](cdn-script-tag) | The same with no build step, from a `<script>` tag on jsDelivr |
| [`react`](react) | A `useDevice` hook and a dialer component (Vite + React) |
| [`-migration`](-migration) | The same softphone on `the reference SDK` and on this SDK, side by side |
| [`electron`](electron) | A minimal Electron shell with the token fetched by the main process |
| [`capacitor`](capacitor) | A minimal Capacitor shell for Android and iOS |

## Quick start

```bash
# 1. The token server
cd examples/token-server
cp .env.example .env        # fill in your account SID and signing key
npm start

# 2. In another terminal, a client
cd examples/browser-quickstart
npm install
npm run dev                 # http://localhost:5173
```

## Credentials

The examples never contain credentials. The token server reads them from `.env`, which is ignored by Git; copy `.env.example` and fill it in. Only the token server sees the signing key secret; the browser only ever gets a short-lived token.

## How the examples are built

Each example depends on the SDK as `"@voicetel.com/voiceml-rtc": "file:../.."`, which links this checkout. Build the SDK once at the repository root (`npm ci && npm run build`) before running them from here. In your own project, depend on the published package instead:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```

This folder is an npm workspace, and CI ([`.github/workflows/examples.yml`](../.github/workflows/examples.yml)) checks all of it against the current source:

```bash
npm ci && npm run build            # at the repository root
npx eslint examples                # lint the examples
cd examples
npm ci                             # installs every example
npm run check                      # token-server tests, then every type-check and build
```

`cdn-script-tag` is linted but not built in CI: it has no build step, and it loads the browser bundle from the CDN.
