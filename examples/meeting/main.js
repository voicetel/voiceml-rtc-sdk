// VoiceML RTC meeting room: preview, join, remote video, controls, chat and a
// local recording. The SDK does all the capture: this page never calls
// navigator.mediaDevices and never creates a peer connection.

import { Meeting, MeetingState } from '@voicetel.com/voiceml-rtc';
import { createPartWriter, memoryTarget, recordingName } from './recording-file.js';
import {
  describeError,
  describeMissing,
  describeParticipant,
  describeResult,
  describeRoom,
  describeState,
  describeTile,
  nameOf,
} from './words.js';

const element = (id) => document.getElementById(id);

/** @type {import('@voicetel.com/voiceml-rtc').MeetingSession | undefined} */
let session;
/** @type {import('@voicetel.com/voiceml-rtc').MeetingRecorder | undefined} */
let recorder;
/** Why the session closed, when an event or a click said so. */
let closeReason;
let lastError;
/** The remote video tiles, by track id. */
const tiles = new Map();

// Text from the service or another person only ever goes through textContent.
function addLine(id, text) {
  const line = document.createElement('div');
  line.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  element(id).append(line);
  element(id).scrollTop = element(id).scrollHeight;
}
const log = (text) => addLine('log', text);

function listItems(id, lines) {
  element(id).replaceChildren(...lines.map((text) => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
}

function show(id, text) {
  element(id).textContent = text;
  log(text);
}

// Report a failed action instead of leaving an unhandled rejection.
const guarded = (action) => (event) => {
  event?.preventDefault();
  Promise.resolve().then(() => action(event)).catch((error) => show(session ? 'result' : 'state', describeError(error)));
};

// 1. Preview: the browser asks for permission here, before joining.
const preview = Meeting.createPreview();
preview.on('level', (level) => { element('level').value = level; });
preview.on('devices', showDevices);

async function previewMicrophone() {
  const result = await preview.startMicrophone(element('microphones').value || undefined);
  show('preview-mic-result', describeResult('Microphone', result, 'on'));
  await listDevices();
}

async function previewCamera() {
  const result = await preview.startCamera(element('cameras').value || undefined);
  show('preview-camera-result', describeResult('Camera', result, 'on'));
  if (!session) showPreview();
  await listDevices();
}

function stopPreviewMicrophone() {
  preview.stopMicrophone();
  element('level').value = 0;
  element('preview-mic-result').textContent = 'Microphone: not started';
}

function stopPreviewCamera() {
  preview.stopCamera();
  element('preview-camera-result').textContent = 'Camera: not started';
}

function showPreview() {
  // The preview replaces its stream whenever a track starts or stops.
  element('self').srcObject = preview.stream;
  renderSelf();
}

// In the meeting the session has the camera, also one started or changed there.
function showOwnTracks(tracks) {
  const camera = tracks.find((local) => local.source === 'camera');
  element('self').srcObject = camera?.stream ?? null;
  renderSelf();
}

function renderSelf() {
  const live = element('self').srcObject?.getVideoTracks()[0]?.readyState === 'live';
  element('self').hidden = !live;
  element('self-caption').textContent = live ? 'Your camera' : 'No picture of your camera to show';
}

// 2. Devices. Browsers give names only after the first permission.
async function listDevices() {
  showDevices(await Meeting.listDevices());
}

function showDevices(devices) {
  for (const [id, kind] of [['microphones', 'audioinput'], ['cameras', 'videoinput'], ['speakers', 'audiooutput']]) {
    const select = element(id);
    const chosen = select.value;
    const usual = new Option('Browser default', '');
    // A running session takes a device id only, so the default is for the preview.
    usual.disabled = session !== undefined;
    const options = devices
      .filter((device) => device.kind === kind && device.deviceId !== '')
      .map((device, index) => new Option(device.label || `Device ${index + 1}`, device.deviceId));
    select.replaceChildren(usual, ...options);
    select.value = options.some((option) => option.value === chosen) ? chosen : '';
  }
}

async function chooseMicrophone() {
  if (session) {
    report('Microphone', await session.selectMicrophone(element('microphones').value), 'changed');
  } else if (preview.microphone) {
    // A live preview keeps its device, so stop it and start the chosen one.
    stopPreviewMicrophone();
    await previewMicrophone();
  }
}

async function chooseCamera() {
  if (session) {
    report('Camera', await session.selectCamera(element('cameras').value), 'changed');
  } else if (preview.camera) {
    stopPreviewCamera();
    await previewCamera();
  }
}

function report(what, result, done) {
  show('result', describeResult(what, result, done));
}

// 3. Join. The session takes over the preview's live tracks: no second prompt.
async function join() {
  const hadMicrophone = preview.microphone?.readyState === 'live';
  const hadCamera = preview.camera?.readyState === 'live';
  closeReason = undefined;
  lastError = undefined;
  element('join').disabled = true;
  show('state', describeState(MeetingState.Connecting));

  let joined;
  try {
    joined = await Meeting.connect({ url: element('url').value.trim(), token: element('token').value, preview });
  } catch (error) {
    show('state', `Could not join. ${describeError(error)}`);
    // A session that got far enough has taken the preview's tracks and stopped them.
    if (hadMicrophone && !preview.microphone) stopPreviewMicrophone();
    if (hadCamera && !preview.camera) stopPreviewCamera();
    showPreview();
    return;
  } finally {
    element('join').disabled = false;
  }

  session = joined;
  element('token').value = '';
  listen(joined);
  // Tracks may have arrived before connect() resolved.
  for (const track of joined.remoteTracks) addTile(track);
  showOwnTracks(joined.localTracks);
  // Drop what the session did not take. The preview still reports new devices.
  stopPreviewMicrophone();
  stopPreviewCamera();
  showRoom();
  await listDevices();

  // 'error' reports a preview that could not be taken over. These calls wait
  // for it, capture again only if it failed, and return a result.
  if (hadMicrophone) report('Microphone', await joined.setMicrophoneEnabled(true), 'on');
  else report('Microphone', await joined.setMicrophoneEnabled(false), 'muted');
  if (hadCamera) report('Camera', await joined.startVideo(), 'on');
}

// 4. Everything the session reports.
function listen(room) {
  room.on('state', (state) => {
    if (state === MeetingState.Closed) {
      closed();
      return;
    }
    if (state === MeetingState.Connected) lastError = undefined;
    show('state', describeState(state));
    element('controls').disabled = state !== MeetingState.Connected;
    element('chat-send').disabled = state !== MeetingState.Connected || room.participants.chatDisabled;
  });
  // Always listen for 'error': an unhandled one is thrown.
  room.on('error', (error) => {
    lastError = error;
    log(`Meeting error: ${describeError(error)}`);
  });
  room.on('removed', (reason) => {
    closeReason = `You were removed from the meeting${reason ? `: ${reason}` : ''}`;
  });
  room.on('ended', (reason) => {
    closeReason = `The meeting has ended${reason ? `: ${reason}` : ''}`;
  });

  room.on('participants', renderRoom);
  room.on('localTracks', showOwnTracks);
  room.on('trackSubscribed', addTile);
  room.on('trackUnsubscribed', (track) => {
    tiles.get(track.trackId)?.figure.remove();
    tiles.delete(track.trackId);
  });

  room.on('chat', ({ participantId, text }) => addLine('chat', `${nameOf(room.participants.byId[participantId])}: ${text}`));
  room.on('hand', ({ participantId, raised }) => {
    log(`${nameOf(room.participants.byId[participantId])} ${raised ? 'raised' : 'lowered'} a hand`);
  });
  room.on('muted', ({ participantId, mic, camera, screen }) => {
    if (participantId !== room.local.participantId) return;
    const what = [mic && 'microphone', camera && 'camera', screen && 'screen share'].filter(Boolean).join(', ');
    show('result', `A host turned off your ${what}`);
  });
  room.on('lobby', (waiting) => {
    listItems('lobby', waiting.map((entry) => `${entry.displayName || 'Unnamed'} (${entry.kind})`));
    element('lobby-empty').textContent = waiting.length > 0 ? 'Waiting to be admitted:' : 'Nobody is waiting.';
  });
  room.on('notice', ({ code, message }) => show('notice', `${message} (${code})`));
}

// 5. Remote video. The session plays remote audio itself, so only video needs a tile.
function addTile(track) {
  if (track.kind !== 'video' || tiles.has(track.trackId)) return;
  const figure = document.createElement('figure');
  const video = document.createElement('video');
  const caption = document.createElement('figcaption');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.srcObject = track.stream;
  figure.append(video, caption);
  element('tiles').append(figure);
  tiles.set(track.trackId, { figure, caption, track });
  renderRoom(session.participants);
}

function renderRoom(view) {
  if (!session) return;
  const { local } = session;
  const context = { localId: local.participantId, activeSpeakerId: view.activeSpeakerId };
  listItems('people', Object.values(view.byId).map((person) => describeParticipant(person, context)));
  for (const { caption, track } of tiles.values()) {
    caption.textContent = describeTile(track, view.byId[track.participantId]);
  }
  element('room-facts').textContent = describeRoom(view);
  element('hand').textContent = local.hand ? 'Lower hand' : 'Raise hand';
  element('chat-send').disabled = view.chatDisabled || session.state !== MeetingState.Connected;
}

function showRoom() {
  show('state', describeState(session.state));
  element('before').hidden = true;
  element('room').hidden = false;
  element('controls').disabled = false;
  element('speakers').disabled = false;
  element('result').textContent = '';
  element('notice').textContent = 'None';
  element('chat').replaceChildren();
  listItems('lobby', []);
  element('lobby-empty').textContent = 'Nobody announced. Only hosts receive this list.';
  listItems('unsupported', describeMissing(session.capabilities()));
  renderRoom(session.participants);
  prepareRecorder();
}

function closed() {
  session = undefined;
  const reason = closeReason ?? (lastError && describeError(lastError));
  show('state', reason ? `${describeState(MeetingState.Closed)}. ${reason}` : describeState(MeetingState.Closed));
  element('before').hidden = false;
  element('room').hidden = true;
  element('speakers').disabled = true;
  element('record').disabled = true;
  showPreview();
  listDevices().catch((error) => log(describeError(error)));
}

// 6. Recording. A recorder is used once; each recording gets a new one.
function prepareRecorder() {
  recorder = session.createRecorder();
  const supported = recorder.state !== 'unsupported';
  element('record').disabled = !supported;
  element('record-state').textContent = supported
    ? 'Not recording'
    : describeResult('Recording', { status: 'unsupported', reason: recorder.unsupportedReason });
}

// With the File System Access API the parts go to disk as they come.
// Elsewhere they stay in memory and are downloaded at the end.
async function openTarget(current) {
  if (typeof window.showSaveFilePicker === 'function') {
    // The browsers with this picker record WebM.
    const file = await window.showSaveFilePicker({ suggestedName: recordingName('video/webm') });
    return file.createWritable();
  }
  return memoryTarget((parts) => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(parts, { type: current.mimeType }));
    link.download = recordingName(current.mimeType);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  });
}

