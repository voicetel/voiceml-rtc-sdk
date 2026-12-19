# 🛰️ Cloudflare Realtime TURN for networks that block UDP

By default the call audio goes over UDP, straight to VoiceML's media servers. On a network that blocks UDP (some corporate, hotel and mobile networks), a call connects but nobody hears anything. That needs a TURN relay, and **VoiceML hosts no TURN server**. We recommend [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/). It relays over UDP and TCP/TLS on ports 3478, 5349, 443 and 80, so it gets through most firewalls.

> **Not validated live yet.** Calls relayed through Cloudflare TURN to the VoiceML media servers have not been checked end to end yet. Test from your users' networks before relying on it. The **Check the relay** button and the **Relay only** option below are made for that.

## How it fits together

```
browser ──GET /api/voiceml/token──▶ your server ──POST generate-ice-servers──▶ Cloudflare
        ◀── { token, iceServers } ──             ◀── 201 { iceServers: [...] } ──
browser: new Device(token, { sip: { iceServers } })
```

1. **Your server** mints the VoiceML access token. When `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` are set, it also fetches TURN credentials for the user and returns both. See [`../token-server/turn.mjs`](../token-server/turn.mjs).
2. **The browser** passes `iceServers` to the Device as they are. See [`main.js`](main.js).

## Set up Cloudflare TURN

1. **Create a TURN key once.** Use the Cloudflare dashboard (**Realtime > TURN Server**), or run:

   ```bash
   npx cf realtime turn keys create --name production
   ```

   It returns a `uid` (your `TURN_KEY_ID`) and a secret starting with `k1` (your `TURN_KEY_API_TOKEN`). **Both stay on your server.** Never send them to a browser.
2. **Add them to the token server's `.env`** (see [`../token-server/.env.example`](../token-server/.env.example)):

   ```bash
   TURN_KEY_ID=your_turn_key_id
   TURN_KEY_API_TOKEN=your_turn_key_api_token
   TURN_TTL_SECONDS=86400
   ```

3. For each user, the server calls:

   ```http
   POST https://rtc.live.cloudflare.com/v1/turn/keys/$TURN_KEY_ID/credentials/generate-ice-servers
   Authorization: Bearer $TURN_KEY_API_TOKEN
   Content-Type: application/json

   {"ttl": 86400}
   ```

   It answers `201` with `{ "iceServers": [...] }`, a STUN entry and `turn:`/`turns:` entries, ready for `RTCPeerConnection`. Treat the `username` as opaque. `ttl` runs from 60 to 172800 seconds. Don't use the older `credentials/generate` endpoint: it returns a single object, not the array.

**Only issue TURN credentials to authenticated users.** Whoever holds them can relay traffic on your Cloudflare account until they expire. The example token server gives them to anyone, which is only fine on your own machine.

## Use them in the SDK

```js
const { token, iceServers } = await fetch('/api/voiceml/token').then((r) => r.json());

// Every call's ICE servers. sip.iceServers is fixed when the Device is created.
const device = new Device(token, { sip: { iceServers } });
```

**Refreshing.** `updateOptions()` can't replace `sip.iceServers`. A call's `rtcConfiguration`, given to `connect()` or `accept()`, is merged over the device's configuration, so each new call can take the newest credentials. This example fetches the token and the TURN credentials together on `tokenWillExpire` and keeps the newest:

```js
device.on('tokenWillExpire', async () => {
  const fresh = await fetch('/api/voiceml/token').then((r) => r.json());
  device.updateToken(fresh.token);
  iceServers = fresh.iceServers;
});

const call = await device.connect({ params: { To: '+12025550123' }, rtcConfiguration: { iceServers } });
incomingCall.accept({ rtcConfiguration: { iceServers } });
```

A call keeps the credentials it started with for its whole life, ICE restarts included. **Set `TURN_TTL_SECONDS` longer than your longest call.** The default, 24 hours, does that.

**Forcing the relay for a test.** With `iceTransportPolicy: 'relay'` a call uses relay candidates only, so it has audio only if TURN works:

```js
await device.connect({ params: { To: '+12025550123' }, rtcConfiguration: { iceServers, iceTransportPolicy: 'relay' } });
```

Leave this off in production: a direct path is better whenever one exists.

**Checking the credentials without a call**, as the **Check the relay** button does:

```js
const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
pc.onicecandidate = ({ candidate }) => {
  if (candidate?.type === 'relay') console.log('TURN works', candidate.protocol, candidate.address);
};
pc.createDataChannel('check');
await pc.setLocalDescription(await pc.createOffer());
```

## Run it

1. Start the [token server](../token-server) with the TURN settings in its `.env`.
2. Install and start this page:

   ```bash
   npm install
   npm run dev
   ```

3. Open http://localhost:5173, click **Register**, then **Check the relay**. For a call that can only use the relay, tick **Relay only** before calling or answering.

## Use it outside this repository

`package.json` points at the SDK in this checkout (`file:../..`). In your own project:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
