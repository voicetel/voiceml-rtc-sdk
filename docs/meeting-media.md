# Meeting media

`device.meeting` reports what this device, browser and transport support for meeting media, and offers the controls that the transport can carry. Every control is capability-detected: one the browser or transport cannot support reports `unsupported` with a reason and does nothing.

Calls start **audio-only**. On the built-in SIP transport, an application can explicitly upgrade an open call with one camera video track and later remove it. Screen sharing and meeting handoff remain unsupported:

| Control | Status | Reason |
| --- | --- | --- |
| `cameraSelection` | `supported` where the browser provides `enumerateDevices()` and `getUserMedia()` | Browser-side device selection |
| `video` | `supported` with browser camera capture, WebRTC and a transport whose capabilities include `video` | Adds one camera track with an in-dialog re-INVITE |
| `screenShare` | `unsupported` | The call transport has no screen-share control |
| `meetingHandoff` | `unsupported` | The SDK has no meeting service interface to hand a call to |

The remote SIP/WebRTC peer must also accept and negotiate video. A `supported` capability describes this SDK endpoint; it is not a guarantee that every deployed media service or destination accepts video. Test the intended deployment before enabling the control for users.

A runnable page showing camera selection, local and remote video, and in-call messages is [call-video-and-messages](../examples/call-video-and-messages).

## Capability report

Read the report before showing or enabling a meeting control. It is read fresh on every call, so it follows the runtime's browser APIs and the device's transport.

```ts
const capabilities = device.meeting.capabilities();

if (capabilities.video.status === 'supported') {
  showCameraButton();
} else {
  hideCameraButton(capabilities.video.reason);
}
```

Each entry is `{ status: 'supported' }` or `{ status: 'unsupported', reason: string }`. A custom transport opts into video with `Transport.capabilities.video` and the `TransportCall.startVideo(track)` / `stopVideo(track)` methods. Without that opt-in, `startVideo()` reports `unsupported` without requesting camera permission.

## Camera selection

`device.meeting` lists the video inputs the browser exposes and remembers a selected camera. The selected camera is used by the next `startVideo()`; choosing another camera does not replace a track already active on a call. Stop and start video to change cameras.

```ts
await device.meeting.refreshCameras();
for (const camera of device.meeting.availableCameras.values()) {
  console.log(camera.deviceId, camera.label);
}

const result = await device.meeting.selectCamera(cameraId);
if (result.status === 'denied') {
  console.warn(result.reason); // permission was denied
}
if (result.status === 'failed') {
  console.warn(result.reason); // camera missing or could not be opened
}
```

- `selectCamera(deviceId)` asks the browser for the camera briefly to confirm permission and availability. **Every track of that probe stream is stopped before the promise settles**, whether the choice succeeds, fails, is superseded or the device is destroyed meanwhile. No camera is held open between operations.
- A permission refusal (`NotAllowedError`, `PermissionDeniedError`, `SecurityError`) reports `{ status: 'denied', reason, originalError }`; a missing or unusable camera reports `{ status: 'failed', reason, originalError }`. The browser's error is kept in `originalError`.
- An unknown or empty device ID rejects with `InvalidArgumentError`. Calling after `device.destroy()` rejects with `InvalidStateError`.
- `availableCameras` is a `Map` by device ID. `camera` is the selected `MediaDeviceInfo` or `null`, meaning the browser's default. When the browser reports a device change the list is read again; a selected camera that is taken out is cleared and `deviceChange` carries it.
- A browser without `enumerateDevices()` or `getUserMedia()` reports `cameraSelection` as `unsupported`.

## Camera video in a call

Start video only after the call reaches `open`. Initial `connect()` / `accept()` capture remains audio-only; `rtcConstraints.video` is not used for initial capture.

```ts
const localVideo = document.querySelector<HTMLVideoElement>('#local')!;
const remoteVideo = document.querySelector<HTMLVideoElement>('#remote')!;

// The SDK already plays remote call audio. Mute both video elements so the
// remote audio is not played a second time; playsinline avoids iOS fullscreen.
for (const element of [localVideo, remoteVideo]) {
  element.muted = true;
  element.playsInline = true;
  element.autoplay = true;
}

// sip.js keeps this MediaStream object and adds remote tracks as they arrive.
remoteVideo.srcObject = call.getRemoteStream() ?? null;
await remoteVideo.play().catch(() => undefined);

const result = await device.meeting.startVideo(call);
if (result.status === 'supported') {
  localVideo.srcObject = call.getLocalStream() ?? null;
  await localVideo.play().catch(() => undefined);
} else {
  console.warn(result.reason); // denied, failed or unsupported: audio continues
}

// Later: remove the camera from the call and stop its capture.
await device.meeting.stopVideo(call);
localVideo.srcObject = null;
```

`getRemoteStream()` contains both remote audio and video. Keep the same stream attached while tracks are added; the application does not need to construct a separate remote-video stream. An application that needs a track-level update can listen for the stream's `addtrack` and `removetrack` events.

### Start result and ownership

