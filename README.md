# 📞 VoiceML RTC SDK

The official TypeScript / JavaScript WebRTC client SDK for the [VoiceML](https://voiceml.voicetel.com) platform — SIP over secure WebSocket (WSS) and WebRTC voice calling for web pages, Electron apps, and Capacitor apps, with a  Voice SDK–compatible `Device` and `Call` API.

![Version](https://img.shields.io/badge/version-0.4.0-blue)
![License](https://img.shields.io/badge/license-MIT%20%2B%20Commons%20Clause-green)
![Browsers](https://img.shields.io/badge/browsers-Chrome%20%7C%20Edge%20%7C%20Firefox%20%7C%20Safari-blue)
![Typed](https://img.shields.io/badge/typed-strict-blue)
[![CI](https://github.com/voicetel/voiceml-rtc-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/voicetel/voiceml-rtc-sdk/actions/workflows/ci.yml)

Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## 📚 Table of Contents

- [Features](#-features)
- [Installation](#-installation)
- [Quickstart](#-quickstart)
- [Examples](#-examples)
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
- **-compatible error codes** — `VoiceMLError` carries 's numeric codes (`20104`, `31002`, `31103`, `31201`, `31401`, `53000`, `53405`, and more) with descriptions, causes, and solutions.

### 🔁 Production-Grade SIP-over-WSS Transport
- **Built on `sip.js` 0.21.2** (peer dependency) — lazy-loaded on first `register()` or `connect()`, so constructing a `Device` opens no socket.
- **Access-token authentication** — authenticates SIP digest challenges with a short-lived server-minted VoiceML access token (`token="<JWT>"`), never a SIP password in the browser.
- **Media resilience** — 's codec order (PCMU, then Opus with in-band FEC), configurable STUN/TURN ICE servers, ICE restart on media loss, RFC 4733 DTMF with SIP `INFO` fallback, and in-dialog SIP `MESSAGE`.
- **Automatic recovery** — jittered exponential-backoff reconnection, browser `online` and `visibilitychange` wake recovery, bounded auth retries, and credential-redacted diagnostic logging.
- **Pluggable `Transport` seam** — swap in a mock transport for tests or provide a custom transport implementation.

### 🎧 Audio, Preflight and Push
- **`device.audio`** — microphones and speakers, input selection retained across calls, output-device routing, input level, local and remote audio processors, and the ringing and call sounds.
- **`PreflightTest`** — a test call that reports the network and media quality before a real one (`Device.runPreflight(token)`).
- **Push wake** — hands native push notifications (FCM, APNs, Client Call Notifications) to the SDK for apps that are woken for an incoming call. See [docs/push.md](docs/push.md).

### 🧪 Tested Offline
- Full unit and integration test suite running against an in-memory fake SIP registrar, fake WebSocket, and headless WebRTC session description handler — zero network sockets and zero browser binaries required.

### 📦 Clean Distribution
- Zero bundled runtime dependencies in the npm package (`sip.js 0.21.2` as the sole peer dependency).
- A ready-to-load browser bundle with `sip.js` included, for a `<script>` tag.
- ESM and CommonJS builds with their declarations, built with `tsc`.

## 🚀 Installation

From npm, with the `sip.js` peer dependency:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
# or
pnpm add @voicetel.com/voiceml-rtc sip.js@0.21.2
# or
yarn add @voicetel.com/voiceml-rtc sip.js@0.21.2
```

Both `import` and `require` work:

```js
const { Device } = require('@voicetel.com/voiceml-rtc');
```

### CDN script tag

Without a bundler, load the browser build, which includes `sip.js`, and use the global `VoiceML`:

```html
<script src="https://cdn.jsdelivr.net/npm/@voicetel.com/voiceml-rtc@0.4.0/dist/browser/voiceml-rtc.min.js"></script>
<script>
  const device = new VoiceML.Device(token);
</script>
```

Pin the version, as above, so the page cannot change under you. See [docs/browser-bundle.md](docs/browser-bundle.md).

### GitHub Packages

The same build is published to GitHub Packages under the owner scope, as `@voicetel/voiceml-rtc`:

```bash
echo "@voicetel:registry=https://npm.pkg.github.com" >> .npmrc
npm install @voicetel/voiceml-rtc sip.js@0.21.2
```

GitHub Packages needs a GitHub token with `read:packages` even for public packages. Import it as `@voicetel/voiceml-rtc`; the API is the same.

### Requirements

- **Runtime:** a secure context with WebRTC (`RTCPeerConnection` and `navigator.mediaDevices.getUserMedia`), on one of the [minimum runtime versions](docs/runtime-support.md) below or newer. The package is ES2022 with no polyfills. Live browser checks cover Chromium, Firefox and Safari on macOS; [what is not checked in Safari](docs/sip-transport.md#safari-validation), and Safari on iOS, is listed apart. Test playback, microphone permissions and wake behavior in the target browser, Electron or Capacitor runtime before deployment.
- **Network:** WSS for signalling, and outbound UDP from the client to the platform's media servers for the audio. See [Network and TURN](#network-and-turn).
- **Tooling / Node:** Node.js `>=20.19` for building and running tests.
- **TypeScript** (optional): 5.3 or later, with `node16`, `nodenext`, `bundler` or `node10` module resolution. ESM and CommonJS projects both work.
- **Peer dependency:** `sip.js` `0.21.2`, exactly: the SDK relies on internals of this version.
- **Server credential:** a VoiceML access token minted on your backend.

| Runtime | Oldest supported |
| --- | --- |
| Chrome | 103 |
| Edge | 103 |
| Firefox | 100 |
| Safari (macOS) | 16.0 |
| Safari and WKWebView (iOS, iPadOS) | iOS 16.0 |
| Android System WebView | 103 |
| Electron | 20 |

On iOS, every browser and WKWebView (Capacitor included) runs the system WebKit, so the minimum there is the iOS version. On Android it is the System WebView version. CI checks the built package against these versions ([how](docs/runtime-support.md#the-gate)).

### Network and TURN

VoiceML hosts no TURN relay. A call needs outbound UDP from the client to the platform's media servers. On a network that blocks UDP, the application has to supply its own TURN relay through `iceServers`; STUN only discovers addresses and carries no audio.

By default the SDK uses Google's and Cloudflare's public STUN servers, `stun:stun.l.google.com:19302` and `stun:stun.cloudflare.com:3478` (exported as `DEFAULT_ICE_SERVERS`). To use others, pass your own list, which replaces the default:

```ts
const device = new Device(token, {
  sip: { iceServers: [{ urls: 'stun:stun.example.com:3478' }] },
});
```

`iceServers: []` uses none. One call can have its own with `connect({ rtcConfiguration: { iceServers } })` or `accept({ rtcConfiguration: { iceServers } })`.

**For networks that block UDP, we recommend [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/).** Your server keeps a Cloudflare TURN key and, for each signed-in user, calls `POST https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers` with `Authorization: Bearer <TURN key secret>` and the body `{"ttl": 86400}`. The answer is `{ "iceServers": [...] }`, with short-lived credentials and TURN over UDP, TCP and TLS, on ports 443 and 80 too. Pass that array to the `Device`:

```ts
// Your server answers with the VoiceML token and Cloudflare's iceServers.
const session = (await fetch('/api/voiceml/token').then((r) => r.json())) as {
  token: string;
  iceServers: RTCIceServer[];
};
const device = new Device(session.token, { sip: { iceServers: session.iceServers } });
```

The TURN key never reaches the browser. [examples/cloudflare-turn](examples/cloudflare-turn) sets this up, with [examples/token-server](examples/token-server) issuing both the token and the TURN credentials. TURN through Cloudflare to the VoiceML media servers has not been validated live yet, so test calls from your users' networks before relying on it.

## 🏁 Quickstart

### 1. Mint an access token on your server

The browser never sees your API key. Your backend signs a short-lived VoiceML access token for the signed-in user: an HS256 JWT in 's access-token format, signed with an API key's secret. With Node and no dependencies:

```js
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const { VOICEML_ACCOUNT_SID, VOICEML_API_KEY, VOICEML_API_SECRET, VOICEML_APP_SID } = process.env;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function accessToken(identity, ttl = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
  const claims = encode({
    iss: VOICEML_API_KEY,
    sub: VOICEML_ACCOUNT_SID,
    iat: now,
    exp: now + ttl,
    jti: `${VOICEML_API_KEY}-${randomUUID()}`,
    grants: {
      identity, // 1 to 121 letters, digits or underscores
      voice: { incoming: { allow: true }, outgoing: { application_sid: VOICEML_APP_SID } },
    },
  });
  const unsigned = `${header}.${claims}`;
  return `${unsigned}.${createHmac('sha256', VOICEML_API_SECRET).update(unsigned).digest('base64url')}`;
}

createServer((request, response) => {
  // Authenticate your user first, and take the identity from your session.
  if (request.url !== '/api/voiceml/token') return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': 'text/plain' }).end(accessToken('alice'));
}).listen(3000);
```

`outgoing.application_sid` is the TwiML application that `connect()` runs; leave `outgoing` out for a device that only takes calls. The platform refuses a token that lives longer than 24 hours. A complete server is in [examples/token-server](examples/token-server).

### 2. Register and call from the browser

```ts
import { Device, type Call, type VoiceMLError } from '@voicetel.com/voiceml-rtc';

// Fetch a short-lived VoiceML access token from your backend
const token = await fetch('/api/voiceml/token').then((r) => r.text());

const device = new Device(token, { logLevel: 'warn' });

device.on('registered', () => {
  console.log('Ready as', device.identity);
});

device.on('incoming', (call: Call) => {
  console.log('Incoming call from', call.parameters.From);
  call.on('accept', () => console.log('Connected on codec', call.codec));
  call.on('disconnect', () => console.log('Call ended'));
  // What goes wrong with a call is raised on the call, not on the device.
  call.on('error', (err) => console.error('Incoming call failed', err));
  call.accept();
});

device.on('tokenWillExpire', async () => {
  const freshToken = await fetch('/api/voiceml/token').then((r) => r.text());
  device.updateToken(freshToken);
});

// Registration, connection and token. Always listen for it: as with any
// EventEmitter, an 'error' of the device that nobody listens for is thrown.
device.on('error', (err: VoiceMLError) => {
  console.error(`Error ${err.code}: ${err.message}`);
});

// Call from a user gesture so browser audio playback is permitted
await device.register();

// Await initial input, connection and INVITE setup (up to 800 UTF-8 bytes of
// parameters). An early failure rejects here, before any Call is exposed —
// except a microphone the browser refused, which is the call's own failure:
// connect() still resolves, and the call ends with `disconnect`, then
// `error` 31401. With no network, this waits until there is one, as
// 's does.
const outgoing = await device.connect({
  params: { To: '+12025550123', accountRef: 'order-42' },
});

// Once connect() resolves, later progress and failures arrive as Call events.
outgoing.on('error', (err) => console.error('Outgoing call failed', err));
outgoing.on('ringing', (hasEarlyMedia) => console.log('Ringing', hasEarlyMedia));
outgoing.on('accept', () => {
  outgoing.mute(false);
  outgoing.sendDigits('123w#');
});
outgoing.on('disconnect', () => console.log('Outgoing call closed'));
```

## 🧪 Examples

Runnable examples, each with its own README, are in [`examples/`](examples). CI builds them against the current source.

| Example | What it shows |
| --- | --- |
| [`token-server`](examples/token-server) | Minting short-lived access tokens in Node, with no dependencies |
| [`browser-quickstart`](examples/browser-quickstart) | Register, call, answer, mute, DTMF and hang up from a plain HTML page |
| [`cloudflare-turn`](examples/cloudflare-turn) | TURN relay through Cloudflare Realtime for networks that block UDP (VoiceML hosts no TURN) |
| [`cdn-script-tag`](examples/cdn-script-tag) | The same from a `<script>` tag, with no build step |
| [`react`](examples/react) | A `useDevice` hook and a dialer component |
| [`-migration`](examples/-migration) | The same code on `the reference SDK` and on this SDK, side by side |
| [`electron`](examples/electron) and [`capacitor`](examples/capacitor) | Minimal desktop and mobile shells |

## 🔑 Authentication

The browser never holds a SIP password. Your server mints a short-lived VoiceML access token (JWT carrying `grants.identity` — 1 to 121 ASCII letters, digits, or underscores) and hands it to the client:

- `SipTransport` authenticates SIP digest challenges (`401` / `407`) using `grants.identity` as the digest username, the raw access token as the digest password, and an extra `token="<JWT>"` digest parameter.
- `Device` emits `tokenWillExpire` `tokenRefreshMs` milliseconds before `exp` (default `10000` ms). It counts from the first `register()` or `connect()`: until then, check the age of the token yourself. See [The expiry notice](docs/state-machines.md#the-expiry-notice).
- A token that expired all the same, for example during sleep, is reported with [error `20104`](#-error-handling).
- Call `device.updateToken(freshToken)` to rotate the credential without tearing down an active call.
- Pass a custom `credentials(token, domain)` resolver in `SipTransportOptions` if your deployment uses a custom token layout.

## 🗺️ API Overview

### `Device`

| Member | Kind | Summary |
| --- | --- | --- |
| `new Device(token, options)` | constructor | Creates a device in `unregistered` state without opening a socket |
| `register()` / `unregister()` | method | Registers or unregisters the identity for incoming calls |
| `connect({ params, rtcConfiguration, rtcConstraints })` | method | Awaits initial input/signalling setup, then resolves an outgoing `Call`; early setup failures reject before a Call exists, except a microphone the browser refused, which ends the call with `disconnect`, then `error` 31401 or 31402. Works even when unregistered |
| `updateToken(token)` | method | Rotates the access token and re-registers without dropping active calls |
| `updateOptions(options)` | method | Updates `allowIncomingWhileBusy`, `appName`, `appVersion`, `closeProtection`, `codecPreferences`, `disableAudioContextSounds`, `dscp`, `fileInputStream`, `logLevel`, `maxAverageBitrate`, `maxCallSignalingTimeoutMs`, `sounds`, `tokenRefreshMs` |
| `handlePushNotification(payload)` / `declinePushCall(callId)` | method | Hands a native wake, call-ended push or unchanged Client Call Notification to the SDK, and declines a pushed call before its INVITE arrives. A bridge token is redeemed once on the next authenticated REGISTER. See [docs/push.md](docs/push.md) |
| `disconnectAll()` / `destroy()` | method | Ends active calls or tears down registration, socket, and listeners |
| `state`, `token`, `identity`, `isBusy`, `calls` | accessor | Current device state and active call list |
| `audio` | accessor | Microphones and speakers: which there are, which are used, and the capture constraints. The chosen microphone is acquired at once and retained across calls, as 's is; speakers are a collection several of which can play at once, with `delete()` and `test()`. `null` without media devices |
| `registering`, `registered`, `unregistered`, `destroyed`, `incoming`, `incomingPush`, `callEndedPush`, `wakeTimeout`, `tokenWillExpire`, `error` | event | Typed lifecycle, push wake ([docs/push.md](docs/push.md)), and error notifications |

### `Call`

| Member | Kind | Summary |
| --- | --- | --- |
| `accept({ rtcConfiguration, rtcConstraints }?)` / `reject({ statusCode }?)` / `ignore()` | method | Answer, decline, or silently ignore a `pending` incoming call. A bare `reject()` sends `600` (Busy Everywhere); `statusCode` chooses `486`, `603` or `503` |
| `disconnect()` | method | Cancels a connecting/ringing call or sends `BYE` on an open call |
| `mute(shouldMute?)` / `isMuted()` | method | Mutes or unmutes outbound audio tracks |
| `sendDigits(digits)` | method | Returns `void`; sends DTMF (`0–9`, `*`, `#`, `w` for 500 ms pause) over RFC 4733 RTP or SIP `INFO`. Digits given while the call rings are kept and sent once it opens |
| `sendMessage(message)` | method | Returns the generated `voiceEventSid` immediately, then sends an in-dialog `CallMessage` over SIP `MESSAGE`. A message given while the call rings is kept and sent once the call opens. After acceptance, `messageSent` carries exactly `{ content, contentType, messageType, voiceEventSid }`: the first three as the application passed them, with the generated `voiceEventSid`. An omitted `contentType` stays `undefined` there and defaults to `application/json` only on the wire |
| `postFeedback(score?, issue?)` | method | Publishes call-quality feedback, including after the call ends. An omitted score means the user declined. Resolves after the first send attempt or buffering; invalid scores/issues throw synchronously || `status()` | method | Returns `pending`, `connecting`, `ringing`, `open`, `reconnecting`, or `closed` |
| `parameters`, `customParameters`, `direction`, `codec`, `callerInfo` | accessor | Call metadata, custom parameters, negotiated codec, and caller verification |
| `getLocalStream()` / `getRemoteStream()` | method | Active local and remote `MediaStream` instances |
| `ringing`, `accept`, `disconnect`, `cancel`, `reject`, `mute`, `reconnecting`, `reconnected`, `audio`, `sample`, `volume`, `warning`, `warning-cleared`, `messageSent`, `messageReceived`, `error` | event | Typed call lifecycle, media, quality, and messaging events |

### `SipTransportOptions`

| Option | Default | Purpose |
| --- | --- | --- |
| `domain` | from the token | SIP registrar domain. The token names its account, and the platform takes the device to the account's first domain with registration enabled, which is where `client:` calls are sent. Set it for another domain (`<tenant>.vml.voice.tel`), or for a token that names no account |
| `server` | `wss://<domain>:8443` | Secure WebSocket URI of the SIP edge. Required for a domain outside `vml.voice.tel` |
| `iceServers` | Public Google and Cloudflare STUN | STUN / TURN servers passed to `RTCPeerConnection` |
| `iceGatheringTimeoutMs` | `2000` | The longest a call waits for its ICE candidates before it is sent |
| `codecPreferences` | `['pcmu', 'opus']` | Audio codecs this device lists first in its SDP, in order — 's default. The others the browser has follow. The answering side selects the codec. `['opus', 'pcmu']` puts Opus, with its in-band error correction, first |
| `codecs` | all the browser has | The only audio codecs to offer and to answer with, in the order of `codecPreferences`. CN and `telephone-event` stay |
| `maxAverageBitrate` | none | The average bitrate of Opus to ask the other side for at most, in bits a second: `6000` to `510000`, and any other value is ignored |
| `dscp` | `true` | Marks the audio of calls as high priority on the network, 's option of the same name: the DSCP marking of the media packets, in the browsers that do it. `updateOptions({ dscp })` changes it for the calls from now on |
| `registerExpires` | `600` | SIP `REGISTER` expiry interval in seconds |
| `reconnectMinMs` / `reconnectMaxMs` | `100` / `20000` | Exponential backoff bounds in milliseconds |
| `reconnectJitter` | `true` | Makes each reconnect delay up to 40 percent longer or shorter |
| `maxCallSignalingTimeoutMs` | `0` | For how long after its signalling connection drops a call has it retried at least once a second. Also an option of the `Device`, as in 's SDK |
| `keepAliveIntervalMs` | `10000` | After how long without a message the signalling connection is checked. One on which nothing arrives for 5 more seconds is opened again. `0` leaves only the checks when the browser comes online or the page is shown |
| `dtmfPauseMs` | `500` | Duration of each `w` pause in `sendDigits()` |
| `credentials` | `resolveTokenCredentials` | Custom access-token-to-SIP-credentials resolver |

### `device.audio` (`AudioHelper`)

| Member | Kind | Summary |
| --- | --- | --- |
| `availableInputDevices` / `availableOutputDevices` | accessor | The microphones and speakers the browser lists, by device ID |
| `inputDevice` / `setInputDevice(id)` / `unsetInputDevice()` | method | The chosen microphone. It is opened at once and kept across calls |
| `speakerDevices` / `ringtoneDevices` | accessor | Where calls and the ringtone play: `set()`, `get()`, `delete()`, `test()`. Needs `isOutputSelectionSupported` |
| `setAudioConstraints(c)` / `unsetAudioConstraints()` | method | Capture constraints for the microphone |
| `addProcessor(p, isRemote?)` / `removeProcessor(p, isRemote?)` | method | Process the local or the remote audio with your own `AudioProcessor` |
| `incoming()` / `outgoing()` / `disconnect()` / `digits()` | method | Turn the SDK's sounds on or off (see [Sounds](#sounds)) |
| `deviceChange`, `inputVolume` | event | Devices plugged in or out, and the microphone level |

### `PreflightTest`

`Device.runPreflight(token, options)` places a test call and reports the network and audio quality before a real call.

| Member | Kind | Summary |
| --- | --- | --- |
| `status`, `callSid`, `latestSample`, `report`, `startTime`, `endTime` | accessor | Progress and the final `PreflightReport` |
| `stop()` | method | Ends the test; it fails with `31008` |
| `connected`, `sample`, `warning`, `completed`, `failed` | event | The call connected, a sample a second, quality warnings, and the result |

## 🚨 Error Handling

Every transport, authorization, and media failure is a `VoiceMLError` with 's numeric `code`, plus `description`, `explanation`, `causes`, and `solutions`. The SDK raises these itself:

| Code | `ErrorCode` constant | Meaning |
| --- | --- | --- |
| `20101` | `AccessTokenInvalidVoice` | The access token cannot be read or grants no identity, or the platform could not validate it |
| `20104` | `AccessTokenExpiredVoice` | The access token has expired. Registration stops until `updateToken()` |
| `31000` | `UnknownError` | No more precise code applies: for example a ringing `client:` call that was rejected, or a platform code the SDK does not know. Also the first of the two errors of a connection that cannot be opened, as in 's SDK |
| `31002` | `ConnectionDeclined` | Call declined or destination unavailable (`410`, `480`, `600`) |
| `31003` | `ConnectionTimeout` | Signaling or answer timed out (`408`, `504`), the media connection was interrupted in a browser that cannot show an ICE restart finish, or the 30 seconds' ICE retry budget ran out |
| `31005` | `SignalingConnectionClosed` | The WebSocket signaling connection broke, or could not be opened: `31000` comes just before it then |
| `31008` | `CallCancelled` | The call was cancelled: not answered in time, taken by another instance of the same identity, or a preflight test stopped with `stop()` |
| `31009` | `TransportError` | No transport to send on: it was destroyed, or the push adapter failed |
| `31100` | `MalformedRequest` | The `To` of a call cannot be made into a SIP address |
| `31103` | `MaxParameterLengthExceeded` | `connect({ params })` exceeds 800 UTF-8 bytes |
| `31105` | `InvalidClientName` | Token `grants.identity` fails identity grammar |
| `31201` | `Authorization` | Authorization refused with no more precise reason (`401` / `403` / `407`). Registration stops after three refusals in a row, until `updateToken()` |
| `31206` | `RateExceeded` | Too many requests (`429`) |
| `31401` | `MicrophonePermissionDenied` | User or browser denied microphone access |
| `31402` | `MicrophoneAcquisitionFailed` | The microphone is missing, in use, or does not meet the constraints |
| `31404` | `NotFound` | No one is at a call's destination (`404`) |
| `31480` | `TemporarilyUnavailable` | The destination cannot take the call now (`503`) |
| `31486` | `BusyHere` | The destination declined with busy (`486`) |
| `31603` | `Decline` | The destination declined the call (`603`) |
| `53000` | `SignalingConnectionError` | The platform could not serve a request (`500`, `502`), or a request had no answer in 10 seconds. A refused `register()` or `unregister()` reports it too when the registrar answers with a call-destination status (`404`, `410`, `480`, `486`, `600`, `603`, `503`): the destination codes above belong to the call path, as  reports a failed registration with signalling codes |
| `53001` | `SignalingConnectionDisconnected` | Given with a call's `reconnecting`: its signalling connection was lost, or could not be reopened. The audio goes on meanwhile |
| `53405` | `MediaConnectionFailed` | Media connection failed: an offer on a call in progress found the call gone from the platform (`481`, `408`), or was refused while the media had failed. Also raised, without ending the call, when the browser refuses to play the remote audio (a `PlaybackError`; it is tried again on the next click or key; 's SDK only logs it) or cannot read the call's statistics |

These come only from the platform, which names the code in its answer:

| Code | `ErrorCode` constant | Meaning |
| --- | --- | --- |
| `31001` | `ApplicationNotFound` | The application the token names does not exist |
| `20151` | `AuthenticationFailed` | The platform could not check the credentials of the request |
| `31101` | `MissingParameterArray` | The request is missing its parameters |
| `31102` | `AuthorizationTokenMissing` | The request has no access token |
| `31104` | `InvalidBridgeToken` | The call could not be rejoined |
| `31107` | `ReconnectParameterInvalid` | The `connectToken` names a call this account or identity cannot take |
| `31202` | `AccessTokenSignatureValidationFailed` | The token was not signed with the secret of its key |
| `31203` | `NoValidAccount` | The token's account does not exist or is disabled |
| `31207` | `AccessTokenExpirationTooLong` | The token lives longer than 24 hours |
| `31209` | `ReconnectAttempt` | The `connectToken` is another identity's |
| `31210` | `CallMessageEventTypeInvalid` | The message is not of a type the platform takes |
| `31212` | `PayloadSizeExceeded` | The message is larger than the platform takes |
| `31400` | `BadRequest` | The platform could not read the request |

The signalling has numbers of its own for two faults of a token. As in 's SDK, the errors you get carry the general code instead, so do not check for these:

| Code | `ErrorCode` constant | Raised as |
| --- | --- | --- |
| `31204` | `AccessTokenInvalid` | `20101`, `AccessTokenInvalidVoice` |
| `31205` | `AccessTokenExpired` | `20104`, `AccessTokenExpiredVoice` |
| `53400` | `ClientLocalDescFailed` | `53405`, `MediaConnectionFailed` |
| `53402` | `ClientRemoteDescFailed` | `53405`, `MediaConnectionFailed` |

Renew a token that has expired:

```ts
import { ErrorCode, type VoiceMLError } from '@voicetel.com/voiceml-rtc';

device.on('error', (err: VoiceMLError) => {
  if (err.code === ErrorCode.AccessTokenExpiredVoice) {
    // Mint a new token on your backend. A device that was registered, or was
    // registering, registers again with it.
    void refreshToken().then((fresh) => device.updateToken(fresh));
  }
});

// What goes wrong with a call is raised on the call alone, unless its token was
// refused. When its media failed, as here, `error` follows `disconnect`; when
// the far side ended it with an error, `error` comes first. A microphone the
// browser refused ends the call with `disconnect`, then `error` 31401.
call.on('error', (err: VoiceMLError) => {
  if (err.code === ErrorCode.MicrophonePermissionDenied) {
    console.warn('Microphone access was denied:', err.solutions);
  }
});
```

Misuse of the API is different: a call the code should not have made throws, or rejects with, `InvalidStateError`, `InvalidArgumentError` or `NotSupportedError`. As in 's SDK these are plain errors with a `name` and a `message`, no `code`, and no `error` event.

## 🔁 Migration from `the reference SDK`

Switch your backend token endpoint to mint a VoiceML access token, and swap the import. `new Device(token)` finds your account's client domain and its edge from the token.

The promise boundaries match 's: `register()` and `unregister()` reject
operational failures and also announce them with the Device `error` event.
`connect()` rejects an initial input or INVITE setup failure before
returning a Call. Neither `register()` nor `connect()` gives up on a connection
that cannot be opened: each attempt the network fails raises `error` twice (31000 and
31005), and they go on once the network is back. A socket that is accepted and never
speaks is given up after 5 seconds and tried again without an error, as 's SDK does. After it resolves, later call failures use the Call `error`
and `disconnect` events, so both promise handling and event handling belong in
the migrated code.

```ts
// Before: 
import { Device } from 'the reference SDK';

const device = new Device(Token, { logLevel: 'warn' });
await device.register();
// Early setup rejects the promise; no Call is returned.
const call = await device.connect({ params: { To: '+12025550123' } });
// Failures after that boundary arrive on the returned Call.
call.on('error', (error) => console.error(error));
```

```ts
// After: VoiceML
import { Device } from '@voicetel.com/voiceml-rtc';

const device = new Device(voicemlToken, { logLevel: 'warn' });
await device.register();
// The same early-setup rejection boundary applies here.
const call = await device.connect({ params: { To: '+12025550123' } });
call.on('error', (error) => console.error(error));
```

The comparison below is with the type declarations of `the reference SDK` 2.19.2.

### What matches

- Every event of `Device` and `Call`, with its arguments, and every state of both.
- What becomes of an exception in a listener, and of an `error` that nobody listens for; which errors are raised on the `Device` and which on the `Call`; and whether `error` comes before `disconnect` or after it. See [Events and exceptions](docs/state-machines.md#events-and-exceptions).
- `sendDigits()` returns `void`. `sendMessage()` returns its `KX…` `voiceEventSid` synchronously, and `messageSent` follows signalling acceptance. Transport failures raise `error`, never an unhandled send rejection.
- `new Device(token)`, with nothing else to configure.
- The methods and accessors of both, except for those in the next two tables.
- The default call-quality events  publishes: the per-second sample batches (`quality-metrics-samples`), the network and audio quality warnings and their clearings, and the lost ICE connectivity. They go to the platform's EndpointEvents endpoint, as `postFeedback` does.
- The `allowIncomingWhileBusy`, `closeProtection`, `dscp`, `fileInputStream`, `logLevel`, and `tokenRefreshMs` options.
- The numeric code and the `name` of every error in [Error Handling](#-error-handling), and the quality warning names.

### What differs

These are the differences a migration is most likely to meet. **[Differences from 's Voice SDK](docs/-differences.md) is the whole list, with the reason for each and what to check.**

|  | This SDK |
| --- | --- |
| `call.status()` says `open` as soon as a lost signalling connection is back, though the media is still lost | It says `reconnecting` until both are back: nobody can hear anything before that. `reconnecting` and `reconnected` are raised as by 's |
| `updateOptions({ fileInputStream })` gives the stream to later calls only | It changes the calls in progress over to it as well, all of them or none, and later calls start from it. A transport without `useInputStream` throws `NotSupportedError`, and a call that cannot change over raises the device's `error`. As with 's, `device.audio` is not told of the stream |
| With `fileInputStream` set, `setInputDevice()` changes current calls but later calls use the file stream again | The microphone selection replaces file input for later calls too. Call `updateOptions({ fileInputStream })` again to return to file input |
| `edge` picks a region | The client domain of the token's account leads to the nearest edge. `sip.domain` and `sip.server` set others |
| `rtcConfiguration` of a call is the whole configuration of its `RTCPeerConnection` | It goes over the SDK's own: without `iceServers`, those of `sip.iceServers` are used, which a call can need to recover its audio |
| `codecPreferences`, default PCMU then Opus | `sip.codecPreferences`, the same default; `['opus', 'pcmu']` puts Opus first, with its in-band error correction |
| A hangup made while the signalling connection is lost is not sent | It is kept for up to 60 seconds and sent on the next connection, so that the other party's call ends |
| Errors are subclasses of `the reference error class` | Errors are `VoiceMLError`. Use `isVoiceMLError()` and compare `code` with `ErrorCode` |

### What is absent

From JavaScript, an option that is not supported is ignored without a warning. In TypeScript each is a compile error. The `Device` options are left out on purpose; see [What is absent](docs/-differences.md#what-is-absent).

| Where | Not in this SDK | Instead |
| --- | --- | --- |
| `Device` options | `edge`, `enableImprovedSignalingErrorPrecision`, `enumerateDevices`, `forceAggressiveIceNomination`, `getUserMedia`, `MediaStream`, `RTCPeerConnection` | `sip.codecPreferences` and `sip.server` for codecs and edge |
| `Device` members | `edge`, `home` | |
| `Call` members | `outboundConnectionId` | |

### Sounds

The SDK plays sounds at the moments 's does, and all of them are on from the beginning:

| Sound | Played | Turn off with |
| --- | --- | --- |
| Ringtone | For an incoming call, until a call is connected, placed or ignored, or the last one ringing is over. Not during another call | `device.audio.incoming(false)` |
| Connected | Once, when a call that was placed is connected | `device.audio.outgoing(false)` |
| Ended | Once, when a call ends. Not when it was cancelled, rejected or ignored | `device.audio.disconnect(false)` |
| Digits | A short tone for each digit of `sendDigits()` | `device.audio.digits(false)` |

**In an application for Android or iOS, turn the ringtone off.** The system rings there, and the two would play at once. **An application whose dialpad plays its own tones** — the Salesforce dialpad does — should call `device.audio.digits(false)`, or the agent hears every digit twice. The toggle is a VoiceML addition: 's SDK has no way to turn these tones off, so code that leaves it alone keeps them on. Only the tones are affected; the digits still reach the wire.

The sounds are not 's recordings. They are made in the SDK, so nothing is loaded from a network. To play your own, give their URLs:

```ts
const device = new Device(token, { sounds: { incoming: '/sounds/ring.mp3' } });
```

The ringtone is played on `device.audio.ringtoneDevices` and the others on `speakerDevices`. A browser plays nothing until the user has clicked or typed in the page, so show an incoming call as well. A page with a content security policy needs `media-src data:` for the SDK's own sounds. [Ringing sounds](docs/ringing.md) has the rest.

### Codecs

The default codec order is 's: PCMU first, then Opus, with the others
the browser has following in its own order. To put Opus first — with its
in-band error correction — set `codecPreferences`:

```ts
const device = new Device(token, { codecPreferences: ['opus', 'pcmu'] });
```

Both `codecPreferences` and `maxAverageBitrate` are also options of the
`Device` itself, as in 's SDK, and so is `dscp`.

This is the order in which this device lists its codecs, and the others the
browser has follow. It does not decide the codec of the call: the side that
answers selects it, and a call that offers PCMU first can still use Opus. To
rule Opus out, name the codecs there may be with `sip: { codecs: ['pcmu'] }`;
the other side must then support one of them. Check `call.codec` after
`accept` to see what was negotiated.

### A rejected `client:` call

For a `client:` destination, `180 Ringing` or `183 Session Progress` followed by `600 Busy Everywhere`
(or `486 Busy Here`, when the receiver chose `statusCode: 486`) without an explicit platform error matches
the SDK receiver's `reject()`
sequence. The caller gets `call.error` (`31000 UnknownError`) while ringing,
then `disconnect`. Listen on the call for this error; it does not reach
`device.error`. The underlying SIP error is available as `error.originalError`.
An immediate `486` reports `31486 BusyHere`, and an immediate `600` reports
`31002 ConnectionDeclined`, each also on the call alone.

### The decline's status

A bare `reject()` answers `600 Busy Everywhere`, as 's platform does
when a client declines. A `6xx` is relayed to the caller at once; a `4xx`
waits for every branch of a forked call to finish, which can leave the caller
ringing for tens of seconds. The optional `statusCode` — a VoiceML addition —
lets an application say why it declined, so that whatever answers on the far
side can tell the three apart:

```ts
call.reject();                        // 600 Busy Everywhere
call.reject({ statusCode: 486 });     // 486 Busy Here (held while the fork ends)
call.reject({ statusCode: 603 });     // 603 Decline
call.reject({ statusCode: 503 });     // 503 Service Unavailable
```

A status is chosen once, when `reject()` is called: one made while the
signalling connection is down keeps it. The caller maps what it receives to
the precise errors of the table above: `486` to `31486 BusyHere`, `603` to
`31603 Decline` and `503` to `31480 TemporarilyUnavailable` — except the
`client:` rejection after ringing described above, which reports `31000
UnknownError`. Any other value throws `InvalidArgumentError`.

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
- Set `VOICEML_SERVER_DIR` to a trusted checkout of the VoiceML server to run [Voice contract tests](docs/voice-parity.md) automatically after `npm test`. `npm run test:voice -- --twilio` also compares selected live  responses with the recorded goldens.
- `npm run test:rtc` runs [browser SDK comparisons](docs/rtc-parity.md) against the captured  Voice SDK reference. Install Chromium first with `npx playwright-core install chromium`. Live comparisons require explicit flags.
- `npm run demo` builds the package and serves a demo page at `http://localhost:8080/demo/` (override the port with `PORT`) that registers a device and places or takes calls.

## 📖 API Documentation

- **Differences from 's SDK:** [docs/-differences.md](docs/-differences.md)
- **State machines:** [docs/state-machines.md](docs/state-machines.md)
- **SIP transport internals:** [docs/sip-transport.md](docs/sip-transport.md)
- **Push wake:** [docs/push.md](docs/push.md)
- **Runtime support:** [docs/runtime-support.md](docs/runtime-support.md)
- **Security policy:** [SECURITY.md](SECURITY.md)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **Platform reference docs:** [voicetel.com/docs/api/v0.9/voiceml/](https://voicetel.com/docs/api/v0.9/voiceml/)
- **SDK catalogue:** [voicetel.com/docs/voiceml-sdks/](https://voicetel.com/docs/voiceml-sdks/)
- **Type definitions:** all public classes, options, events, and error types are exported from `@voicetel.com/voiceml-rtc`.

## 🙌 Contributors

- [Michael Mavroudis](https://github.com/mavroudis) — Lead Developer

Contributions welcome. Open an issue describing the change you want to make, or send a pull request against `main`; [CONTRIBUTING.md](CONTRIBUTING.md) has the checks.

## 💖 Sponsors

| Sponsor | Contribution |
| --- | --- |
| [VoiceTel Communications](https://voicetel.com) | Primary development and production hosting |

## 📄 License

MIT with the Commons Clause restriction. See [LICENSE](LICENSE) and [voicetel.com/legal/](https://voicetel.com/legal/).
