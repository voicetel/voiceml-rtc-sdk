# Meetings

The standalone meeting client connects a browser to a multi-party room on the
`voiceml-meeting/v1` interface. It is separate from `Device`, `Call` and
`device.meeting`: `device.meeting` adds camera video to an existing SIP call,
while `Meeting` joins a meeting room, publishes and receives room media,
handles room events, and can record the meeting in the browser. `Device`,
`Call` and the rest of the calling surface are unchanged.

The client is vendor-neutral: it knows only a base URL and an opaque
participant token. The meeting service supplies ICE servers, the media policy
and all signaling operations.

## Quick start

The dashboard's join page issues the participant token after it has checked
access to the room. Create the session from a user gesture when microphone or
camera capture is wanted:

```ts
import { Meeting, MeetingError, MeetingState } from '@voicetel.com/voiceml-rtc';

const session = await Meeting.connect({
  url: window.location.origin, // the dashboard serving /meet/v1
  token: participantToken,
  audio: false,
  video: false,
});

session.on('state', (state, previous) => {
  console.log('meeting state', previous, '->', state);
});
session.on('participants', (view) => {
  for (const participant of Object.values(view.byId)) {
    console.log(participant.displayName, participant.role, participant.state);
  }
});
session.on('chat', (message) => console.log(message.participantId, message.text));
session.on('error', (error: MeetingError) => console.warn(error.code, error.message));

// Capture needs a user gesture. Results distinguish denied, unsupported and failed.
const mic = await session.setMicrophoneEnabled(true);
if (mic.status !== 'ok') console.warn('microphone:', mic.status, mic.reason);

const camera = await session.startVideo();
if (camera.status !== 'ok') console.warn('camera:', camera.status, camera.reason);

// Later, leave the room and release every local resource.
await session.leave();
```

`url` must be an absolute `http` or `https` URL with no credentials, query or
fragment; a path prefix is kept and `/meet/v1` is appended to it. The token is
the opaque meeting participant token, not a VoiceML access token.

`audio: true` and `video: true` ask the session to start microphone and camera
capture just after the session opens. The calls are not awaited and their
results are not emitted as events, so call `setMicrophoneEnabled(true)` and
`startVideo()` explicitly when the application needs the result or must run
from a click handler.

## Session lifecycle

`Meeting.connect(options)` calls `MeetingSession.open(options)` and resolves
once the session exists and its event socket is open. `Meeting.State` is the
same object as `MeetingState`:

| State | Meaning |
| --- | --- |
| `idle` | Constructed but not opened; rarely observed by an application |
| `connecting` | Opening the session and event stream |
| `connected` | Signaling and the event stream are usable |
| `reconnecting` | The event socket was lost and recovery is running |
| `closed` | Left, removed, ended, destroyed or failed to open |

If opening fails (an invalid response, HTTP error, event socket failure), the
session cleans up its resources, moves to `closed`, and `Meeting.connect()`
rejects. A malformed event frame raises a non-fatal `error` and is ignored;
unknown or additional event types are ignored.

`session.leave()` tells the service this participant left, then closes the
session, tracks, peer connections, event socket and timers. If the leave
request itself fails, the session still closes locally and the promise
rejects. `session.destroy()` closes everything immediately without waiting on
the service. Both are idempotent.

### Reconnection and terminal states

When the event socket closes while the session is `connected` or
`reconnecting`, the session emits `error` with code `unavailable` and moves
to `reconnecting`. Recovery:

1. resets the receiving connection and its subscriptions;
2. opens a fresh session through `POST /meet/v1/session` and connects a new
   event socket;
3. applies the fresh snapshot and restores active publications on a new
   publish connection without duplicating tracks;
4. re-applies forced local mute/camera/screen state.

The first retry is immediate. Failed attempts retry with exponential backoff
from 500 ms up to 10 seconds. A terminal answer (`removed`, `ended`,
`unauthorized`, `room_full`, `locked`, `budget_blocked` or `not_allowed`)
ends recovery: the session emits `error` with that code and moves to `closed`.
Other connection failures keep retrying until the session is destroyed or the
service answers terminally.

