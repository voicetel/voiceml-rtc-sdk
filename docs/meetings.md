# Meetings

The standalone meeting client connects a browser to a multi-party room on the
`voiceml-meeting/v1` interface. It is separate from `Device`, `Call` and
`device.meeting`: `device.meeting` adds camera video to an existing SIP call,
while `Meeting` joins a meeting room, publishes and receives room media,
handles room events, and can record the meeting in the browser. `Device`,
`Call` and the rest of the calling surface are unchanged.

The client is vendor-neutral: it knows only a base URL and an opaque
participant token. The meeting service is the VoiceML dashboard: it owns rooms,
lobby, participant tokens and `/meet/v1` signaling. The account supplies its own
media service keys in the [VoiceML portal](https://dash.voiceml.com/portal/meetings);
VoiceML never hosts a media server or relay for meetings, and the keys never
reach the browser. The meeting service supplies ICE servers, the media policy
and all signaling operations. Media travels directly between the browser and
the account's own media service; the dashboard carries signaling only and
never receives, mixes or stores media.

All capture, device listing and media connections belong to this SDK. A
meeting application does not call `navigator.mediaDevices` or create peer
connections itself.

A runnable meeting page with preview, remote video, sharing, chat and local
recording is [meeting](../examples/meeting).

## Quick start

The dashboard's join page issues the participant token after it has checked
access to the room. Capture a preview and create the session from a user
gesture when microphone or camera capture is wanted:

```ts
import { Meeting, MeetingError, MeetingState, type MeetingRemoteTrack } from '@voicetel.com/voiceml-rtc';

// Pre-join capture through the SDK: the application never calls
// navigator.mediaDevices itself.
const preview = Meeting.createPreview();
preview.on('devices', (devices) => console.log('devices', devices));
const mic = await preview.startMicrophone();
if (mic.status !== 'ok') console.warn('microphone:', mic.status, mic.reason);
const camera = await preview.startCamera();
if (camera.status !== 'ok') console.warn('camera:', camera.status, camera.reason);
// preview.stream can show a muted <video> before joining.

const session = await Meeting.connect({
  url: window.location.origin, // the dashboard serving /meet/v1
  token: participantToken,
  preview, // the session adopts the live preview tracks with no second prompt
});

const remoteVideo = document.querySelector<HTMLVideoElement>('video#remote')!;
const show = (track: MeetingRemoteTrack) => {
  if (track.kind === 'video') remoteVideo.srcObject = track.stream;
};
session.on('trackSubscribed', show);
// Tracks can arrive before connect() resolves, and so before the listener.
session.remoteTracks.forEach(show);
// Remote audio plays by itself unless playAudio: false is passed.
session.on('lobby', (waiting) => console.log('waiting', waiting));
session.on('notice', (notice) => console.log(notice.code, notice.message));
session.on('error', (error: MeetingError) => console.warn(error.code, error.message));

// Later, leave the room and release every local resource.
await session.leave();
```

`url` must be an absolute `http` or `https` URL with no credentials, query or
fragment; a path prefix is kept and `/meet/v1` is appended to it. The token is
the opaque meeting participant token, not a VoiceML access token.

`audio: true` and `video: true` ask the session to start microphone and camera
capture just after the session opens. They keep that meaning when no `preview`
is given. The calls are not awaited and their results are not emitted as
events, so call `setMicrophoneEnabled(true)` and `startVideo()` explicitly when
the application needs the result or must run from a click handler. With
`preview`, the publisher adopts the preview's live tracks after the session
opens instead of capturing again; ended or missing preview tracks fall back to
normal capture for the requested sources. Fallback capture results are not
emitted as events, just like automatic capture without a preview. When the
preview's own tracks cannot be published, the session raises `error` after
`connect()` has resolved, and the meeting goes on without them.

`playAudio` defaults to `true`: the session plays received remote audio through
hidden audio elements. Pass `playAudio: false` to leave audio playback entirely
to the application.

## Session lifecycle

`Meeting.connect(options)` calls `MeetingSession.open(options)` and resolves
once the session exists and its event socket is open. `Meeting.State` is the
same object as `MeetingState`:

| State | Meaning |
| --- | --- |
| `idle` | Constructed but not opened; rarely observed by an application |
| `connecting` | Opening the session and event stream |
| `connected` | Signaling and the event stream are usable |
| `reconnecting` | The event socket or a media connection was lost and recovery is running |
| `closed` | Left, removed, ended, destroyed or failed to open |

If opening fails (an invalid response, HTTP error, event socket failure), the
session cleans up its resources, moves to `closed`, and `Meeting.connect()`
rejects. A malformed event frame raises a non-fatal `error` and is ignored;
unknown or additional event types are ignored.

`session.leave()` tells the service this participant left, then closes the
session, tracks, peer connections, event socket and timers. If the leave
request itself fails, the session still closes locally and the promise
rejects; if it has not answered within 2 seconds, the SDK stops waiting and
closes locally. `session.destroy()` closes everything immediately without
waiting on the service. Both are idempotent.

Every meeting signaling request has a 10-second deadline. A request that does
not answer is aborted and fails with `unavailable`, so recovery treats it as
a failed attempt; `leave()` uses the shorter 2-second deadline. Opening the
event socket has a 10-second deadline.

### Reconnection and terminal states

When the event socket closes while the session is `connected` or
`reconnecting`, the session emits `error` with code `unavailable` and moves
to `reconnecting`. Recovery:

1. resets the receiving connection and its subscriptions (keeping the old
   remote tracks listed for replacement);
2. opens a fresh session through `POST /meet/v1/session` and connects a new
   event socket;
3. applies the fresh snapshot, announces the held remote tracks with
   `trackUnsubscribed`, and restores active publications on a new publish
   connection without duplicating tracks;
4. re-applies forced local mute/camera/screen state.

The first attempt starts after 250 ms. Failed attempts retry with exponential backoff
from 500 ms up to 10 seconds. A terminal answer (`removed`, `ended`,
`unauthorized`, `room_full`, `locked`, `budget_blocked`, `not_allowed` or
`not_configured`) ends recovery: the session emits `error` with that code and
moves to `closed`. A `not_configured` answer on the initial open also rejects
`Meeting.connect()` without retrying. Other connection failures keep retrying
until the session is destroyed or the service answers terminally.

The SDK also watches the publishing and the receiving media connection. One
that fails, stays interrupted for 5 seconds, or does not come up within 15
seconds of its negotiation is replaced by the same recovery. The session emits
`error` with code `unavailable` for the loss, and once more when the
replacement does not come up either, which usually means that the network
blocks the media. It then keeps trying, with waits from 2.5 up to 30 seconds.
Between the attempts the session is `connected`, so chat and room events go on.
An interruption that heals within 5 seconds changes nothing. A browser without
`RTCPeerConnection.connectionState` is not watched.

A description is sent to the service at the first network candidate reachable
from outside (server-reflexive or relayed), at the end of gathering, or after 5
seconds without one.

A media failure error carries `error.media` with the side (`publish` or
`receive`), whether that connection had ever reached `connected`, its
`connectionState` and `iceConnectionState`, `negotiationAgeMs` since its latest
negotiation (or `null` when none was sent), the local and remote candidate
counts grouped by `type`, `protocol` and `addressFamily` (`ipv4`, `ipv6` or
`unknown`), and `pairTried`, whether any candidate pair was tried. It never
contains addresses, SDP or ICE credentials. A browser without `getStats()`, or
whose statistics fail or take longer than a second, reports the states and
negotiation age it has with empty candidate lists and `pairTried: false`. Only
media failures carry `media`; a closed event socket emits an error without it,
so an application can tell them apart without comparing message text.

Leaving the page ends the session when the browser raises `pagehide`, like
`destroy()`. A lone `beforeunload` does not, since the person may choose to
stay after the browser asks; reconnect attempts are then held back for one
second and allowed again if the page is still there. The `pagehide` that
follows a real departure still closes the session at once.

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
for that attempt and leaves other active sources unchanged. A publish the
service refuses because the session was opened again meanwhile (`409` asking to
retry) is not final: the SDK keeps the capture and publishes it again up to
three times within about two seconds, or once a reconnect under way has
finished. Stopping the source or closing the session ends that wait. Calling a
media method while the session is not `connected` rejects with `InvalidStateError`.
Turning something off is the exception: `setMicrophoneEnabled(false)`,
`stopVideo()` and `stopScreenShare()` also work while the session is
`reconnecting`. They act on the local capture at once, before the returned
promise settles, and what was turned off is not published after the reconnect.

### Pre-join capture

`Meeting.createPreview()` creates a `MeetingPreview` before the session opens:

```ts
const preview = Meeting.createPreview();
preview.on('level', (level) => console.log('microphone level', level));
preview.on('devices', (devices) => console.log(devices));
const devices = await Meeting.listDevices(); // audioinput, videoinput, audiooutput
await preview.startMicrophone('mic-device-id');
await preview.startCamera('camera-device-id');
// later, unless a session adopted the tracks:
preview.stop();
```

- `preview.microphone` and `preview.camera` are the live `MediaStreamTrack`s or
  `null`; `preview.stream` contains the live preview tracks for a muted
  `<video>` element.
- `startMicrophone(deviceId?)` and `startCamera(deviceId?)` capture with the
  publisher's own constraints (`devices.ts`), open no peer connection and send
  nothing. Results are `ok`, `denied`, `unsupported` or `failed` like the
  session's controls. Microphone and camera capture have independent
  cancellation state, so both may be started together (for example with
  `Promise.all`) and both succeed; a newer call for the same source replaces
  the older pending one.
- Starting a source that is on with another `deviceId` changes the device: the
  one in use stays on until the new one has opened, and is kept when that fails.
  An empty `deviceId` chooses the system default. The same id, or none, leaves
  the source as it is.
- `level` reports the microphone volume from 0 to 1 on the same Web Audio
  meter the call volume control uses, every 100 ms while the microphone is open.
- `devices` fires with `MeetingDeviceInfo[]` after a browser `devicechange`.
- `stopMicrophone()`, `stopCamera()` and `stop()` stop acquired tracks and
  cancel a capture of that source that is still pending, and release the meter
  and listeners. `stop()` detaches the `devicechange` listener; calling
  `startMicrophone()` or `startCamera()` again afterwards re-attaches it, so a
  preview may be reused after `stop()`. Once a session adopts a track,
  `preview.stop()` leaves that track running and the publisher owns it.
- The preview captures the camera at 640x360 and 24 fps, before the session's
  policy is known. An adopted camera is then asked for the policy's size and
  rate. It is published without waiting for that, and keeps its picture when
  the camera refuses.

### Self view

`session.localTracks` is the frozen list of the tracks this participant
publishes, and the `localTracks` event passes the new list whenever one starts,
ends or is replaced, by the application, a host or an unplugged device:

```ts
const showSelf = (tracks: readonly MeetingLocalTrack[]) => {
  const camera = tracks.find((track) => track.source === 'camera');
  selfVideo.srcObject = camera?.stream ?? null;
};
session.on('localTracks', showSelf);
showSelf(session.localTracks); // an adopted preview may be there already
```

Each `MeetingLocalTrack` has a `source` (`mic`, `camera`, `screen` or
`screenAudio`), `kind`, `track` and a `stream` of that track alone. Mute the
element that shows it. A track is listed once its publication succeeded, a
muted microphone stays listed, and a reconnection changes nothing. The list is
empty after the session closes. The session owns the tracks: stop them with
`stopVideo()` and `stopScreenShare()`, not with `track.stop()`.

### Microphone

`setMicrophoneEnabled(true)` captures the selected/default microphone on first
use, publishes it as a `mic` source and reports `state` `{ micMuted: false }`.
Calling it again only unmutes the existing track. `setMicrophoneEnabled(false)`
disables the track and reports `{ micMuted: true }` without stopping capture,
so unmuting is immediate. Mute does not wait for another capture: it takes
effect while a camera or screen prompt is still open, and a microphone that
finishes capturing after a mute arrived is published muted. The microphone
constraints request echo cancellation, noise suppression and automatic gain
control, capped by the server's `policy.microphone` bitrate (32 kbps Opus by
default).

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

