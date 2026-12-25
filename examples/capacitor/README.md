# 📱 Capacitor

A minimal Capacitor shell for Android and iOS: register, place and answer a call, mute, hang up. The web layer ([`src/main.ts`](src/main.ts)) runs in the system WebView and uses the SDK as a browser page would.

This is a starting point, not a phone app. It has no native push adapter: for push wake-ups (`Device.handlePushNotification`), see [docs/push.md](../../docs/push.md).

## Run it

1. Start the [token server](../token-server) where the phone can reach it. In its `.env`, set:
   - `HOST` to your computer's address on the network the phone is on, such as `192.168.1.10`. By default the server listens on `127.0.0.1`, which a phone cannot reach. It gives **anyone** on that network a token for any identity, so do this only on a network you trust, and stop the server when you are done.
   - `ALLOWED_ORIGIN` to the app's origin: `https://localhost` on Android, `capacitor://localhost` on iOS.
2. Configure and build:

   ```bash
   cp .env.example .env     # set VITE_TOKEN_URL
   npm install
   npm run build
   ```

3. Add a platform and open it in Android Studio or Xcode:

   ```bash
   npm install @capacitor/android@9.2.0   # or @capacitor/ios@9.2.0
   npx cap add android                    # or ios
   npm run sync
   npx cap open android                   # or ios
   ```

`npm run dev` serves the same page in a desktop browser.

## Microphone permission

- **Android:** add to `android/app/src/main/AndroidManifest.xml`:

  ```xml
  <uses-permission android:name="android.permission.RECORD_AUDIO" />
  <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
  ```

  and request `RECORD_AUDIO` at runtime before the first call. The WebView then grants the page's `getUserMedia`.
- **iOS:** add `NSMicrophoneUsageDescription` to `ios/App/App/Info.plist`. iOS 16 or later is supported.

## Things a phone does differently

- **Turn off the SDK's ringtone** (`device.audio.incoming(false)`), as `main.ts` does: the system or your native call UI rings.
- **The WebView sleeps** when the app is in the background, so the device cannot receive calls then. Waking it for a call is what push is for; see [docs/push.md](../../docs/push.md).

## Use it outside this repository

`package.json` points at the SDK in this checkout (`file:../..`). In your own project:

```bash
npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
```