Terminal events from the service (`removed`, `ended`) emit the corresponding
`removed`/`ended` event with the optional reason and close the session. A
normal `leave()` or `destroy()` closes without emitting `removed` or `ended`.

## Capturing and publishing

Capture is capability-detected and always requires a user gesture. Media and
device operations return a `MeetingActionResult`:

```ts
type MeetingActionResult =
  | { status: 'ok' }
  | { status: 'unsupported' | 'denied' | 'failed'; reason?: string; originalError?: unknown };
```

`denied` means permission was refused, `unsupported` means a browser API is
missing, and `failed` covers a missing device, a capture/negotiation failure
or a closed session. A failed capture or publish stops every track acquired
for that attempt and leaves other active sources unchanged. Calling a media
method while the session is not `connected` rejects with `InvalidStateError`.

### Microphone

`setMicrophoneEnabled(true)` captures the selected/default microphone on first
use, publishes it as a `mic` source and reports `state` `{ micMuted: false }`.
Calling it again only unmutes the existing track. `setMicrophoneEnabled(false)`
disables the track and reports `{ micMuted: true }` without stopping capture,
so unmuting is immediate. The microphone constraints request echo
cancellation, noise suppression and automatic gain control, capped by the
server's `policy.microphone` bitrate (32 kbps Opus by default).

While a microphone track is published, the subscriber samples its level
through Web Audio and reports local `speaking` transitions (`true`/`false`) to
`POST /meet/v1/state`; raw levels are never sent. The active speaker announced
by the service is a display hint only.

### Camera

`startVideo()` captures the selected/default camera and publishes a simulcast
`camera` track using the policy's high and low encodings (640x360 at 24 fps,
400 kbps, and 320x180 at 15 fps, 120 kbps by default). Calling it while the
camera is already published is an idempotent `ok`. `stopVideo()` removes the
camera, stops its track and renegotiates the publish connection; it is `ok`
when there is no camera.

In `audio_only` or `blocked` budget mode, `startVideo()` fails with
`{ status: 'failed' }` and acquires no camera. When a `mode` event changes the
room to a restricted mode, active camera and screen sources are removed
automatically. If the camera track ends (for example the device is unplugged),
the publisher removes it on its own.

`selectCamera(deviceId)` verifies and remembers a camera when none is active;
when a camera is active it captures the chosen device and swaps it on the
existing sender without renegotiating. An empty device ID returns `failed`.
Use `navigator.mediaDevices.enumerateDevices()` to list video inputs.

### Screen share

`startScreenShare()` calls `getDisplayMedia()` with the policy's screen
constraints (up to 1280x720 at 5 fps, 500 kbps) and publishes the screen as a
`screen` track and, when the browser supplies it, the shared system audio as a
`screenAudio` track. Screen video is sent at one layer, not simulcast. Calling
it while a screen is already shared is an idempotent `ok`; `stopScreenShare()`
removes the screen and its audio track and stops them. Both fail while the
budget mode is not `normal`. A browser that does not provide
`getDisplayMedia()` returns `unsupported`.

### Device switching, mute and output

- `selectMicrophone(deviceId)` remembers a microphone when none is active, or
  captures the chosen device and replaces the active microphone sender. The
  current mute state is kept, the old track is stopped, and the speaking
  detector follows the new track.
- `selectCamera(deviceId)` is described under Camera.
- `setOutputDevice(deviceId)` validates the ID and currently returns
  `unsupported` with a reason, because the session attaches no audio output
  element. Audio playback is entirely under the application's control.
- Forced mute events from the service (`muted`) mute the local microphone,
  stop the named camera/screen publications, update the room snapshot and emit
  `muted`.

## Receiving media and layers

The receiving subscriber watches the room snapshots and `track.published` /
`track.unpublished` events. It subscribes every announced remote track:

- audio (`mic`, `screenAudio`) is always subscribed;
- video (`camera`, `screen`) is subscribed only in `normal` budget mode;
- entering `audio_only` or `blocked` unsubscribes and stops active video tracks
  after the `mode` event.