A permission prompt has no time limit, so it does not hold the publisher's
other work: mute, a forced removal and recovery after a lost socket take effect
while it is open. A `stopVideo()` or a host `muted` event that arrives before
the user answers makes the late start resolve
`{ status: 'failed', reason: 'The start was cancelled.' }` and stops its
stream; a device chosen meanwhile starts the camera on that device instead.

In `audio_only` or `blocked` budget mode, `startVideo()` fails with
`{ status: 'failed' }` and acquires no camera. When a `mode` event changes the
room to a restricted mode, active camera and screen sources are removed
automatically. If the camera track ends (for example the device is unplugged),
the publisher removes it on its own.

`selectCamera(deviceId)` verifies and remembers a camera when none is active;
when a camera is active it captures the chosen device and swaps it on the
existing sender without renegotiating. An empty device ID returns `failed`.
Use `Meeting.listDevices('videoinput')` (or listen to `MeetingPreview`'s
`devices` event) to list video inputs; applications do not call
`navigator.mediaDevices` for a meeting.

Camera and screen publications prefer VP8 where the browser supports
`RTCRtpTransceiver.setCodecPreferences()` and `RTCRtpSender.getCapabilities()`,
so a published video track uses a codec the supported browsers can decode. A
browser without that API, or without VP8 among its video codecs, keeps its
default codec order.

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
- `setOutputDevice(deviceId)` delegates to the session's meeting playback implementation: it
  applies `setSinkId` to current and later hidden audio elements. An empty
  string returns to the system default. It returns `failed` for a blank or
  rejected device, and reports `unsupported` where the
  browser has no output selection. With `playAudio: false` it reports
  `unsupported` with the playback-disabled reason. Changes run one
  after another, and one that is refused leaves every element on the previous
  device.
