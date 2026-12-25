// A Capacitor app's web layer is a web page in the system WebView, so the SDK
// is used as in a browser. What is specific to a phone is marked below.

import { Capacitor } from '@capacitor/core';
import { Device, isVoiceMLError, type Call } from '@voicetel.com/voiceml-rtc';

// Set VITE_TOKEN_URL in .env (see .env.example). The token server must allow
// the app's origin: https://localhost on Android, capacitor://localhost on iOS.
const TOKEN_URL = import.meta.env.VITE_TOKEN_URL ?? '/api/token';

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => byId<HTMLButtonElement>(id);
const setState = (text: string) => (byId('state').textContent = text);

let device: Device | undefined;
let activeCall: Call | undefined;

async function fetchToken(identity: string): Promise<string> {
  const response = await fetch(`${TOKEN_URL}?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  return ((await response.json()) as { token: string }).token;
}

function track(call: Call) {
  activeCall = call;
  button('hangup').disabled = false;
  call.on('accept', () => {
    setState('in a call');
    button('answer').disabled = true;
    button('mute').disabled = false;
  });
  call.on('mute', (isMuted) => (button('mute').textContent = isMuted ? 'Unmute' : 'Mute'));
  call.on('error', (error) => setState(`call error ${error.code} ${error.name}`));
  const end = () => {
    activeCall = undefined;
    for (const id of ['answer', 'mute', 'hangup']) button(id).disabled = true;
    setState('registered');
  };
  call.on('disconnect', end);
  call.on('cancel', end);
}

async function register() {
  const identity = byId<HTMLInputElement>('identity').value.trim();
  const created = new Device(await fetchToken(identity), { logLevel: 'warn' });
  device = created;

  // On a phone, the system (or your native call UI) rings. Turn off the SDK's
  // ringtone so the two do not play at once.
  if (Capacitor.isNativePlatform()) {
    created.audio?.incoming(false);
  }

  created.on('registered', () => setState(`registered as ${created.identity} on ${Capacitor.getPlatform()}`));
  created.on('error', (error) => setState(`error ${error.code} ${error.name}`));
  created.on('tokenWillExpire', async () => created.updateToken(await fetchToken(identity)));
  created.on('incoming', (call) => {
    setState(`incoming call from ${call.parameters.From}`);
    track(call);
    button('answer').disabled = false;
  });

  await created.register();
  button('register').disabled = true;
  button('call').disabled = false;
}

async function placeCall() {
  if (!device) return;
  track(await device.connect({ params: { To: byId<HTMLInputElement>('to').value.trim() } }));
}

const guarded = (action: () => Promise<void>) => () => {
  action().catch((error: unknown) => setState(isVoiceMLError(error) ? `error ${error.code}` : String(error)));
};

byId('register').addEventListener('click', guarded(register));
byId('call').addEventListener('click', guarded(placeCall));
byId('answer').addEventListener('click', () => activeCall?.accept());
byId('mute').addEventListener('click', () => activeCall?.mute(!activeCall.isMuted()));
byId('hangup').addEventListener('click', () => activeCall?.disconnect());
