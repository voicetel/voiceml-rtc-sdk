// The renderer is an ordinary web page: the SDK runs here exactly as in a
// browser. See ../browser-quickstart for mute, DTMF and the other controls.

import { Device, isVoiceMLError, type Call } from '@voicetel.com/voiceml-rtc';

// Provided by preload.cjs.
declare global {
  interface Window {
    voiceml: { getToken(identity: string): Promise<string> };
  }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const setState = (text: string) => ($('state').textContent = text);

let device: Device | undefined;
let activeCall: Call | undefined;

function track(call: Call) {
  activeCall = call;
  $<HTMLButtonElement>('hangup').disabled = false;
  call.on('accept', () => setState('in a call'));
  call.on('error', (error) => setState(`call error ${error.code}`));
  const end = () => {
    activeCall = undefined;
    $<HTMLButtonElement>('answer').disabled = true;
    $<HTMLButtonElement>('hangup').disabled = true;
    setState('registered');
  };
  call.on('disconnect', end);
  call.on('cancel', end);
}

async function register() {
  const identity = $<HTMLInputElement>('identity').value.trim();
  device = new Device(await window.voiceml.getToken(identity), { logLevel: 'warn' });
  const created = device;

  created.on('registered', () => setState(`registered as ${created.identity}`));
  created.on('error', (error) => setState(`error ${error.code} ${error.name}`));
  created.on('tokenWillExpire', async () => created.updateToken(await window.voiceml.getToken(identity)));
  created.on('incoming', (call) => {
    setState(`incoming call from ${call.parameters.From}`);
    track(call);
    $<HTMLButtonElement>('answer').disabled = false;
  });

  await created.register();
  $<HTMLButtonElement>('register').disabled = true;
  $<HTMLButtonElement>('call').disabled = false;
}

async function placeCall() {
  if (!device) return;
  track(await device.connect({ params: { To: $<HTMLInputElement>('to').value.trim() } }));
}

const guarded = (action: () => Promise<void>) => () => {
  action().catch((error: unknown) => setState(isVoiceMLError(error) ? `error ${error.code}` : String(error)));
};

$('register').addEventListener('click', guarded(register));
$('call').addEventListener('click', guarded(placeCall));
$('answer').addEventListener('click', () => activeCall?.accept());
$('hangup').addEventListener('click', () => activeCall?.disconnect());