- Forced mute events from the service (`muted`) mute the local microphone,
  stop the named camera/screen publications, update the room snapshot and emit
  `muted`. The service closes the microphone's publication too, so the session
  keeps the capture and the next `setMicrophoneEnabled(true)` publishes it
  again without another permission prompt. If that fails, the call reports it
  and the microphone stays muted.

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
The default choice is re-evaluated when the active speaker changes: after the
new speaker stays active for 250 ms the subscriber sends `/meet/v1/layers` for
the cameras whose layer changed, so rapid alternation between speakers is
debounced. It is not sent in `audio_only`/`blocked` mode or while a screen is
shared. While a screen is shared, cameras receive low. `setLayer(trackId, layer)`
overrides the choice within those limits and is kept across speaker changes:

- `layer` must be `'high'` or `'low'`, otherwise the method rejects with
  `InvalidArgumentError`;
- audio tracks, an unsubscribed track, a low screen request, an audio-only
  room, or a policy with no high layer returns `{ status: 'failed', reason }`.

The subscriber also answers server subscription offers, reports received
bytes and elapsed seconds every 10 seconds from `RTCPeerConnection` statistics
(`POST /meet/v1/usage`), and releases its peer connection and remote tracks
on reset, leave, removal or destruction.

Reconcile runs are serialized on one chain. When subscribing, answering or
unsubscribing fails with a retryable error (for example `rate_limited` or
`unavailable`), the subscriber retries with exponential backoff from 500 ms up
to 10 seconds and keeps the subscription state that succeeded. After two
consecutive failures it emits one `error` with the service's code until a
reconcile succeeds. A failed answer records the staged media identifiers and
sends `/meet/v1/unsubscribe` for them before subscribing again; a failed
unsubscribe keeps its media identifiers and sends them again on the next
reconcile. A track whose subscribe response omits its media identifier is
retried alone without rolling back the other tracks. When the service refuses
an answer that carries video, usually because the browser lacks a published
track's codec, the audio is subscribed again on its own so the participant
still receives sound, and each of the videos is then tried alone. What counts
is the HTTP status, not the message: a video track refused with 400 or 406 is
given up at once, and one refused with 503, where the reason is not known, after
five attempts. Each given-up track is reported once through the session's
`error` event and is tried again only when it is published again, on reset, or
after a new connection. `reset()`, terminal states and `destroy()` clear the
retry timer and pending unsubscribes.

