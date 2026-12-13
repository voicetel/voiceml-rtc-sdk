# Changelog

Notable changes to this package. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `Device` and `Call`, with the states, events, methods and error codes of 's Voice SDK.
- `SipTransport`: registration, calls in and out, DTMF, messages during a call and reconnection, over SIP on a secure WebSocket and WebRTC. The access token is the credential.
- A demo page: `npm run demo`.
- The package: TypeScript source, ESM, CommonJS and type builds, Vitest, ESLint, and a continuous integration workflow.

### Changed

- Node 20.19 is the lowest version supported, and continuous integration runs on 20.19, 22 and 24.

### Removed

- The exports that were internals of the SIP transport: `TokenDigestAuthentication`, `installTokenAuthentication`, `SipTransportCall`, `SipCallMediaConfig`, `encodeParamHeaders`, `extractCustomParameters` and `createCodecModifier`.

### Fixed

- A call or a registration asked for after the connection dropped reconnects, where it failed with a 503 before.
- `sendDigits()` plays every digit, and starts a pause when the digits before it have been played.
- A hangup from the far side is answered.
- Wake-ups, token updates and retries that overlap make one registration, and no error.
- A refused microphone is reported with `error` (31208) before `disconnect`.
- A ringing call that has not been answered no longer stops another from being placed or taken.
- Calls that are over are released by the device.
