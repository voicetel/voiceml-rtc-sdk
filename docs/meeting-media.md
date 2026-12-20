# Meeting media

`device.meeting` reports what this device, browser and transport support for meeting media, and offers the controls that the platform can genuinely carry. Every control is capability-detected: one the platform or browser cannot support reports `unsupported` with a reason and does nothing, rather than emulating media the call cannot send.

The VoiceML call transport negotiates **audio only**. Its offers and answers carry an audio section, it acquires no video, and it has no meeting handoff primitive. That is what the capability report reflects:

| Control | Status today | Reason |
| --- | --- | --- |
| `cameraSelection` | `supported` where the browser provides `enumerateDevices()` and `getUserMedia()` | Browser-side device selection; it does not send video in a call |
| `video` | `unsupported` | The call transport negotiates audio only |
| `screenShare` | `unsupported` | The call transport negotiates audio only |
| `meetingHandoff` | `unsupported` | The SDK has no meeting service interface to hand a call to |

Video meetings, screen sharing and meeting handoff belong in a reviewed meeting or media service alongside this SDK. The SDK keeps normal audio calling working whether a video or screen-share request is unsupported or a camera permission is denied.

## Capability report

Read the report before showing or enabling a meeting control. It is read fresh on every call, so it also follows a runtime whose browser APIs differ.

```ts
const device = new Device(token);
const capabilities = device.meeting.capabilities();

if (capabilities.screenShare.status === 'supported') {
  showScreenShareButton();
} else {
  hideScreenShareButton(capabilities.screenShare.reason);
}
```

Each entry is `{ status: 'supported' }` or `{ status: 'unsupported', reason: string }`.

## Camera selection

`device.meeting` lists the video inputs the browser exposes and remembers a selected camera for the application's own capture or for a reviewed meeting service. Selecting a camera is a browser-side control; it does not add video to a VoiceML call.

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

- `selectCamera(deviceId)` asks the browser for the camera briefly to confirm permission and availability. **Every track of that probe stream is stopped before the promise settles**, whether the choice succeeds, fails, is superseded or the device is destroyed meanwhile. No camera is held open between calls.
- A permission refusal (`NotAllowedError`, `PermissionDeniedError`, `SecurityError`) reports `{ status: 'denied', reason, originalError }`; a missing or unusable camera reports `{ status: 'failed', reason, originalError }`. The browser's error is kept in `originalError`.
- An unknown or empty device ID rejects with `InvalidArgumentError`. Calling after `device.destroy()` rejects with `InvalidStateError`.
- `availableCameras` is a `Map` by device ID. `camera` is the selected `MediaDeviceInfo` or `null`. When the browser reports a device change the list is read again; a selected camera that is taken out is cleared and `deviceChange` carries it.
- The browser's camera permission is requested only by `selectCamera()`, never by a video or screen-share call that cannot be sent. A browser without `enumerateDevices()` or `getUserMedia()` reports `cameraSelection` as `unsupported`.

## Video and screen sharing

```ts
const video = await device.meeting.startVideo(call);
const share = await device.meeting.startScreenShare(call);

if (video.status === 'unsupported') {
  // Stay on audio: the call is unchanged and keeps its audio stream.
}
if (share.status === 'unsupported') {
  // getDisplayMedia() is never called and no permission prompt is shown.
}
```

- `startVideo(call)` and `startScreenShare(call)` return the capability result. With the current transport they report `unsupported`, acquire nothing and never prompt for a capture that could not be sent. The call's audio continues.
- `stopVideo(call)` and `stopScreenShare(call)` are safe idempotent cleanup calls. They stop nothing that the SDK does not own.
- `getVideoTracks(call)` returns the video tracks in the call's local stream, or an empty array while the transport negotiates audio only. `getScreenShareTracks(call)` returns the screen-share tracks this device owns for the call, empty while screen sharing is unsupported.
- Audio fallback is automatic: a refused video or screen-share control, or a denied camera selection, never ends the call or alters its audio tracks. A call that reconnects after lost media keeps its audio recovery; there are no meeting tracks to restore because none were acquired.

## Meeting handoff

`device.meeting.handoff(call)` reports `unsupported` and leaves the call as it is. Handing a call to a meeting service needs a meeting service interface that the platform does not provide. Do not emulate it by moving a call token to another device: `call.connectToken` is a manual reconnect of the same call to another `Device`, not a meeting handoff.

## Supported browsers

The camera selection APIs are present in the supported desktop browsers; a WebView or mobile runtime may expose only some of them. `device.meeting.capabilities()` checks the runtime and is authoritative. Audio calls themselves are supported in every runtime in [runtime-support.md](runtime-support.md).

| Runtime | Oldest supported | Camera selection | Video in call | Screen share | Meeting handoff |
| --- | --- | --- | --- | --- | --- |
| Chrome | 103 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |
| Edge | 103 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |
| Firefox | 100 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |
| Safari (macOS) | 16.0 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |
| Safari and WKWebView (iOS, iPadOS) | iOS 16.0 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |
| Android System WebView | 103 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |
| Electron | 20 | supported where `enumerateDevices()` and `getUserMedia()` exist | unsupported by the transport | unsupported by the transport | unsupported |

`getDisplayMedia()` is not present in every supported mobile browser, and the capability report names that browser reason where it is absent; either way screen sharing in a call is `unsupported` because the transport cannot carry it. A WKWebView host that wants camera access must also allow media capture in its own configuration; `capabilities()` still reports the browser APIs that WebView exposes.

## API

| Member | Kind | Summary |
| --- | --- | --- |
| `device.meeting.capabilities()` | method | Fresh report of `cameraSelection`, `video`, `screenShare` and `meetingHandoff`, each `supported` or `unsupported` with a reason |
| `availableCameras` / `camera` | accessor | Video inputs by device ID, and the chosen camera or `null` |
| `refreshCameras()` | method | Reads the video inputs again |
| `selectCamera(deviceId)` | method | Verifies and chooses a camera; stops every probe track before resolving |
| `unsetCamera()` | method | Clears the chosen camera |
| `startVideo(call)` / `stopVideo(call)` | method | Video control; reports unsupported and acquires nothing today |
| `startScreenShare(call)` / `stopScreenShare(call)` | method | Screen-share control; reports unsupported and acquires nothing today |
| `getVideoTracks(call)` / `getScreenShareTracks(call)` | method | Video or screen-share tracks the device has on the call; empty today |
| `handoff(call)` | method | Meeting handoff; reports unsupported today |
| `deviceChange` | event | The camera list changed, with a selected camera that was taken out |