`session.remoteTracks` is the frozen list of received
`MeetingRemoteTrack` objects: `trackId`, `participantId`, `source`, `kind`
(`audio` or `video`), `track`, `stream` (one stream per track, ready for
`srcObject`) and optional `layer`. `trackSubscribed` fires once per received
track and `trackUnsubscribed` once when it leaves (unsubscribe, track end,
mode change, reconnect replacement, leave, removal or destruction). Remote
audio is played by the session through hidden audio elements unless
`playAudio: false`; attach remote video with `video.srcObject = track.stream`.

While the session is `reconnecting`, `remoteTracks` still lists the tracks
received before the socket closed, but the reset receiving connection has
already stopped their media tracks; playback elements are removed as each
track is held for replacement. When recovery reaches `connected`, every held
track gets `trackUnsubscribed` before the fresh snapshot's replacements get
`trackSubscribed` (one event each, never twice; a replacement audio track gets
a new playback element). Closing the session while reconnecting — `leave()`,
`destroy()`, removal, or a terminal recovery answer — emits
`trackUnsubscribed` once for every track still listed, and `remoteTracks` is
empty after close.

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
- The event map includes `state`, `participants`, `track`,
  `trackSubscribed`, `trackUnsubscribed`, `speaker`, `chat`, `reaction`,
  `hand`, `recording`, `mode`, `muted`, `removed`, `ended`, `lobby`, `notice`
  and `error`. `lobby` carries the frozen host wait list
  (`{ id, displayName, kind: 'guest' | 'phone' }[]`); `notice` carries the
  frozen `{ code, message }` the room interface shows.