async function startRecording() {
  const current = recorder;
  element('record').disabled = true;
  let writer;
  try {
    writer = createPartWriter(await openTarget(current), () => void current.stop());
    current.on('data', (part) => writer.write(part));
    // The recorder also stops by itself when the meeting closes, so the file
    // is finished here and not in the Stop button.
    current.on('state', (state) => {
      if (state === 'stopped') void finishRecording(writer);
    });
    await current.start();
    element('record-stop').disabled = false;
    show('record-state', 'Recording');
  } catch (error) {
    await writer?.abort();
    if (session) prepareRecorder();
    show('record-state', error?.name === 'AbortError'
      ? 'Not recording: no file was chosen'
      : `Recording: failed. ${describeError(error)}`);
  }
}

async function finishRecording(writer) {
  element('record-stop').disabled = true;
  let outcome;
  try {
    outcome = await writer.finish()
      ? 'Recording: saved'
      : 'Recording: nothing was recorded. Turn the microphone on, or wait until you receive audio from someone else, and try again';
  } catch (error) {
    outcome = `Recording: failed. The file could not be written: ${describeError(error)}`;
  }
  if (session) prepareRecorder();
  show('record-state', outcome);
}

// 7. The controls. Each media control returns a result, shown in words.
const click = (id, action) => element(id).addEventListener('click', guarded(action));

