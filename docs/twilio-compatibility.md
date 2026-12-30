# Twilio Voice SDK compatibility matrix

A practical comparison of **`@twilio/voice-sdk` 2.19.2** and **VoiceML RTC SDK
`main` (0.10 line)**, reviewed on 2026-12-21 and amended on 2026-12-30, from
their published packages, public TypeScript declarations and documentation.

This compares the browser Voice SDKs, not the whole Twilio and VoiceML
platforms. “Not in the Voice SDK” does not mean the Twilio platform cannot do
something: Programmable Video, Conversations, REST APIs, TwiML and other
Twilio products may provide it separately. Likewise, a VoiceML method does
not remove the need to configure the VoiceML application or remote peer.

- Twilio reference: [`@twilio/voice-sdk` 2.19.2](https://www.npmjs.com/package/@twilio/voice-sdk/v/2.19.2)
- VoiceML reference: [`@voicetel.com/voiceml-rtc` 0.10.1](https://www.npmjs.com/package/@voicetel.com/voiceml-rtc/v/0.10.1) and the `main` branch
- Migration example: [twilio-migration](../examples/twilio-migration)

## Core compatibility

| Capability | Twilio Voice SDK 2.19.2 | VoiceML RTC SDK 0.10 (`main`) | Migration note |
| --- | --- | --- | --- |
| Access-token identity and voice grants | Yes | Twilio-compatible shape | Change the token issuer; VoiceML outgoing grants still select a TwiML application |
| `Device` registration and incoming calls | Yes | Yes | `register()`, `unregister()`, `incoming`, `accept()`, `reject()` and `ignore()` carry over |
| Outgoing calls and custom parameters | Yes | Yes | `device.connect({ params })` carries over; VoiceML has an 800 UTF-8-byte parameter cap |
| `Device` / `Call` state and event models | Yes | Compatible core, with additions | Reconnect state semantics differ below |
| `edge` routing hints, including `'roaming'` | Selects Twilio geographic edges and fallback candidates | `edge` accepts names, arrays and the value `'roaming'` as opaque compatibility hints; VoiceML automatic account-domain routing or explicit SIP settings choose the working route | Unknown names cannot become hosts or prevent calls; no geographic pinning is implied |
| `device.edge` / `device.home` | Twilio selected edge and home region | Actual authenticated VoiceML edge/home metadata when supplied, otherwise null or the registrar domain | Informational only; not a strict geographic-placement API |
| `Call.outboundConnectionId` | Yes | Public stable transport value | Custom transports may omit it |
| Browser capture/constructor overrides | `enumerateDevices`, `getUserMedia`, `MediaStream`, `RTCPeerConnection` | The same four constructor options, isolated per Device and threaded through SIP media | Overrides are creation-only and never mutate globals |
| Mute, disconnect, DTMF and early media | Yes | Yes | `sendDigits()` remains synchronous and accepts `w` pauses |
| In-call application messages | `Call.sendMessage()` and `messageSent` | Compatible `CallMessage` API | VoiceML also queues sends made while the call rings |
| Local and remote media streams | Yes | Yes | VoiceML streams can contain camera video after an explicit upgrade |
| Audio input selection and retained streams | Yes | Yes | The core `device.audio` model carries over |
| Speaker/ringtone collections and output testing | Yes | Yes | Both have output collections and `test()`; VoiceML adds selected-output diagnostics |
| Call sounds, custom URLs and toggles | Default incoming, outgoing, disconnect and DTMF sounds; custom `sounds` URLs; `incoming()`, `outgoing()` and `disconnect()` toggles; `disableAudioContextSounds` | Compatible sound names and URLs, the three toggles and `disableAudioContextSounds`; generated built-in tones plus `digits()` | VoiceML generates its tones instead of loading audio files; `digits()` is new and `disableAudioContextSounds` controls the default digit tones |
| Local and remote `AudioProcessor` pipelines | Yes | Yes | Keep processor lifecycle and cleanup in mind during migration |
| Call-quality samples, warnings and feedback | Yes | Yes | VoiceML publishes the same families of quality measures and warnings |
| `Device.runPreflight()` | Yes | Yes | Compare report fields before replacing custom preflight UI |
| Multiple call objects and incoming-while-busy | `device.calls`, `allowIncomingWhileBusy` | Both, plus explicit active/held/waiting lists | VoiceML adds guided controls below |
| Signalling and ICE recovery | Yes | Yes | Event and state timing is not identical |
| Per-call `rtcConfiguration` and custom ICE servers | Yes | Yes | VoiceML merges the configuration over its own defaults |
| Codec preferences, average bitrate and DSCP options | Yes | Yes | VoiceML places transport options under `sip` where documented |
| ESM, CommonJS and browser distributions | Yes | Yes | VoiceML has an exact `sip.js` peer dependency; install it with the SDK |
| Typed errors with numeric codes | `TwilioError` classes | `VoiceMLError`, `ErrorCode`, `isVoiceMLError()` | Preserve numeric-code handling; change class-based checks |
| Manual `connectToken` reconnect | Public API; its documentation warns that only unanswered incoming calls are supported | Documented VoiceML reconnect and open-call handoff controls | Do not assume the same scope for every call state |

## VoiceML extensions

These are additions to the compatible core, not claims that every row is
unique across all Twilio products.

| Capability | Twilio browser Voice SDK 2.19.2 | VoiceML RTC SDK 0.10 (`main`) |
| --- | --- | --- |
| Camera video on a voice call | No video API in the Voice SDK | `device.meeting.startVideo()` / `stopVideo()`, with SIP renegotiation and remote video in `getRemoteStream()` |
| Camera enumeration and selection | No camera-selection API in the Voice SDK | `availableCameras`, `selectCamera()` and capability reporting |
| SMS and extension texts in the same Device API | No general text-message API in the Voice SDK | `device.messages.setHandler()` and `send()` |
| Delivery and read receipts for those texts | No corresponding Voice SDK API | `receipt`, `markRead()`, delivered/read/failed states and application-controlled acceptance |
| Busy lamps, voicemail waiting and published presence | No corresponding Voice SDK API | `device.blf`, `device.voicemail` and `device.presence`, by SIP event subscriptions. See [presence.md](presence.md) |
| Explicit call hold | No `Call.hold()` method | `call.hold()` / `isOnHold()`, using a re-INVITE |
| A call that another device answered | `cancel` carries nothing, so it reads as a missed call | `cancel` carries `{ answeredElsewhere }`, from the reason of the CANCEL |
| Guided concurrent-call operations | Applications orchestrate multiple call objects themselves | `connectAdditional()`, `answerWaiting()`, `swapCall()`, `consult()`, `cancelConsult()` and `handoffMedia()` |
| Open-call device handoff | No documented equivalent for answered calls | `device.handoffCall()` with a reconnect credential |
| Fresh media capability reports | A few audio booleans such as output-selection support | Device-call, meeting and detailed audio capability reports with reasons for unsupported controls |
| Identifier-free audio inventory and diagnostics | Raw device maps, preflight and output tests are available | `listDevices()`, `runDiagnostics()`, permission reports, microphone tests and selected-output tests |
| Microphone permission check/request helpers | No equivalent public helper pair in the published typings | `checkMicrophonePermission()` and `requestMicrophonePermission()` |
| Media Session hardware controls | No corresponding public API | Opt-in mute/hang-up controls and synchronization with `call.mute()` |
| Custom SIP WSS server/domain and digest credential resolver | Twilio service and edge model | `SipTransportOptions.server`, `domain` and `credentials` |
| Application-supplied transport implementation | No public pluggable transport seam comparable to VoiceML | Exported `Transport`, `TransportCall`, capability and texting contracts |
| Native push wake from the browser SDK | Not part of the published JS Voice SDK API | FCM/APNs/client-notification adapters and wake recovery for native shells |
| Standalone multi-party meetings | No meeting-room client in the Voice SDK | `Meeting.connect()`, `MeetingSession`, pre-join `MeetingPreview` capture, room media, chat, reactions, hands, lobby/notice events and an in-browser `MeetingRecorder` |
| Direct client-to-client calls | `connect()` runs the token's TwiML application | `connect({ params: { To: 'client:<identity>' }, direct: true })` with `grants.voice.outgoing.direct: true`; no application, recording, callback or CallSid |
| Sanitized incoming display name | Caller identity is carried on the call's parameters | `call.parameters.DisplayName` is the sanitized SIP `From` display name, separate from `From`, routing and identity |
| Custom decline status | `reject()` sends one fixed response | `reject({ statusCode: 486 \| 603 \| 503 })`; a bare `reject()` sends `600 Busy Everywhere` |
| Edge-hint diagnostics | No equivalent option or header | `reportEdgeHint` sends a bounded, sanitized `X-VoiceML-Edge-Hint` on REGISTER and outgoing INVITE for debugging only; it never affects routing |

## Twilio Voice SDK limitations this SDK addresses

This is a bounded list of limitations in the **Voice SDK API**, not an
exhaustive criticism of Twilio or its platform.

1. **Voice SDK media is audio-oriented.** There is no camera-video or
   screen-share API on `Call`. VoiceML adds opt-in camera video and remote
   video streams; screen sharing remains unsupported in VoiceML too.
2. **Text messaging is outside the Voice SDK.** SMS and extension texts need
   another API or product. VoiceML integrates texts, application acceptance,
   retry behavior and delivery/read receipts in `device.messages`.
3. **Concurrent calls are low-level building blocks.** Twilio exposes call
   objects and incoming-while-busy, but no `Call.hold()` or guided
   hold/swap/consult helpers. VoiceML supplies those operations and explicit
   capability results. Transfer completion and conference mixing still need
   an application or platform service.
4. **Operational audio diagnostics are fragmented.** Twilio already provides
   device maps, output tests, preflight and quality warnings. VoiceML adds a
   unified capability report, permission workflow, microphone diagnostics,
   identifier-free inventory and Media Session controls rather than replacing
   those working core features.
5. **The Voice SDK is tied to Twilio's service and edge model.** It does not
   expose VoiceML's custom SIP WSS endpoint, digest resolver or pluggable
   transport seam. VoiceML supports those deployment and testing models.
6. **Native push wake is not part of the browser Voice SDK API.** VoiceML
   includes adapters and wake recovery for Electron/Capacitor-style native
   shells.

## VoiceML gaps and trade-offs

VoiceML is not a complete drop-in replacement for every Twilio feature.

- **Edge names are compatibility hints, not geographic pinning.** Twilio `edge`
  names, arrays and the value `'roaming'` are accepted without changing the
  trusted VoiceML route; there is no separate `roaming` option. Use explicit
  `sip.domain` / `sip.server` for a specific deployment. Actual `device.edge` /
  `device.home` metadata depends on the platform response, and optional hint
  reporting has no routing effect.
- **Modern runtime floor.** VoiceML ships ES2022 without polyfills and its
  build/test tooling requires Node 20.19 or later. Twilio 2.19.2 ships ES5 and
  ESM builds and declares Node 12 or later for the package. Check the actual
  browser/runtime support matrix before migrating older clients.
- **An exact peer dependency.** VoiceML requires `sip.js` 0.21.2 alongside the
  package; Twilio's package does not expose that same peer-dependency requirement.
- **VoiceML does not host TURN.** Applications on UDP-restricted networks must
  supply and validate their own relay. Do not assume a public STUN server is a
  substitute for TURN.
- **Video needs remote interoperability.** The far end must negotiate video;
  browser permission, mobile interruption and deployed-service behavior still
  need validation on the intended devices.
- **Some meeting controls are deliberately unsupported.** VoiceML does not
  currently provide screen sharing, meeting handoff, consult-transfer
  completion or three-way mixing through these methods.
- **Text receipts depend on the recipient.** SMS phones and applications that
  send no receipts can leave a message at `sent`; `send()` resolving does not
  prove delivery.
- **Other Twilio products are other products.** This SDK does not replace
  Programmable Video, Conversations, Twilio REST APIs, account tooling or
  every TwiML/edge feature.

## Behavioral differences to check

| Area | Twilio Voice SDK | VoiceML RTC SDK | What to change |
| --- | --- | --- | --- |
| Reconnect state | Signalling restoration can leave the call `open` while media is still lost | `reconnecting` lasts until signalling and media are both back | Gate restored-media UI on `reconnected` or actual media state |
| `tokenWillExpire` after `updateToken()` | Counted from the next connection; the old token's notice stays under way | Counted anew at once, for the new token | Nothing; do not fetch a second token for a late notice |
| `fileInputStream` update | Primarily affects later calls | Changes current and future calls transactionally | Reapply file input when returning from a selected microphone |
| Per-call RTC configuration | Treated as the call's configuration | Merged over VoiceML's call configuration | Explicitly set fields that must override the defaults |
| Codec option location | Device/call options | VoiceML transport options, commonly under `sip` | Move configuration and verify negotiated `call.codec` |
| Errors | `TwilioError` subclasses | `VoiceMLError` and `ErrorCode` | Keep numeric-code checks; replace class imports and guards |
| Unsupported options | Unknown JS options can be ignored | TypeScript rejects unsupported options; explicit capability APIs report unsupported controls | Remove unsupported options and branch on capability results |

For code, see the [side-by-side migration example](../examples/twilio-migration).
For protocol names that remain Twilio-compatible, including `X-Twilio-*`
headers and `twilio-fpa` tokens, see [SIP transport](sip-transport.md) and the
[token server](../examples/token-server).
