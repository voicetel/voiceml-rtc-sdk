# 📹 Camera video and in-call messages (HTML + ES module)

One HTML page and one ES module ([`main.js`](main.js)) that use the SDK to:

- report what this browser can do: camera selection, camera video and screen sharing, each with its reason when it is unsupported
- list the cameras and choose one
- start and stop the camera on an open call
- show the local and the remote picture
- send a JSON message inside the call, and list the messages sent and received
- say in words why a camera or a message was refused, while the audio call goes on

[Vite](https://vite.dev) serves the page and resolves the package import. It has no framework. Two small modules hold the logic that needs no browser, with their tests beside them: [`messages.js`](messages.js) and [`video-status.js`](video-status.js). Token renewal is the one of [`browser-quickstart`](../browser-quickstart).

## Two kinds of call

The page offers both, because each carries something the other does not:

| Call | Camera video | In-call messages |
| --- | --- | --- |
| **Through the TwiML application** | Only if what answers the call negotiates video | Yes |
| **Direct to a client** (`direct: true`) | Yes, when the other client accepts it | No: the call has no `CallSid`, and `sendMessage()` throws |

A direct call rings `client:bob` without running the application. The access token must grant it with `grants.voice.outgoing.direct: true`; the platform refuses the call otherwise. The [token server](../token-server) does not add that grant. To try a direct call, add it in your copy of `token.mjs`, where the outgoing grant is made:

```js
voice.outgoing = { application_sid: outgoingApplicationSid, direct: true };
```

## Run it

1. Start the [token server](../token-server) on port 3000, with `VOICEML_TWIML_APP_SID` set: placing a call needs it.
2. Build the SDK once at the repository root (`npm ci && npm run build`), then install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5178 in two tabs. Register one as `alice` and the other as `bob`.
4. As `alice`, call `client:bob`, and accept the call as `bob`.
5. For video, choose **Direct to a client** before calling, then click **Start camera** on either side.
6. For messages, choose **Through the TwiML application**, then edit the JSON and click **Send**.

Browsers only allow the microphone and camera on `https://` pages and on `localhost`.

## What you should see

- After **Register**, the list under the device says `Camera selection: supported`, `Camera video in a call: supported` and `Screen sharing in a call: unsupported`, with the reason.
- The call starts with audio only, and both pictures are dark. **Start camera** asks for permission, then shows your picture under **You**, and the other tab says `Far end: sending video`.
- **Stop camera** releases the camera. The call goes on.
- A message is listed as `sending`, then as `sent` once the platform accepted it. A message that arrives is listed as `received`.
- Refuse the camera permission, and the page says `Camera: denied` with the reason. The audio is unchanged.

## The code in brief

```js
for (const element of [localVideo, remoteVideo]) element.muted = true; // the SDK plays the audio

call.on('accept', async () => {
  // Attached once: the far end's video is added to this same stream.
  remoteVideo.srcObject = call.getRemoteStream() ?? null;

  const result = await device.meeting.startVideo(call);
  if (result.status === 'supported') localVideo.srcObject = call.getLocalStream() ?? null;
  else console.warn(result.status, result.reason);
});

call.on('messageSent', (message) => console.log('sent', message.content));
call.on('messageReceived', (message) => console.log('received', message.content));
call.on('error', (error) => console.error(error.code, error.message));
call.sendMessage({ content: { text: 'hello' }, messageType: 'user-defined-message' });
```

## Limits

- **The far end must negotiate video too.** `supported` describes this browser and the SDK, not the destination. A far end that refuses the video leaves the audio call as it was, and `startVideo()` reports `failed`. Test the destination you intend to use.
- **Screen sharing on a call is unsupported.** `device.meeting.startScreenShare()` reports so and asks for nothing. For screen sharing or a room of several people, use [`Meeting`](../../docs/meetings.md).
- The camera starts only on an open call. Choosing another camera does not change one that is already on: stop and start it.
- Keep both video elements muted, or the call's audio plays twice, and `playsinline`, or iOS opens them full screen.
- While a call is on hold its camera sends nothing.
- In-call messages are JSON application data inside a call. They are not SMS: see [Text messages](../../docs/messaging.md) for those. `messageSent` means the platform accepted the message, not that somebody read it.
- A message that could not be sent raises the call's `error` event, which does not name the message: its line stays at `sending`.

More in [Meeting media](../../docs/meeting-media.md) and in the snippets of [Camera video and in-call messaging](../media-and-messaging.md).

## Use it outside this repository

The `package.json` here points at the SDK in this checkout (`file:../..`) so the example always builds against the current source. In your own project, install the published package instead, and copy `token-refresh.js` from `browser-quickstart`:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
