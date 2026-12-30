// VoiceML RTC call controls: hold and resume, a second call, a waiting call,
// swap, and a consultation. controls.js decides which button can be used,
// outcome.js says in words what came of it.

import { Device } from '@voicetel.com/voiceml-rtc';
import { createTokenRefresher } from '../browser-quickstart/token-refresh.js';
import { answerControl, callControls, deviceControls } from './controls.js';
import { describeError, describeResult } from './outcome.js';

/** @typedef {import('@voicetel.com/voiceml-rtc').Call} Call */

const byId = (id) => document.getElementById(id);

/** @type {Device | undefined} */
let device;
/** The consultation call and the call it is about. @type {{ call: Call, original: Call } | undefined} */
let consultation;
/** Whether a control has not been answered yet. */
let busy = false;

function log(message) {
  byId('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  byId('log').scrollTop = byId('log').scrollHeight;
}

// The outcome of the last action, above the calls and in the log.
function show(message) {
  byId('result').textContent = message;
  log(message);
}

// 1. Fetch a short-lived access token from your backend (see ../token-server).
async function fetchToken(identity) {
  const response = await fetch(`/api/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = await response.json();
  return token;
}

// 2. Create and register the device. Call this from a click: browsers only
//    play audio after a user gesture.
async function register() {
  const identity = byId('identity').value.trim();
  byId('register').disabled = true;
  let own;
  try {
    const token = await fetchToken(identity);
    own = new Device(token, {
      logLevel: 'warn',
      closeProtection: true,
      // Without this, a call that arrives during another is never announced.
      allowIncomingWhileBusy: true,
    });
    device = own;
    byId('signout').disabled = false;
    listenToDevice(own, identity);
    // What the device can do is known before there is any call.
    renderCapabilities(own.capabilities);
    render();
    await own.register();
  } catch (error) {
    // Signed out while registering: there is nothing left to report.
    if (own && device !== own) return;
    show(describeError('Register', error));
    signOut();
  }
}

function listenToDevice(own, identity) {
  for (const state of ['registering', 'registered', 'unregistered']) {
    own.on(state, () => setDeviceState(state === 'registered' ? `registered as ${own.identity}` : state));
  }
  // Always listen for 'error': as with any EventEmitter, an unhandled one is thrown.
  own.on('error', (error) => show(describeError('Device', error)));
  own.on('tokenWillExpire', createTokenRefresher(
    own,
    () => fetchToken(identity),
    (error) => show(describeError('Token renewal', error)),
    log,
  ));
  // 3. A call arrives, during another one or not: it joins waitingCalls.
  own.on('incoming', (call) => {
    watch(call);
    log(`${partyOf(call)} is calling`);
    renderSoon();
  });
}

function signOut() {
  // destroy() ends every call and unregisters; a new Device is needed afterwards.
  const own = device;
  device = undefined;
  consultation = undefined;
  busy = false;
  own?.destroy();
  byId('register').disabled = false;
  byId('signout').disabled = true;
  setDeviceState('signed out');
  render();
}

function setDeviceState(state) {
  byId('device-state').textContent = state;
  log(`Device ${state}`);
}

// Who the other party is. It comes from the network: show it as text only.
function partyOf(call) {
  return call.parameters.From ?? call.customParameters.get('To') ?? 'unknown';
}

// The events that change a call's place in the lists. Hold raises none: the
// lists are drawn again when hold() has been answered.
function watch(call) {
  const note = (text) => () => {
    log(`${partyOf(call)}: ${text}`);
    renderSoon();
  };
  call.on('ringing', note('ringing'));
  call.on('accept', note('connected'));
  call.on('reconnecting', note('connection lost, reconnecting'));
  call.on('reconnected', note('reconnected'));
  call.on('cancel', note('stopped calling'));
  call.on('reject', note('declined'));
  call.on('disconnect', note('ended'));
  // A call that fails after it was placed says why here.
  call.on('error', (error) => {
    show(describeError(`Call with ${partyOf(call)}`, error));
    renderSoon();
  });
}

// 4. Every control goes through here: one at a time, and its result or its
//    error is told in words.
async function run(action, control) {
  if (!device || busy) return;
  const own = device;
  busy = true;
  show(`${action}…`);
  render();
  let outcome;
  try {
    outcome = describeResult(action, await control(own));
  } catch (error) {
    outcome = describeError(action, error);
  }
  // Signed out meanwhile: this outcome is about a device that is gone.
  if (device !== own) return;
  busy = false;
  show(outcome);
  render();
}

// The address to call, or nothing after asking for one.
function target() {
  const to = byId('to').value.trim();
  if (!to) show('Enter a number, a client or an extension to call.');
  return to;
}

function placeCall() {
  const To = target();
  if (!To) return;
  void run('Placing the call', async (own) => {
    const call = await own.connect({ params: { To } });
    watch(call);
    return { status: 'ok' };
  });
}

// 5. A second call. The active call is held first.
function addCall() {
  const To = target();
  if (!To) return;
  void run('Placing a second call', async (own) => {
    const result = await own.connectAdditional({ params: { To } });
    if (result.status === 'ok') watch(result.value);
    return result;
  });
}

// 6. A waiting call. accept() ends every other call, held ones included, so
//    it is only for a call that is alone; answerWaiting() holds them.
function answer(call) {
  void run('Answering', async (own) => {
    if (own.calls.some((other) => other.status() !== 'pending')) return own.answerWaiting(call);
    call.accept();
    return { status: 'ok' };
  });
}

// 7. Hold and resume. The promise resolves once the platform has accepted it,
//    and isOnHold() changes only then.
function setHold(call, onHold) {
  void run(onHold ? 'Hold' : 'Resume', async () => {
    await call.hold(onHold);
    return { status: 'ok' };
  });
}

// 8. A consultation: hold this call and ask somebody else something first.
function consult(original) {
  const To = target();
  if (!To) return;
  void run('Consulting', async (own) => {
    const result = await own.consult(original, { params: { To } });
    if (result.status === 'ok') {
      watch(result.value);
      consultation = { call: result.value, original };
    }
    return result;
  });
}

function cancelConsult() {
  if (!consultation) return;
  const { call } = consultation;
  void run('Ending the consultation', async (own) => {
    try {
      return await own.cancelConsult(call);
    } finally {
      // Over even if the first call could not be resumed: it is then still
      // on hold in the list, with its own button.
      if (device === own) consultation = undefined;
    }
  });
}

// A consultation the far end finished or refused leaves the first call on
// hold, and cancelConsult() still resumes it. With nothing to resume it is over.
function settleConsultation() {
  if (!consultation || consultation.call.status() !== 'closed') return;
  const { original } = consultation;
  if (original.status() === 'closed' || !original.isOnHold()) consultation = undefined;
}

function consultationState() {
  if (!consultation) return 'none';
  const { call, original } = consultation;
  if (call.status() === 'closed') return `with ${partyOf(call)} is over; ${partyOf(original)} is still on hold`;
  return `with ${partyOf(call)}, about ${partyOf(original)}`;
}

// 9. Drawing the page from the device's own lists.

// Some events are raised just before the call's status changes ('reconnected'
// is one), so listeners draw once the SDK has finished.
function renderSoon() {
  queueMicrotask(render);
}

const viewOf = (call) => ({ status: call.status(), onHold: call.isOnHold() });

function render() {
  settleConsultation();
  byId('consult-state').textContent = consultationState();

  const calls = device?.calls ?? [];
  const views = new Map(calls.map((call) => [call, viewOf(call)]));
  const view = device && {
    capabilities: device.capabilities,
    busy,
    calls: [...views.values()],
    consulting: consultation !== undefined,
  };

  const controls = view ? deviceControls(view) : {};
  apply('call', controls.call);
  apply('add-call', controls.addCall);
  apply('cancel-consult', controls.cancelConsult);
  apply('complete-transfer', controls.completeTransfer);
  apply('three-way', controls.threeWay);

  const callRow = (call) => {
    const { hold, swap, consult: consulting } = callControls(view, views.get(call));
    const held = call.isOnHold();
    return row(`${partyOf(call)}: ${call.status()}${held ? ', on hold' : ''}`, [
      button(held ? 'Resume' : 'Hold', hold, () => setHold(call, !held)),
      button('Swap to this call', swap, () => void run('Swapping', (own) => own.swapCall(call))),
      button('Consult', consulting, () => consult(call)),
      button('Hang up', undefined, () => call.disconnect()),
    ]);
  };
  const waitingRow = (call) => row(`${partyOf(call)} is calling`, [
    button('Answer', answerControl(view), () => answer(call)),
    button('Decline', undefined, () => call.reject()),
  ]);

  fill('active', (device?.activeCalls ?? []).map(callRow));
  fill('held', (device?.heldCalls ?? []).map(callRow));
  fill('waiting', (device?.waitingCalls ?? []).map(waitingRow));
}

// An unsupported control stays on the page, disabled, with the reason beside
// it. One that only has to wait has its reason in the tooltip.
function apply(id, control) {
  byId(id).disabled = !control?.enabled;
  byId(id).title = control?.reason ?? 'Register first.';
  const reason = byId(`${id}-reason`);
  if (reason) reason.textContent = control && !control.supported ? `Not supported: ${control.reason}` : '';
}

// Untrusted text reaches the page through textContent only.
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function button(label, control, action) {
  const node = element('button', label);
  node.addEventListener('click', action);
  if (!control) return [node];
  node.disabled = !control.enabled;
  node.title = control.reason;
  return control.supported ? [node] : [node, element('small', `Not supported: ${control.reason} `)];
}

function row(text, buttons) {
  const node = element('li', `${text} `);
  node.append(...buttons.flat());
  return node;
}

function fill(id, rows) {
  byId(id).replaceChildren(...(rows.length > 0 ? rows : [element('li', 'none')]));
}

function renderCapabilities(capabilities) {
  fill('capabilities', Object.entries(capabilities).map(([name, { supported, reason }]) => (
    element('li', supported ? `${name}: supported` : `${name}: not supported. ${reason}`)
  )));
}

byId('register').addEventListener('click', () => void register());
byId('signout').addEventListener('click', () => {
  signOut();
  show('Signed out');
});
byId('call').addEventListener('click', placeCall);
byId('add-call').addEventListener('click', addCall);
byId('cancel-consult').addEventListener('click', cancelConsult);
// The two below resolve `unsupported` today and change nothing. Their buttons
// follow device.capabilities, so they stay disabled as long as that is so.
byId('complete-transfer').addEventListener('click', () => {
  if (consultation) void run('Completing the transfer', (own) => own.completeConsultTransfer(consultation.call));
});
byId('three-way').addEventListener('click', () => {
  void run('Three-way call', (own) => own.startThreeWay(...own.calls.filter((call) => call.status() === 'open')));
});
render();
