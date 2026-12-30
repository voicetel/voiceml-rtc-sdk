# Headsets, audio devices and diagnostics

`device.audio` covers the browser side of headsets and audio devices: choosing
a microphone and speakers, recovering from microphone permission problems,
testing input and output before a call, and reporting what the browser can and
cannot do. It stays out of telephony business logic: call routing, queueing,
parking and permissions belong to the application or the dashboard.

Every control is capability-detected. A browser that cannot do something
reports `'unsupported'`; the SDK does not emulate a missing feature or claim
success on the wrong device.

A runnable page covering preflight, device selection, microphone and speaker
tests, diagnostics and feedback is
[preflight-and-audio](../examples/preflight-and-audio).

## Device selection

Existing members keep working: `availableInputDevices` and
`availableOutputDevices` are the browser's device maps, `setInputDevice()` and
`unsetInputDevice()` choose the microphone, and `speakerDevices` and
`ringtoneDevices` choose the outputs. `device.audio.isOutputSelectionSupported`
says whether the browser exposes `setSinkId()`.

```ts
const audio = device.audio;

// IDs are for selection; labels are for people.
for (const [id, device] of audio?.availableInputDevices ?? []) {
  console.log(id, device.label);
}
await audio?.setInputDevice(headsetId);
await audio?.speakerDevices.set(speakerId);
await audio?.speakerDevices.test(); // a short tone on the chosen outputs
```

### Labels without identifiers