- `{ status: 'supported' }` means the camera was attached and the transport accepted the video re-INVITE. Starting again while this device already owns video on that call is an idempotent success: it acquires nothing and sends no second offer. A camera that ended by itself, because it was unplugged for example, does not count: it is taken off the call and a new one is captured.
- `unsupported` means browser capture, WebRTC or the transport is unavailable. No permission prompt is shown.
- `denied` means camera permission was refused. `failed` covers an unavailable camera, a capture with no video track, a call that is not open, and a failed re-INVITE. Capture and negotiation errors are available as `originalError` where one exists.
- A [direct call](../README.md#direct-calls-between-clients) can carry video but no in-call messages: it has no CallSid, and `call.sendMessage()` throws `InvalidStateError` without one.
- Only the first acquired video track is used. Any unexpected audio or extra video tracks in that capture are stopped immediately and never replace the call's microphone.
- A capture, permission or negotiation failure leaves the established audio call and its local audio track unchanged. A refused video offer is not emitted as a fatal call error.

### Stop, hold and recovery

- `stopVideo(call)` removes the SDK-owned sender, renegotiates and stops the acquired track. It is idempotent. `stopVideo()` with no call stops all video owned by that `Device`.
- The track is stopped even if removal's re-INVITE fails. Audio continues; a later recovery offer can reconcile the media description.
- Ending the call or destroying the device stops active camera tracks. A capture that resolves after either event is stopped without being attached.
- Camera operations on one device are serialized. In the SIP transport they also share the media-change queue with `call.hold()`. A held call's offers keep the held direction on every negotiated media section.
- While a call is held, or silenced by `device.handoffMedia()`, its camera track is disabled (`enabled = false`): the far side gets no picture, and the camera stays open. Resuming enables it again, unless the application had disabled it before. A camera started on a held call sends nothing until the call is resumed. Muting does not affect the camera.
- ICE and signalling recovery offers retain an attached camera track. They do not reopen a stopped camera or acquire an extra microphone.
- The SDK stops only tracks it acquired. `getVideoTracks(call)` reads the local call stream; `getScreenShareTracks(call)` remains empty.

## Screen sharing and meeting handoff

`startScreenShare(call)` and `handoff(call)` report `unsupported` and leave the call unchanged. Screen-share controls never call `getDisplayMedia()` and show no capture prompt. `stopScreenShare(call)` is an idempotent no-op.

Handing a call to a meeting service is not supported by `device.meeting`. Do not emulate it by moving a call token to another device: `call.connectToken` is a manual reconnect of the same call to another `Device`, not a meeting handoff. For screen sharing or a multi-party room, use the SDK's separate `Meeting` client ([Meetings](meetings.md)); `device.meeting` continues to manage camera video on an open SIP call. Meeting media goes directly from the browser to the account's own media service through `Meeting`, never through the page's own server or `device.meeting`.

## Supported browsers

The camera selection APIs are present in the supported desktop browsers; a WebView or mobile runtime may expose only some of them. `device.meeting.capabilities()` checks the runtime and is authoritative. Audio calls themselves are supported in every runtime in [runtime-support.md](runtime-support.md).

| Runtime | Oldest supported | Camera selection | Video in call | Screen share | Meeting handoff |
| --- | --- | --- | --- | --- | --- |
| Chrome | 103 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |
| Edge | 103 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |
| Firefox | 100 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |
| Safari (macOS) | 16.0 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |
| Safari and WKWebView (iOS, iPadOS) | iOS 16.0 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |
| Android System WebView | 103 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |
| Electron | 20 | where `enumerateDevices()` and `getUserMedia()` exist | with the SIP transport and browser WebRTC | unsupported | unsupported |

A WKWebView host that wants camera access must also allow media capture in its own configuration. Mobile browser permission, interruption, sleep/wake and camera-switch behavior should be checked on the intended physical devices. `getDisplayMedia()` availability does not change the screen-share result because the call transport has no screen-share control.

## API

| Member | Kind | Summary |
| --- | --- | --- |
| `device.meeting.capabilities()` | method | Fresh report of `cameraSelection`, `video`, `screenShare` and `meetingHandoff`, each `supported` or `unsupported` with a reason |
| `availableCameras` / `camera` | accessor | Video inputs by device ID, and the selected camera or `null` for the default |
| `refreshCameras()` | method | Reads the video inputs again |
| `selectCamera(deviceId)` | method | Verifies and chooses a camera; stops every probe track before resolving |
| `unsetCamera()` | method | Clears the chosen camera |
| `startVideo(call)` | method | Acquires the selected/default camera and negotiates one video track on an open call |
| `stopVideo(call?)` | method | Removes and stops SDK-owned video on one call, or on every call when omitted |
| `startScreenShare(call)` / `stopScreenShare(call)` | method | Screen-share control; reports unsupported and acquires nothing |
| `getVideoTracks(call)` | method | The local call stream's camera video tracks |
| `getScreenShareTracks(call)` | method | Empty while screen sharing is unsupported |
| `handoff(call)` | method | Meeting handoff; reports unsupported |
| `deviceChange` | event | The camera list changed; the argument carries any selected camera that was taken out |
