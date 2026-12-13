# @voicetel/voiceml-rtc-sdk

The VoiceML RTC SDK puts voice calling into a web page, an Electron app or a Capacitor app on the [VoiceML](https://voiceml.voicetel.com) platform.

It speaks SIP over a secure WebSocket and WebRTC, which is how the VoiceML phone apps already reach the platform, and presents the same `Device` and `Call` interface that 's Voice SDK does, so that code written for  moves over with a change of import and token endpoint.

**Status: in development, not published.** The package is not on npm. Install it from the repository:

```
npm install git+https://github.com/voicetel/voiceml-rtc-sdk.git
```

Until the first release is tagged, the API is not stable.

## What will be here

| Release | Contents |
| --- | --- |
| S1 | Package, builds, tests, CI; the `Device` and `Call` types and their state machines |
| S2 | The SIP transport: registration, calls in and out, DTMF, reconnection |
| S3 | Calls end to end on the platform: custom parameters, call quality, audio devices, token refresh |
| S4 | Messages during a call, and waking a mobile app for an incoming call |

## Requirements

- A browser or app runtime with WebRTC: a current Chrome, Edge, Firefox or Safari; Electron; Capacitor on Android or iOS.
- A VoiceML access token, minted on your server. The SDK never holds a SIP password.
- `sip.js` 0.21, which is a peer dependency: install it with the SDK.

## Development

```
npm install
npm run lint
npm run typecheck
npm test
npm run build
```

`npm run demo` builds the package and serves a page on `http://localhost:8080/demo/` that registers a device and places and takes calls. It asks for the edge's address, the client domain and an access token. Set `PORT` to serve it elsewhere.

The build writes three outputs: ESM to `dist/esm`, CommonJS to `dist/cjs`, and the type declarations to `dist/types`.

`npm test` runs without a build and without a network. With a build present, the same run also checks the built package.

## License

MIT. See [LICENSE](LICENSE).
