// VoiceML RTC quickstart: register, place a call, take an incoming call,
// mute, send DTMF and hang up. One call at a time, to keep it short.

import { Device, isVoiceMLError } from '@voicetel.com/voiceml-rtc';
import { createTokenRefresher } from './token-refresh.js';

const $ = (id) => document.getElementById(id);

/** @type {Device | undefined} */
let device;
/** @type {import('@voicetel.com/voiceml-rtc').Call | undefined} */
let activeCall;

function log(message) {
  $('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}

// A VoiceMLError carries a numeric code; other errors are
// mistakes in how the API was used.
function describe(error) {
  return isVoiceMLError(error) ? `${error.code} ${error.name}: ${error.description}` : String(error?.message ?? error);
}

// 1. Fetch a short-lived access token from your backend (see ../token-server).
async function fetchToken(identity) {
  const response = await fetch(`/api/voiceml/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = await response.json();
  return token;
}

// 2. Create the device and register it, so it can receive calls.
//    Call this from a click: browsers only play audio after a user gesture.
async function register() {
  const identity = $('identity').value.trim();
  device = new Device(await fetchToken(identity), {
    logLevel: 'warn',
    // Ask before the tab is closed while a call is up.
    closeProtection: true,
  });

  device.on('registering', () => setDeviceState('registering'));
  device.on('registered', () => setDeviceState(`registered as ${device.identity}`));
  device.on('unregistered', () => setDeviceState('unregistered'));

  // Always listen for 'error': as with any EventEmitter, an unhandled one is thrown.
  device.on('error', (error) => log(`Device error ${describe(error)}`));

  // Renew the token before it expires; calls in progress are not dropped.
  // Overlapping notices share one fetch, failures keep the current token,
  // and a result that arrives after sign-out is ignored.
  device.on('tokenWillExpire', createTokenRefresher(
    device,
    () => fetchToken(identity),
    (error) => log(`Token refresh failed: ${describe(error)}`),
    () => log('Token renewed'),
  ));

  // 3. Incoming calls.
  device.on('incoming', (call) => {
    if (activeCall) {
      call.reject();
      return;
    }
    log(`Incoming call from ${call.parameters.From}`);
    $('from').textContent = call.parameters.From ?? 'unknown';
    $('incoming').hidden = false;
    // The caller hung up before we answered.
    call.on('cancel', () => {
      log('Caller hung up');
      $('incoming').hidden = true;
      setCall(undefined);
    });
    setCall(call);
  });

  await device.register();
  $('register').disabled = true;
  $('signout').disabled = false;
  $('call').disabled = false;
}

// 4. Outgoing calls. The params reach the TwiML application named in the
//    token, which decides where the call goes.
async function placeCall() {
  const to = $('to').value.trim();
  if (!to || !device) return;
  // connect() rejects if the call cannot be set up; after it resolves,
  // everything else arrives as events on the call.
  const call = await device.connect({ params: { To: to } });
  call.on('ringing', () => log('Ringing…'));
  setCall(call);
}

// Wires up the events every call has, incoming or outgoing.
function setCall(call) {
  activeCall = call;
  $('call-state').textContent = call ? call.status() : 'none';
  if (!call) {
    $('in-call').hidden = true;
    return;
  }

  call.on('accept', () => {
    log(`Connected (${call.codec})`);
    $('incoming').hidden = true;
    $('in-call').hidden = false;
    $('call-state').textContent = call.status();
  });
  call.on('mute', (isMuted) => {
    $('mute').textContent = isMuted ? 'Unmute' : 'Mute';
  });
  call.on('disconnect', () => {
    log('Call ended');
    setCall(undefined);
  });
  // Failures of a call are raised on the call, not on the device.
  call.on('error', (error) => log(`Call error ${describe(error)}`));
}

function setDeviceState(state) {
  $('device-state').textContent = state;
  log(`Device ${state}`);
}

// Report a failed action instead of leaving an unhandled rejection.
const guarded = (action) => () => action().catch((error) => log(`Failed: ${describe(error)}`));

$('register').addEventListener('click', guarded(register));
$('signout').addEventListener('click', guarded(async () => {
  // destroy() hangs up and unregisters; a new Device is needed afterwards.
  device?.destroy();
  device = undefined;
  setCall(undefined);
  $('register').disabled = false;
  $('signout').disabled = true;
  $('call').disabled = true;
  setDeviceState('destroyed');
}));
$('call').addEventListener('click', guarded(placeCall));
$('accept').addEventListener('click', () => activeCall?.accept());
$('reject').addEventListener('click', () => {
  activeCall?.reject();
  $('incoming').hidden = true;
  setCall(undefined);
});
$('mute').addEventListener('click', () => activeCall?.mute(!activeCall.isMuted()));
$('hangup').addEventListener('click', () => activeCall?.disconnect());

// 5. DTMF: each key sends one digit on the call in progress.
for (const key of document.querySelectorAll('[data-digit]')) {
  key.addEventListener('click', () => activeCall?.sendDigits(key.dataset.digit));
}
