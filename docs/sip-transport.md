# SIP transport

`SipTransport` (`src/sip/sip-transport.ts`) implements the SDK's `Transport` seam over SIP-over-WSS and WebRTC using `sip.js` 0.21.2. All `Device` and `Call` state-machine rules remain in `src/device.ts` and `src/call.ts`; `SipTransport` and `SipTransportCall` translate SIP signalling and WebRTC peer-connection events into `TransportEvents` and `TransportCallEvents`.

## Construction and lazy loading

Creating `new SipTransport(options)` or `new Device(token, { sip: options })` opens no WebSocket and sends no SIP traffic. A connection is opened lazily on the first `register()` or `connect()`.

`sip.js` 0.21.2 ships as an ES module (`"type": "module"`). To support both ESM (`import`) and CommonJS (`require`) consumers on Node 18.17+ and in bundlers, `SipTransport` loads `sip.js` dynamically via `import('sip.js')` on first connection rather than at module evaluation time.

## Access-token SIP digest authentication

The SDK never holds a SIP password. By default (`resolveTokenCredentials`), `SipTransport` extracts `grants.identity` from the VoiceML access token and authenticates SIP digest challenges (`401 Unauthorized`, `407 Proxy Authentication Required`) with:

- `username="<identity>"`
- the raw access token as the RFC 2617/7616 MD5 digest password
- an extra `token="<JWT>"` digest parameter appended to the `Authorization` / `Proxy-Authorization` header

OpenSIPS forwards the raw authorization header verbatim to `register-auth`, which verifies the JWT and recomputes the digest using the verified token as the password. Applications with non-standard token shapes may pass a custom `credentials(token, domain)` resolver.

`TokenDigestAuthentication` reads the current credentials dynamically on every challenge, and `SipTransport` clears cached `Authorization` headers on `sip.js`'s long-lived `Registerer` request before every `register()` and `unregister()` so `updateToken()` takes effect immediately on re-registration without dropping active calls.

## Custom parameters and call metadata

- Outgoing `connect({ params })` values are encoded into a single JSON `X-VoiceML-Params` SIP header on the outgoing `INVITE`, preserving case-sensitive keys and preventing CR/LF header injection.
- Incoming `INVITE` headers populate `call.parameters` (`From`, `To`, `CallSid` from `X-Call-Sid` or SIP `Call-ID`, `AccountSid` from `X-Account-Sid`), `call.callerInfo` (`X-Caller-Verified`), and `call.customParameters` (reading `X-VoiceML-Params` JSON with fallback to `X-VoiceML-Param-*` / `X-Twilio-Param-*`).
- For outgoing calls, `SipTransportCall` emits `open` from the `200 OK` response handler after extracting `X-Call-Sid`, `X-Account-Sid`, and the negotiated primary codec so all metadata is available inside `call.on('accept', ...)`.

## Codecs, ICE, DTMF, and in-dialog messages

- **Codecs**: `createCodecModifier()` orders SDP audio payloads to `['opus', 'pcmu', 'pcma']` by default (keeping `CN` and `telephone-event`), strips unsupported codecs, and sets `useinbandfec=1` on Opus `a=fmtp`.
- **ICE**: defaults to `stun:stun.l.google.com:19302` (`DEFAULT_ICE_SERVERS`); callers may pass platform TURN/STUN servers via `iceServers`.
- **DTMF**: sends digits over RFC 4733 RTP (`SessionDescriptionHandler.sendDtmf`), pausing `dtmfPauseMs` (default 500 ms) on `w`, and falling back to RFC 2976 SIP `INFO` (`application/dtmf-relay`) when RTP DTMF is unavailable.
- **In-dialog messaging**: `sendMessage()` sends in-dialog SIP `MESSAGE` with JSON `CallMessage` payloads; incoming in-dialog `MESSAGE` requests are accepted and emitted as `messageReceived`.

## Reconnection and wake recovery

- On unexpected WebSocket disconnect while registered, `SipTransport` emits `unregistered` and `error` (`SignalingConnectionClosed`) and retries `reconnect()` + `REGISTER` with exponential backoff (`reconnectMinMs` to `reconnectMaxMs`), leaving established call dialogs intact where the network allows.
- Browser `window` `online` and `document` `visibilitychange` (`visible`) events trigger an immediate reconnect attempt (`reconnectNow()`), cleaned up on `destroy()`.
- A registrar rejection mapped to `ErrorCode.AccessTokenExpired` (`31205`) halts automatic retries until `updateToken()` + `register()` supplies a fresh token.
