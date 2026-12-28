# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 0.8.x   | ✅        |
| < 0.8   | ❌        |

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Use GitHub's private vulnerability reporting for this repository:
**Security → Report a vulnerability** (or
<https://github.com/voicetel/voiceml-rtc-sdk/security/advisories/new>).

Include, where possible:

- A description of the issue and its impact
- Steps to reproduce or a proof of concept
- Affected version(s), browser or app runtime, and configuration

You can expect an acknowledgement within a few business days. Please
allow reasonable time for a fix before any public disclosure.

## Scope Notes

This SDK runs in the user's browser, Electron or Capacitor app, and
connects to the VoiceML platform over SIP on a secure WebSocket and
WebRTC media. What the SDK does, and what remains the application's
responsibility:

- **Access tokens, never API keys.** The SDK authenticates with a
  short-lived VoiceML access token that your backend mints. Never ship
  an AccountSid, API key secret or auth token to the client: anyone can
  read them from the page. Mint tokens on your server for an
  authenticated user, keep their lifetime short (the platform refuses
  more than 24 hours), and rotate them with `device.updateToken()` on
  `tokenWillExpire`.
- **No SIP password.** The access token is the SIP digest password and
  is also sent as a `token="<JWT>"` digest parameter. It goes only to
  the endpoint that `sip.server` and `sip.domain` select, so treat both
  as trusted configuration: never take them from a URL, a form field, a
  `postMessage` or anything else an attacker can steer, or the token is
  handed to their server. The SDK refuses any `server` that is not
  `wss://`.
- **Logs.** Every message of the SDK's logger is redacted: the
  `Authorization` / `Proxy-Authorization` headers, the bridge and
  reconnect tokens, digest `token` and `response` values, anything that
  looks like a JWT, and RFC 8599 push tokens (`pn-prid`). Raise
  `logLevel` only while diagnosing, and do not log tokens, push tokens
  or SIP traces yourself. Redact them from logs you attach to an issue.
- **Microphone and media permissions.** The microphone is acquired for
  a call, or when an input device is chosen with
  `device.audio.setInputDevice()`, and released once the device has no
  call left and nothing is chosen. WebRTC needs a secure context
  (`https:` or `localhost`); in Electron and Capacitor grant the media
  permission only to your own origin. Media is encrypted with DTLS-SRTP
  between the client and the platform's media servers.
- **Network.** VoiceML hosts no TURN relay. TURN credentials an
  application supplies through `iceServers` reach every user of the
  page, so issue them short-lived from your backend.
- **Push.** Push registration tokens and Client Call Notification
  payloads identify a user's device. Pass them to the SDK unchanged and
  keep them out of analytics and logs.
- **Meetings.** The meeting service is the VoiceML dashboard and the account's
  own media service keys stay in the platform's tenant configuration; no media
  service key reaches the browser or the published package. The SDK receives
  only a base URL, an opaque participant token, ICE servers and a room policy.
  Media travels directly between the browser and the account's own media
  service, never through the dashboard, its tunnel or a VoiceML server; the
  dashboard carries signaling only. Treat the participant token as a bearer
  credential and do not log it.
- **Content security policy.** The SDK loads no remote code. Its own
  sounds are `data:` URLs (`media-src data:`); the signalling needs
  `connect-src wss:` for the edge.

Out of scope: vulnerabilities in a forked or modified copy of the
published `@voicetel.com/voiceml-rtc` package, in `sip.js` itself
(report those upstream), or in the browser's WebRTC implementation.
