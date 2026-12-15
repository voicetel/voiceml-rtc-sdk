# SIP transport

`SipTransport` (`src/sip/sip-transport.ts`) implements the SDK's `Transport` seam over SIP-over-WSS and WebRTC using `sip.js` 0.21.2. All `Device` and `Call` state-machine rules remain in `src/device.ts` and `src/call.ts`; `SipTransport` and `SipTransportCall` translate SIP signalling and WebRTC peer-connection events into `TransportEvents` and `TransportCallEvents`.

## Construction and lazy loading

Creating `new SipTransport(options)` or `new Device(token, { sip: options })` opens no WebSocket and sends no SIP traffic. A connection is opened lazily on the first `register()` or `connect()`.

`sip.js` 0.21.2 ships as an ES module (`"type": "module"`). To support both ESM (`import`) and CommonJS (`require`) consumers on Node 20.19+ and in bundlers, `SipTransport` loads `sip.js` dynamically via `import('sip.js')` on first connection rather than at module evaluation time.

The deployed platform edge (OpenSIPS `proto_wss`) refuses a WSS handshake that carries no `Origin` header — its `require_origin` parameter defaults to 1. Browsers and webviews always send `Origin`, so real deployments need no configuration; Node-based harnesses do, because the WHATWG WebSocket cannot set request headers. `scripts/live-ws.mjs` is a minimal RFC 6455 client that injects the header and exposes the DOM WebSocket surface the `sip.js` transport uses; the live checks install it as the global `WebSocket` (which `sip.js` resolves at connect time) before creating a `Device`.

## Access-token SIP digest authentication

The SDK never holds a SIP password. By default (`resolveTokenCredentials`), `SipTransport` extracts `grants.identity` from the VoiceML access token and authenticates SIP digest challenges (`401 Unauthorized`, `407 Proxy Authentication Required`) with:

- `username="<identity>"`
- the raw access token as the RFC 2617/7616 MD5 digest password
- an extra `token="<JWT>"` digest parameter appended to the `Authorization` / `Proxy-Authorization` header

OpenSIPS forwards the raw authorization header verbatim to `register-auth`, which verifies the JWT and recomputes the digest using the verified token as the password. Applications with non-standard token shapes may pass a custom `credentials(token, domain)` resolver.

`TokenDigestAuthentication` reads the current credentials dynamically on every challenge, and `SipTransport` clears cached `Authorization` headers on `sip.js`'s long-lived `Registerer` request before every `register()` and `unregister()` so `updateToken()` takes effect immediately on re-registration without dropping active calls.

## Custom parameters and call metadata

- Outgoing `connect({ params })` values are encoded into a single JSON `X-VoiceML-Params` SIP header on the outgoing `INVITE`, preserving case-sensitive keys and preventing CR/LF header injection. Every value is serialised as a JSON string, which is what the platform edge decodes: it parses the header as a strict JSON object of strings, and a header that is not one fails the call. The per-parameter `X-Twilio-Param-*` / `X-VoiceML-Param-*` headers are not read on outgoing calls; the JSON header is the only wire form.
- The platform applies no parameter size limit of its own — the SDK's 800 UTF-8-byte cap on `connect({ params })` is the only accounting — and merges with 's precedence: application parameters carried by the access token win over `connect()` parameters of the same name. The merged parameters reach the application's Voice URL on the initial request only.
- Incoming `INVITE` headers populate `call.parameters` (`From` from a validated `X-VoiceML-From` `client:<identity>` header or the `From` URI user, `To` as `client:<identity>`, `CallSid` from `X-Twilio-CallSid` with no SIP `Call-ID` fallback, `AccountSid` from `X-Twilio-AccountSid`, and `StirStatus` from `X-Twilio-VerStat`), `call.callerInfo` (`{ isVerified: true }` when `X-Twilio-VerStat` is `TN-Validation-Passed-A`, `{ isVerified: false }` for other values, or `null` when absent), and `call.customParameters` (reading `X-VoiceML-Params` JSON with fallback to `X-VoiceML-Param-*` / `X-Twilio-Param-*`). The per-parameter fallback is lossy: SIP header normalisation can change key case and turn underscores into hyphens. Use the JSON header when exact keys matter; when both forms are present, JSON values take precedence without hiding differently normalised fallback keys.
- The `INVITE` is addressed to the client's own domain whatever `To` is, a full `sip:` address included: the call runs the token's application, which reads `To` from the parameters. An address at another domain would be refused at the edge as a scanner's. A target with two colons or more cannot be written as an address, so the `INVITE` goes to `client` and the parameters carry the target.
- For outgoing calls, `SipTransportCall` reads `X-Twilio-CallSid` and `X-Twilio-AccountSid` on `180`/`183` and `200 OK` responses, and emits `open` from the `200 OK` response handler after extracting those headers and the negotiated primary codec so all metadata is available inside `call.on('accept', ...)`. `call.parameters` has no `To` or `From` for them, as in 's SDK: the target is the one given to `connect()`, in `call.customParameters`.
- For incoming calls, the initial offer supplies the pending call's codec. The SDP answer generated by `accept()` replaces it with the negotiated codec before `call.on('accept', ...)` fires.

