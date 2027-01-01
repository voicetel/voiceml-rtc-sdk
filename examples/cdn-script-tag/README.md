# 📦 CDN script tag

The [browser quickstart](../browser-quickstart) with no install and no build step. One `<script>` tag loads the SDK from jsDelivr, sip.js included, and defines the global `VoiceML`:

```html
<script src="https://cdn.jsdelivr.net/npm/@voicetel.com/voiceml-rtc@0.10.7/dist/browser/voiceml-rtc.min.js"></script>
<script>
  const device = new VoiceML.Device(token);
  device.on('error', (error) => console.error(error.code, error.message));
  device.register();
</script>
```

`VoiceML` has the same exports as the npm package: `VoiceML.Device`, `VoiceML.Call`, `VoiceML.ErrorCode`, `VoiceML.isVoiceMLError` and the rest.

## Run it

1. Start the [token server](../token-server) with `ALLOWED_ORIGIN=http://localhost:8080` in its `.env`, so this page may fetch tokens from it.
2. Serve this folder on port 8080 with any static server, for example:

   ```bash
   npx serve -l 8080 .
   # or: python3 -m http.server 8080
   ```

3. Open http://localhost:8080 and click **Register**.

Browsers only allow the microphone on `https://` pages and on `localhost`.

## In production

- **Pin the version** in the URL, as above, and add [Subresource Integrity](https://developer.mozilla.org/docs/Web/Security/Subresource_Integrity): jsDelivr shows the `integrity` hash for each file.
- A page with a content security policy needs `script-src https://cdn.jsdelivr.net`, `connect-src` for the platform's `wss:` edge and your token server, and `media-src data:` for the SDK's ringtones.
- To serve the bundle yourself, copy `dist/browser/voiceml-rtc.min.js` from the npm package or the GitHub Release. [docs/browser-bundle.md](../../docs/browser-bundle.md) also covers the ES module bundle.

## In CI

[`check.mjs`](check.mjs) opens this page in headless Chromium, with the jsDelivr URL answered by the locally built bundle. It checks that the page defines `VoiceML`, at this checkout's version (the page itself pins the newest published one), and that it creates a Device. Every other request is refused, WebSockets included.
