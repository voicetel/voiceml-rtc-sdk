# 📞 VoiceML RTC SDK

The official TypeScript / JavaScript WebRTC client SDK for the [VoiceML](https://voiceml.voicetel.com) platform — SIP over secure WebSocket (WSS) and WebRTC voice calling for web pages, Electron apps, and Capacitor apps, with a  Voice SDK–compatible `Device` and `Call` API.

![Version](https://img.shields.io/badge/version-0.1.0-blue)
![Node](https://img.shields.io/badge/node-%E2%89%A520.19-blue)
![License](https://img.shields.io/badge/license-MIT-green)
[![CI](https://github.com/voicetel/voiceml-rtc-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/voicetel/voiceml-rtc-sdk/actions/workflows/ci.yml)
![Typed](https://img.shields.io/badge/typed-strict-blue)

> **Status:** in development, not yet published to npm. Install from this repository while the release milestones are completed; changes are tracked under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).

## 📚 Table of Contents

- [Features](#-features)
- [Installation](#-installation)
- [Quickstart](#-quickstart)
- [Authentication](#-authentication)
- [API Overview](#-api-overview)
- [Error Handling](#-error-handling)
- [Migration from the reference SDK](#-migration-from-twiliovoice-sdk)
- [Related Projects](#-related-projects)
- [Development](#-development)
- [API Documentation](#-api-documentation)
- [Contributors](#-contributors)
- [Sponsors](#-sponsors)
- [License](#-license)

## ✨ Features

### 🛡️ Strongly Typed End-to-End
- **Strict TypeScript** across every public class, option, event map, and error definition — authored with `strict` and `exactOptionalPropertyTypes`.
- **Closed typed event emitter.** Misspelled event names on `Device` and `Call` fail at compile time.
- **Dual package distribution** — ships ESM and CommonJS builds in one package, each with its own type declarations.

### 📞 Compatible Voice Surface
- **`Device` and `Call` API** — `register()`, `unregister()`, `connect({ params })`, `incoming`, `accept()`, `reject()`, `ignore()`, `disconnect()`, `mute()`, `sendDigits()` (with `w` pauses), `sendMessage()` / `messageReceived`, `updateToken()`, `tokenWillExpire`, and `closeProtection`.
- **Exact state machines** — `Device` (`unregistered`, `registering`, `registered`, `destroyed`) and `Call` (`pending`, `connecting`, `ringing`, `open`, `reconnecting`, `closed`) enforce legal transitions and event ordering independently of the transport.
- **-compatible error codes** — `VoiceMLError` carries 's numeric codes (`31002`, `31103`, `31105`, `31205`, `31401`, `53000`, `53405`, and more) with descriptions, causes, and solutions.

### 🔁 Production-Grade SIP-over-WSS Transport
- **Built on `sip.js` 0.21.2** (peer dependency) — lazy-loaded on first `register()` or `connect()`, so constructing a `Device` opens no socket.
- **Access-token authentication** — authenticates SIP digest challenges with a short-lived server-minted VoiceML access token (`token="<JWT>"`), never a SIP password in the browser.
- **Media resilience** — Opus-first codec policy with in-band FEC plus PCMU/PCMA fallback, configurable STUN/TURN ICE servers, ICE restart on media loss, RFC 4733 DTMF with SIP `INFO` fallback, and in-dialog SIP `MESSAGE`.
- **Automatic recovery** — jittered exponential-backoff reconnection, browser `online` and `visibilitychange` wake recovery, bounded auth retries, and credential-redacted diagnostic logging.
- **Pluggable `Transport` seam** — swap in a mock transport for tests or provide a custom transport implementation.

### 🧪 Tested Offline
- Full unit and integration test suite running against an in-memory fake SIP registrar, fake WebSocket, and headless WebRTC session description handler — zero network sockets and zero browser binaries required.

### 📦 Clean Distribution
- Zero bundled runtime dependencies (`sip.js ^0.21.2` as the sole peer dependency).
- Built with `tsc`; packs only `dist/`, `README.md`, `LICENSE`, and `package.json`.

## 🚀 Installation

While the package is unpublished on npm, install directly from GitHub alongside the `sip.js` peer dependency. Git installs require repository access and lifecycle scripts enabled: `prepare` builds the JavaScript and TypeScript declarations from source.

```bash
npm install git+https://github.com/voicetel/voiceml-rtc-sdk.git sip.js@^0.21.2
```

If your package manager blocks dependency builds, run `npm ci` and `npm pack` in a trusted checkout. Install the resulting `.tgz` alongside `sip.js@^0.21.2` in your application.

### Requirements

- **Runtime:** a browser or app runtime with WebRTC (`RTCPeerConnection` and `navigator.mediaDevices.getUserMedia`) — current Chrome, Edge, Firefox, or Safari; Electron; or Capacitor on Android and iOS.
- **Tooling / Node:** Node.js `>=20.19` for building and running tests.
- **TypeScript** (optional): 5.3 or later, with `node16`, `nodenext`, `bundler` or `node10` module resolution. ESM and CommonJS projects both work.
- **Peer dependency:** `sip.js` `^0.21.2`.
- **Server credential:** a VoiceML access token minted on your backend.

## 🏁 Quickstart

```ts
import { Device, type Call, type VoiceMLError } from '@voicetel/voiceml-rtc-sdk';

// Fetch a short-lived VoiceML access token from your backend
const token = await fetch('/api/voiceml/token').then((r) => r.text());

const device = new Device(token, {
  logLevel: 'warn',
  sip: { domain: 'example.vml.voice.tel' },
});

device.on('registered', () => {
  console.log('Ready as', device.identity);
});

device.on('incoming', (call: Call) => {
  console.log('Incoming call from', call.parameters.From);
  call.on('accept', () => console.log('Connected on codec', call.codec));
  call.on('disconnect', () => console.log('Call ended'));
  call.accept();
});

device.on('tokenWillExpire', async () => {
  const freshToken = await fetch('/api/voiceml/token').then((r) => r.text());
  device.updateToken(freshToken);
});

device.on('error', (err: VoiceMLError, call?: Call) => {
  console.error(`Error ${err.code}: ${err.message}`, call?.parameters.CallSid);
});

// Call from a user gesture so browser audio playback is permitted
await device.register();

// Place an outgoing call with custom parameters (up to 800 UTF-8 bytes)
const outgoing = await device.connect({
  params: { To: '+18005551234', accountRef: 'order-42' },
});

outgoing.on('ringing', (hasEarlyMedia) => console.log('Ringing', hasEarlyMedia));
outgoing.on('accept', () => {
  outgoing.mute(false);
  void outgoing.sendDigits('123w#');
});
outgoing.on('disconnect', () => console.log('Outgoing call closed'));
```

## 🔑 Authentication

The browser never holds a SIP password. Your server mints a short-lived VoiceML access token (JWT carrying `grants.identity` — 1 to 121 ASCII letters, digits, or underscores) and hands it to the client:

- `SipTransport` authenticates SIP digest challenges (`401` / `407`) using `grants.identity` as the digest username, the raw access token as the digest password, and an extra `token="<JWT>"` digest parameter.
- `Device` emits `tokenWillExpire` `tokenRefreshMs` milliseconds before `exp` (default `10000` ms), whether registered or outgoing-only.
- Call `device.updateToken(freshToken)` to rotate the credential without tearing down an active call.
- Pass a custom `credentials(token, domain)` resolver in `SipTransportOptions` if your deployment uses a custom token layout.

## 🗺️ API Overview

### `Device`

| Member | Kind | Summary |
| --- | --- | --- |
| `new Device(token, options)` | constructor | Creates a device in `unregistered` state without opening a socket |
| `register()` / `unregister()` | method | Registers or unregisters the identity for incoming calls |
| `connect({ params })` | method | Places an outgoing call (`Promise<Call>`); works even when unregistered |
| `updateToken(token)` | method | Rotates the access token and re-registers without dropping active calls |
| `updateOptions(options)` | method | Updates `allowIncomingWhileBusy`, `closeProtection`, `logLevel`, `tokenRefreshMs` |
| `disconnectAll()` / `destroy()` | method | Ends active calls or tears down registration, socket, and listeners |
| `state`, `token`, `identity`, `isBusy`, `calls` | accessor | Current device state and active call list |
| `registering`, `registered`, `unregistered`, `destroyed`, `incoming`, `tokenWillExpire`, `error` | event | Typed lifecycle and error notifications |

### `Call`

| Member | Kind | Summary |
| --- | --- | --- |
| `accept()` / `reject()` / `ignore()` | method | Answer, decline (`486`), or silently ignore a `pending` incoming call |
| `disconnect()` | method | Cancels a connecting/ringing call or sends `BYE` on an open call |
| `mute(shouldMute?)` / `isMuted()` | method | Mutes or unmutes outbound audio tracks |
| `sendDigits(digits)` | method | Sends DTMF (`0–9`, `*`, `#`, `w` for 500 ms pause) over RFC 4733 RTP or SIP `INFO` |
| `sendMessage(message)` | method | Sends an in-dialog `CallMessage` over SIP `MESSAGE` |
| `status()` | method | Returns `pending`, `connecting`, `ringing`, `open`, `reconnecting`, or `closed` |
| `parameters`, `customParameters`, `direction`, `codec`, `callerInfo` | accessor | Call metadata, custom parameters, negotiated codec, and caller verification |
| `getLocalStream()` / `getRemoteStream()` | method | Active local and remote `MediaStream` instances |
| `ringing`, `accept`, `disconnect`, `cancel`, `reject`, `mute`, `reconnecting`, `reconnected`, `audio`, `messageSent`, `messageReceived`, `error` | event | Typed call lifecycle, media, and messaging events |

### `SipTransportOptions`

| Option | Default | Purpose |
| --- | --- | --- |
| `domain` | *(required)* | SIP registrar domain (`<tenant>.vml.voice.tel`): the account's first domain with registration enabled, which is where `client:` calls are sent |
| `server` | `wss://<domain>:8443` | Secure WebSocket URI of the SIP edge. Required for a domain outside `vml.voice.tel` |
| `iceServers` | Public Google STUN | STUN / TURN servers passed to `RTCPeerConnection` |
| `codecPreferences` | `['opus', 'pcmu', 'pcma', 'g729']` | Preferred audio codecs in SDP priority order; CN and `telephone-event` follow. G.729 is retained when offered by WebRTC, never injected |
| `registerExpires` | `600` | SIP `REGISTER` expiry interval in seconds |
| `reconnectMinMs` / `reconnectMaxMs` | `1000` / `30000` | Exponential backoff bounds in milliseconds |
| `reconnectJitter` | `true` | Randomizes each reconnect delay across `[delay/2, delay]` |
| `dtmfPauseMs` | `500` | Duration of each `w` pause in `sendDigits()` |
| `credentials` | `resolveTokenCredentials` | Custom access-token-to-SIP-credentials resolver |

## 🚨 Error Handling

Every transport, authorization, and media failure is represented as a `VoiceMLError` with -compatible numeric `code`, `description`, `explanation`, `causes`, and `solutions`:

| Code | `ErrorCode` constant | Meaning |
| --- | --- | --- |
| `31002` | `ConnectionDeclined` | Call rejected or declined (`404`, `480`, `486`, `603`) |
| `31003` | `ConnectionTimeout` | Signaling or answer timed out (`408`, `504`) |
| `31005` | `SignalingConnectionClosed` | WebSocket signaling connection closed unexpectedly |
| `31103` | `MaxParameterLengthExceeded` | `connect({ params })` exceeds 800 UTF-8 bytes |
| `31105` | `InvalidClientName` | Token `grants.identity` fails identity grammar |
| `31201` | `Authorization` | Registrar rejected authorization (`401` / `403` / `407`) |
| `31204` | `AccessTokenInvalid` | Access token cannot be decoded or is invalid |
| `31205` | `AccessTokenExpired` | Access token expired; automatic retries halt until `updateToken()` |
| `31401` | `MicrophonePermissionDenied` | User or browser denied microphone access |
| `31402` | `MicrophoneAcquisitionFailed` | The microphone is missing, in use, or does not meet the constraints |
| `53000` | `SignalingConnectionError` | Signaling connection could not be established (`5xx`) |
| `53405` | `MediaConnectionFailed` | Media connection failed or ICE restart timed out |

```ts
import { ErrorCode, isVoiceMLError, type VoiceMLError } from '@voicetel/voiceml-rtc-sdk';

device.on('error', (err: VoiceMLError) => {
  if (!isVoiceMLError(err)) return;

  if (err.code === ErrorCode.AccessTokenExpired) {
    // Mint a new token on your backend and rotate it
    void refreshToken().then((fresh) => device.updateToken(fresh));
  }
});

// The microphone is the call's: this follows `disconnect`, and is not
// raised on the device.
call.on('error', (err: VoiceMLError) => {
  if (err.code === ErrorCode.MicrophonePermissionDenied) {
    console.warn('Microphone access was denied:', err.solutions);
  }
});
```

Misuse of the API is different: a call the code should not have made throws, or rejects with, `InvalidStateError`, `InvalidArgumentError` or `NotSupportedError`. As in 's SDK these are plain errors with a `name` and a `message`, no `code`, and no `error` event.

## 🔁 Migration from `the reference SDK`

The `Device` and `Call` APIs, event names, state names, and numeric error codes match `the reference SDK`:

```ts
// Before — 
import { Device } from 'the reference SDK';

const device = new Device(Token, { logLevel: 'warn' });
await device.register();
const call = await device.connect({ params: { To: '+18005551234' } });

// After — VoiceML
import { Device } from '@voicetel/voiceml-rtc-sdk';

const device = new Device(voicemlToken, {
  logLevel: 'warn',
  sip: { domain: 'example.vml.voice.tel' },
});
await device.register();
const call = await device.connect({ params: { To: '+18005551234' } });
```

Switch your backend token endpoint to mint a VoiceML access token, swap the import, and pass your client domain in `sip`. The token does not name the domain, so `new Device(token)` alone does not work yet.

VoiceML prefers Opus. To match  Voice SDK 2.19.1's PCMU-first order, set
`sip.codecPreferences` on both devices:

```ts
const device = new Device(token, {
  sip: { domain, codecPreferences: ['pcmu', 'opus'] },
});
```

This limits audio codecs to PCMU and Opus. The peer must also support PCMU
for the call to use it. Check `call.codec` after `accept` to see what was negotiated.

For a `client:` destination, `180 Ringing` or `183 Session Progress` followed by `486 Busy Here`
without an explicit platform error matches the SDK receiver's `reject()`
sequence. The caller gets `call.error` (`31000 UnknownError`) while ringing,
then `disconnect`. Listen on the call for this error; it does not reach
`device.error`. The underlying SIP error is available as `error.originalError`.
An immediate `486` still reports `31002` on both the device and the call.

## 🔗 Related Projects

| Repository | Description |
| --- | --- |
| [`voiceml-node-sdk`](https://github.com/voicetel/voiceml-node-sdk) | Official TypeScript / Node SDK for the VoiceML REST API |
| [`voiceml-python-sdk`](https://github.com/voicetel/voiceml-python-sdk) | Official Python SDK for the VoiceML REST API |
| [`voiceml-go-sdk`](https://github.com/voicetel/voiceml-go-sdk) | Official Go SDK for the VoiceML REST API |
| [`voiceml-salesforce`](https://github.com/voicetel/voiceml-salesforce) | VoiceML partner-telephony and messaging connector for Salesforce Service Cloud Voice |
| [`voiceml-odoo-connect`](https://github.com/voicetel/voiceml-odoo-connect) | VoiceML telephony, WebRTC softphone, and messaging connector for Odoo |
| [`voiceml-phone-desktop`](https://github.com/voicetel/voiceml-phone-desktop) | VoiceML Phone WebRTC SIP softphone for Windows, macOS, and Linux (Electron) |
| [`voiceml-phone-mobile`](https://github.com/voicetel/voiceml-phone-mobile) | VoiceML Phone WebRTC SIP softphone for Android and iOS (Capacitor) |

## 🛠️ Development

```bash
git clone https://github.com/voicetel/voiceml-rtc-sdk
cd voiceml-rtc-sdk
npm ci

# Lint
npm run lint

# Type check
npm run typecheck

# Unit and transport tests (fast, no network)
npm test

# Coverage report
npm run test:coverage

# Build ESM + CJS + .d.ts
npm run build

# Run the local browser demo page (http://localhost:8080/demo/)
npm run demo
```

- `npm run build` writes ESM to `dist/esm` with its declarations in `dist/types`, and CommonJS with its declarations to `dist/cjs`. The source maps contain the source.
- `npm test` runs offline without a prior build; once `dist/` exists, `tests/package.test.ts` also loads the built package with native ESM `import` and CommonJS `require`, and compiles TypeScript projects of each kind against the packed tarball. `npm run check:exports` checks the same resolution with `@arethetypeswrong/cli`.
- Set `VOICEML_SERVER_DIR` to a trusted VoiceML checkout to run [Voice contract tests](docs/voice-parity.md) automatically after `npm test`. `npm run test:voice -- --twilio` also compares selected live  responses with the recorded goldens.
- `npm run test:rtc` runs [browser SDK comparisons](docs/rtc-parity.md) against the captured  Voice SDK reference. Install Chromium first with `npx playwright-core install chromium`. Live comparisons require explicit flags.
- `npm run demo` builds the package and serves a demo page at `http://localhost:8080/demo/` (override the port with `PORT`) that registers a device and places or takes calls.

## 📖 API Documentation

- **State machines:** [docs/state-machines.md](docs/state-machines.md)
- **SIP transport internals:** [docs/sip-transport.md](docs/sip-transport.md)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **Platform reference docs:** [voicetel.com/docs/api/v0.9/voiceml/](https://voicetel.com/docs/api/v0.9/voiceml/)
- **SDK catalogue:** [voicetel.com/docs/voiceml-sdks/](https://voicetel.com/docs/voiceml-sdks/)
- **Type definitions:** all public classes, options, events, and error types are exported from `@voicetel/voiceml-rtc-sdk`.

## 🙌 Contributors

- [Michael Mavroudis](https://github.com/mavroudis) — Lead Developer

Contributions welcome. Open an issue describing the change you want to make, or send a pull request against `main`.

## 💖 Sponsors

| Sponsor | Contribution |
| --- | --- |
| [VoiceTel Communications](https://voicetel.com) | Primary development and production hosting |

## 📄 License

MIT. See [LICENSE](LICENSE).
