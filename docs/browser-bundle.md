# Browser bundle

The package ships two ready-to-load bundles of the SDK with sip.js inside,
for pages that load scripts from a CDN or from their own server and have no
package manager or bundler to install the `sip.js` peer dependency:

| File | Format | Loads as |
| --- | --- | --- |
| `dist/browser/voiceml-rtc.min.js` | IIFE | a classic `<script>`, which sets the global `VoiceML` |
| `dist/browser/voiceml-rtc.esm.min.js` | ES module | `<script type="module">` or `import` |

Each has a source map next to it (`.map`) that leads back to the SDK's
TypeScript sources and to sip.js. Both bundles carry the same exports as the
package entry (`Device`, `Call`, `PreflightTest`, the errors, `VERSION` and
the rest), and both open with a licence banner: the package's licence and the
MIT notice of the sip.js release they include.

The ES module and CommonJS builds the package entry resolves to are not
affected: they still import `sip.js` as a peer dependency, so an application
that bundles its own code keeps one copy of sip.js and chooses its version.
Use the browser bundles only where nothing installs packages.

## From a CDN

The package's `unpkg` and `jsdelivr` fields name the IIFE bundle, so the bare
package URL serves it. Pin the version in production, and add
[Subresource Integrity](https://developer.mozilla.org/docs/Web/Security/Subresource_Integrity)
when the page should refuse a changed file:

```html
<script src="https://cdn.jsdelivr.net/npm/@voicetel.com/voiceml-rtc@0.10.4/dist/browser/voiceml-rtc.min.js"></script>
<script>
  const device = new VoiceML.Device(token);
  device.on('registered', () => console.log('ready, SDK', VoiceML.VERSION));
  device.register();
</script>
```

```html
<script type="module">
  import { Device } from 'https://unpkg.com/@voicetel.com/voiceml-rtc@0.10.4/dist/browser/voiceml-rtc.esm.min.js';
  const device = new Device(token);
</script>
```

The same files are attached to each [GitHub Release](https://github.com/voicetel/voiceml-rtc-sdk/releases),
to host them yourself.

## From the package

The ES module bundle is also the package's `./browser` export, for a tool
that should take the SDK with sip.js already inside:

```js
import { Device } from '@voicetel.com/voiceml-rtc/browser';
```

Its types are those of the package entry, which name sip.js types in a few
transport options: install `sip.js` as a development dependency, or turn on
`skipLibCheck`, if TypeScript asks for them.

## Runtimes and size

The bundles are not lowered: they are ES2022, like the rest of the package,
and need the [minimum runtimes](runtime-support.md) it does. The
runtime-support gate scans them with the other builds and loads each with the
built-ins newer than those minimums removed.

`tests/browser-bundle.test.ts` loads the IIFE in a fresh context with nothing
but the global it sets, and the ES module in a fresh Node process, and checks
both against the package's exports, their banners, source maps, and the size
budget in `scripts/build-browser.mjs` (`SIZE_BUDGET`: minified and gzipped
bytes per bundle). A change that crosses the budget raises it there and says
why.

## Building

`npm run build` builds the bundles last, from `dist/esm`, with esbuild
(`npm run build:browser` to rebuild only them after `npm run build:esm`).