## Codecs, ICE, DTMF, and in-dialog messages

- **Codecs**: `createCodecModifier()` puts the SDP audio payloads of `codecPreferences` first (`['opus', 'pcmu', 'pcma', 'g729']` by default), keeps the others the browser has after them in its own order, and sets `useinbandfec=1` on Opus `a=fmtp`. `codecs` names the only ones to keep, beside `CN` and `telephone-event`. G.729 is recognized as static payload type 18 or a dynamic `a=rtpmap` entry; the modifier never injects a codec the browser did not offer. `maxAverageBitrate` adds `maxaveragebitrate` to the Opus `a=fmtp` of every offer and answer this side makes. `tests/codec-parity.test.ts` runs the functions of 's SDK beside these.
- **ICE**: defaults to `stun:stun.l.google.com:19302` (`DEFAULT_ICE_SERVERS`); callers may pass platform TURN/STUN servers via `iceServers`. On the deployed platform a call is set up and has audio both ways with no STUN server at either end, because `rtpengine` has a public address and learns the client's from its checks. An ICE restart by the called side in Firefox is what needs one: without it the audio was lost in a live check that passes with it. `iceServers: []` is an option for an application that does not run in Firefox. A call waits for its candidates for `iceGatheringTimeoutMs` at most (default 2000), which is how long it takes where a server does not answer.
- **Early media**: the `Inviter` is created with `earlyMedia`, so a `183 Session Progress` with a description has its audio played before the answer: the ringback, or an announcement. `ringing` is raised with `true` then. `sip.js` needs an `INVITE` that does not fork for this; the edge sends one to a single media server. A connection that fails before the answer is restarted once the call is open.
- **Unanswered requests**: a `MESSAGE`, an `INFO` or an `INVITE` without an answer of any kind for 10 seconds fails with `SignalingConnectionError` (53000), and the connection is checked (see *Keep-alive*). An unanswered `REGISTER` has the connection checked too.
- **Incoming calls** ring until the caller or the platform gives up. `ignore()` sends nothing and leaves the call ringing elsewhere.
- **ICE recovery**: ICE `disconnected` raises `reconnecting` and allows three seconds for recovery before restarting ICE. ICE `failed` or a signalling socket reconnection with an established dialog starts the restart immediately. Repeated triggers share one re-INVITE with `sessionDescriptionHandlerOptions.offerOptions.iceRestart: true`. A `491 Request Pending` glare response rolls back the unaccepted offer and retries after an RFC 3261 §14.1 random delay; `481` and `408` end the call with `MediaConnectionFailed` (53405). If media stays `connected` / `completed`, an accepted or non-fatal refused restart settles as `reconnected`. If lost media does not recover within 10 seconds of starting the restart, the call ends with `MediaConnectionFailed` (53405). Outside Firefox the restart's offer is applied to the browser together with its answer, and all descriptions carry `a=tls-id` (RFC 8842): `rtpengine` answers a restart on the same port, and without these the call goes silent (`src/sip/ice-restart.ts` says why). Tested offline in `tests/ice-restart.test.ts` and `tests/ice-disconnected.test.ts`. The deployed "Live call check" covers Chromium and Firefox with the signalling connection of each side dropped in turn. A network change during a call has not been tested live.
- **DTMF**: sends digits over RFC 4733 RTP (`SessionDescriptionHandler.sendDtmf`), pausing `dtmfPauseMs` (default 500 ms) on `w`, and falling back to RFC 2976 SIP `INFO` (`application/dtmf-relay`) when RTP DTMF is unavailable.
- **In-dialog messaging**: `sendMessage()` sends the `CallMessage` as the JSON body of an in-dialog SIP `MESSAGE`. The body's type is always `application/json`; the message's own `contentType` describes its `content`, and defaults to `application/json`. Incoming in-dialog `MESSAGE` requests are accepted and emitted as `messageReceived`.