click('preview-mic', previewMicrophone);
click('preview-mic-stop', stopPreviewMicrophone);
click('preview-camera', previewCamera);
click('preview-camera-stop', () => {
  stopPreviewCamera();
  showPreview();
});
element('microphones').addEventListener('change', guarded(chooseMicrophone));
element('cameras').addEventListener('change', guarded(chooseCamera));
element('speakers').addEventListener('change', guarded(async () => {
  report('Speaker', await session.setOutputDevice(element('speakers').value), 'changed');
}));
element('join-form').addEventListener('submit', guarded(join));

click('mic-on', async () => report('Microphone', await session.setMicrophoneEnabled(true), 'on'));
click('mic-off', async () => report('Microphone', await session.setMicrophoneEnabled(false), 'muted'));
click('camera-on', async () => report('Camera', await session.startVideo(), 'on'));
click('camera-off', async () => report('Camera', await session.stopVideo(), 'off'));
click('screen-on', async () => report('Screen share', await session.startScreenShare(), 'on'));
click('screen-off', async () => report('Screen share', await session.stopScreenShare(), 'off'));
click('hand', () => session.setHand(!session.local.hand));
click('leave', () => {
  closeReason = 'You left';
  // The session closes here even when the service cannot be told.
  return session.leave().catch((error) => log(`The meeting service was not told: ${describeError(error)}`));
});
// The message appears when the service sends it back in a 'chat' event.
element('chat-form').addEventListener('submit', guarded(async () => {
  await session.sendChat(element('chat-text').value);
  element('chat-text').value = '';
}));
click('record', startRecording);
click('record-stop', () => recorder.stop());

element('url').value = window.location.origin;
element('state').textContent = describeState(MeetingState.Idle);
renderSelf();
guarded(listDevices)();
