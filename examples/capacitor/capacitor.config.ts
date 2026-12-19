import type { CapacitorConfig } from '@capacitor/cli';

// The web app is built into dist/ and copied into the native projects by
// `npx cap sync`. Change appId to your own reverse-domain ID.
const config: CapacitorConfig = {
  appId: 'com.example.voicemlrtc',
  appName: 'VoiceML RTC',
  webDir: 'dist',
};

export default config;
