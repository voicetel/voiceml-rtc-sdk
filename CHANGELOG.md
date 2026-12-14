# Changelog

Notable changes to this package. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `incomingPush`, `callEndedPush` and `wakeTimeout` on `Device`, with `handlePushNotification()` and `declinePushCall()`.
- `sip.iceGatheringTimeoutMs`: how long a call waits for its ICE candidates. The default is 2 seconds, where it was sip.js's 5.
- The audio of a `183 Session Progress` is played: the ringback, or an announcement, where there was silence until the answer. `ringing(true)` announces it.
- `sip.keepAliveIntervalMs`: how often the platform is asked whether the signalling connection still works, every 30 seconds by default.

### Changed

- `updateToken()` with a token for another identity unregisters the old address and registers the new one, once the calls in progress are over. Before, the device reported the new identity and stayed registered as the old one.
- A token that is past its expiry by the local clock is offered to the platform, which decides. A machine with a wrong clock could not register before.
- `sip.domain` has to be a host name, and the options that are lengths of time have to be positive numbers: `InvalidArgumentError` otherwise.
- An outgoing call is always addressed to the client's own domain. A `sip:` address given as `To` still reaches the application in the parameters. Before, the call went to that address, which the platform's edge refuses and can block the caller's network for.
- `ringing` is raised once for a call, and once more if early media begins after that, where every `180` and `183` raised it.
- A `MESSAGE`, an `INFO` and an `INVITE` without any answer fail after 10 seconds (53000), where it took 32.
- `sip.js` is pinned to 0.21.2 exactly, in place of `^0.21.2`.
- `call.parameters` of an outgoing call has no `To` and `From` any more, as in 's SDK. The target is in `call.customParameters`.
- A version of `sip.js` without the internals this package goes by is refused with an error that names them.

### Fixed

- A phone that is woken by push has one contact at the registrar, where each start of the app and each new push token added one that was called and pushed to for weeks. A page that closes leaves it, so that a push can still find the phone.
- A microphone or speaker that one call cannot change to is changed for none: calls that had changed go back, the choice for later calls stays, and the new microphone is closed.
- An incoming call was declined by itself after ringing for 60 seconds, an ignored one included.
- `destroy()` of a `SipTransport` used without a `Device` ends its calls and closes their media.
- A call whose `To` has two colons or more is placed, where it stayed `connecting`.
- `updateToken()` with a token that cannot be read raises `error` (31204), and the device goes on with the one it has. With the token it has already, it does nothing.
- A signalling connection that looks open and is dead, as after a sleep or a change of network, is found out and opened again: within 5 seconds of the page waking, and within 40 otherwise. The device stayed `registered` and unreachable for up to ten minutes before.
- The refusal of a token that was replaced meanwhile raises no `error`, and no longer cancels `tokenWillExpire` for the one in use.

## [0.2.0] - 2026-12-14

### Added

- `Device` and `Call`, with the states, events, methods and error codes of 's Voice SDK.
- `SipTransport`: registration, calls in and out, DTMF, messages during a call and reconnection, over SIP on a secure WebSocket and WebRTC. The access token is the credential.
- Call quality: `sample` once a second, `volume` twenty times a second, and `warning` / `warning-cleared`, with the measures, thresholds and public warning names of 's Voice SDK 2.19 (`network-quality-*` and `audio-level-*`).
- `device.audio`: the microphones and speakers there are, and which is used, during a call too.
- A log of each step of a registration and a call at `debug`, and of every SIP message at `trace`, without credentials.
- A push adapter for apps that are woken for a call.
- A demo page: `npm run demo`.
- The package: TypeScript source, ESM, CommonJS and type builds, Vitest, ESLint, and a continuous integration workflow.

### Changed

- `sip.server` is optional for a `*.vml.voice.tel` domain: `new Device(token, { sip: { domain } })`. The address the README gave before did not exist.
- Incoming calls use `X-VoiceML-From` for `call.parameters.From` when it names a valid client, so numeric identities such as `client:7501` remain distinct from phone numbers.
- A `client:` call rejected with SIP 486 after 180 Ringing or 183 Session Progress now emits call-only `31000 UnknownError` before disconnect, matching  Voice SDK 2.19.1. Explicit platform codes still take precedence.
- Node 20.19 is the lowest version supported, and continuous integration runs on 20.19, 22 and 24.
- `InvalidStateError` and `InvalidArgumentError` are plain errors, as in 's SDK: no `code`, and no prefix on the message. `NotSupportedError` is new, for a browser without a choice of speaker.

### Removed

- The exports that were internals of the SIP transport: `TokenDigestAuthentication`, `installTokenAuthentication`, `SipTransportCall`, `SipCallMediaConfig`, `encodeParamHeaders`, `extractCustomParameters` and `createCodecModifier`.

### Fixed

- A call or a registration asked for after the connection dropped reconnects, where it failed with a 503 before.
- `sendDigits()` plays every digit, and starts a pause when the digits before it have been played.
- A hangup from the far side is answered.
- Wake-ups, token updates and retries that overlap make one registration, and no error.
- A microphone that was refused (31401) or could not be opened (31402) is reported with `error` on the call, after `disconnect`, as in 's SDK.
- A ringing call that has not been answered no longer stops another from being placed or taken.
- Calls that are over are released by the device.
- A call is kept through a dropped signalling connection, and its media is restored with an ICE restart.
- The signalling connection is opened again during a call on a device that is not registered, or whose token has expired. Before, such a call was stranded.
- A call ended while signalling is down is ended on the platform too, once signalling is back.
- An ICE restart brings the audio back. On the platform it was accepted and then left the call silent.
- `destroy()` gives the registration up before the connection closes.
- A registration whose refresh is refused is announced and asked for again, and so is one that fails after `updateToken()`.
- An event listener that throws no longer leaves a registration or a call half-changed. The exception is reported as uncaught.
- A connection that drops while the device is registering raises one `error`, not two.
- A call that cannot be placed raises `error` and `disconnect`, and a target with any character can be dialled.
