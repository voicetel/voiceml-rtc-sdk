# Migrate from `@twilio/voice-sdk`

A side-by-side call flow for `@twilio/voice-sdk` 2.19.2 and VoiceML RTC SDK
0.6.0. The core `Device` and `Call` surface is compatible; the access token
and package import change. Read the [compatibility matrix](../../docs/twilio-compatibility.md)
for all shared behavior, VoiceML additions and remaining gaps.

## 1. Change the token, not the browser's identity model

Point the browser's token endpoint at your VoiceML backend. It returns a
VoiceML access token with the familiar identity and voice grants. Outgoing
calls still name a TwiML application whose Voice URL handles the call; see the
[token server](../token-server) for a dependency-free issuer.

Do not put a Twilio auth token, VoiceML signing-key secret or SIP password in
browser code.

## 2. Change the import

```bash
npm uninstall @twilio/voice-sdk
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```

### Before: `@twilio/voice-sdk`

```ts
import { Device, type Call } from '@twilio/voice-sdk';

const { token } = await fetch('/api/token').then((response) => response.json());
const device = new Device(token, { logLevel: 'warn' });

device.on('error', (error) => console.error(error.code, error.message));
device.on('incoming', (call: Call) => {
  call.on('error', (error) => console.error(error));
  call.accept();
});

await device.register();
const call = await device.connect({ params: { To: '+12025550123' } });
call.on('ringing', (hasEarlyMedia) => console.log({ hasEarlyMedia }));
call.on('accept', () => {
  call.mute(false);
  call.sendDigits('123w#');
});
call.on('disconnect', () => console.log('Call ended'));
```

### After: VoiceML

```ts
import { Device, type Call } from '@voicetel.com/voiceml-rtc';

const { token } = await fetch('/api/token').then((response) => response.json());
const device = new Device(token, { logLevel: 'warn' });

device.on('error', (error) => console.error(error.code, error.message));
device.on('incoming', (call: Call) => {
  call.on('error', (error) => console.error(error));
  call.accept();
});

await device.register();
const call = await device.connect({ params: { To: '+12025550123' } });
call.on('ringing', (hasEarlyMedia) => console.log({ hasEarlyMedia }));
call.on('accept', () => {
  call.mute(false);
  call.sendDigits('123w#');
});
call.on('disconnect', () => console.log('Call ended'));
```

Registration, incoming and outgoing calls, mute, DTMF, early media, call
messages, audio selection and the principal event ordering carry over. Keep
both Device and Call error listeners: operational failures are events as well
as promise rejections at the setup boundaries.

## 3. Check options and error classes

| Twilio Voice SDK | VoiceML RTC SDK | Migration note |
| --- | --- | --- |
| `Device.Options.codecPreferences` | `sip.codecPreferences` | The default remains PCMU, then Opus |
| `Device.Options.edge`, `device.edge`, `device.home` | The same options/accessors; edge names are opaque compatibility hints and actual platform metadata is exposed when supplied | VoiceML automatic account-domain routing always selects the working route; names do not guarantee geographic placement |
| `TwilioError` subclasses | `VoiceMLError`, `isVoiceMLError()` and `ErrorCode` | Numeric codes and names carry over; class checks do not |
| `Call.outboundConnectionId` | The same public accessor | The stable client-minted temporary ID is available before the platform's final CallSid arrives |
| `Call.AcceptOptions.rtcConfiguration` / `Device.ConnectOptions.rtcConfiguration` | The same per-call options | VoiceML merges it over its call configuration instead of treating it as the whole configuration |
| `fileInputStream` | The same option | VoiceML applies an update to current and future calls; check the behavioral notes |
| Constructor injection for `enumerateDevices`, `getUserMedia`, `MediaStream` or `RTCPeerConnection` | The same four constructor options | Overrides are creation-only, isolated per Device and used throughout audio, camera and SIP media setup |

VoiceML reports `reconnecting` until both signalling and media return. Code
that assumes a call is `open` as soon as signalling is back should use the
`reconnected` event or recheck media state.

## 4. Optional: use VoiceML additions

- [Camera video and in-call messages](../media-and-messaging.md)
- [Text messages and receipts](../../docs/messaging.md)
- [Hold, concurrent calls, consultation and handoff](../../docs/multi-call.md)
- [Audio diagnostics and hardware controls](../../docs/headsets.md)
- [Push wake](../../docs/push.md)

The [compatibility matrix](../../docs/twilio-compatibility.md) also lists what
VoiceML does not replace, including geographic Twilio edge pinning,
older-runtime support and separate Twilio platform products.
