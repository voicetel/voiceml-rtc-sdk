# Runtime support

The oldest runtimes the SDK supports, why each minimum is what it is, and how
the build is checked against them.

## Minimum versions

| Runtime | Oldest supported |
| --- | --- |
| Chrome | 103 |
| Edge | 103 |
| Firefox | 100 |
| Safari (macOS) | 16.0 |
| Safari and WKWebView (iOS, iPadOS) | iOS 16.0 |
| Android System WebView | 103 |
| Electron | 20 |

- Every browser on iOS and iPadOS, and every WKWebView there (Capacitor
  included), runs the system WebKit. So the iOS minimum is the OS version, not
  the browser's.
- Android WebView is the Chromium-based Android System WebView, which updates
  through the Play Store and not with the OS. On a Capacitor app the WebView
  version is what counts, not the Android version.
- Electron 20 is the first line on Chromium 103 or later (it ships 104).
  Electron supports only its latest three lines, so use a supported line in
  production. The minimum here is only the oldest one the SDK runs on.
- Other Chromium browsers (Opera, Brave, Samsung Internet and others) follow
  the Chromium version they are built on.

Older engines are not supported. In them the SDK can fail at load time, with a
`SyntaxError` or a missing built-in, rather than failing with an SDK error.

## Why these versions

The package is compiled to **ES2022** (`tsconfig.json`), with no polyfills and
no syntax lowering. The minimum per engine is the newest language feature the
built `dist/` and `sip.js` 0.21.2 use:

| Feature | Chromium | Firefox | Safari | Used in |
| --- | --- | --- | --- | --- |
| `AbortSignal.timeout()` | 103 | 100 | 16.0 | the endpoint event publisher (`postFeedback` and call events) |
| `Array.prototype.at()` | 92 | 90 | 15.4 | call-quality samples and stats |
| Public and static class fields (ES2022) | 72 | 75 | 14.1 | throughout |
| `RTCPeerConnection.restartIce()` | 77 | 70 | 14.1 | ICE restart after a network change |
| Logical assignment (`??=`), numeric separators, optional chaining, `??` | 85 | 79 | 14.0 | throughout |

`AbortSignal.timeout()` sets the minimum for all three engines. `sip.js`
0.21.2 itself needs nothing newer than ES2017.

The rest of WebRTC that the SDK needs is older than these minimums:
`RTCPeerConnection` with unified-plan transceivers, `getUserMedia`, the
standard `getStats()`, `RTCDTMFSender`, `RTCRtpSender.setParameters()`, and
the Web Audio API. Some features are detected at run time and are absent in
some supported runtimes, with no error. The main one is output device
selection (`HTMLMediaElement.setSinkId()`, which older Safari and Firefox
releases in the supported range lack). In those runtimes
`device.audio.isOutputSelectionSupported` is `false`. Meeting media controls
are detected at run time too: `device.meeting.capabilities()` reports each
control and its reason, and [meeting-media.md](meeting-media.md) lists the
browsers and what the call transport supports.

## The gate

`scripts/runtime-support.mjs` checks the shipped JavaScript, not the sources:
`dist/esm`, `dist/cjs`, `node_modules/sip.js/lib`, and the
[browser bundles](browser-bundle.md) in `dist/browser`, which carry sip.js
inside (the IIFE bundle is parsed as a classic script).

1. **Syntax.** Every file must parse at ES2022. A newer construct (a hashbang,
   a `v`-flag regular expression, `using`) fails. Each syntax feature it finds
   is looked up in a table of the engine versions that shipped it.
2. **Built-in APIs.** Built-ins the code names, such as `Array.prototype.at`,
   `Object.hasOwn`, `structuredClone`, `AbortSignal.timeout`, `findLast`,
   `toSorted` and `Object.groupBy`, are looked up the same way. A match is by
   name, so it errs towards reporting a feature. An API missing from the table
   is not seen. When the code starts to use a new built-in, add it to the
   table with the versions that shipped it.
3. **Smoke load.** `scripts/runtime-support.test.mjs` imports `dist/esm` and
   the ES module browser bundle, requires `dist/cjs`, and runs the IIFE
   browser bundle as a script, each in a fresh Node process. Before the package loads, the
   test deletes the built-ins that shipped after the minimums (the ES2023 array
   methods, `Object.groupBy`, `Promise.withResolvers`, the Set methods,
   iterator helpers and others). The load must still succeed and expose
   `Device` and `Call`.

The gate fails when any feature needs a newer engine than the table above, or
when that table, or the one in the README, no longer states the minimums the
script declares. Dotted member calls and string-literal computed calls such as
`items['findLast']()` are both scanned. Regular-expression literals and
string-literal `RegExp` constructors are checked for the syntax features in the
table. It runs in CI with the script tests (`npm run test:scripts`),
after `npm ci` has built the package. To run it on its own after a build:

```sh
node scripts/runtime-support.mjs
```

## What the gate does not cover

The gate is static, plus a load in Node. It does not run the SDK in the oldest
browsers or devices. The repository's opt-in live suite drives headless
Chromium against the test account ([live-testing.md](live-testing.md));
Chromium, Firefox and Safari on macOS and real devices are checked separately
by hand (see [Safari validation](sip-transport.md#safari-validation)). Runs on
the oldest supported Android WebView, iOS WKWebView and Electron are tracked
separately.

A dynamic property name, as in `items[name]()`, cannot be resolved by this
static scan and is not inspected. Likewise, a dynamic regular-expression
pattern or flags value, as in `new RegExp(pattern, flags)`, is not parsed:
only regular-expression literals and constructors whose pattern and flags are
both string literals are checked. Keep those cases conservative and review
them when changing the support floor.

The API table is not a model of every browser web API. Output-device selection
through `HTMLMediaElement.setSinkId()`, WebRTC methods such as
`RTCRtpSender.setParameters()`, and Web Audio need source review and runtime
testing too. Their feature detection and fallback behavior are not proved by
this gate. The Node smoke load checks module initialization; browser media,
permission, autoplay and recovery paths are not executed by it.

Before you deploy to an older runtime, test playback, microphone permission
and wake behaviour on it.