## Recording in the browser

`session.createRecorder()` returns a `MeetingRecorder`; it throws
`InvalidStateError` after the session is closed. Recording uses the meeting
participant's own browser: it mixes the local microphone and every received
audio track through Web Audio, draws one 640x360 video (the shared screen when
one is present, otherwise the active speaker's camera) onto a canvas, and
encodes both with `MediaRecorder`. The server never receives media bytes; the
application listens for `data` events and uploads each part in order.

The picture is made of received tracks only: the participant's own camera and
own shared screen are never in their recording.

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
  depending on what the browser supports. `MeetingRecorder` declares a
  `readonly mimeType: string` property that becomes the selected browser type.
- Closing or leaving the session stops an active recorder and delivers its
  final part. Recording continues as audio in `audio_only` mode. A hidden tab
  may freeze the recorded picture while audio continues; recording limits and
  consent are owned by the dashboard application. The SDK delivers `Blob`
  parts for the host's room interface to write into a local file (for example
  with the File System Access API or a download); no VoiceML server receives
  or stores the recording in this phase.

## Signaling contract (`voiceml-meeting/v1`)

All HTTP calls are JSON `POST` requests to the configured base URL with
`Authorization: Bearer <participant token>`. Errors use
`{ error: { code, message } }` with stable codes `unauthorized`, `removed`,
`ended`, `room_full`, `locked`, `budget_audio_only`, `budget_blocked`,
`not_allowed`, `not_configured`, `conflict`, `rate_limited` and `unavailable`.
`not_configured` (HTTP 403) means the tenant has no enabled meeting provider
keys; it is terminal and never retried. The VoiceML meeting service always
leaves `policy.budgetMode` at `normal`, never emits a `mode` event or budget
error, and accepts `POST /meet/v1/usage` with 204 without storing it.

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
| `POST /meet/v1/host/mute` | Host: `{ participantId, mic?, camera?, screen? }` answers 204, emits `muted` and closes named publications |
| `POST /meet/v1/host/remove` | Host: `{ participantId, reason? }` answers 204, emits `removed` to that participant and `participant.left` |
| `POST /meet/v1/host/end` | Host: `{ reason? }` answers 204, emits `ended` to everyone |
| `POST /meet/v1/host/lock` | Host: `{ locked }` answers 204, sends `snapshot` with `locked` |
| `POST /meet/v1/host/chat` | Host: `{ disabled }` answers 204, sends `snapshot` with `chatDisabled` |
| `POST /meet/v1/host/recording` | Host: `{ active }` answers 204, emits `recording` notice |
| `POST /meet/v1/host/admit` | Host: `{ id }` answers 204, admits the lobby entry and emits `lobby` to hosts |
| `POST /meet/v1/host/deny` | Host: `{ id }` answers 204, refuses the lobby entry and emits `lobby` to hosts |
| `POST /meet/v1/host/role` | Host: `{ participantId, role: 'host' \| 'member' }` answers 204, emits `participant.updated` |