For each subscribe request it sends the desired layer for video. By default a
shared screen takes the high layer (up to `policy.maxHighLayers.screen`), and
otherwise the active speaker's camera takes the high layer (up to
`policy.maxHighLayers.camera`, one by default) while other cameras use low.
While a screen is shared, cameras receive low. `setLayer(trackId, layer)`
overrides the choice within those limits:

- `layer` must be `'high'` or `'low'`, otherwise the method rejects with
  `InvalidArgumentError`;
- audio tracks, an unsubscribed track, a low screen request, an audio-only
  room, or a policy with no high layer returns `{ status: 'failed', reason }`.

The subscriber also answers server subscription offers, reports received
bytes and elapsed seconds every 10 seconds from `RTCPeerConnection` statistics
(`POST /meet/v1/usage`), and releases its peer connection and remote tracks
on reset, leave, removal or destruction. The current release keeps received
tracks internal to the session and does not yet expose a public accessor for
attaching remote `MediaStream` objects to page elements; `setOutputDevice()`
returns `unsupported` for the same reason.

## In-meeting controls and events

### State, chat, reactions and hands

- `sendChat(text, id?)` accepts 1 to 2000 characters and an optional non-empty
  message ID (generated when omitted). It resolves when the service accepted
  the message; messages are not stored after the meeting. Incoming messages
  arrive through the `chat` event, including the sender's own echo from the
  service. Render text as plain text.
- `sendReaction(emoji)` accepts a non-empty emoji string and delivers it
  through the `reaction` event to participants.
- `setHand(raised)` sends the local hand state to the service and updates the
  local participant snapshot; changes arrive through `hand` and `participants`.
- `session.participants` is a frozen view: `byId` keyed by participant ID,
  `byTrack` keyed by track ID, `bySource[participantId][source]` for the
  participant's tracks by source, plus `activeSpeakerId`, `recording`,
  `budgetMode`, `locked` and `chatDisabled`. `session.local` is a frozen
  snapshot of the local participant (`participantId`, `role`, `displayName`,
  `micMuted`, `cameraOff`, `hand`, `sharingScreen`). `session.policy` is a
  frozen copy of the server policy and current mode; `session.capabilities()`
  reports which browser meeting features are supported and why not.
- The event map includes `state`, `participants`, `track`, `speaker`, `chat`,
  `reaction`, `hand`, `recording`, `mode`, `muted`, `removed`, `ended` and
  `error`. The `notice` and `lobby` server frames are accepted on the wire
  but are not exposed as SDK events in this release.

## Recording in the browser

