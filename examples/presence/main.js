// Busy lamps, voicemail waiting and presence: watch extensions, the own
// mailbox and other users, and publish the signed-in user's status.

import { Device, isVoiceMLError } from '@voicetel.com/voiceml-rtc';
import { createTokenRefresher } from '../browser-quickstart/token-refresh.js';
import { lampText, mailboxText, parseTargets, publishedText, resultText, statusText, subscriptionText } from './words.js';

const $ = (id) => document.getElementById(id);

/** @type {Device | undefined} */
let device;
// Whether the page asked to watch the mailbox: its state is null until the
// platform has said something, so the state alone does not tell.
let mailboxWatched = false;

function log(message) {
  $('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}

// A VoiceMLError carries a numeric code; other errors are
// mistakes in how the API was used, such as a target in another domain.
function describe(error) {
  return isVoiceMLError(error) ? `${error.code} ${error.name}: ${error.description}` : String(error?.message ?? error);
}

async function fetchToken(identity) {
  const response = await fetch(`/api/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = await response.json();
  return token;
}

// 1. Create the device and register it. The platform answers subscriptions
//    of a registered device only.
async function register() {
  const identity = $('identity').value.trim();
  $('register').disabled = true;
  let created;
  try {
    created = new Device(await fetchToken(identity), {
      logLevel: 'warn',
      // The cap across lamps, mailbox and presence together.
      maxSubscriptions: Number($('max').value),
    });
    device = created;
    $('signout').disabled = false;
    listen(created, identity);
    await created.register();
    if (device !== created) return; // signed out meanwhile
    showPanels();
  } catch (error) {
    // Do not leave a device behind that the next click would not know of.
    if (created && device === created) signOut();
    $('register').disabled = device !== undefined;
    throw error;
  }
}

// 2. Listen before watching, so that no change is missed.
function listen(created, identity) {
  created.on('registering', () => setDeviceState('registering'));
  created.on('registered', () => setDeviceState(`registered as ${created.identity}`));
  created.on('unregistered', () => setDeviceState('unregistered'));

  // Always listen for 'error': as with any EventEmitter, an unhandled one is thrown.
  created.on('error', (error) => log(`Device error ${describe(error)}`));

  // A new token for the same user makes the subscriptions again by itself.
  created.on('tokenWillExpire', createTokenRefresher(
    created,
    () => fetchToken(identity),
    (error) => log(`Token refresh failed: ${describe(error)}`),
    log,
  ));

  created.blf.on('line', (line) => {
    log(`Line ${line.target}: ${lampText(line)}, subscription ${subscriptionText(line.subscription)}`);
    render();
  });
  created.voicemail.on('change', render);
  created.presence.on('entry', (entry) => {
    log(`Presence of ${entry.target}: ${statusText(entry.status)}, subscription ${subscriptionText(entry.subscription)}`);
    render();
  });
}

// 3. Ask what the device supports. A panel that is not supported shows the
//    reason in place of its controls.
function showPanels() {
  const presence = device.presence.capabilities();
  showPanel($('blf-form'), $('blf-unsupported'), device.blf.capabilities());
  showPanel($('voicemail-controls'), $('voicemail-unsupported'), device.voicemail.capabilities());
  showPanel($('presence-form'), $('presence-unsupported'), presence.watch);
  showPanel($('publish-form'), $('publish-unsupported'), presence.publish);
  $('panels').hidden = false;
  render();
}

function showPanel(controls, message, capability) {
  const supported = capability.status === 'supported';
  controls.hidden = !supported;
  message.hidden = supported;
  message.textContent = supported ? '' : `Not supported: ${capability.reason ?? 'no reason given'}`;
}

// 4. Show what the SDK holds now. Adding and removing a watch raises no
//    event, so this also runs after each control.
function render() {
  if (!device) return;
  renderRows($('blf-lines'), device.blf, device.blf.lines, (line) => [
    { text: line.target },
    { text: lampText(line), lamp: line.state },
    { text: subscriptionText(line.subscription) },
  ]);
  renderRows($('presence-entries'), device.presence, device.presence.entries, (entry) => [
    { text: entry.target },
    { text: statusText(entry.status), lamp: entry.status },
    { text: entry.note ?? '' },
    { text: subscriptionText(entry.subscription) },
  ]);

  const mailbox = device.voicemail.state;
  $('voicemail-state').textContent = mailboxText(mailbox, mailboxWatched);
  $('voicemail-lamp').dataset.state = mailbox?.waiting ? 'waiting' : '';
  $('published').textContent = publishedText(device.presence.published);
}

// One row for each watched target. A row that is there is kept and its cells
// rewritten, so its buttons keep the focus when a lamp changes.
function renderRows(body, surface, entries, cellsOf) {
  const rows = new Map([...body.rows].map((row) => [row.dataset.target, row]));
  for (const [target, row] of rows) {
    if (!entries.has(target)) row.remove();
  }
  for (const [target, entry] of entries) {
    const cells = cellsOf(entry);
    const row = rows.get(target) ?? addRow(body, surface, target, cells.length);
    cells.forEach(({ text, lamp }, index) => {
      // Notes and names were written by somebody else: text, never HTML.
      row.cells[index].lastChild.textContent = text;
      if (lamp) row.cells[index].firstChild.dataset.state = lamp;
      row.cells[index].firstChild.hidden = !lamp;
    });
    // A refused watch is not asked for again by itself.
    row.querySelector('.retry').hidden = entry.subscription !== 'refused';
  }
}

function addRow(body, surface, target, cellCount) {
  const row = body.insertRow();
  row.dataset.target = target;
  for (let index = 0; index < cellCount; index += 1) {
    const lamp = document.createElement('span');
    lamp.className = 'lamp';
    row.insertCell().append(lamp, document.createElement('span'));
  }
  const buttons = row.insertCell();
  buttons.append(
    button('Try again', 'retry', () => control(`Ask to watch ${target}`, () => surface.watch([target]))),
    button('Remove', 'remove', () => control(`Stop watching ${target}`, () => surface.unwatch([target]))),
  );
  return row;
}

function button(text, className, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = text;
  element.addEventListener('click', guarded(action));
  return element;
}

// Runs one control and says how it went. The controls resolve with a result
// and reject only for a wrong argument, which guarded() reports. For a watch,
// 'ok' means asked for: the answer follows as the entry's subscription.
async function control(action, run) {
  const used = device;
  const result = await run();
  log(resultText(action, result));
  if (device === used) render();
  return result;
}

// 5. Add watches. Those there already are kept.
async function watchTargets(surface, input) {
  const targets = parseTargets(input.value);
  if (targets.length === 0) return;
  const { status } = await control(`Ask to watch ${targets.join(', ')}`, () => surface.watch(targets));
  if (status === 'ok') input.value = '';
}

// 6. The mailbox of the device's own address.
async function watchMailbox() {
  const used = device;
  await control('Ask to watch the mailbox', async () => {
    const result = await used.voicemail.watch();
    if (device === used && result.status === 'ok') mailboxWatched = true;
    return result;
  });
}

async function unwatchMailbox() {
  mailboxWatched = false;
  await control('Stop watching the mailbox', () => device.voicemail.unwatch());
}

// 7. The own status. It takes the place of the one published before.
async function publish() {
  const status = $('publish-status').value;
  const note = $('publish-note').value.trim();
  await control(`Publish ${statusText(status)}`, () => device.presence.publish(note ? { status, note } : { status }));
}

function signOut() {
  // destroy() ends the subscriptions and removes the published status.
  const gone = device;
  device = undefined;
  gone?.destroy();
  mailboxWatched = false;
  $('blf-lines').replaceChildren();
  $('presence-entries').replaceChildren();
  $('panels').hidden = true;
  $('register').disabled = false;
  $('signout').disabled = true;
  setDeviceState('signed out');
}

function setDeviceState(state) {
  $('device-state').textContent = state;
  // While the connection is down, lamps and entries keep their last state.
  $('stale').hidden = !device || device.state === 'registered';
  log(`Device ${state}`);
}

// Report a failed action instead of leaving an unhandled rejection.
const guarded = (action) => () => Promise.resolve().then(action).catch((error) => log(`Failed: ${describe(error)}`));

function onSubmit(form, action) {
  const run = guarded(action);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    run();
  });
}

$('register').addEventListener('click', guarded(register));
$('signout').addEventListener('click', guarded(signOut));
onSubmit($('blf-form'), () => watchTargets(device.blf, $('blf-targets')));
onSubmit($('presence-form'), () => watchTargets(device.presence, $('presence-targets')));
$('voicemail-watch').addEventListener('click', guarded(watchMailbox));
$('voicemail-unwatch').addEventListener('click', guarded(unwatchMailbox));
onSubmit($('publish-form'), publish);
$('unpublish').addEventListener('click', guarded(() => control('Remove my status', () => device.presence.unpublish())));