`listDevices()` returns the devices with human labels and no `deviceId` or
`groupId`. A browser hides labels until the page has microphone permission
(the browser's privacy rule); until then the entries have `labelAvailable:
false` and positional labels such as `Microphone 1` and `Speaker 1`. A browser
that hides the identifiers as well, as Chromium does, has nothing that could
be chosen yet: the SDK leaves those devices out, so the lists are empty until
permission is given.

```ts
const { microphones, speakers, selectedInput, selectedSpeakers, labelsAvailable } =
  device.audio!.listDevices();
```

`device.audio.runDiagnostics()` returns the same inventory. Use these for logs,
support reports and diagnostics UI: they never contain device identifiers.
Do not log the maps of `availableInputDevices` / `availableOutputDevices`, or
the `deviceChange` event's `MediaDeviceInfo` objects, which keep the browser's
identifiers as before.

### Unplug, OS default switch and fallback

The helper listens to `devicechange`:

- When the selected microphone disappears, it releases the stream, chooses the
  default microphone or the first one listed, and raises `deviceChange` with
  the lost devices. Calls in progress change over through the transport; a
  call that cannot change over keeps the input it had. The event does not wait
  for the replacement to open, so `device.audio.inputDevice` may still be
  `null` in its listener.
- When the device behind `default` changes (the OS default switch, or a
  device added or removed), the chosen `default` microphone is reacquired in a
  later task so its tracks are not stale.
- When a speaker in use disappears, both `speakerDevices` and
  `ringtoneDevices` drop it and fall back to the default speaker, or the first
  one listed when there is no default. Calls and sounds route to the fallback.
- When no output is left, calls go back to the browser's default output (an
  empty list).
- A fallback selection is an ordinary selection: the old device returning does
  not take the choice over again.

## Microphone permission and recovery

Permission state can be read without prompting where `navigator.permissions`
has the `microphone` query, and requested explicitly from a click or key press.

```ts
const permission = await device.audio!.checkMicrophonePermission();
// { status: 'supported' | 'unsupported', state: 'granted' | 'denied' | 'prompt' | 'unknown', recovery }

if (permission.recovery.required) {
  console.log(permission.recovery.message);
  for (const step of permission.recovery.steps) console.log('-', step);
}

const requested = await device.audio!.requestMicrophonePermission();
if (requested.status !== 'granted') {
  console.log(requested.recovery.message, requested.recovery.steps);
}
```

`requestMicrophonePermission()` opens the default microphone briefly to let
the browser prompt, then stops that temporary stream. It does not change the
selected microphone or start a call. A refusal is mapped with the SDK's error
codes and carries recovery guidance:

| Situation | Error code | `recovery.reason` |
| --- | --- | --- |
| The user or browser blocked the microphone | `31401` `MicrophonePermissionDenied` | `permission-denied` |
| The microphone is missing, busy or does not meet constraints | `31402` `MicrophoneAcquisitionFailed` | `acquisition-failed` |
| The browser cannot query permission state | — | `permission-query-unsupported` |
| The browser lacks the feature | — | `unsupported` |

Recovery steps cover allowing the microphone in browser site settings, granting
it in an embedded WebView/app shell, serving over HTTPS or localhost, checking
the device and closing other applications that hold it. Error and recovery
objects carry no device identifiers or raw browser identifiers.

If a selected microphone was lost, the helper already falls back to the default
or first microphone. If a selection failed and the user has since allowed the
microphone, call `setInputDevice()` again, or `requestMicrophonePermission()`
first to confirm the state.

## Diagnostics and self-tests

`runDiagnostics()` collects capabilities, permission state, identifier-free
device labels and mute state. It does not prompt or play anything unless you
ask it to run a self-test.

`runDiagnostics()` also accepts `deviceId` (microphone self-test), `outputDeviceId`
(speaker self-test) and `soundUrl` (a custom output test tone).

```ts
const report = await device.audio!.runDiagnostics({
  testInput: true,   // measures the microphone for one second; may prompt
  testOutput: true,  // plays a short tone on the selected/default output
  durationMs: 800,
});

if (report.inputTest?.status === 'completed' && !report.inputTest.detected) {
  console.warn('No microphone signal was detected');
}
if (report.outputTest?.status === 'unsupported') {
  console.warn('This browser cannot select or play to the chosen output');
}
```

### Report shape

| Field | Meaning |
| --- | --- |
| `timestamp` | When the report was made |
| `capabilities` | Explicit `'supported'` / `'unsupported'` flags for the browser |
| `permission` | `status`, `state` and recovery guidance, read without prompting unless the input test ran |
| `devices` | Microphones, speakers, selected input and selected speakers with labels only |
| `muted` | Whether the active call is muted |
| `inputTest` | Present when `testInput: true`: levels, `detected`, permission and recovery |
| `outputTest` | Present when `testOutput: true`: `device` (`default` or `selected`), status and diagnostics |

### Microphone test

`testMicrophone()` uses the same volume meter as call input volume, on the
0.0–1.0 scale. With a selected microphone it measures the held stream without
stopping it. Otherwise it opens a temporary microphone (or the `deviceId`
asked for), measures it, and stops it again.

```ts
const result = await device.audio!.testMicrophone({ durationMs: 1000 });
// status: 'completed' | 'failed' | 'unsupported'
// levels: { average, peak, samples }, detected: peak >= 0.02
```

- `status: 'unsupported'` when the browser lacks `getUserMedia` or Web Audio,
  or cannot open an audio meter. No microphone is requested in that case.
- `status: 'failed'` when permission was denied (`31401`) or acquisition failed
  (`31402`), with the error and recovery guidance.
- `status: 'completed'` with measured levels. Silence is valid input: a muted
  or quiet microphone completes with `detected: false`.

### Output test

`testOutput()` plays a built-in tone (a `data:` URL, no network) through the
selected speaker, or the default output when no speaker is selected. Pass
`soundUrl` for a custom sound, or `deviceId` for a specific speaker.

- With a selected or specified speaker, the tone is routed with `setSinkId()`.
  If the browser does not support output selection, the result is
  `status: 'unsupported'` and nothing is played on the wrong device.
- With no selected speaker, the default output is tested directly and the
  result has `device: 'default'`.
- A playback or loading failure has `status: 'failed'` and a generic
  `MediaConnectionFailed` (`53405`) error with the browser's error kept as
  `originalError`, never a device identifier in the message.

`speakerDevices.test()` and `ringtoneDevices.test()` remain available for
testing every chosen output in one call; they need
`isOutputSelectionSupported`.

## Capabilities

`device.audio.capabilities` reports each browser feature as an explicit state:

```ts
const {
  getUserMedia,
  getDisplayMedia,
  enumerateDevices,
  deviceChange,
  outputSelection,
  outputPlayback,
  audioContext,
  inputVolume,
  permissionQuery,
  mediaSession,
  microphoneActivity,
  bluetoothHeadsetControl,
} = device.audio!.capabilities;
```

| Capability | What it detects | When it is unsupported |
| --- | --- | --- |
| `getUserMedia` | `MediaDevices.getUserMedia` | The browser or WebView has no microphone capture |
| `getDisplayMedia` | `MediaDevices.getDisplayMedia` | Reported for diagnostics only; in-call screen sharing is unsupported and never requests display capture |
| `enumerateDevices` | `MediaDevices.enumerateDevices` | The browser cannot list devices |
| `deviceChange` | `MediaDevices.addEventListener` | The browser gives no plug/unplug event |
| `outputSelection` | `HTMLMediaElement.setSinkId` on the runtime | Choosing speakers is unsupported; calls play on the default output |
| `outputPlayback` | An `Audio` element constructor | A test tone cannot be played |
| `audioContext` | `AudioContext` | Web Audio is absent |
| `inputVolume` | The SDK's volume meter (`AudioContext`) | Input levels and the microphone test cannot run |
| `permissionQuery` | `navigator.permissions.query` | Permission state is `unknown`; request access instead |
| `mediaSession` | `navigator.mediaSession.setActionHandler` | Hardware/system media controls are unavailable |
| `microphoneActivity` | `navigator.mediaSession.setMicrophoneActive` | The system microphone indicator is not updated on mute |
| `bluetoothHeadsetControl` | Browser headset call-button/HFP API | Unsupported in all current browsers |

Runtime detection is the source of truth: the same browser family can differ
by version, WebView or app shell. Supported runtimes are listed in
[runtime-support.md](runtime-support.md).

## Hardware controls and Bluetooth

Bluetooth headsets work as ordinary system audio devices: the browser lists
them in `availableInputDevices` and `availableOutputDevices`, and the OS routes
audio when they are selected or when they are the system default. Browsers
expose no API for Bluetooth headset call buttons or HFP call state, so
`bluetoothHeadsetControl` is always `'unsupported'`; the SDK does not emulate
key presses.

Where the browser exposes `navigator.mediaSession`, the SDK can pass mute and
hang-up requests from system or headset media controls to your application,
and can show the call's mute state in the system microphone indicator:

```ts
const audio = device.audio!;
const registration = audio.hardwareControls.setHandlers({
  onToggleMute: (muted) => {
    const call = device.calls.find((each) => each.status() !== 'closed');
    call?.mute(muted);
  },
  onHangUp: () => device.disconnectAll(),
});

registration.status; // 'supported' | 'unsupported'
registration.mediaSession; // 'supported' | 'unsupported'
registration.actions; // registered actions, e.g. ['togglemicrophone', 'hangup']
registration.unsupported; // actions the browser refused; nothing is faked for them
audio.hardwareControls.isMuted; // last reported call mute state
audio.hardwareControls.setMuted(true); // syncs the system microphone indicator
```

Registering is opt-in, so the SDK does not overwrite handlers your application
sets on the media session. Call `audio.hardwareControls.clear()` when the call
UI goes away. `audio.hardwareControls.capabilities` reports the same three
hardware flags as `device.audio.capabilities`.

### Mute synchronization

`call.mute()` remains the only way to mute a call. The SDK keeps the audio
state in step:

- `device.audio.muted` reflects whether any call of the device is muted.
- Changing the microphone while muted keeps the call's sent track muted.
- When Media Session supports `setMicrophoneActive()`, the system's microphone
  activity indicator follows `call.mute()` (`active = !muted`).
- When no muted call remains, the audio helper returns to unmuted for the next call.

A hardware `onToggleMute` callback receives the requested muted state; apply
it with `call.mute(muted)` so the audio state and the system indicator stay in
sync.

## Browser differences at a glance

| Area | Chromium (Chrome, Edge, WebView, Electron) | Firefox | Safari / iOS WebKit |
| --- | --- | --- | --- |
| Input/output selection | Supported where the runtime exposes `setSinkId`; detected at runtime | `setSinkId` on releases that have it; otherwise reports unsupported | `setSinkId` on releases that have it; otherwise reports unsupported |
| Permission query | Supported (`microphone`) | Supported | Often unsupported; state is `unknown`, `requestMicrophonePermission()` still works from a gesture |
| Output test on default output | Supported | Supported | Supported, subject to the page's autoplay rule |
| Output test on selected speaker | Needs `setSinkId`; otherwise `unsupported` | Needs `setSinkId`; otherwise `unsupported` | Needs `setSinkId`; otherwise `unsupported` |
| Input level test | Supported with Web Audio | Supported with Web Audio | Supported with Web Audio |
| Hardware controls | Media Session actions where the runtime accepts them; microphone activity where available | Browser-dependent, detected at runtime | Browser-dependent, detected at runtime |
| Bluetooth headset audio | Through OS device selection | Through OS device selection | Through OS device selection |
| Bluetooth headset call buttons | Unsupported | Unsupported | Unsupported |

A browser may also refuse audio playback before the first click or key press.
Show a test control in a user gesture, and treat `status: 'failed'` with a
`MediaConnectionFailed` error as playback needing attention rather than as a
device routing problem.
