// Preflight and audio: check a user's network and headset before a call, and
// ask how the call was after it.

import { Call, Device } from '@voicetel.com/voiceml-rtc';
import { createTokenRefresher } from '../browser-quickstart/token-refresh.js';
import {
  describeError,
  describeMicrophoneTest,
  describeOutputTest,
  describePermission,
  describePermissionRequest,
  describePreflightFailure,
  describePreflightReport,
  describeSample,
  describeWarning,
} from './describe.js';
import { diagnosticsRows, preflightRows } from './report-rows.js';

const $ = (id) => document.getElementById(id);

/** How long the microphone test listens. */
const MICROPHONE_TEST_MS = 3000;

/** @type {Device | undefined} */
let device;
/** @type {import('@voicetel.com/voiceml-rtc').PreflightTest | undefined} */
let preflight;
/** @type {Call | undefined} */
let activeCall;
/** The call the feedback form is about. @type {Call | undefined} */
let endedCall;
/** TURN servers, when the token server returns them (see ../cloudflare-turn). */
let iceServers;

/** The controls whose action is still running. */
const running = new Set();

function log(message) {
  $('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}

// Fetch a short-lived access token from your backend (see ../token-server).
async function fetchToken(identity) {
  const response = await fetch(`/api/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const answer = await response.json();
  iceServers = answer.iceServers ?? iceServers;
  return answer.token;
}

const identity = () => $('identity').value.trim();

// 1. Preflight: a test call to the token's TwiML application. It makes a
//    device of its own, so it needs only a token.
async function startPreflight() {
  if (!Device.isSupported) {
    $('preflight-result').textContent = 'Test unsupported: this browser has no WebRTC, or the page is not on https:// or localhost.';
    return;
  }
  $('preflight-status').textContent = 'fetching a token';
  $('preflight-result').textContent = '';
  $('preflight-sample').textContent = '';
  $('preflight-report').hidden = true;

  let token;
  try {
    token = await fetchToken(identity());
  } catch (error) {
    $('preflight-status').textContent = 'not started';
    $('preflight-result').textContent = `Test not started: ${describeError(error)}`;
    return;
  }

  // The test is returned at once, as `connecting`. A problem found while it
  // is made arrives as `failed` too, so these listeners miss nothing. It has
  // no `error` event.
  const test = Device.runPreflight(token, {
    fakeMicInput: $('fake-mic').checked,
    ...(iceServers ? { iceServers } : {}),
  });
  preflight = test;
  let samples = 0;

  const showStatus = () => {
    $('preflight-status').textContent = test.status;
    log(`Preflight ${test.status}`);
  };
  const finish = (result) => {
    showStatus();
    $('preflight-result').textContent = result;
    preflight = undefined;
    updateControls();
  };

  test.on('connected', showStatus);
  test.on('sample', (sample) => {
    samples += 1;
    $('preflight-sample').textContent = describeSample(samples, sample);
  });
  test.on('warning', (warning) => log(`Preflight warning ${describeWarning(warning)}`));
  test.on('completed', (report) => {
    finish(describePreflightReport(report));
    showRows($('preflight-report'), preflightRows(report));
  });
  test.on('failed', (error) => finish(describePreflightFailure(error)));
  showStatus();
}

// 2. Audio: `device.audio` needs a device, but not a registered one.
async function setUpAudio() {
  const name = identity();
  const own = new Device(await fetchToken(name), {
    logLevel: 'warn',
    ...(iceServers ? { sip: { iceServers } } : {}),
  });
  device = own;

  // Always listen for 'error': as with any EventEmitter, an unhandled one is thrown.
  own.on('error', (error) => log(`Device error ${describeError(error)}`));
  own.on('tokenWillExpire', createTokenRefresher(
    own,
    () => fetchToken(name),
    (error) => log(`Token refresh failed: ${describeError(error)}`),
    log,
  ));

  $('device-state').textContent = 'ready';
  if (!own.audio) {
    $('device-note').textContent = 'Audio checks unsupported: this browser gives the page no media devices. They need https:// or localhost.';
    return;
  }

  own.audio.on('deviceChange', (lost) => {
    if (lost.length > 0) log(`Taken out while in use: ${lost.map(({ label }) => label || 'a device').join(', ')}`);
    showDevices();
    // The event comes while the microphone that replaces a lost one is
    // still being opened: show the choice again once that is likely done.
    if (lost.length > 0) setTimeout(showDevices, 1000);
  });
  await own.audio.refresh();
  if (device === own) showDevices();
}

function signOut() {
  // destroy() hangs up and releases the microphone.
  device?.destroy();
  device = undefined;
  activeCall = undefined;
  endedCall = undefined;
  for (const id of ['permission-result', 'permission-steps', 'device-note', 'microphone-result', 'output-result', 'feedback-result']) {
    $(id).textContent = '';
  }
  $('microphone').replaceChildren();
  $('speaker').replaceChildren();
  $('diagnostics-report').hidden = true;
  $('feedback').hidden = true;
  $('device-state').textContent = 'not set up';
  $('call-state').textContent = 'none';
}

// Runs a check and shows its result, unless the user signed out meanwhile.
async function check(run, show) {
  const own = device;
  if (!own?.audio) return;
  const result = await run(own.audio);
  if (device === own) show(result);
}

function showDevices() {
  const audio = device?.audio;
  if (!audio) return;
  // The IDs choose a device; listDevices() has the labels to show, in the
  // same order, and no IDs.
  const { microphones, speakers, labelsAvailable } = audio.listDevices();
  const options = (devices, map) => [...map.keys()].map((id, index) => new Option(devices[index].label, id));

  $('microphone').replaceChildren(new Option('Browser default', ''), ...options(microphones, audio.availableInputDevices));
  $('microphone').value = audio.inputDevice?.deviceId ?? '';

  const canChoose = speakers.length > 0 && audio.isOutputSelectionSupported;
  $('speaker').replaceChildren(
    ...(canChoose ? [] : [new Option('Browser default', '')]),
    ...options(speakers, audio.availableOutputDevices),
  );
  $('speaker').value = audio.outputDevice?.deviceId ?? '';

  const notes = [];
  if (!labelsAvailable) notes.push('The browser lists and names devices once the page may use the microphone: ask for access first.');
  if (!audio.isOutputSelectionSupported) notes.push('Speaker selection unsupported: this browser plays on the default output.');
  $('device-note').textContent = notes.join(' ');
  updateControls();
}

const showSteps = (steps) => $('permission-steps').replaceChildren(...steps.map((step) => {
  const item = document.createElement('li');
  item.textContent = step;
  return item;
}));

const checkPermission = () => check(
  (audio) => audio.checkMicrophonePermission(),
  (permission) => {
    $('permission-result').textContent = describePermission(permission);
    showSteps(permission.recovery.steps);
  },
);

// From a click: the browser asks the user, and the SDK closes the microphone again.
const requestPermission = () => check(
  async (audio) => {
    const result = await audio.requestMicrophonePermission();
    // Not every browser says that the names can be read now.
    if (result.status === 'granted') await audio.refresh();
    return result;
  },
  (result) => {
    $('permission-result').textContent = describePermissionRequest(result);
    showSteps(result.recovery.steps);
    showDevices();
  },
);

// A chosen microphone is opened at once and kept open until sign-out or
// "Browser default".
const chooseMicrophone = () => check(async (audio) => {
  const id = $('microphone').value;
  try {
    await (id ? audio.setInputDevice(id) : audio.unsetInputDevice());
    log(`Microphone: ${audio.listDevices().selectedInput?.label ?? 'browser default'}`);
  } catch (error) {
    log(`Microphone not changed: ${describeError(error)}`);
  }
}, showDevices);

const chooseSpeaker = () => check(async (audio) => {
  try {
    await audio.speakerDevices.set($('speaker').value);
    log(`Speaker: ${audio.listDevices().selectedSpeakers.map(({ label }) => label).join(', ')}`);
  } catch (error) {
    log(`Speaker not changed: ${describeError(error)}`);
  }
}, showDevices);

const testMicrophone = () => check(
  async (audio) => {
    $('microphone-result').textContent = 'Listening: say something…';
    // `inputVolume` moves the meter during the test. It measures a chosen
    // microphone only; with the browser default the peak is shown at the end.
    const move = (level) => { $('level').value = level; };
    audio.on('inputVolume', move);
    try {
      return await audio.testMicrophone({ durationMs: MICROPHONE_TEST_MS });
    } finally {
      audio.off('inputVolume', move);
      $('level').value = 0;
    }
  },
  (result) => {
    $('level').value = result.levels.peak;
    $('microphone-result').textContent = describeMicrophoneTest(result);
  },
);

const testOutput = () => check(
  (audio) => audio.testOutput(),
  (result) => { $('output-result').textContent = describeOutputTest(result); },
);

const runDiagnostics = () => check(
  (audio) => audio.runDiagnostics({
    testInput: $('include-input').checked,
    testOutput: $('include-output').checked,
  }),
  (report) => showRows($('diagnostics-report'), diagnosticsRows(report)),
);

// 3. A call, and the feedback after it.
async function placeCall() {
  const own = device;
  const to = $('to').value.trim();
  if (!own) return;
  if (!to) {
    log('Enter a number or a client to call');
    return;
  }
  endedCall = undefined;
  $('feedback').hidden = true;
  $('feedback-result').textContent = '';

  const call = await own.connect({
    params: { To: to },
    ...(iceServers ? { rtcConfiguration: { iceServers } } : {}),
  });
  // Signed out while the call was being placed.
  if (device !== own) return;
  activeCall = call;
  let answered = false;
  const showState = () => { $('call-state').textContent = call.status(); };
  showState();

  call.on('ringing', showState);
  call.on('accept', () => {
    answered = true;
    showState();
    log(`Connected (${call.codec})`);
  });
  call.on('warning', (name, data) => log(`Call warning ${describeWarning({ name, rtcWarning: data })}`));
  // Failures of a call are raised on the call, not on the device.
  call.on('error', (error) => log(`Call error ${describeError(error)}`));
  call.on('disconnect', () => {
    log('Call ended');
    if (activeCall !== call) return;
    activeCall = undefined;
    $('call-state').textContent = 'none';
    // A call that never connected has no quality to ask about.
    if (answered) {
      endedCall = call;
      $('feedback').hidden = false;
    }
    updateControls();
  });
}

// postFeedback() works after the call has ended, as long as its device is
// not destroyed. Without a score it records that the user gave none.
async function sendFeedback(score, issue) {
  const call = endedCall;
  if (!call) return;
  endedCall = undefined;
  $('feedback').hidden = true;
  await call.postFeedback(score, issue);
  // It resolves whether or not the platform took it, so claim no more.
  $('feedback-result').textContent = score ? `Thank you: score ${score}${issue ? `, ${issue}` : ''}.` : 'No score given.';
}

function showRows(table, rows) {
  table.replaceChildren(...rows.map(([name, text]) => {
    const row = document.createElement('tr');
    const label = document.createElement('th');
    label.scope = 'row';
    label.textContent = name;
    const value = document.createElement('td');
    value.textContent = text;
    row.append(label, value);
    return row;
  }));
  table.hidden = false;
}

// The one place that decides what can be pressed. The preflight test and a
// call would share the microphone and the network, so only one runs at a time.
function updateControls() {
  const audio = device?.audio;
  const testing = preflight !== undefined || running.has('preflight-start');
  const calling = activeCall !== undefined || running.has('call');
  const enabled = {
    'preflight-start': !testing && !calling,
    'preflight-stop': preflight !== undefined,
    setup: !device,
    signout: Boolean(device),
    'permission-check': Boolean(audio),
    'permission-request': Boolean(audio),
    microphone: Boolean(audio),
    speaker: Boolean(audio?.isOutputSelectionSupported && audio.availableOutputDevices.size > 0),
    'test-microphone': Boolean(audio),
    'test-output': Boolean(audio),
    diagnostics: Boolean(audio),
    call: Boolean(device) && !calling && !testing,
    hangup: activeCall !== undefined,
  };
  for (const [id, on] of Object.entries(enabled)) $(id).disabled = !on || running.has(id);
}

// Runs the action of a control once at a time, and reports a failure instead
// of leaving an unhandled rejection.
function handle(id, event, action) {
  const control = document.getElementById(id);
  control.addEventListener(event, async () => {
    if (running.has(id)) return;
    running.add(id);
    updateControls();
    try {
      await action();
    } catch (error) {
      log(`Failed: ${describeError(error)}`);
    } finally {
      running.delete(id);
      updateControls();
    }
  });
}

handle('preflight-start', 'click', startPreflight);
// stop() ends the test as `failed`, with code 31008.
handle('preflight-stop', 'click', () => preflight?.stop());
handle('setup', 'click', setUpAudio);
handle('signout', 'click', signOut);
handle('permission-check', 'click', checkPermission);
handle('permission-request', 'click', requestPermission);
handle('microphone', 'change', chooseMicrophone);
handle('speaker', 'change', chooseSpeaker);
handle('test-microphone', 'click', testMicrophone);
handle('test-output', 'click', testOutput);
handle('diagnostics', 'click', runDiagnostics);
handle('call', 'click', placeCall);
handle('hangup', 'click', () => activeCall?.disconnect());

$('feedback').addEventListener('submit', (event) => event.preventDefault());
handle('feedback', 'submit', () => sendFeedback(Number($('score').value), $('issue').value || undefined));
handle('feedback-skip', 'click', () => sendFeedback());

$('issue').replaceChildren(
  new Option('none', ''),
  ...Object.values(Call.FeedbackIssue).map((issue) => new Option(issue.replace(/-/g, ' '), issue)),
);
updateControls();
