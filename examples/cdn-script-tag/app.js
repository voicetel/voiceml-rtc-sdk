// The browser quickstart without a build step: the CDN bundle defines the
// global `VoiceML`, which has the same exports as the npm package.
/* global VoiceML */

(function () {
  'use strict';

  const { Device, isVoiceMLError } = VoiceML;
  const $ = (id) => document.getElementById(id);

  let device;
  let activeCall;

  function log(message) {
    $('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  }

  function describe(error) {
    return isVoiceMLError(error) ? `${error.code} ${error.name}: ${error.description}` : String(error && error.message);
  }

  // The token server must allow this page's origin: set ALLOWED_ORIGIN there
  // (for example http://localhost:8080).
  async function fetchToken(identity) {
    const url = `${$('server').value.replace(/\/+$/, '')}/api/voiceml/token?identity=${encodeURIComponent(identity)}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Token server answered ${response.status}`);
    return (await response.json()).token;
  }

  function enableCallButtons(inCall) {
    $('call').disabled = inCall;
    $('mute').disabled = !inCall;
    $('hangup').disabled = !inCall;
    $('send-digits').disabled = !inCall;
  }

  function track(call) {
    activeCall = call;
    call.on('accept', () => {
      log('Connected');
      $('accept').disabled = true;
      enableCallButtons(true);
    });
    call.on('mute', (isMuted) => { $('mute').textContent = isMuted ? 'Unmute' : 'Mute'; });
    call.on('cancel', () => log('Caller hung up'));
    call.on('error', (error) => log(`Call error ${describe(error)}`));
    call.on('disconnect', () => {
      log('Call ended');
      activeCall = undefined;
      $('accept').disabled = true;
      enableCallButtons(false);
    });
  }

  async function register() {
    const identity = $('identity').value.trim();
    device = new Device(await fetchToken(identity), { logLevel: 'warn' });

    device.on('registered', () => log(`Registered as ${device.identity}`));
    device.on('error', (error) => log(`Device error ${describe(error)}`));
    device.on('tokenWillExpire', async () => device.updateToken(await fetchToken(identity)));
    device.on('incoming', (call) => {
      log(`Incoming call from ${call.parameters.From}`);
      track(call);
      $('accept').disabled = false;
    });

    await device.register();
    $('register').disabled = true;
    $('call').disabled = false;
  }

  async function placeCall() {
    const call = await device.connect({ params: { To: $('to').value.trim() } });
    track(call);
  }

  const guarded = (action) => () => action().catch((error) => log(`Failed: ${describe(error)}`));

  $('register').addEventListener('click', guarded(register));
  $('call').addEventListener('click', guarded(placeCall));
  $('accept').addEventListener('click', () => activeCall && activeCall.accept());
  $('mute').addEventListener('click', () => activeCall && activeCall.mute(!activeCall.isMuted()));
  $('hangup').addEventListener('click', () => activeCall && activeCall.disconnect());
  $('send-digits').addEventListener('click', () => activeCall && activeCall.sendDigits($('digits').value));
})();
