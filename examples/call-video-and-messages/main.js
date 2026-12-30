// VoiceML RTC: camera video on an open call, and JSON messages within it.
// Registering and calling are as in ../browser-quickstart. One call at a time.

import { Device, isVoiceMLError } from '@voicetel.com/voiceml-rtc';
import { createTokenRefresher } from '../browser-quickstart/token-refresh.js';
import { messageLine, parseContent } from './messages.js';
import { receivesVideo, resultLine } from './video-status.js';

const $ = (id) => document.getElementById(id);

/** @type {Device | undefined} */
let device;
/** @type {import('@voicetel.com/voiceml-rtc').Call | undefined} */
let activeCall;
// A camera or registration change is under way: its buttons wait for it.
let changingCamera = false;
let registering = false;

function log(message) {
  $('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}

// The message of a VoiceMLError has its name, its numeric code and the cause.
function describe(error) {
  return isVoiceMLError(error) ? error.message : String(error?.message ?? error);
}

// Report a failed action instead of leaving an unhandled rejection.
const guarded = (action) => () => action().catch((error) => log(`Failed: ${describe(error)}`));

async function fetchToken(identity) {
  const response = await fetch(`/api/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = await response.json();
  return token;
}

// Every control follows from the device, the call and its camera.
function render() {
  const status = activeCall?.status();
  const open = status === 'open';
  const capabilities = device?.meeting.capabilities();
  const canSelect = capabilities?.cameraSelection.status === 'supported';
  const canSend = capabilities?.video.status === 'supported';
  const sending = cameraIsOn(activeCall);

  $('register').disabled = registering || device !== undefined;
  $('signout').disabled = registering || !device;
  $('call-state').textContent = status ?? 'none';
  $('call').disabled = registering || !device || activeCall !== undefined;
  $('hangup').disabled = !activeCall || status === 'pending';
  $('incoming').hidden = status !== 'pending';

  $('camera').disabled = !canSelect || changingCamera;
  $('refresh-cameras').disabled = !canSelect || changingCamera;
  $('start-video').disabled = !open || !canSend || sending || changingCamera;
  $('stop-video').disabled = !sending || changingCamera;
  $('send').disabled = !open;
}

// --- 1. Device -------------------------------------------------------------

async function register() {
  const identity = $('identity').value.trim();
  registering = true;
  render();
  try {
    device = new Device(await fetchToken(identity), { logLevel: 'warn', closeProtection: true });
    device.on('registering', () => setDeviceState('registering'));
    device.on('registered', () => setDeviceState(`registered as ${device.identity}`));
    device.on('unregistered', () => setDeviceState('unregistered'));
    // Always listen for 'error': an unhandled one is thrown.
    device.on('error', (error) => log(`Device error ${describe(error)}`));
    device.on('tokenWillExpire', createTokenRefresher(
      device,
      () => fetchToken(identity),
      (error) => log(`Token refresh failed: ${describe(error)}`),
      () => log('Token renewed'),
    ));
    device.on('incoming', receiveCall);
    device.meeting.on('deviceChange', (lost) => {
      for (const camera of lost) log(`The selected camera was removed: ${camera.label || camera.deviceId}`);
      listCameras();
    });

    showCapabilities();
    await device.register();
    await refreshCameras();
  } catch (error) {
    signOut();
    throw error;
  } finally {
    registering = false;
    render();
  }
}

function signOut() {
  // destroy() ends the call and stops its camera; a new Device is needed afterwards.
  device?.destroy();
  device = undefined;
  endCall(activeCall);
  $('capabilities').replaceChildren();
  listCameras();
  setDeviceState('signed out');
  render();
}

function setDeviceState(state) {
  $('device-state').textContent = state;
  log(`Device ${state}`);
}

// What this browser and transport can do, and why not where they cannot.
// It says nothing about the far end, which must accept video too.
function showCapabilities() {
  const { cameraSelection, video, screenShare } = device.meeting.capabilities();
  const lines = [
    resultLine('Camera selection', cameraSelection),
    resultLine('Camera video in a call', video),
    resultLine('Screen sharing in a call', screenShare),
  ];
  $('capabilities').replaceChildren(...lines.map(item));
}

function item(text) {
  const element = document.createElement('li');
  element.textContent = text;
  return element;
}

// --- 2. Calls --------------------------------------------------------------

async function placeCall() {
  const to = $('to').value.trim();
  if (!to || !device || activeCall) return;
  $('call').disabled = true;
  try {
    // A direct call rings the client without the TwiML application, so both
    // ends can send video. The token must grant it, and it has no CallSid,
    // which sendMessage() needs.
    const direct = document.querySelector('[name="route"]:checked').value === 'direct';
    const call = await device.connect({ params: { To: to }, direct });
    call.on('ringing', () => {
      log('Ringing…');
      render();
    });
    useCall(call);
  } finally {
    render();
  }
}

function receiveCall(call) {
  if (activeCall) {
    call.reject();
    return;
  }
  $('from').textContent = call.parameters.From ?? 'unknown';
  log(`Incoming call from ${$('from').textContent}`);
  call.on('cancel', ({ answeredElsewhere }) => {
    log(answeredElsewhere ? 'Answered on another device' : 'Caller hung up');
    endCall(call);
  });
  call.on('reject', () => endCall(call));
  useCall(call);
}

function useCall(call) {
  activeCall = call;
  $('messages').replaceChildren();
  $('message-status').textContent = '';
  $('video-status').textContent = '';

  // Listen before anything is sent, so that no message is missed.
  call.on('messageSent', (message) => showMessage('sent', message));
  call.on('messageReceived', (message) => showMessage('received', message));

  call.on('accept', () => {
    log(`Connected (${call.codec})`);
    showRemoteVideo(call);
    if (!call.parameters.CallSid) {
      $('message-status').textContent = 'This call has no CallSid, as a direct call has none: messages are refused on it.';
    }
    render();
  });
  call.on('reconnecting', (error) => {
    log(`Reconnecting: ${describe(error)}`);
    render();
  });
  call.on('reconnected', () => {
    log('Reconnected');
    // A transfer by the far end brings a new stream and stops the camera.
    showRemoteVideo(call);
    showLocalVideo(call);
    // The status is 'open' only once the listeners have run.
    queueMicrotask(render);
  });
  call.on('disconnect', () => {
    log('Call ended');
    endCall(call);
  });
  // Failures of a call are raised on the call, not on the device. A message
  // the platform did not take is one of them.
  call.on('error', (error) => log(`Call error ${describe(error)}`));
  render();
}

function endCall(call) {
  if (!call || call !== activeCall) return;
  activeCall = undefined;
  // The SDK has already stopped the camera.
  $('local-video').srcObject = null;
  watchRemote(null);
  $('remote-status').textContent = 'Far end: no call';
  render();
}

// --- 3. Cameras ------------------------------------------------------------

async function refreshCameras() {
  await device?.meeting.refreshCameras();
  listCameras();
}

function listCameras() {
  const cameras = [...(device?.meeting.availableCameras.values() ?? [])];
  // Browsers hide the names, and some the cameras, until permission is given.
  $('camera').replaceChildren(
    new Option('Browser default', ''),
    ...cameras.map((camera, index) => new Option(camera.label || `Camera ${index + 1}`, camera.deviceId)),
  );
  $('camera').value = device?.meeting.camera?.deviceId ?? '';
}

async function selectCamera() {
  const { meeting } = device;
  const id = $('camera').value;
  await changeCamera(async () => {
    try {
      if (id === '') {
        await meeting.unsetCamera();
        $('video-status').textContent = 'The browser chooses the camera.';
        return;
      }
      // Opens the camera briefly to check it, and stops it again.
      const result = await meeting.selectCamera(id);
      $('video-status').textContent = resultLine('Camera choice', result);
      if (result.status === 'supported' && cameraIsOn(activeCall)) {
        $('video-status').textContent += '. Stop and start the camera to use it on this call.';
      }
    } finally {
      // The list shows what is selected, not what was refused.
      listCameras();
    }
  });
}

// --- 4. Video on the call --------------------------------------------------

async function startVideo() {
  const call = activeCall;
  if (!call || !device) return;
  const { meeting } = device;
  await changeCamera(async () => {
    $('video-status').textContent = 'Starting the camera…';
    const result = await meeting.startVideo(call);
    if (call !== activeCall) return;
    // unsupported, denied or failed: the audio call goes on unchanged.
    $('video-status').textContent = result.status === 'supported' ? 'Your camera is on.' : resultLine('Camera', result);
    showLocalVideo(call);
    // An unplugged camera ends its track. Take it off the call, so that
    // video can be started again with another one.
    meeting.getVideoTracks(call)[0]?.addEventListener('ended', guarded(stopVideo), { once: true });
    // The names of the cameras are known once permission is given.
    await refreshCameras();
  });
}

async function stopVideo() {
  const call = activeCall;
  if (!call || !device) return;
  const { meeting } = device;
  await changeCamera(async () => {
    await meeting.stopVideo(call);
    if (call !== activeCall) return;
    $('video-status').textContent = 'Your camera is off.';
    showLocalVideo(call);
  });
}

async function changeCamera(change) {
  changingCamera = true;
  render();
  try {
    await change();
  } catch (error) {
    $('video-status').textContent = `Camera: ${describe(error)}`;
  } finally {
    changingCamera = false;
    render();
  }
}

function cameraIsOn(call) {
  return Boolean(call && device?.meeting.getVideoTracks(call).some((track) => track.readyState === 'live'));
}

function showLocalVideo(call) {
  show($('local-video'), cameraIsOn(call) ? call.getLocalStream() : null);
}

// The SDK keeps this one stream and adds the far end's video to it when it
// starts, so it is attached once and left attached.
function showRemoteVideo(call) {
  const stream = call.getRemoteStream() ?? null;
  show($('remote-video'), stream);
  watchRemote(stream);
}

function show(element, stream) {
  if (element.srcObject === stream) return;
  element.srcObject = stream;
  // Autoplay may be refused; the call goes on without a picture.
  if (stream) element.play().catch(() => undefined);
}

let watching;

// Says whether the far end's picture arrives. Aborting ends the listeners of
// the stream before.
function watchRemote(stream) {
  watching?.abort();
  watching = undefined;
  if (!stream) {
    $('remote-video').srcObject = null;
    return;
  }

  watching = new AbortController();
  const { signal } = watching;
  const seen = new Set();
  const update = () => {
    for (const track of stream.getVideoTracks()) {
      if (seen.has(track)) continue;
      seen.add(track);
      for (const name of ['mute', 'unmute', 'ended']) track.addEventListener(name, update, { signal });
    }
    $('remote-status').textContent = receivesVideo(stream) ? 'Far end: sending video' : 'Far end: no video';
  };
  stream.addEventListener('addtrack', update, { signal });
  stream.addEventListener('removetrack', update, { signal });
  update();
}

// --- 5. Messages -----------------------------------------------------------

function sendMessage() {
  const parsed = parseContent($('message-body').value);
  if (!parsed.ok) {
    $('message-status').textContent = parsed.reason;
    return;
  }
  if (!activeCall) return;
  try {
    // Returns the message's ID at once. 'messageSent' follows when the
    // platform took it, or 'error' on the call when it could not be sent.
    const voiceEventSid = activeCall.sendMessage({ content: parsed.content, messageType: 'user-defined-message' });
    showMessage('sending', { content: parsed.content, voiceEventSid });
    $('message-status').textContent = '';
  } catch (error) {
    // Thrown at once for a call without a CallSid, or one that is over.
    $('message-status').textContent = `Not sent: ${describe(error)}`;
  }
}

function showMessage(state, message) {
  // The line of a message on its way becomes its 'sent' line.
  const own = [...$('messages').children].find((line) => state === 'sent' && line.dataset.sid === message.voiceEventSid);
  const line = own ?? $('messages').appendChild(document.createElement('li'));
  if (state !== 'received') line.dataset.sid = message.voiceEventSid;
  line.textContent = messageLine(state, message);
}

// --- 6. Controls -----------------------------------------------------------

$('register').addEventListener('click', guarded(register));
$('signout').addEventListener('click', signOut);
$('call').addEventListener('click', guarded(placeCall));
$('hangup').addEventListener('click', () => activeCall?.disconnect());
$('accept').addEventListener('click', () => {
  activeCall?.accept();
  render();
});
$('reject').addEventListener('click', () => activeCall?.reject());
$('camera').addEventListener('change', guarded(selectCamera));
$('refresh-cameras').addEventListener('click', guarded(refreshCameras));
$('start-video').addEventListener('click', guarded(startVideo));
$('stop-video').addEventListener('click', guarded(stopVideo));
$('message-form').addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage();
});
render();
