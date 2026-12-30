# 💡 Busy lamps, voicemail waiting and presence

One HTML page and one ES module ([`main.js`](main.js)) that show the state of other people and of a mailbox without a call:

- a lamp for each watched extension with `device.blf`: idle, ringing, busy or unknown, and the state of its subscription
- the voicemail indicator with `device.voicemail`: messages waiting or not, with new and old counts when the platform gives them
- the status and note other users publish, with `device.presence`
- a picker that publishes and removes the signed-in user's own status
- a capability check for each panel: one that is not supported shows the reason in place of its controls
- every refusal and failure in words, in the panel or in the log at the bottom

[`words.js`](words.js) turns the SDK's values into the text on the page, and [`words.test.mjs`](words.test.mjs) tests it. [Busy lamps, voicemail waiting and presence](../../docs/presence.md) is the guide to all three controls.

## Run it

1. Start the [token server](../token-server) on port 3000.
2. Install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5175 and click **Register**. The dev server forwards `/api` to the token server.
4. Open a second tab and register it as `bob`.

## What you should see

- **Lamps.** Watch `1001, 1002`, or any extensions of your account. Each line starts as `unknown`, becomes `idle` once the platform answers, and then follows the calls of that extension.
- **Voicemail.** Click **Watch**. The page says whether messages wait for the identity you registered, and how many when the platform counts them.
- **Presence.** Watch `bob` in the first tab. That line is `unknown` until the second tab publishes a status; then the status and the note appear. **Remove** in the second tab makes it `unknown` again.
- **A refusal.** Set **Most subscriptions** to 1 before you register, then watch two extensions. The log shows `refused` with the reason, and nothing is added. An address the platform does not let you watch is added and then shown as refused, with a button to try again.

## The code in brief

```js
import { Device } from '@voicetel.com/voiceml-rtc';

const device = new Device(token);
device.on('error', (error) => console.error(error.code, error.message));
await device.register();

if (device.blf.capabilities().status === 'supported') {
  device.blf.on('line', ({ target, state, subscription }) => console.log(target, state, subscription));
  const result = await device.blf.watch(['1001', '1002']);
  if (result.status !== 'ok') console.warn(result.status, result.reason);
}

device.voicemail.on('change', ({ waiting, newMessages }) => console.log(waiting, newMessages));
await device.voicemail.watch();

device.presence.on('entry', ({ target, status, note }) => console.log(target, status, note));
await device.presence.watch(['bob']);
await device.presence.publish({ status: 'busy', note: 'In a workshop' });
```

## Limits

- **Presence shows only what clients publish.** The platform does not derive online or offline from registration. A user whose application never publishes is `unknown`, also while their phone is registered and rings.
- **A published status does not change how calls are delivered.** A user who published `dnd` still gets calls.
- **One subscription for each watched address and control.** There are no lists: 30 lamps are 30 subscriptions. `maxSubscriptions` caps lamps, voicemail and presence together, at 50 unless you say otherwise. Over it, `watch()` is `refused` and nothing is added.
- The platform has limits of its own, for each user at one network address: 150 requests in 10 seconds and 200 new subscriptions in an hour. Over them it refuses, and a refused watch is not asked for again by itself. Watch what is on the screen, not a whole directory.
- Targets are extensions or user names in the device's own domain. Write `bob`, not `client:bob`.
- While the connection is down, lamps and entries keep their last state, so they can be out of date. The page says so under the device state.
- If the page closes before the removal of a published status is sent, the status stays until it expires, up to an hour.
- Notes and names are written by somebody else. The page puts them in with `textContent`, never as HTML.

## Use it outside this repository

The `package.json` here points at the SDK in this checkout (`file:../..`) so the example always builds against the current source. In your own project, install the published package instead:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```

`token-refresh.js` comes from the [browser quickstart](../browser-quickstart): copy it along with this page.