The event stream is a WebSocket at the session's `eventsUrl` (relative URLs
are resolved against the base URL; `http`/`https` become `ws`/`wss`). Its
first client message is `{ type: 'hello', token }`; the token is never put in
the URL. The client sends `{ type: 'ping' }` every `heartbeatSeconds` and
accepts `{ type: 'pong' }`. A missing `pong` is not treated as a dead socket
yet: the specification does not require the service to answer every ping, so
the SDK relies on the browser's socket `close` event until that rule is
specified. Server events are `{ seq, type, data }` ordered
per room; frames with a sequence number not newer than the last applied one
are ignored. Supported event types are `snapshot`, `participant.joined`,
`participant.updated`, `participant.left`, `track.published`,
`track.unpublished`, `speaker`, `chat`, `reaction`, `hand`, `recording`,
`mode`, `muted`, `removed`, `ended`, `notice` and `lobby`. A `lobby` event
carries `{ waiting: [{ id, displayName, kind: 'guest' | 'phone' }] }` (the
whole current list each time, sent to hosts); a `notice` carries
`{ code, message }`. Malformed `lobby`/`notice` payloads are ignored.

The session sends its package name, version and detected capabilities in the
session request. The server's `policy` supplies camera/screen/microphone
limits, maximum high layers and the current budget mode; the SDK applies those
limits to its captures and subscriptions. Host operations under
`/meet/v1/host/...` are plain authenticated requests made by the dashboard's
room interface; the SDK adds no host methods.

## API reference

### `Meeting`

| Member | Kind | Summary |
| --- | --- | --- |
| `Meeting.connect(options)` | static method | Opens a `MeetingSession`; rejects on invalid options or failure to open |
| `Meeting.createPreview()` | static method | Creates a pre-join `MeetingPreview` captured through the SDK |
| `Meeting.listDevices(kind?)` | static method | Lists `audioinput`, `videoinput` and `audiooutput` devices |
| `Meeting.State` | static | The `MeetingState` constants (`Idle`, `Connecting`, `Connected`, `Reconnecting`, `Closed`) |

`MeetingConnectOptions` has `url`, `token`, optional `audio`/`video` booleans
(default `false`), `playAudio` (default `true`), a pre-join `preview`, and
optional `fetch`/`webSocket` overrides for tests or non-browser hosts.

### `MeetingSession`