`session.createRecorder()` returns a `MeetingRecorder`; it throws
`InvalidStateError` after the session is closed. Recording uses the meeting
participant's own browser: it mixes the local microphone and every received
audio track through Web Audio, draws one 640x360 video (the shared screen when
one is present, otherwise the active speaker's camera) onto a canvas, and
encodes both with `MediaRecorder`. The server never receives media bytes; the
application listens for `data` events and uploads each part in order.

```ts
const recorder = session.createRecorder();
if (recorder.state === 'unsupported') {
  console.warn(recorder.unsupportedReason);
} else {
  recorder.on('data', (part) => uploadPart(part)); // Blob, in order
  recorder.on('state', (state) => console.log('recorder', state));
  await recorder.start();
  // Later:
  await recorder.stop(); // delivers the final part and resolves after cleanup
}
```

- `state` is `idle`, `recording`, `stopped` or `unsupported`.
- `unsupportedReason` explains a missing `MediaRecorder`, Web Audio,
  `MediaStream` or canvas API. `session.capabilities().recorder` checks
  `MediaRecorder` and WebRTC only, so `createRecorder()` remains the
  authoritative capability check.
- `start()` is idempotent while recording, rejects with `InvalidStateError`
  when the session is closed, and cleans up partial browser resources if a
  setup step fails. `stop()` is idempotent, stops the timer and recorder,
  waits for the browser's final `data` part and cleans up audio nodes,
  canvas, tracks, video element and timers.
- Parts are delivered as non-empty `Blob` values at a 2000 ms timeslice, with
  bounded encoding rates (800 kbps video and 64 kbps audio). The preferred
  container is WebM with VP8/VP9 and Opus, falling back to WebM or MP4
  depending on what the browser supports. The recorder object also exposes a
  runtime `mimeType` property that becomes the selected browser type; it is
  not yet declared on the TypeScript `MeetingRecorder` interface.
- Closing or leaving the session stops an active recorder and delivers its
  final part. Recording continues as audio in `audio_only` mode. A hidden tab
  may freeze the recorded picture while audio continues; recording limits and
  consent are owned by the dashboard application.

## Signaling contract (`voiceml-meeting/v1`)

All HTTP calls are JSON `POST` requests to the configured base URL with
`Authorization: Bearer <participant token>`. Errors use
`{ error: { code, message } }` with stable codes `unauthorized`, `removed`,
`ended`, `room_full`, `locked`, `budget_audio_only`, `budget_blocked`,
`not_allowed`, `conflict`, `rate_limited` and `unavailable`.

| Operation | Purpose |
| --- | --- |
| `POST /meet/v1/session` | Opens or reopens a session and returns `participantId`, `role`, `iceServers`, `policy`, `snapshot`, `eventsUrl` and `heartbeatSeconds` |
| `POST /meet/v1/publish` | Publishes SDP offer and `tracks: [{ mid, source }]`; returns SDP answer and assigned `trackId`s |
| `POST /meet/v1/unpublish` | Removes published `mids`; returns an optional SDP answer |
| `POST /meet/v1/subscribe` | Subscribes tracks with optional video `layer`; returns SDP offer and track-to-mid mapping |
| `POST /meet/v1/answer` | Returns the browser's answer to a subscribe/unsubscribe offer |
| `POST /meet/v1/layers` | Changes simulcast layer for subscribed `mids` |
| `POST /meet/v1/unsubscribe` | Removes subscribed `mids`; returns an optional SDP offer |
| `POST /meet/v1/state` | Reports `{ micMuted? , cameraOff? , hand? , speaking? }` |
| `POST /meet/v1/usage` | Reports `{ bytesReceived, seconds }` |
| `POST /meet/v1/chat` | Sends `{ id, text }` |
| `POST /meet/v1/reaction` | Sends `{ emoji }` |
| `POST /meet/v1/leave` | Leaves the room |

The event stream is a WebSocket at the session's `eventsUrl` (relative URLs
are resolved against the base URL; `http`/`https` become `ws`/`wss`). Its
first client message is `{ type: 'hello', token }`; the token is never put in
the URL. The client sends `{ type: 'ping' }` every `heartbeatSeconds` and
accepts `{ type: 'pong' }`. Server events are `{ seq, type, data }` ordered
per room; frames with a sequence number not newer than the last applied one
are ignored. Supported event types are `snapshot`, `participant.joined`,
`participant.updated`, `participant.left`, `track.published`,
`track.unpublished`, `speaker`, `chat`, `reaction`, `hand`, `recording`,
`mode`, `muted`, `removed`, `ended`, `notice` and `lobby`.

The session sends its package name, version and detected capabilities in the
session request. The server's `policy` supplies camera/screen/microphone
limits, maximum high layers and the current budget mode; the SDK applies those
limits to its captures and subscriptions. Host moderation routes under
`/meet/v1/host/...` are called by the dashboard, not by this SDK.

## API reference

### `Meeting`

| Member | Kind | Summary |
| --- | --- | --- |
| `Meeting.connect(options)` | static method | Opens a `MeetingSession`; rejects on invalid options or failure to open |
| `Meeting.State` | static | The `MeetingState` constants (`Idle`, `Connecting`, `Connected`, `Reconnecting`, `Closed`) |

`MeetingConnectOptions` has `url`, `token`, optional `audio`/`video` booleans
(default `false`), and optional `fetch`/`webSocket` overrides for tests or
non-browser hosts.

### `MeetingSession`

