# 🎧 Preflight and audio

One HTML page and one ES module ([`main.js`](main.js)) that check a user's setup before a call and ask about it afterwards:

- run a preflight test with `Device.runPreflight(token)`: its status and samples as they happen, then the report with timings, ICE, statistics and warnings, and a button that stops it
- read the microphone permission, and ask for it from a click, with the steps to recover from a refusal
- list microphones and speakers by label, and choose one of each where the browser supports it
- test the microphone with a level meter, and the speaker with a tone
- run `device.audio.runDiagnostics()` and show its report as a table
- place a call, and send `call.postFeedback(score, issue)` from a form after it ends

Anything the browser or the platform refuses is shown in words: `unsupported`, `denied` and `failed` each come with the reason the SDK gives.

## Run it

1. Start the [token server](../token-server) on port 3000, with `VOICEML_TWIML_APP_SID` set. The preflight test and the call are both answered by the TwiML application it names.
2. Install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5177. The dev server forwards `/api` to the token server.

Browsers only allow the microphone on `https://` pages and on `localhost`.

The preflight call carries no parameters, so the application gets no `To` from it. Have its Voice URL answer such a request with something that lasts about 20 seconds and makes a sound, rather than a `<Dial>`.

## What you should see

1. **Start test**: the status goes from `connecting` to `connected`, a sample line changes every second, and after 20 seconds the status is `completed` and the report appears. With **Stop test** the status is `failed` and there is no report.
2. **Set up audio**, then **Ask for access**: the browser asks for the microphone, and the lists fill with device names.
3. **Test microphone**: speak for three seconds. The result gives the average and peak level, and says whether any sound was detected.
4. **Play test tone**: a short tone on the chosen speaker.
5. **Run diagnostics**: a table of permission, devices and browser capabilities, with the two tests when their boxes are ticked.
6. **Call** `+12025550123`, `client:bob` or an extension such as `1001`, then hang up: the feedback form appears.

## The code in brief

```js
import { Device } from '@voicetel.com/voiceml-rtc';

const test = Device.runPreflight(token, { fakeMicInput: true });
test.on('sample', (sample) => console.log(sample.mos, sample.jitter, sample.rtt));
test.on('completed', (report) => console.log(report.callQuality, report.networkTiming));
test.on('failed', (error) => console.error(error.code, error.message));

const device = new Device(token);
device.on('error', (error) => console.error(error.code, error.message));
const permission = await device.audio?.requestMicrophonePermission(); // from a click
const microphone = await device.audio?.testMicrophone({ durationMs: 3000 });
const report = await device.audio?.runDiagnostics();

const call = await device.connect({ params: { To: '+12025550123' } });
call.on('disconnect', () => call.postFeedback(4, 'echo'));
```

[`describe.js`](describe.js) puts results into sentences and [`report-rows.js`](report-rows.js) turns the reports into table rows. Both are plain functions, tested by the `*.test.mjs` files beside them.

## Limits

**Preflight test**

- It places a real call to the token's application, and that call takes its normal course.
- With the test tone (`fakeMicInput`) no microphone is opened and the test ends itself after 20 seconds. With the real microphone it lasts until the application hangs up or you stop it.
- A stopped test ends as `failed` with code `31008` and has no report.
- A test call that is declined or not answered still ends as `completed`, with an empty report. Look for a `callSid`, as this page does, before you call the network good.
- It makes a device of its own, so it uses the browser's default microphone and not the one chosen on this page.
- VoiceML hosts no TURN server. This page passes on the servers the token server returns; see [`../cloudflare-turn`](../cloudflare-turn) to set them up.

**Audio**

- A browser hides device names until the page may use the microphone. Chromium lists no usable device at all before that.
- Choosing a speaker needs `setSinkId()`. Without it the page says so, and sound plays on the default output.
- Some browsers, often Safari, do not report the permission state. Asking for access still works.
- The meter moves during the test only when a microphone is chosen in the list. With the browser default the level is shown at the end.
- A silent or muted microphone completes its test with nothing detected; that is not a failure.
- A completed tone test means the browser played it. Only the user knows whether it was heard.
- A chosen microphone stays open until you choose **Browser default** or sign out. It can't be set back to the default during a call.
- No browser exposes the call buttons of Bluetooth headsets, so `bluetoothHeadsetControl` is always `unsupported`.

**Feedback**

- The score is 1 to 5 and the issue is optional. Without a score, `postFeedback()` records that the user gave none.
- Send it before the device is destroyed. Its promise resolves even when the platform could not be reached, so the page can't confirm delivery.

## Use it outside this repository

The `package.json` here points at the SDK in this checkout (`file:../..`) so the example always builds against the current source. In your own project, install the published package instead:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```

Token renewal comes from [`../browser-quickstart/token-refresh.js`](../browser-quickstart/token-refresh.js): copy that file too.