| Member | Kind | Summary |
| --- | --- | --- |
| `state` | accessor | Current `MeetingState` |
| `policy` | accessor | Frozen server policy with current `budgetMode` |
| `local` | accessor | Frozen local participant snapshot |
| `participants` | accessor | Frozen room view by participant, track and source |
| `remoteTracks` | accessor | Frozen list of received `MeetingRemoteTrack` objects; empty after close |
| `capabilities()` | method | Audio, video, screen-share and recorder browser capabilities with reasons |
| `setMicrophoneEnabled(enabled)` | method | Capture/unmute or mute the microphone; returns `MeetingActionResult` |
| `startVideo()` / `stopVideo()` | method | Publish or remove the camera; returns `MeetingActionResult` |
| `startScreenShare()` / `stopScreenShare()` | method | Publish or remove the screen (and optional screen audio) |
| `selectCamera(deviceId)` / `selectMicrophone(deviceId)` | method | Choose or replace a capture device |
| `setOutputDevice(deviceId)` | method | Delegates to the playback implementation's `setSinkId()`; reports `ok`, `unsupported` or `failed` |
| `setLayer(trackId, layer)` | method | Request `high` or `low` for a subscribed video track |
| `setHand(raised)` | method | Raise or lower the local hand |
| `sendChat(text, id?)` | method | Send a meeting chat message |
| `sendReaction(emoji)` | method | Send a reaction |
| `createRecorder()` | method | Create a `MeetingRecorder` for this session |
| `leave()` / `destroy()` | method | Leave through the service, or close locally at once |
| `on`, `off`, `once` | method | Typed event emitter methods |
| `state`, `participants`, `track`, `trackSubscribed`, `trackUnsubscribed`, `speaker`, `chat`, `reaction`, `hand`, `recording`, `mode`, `muted`, `removed`, `ended`, `lobby`, `notice`, `error` | event | Session notifications listed above |

### `MeetingPreview`, `MeetingRemoteTrack` and related types

| Type | Members |
| --- | --- |
| `MeetingPreview` | `microphone`, `camera`, `stream`, `startMicrophone(deviceId?)`, `startCamera(deviceId?)`, `stopMicrophone()`, `stopCamera()`, `stop()`, `on('level' \| 'devices', listener)`, `off(...)` |
| `MeetingDeviceInfo` | `deviceId`, `kind: 'audioinput' \| 'videoinput' \| 'audiooutput'`, `label` |
| `MeetingRemoteTrack` | `trackId`, `participantId`, `source`, `kind: 'audio' \| 'video'`, `track`, `stream`, optional `layer` |
| `MeetingLobbyEntry` | `id`, `displayName`, `kind: 'guest' \| 'phone'` |
| `MeetingNotice` | `code`, `message` |
| `MeetingMediaFailure` | `side: 'publish' \| 'receive'`, `everConnected`, `connectionState`, `iceConnectionState`, `negotiationAgeMs`, `localCandidates`, `remoteCandidates`, `pairTried` |
| `MeetingCandidateCount` | `type`, `protocol`, `addressFamily: 'ipv4' \| 'ipv6' \| 'unknown'`, `count` |

### `MeetingRecorder`

| Member | Kind | Summary |
| --- | --- | --- |
| `state` | accessor | `idle`, `recording`, `stopped` or `unsupported` |
| `mimeType` | accessor | Selected container type reported by the browser |
| `unsupportedReason` | accessor | Reason the browser cannot record, when `state` is `unsupported` |
| `start()` / `stop()` | method | Begin or finish recording; `stop()` resolves after the final `data` part |
| `data` | event | Ordered encoded `Blob` parts |
| `state` | event | Recorder state changes |

### `MeetingError` and `MeetingState`

`MeetingError` extends `Error` with `name === 'MeetingError'`, a stable
`code` (`MeetingErrorCode`), an optional HTTP `status`, and the standard
`cause` when wrapping a transport/setup error. A failed meeting media
connection adds `media` (`MeetingMediaFailure`, described above); every other
error, including a closed event socket, leaves it `undefined`. HTTP statuses map to stable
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
- The meeting service, host moderation UI, lobby UI and phone dial-in are
  dashboard features above this client; the SDK performs the capture,
  signaling and media work described here and emits the host `lobby`/`notice`
  events. Host operations are plain requests by the dashboard.
- Media and TURN traversal depend on the account's own media service keys and
  network; VoiceML hosts no media server or relay. Remote audio plays through
  hidden audio elements and `setOutputDevice()` depends on browser
  `setSinkId` support.
- The recorder depends on the browser's `MediaRecorder` implementation; its
  container type and codec support vary by browser. A hidden tab may freeze
  recorded video while audio continues. Server-side recording conversion,
  transcripts and recording upload UI are not part of this package; the host
  room interface writes the delivered parts to a local file.
