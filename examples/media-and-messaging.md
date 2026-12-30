# Camera video and in-call messaging

Focused examples for an existing `Device` and an open `Call`. See the
[browser quickstart](browser-quickstart) for creating the device, placing or
accepting a call, and obtaining `device` and `call`.

## Camera video

The call starts audio-only. Start the camera after the call is open, and keep
both video elements muted: the SDK already plays remote call audio, so an
unmuted remote `<video>` would play it a second time.

```html
<video id="local-video" autoplay muted playsinline></video>
<video id="remote-video" autoplay muted playsinline></video>
<button id="start-video">Start camera</button>
<button id="stop-video" disabled>Stop camera</button>
```

```ts
const localVideo = document.querySelector<HTMLVideoElement>('#local-video')!;
const remoteVideo = document.querySelector<HTMLVideoElement>('#remote-video')!;
const startButton = document.querySelector<HTMLButtonElement>('#start-video')!;
const stopButton = document.querySelector<HTMLButtonElement>('#stop-video')!;

// This MediaStream remains live as the remote peer adds audio or video tracks.
remoteVideo.srcObject = call.getRemoteStream() ?? null;
await remoteVideo.play().catch(() => undefined);

startButton.addEventListener('click', async () => {
  startButton.disabled = true;
  const result = await device.meeting.startVideo(call);

  if (result.status === 'supported') {
    localVideo.srcObject = call.getLocalStream() ?? null;
    await localVideo.play().catch(() => undefined);
    stopButton.disabled = false;
  } else {
    // denied, failed or unsupported: the audio call remains unchanged.
    console.warn(result.reason, result.originalError);
    startButton.disabled = call.status() === 'closed';
  }
});

stopButton.addEventListener('click', async () => {
  stopButton.disabled = true;
  await device.meeting.stopVideo(call);
  localVideo.srcObject = null;
  startButton.disabled = call.status() === 'closed';
});

call.on('disconnect', () => {
  // The SDK has already stopped any camera track it acquired.
  localVideo.srcObject = null;
  remoteVideo.srcObject = null;
  startButton.disabled = true;
  stopButton.disabled = true;
});
```

To choose a camera first, use `device.meeting.selectCamera(deviceId)`. Without
a selection, `startVideo()` uses the browser's default camera. Check
`device.meeting.capabilities().video` before presenting the control, and test
that the deployed remote peer accepts video.

The complete ownership, permission, recovery and browser guidance is in
[Meeting media](../docs/meeting-media.md).

## In-call application messages

`call.sendMessage()` exchanges JSON application data **inside an existing SIP
call**. Attach listeners as soon as the application has the `Call`, before
sending. This is not SMS and does not send texts outside a call. A direct call
(`direct: true`) has no CallSid and cannot carry these messages:
`call.sendMessage()` throws `InvalidStateError`.

```html
<form id="message-form">
  <input id="message-text" autocomplete="off" placeholder="Message on this call" />
  <button type="submit">Send</button>
</form>
<ul id="message-log"></ul>
```

```ts
import type { CallMessage } from '@voicetel.com/voiceml-rtc';

const form = document.querySelector<HTMLFormElement>('#message-form')!;
const text = document.querySelector<HTMLInputElement>('#message-text')!;
const log = document.querySelector<HTMLUListElement>('#message-log')!;

function appendMessage(direction: 'received' | 'sent', message: CallMessage): void {
  const item = document.createElement('li');
  item.dataset.direction = direction;
  item.dataset.voiceEventSid = message.voiceEventSid ?? '';
  item.textContent = `${direction}: ${JSON.stringify(message.content)}`;
  log.append(item);
}

call.on('messageReceived', (message) => {
  appendMessage('received', message);
});

call.on('messageSent', (message) => {
  // The platform accepted the message. Its SID is the one returned below.
  appendMessage('sent', message);
});

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (call.status() === 'closed' || text.value === '') return;

  // Returned synchronously; delivery is reported separately by messageSent.
  const voiceEventSid = call.sendMessage({
    content: { text: text.value },
    messageType: 'user-defined-message',
  });
  console.debug(`Queued call message ${voiceEventSid}`);
  text.value = '';
});
```

A message sent while the call rings is queued and sent after acceptance. A
closed call, an empty `messageType`, or a call without a `CallSid` makes
`sendMessage()` throw synchronously. Transport failures raise the call's
`error` event; `sendMessage()` does not return a promise to await. The event
envelope is JSON on the wire, and an omitted `contentType` defaults to
`application/json` only on the wire.

For the signalling details, see [SIP transport](../docs/sip-transport.md).