## Safari validation

Safari on macOS and iOS has not passed a device check yet. A WebKit test
runner cannot verify Safari's permissions, audio routing or sleep behavior.
Record each OS and Safari version separately, with the SDK revision and a
pass or failure for each step. Omit tokens, phone numbers and raw logs.

1. Use two test identities on a development domain with browser-to-browser
   routing. Open the demo (`npm run demo`) on localhost or serve it over
   HTTPS for a physical device. Register Safari and a second browser.
2. Call `client:<other identity>` from Safari, grant microphone access and
   accept on the other side. Verify speech by ear in both directions. Mute
   Safari, verify silence at the other end, then unmute and verify speech.
3. During the call, replace Safari's token with a fresh one for the same
   identity and select **Update token**. Verify uninterrupted audio. Hang
   up and confirm the microphone indicator clears.
4. Reverse the call and accept in Safari. Check playback with the site's
   default autoplay policy. A `PlaybackError` on the call is nonfatal.
   When `play()` is refused with `NotAllowedError`, the SDK retries once
   on the next click or keydown. Verify audible recovery, not just packets.
5. Background and restore Safari during a call. Record any interruption,
   recovery time and call state. After hangup, sleep and wake the device,
   then verify that a fresh incoming browser call reaches Safari.

## Call quality and audio devices

- **Quality**: `MediaMonitor` (`src/media/monitor.ts`) reads the peer connection's statistics once a second while a call is open and raises `sample`. A sample carries the addresses of the pair of ICE in use, `localAddress` and `remoteAddress`, while the browser reports them. The monitor raises `volume` every 50 ms from when the remote media arrives — a call's early media included — where the browser runs an `AudioContext`; one held suspended, for want of a user gesture, raises none. When the browser cannot give its statistics, the call raises `error` (53405) once and goes on, and samples resume when the browser answers. Warnings start five seconds after the call is made — as in 's SDK, which counts from the making of the `Call`, so a call that rang long has its warnings ready at the answer — and last five seconds at least. The measures, thresholds and public warning names are those of `the reference SDK` 2.19.1: `network-quality-high-rtt`, `network-quality-high-jitter`, `network-quality-low-mos`, `network-quality-high-packet-loss`, `network-quality-high-packets-lost-fraction`, `network-quality-low-bytes-received`, `network-quality-low-bytes-sent` and `audio-level-constant-audio-input-level`. As in 's SDK, a constant *output* level is not warned about. A lost ICE connectivity raises `ice-connectivity-lost` — which, as in 's SDK, carries no measure data — and the recovery clears it, also after a failure that never raised it.
- **Devices**: `device.audio` (`src/media/audio-helper.ts`) is `null` where there are no media devices or the transport has no `useInput` and `useOutput`. A change of microphone or speaker applies to every call in progress or to none. `setInputDevice()` opens the new microphone for each before any changes over; if one then cannot change, those that did go back. A call whose previous microphone can no longer be opened stays on the new one. It differs from 's in three ways: one speaker at a time, no ringtones or other sounds (the application plays those), and no audio processors.

## Reconnection and wake recovery

