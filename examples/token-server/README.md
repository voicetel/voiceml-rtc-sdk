# 🔑 Token server (Node)

A dependency-free Node server that mints short-lived VoiceML access tokens. Every browser example in this folder fetches its token from it.

The browser never holds a SIP password or a key secret. Your backend signs a token with a **signing key** and hands only the token to the client, which passes it to `new Device(token)`.

## What it does

`GET /api/token?identity=alice` answers (the legacy `/api/voiceml/token` path is an alias):

```json
{ "identity": "alice", "token": "eyJhbGciOiJIUzI1NiIs…", "expiresAt": "2026-12-19T13:00:00.000Z" }
```

[`token.mjs`](token.mjs) builds the token in VoiceML's Twilio-compatible access-token format:

| Part | Value |
| --- | --- |
| Header | `{ "alg": "HS256", "typ": "JWT", "cty": "twilio-fpa;v=1" }` |
| `iss` | The signing key SID (`SK…`) |
| `sub` | The account SID (`AC…`) |
| `iat`, `exp` | Issued and expiry times in seconds; at most 24 hours apart |
| `jti` | `SK…-<random>`, unique per token |
| `grants.identity` | Who the device registers as: 1 to 121 ASCII letters, digits or underscores. Calls to `client:alice` ring it |
| `grants.voice.incoming.allow` | `true`: the device may receive calls |
| `grants.voice.outgoing.application_sid` | Optional. The TwiML application (`AP…`) whose Voice URL answers the device's outgoing calls. The `params` of `device.connect({ params })` reach it as request parameters |
| `grants.voice.outgoing.direct` | Optional, off by default. `true`: the device may also call a client of the account directly, with `device.connect({ params, direct: true })`. No application runs for such a call |

The token is signed with HMAC-SHA256 using the signing key's secret. A library that mints access tokens of this shape produces the same result, if you already have one.

## Optional: TURN credentials

Set `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` and the answer also carries `iceServers`: Cloudflare Realtime TURN credentials for this user, fetched by [`turn.mjs`](turn.mjs), for networks that block UDP. VoiceML hosts no TURN server. If Cloudflare can't be reached, the token is still returned without them. See [`../cloudflare-turn`](../cloudflare-turn) for the setup and the browser side.

## Setup

1. **Get the account SID** from your VoiceML account.
2. **Create a signing key.** It is an API key resource of the account, separate from the account API key you use for REST calls. Create one with the REST API, and store the `secret` it returns: it is shown only once.

   ```bash
   curl -X POST "https://voiceml.voicetel.com/2010-04-01/Accounts/$VOICEML_ACCOUNT_SID/Keys.json" \
     -u "$VOICEML_ACCOUNT_SID:$VOICEML_API_KEY" \
     --data-urlencode "FriendlyName=browser tokens"
   ```

   The answer's `sid` (`SK…`) is `VOICEML_SIGNING_KEY_SID`, and its `secret` is `VOICEML_SIGNING_KEY_SECRET`.
3. **Optional: for outgoing calls**, create a TwiML application whose Voice URL returns the TwiML for the call (for example a `<Dial>` to the `To` parameter), and set its SID as `VOICEML_TWIML_APP_SID`. Without it, devices can register and receive calls but not place them. Set `VOICEML_ALLOW_DIRECT_CALLS=true` as well to let them call each other [directly](../call-video-and-messages), without the application. It applies to every token this server issues, so leave it off unless you want that.
4. **Configure and run:**

   ```bash
   cp .env.example .env    # then fill it in
   npm start
   ```

   `npm start` runs `node --env-file=.env server.mjs`, so Node 20.19 or later is all it needs.

## Test

```bash
npm test
```

The tests use made-up credentials. They check the header, claims and signature, that the SDK's own `decodeToken` reads the identity and expiry, and the Cloudflare TURN request against a fake `fetch`, and that the server listens on this machine alone unless `HOST` is set, and that its tokens allow direct calls only when the setting is on.

## Before production

- **Authenticate first.** This server gives a token to anyone, for any identity they ask for. It listens on `127.0.0.1` only by default, so it is not reachable from your network; set `HOST` only behind an authenticated reverse proxy, or briefly on a network you trust, to try an example on a phone. A real endpoint checks who the user is (session, login) and sets the identity itself.
- **Keep the secret on the server.** Load it from your secret store, never ship it to a client, and rotate the key if it leaks.
- **Keep tokens short-lived.** The SDK raises `tokenWillExpire` before `exp`; answer it with `device.updateToken(await fetchToken())`, as the browser examples do.