| Member | Kind | Summary |
| --- | --- | --- |
| `state` | accessor | Current `MeetingState` |
| `policy` | accessor | Frozen server policy with current `budgetMode` |
| `local` | accessor | Frozen local participant snapshot |
| `participants` | accessor | Frozen room view by participant, track and source |
| `capabilities()` | method | Audio, video, screen-share and recorder browser capabilities with reasons |
| `setMicrophoneEnabled(enabled)` | method | Capture/unmute or mute the microphone; returns `MeetingActionResult` |
| `startVideo()` / `stopVideo()` | method | Publish or remove the camera; returns `MeetingActionResult` |
| `startScreenShare()` / `stopScreenShare()` | method | Publish or remove the screen (and optional screen audio) |
| `selectCamera(deviceId)` / `selectMicrophone(deviceId)` | method | Choose or replace a capture device |
| `setOutputDevice(deviceId)` | method | Validates the ID; currently reports `unsupported` |
| `setLayer(trackId, layer)` | method | Request `high` or `low` for a subscribed video track |
| `setHand(raised)` | method | Raise or lower the local hand |
| `sendChat(text, id?)` | method | Send a meeting chat message |
| `sendReaction(emoji)` | method | Send a reaction |
| `createRecorder()` | method | Create a `MeetingRecorder` for this session |
| `leave()` / `destroy()` | method | Leave through the service, or close locally at once |
| `on`, `off`, `once` | method | Typed event emitter methods |
| `state`, `participants`, `track`, `speaker`, `chat`, `reaction`, `hand`, `recording`, `mode`, `muted`, `removed`, `ended`, `error` | event | Session notifications listed above |

### `MeetingRecorder`

| Member | Kind | Summary |
| --- | --- | --- |
| `state` | accessor | `idle`, `recording`, `stopped` or `unsupported` |
| `unsupportedReason` | accessor | Reason the browser cannot record, when `state` is `unsupported` |
| `start()` / `stop()` | method | Begin or finish recording; `stop()` resolves after the final `data` part |
| `data` | event | Ordered encoded `Blob` parts |
| `state` | event | Recorder state changes |

### `MeetingError` and `MeetingState`

`MeetingError` extends `Error` with `name === 'MeetingError'`, a stable
`code` (`MeetingErrorCode`), an optional HTTP `status`, and the standard
`cause` when wrapping a transport/setup error. HTTP statuses map to stable
codes when the response has no machine-readable code: `401` → `unauthorized`,
`403` → `not_allowed`, `404` → `ended`, `409` → `conflict`, `423` →
`locked`, `429` → `rate_limited`, `503` → `unavailable`; other statuses fall
back to `unavailable`.

## Browser checks, support and known limits

The repository runs a real-browser check in headless Chromium and Firefox
with fake cameras and microphones against the in-repo fake meeting server. It
loads the built browser bundle, connects a session, publishes and unpublishes
fake microphone and camera tracks, selects a camera, sends state/chat/
reactions, receives room events and leaves. Run it locally after installing
Playwright's browsers:

```sh
npm run test:meeting-browser
```

The check is skipped when no built bundle or Playwright browser executable is
present. It proves the browser bundle, fake capture and signaling path only;
it does not prove real media relay, TURN/NAT traversal, multiple real
participants or network loss behavior.

- **Safari and mobile browsers (iOS/iPadOS, Android WebView) are not verified
  for meetings** in this release. Browser capability checks report missing
  APIs, and test the intended browsers on real devices before deployment.
- Real SFU media, listener/whisper/barge, host moderation, lobby UI and phone
  dial-in are dashboard features above this client; the SDK performs only the
  signaling and media work described here.
- The public session does not expose received tracks to page elements yet, and
  `setOutputDevice()` returns `unsupported` because no output element is
  attached.
- The recorder depends on the browser's `MediaRecorder` implementation; its
  container type and codec support vary by browser. A hidden tab may freeze
  recorded video while audio continues. Server-side recording conversion,
  transcripts and recording upload UI are not part of this package.
- `notice` and `lobby` frames are not emitted as SDK events in this release.
