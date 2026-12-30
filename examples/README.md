# 🧪 VoiceML RTC SDK examples

Runnable examples and focused guides for `@voicetel.com/voiceml-rtc`. Each runnable example has its own README.

| Example | What it shows |
| --- | --- |
| [`token-server`](token-server) | A dependency-free Node server that mints short-lived VoiceML access tokens. **Start here:** every other example gets its token from it |
| [`browser-quickstart`](browser-quickstart) | Plain HTML and an ES module: register, place a call, take an incoming call, mute, DTMF, hang up |
| [`text-messages`](text-messages) | Receive texts, send one to a number or an extension, and follow delivery and read receipts with `device.messages` |
| [`presence`](presence) | Lamps for watched extensions, a voicemail indicator and a status picker with `device.blf`, `device.voicemail` and `device.presence` |
| [`call-controls`](call-controls) | Hold and resume, a second call, call waiting, swap and consult |
| [`preflight-and-audio`](preflight-and-audio) | A preflight test, device selection, microphone and speaker tests, audio diagnostics and feedback after a call |
| [`call-video-and-messages`](call-video-and-messages) | Local and remote camera video on a call, and JSON application messages within it |
| [`meeting`](meeting) | A multi-party meeting: preview before joining, remote video, sharing, chat and a local recording |
| [`twilio-migration`](twilio-migration) | The same call flow on `@twilio/voice-sdk` and this SDK, with option and error-class migration notes |
| [Twilio compatibility matrix](../docs/twilio-compatibility.md) | Shared behavior, VoiceML extensions and remaining compatibility gaps |
| [Camera video and in-call messaging](media-and-messaging.md) | Focused snippets for local/remote camera video and JSON application messages within a call; [`call-video-and-messages`](call-video-and-messages) is the page that runs |
| [`cloudflare-turn`](cloudflare-turn) | Calls relayed through Cloudflare Realtime TURN on networks that block UDP: the token server returns TURN credentials with the token |
| [`cdn-script-tag`](cdn-script-tag) | The same with no build step, from a `<script>` tag on jsDelivr |
| [`react`](react) | A `useDevice` hook and a dialer component (Vite + React) |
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
npm run check                      # every example's tests, then every type-check and build
cd ..
node examples/cdn-script-tag/check.mjs   # the CDN page, with the local bundle in place of jsDelivr
```

`cdn-script-tag` has no build step. [`check.mjs`](cdn-script-tag/check.mjs) opens it in headless Chromium, with the pinned jsDelivr URL answered by the locally built `dist/browser/voiceml-rtc.min.js`, and checks that the page loads `VoiceML` and creates a Device. It needs Chromium for Playwright (`npx playwright-core install chromium`).
