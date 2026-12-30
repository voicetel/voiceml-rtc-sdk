# 👥 Meeting room (HTML + ES module)

One HTML page and one ES module ([`main.js`](main.js)) that use the SDK's `Meeting` client to:

- preview the camera, see the microphone level and choose devices before joining
- join with the preview's own tracks, so the browser asks for permission once
- show a tile for every remote camera and shared screen, while the session plays the remote audio
- turn the microphone, camera and screen share on and off, with the result of each in words
- chat, raise a hand, and show the lobby and the room's notices
- record the meeting to a local file, or say why this browser cannot
- say in words how the connection stands: joining, reconnecting, removed, ended, or `not_configured` when the account has no media service keys

The page makes no capture call and no peer connection of its own. The wording is in [`words.js`](words.js) and the file writing in [`recording-file.js`](recording-file.js), each with its test beside it.

## What it needs

**A meeting service that serves `voiceml-meeting/v1`, and a participant token for one of its rooms.** The service is the VoiceML dashboard, and its join page issues the token after it has checked access to the room. A participant token is not a VoiceML access token, so this example does not use the [token server](../token-server).

Without a service the page still shows the preview, the level and the devices, but it cannot join. The repository's browser check runs the same `Meeting` client against a fake service. No command starts that fake on its own: from the repository root, this starts it, runs the check in headless browsers and stops it again:

```bash
npm run test:meeting-browser
```

## Run it

1. Install and start this page, with the base URL of your meeting service:

   ```bash
   npm install
   MEETING_SERVICE_URL=https://meetings.example.com npm run dev
   ```

2. Open http://localhost:5179. Click **Start microphone** and **Start camera**, and allow both.
3. Leave the service URL as it is, paste a participant token and click **Join**.
4. To see a remote tile, join from a second tab with a second participant's token.

With `MEETING_SERVICE_URL` set, the dev server forwards `/meet/v1` to the service, so the page and the service share one origin. Without it, type the service's URL into the page; the service must then accept requests from the page's origin (CORS).

The token stays in the page's memory: it is not stored or logged, and the field is emptied after joining.

Browsers only allow the microphone and camera on `https://` pages and on `localhost`.

## What you should see

- The level moves when you speak, and your camera appears under **Devices**. A refused permission reads `Camera: permission denied`, with the reason.
- After **Join**, the state reads `In the meeting` and the browser does not ask again.
- A tile appears for each remote camera or shared screen, and goes when it stops.
- A chat message appears when the service sends it back, your own included.
- If the event connection drops, the state reads `Reconnecting…` and the controls wait until it is back.
- **Start recording** asks for a file where the browser has a file picker, and writes to it as it records. Elsewhere the file is downloaded when the recording stops. Leaving the meeting also finishes the file.

## The code in brief

```js
import { Meeting } from '@voicetel.com/voiceml-rtc';

const preview = Meeting.createPreview();
await preview.startMicrophone();
await preview.startCamera();

const session = await Meeting.connect({ url, token, preview });
session.on('error', (error) => console.error(error.code, error.message));
session.on('trackSubscribed', (track) => {
  if (track.kind === 'video') addTile(track.stream);
});

const camera = await session.stopVideo();
if (camera.status !== 'ok') console.warn(camera.status, camera.reason);
await session.leave();
```

## Limits

- Safari and mobile browsers are not verified for meetings. Test them on real devices first.
- Media goes directly between the browser and the account's own media service. VoiceML hosts no media server or relay, so crossing a restrictive network depends on that service.
- The lobby list goes to hosts only, and the SDK has no host methods: admitting, muting others and ending the meeting belong to the dashboard.
- Chat messages have 1 to 2000 characters and are not stored after the meeting.
- The SDK gives the page a picture of your own camera only through the preview. A camera started or changed after joining is sent to the others but not shown to you.
- Choosing a speaker needs a browser with `setSinkId`.
- A recording mixes your microphone with the audio you receive, and shows one 640x360 picture: a screen shared by someone else, or the active speaker's camera. Your own camera and screen are not in it. It needs at least one audio source: with your microphone never started and no one else's received, Chromium delivers no recording, and the page says so. A hidden tab may freeze the picture while the audio continues.
- The recording stays on this computer and the page does not tell the others about it. Get everyone's consent first.

See [Meetings](../../docs/meetings.md) for the whole interface.

## Use it outside this repository

The `package.json` here points at the SDK in this checkout (`file:../..`) so the example always builds against the current source. In your own project, install the published package instead:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
