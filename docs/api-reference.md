# API reference

This reference lists the public surface exported by `@voicetel.com/voiceml-rtc`
(and by the browser bundles). `Device`, `Call`, `device.audio`,
`device.meeting`, `device.messages`, `device.blf`, `device.voicemail`,
`device.presence` and the event seams are also summarized in
the [README API overview](../README.md#-api-overview). Guides for specific
features are linked from the [README API documentation](../README.md#-api-documentation).

`Device`, `Call`, `device.audio` and `PreflightTest` extend the SDK's typed
event emitter. They follow Node `EventEmitter` semantics (`on`, `once`, `off`,
`addListener`, `removeListener`, `removeAllListeners`, `prependListener`,
`prependOnceListener`, `emit`, `eventNames`, `listeners`, `rawListeners`,
`listenerCount`, `getMaxListeners`, `setMaxListeners`), with a closed event
map: an unknown event name is a TypeScript error. An exception in a listener
stops later listeners; an unhandled `error` event on `Device` or `device.audio`
is thrown, while a `Call`'s unhandled non-fatal `error` is dropped. See
[State machines](state-machines.md#events-and-exceptions).

## Exported values and types

Runtime exports from the package entry:

`Device`, `Call`, `PreflightTest`, `PreflightCallQuality`,
`PreflightTestStatus`, `Emitter`, `ErrorCode`, `VoiceMLError`,
`InvalidArgumentError`, `InvalidStateError`, `NotSupportedError`,
`voiceMLError`, `asVoiceMLError`, `isVoiceMLError`,
`DEFAULT_CODEC_PREFERENCES`, `DEFAULT_ICE_SERVERS`, `SipTransport`,
`parseLogLevel`, `Logger`, `resolveTokenCredentials`, `decodeToken`,
`CallDirection`, `CallStatus`, `DeviceState`, `VERSION`.

Exported types are grouped in the sections below: device/call options and
events, audio and hardware diagnostics, meeting media, messaging, multi-call
controls, preflight, push wake, logging, token claims, errors, and the
pluggable transport seam. The browser bundles expose the same values.

## Device

### `new Device(token, options?)`

Creates a device in the `unregistered` state. Constructor work opens no
socket. `token` must be a string; otherwise the constructor throws
`InvalidArgumentError`. When `transport` is omitted, a `SipTransport` is built
from `sip` options and the token-derived domain. `device.audio` is created when
the browser exposes media devices and the transport supports audio input and
output.

### `DeviceOptions`

| Option | Default | Meaning |
| --- | --- | --- |
| `allowIncomingWhileBusy` | `false` | Raise `incoming` while already on a call. Otherwise an arriving call is ignored here and keeps ringing elsewhere |
| `edge` | none | Opaque Twilio-compatible routing hint; string or string array. `'roaming'` is an accepted opaque value, not a separate option. It never chooses a hostname or replaces `sip.domain` / `sip.server` |
| `reportEdgeHint` | `false` | Sends the bounded, sanitized `X-VoiceML-Edge-Hint` on REGISTER and outgoing INVITE for debugging; never affects routing |
| `enumerateDevices` | native | Per-device override of `navigator.mediaDevices.enumerateDevices`; creation-only |
| `getUserMedia` | native | Per-device override of `navigator.mediaDevices.getUserMedia`; creation-only |
| `MediaStream` | native | Per-device `MediaStream` constructor override; creation-only |
| `RTCPeerConnection` | native | Per-device `RTCPeerConnection` constructor override; creation-only |
| `appName` | none | Application name included in feedback and EndpointEvents publisher metadata |
| `appVersion` | none | Application version included with `appName` |
| `codecPreferences` | `['pcmu', 'opus']` | Preferred audio codecs, most wanted first; overridden by `sip.codecPreferences`. Ignored by a custom `transport` |
| `maxAverageBitrate` | none | Opus maximum average bitrate request, `6000`–`510000` bits per second; invalid values are ignored. Overridden by `sip.maxAverageBitrate` |
| `dscp` | `true` | Mark call audio high priority on the network where the browser supports it; overridden by `sip.dscp` |
| `fileInputStream` | none | `MediaStream` used as every call's input instead of the microphone. Calls take clones. Selection later with `device.audio.setInputDevice()` replaces it for later calls. `updateOptions({ fileInputStream })` changes current and future calls |
| `closeProtection` | `false` | `true` or a string asks the user to confirm leaving or reloading while on a call |
| `disableAudioContextSounds` | `false` | Play default digit sounds with audio elements instead of Web Audio. Other sounds and custom URLs already use audio elements |
| `sounds` | built in | Custom URL per `Device.SoundName` |
| `logLevel` | `'error'` | `'trace'`, `'debug'`, `'info'`, `'warn'`, `'error'`, `'silent'`, or `0`–`5` |
| `maxCallSignalingTimeoutMs` | `0` | How long a call retries a dropped signaling connection at least once a second; overridden by `sip.maxCallSignalingTimeoutMs` |
| `tokenRefreshMs` | `10000` | Lead time in milliseconds before token `exp` for `tokenWillExpire`; non-negative numbers are accepted, other values keep the default |
| `maxSubscriptions` | `50` | The most subscriptions of `device.blf`, `device.voicemail` and `device.presence` together; a positive integer, or `InvalidArgumentError`. See [presence](presence.md#limits) |
| `transport` | built-in `SipTransport` | Custom `Transport` implementation; when supplied, the built-in SIP transport and `sip` options are not used |
| `sip` | none | Options for the built-in SIP transport. `domain` is optional here and derived from the token's account when omitted |

The overrides `enumerateDevices`, `getUserMedia`, `MediaStream`,
`RTCPeerConnection`, `transport` and `sip` are creation-only. `updateOptions()`
accepts every other `DeviceOptions` field (`UpdateDeviceOptions`):
`allowIncomingWhileBusy`, `appName`, `appVersion`, `closeProtection`,
`codecPreferences`, `disableAudioContextSounds`, `dscp`, `edge`,
`fileInputStream`, `logLevel`, `maxAverageBitrate`,
`maxCallSignalingTimeoutMs`, `maxSubscriptions`, `reportEdgeHint`, `sounds`,
`tokenRefreshMs`.

### Statics

| Member | Meaning |
| --- | --- |
| `Device.State` | `{ Unregistered: 'unregistered', Registering: 'registering', Registered: 'registered', Destroyed: 'destroyed' }` |
| `Device.EventName` | Event-name constants: `error`, `incoming`, `incomingPush`, `callEndedPush`, `wakeTimeout`, `destroyed`, `unregistered`, `registering`, `registered`, `tokenWillExpire` |
| `Device.SoundName` | Sound keys: `Incoming`, `Outgoing`, `Disconnect`, `Dtmf0`–`Dtmf9`, `DtmfS`, `DtmfH` (values `incoming`, `outgoing`, `disconnect`, `dtmf0`–`dtmf9`, `dtmfs`, `dtmfh`) |
| `Device.packageName` | `'@voicetel.com/voiceml-rtc'` |
| `Device.version` | Package `VERSION` |
| `Device.extension` | `'ogg'` when the browser reports Ogg Vorbis playback, otherwise `'mp3'` |
| `Device.audioContext` | Shared digit-tone `AudioContext`, or `undefined` where Web Audio is absent |
| `Device.isSupported` | Whether this runtime has `RTCPeerConnection` and `navigator.mediaDevices.getUserMedia` |
| `Device.runPreflight(token, options?)` | Starts a `PreflightTest`; see [PreflightTest](#preflighttest) |

### Properties (read-only getters)

| Member | Meaning |
| --- | --- |
| `state` | `unregistered`, `registering`, `registered` or `destroyed` |
| `token` | Last token accepted by the device |
| `identity` | Registered identity, or `null` until registration |
| `edge` | Actual platform-reported edge metadata, or `null` |
| `home` | Reported home, registered domain or credential domain, or `null` |
| `isBusy` | Whether an active or connecting call exists |
| `calls` | Snapshot array of current `Call` objects |
| `capabilities` | Frozen `DeviceCallCapabilities` map; each entry is `{ supported: boolean, reason?: string }` |
| `activeCalls` | Calls being set up or open and not on hold |
| `heldCalls` | Open calls currently on hold and isolated |
| `waitingCalls` | Pending incoming calls |
| `audio` | `AudioHelper` or `null` when media devices or the transport's input/output methods are unavailable |
| `meeting` | `MeetingMedia` controller |
| `messages` | `Messages` controller |
| `blf` | `Blf` controller: busy lamps |
| `voicemail` | `Voicemail` controller: messages waiting |
| `presence` | `Presence` controller: published status |

### Methods

| Method | Behavior |
| --- | --- |
| `register()` | Registers the identity for incoming calls. Throws `InvalidStateError` unless unregistered. Emits `registering`, then `registered`; failure emits `unregistered` and `error` and rejects |
| `unregister()` | Unregisters a registered device. Throws `InvalidStateError` unless registered. Emits `unregistered`; an unanswered un-REGISTER settles when the device is destroyed |
| `connect(options?)` | Places an outgoing call and resolves a `Call`. See [`ConnectOptions`](#connectoptions). Throws/rejects `InvalidStateError` when destroyed, busy, or another call is in early setup; rejects `InvalidArgumentError` for unreadable params or `connectToken`; early input/INVITE failures reject before a public `Call` exists |
| `connectAdditional(options?)` | Adds a call while holding the active one. Requires `capabilities.multiCall`; returns `CallControlResult<Call>` |
| `answerWaiting(call, options?)` | Holds the active call and accepts a pending incoming call. Requires `capabilities.callWaiting`; requires the call to be pending; rejects `InvalidStateError` while another call is setting up |
| `swapCall(call)` | Makes an open call active, holding the others. Requires `capabilities.swap` |
| `handoffMedia(from, to)` | Moves microphone and playback from one open call to another. Requires `capabilities.mediaHandoff`; rejects `InvalidArgumentError` for the same call |
| `consult(call, options?)` | Holds the open call and places a consultation call. Requires `capabilities.consult` |
| `cancelConsult(consultCall)` | Ends a consultation call and resumes its original if still open. Requires `capabilities.cancelConsult` |
| `completeConsultTransfer(consultCall)` | Always resolves `{ status: 'unsupported', reason }` |
| `startThreeWay(first, second?)` | Always resolves `{ status: 'unsupported', reason }` |
| `handoffCall(call, target)` | Hands an open call to another `Device` using its `connectToken`. Requires `capabilities.deviceHandoff` on both devices and a call with a reconnect token; resolves `CallControlResult<Call>` |
| `disconnectAll()` | Disconnects every active call |
| `destroy()` | Declines pending calls, ends active calls, unregisters, closes the transport, emits `destroyed`, and removes listeners |
| `updateToken(token)` | Rotates the token. Throws `InvalidArgumentError` for non-strings and `InvalidStateError` when destroyed. An unreadable token emits `error` 20101 on a later turn and keeps the old token |
| `updateOptions(options?)` | Applies supplied `UpdateDeviceOptions`. Throws `InvalidStateError` when destroyed. Invalid `fileInputStream` throws `InvalidArgumentError` or `NotSupportedError` before any option changes |
| `handlePushNotification(payload)` | Forwards a raw or normalized push notification; returns the normalized `PushNotification` or `null` when unrecognized/unsupported/destroyed. Use this path when the push adapter has no `onNotification` |
| `declinePushCall(callId)` | Declines a parked pushed call before its INVITE arrives; no-op when destroyed |

#### `ConnectOptions`

Extends `AcceptOptions`:

| Option | Meaning |
| --- | --- |
| `params` | `Record<string, string>` passed to the application; keys and values together are capped at 800 UTF-8 bytes. Token-carried parameters win over same-name connect parameters |
| `rtcConfiguration` | Per-call `RTCConfiguration`; omitted fields keep call defaults (`sip.iceServers` when no `iceServers` is given) |
| `rtcConstraints` | Per-call capture constraints; only `audio` is used for initial capture. Video is added later with `device.meeting.startVideo()` |
| `connectToken` | Reconnect envelope from `call.connectToken` for another device's handoff/take-over. Malformed or invalid values throw `InvalidArgumentError` synchronously; `params` is ignored in favor of the call's stored parameters |
| `direct` | With `grants.voice.outgoing.direct: true`, calls `client:<identity>` without running the application; no CallSid, TwiML, recording or callback |

`Call.accept()` takes only `AcceptOptions` (`rtcConfiguration`,
`rtcConstraints`). `Call.reject()` takes `RejectOptions` (`statusCode?: 486 |
603 | 503`).

### Events

| Event | Listener arguments | When |
| --- | --- | --- |
| `destroyed` | none | Device destroyed |
| `error` | `(error: VoiceMLError, call?: Call)` | Registration, connection, token or call-associated device fault |
| `incoming` | `(call: Call)` | An incoming call is offered |
| `registered` | none | Registration completed |
| `registering` | none | Registration started |
| `unregistered` | none | Device is no longer registered |
| `tokenWillExpire` | `(device: Device)` | `tokenRefreshMs` before token expiry |
| `incomingPush` | `(notification: PushIncomingCallNotification)` | A deduplicated inbound wake push |
| `callEndedPush` | `(notification: PushCallEndedNotification)` | A pushed call ended elsewhere or was cancelled/timed out; not raised on the device that answered |
| `wakeTimeout` | `(notification: PushIncomingCallNotification)` | No matching INVITE arrived before the push wake timeout (45 seconds by default) |

`DeviceEvents` is the exported event-map type for this table, including the push events it inherits from `TransportEvents`.

## Call

`Call` objects are created by `Device` and returned by `connect()`,
multi-call controls, or passed to `incoming`; applications do not construct
them.

### Statics

| Member | Meaning |
| --- | --- |
| `Call.State` | `CallStatus`: `pending`, `connecting`, `ringing`, `open`, `reconnecting`, `closed` |
| `Call.CallDirection` | `{ Incoming: 'INCOMING', Outgoing: 'OUTGOING' }` |
| `Call.Codec` | `{ Opus: 'opus', PCMU: 'pcmu' }` |
| `Call.MediaFailure` | `ConnectionDisconnected`, `ConnectionFailed`, `IceGatheringFailed`, `LowBytes` |
| `Call.IceGatheringFailureReason` | `{ None: 'none', Timeout: 'timeout' }` |
| `Call.FeedbackIssue` | `AudioLatency`, `ChoppyAudio`, `DroppedCall`, `Echo`, `NoisyCall`, `OneWayAudio` |
| `Call.FeedbackScore` | Score/name map (`1`–`5`, `One`–`Five` and reverse mappings) |

### Properties (read-only getters)

| Member | Meaning |
| --- | --- |
| `direction` | `'INCOMING'` or `'OUTGOING'` |
| `parameters` | Copy of platform parameters (`From`, `CallSid`, `To`, `AccountSid`, sanitized `DisplayName`, and transport-provided fields) |
| `customParameters` | Copy of application/custom parameters as a `Map<string, string>` |
| `codec` | Negotiated codec name, or `''` until known |
| `callerInfo` | `{ isVerified: boolean }` or `null` |
| `outboundConnectionId` | Stable client-minted temporary connection identifier, when supplied |
| `connectToken` | Reconnect envelope for handoff/take-over, or `undefined` without a CallSid or reconnect credential |

### Methods

| Method | Behavior |
| --- | --- |
| `status()` | Returns current `CallStatus` |
| `accept(options?)` | Accepts a `pending` call and starts media setup; no-op otherwise. Emits `accept(call)` on first open; media failure ends the call with `disconnect` then `error` |
| `reject(options?)` | Declines a `pending` incoming call. Bare `reject()` sends 600; `statusCode` selects 486, 603 or 503. An unsupported `statusCode` throws `InvalidArgumentError` even on a closed call. No-op on non-pending calls. Emits `reject` |
| `ignore()` | Stops ringing locally without telling the caller. No-op unless pending; emits no event |
| `disconnect()` | Cancels a connecting/ringing call or sends BYE on an open call. No-op when pending or closed. Emits `disconnect(call)` |
| `mute(shouldMute = true)` | Mutes/unmutes sent audio; emits `mute(isMuted, call)` only when state changes. No-op when closed |
| `isMuted()` | Current sent-audio mute state |
| `hold(onHold = true)` | Holds or resumes an open call with an in-dialog re-INVITE. Resolves when accepted; rejects `InvalidStateError` on a closed call and on platform refusal. Idempotent when already in the requested state |
| `isOnHold()` | Whether the call is on hold |
| `sendDigits(digits)` | Synchronous `void` send of `0–9`, `*`, `#` and `w` (DTMF pause); throws `InvalidArgumentError` for other characters. Queues while ringing; sends over RFC 4733 RTP or SIP INFO fallback |
| `sendMessage(message)` | Returns generated `voiceEventSid` synchronously and sends an in-dialog SIP `MESSAGE`. Throws `InvalidArgumentError` for missing content/messageType, or `InvalidStateError` when closed or lacking a CallSid. Emits `messageSent` after acceptance (with exact fields plus `voiceEventSid`) or `error` on failure |
| `postFeedback(score?, issue?)` | Publishes feedback, including after the call ends. Score is `1`–`5` or `'One'`–`'Five'`; issue is `one-way-audio`, `choppy-audio`, `dropped-call`, `audio-latency`, `noisy-call` or `echo`. Omitted score means declined. Invalid values throw `InvalidArgumentError` synchronously; publication failures do not reject |
| `getLocalStream()` | Local `MediaStream` (audio, plus camera video after `device.meeting.startVideo()`) |
| `getRemoteStream()` | Remote `MediaStream` (audio, plus negotiated remote video) |
| `getPeerConnection()` | The call's `RTCPeerConnection` when exposed by the transport |
| `setLocalStream(stream)` | Replaces sent audio stream once the call's media is up; used by preflight's fake microphone |

### Events

| Event | Listener arguments | When |
| --- | --- | --- |
| `accept` | `(call: Call)` | First time the call's media opens |
| `audio` | `(audio: HTMLAudioElement)` | Remote-audio element created |
| `cancel` | `(cancel: CallCancel)` where `CallCancel = { answeredElsewhere: boolean }` | Unanswered incoming call was cancelled or answered elsewhere |
| `disconnect` | `(call: Call)` | Call ended |
| `error` | `(error: VoiceMLError)` | Call fault, which may or may not end the call |
| `messageReceived` | `(message: CallMessage)` | Incoming in-dialog application message |
| `messageSent` | `(message: CallMessage)` | In-dialog message accepted by the platform |
| `mute` | `(isMuted: boolean, call: Call)` | Sent audio muted or unmuted |
| `reconnecting` | `(error: VoiceMLError)` | Signaling (53001) or media (53405) lost and being restored |
| `reconnected` | none | Signaling and media are both back; `status()` is `open` once listeners run |
| `reject` | none | Incoming call declined locally |
| `ringing` | `(hasEarlyMedia: boolean)` | Callee notification received while connecting or ringing |
| `sample` | `(sample: CallSample)` | Per-second media statistics sample |
| `volume` | `(inputVolume: number, outputVolume: number)` | Input/output levels, about 20 times a second |
| `warning` | `(name: string, data?: WarningData)` | Quality threshold crossed or ICE connectivity lost |
| `warning-cleared` | `(name: string, data?: WarningData \| null)` | Quality back within threshold or connectivity restored |

`CallEvents` is the exported event-map type for this table; `CallCancel` is the payload of `cancel`.

## `device.audio` (`AudioHelper`)

`device.audio` is `null` when the browser exposes no media devices, the
transport has no `useInput`, or it has neither `useOutput` nor `useOutputs`.
See [Headsets and audio diagnostics](headsets.md).

### Fields and getters

| Member | Meaning |
| --- | --- |
| `availableInputDevices` / `availableOutputDevices` | `Map<string, MediaDeviceInfo>` keyed by device ID |
| `isOutputSelectionSupported` | Browser exposes `HTMLMediaElement.prototype.setSinkId` |
| `isVolumeSupported` | Browser exposes Web Audio `AudioContext` |
| `speakerDevices` / `ringtoneDevices` | `OutputDeviceCollection` instances with `get()`, `set(ids)`, `delete(device)`, `test(soundUrl?)` |
| `hardwareControls` | `HardwareControls` instance |
| `inputDevice` | Chosen `MediaDeviceInfo` or `null` (browser default) |
| `inputStream` | Held/processed input `MediaStream` or `null` |
| `localProcessedStream` | Locally processed stream or `null` |
| `remoteProcessedStream` | Latest remotely processed stream or `null` |
| `processedStream` | Deprecated alias of `localProcessedStream`; logs a warning |
| `outputDevice` | First active speaker or `null` |
| `audioConstraints` | Constraints set via `setAudioConstraints()` or `null` |
| `inputConstraints` | Effective capture constraints |
| `capabilities` | `AudioCapabilities` map of `'supported'` / `'unsupported'` flags |
| `muted` | Last reported active-call mute state |

`AudioCapabilities` keys: `getUserMedia`, `getDisplayMedia`,
`enumerateDevices`, `deviceChange`, `outputSelection`, `outputPlayback`,
`audioContext`, `inputVolume`, `permissionQuery`, `mediaSession`,
`microphoneActivity`, `bluetoothHeadsetControl`.

### Methods

| Method | Behavior |
| --- | --- |
| `refresh()` | Re-reads `enumerateDevices()` and updates device maps |
| `listDevices()` | Identifier-free `AudioDeviceInventory`: `microphones`, `speakers`, `selectedInput`, `selectedSpeakers`, `labelsAvailable` |
| `setInputDevice(deviceId)` / `unsetInputDevice()` | Select and hold a microphone immediately (retained across calls) or return to browser default. `unsetInputDevice()` rejects `InvalidStateError` while busy |
| `setAudioConstraints(constraints)` / `unsetAudioConstraints()` | Set or clear capture constraints; a `deviceId` field is ignored. Applies to current/future microphone captures and is retained while `fileInputStream` is active |
| `addProcessor(processor, isRemote?)` / `removeProcessor(processor, isRemote?)` | Install/remove one local or remote `AudioProcessor` (`{ createProcessedStream, destroyProcessedStream }`). A second processor of the same kind throws `NotSupportedError`; invalid processor objects throw `InvalidArgumentError` |
| `checkMicrophonePermission()` | Read permission state without prompting; returns `MicrophonePermissionReport` |
| `requestMicrophonePermission()` | Prompt from a user gesture and release the temporary stream; returns `MicrophonePermissionResult` with recovery guidance and optional `VoiceMLError` |
| `testMicrophone(options?)` | Measure mic levels (`durationMs`, optional `deviceId`); returns `MicrophoneTestResult` with `status`, `supported`, `permission`, `levels`, `detected`, `recovery`, `error?` |
| `testOutput(options?)` | Play a built-in or custom (`soundUrl`) tone to selected/specified (`deviceId`) or default output; returns `OutputTestResult` with `status`, `supported`, `device: 'default' \| 'selected'`, `outputSelection`, `error?` |
| `runDiagnostics(options?)` | Collect capabilities, permission, inventory, mute state and optional input/output tests. Options: `testInput`, `testOutput`, `durationMs`, `deviceId`, `outputDeviceId`, `soundUrl` |
| `incoming(on?)` / `outgoing(on?)` / `disconnect(on?)` / `digits(on?)` | Read or toggle each SDK sound; returns current boolean setting |
| `destroy()` | Releases helper resources, listeners and hardware controls (called by `Device.destroy()`) |

Events: `deviceChange(lostActiveDevices: MediaDeviceInfo[])` and
`inputVolume(inputVolume: number)`.

`HardwareControls` (at `device.audio.hardwareControls`):
`capabilities` (`mediaSession`, `microphoneActivity`,
`bluetoothHeadsetControl`), `isMuted`, `setHandlers(handlers)`, `setMuted(muted)`,
and `clear()`. `HardwareControlHandlers` is
`{ onToggleMute?: (muted: boolean) => void; onHangUp?: () => void }`, and
`HardwareControlAction` is `'togglemicrophone' | 'hangup'`. `setHandlers()`
returns `HardwareControlRegistration`: `{ status, mediaSession, actions,
unsupported }`, where `actions` and `unsupported` are `HardwareControlAction[]`.

## `Meeting` and `MeetingSession`

See [Meetings](meetings.md).

| Member | Kind | Summary |
| --- | --- | --- |
| `Meeting.connect(options)` | static method | Opens a `MeetingSession`; options include `url`, `token`, `audio`, `video`, `playAudio` (default true) and `preview` |
| `Meeting.createPreview()` | static method | Creates a pre-join `MeetingPreview` (microphone/camera capture, level and device events) |
| `Meeting.listDevices(kind?)` | static method | Lists `audioinput`, `videoinput` and `audiooutput` devices |
| `Meeting.State` / `MeetingState` | static | `idle`, `connecting`, `connected`, `reconnecting`, `closed` |
| `MeetingSession.state`, `policy`, `local`, `participants`, `localTracks`, `remoteTracks` | accessor | Session state, frozen policy/local snapshots, frozen room view, and frozen published local and received remote tracks |
| `setMicrophoneEnabled()`, `startVideo()`, `stopVideo()`, `startScreenShare()`, `stopScreenShare()` | method | Capture and publish media; return `MeetingActionResult` |
| `selectCamera(id)`, `selectMicrophone(id)`, `setOutputDevice(id)` | method | Choose/swap devices; output selection delegates to the meeting playback implementation (`ok`, `unsupported`, `failed`) |
| `setLayer(trackId, layer)`, `setHand(raised)`, `sendChat(text, id?)`, `sendReaction(emoji)` | method | Layers, hand, chat and reactions |
| `createRecorder()` | method | Returns `MeetingRecorder` (`state`, `mimeType`, `start()`, `stop()`, `data` Blob parts) |
| `leave()`, `destroy()` | method | Leave through the service or close locally |
| `state`, `participants`, `track`, `localTracks`, `trackSubscribed`, `trackUnsubscribed`, `speaker`, `chat`, `reaction`, `hand`, `recording`, `mode`, `muted`, `removed`, `ended`, `lobby`, `notice`, `error` | event | Typed session events; `lobby` carries `MeetingLobbyEntry[]`, `notice` carries `MeetingNotice` |

### Exported meeting types

Values and string unions:

- `MeetingState` (`idle`, `connecting`, `connected`, `reconnecting`, `closed`)
  and `MeetingError`.
- `MeetingRole = 'host' | 'member' | 'guest' | 'phone'`.
- `MeetingSource = 'mic' | 'camera' | 'screen' | 'screenAudio'`.
- `MeetingLayer = 'high' | 'low'`.
- `MeetingBudgetMode = 'normal' | 'audio_only' | 'blocked'`.
- `MeetingErrorCode`: the stable signaling error codes listed in
  [Meetings](meetings.md#signaling-contract-voiceml-meetingv1).
- `MeetingRecorderState = 'idle' | 'recording' | 'stopped' | 'unsupported'`.

| Type | Shape / meaning |
| --- | --- |
| `MeetingConnectOptions` | `{ url, token, audio?, video?, playAudio?, preview?, fetch?, webSocket? }` |
| `MeetingClientInfo` | `{ name: string, version: string }` sent in the session request |
| `MeetingClientCapabilities` | `{ audio, video, screenShare, recorder: boolean }` |
| `MeetingVideoEncoding` | `{ rid: string, width, height, frameRate, maxBitrate: number }` |
| `MeetingPolicy` | Server limits and mode: `camera: { high, low }` and `screen` as `MeetingVideoEncoding`, `microphone: { codec, maxBitrate, dtx }`, `maxHighLayers: { camera, screen }`, `budgetMode` |
| `MeetingParticipantState` | `{ micMuted, cameraOff, hand, speaking: boolean }` |
| `MeetingParticipant` | `{ id, displayName, role: MeetingRole, state: MeetingParticipantState }` |
| `MeetingTrack` | `{ id, participantId, source: MeetingSource, mid?, layer?, muted? }` |
| `MeetingLocalTrack` | `{ source, kind: 'audio' \| 'video', track, stream }` |
| `MeetingRemoteTrack` | `{ trackId, participantId, source: MeetingSource, kind: 'audio' \| 'video', track: MediaStreamTrack, stream: MediaStream, layer? }` |
| `MeetingSnapshot` | `{ roomId?, code?, participants: MeetingParticipant[], tracks: MeetingTrack[], activeSpeakerId?, recording?, budgetMode?, locked?, chatDisabled?, seq? }` |
| `MeetingParticipantsView` | Read-only `{ byId, byTrack, bySource, activeSpeakerId, recording, budgetMode, locked, chatDisabled }` |
| `MeetingLocalSnapshot` | Read-only `{ participantId, role, displayName, micMuted, cameraOff, hand, sharingScreen }` |
| `MeetingLocalPatch` | `{ micMuted?, cameraOff?, hand?, sharingScreen? }` |
| `MeetingFeatureCapability` | `{ supported: boolean, reason?: string }` |
| `MeetingSessionCapabilities` | `{ audio, video, screenShare, recorder: MeetingFeatureCapability }` |
| `MeetingDeviceInfo` | `{ deviceId, kind: 'audioinput' \| 'videoinput' \| 'audiooutput', label }` |
| `MeetingPreview` | Pre-join capture object; see [Meetings](meetings.md#meetingpreview-meetingremotetrack-and-related-types) |
| `MeetingLobbyEntry` | `{ id, displayName, kind: 'guest' \| 'phone' }` |
| `MeetingNotice` | `{ code, message }` |
| `MeetingChatRequest` | `{ id: string, text: string }` |
| `MeetingChatMessage` | `{ id, participantId, text }` |
| `MeetingReaction` | `{ participantId, emoji }` |
| `MeetingHand` | `{ participantId, raised: boolean }` |
| `MeetingRecordingState` | `{ active: boolean, recordingId?, participantId? }` |
| `MeetingMutedEvent` | `{ participantId, mic?, camera?, screen?: boolean }` |
| `MeetingTrackEvent` | `{ action: 'published' \| 'unpublished', track: MeetingTrack }` |
| `MeetingSessionEvents` | Event map: `state(state, previous)`, `participants(view)`, `track(event)`, `localTracks(tracks)`, `trackSubscribed(track)`, `trackUnsubscribed(track)`, `speaker(participantId)`, `chat(message)`, `reaction(reaction)`, `hand(hand)`, `recording(recording)`, `mode(mode)`, `muted(event)`, `removed(reason?)`, `ended(reason?)`, `lobby(waiting)`, `notice(notice)`, `error(error)` |
| `MeetingActionResult` | `{ status: 'ok' \| 'unsupported' \| 'denied' \| 'failed', reason?, originalError? }` |
| `MeetingRecorderEvents` | `{ data(part: Blob), state(state: MeetingRecorderState) }` |
| `MeetingRecorder` | `state`, `mimeType`, `unsupportedReason?`, `start()`, `stop()`, `on`/`off`/`once` |

## `device.meeting` (`MeetingMedia`)

See [Meeting media](meeting-media.md).

| Member | Meaning |
| --- | --- |
| `availableCameras` | `Map<string, MediaDeviceInfo>` of browser video inputs |
| `camera` | Chosen camera or `null` (browser default) |
| `capabilities()` | Fresh `MeetingCapabilities` for `cameraSelection`, `video`, `screenShare`, `meetingHandoff` |
| `refreshCameras()` / `selectCamera(id)` / `unsetCamera()` | Refresh the list, verify and choose a camera (probe tracks stopped), or clear the choice |
| `startVideo(call)` / `stopVideo(call?)` | Add the selected/default camera track to an open call with a re-INVITE, or remove and stop SDK-owned video on one or all calls |
| `startScreenShare(call)` / `stopScreenShare(call?)` | Screen-share controls; start reports `unsupported` and never calls `getDisplayMedia`; stop is a no-op |
| `getVideoTracks(call)` / `getScreenShareTracks(call)` | Local video tracks from the call stream, or empty screen-share list |
| `handoff(call)` | Reports `{ status: 'unsupported', reason }` |
| `destroy()` | Releases camera tracks and listeners |

Events: `deviceChange(lostActiveCameras: MediaDeviceInfo[])`.
`MeetingResult` is `{ status: 'supported' | 'unsupported' | 'denied' |
'failed', reason?, originalError? }`.

## `device.messages` (`Messages`)

See [Text messages](messaging.md).

| Member | Meaning |
| --- | --- |
| `isSupported` | Whether the transport carries texts outside calls (`Transport.texting`) |
| `setHandler(handler)` | Set `(message: TextMessage) => void \| Promise<void>`, or `null` to clear. Non-function values throw `InvalidArgumentError`; a non-null handler on an unsupported transport throws `NotSupportedError`; `null` on an unsupported transport is a no-op |
| `send(to, text, options?)` | Resolves `{ id, to }` once the platform took the text. `options`: `id?`, `media?: TextMedia[]`. Rejects when refused, unregistered, unsupported, or unanswered within 15 seconds |
| `markRead(message)` | Sends a `read` receipt once for a received message whose `wantsReadReceipt` is true; no-op otherwise or after the first report |

Types:

| Type | Shape |
| --- | --- |
| `TextMessage` | `{ id, from, sender, text, sentAt?: Date, media: TextMedia[], wantsReadReceipt: boolean }` |
| `SentTextMessage` | `{ id, to }` |
| `SendTextOptions` | `{ id?: string, media?: TextMedia[] }` |
| `TextMedia` | `{ sid: string, type: string }` |
| `TextReceipt` | `{ id, from, status: 'delivered' \| 'read' \| 'failed' }` |
| `TextMessageHandler` | `(message: TextMessage) => void \| Promise<void>` |

Event: `receipt(receipt: TextReceipt)`.

## `device.blf`, `device.voicemail` and `device.presence`

See [Busy lamps, voicemail waiting and presence](presence.md).

| Member | Meaning |
| --- | --- |
| `blf.capabilities()` / `voicemail.capabilities()` | `SubscriptionCapability` |
| `presence.capabilities()` | `PresenceCapabilities`: `{ watch, publish }`, each a `SubscriptionCapability` |
| `blf.watch(targets)` / `presence.watch(targets)` | Adds extensions or users of the device's own domain; resolves `SubscriptionResult`. Another domain rejects with `InvalidArgumentError` |
| `voicemail.watch()` | Watches the device's own address |
| `blf.unwatch(targets?)` / `presence.unwatch(targets?)` / `voicemail.unwatch()` | Stops watching the given targets, or all |
| `blf.lines` / `presence.entries` | `ReadonlyMap` of `BlfLine` / `PresenceEntry`, by target as it was given |
| `voicemail.state` | `VoicemailState`, or `null` before the platform has said |
| `presence.publish({ status, note? })` | Publishes the signed-in user's status. `unknown`, or a note over 256 characters, rejects with `InvalidArgumentError` |
| `presence.unpublish()` | Removes it |
| `presence.published` | `PresencePublished` or `null` |

Types:

| Type | Shape |
| --- | --- |
| `SubscriptionCapability` | `{ status: 'supported' } \| { status: 'unsupported', reason }` |
| `SubscriptionResult` | `{ status: 'ok' } \| { status: 'unsupported' \| 'refused' \| 'failed', reason }` |
| `SubscriptionState` | `'pending' \| 'active' \| 'refused' \| 'terminated'` |
| `BlfLine` | `{ target, state: BlfLineState, direction?: 'inbound' \| 'outbound', subscription, updatedAt }` |
| `BlfLineState` | `'idle' \| 'ringing' \| 'busy' \| 'unknown'` |
| `VoicemailState` | `{ waiting, newMessages?, oldMessages?, newUrgent?, oldUrgent?, subscription, updatedAt }` |
| `PresenceEntry` | `{ target, status: PresenceStatus, note?, subscription, updatedAt }` |
| `PresenceStatus` | `'available' \| 'away' \| 'busy' \| 'dnd' \| 'offline' \| 'unknown'` |
| `PresencePublished` | `{ status: PresenceStatus, note? }` |

Events: `blf` raises `line(line: BlfLine)`, `voicemail` raises
`change(state: VoicemailState)` and `presence` raises
`entry(entry: PresenceEntry)`.

## Multi-call controls

Capabilities and guides are in [Multi-call controls](multi-call.md).
`Device.capabilities` is a frozen map of `CallControlCapability`
(`{ supported, reason? }`) keyed by `CallControlName`: `hold`, `multiCall`,
`callWaiting`, `swap`, `consult`, `cancelConsult`, `completeTransfer`,
`threeWay`, `deviceHandoff`, `mediaHandoff`.

Every multi-call method resolves `CallControlResult<T>`:
`{ status: 'ok', value?: T }` or `{ status: 'unsupported', reason: string }`.
An unsupported result changes nothing. Platform failures reject with
`VoiceMLError`; invalid state/arguments throw `InvalidStateError` or
`InvalidArgumentError`.

## `PreflightTest`

Returned by `Device.runPreflight(token, options)`. See
[State machines](state-machines.md) for event error behavior.

### `PreflightTestOptions`

| Option | Default | Meaning |
| --- | --- | --- |
| `codecPreferences` | SDK default (`['pcmu', 'opus']`) | Preferred audio codecs, most wanted first |
| `edge` | none | Accepted and recorded as `selectedEdge`; has no routing effect |
| `fakeMicInput` | `false` | Replace the microphone with a generated looped tone (no permission); test ends itself after 20 seconds |
| `iceServers` | none | ICE servers for the test call; nothing is added by the test |
| `logLevel` | Device default (`'error'`) | Logging level for the device the test drives |
| `signalingTimeoutMs` | `10000` | Deadline for registration and call placement before failing with a connection error; time waiting for the microphone prompt is excluded |
| `deviceOptions` | none | Extra `DeviceOptions` for the test device |
| `deviceFactory` | SDK `Device` | `(token, options) => Device` factory for tests/custom devices |

### Members

| Member | Meaning |
| --- | --- |
| `PreflightTest.Events` | `{ Connected: 'connected', Completed: 'completed', Failed: 'failed', Sample: 'sample', Warning: 'warning' }` |
| `PreflightTest.Status` | `PreflightTestStatus`: `connecting`, `connected`, `completed`, `failed` |
| `PreflightTest.CallQuality` | `PreflightCallQuality`: `excellent`, `great`, `good`, `fair`, `degraded` |
| `status` | Current `PreflightTestStatus` |
| `startTime` / `endTime` | Millisecond timestamps; `endTime` is `undefined` until finished |
| `callSid` | Test call Sid once answered, else `undefined` |
| `latestSample` | Most recent `PreflightSample` (`CallSample`) |
| `report` | Final `PreflightReport` once completed |
| `stop()` | Ends the test; it fails with `CallCancelled` (31008) |

Events: `connected()`, `sample(sample: PreflightSample)`,
`warning(warning: PreflightWarning)`,
`completed(report: PreflightReport)`, `failed(error: VoiceMLError)`.

A test call that is declined or not answered is not a failure of the test: it
ends with `completed` and a report that has no samples and no `callQuality`.
Check `report.samples.length` before reading a result from it.

`callQuality` comes from the average MOS: above 4.2 `excellent`, 4.1 to 4.2
`great`, 3.7 to 4 `good`, 3.1 to 3.6 `fair`, anything else `degraded`. A score
between two ranges, such as 4.05 or 3.65, therefore reads `degraded`; use
`report.stats.mos` where that matters.

### `PreflightReport` and supporting types

`PreflightReport` fields:

- `callSid: string | undefined`
- `callQuality?: PreflightCallQuality`
- `iceCandidateStats: PreflightIceCandidate[]` (browser candidate entries with
  fields such as `id`, `type`, `address`, `candidateType`, `protocol`,
  `port`, `priority`, `networkType`, `deleted`, `isRemote`, and related
  transport fields)
- `isTurnRequired?: boolean` (present when a candidate pair was selected)
- `networkTiming: PreflightNetworkTiming` with optional `signaling`, `ice`,
  `dtls`, `peerConnection` entries, each `PreflightTiming`:
  `{ start, end?, duration? }`
- `samples: PreflightSample[]`
- `selectedIceCandidatePairStats?`: selected pair from browser stats
- `edge?`: legacy report field (no VoiceML edge is reported)
- `selectedEdge?`: the `edge` option supplied to the test, if any
- `stats?`: `{ jitter: PreflightSpan, mos: PreflightSpan, rtt: PreflightSpan }`
  from the first sample with a MOS
- `testTiming: { start, end, duration }`
- `totals: CallSample['totals'] | undefined`
- `warnings: PreflightWarning[]` where each warning is
  `{ name, description, rtcWarning?: WarningData }`

`PreflightSpan` is `{ average, max, min }`. `PreflightSample` is an alias of
`CallSample`. `CallSample` carries `timestamp`, input/output levels, byte and
packet totals, `audioInputLevel`, `audioOutputLevel`, `bytesReceived`,
`bytesSent`, `packetsLost`, `packetsLostFraction`, `packetsReceived`,
`packetsSent`, `codecName`, `jitter`, optional `localAddress` /
`remoteAddress`, `mos: number | null`, `rtt: number | undefined`, and
`totals`.

## `SipTransport` and `SipTransportOptions`

`SipTransport` implements the `Transport` seam over SIP-over-WSS and WebRTC
with `sip.js` 0.21.2. See [SIP transport](sip-transport.md).

```ts
import { SipTransport } from '@voicetel.com/voiceml-rtc';

const transport = new SipTransport({
  domain: 'example.vml.voice.tel',
  server: 'wss://example.vml.voice.tel:8443',
});
```

A direct `new SipTransport(options)` requires a non-empty `domain`. Passing
`{ sip: options }` to `Device` permits `domain` to be omitted; the device
derives it from the token's account alias.

`SipTransportOptions`:

| Option | Default | Meaning |
| --- | --- | --- |
| `domain` | required directly; derived for `Device.sip` | SIP registrar domain |
| `server` | `wss://<domain>:8443` for `*.vml.voice.tel` | Secure WebSocket URI; required outside managed `vml.voice.tel` domains |
| `edge` | none | Opaque Twilio-compatible hint (`string \| string[]`); never selects a route |
| `reportEdgeHint` | `false` | Send sanitized edge hint on REGISTER/outgoing INVITE for debugging |
| `credentials` | `resolveTokenCredentials` | `(token, defaultDomain) => SipCredentials`; default reads `grants.identity` and uses the token as digest password |
| `push` | none | `PushAdapter` for RFC 8599 registration and wake recovery |
| `iceServers` | Google and Cloudflare STUN (`DEFAULT_ICE_SERVERS`) | WebRTC ICE servers |
| `iceGatheringTimeoutMs` | `2000` | Max wait for ICE candidates before sending |
| `codecPreferences` | `['pcmu', 'opus']` (`DEFAULT_CODEC_PREFERENCES`) | Preferred audio codecs |
| `codecs` | browser default | Only audio codecs to offer/answer (CN and telephone-event remain) |
| `maxAverageBitrate` | none | Opus max average bitrate request; `6000`–`510000` |
| `dscp` | `true` | Mark media packets high priority |
| `registerExpires` | `600` | SIP REGISTER expiry in seconds |
| `reconnectMinMs` / `reconnectMaxMs` | `100` / `20000` | Reconnect backoff bounds |
| `reconnectJitter` | `true` | Apply up to ±40% delay jitter |
| `maxCallSignalingTimeoutMs` | `0` | Minimum retry cadence for calls after a dropped connection |
| `keepAliveIntervalMs` | `10000` | Keep-alive OPTIONS interval; `0` disables only the interval, not online/visibility checks |
| `dtmfPauseMs` | `500` | `w` pause duration for `sendDigits()` |
| `appName` / `appVersion` | none | Publisher metadata for EndpointEvents |
| `endpointEventsUrl` | hosted VoiceML endpoint | Explicit custom HTTPS EndpointEvents URL |
| `userAgentString` | sip.js default | SIP `User-Agent`; control characters throw `InvalidArgumentError` |
| `transportConstructor` | sip.js default | Custom sip.js Transport constructor (tests/custom networks) |
| `transportOptions` | none | Extra options forwarded to `transportConstructor` |
| `sessionDescriptionHandlerFactory` | SDK runtime adapter or sip.js default | Custom sip.js session-description handler factory; authoritative over the SDK adapter |
| `mediaRuntime` | internal | `@internal`: Device-supplied isolated media runtime |

`SipTransport` public members include `capabilities` (`TransportCapabilities`,
all supported for the built-in transport), `texting` (`TransportTexting`),
`identity`, `edge`, `home`, `reconnectNow()`, and the `Transport` methods listed
below (`setLogger`, `updateToken`, `updateOptions`, `handlePushNotification`,
`declinePushCall`, `register`, `unregister`, `connect`, `rerouteRemote`,
`useInput`, `useInputStream`, `clearInput`, `useOutput`, `useOutputs`,
`suspend`, `resume`, `destroy`).

### Credentials and token helpers

`SipCredentials` is `{ identity, domain, account?, token }`.
`CredentialsResolver` is `(token: string, defaultDomain: string) =>
SipCredentials`. `resolveTokenCredentials(token, defaultDomain)` reads
`grants.identity`, rejects unreadable tokens with 20101 and malformed
identities with 31105 (`InvalidClientName`), and returns the registration
credentials. `DEFAULT_CODEC_PREFERENCES` is the frozen array
`['pcmu', 'opus']`.

`decodeToken(token)` returns `TokenClaims | null` without verifying the
signature. `TokenClaims` has optional `exp`, `nbf`, `iat`, `iss`, `sub` and
`grants?: { identity?: string }`.

## Push wake types

See [Push wake and incoming calls](push.md).

- `PushProvider = 'apns' | 'fcm'`.
- `PushRegistration = { provider, token, param? }`.
- `PushIncomingCallNotification = { type: 'incoming_call', callId?, callerNumber?, callerName?, verStat? }`.
- `PushCallEndedNotification = { type: 'call_ended', callId, reason?, callerNumber? }`.
- `PushNotification = PushIncomingCallNotification | PushCallEndedNotification`.
- `PushUnsubscribe = () => void`.
- `PushAdapter`:
  - `getRegistration(): PushRegistration | null | Promise<PushRegistration | null>`
  - `onTokenChange?(listener: (registration: PushRegistration | null) => void): PushUnsubscribe | void`
  - `onNotification?(listener: (payload: PushNotification | Record<string, unknown>) => void): PushUnsubscribe | void`

Push registrations are validated before appearing in RFC 8599 contact
parameters: `provider` must be `apns` or `fcm`, `token` must be non-empty and
safe, and optional `param` must be safe; malformed registrations throw
`InvalidArgumentError` rather than injecting SIP headers or URI parameters.

## Pluggable transport seam

Custom transports implement `Transport` and return `TransportCall` objects.
The SDK owns state machines and application events; a transport reports what
happens on the wire.

### `Transport` (`Emitter<TransportEvents>`)

| Member | Required | Meaning |
| --- | --- | --- |
| `capabilities?` | no | `TransportCapabilities`: `video?`, `hold?`, `multiCall?`, `mediaHandoff?`, `deviceHandoff?`, `subscriptions?`, `publish?`. Omitted fields keep single-call/audio-only behavior, except `hold` which defaults supported unless `false` |
| `texting?` | no | `TransportTexting`; absence makes `device.messages.isSupported` false |
| `subscriptions?` | no | `TransportSubscriptions`; without it, or without its capability flags, `device.blf`, `device.voicemail` and `device.presence` report `unsupported` |
| `handlePushNotification?(payload)` | no | Returns normalized `PushNotification` or `null` |
| `declinePushCall?(callId)` | no | Declines a parked pushed call |
| `identity?`, `edge?`, `home?` | no | Platform metadata exposed on the device |
| `setLogger?(logger)` | no | Receives the device logger |
| `updateToken(token)` | yes | Adopt a new access token; may throw for unreadable tokens |
| `updateOptions?(options: TransportUpdateOptions)` | no | Update call options: `appName`, `appVersion`, `codecPreferences`, `dscp`, `maxAverageBitrate`, `maxCallSignalingTimeoutMs`, `edge`, `reportEdgeHint` |
| `register()` / `unregister()` | yes | Register/unregister identity; resolve/reject asynchronously |
| `connect(params, options?)` | yes | Place an outgoing call; returns `TransportCall` or a promise for one |
| `useInput?(constraints)` | no | Change capture constraints for current/future calls |
| `useInputStream?(acquisition, constraints?)` / `clearInput?(constraints)` | no | Held-stream input selection and release |
| `rerouteRemote?()` | no | Internal audio-helper callback for remote processor changes |
| `useOutput?(deviceId)` / `useOutputs?(ids)` | no | Speaker routing (single/multiple); `useOutputs` enables multi-output selection |
| `suspend?()` / `resume?()` | no | Back/forward-cache suspension and restore |
| `destroy(options?)` | yes | Release calls, registration and socket; `{ pageClosing?: boolean }` |

`TransportEvents`: `connected()`, `registering()`, `registered()`,
`unregistered()`, `error(error)`, `incoming(call)`, plus push events
`incomingPush(notification)`, `callEndedPush(notification)`,
`wakeTimeout(notification)`.

`TransportTexting`: `address: string | undefined`, `ready: boolean`,
`receiver: ((text: TransportText) => Promise<number>) | undefined`,
`send(to, body, contentType): Promise<void>`. `TransportText` is
`{ from, contentType: string | undefined, body, requestId }`.

`TransportEventPackage` is `'dialog' | 'message-summary' | 'presence'`.
`TransportSubscriptions`: `subscribe(request, handlers): TransportSubscription`
and `publish(request): Promise<TransportPublication>`, and optionally
`domain: string | undefined`, the name that stands for the device's domain also
when a registration gives it another one, and `ready(): Promise<void>`, which
resolves once a request would be sent without waiting. The request to subscribe
is `{ target, event, accept, expires? }` with the event package `dialog`,
`message-summary` or `presence`; the handlers are
`onNotify({ body, contentType, initial? })` and
`onState('pending' | 'active' | 'terminated', { reason?, status?, retryAfter? }?)`.
The transport refreshes a subscription, and makes it again after a reconnect
or a new token without a change of state; the first notification of each
dialog then carries `initial: true`. `terminated` is its last word.
The request to publish is `{ event: 'presence', contentType, body, expires? }`,
and a publication has `update(body)` and `close()`, and optionally
`live: boolean`, false once the transport has given up keeping it.

### `TransportCall` (`Emitter<TransportCallEvents>`)

Required fields/methods: `parameters`, `customParameters`, `codec`,
`callerInfo`, `accept(options?)`, `reject(options?)`, `ignore()`,
`disconnect()`, `mute(shouldMute?)`, `isMuted()`, `sendDigits(digits)`,
`hold(onHold?)`, `isOnHold()`, `sendMessage(message)`, `getLocalStream()`,
`getRemoteStream()`.

Optional extensions: `outboundConnectionId`, `postFeedback(score, issue,
direction)`, `startVideo(track)`, `stopVideo(track)`, `reconnectToken`,
`isolateAudio(isolated)`, `getPeerConnection()`, `setLocalStream(stream)`.

`TransportCallEvents`: `ringing(hasEarlyMedia)`, `open()`,
`closed(end: TransportCallEnd)`, `error(error)`, `reconnecting(error)`,
`reconnected()`, `warning(name, data?)`, `warningCleared(name, data?)`,
`sample(sample)`, `volume(inputVolume, outputVolume)`,
`audio(audio: HTMLAudioElement)`, `messageReceived(message)`.

`TransportCallEnd` is `{ cause: 'cancel', answeredElsewhere?: boolean }` or
`{ cause: 'hangup', error?: VoiceMLError, localMediaFailure?: true }`.

## Logging

`LogLevel` is `'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent'` or
`0 | 1 | 2 | 3 | 4 | 5` (`0` trace through `5` silent). `parseLogLevel(level,
fallback = 'error')` normalizes names/numbers and returns the fallback for
anything else. `Logger` is constructed as `new Logger(name, level, shared?)`
and exposes `setLevel(level)`, `named(name)`, `trace`, `debug`, `info`, `warn`,
`error`. Every message is redacted: authorization headers, digest
token/response values, JWTs, bridge/reconnect headers and push tokens are
removed before formatting to one console line.

## Errors

See [Error Handling](../README.md#-error-handling) for the complete numeric
code tables. `VoiceMLError` has `code`, `name`, `description`, `explanation`,
`causes`, `solutions`, and optional `originalError`. Compare `err.code` with
`ErrorCode`; the runtime `name` uses the platform's error-name vocabulary and
can differ from the `ErrorCode` key. The differences are:

| `ErrorCode` key | Runtime `name` |
| --- | --- |
| `ApplicationNotFound` | `ApplicationNotFoundError` |
| `ConnectionDeclined` | `ConnectionDeclinedError` |
| `ConnectionTimeout` | `ConnectionTimeoutError` |
| `SignalingConnectionClosed` | `ConnectionError` |
| `SignalingConnectionError` | `ConnectionError` |
| `MediaConnectionFailed` | `ConnectionError` |
| `CallCancelled` | `CallCancelledError` |
| `MalformedRequest` | `MalformedRequestError` |
| `MissingParameterArray` | `MissingParameterArrayError` |
| `AuthorizationTokenMissing` | `AuthorizationTokenMissingError` |
| `MaxParameterLengthExceeded` | `MaxParameterLengthExceededError` |
| `InvalidBridgeToken` | `InvalidBridgeTokenError` |
| `InvalidClientName` | `InvalidClientNameError` |
| `ReconnectParameterInvalid` | `ReconnectParameterInvalidError` |
| `AccessTokenInvalidVoice` | `AccessTokenInvalid` |
| `AccessTokenExpiredVoice` | `AccessTokenExpired` |
| `Authorization` | `AuthorizationError` |
| `NoValidAccount` | `NoValidAccountError` |
| `AccessTokenInvalid` | `InvalidJWTTokenError` |
| `AccessTokenExpired` | `JWTTokenExpiredError` |
| `RateExceeded` | `RateExceededError` |
| `AccessTokenExpirationTooLong` | `JWTTokenExpirationTooLongError` |
| `ReconnectAttempt` | `ReconnectAttemptError` |
| `CallMessageEventTypeInvalid` | `CallMessageEventTypeInvalidError` |
| `PayloadSizeExceeded` | `PayloadSizeExceededError` |
| `MicrophonePermissionDenied` | `PermissionDeniedError` |
| `MicrophoneAcquisitionFailed` | `AcquisitionFailedError` |
| `SignalingConnectionDisconnected` | `ConnectionDisconnected` |

All other keys have the same runtime `name` as their `ErrorCode` key.

Helpers: `isVoiceMLError(value)` checks for the SDK error shape;
`voiceMLError(code, message?, originalError?)` builds a `VoiceMLError` (an
unknown code becomes `UnknownError`); `asVoiceMLError(error, fallbackCode?)`
returns `VoiceMLError` unchanged, maps browser microphone failures to 31401 /
31402, and wraps other values in `fallbackCode` (`UnknownError` by default).
The SDK misuse errors `InvalidStateError`, `InvalidArgumentError` and
`NotSupportedError` are plain `Error` subclasses, carry no numeric code, and
are thrown or rejected rather than emitted as `VoiceMLError`.

## Value constants and shared types

- `VERSION`: package version string.
- `CallDirection`, `CallStatus`, `DeviceState`: runtime constant objects and
  matching union types.
- `CallMessage`: `{ content: unknown, contentType?: string, messageType:
  string, voiceEventSid?: string }`.
- `CallSample`, `WarningData`, `CallerInfo`, `AcceptOptions`,
  `RejectOptions`, `RejectStatusCode`.
- `SoundName`, `SoundUrls`: all sound keys accepted by `sounds` / `Device.SoundName`.
- `Emitter` / `EventMap`: typed event-emitter base and event map shape for
  transports.
- `OutputDeviceCollection`: `get()`, `set()`, `delete()`, `test()`.
- `AudioHelperEvents`, `AudioProcessor`, `AudioCapabilities`,
  `AudioCapabilityOverrides`, `HardwareControlCapabilities`, `SupportState`.
- `AudioDeviceInventory`, `AudioDeviceLabel`, `AudioDiagnosticsOptions`,
  `AudioDiagnosticsReport`, `AudioTestStatus`, `MicrophoneLevels`,
  `MicrophonePermissionReport`, `MicrophonePermissionResult`,
  `MicrophonePermissionState`, `MicrophoneRecovery`,
  `MicrophoneRecoveryReason`, `MicrophoneTestOptions`,
  `MicrophoneTestResult`, `OutputTestOptions`, `OutputTestResult`.
- `MeetingCapabilities`, `MeetingCapability`, `MeetingMedia`,
  `MeetingMediaEvents`, `MeetingMediaStatus`, `MeetingResult`,
  `MeetingResultStatus`.
- `MeetingActionResult`, `MeetingBudgetMode`, `MeetingConnectOptions`,
  `MeetingDeviceInfo`, `MeetingErrorCode`, `MeetingLobbyEntry`, `MeetingNotice`,
  `MeetingPolicy`, `MeetingPreview`, `MeetingRecorder`, `MeetingRemoteTrack`,
  `MeetingSessionEvents`, `MeetingSnapshot`, `MeetingTrack`.
- `Messages`, `MessagesEvents`, `SendTextOptions`, `SentTextMessage`,
  `TextMessage`, `TextMessageHandler`, `TextReceipt`, `TextMedia`,
  `TextReceiptStatus`.
- `Blf`, `BlfEvents`, `BlfLine`, `BlfLineState`, `Voicemail`,
  `VoicemailEvents`, `VoicemailState`, `Presence`, `PresenceCapabilities`,
  `PresenceEntry`, `PresenceEvents`, `PresencePublished`, `PresenceStatus`,
  `SubscriptionCapability`, `SubscriptionResult`, `SubscriptionState`.
- `CallControlCapability`, `CallControlName`, `CallControlResult`,
  `CallControlSuccess`, `CallControlUnsupported`, `DeviceCallCapabilities`.
- `PushAdapter`, `PushCallEndedNotification`, `PushIncomingCallNotification`,
  `PushNotification`, `PushProvider`, `PushRegistration`, `PushUnsubscribe`.
- `ErrorDefinition`, `ErrorCodeMap`, `KnownErrorCode`.
- `PreflightEvents`, `PreflightNetworkTiming`, `PreflightReport`,
  `PreflightSample`, `PreflightSpan`, `PreflightTestOptions`,
  `PreflightTiming`, `PreflightWarning`, `PreflightCallQuality`,
  `PreflightTestStatus`.
- `Transport`, `TransportCall`, `TransportCallEnd`, `TransportCallEvents`,
  `TransportCapabilities`, `TransportEvents`, `TransportText`,
  `TransportTexting`, `TransportSubscriptions`, `TransportSubscribeRequest`,
  `TransportSubscription`, `TransportSubscriptionHandlers`,
  `TransportPublishRequest`, `TransportPublication`; `CredentialsResolver`, `SipCredentials`,
  `SipTransportOptions`; `Logger`, `LogLevel`, `LogLevelName`,
  `LogLevelNumber`; `TokenClaims`.