- **When the socket is reopened**: for as long as a registration is wanted, a call is in progress, or a hangup is still to be sent. Retries use the exponential backoff of 's SDK: 0.1 seconds at first, doubled each time up to 20 seconds (`reconnectMinMs` to `reconnectMaxMs`), and each up to 40 percent longer or shorter. Set `reconnectJitter: false` for deterministic delays. With `maxCallSignalingTimeoutMs`, a call has its connection retried at least once a second for that long. A refused `REGISTER` with a `Retry-After` is tried again after that time.
- **Without a registration**: a device that only places calls reconnects during a call and sends no `REGISTER`. With no call up, its socket stays closed until the next `register()` or `connect()`. A device whose token has expired also reconnects for its call, without registering.
- **What the application sees**: a connection that breaks (close code 1006 or 1015) raises `error` (`SignalingConnectionClosed`, 31005), and so does each attempt to open it again that fails. One that the platform closes in good order, or on which it falls silent, raises none. The device is then `unregistered`, if it was registered, and goes through `registering` to `registered` when it is restored. A socket that breaks while a `REGISTER` is unanswered raises 31005 once. `tests/reconnect-parity.test.ts` runs 's SDK beside this one down to the WebSocket. 's raises a 31000 besides for each attempt that fails.
- **Calls in progress**: when signalling is back, established dialogs send an ICE restart re-INVITE rather than hanging up locally. When ICE is `failed` while signalling is down, the offer waits for the socket, inside the same 10-second deadline.
- **Calls ended meanwhile**: a call ended while signalling is down is over at once for the application: `disconnect` is raised and the microphone released. Its `BYE`, `CANCEL` or `486` is sent when signalling is back, within 60 seconds. `destroy()` drops what is still unsent.
- **Keep-alive**: a browser can call a WebSocket open long after the other end is gone. 's platform sends heartbeats, and its SDK gives up a connection on which nothing came for 15 seconds. This platform sends none, so the SDK asks: when nothing has arrived for `keepAliveIntervalMs` (default 10000) it sends a SIP `OPTIONS`, which the edge answers before any other check. When nothing arrives for 5 more seconds the socket is closed and the reconnect above runs. Any message counts as a sign of life. Zero turns the interval off.
- **Wake**: browser `window` `online` and `document` `visibilitychange` (`visible`) events trigger an immediate reconnect attempt (`reconnectNow()`). A socket that looks open is asked at once, with 5 seconds to answer. The listeners are removed on `destroy()`.
- **`destroy()`** ends every call with its `BYE`, `CANCEL` or `486`, closes their media, gives the registration up, and closes the socket.

`tests/signalling-recovery.test.ts`, `tests/registration-exchange.test.ts`, `tests/liveness.test.ts` and `tests/transport-destroy.test.ts` cover these offline.

### Token expiry and refusals

- `tokenWillExpire` is counted from the first connection, and anew from each later one and each `updateToken()`. It fires ten seconds before the token's `exp` by default (`tokenRefreshMs`), or on the next timer turn for a still-valid token already inside that window. It goes on while the connection is down and without a registration. See [The expiry notice](state-machines.md#the-expiry-notice).
- The platform decides whether a token is good, so a wrong local clock does not keep a device from registering. The SDK checks `exp` itself only for a token the platform took while the local clock held it good too. One that has run out since is not sent: registration pauses and `AccessTokenExpiredVoice` (20104) is raised.
- The platform names the fault in `X-Twilio-Error`: 20104 for an expired token, which pauses registration too, and 20101 (`AccessTokenInvalidVoice`) for one it cannot validate. The signalling's own numbers for the two, 31205 and 31204, are raised as 20104 and 20101, as in 's SDK. A refusal with no code and a SIP reason that says the token expired is raised as 20104 too.
- A refusal marked 32202, or with no code or reason, is raised as `Authorization` (31201), or as 20104 when the token is past its `exp` by the local clock. The edge can answer an expired token this way. Three final 401/403/407 refusals, 20101 among them, pause registration; ordinary digest challenges do not count.
- `updateToken()` with a token that cannot be read raises `error` (20101) and changes nothing. With the token in use, it sends nothing and only counts the expiry notice anew.
- `updateToken()` with a token for another identity unregisters the old address, with the token it was registered with, and registers the new one: `unregistered`, `registering`, then `registered`. It waits for the calls in progress. `device.identity` is the one that is registered.
- `updateToken()` with a fresh token resumes a requested registration automatically. An outgoing-only device stays unregistered. A re-REGISTER that fails after `updateToken()` is retried with the backoff, unless the refusal pauses registration.
