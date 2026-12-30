// Text messages outside a call: register, take the texts that arrive, send
// one, and follow its receipts. Texts are saved in this browser, because the
// platform lets go of a text once the page has taken it.

import { Device, isVoiceMLError } from '@voicetel.com/voiceml-rtc';
import { createTokenRefresher } from '../browser-quickstart/token-refresh.js';
import { canRetry, inWords, nextStatus, statusOf } from './text-status.js';
import { bySender, openTextStore } from './text-store.js';

const $ = (id) => document.getElementById(id);

/** @type {Device | undefined} */
let device;
/** @type {ReturnType<typeof openTextStore> | undefined} */
let store;

function log(message) {
  $('log').textContent += `${new Date().toLocaleTimeString()}  ${message}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}

// The message of a VoiceMLError starts with its name and code.
function describe(error) {
  return isVoiceMLError(error) ? error.message : String(error?.message ?? error);
}

// Fetch a short-lived access token from your backend (see ../token-server).
async function fetchToken(identity) {
  const response = await fetch(`/api/token?identity=${encodeURIComponent(identity)}`);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = await response.json();
  return token;
}

async function register() {
  const identity = $('identity').value.trim();
  $('register').disabled = true;
  let created;
  try {
    created = new Device(await fetchToken(identity), { logLevel: 'warn' });
    device = created;
    store = openTextStore(localStorage, identity);
    listen(created, identity);
    // 1. Set the handler before register(): the texts the platform stored
    //    arrive with the registration.
    if (created.messages.isSupported) {
      applyHandler();
    } else {
      log('Texts are unsupported: the transport of this device carries none.');
    }
    settleInterrupted();
    render();
    await created.register();
  } catch (error) {
    // Start again with a new device, unless the user signed out meanwhile.
    if (device === created) signOut();
    throw error;
  }
}

function listen(created, identity) {
  created.on('registering', () => setDeviceState('registering'));
  created.on('registered', () => setDeviceState(`registered as ${created.identity}`));
  created.on('unregistered', () => setDeviceState('unregistered'));

  // Always listen for 'error': as with any EventEmitter, an unhandled one is thrown.
  created.on('error', (error) => log(`Device error: ${describe(error)}`));

  created.on('tokenWillExpire', createTokenRefresher(
    created,
    () => fetchToken(identity),
    (error) => log(`Token refresh failed: ${describe(error)}`),
    log,
  ));

  // This page takes no calls. Ignored here, a call still rings elsewhere.
  created.on('incoming', (call) => call.ignore());

  created.messages.on('receipt', guarded(takeReceipt));
}

// 2. With a handler this device takes texts. With none it refuses them, and
//    the platform keeps them.
function applyHandler() {
  device?.messages.setHandler($('take').checked ? takeText : null);
}

// 3. A text counts as taken once this returns, so it is saved first. If saving
//    throws, the platform keeps the text and delivers it again later.
function takeText(message) {
  let isNew;
  try {
    isNew = store.addReceived(message);
  } catch (error) {
    log(`A text could not be saved, so the platform keeps it: ${describe(error)}`);
    throw error;
  }
  // The SDK hides a repeat within one page. After a reload, the store does.
  log(isNew ? `Text from ${message.sender}` : `Text from ${message.sender} delivered again: already saved`);
  render();
}

// 4. Send a text under an ID of our own. A receipt can arrive before send()
//    resolves, and sending again with the same ID lets the recipient's
//    application tell that it is the same text.
async function sendNew() {
  const to = $('to').value.trim();
  const text = $('text').value;
  if (!store || !to || !text) {
    log('Enter a number or an extension, and a text.');
    return;
  }
  const id = crypto.randomUUID();
  store.addSent({ id, to, text, status: 'sending' });
  $('text').value = '';
  await send({ id, to, text });
}

async function send({ id, to, text }) {
  const { messages } = device;
  const own = store;
  render();
  let status = 'sent';
  let reason;
  try {
    await messages.send(to, text, { id });
  } catch (error) {
    status = statusOf(error);
    reason = describe(error);
    log(`Text to ${to} ${inWords(status)} (${reason})`);
  }
  own.updateSent(id, (sent) => settled(sent, status, reason));
  render();
}

// 5. Receipts say what became of a text: delivered, read or failed.
async function takeReceipt({ id, from, status }) {
  const known = store.updateSent(id, (sent) => settled(sent, status));
  log(known ? `Receipt from ${from}: ${status}` : `Receipt from ${from} for a text that is not saved here: ${status}`);
  render();
}

// The status moves forward only, and a reason goes with the status it explains.
function settled(sent, arrived, reason) {
  const status = nextStatus(sent.status, arrived);
  return status === arrived ? { status, reason } : {};
}

async function retry({ id, to, text }) {
  store.updateSent(id, () => ({ status: 'sending', reason: undefined }));
  await send({ id, to, text });
}

// A text still 'sending' in the store was cut off by a reload or a sign-out.
function settleInterrupted() {
  for (const { id, status } of store.read().sent) {
    if (status === 'sending') store.updateSent(id, () => ({ status: 'unanswered' }));
  }
}

// 6. Tell the sender that a text was read. A saved text will do. markRead()
//    sends nothing when the sender did not ask.
async function markRead(message) {
  store.markRead(message);
  device.messages.markRead(message);
  render();
}

function signOut() {
  // destroy() unregisters; a new Device is needed afterwards.
  device?.destroy();
  device = undefined;
  store = undefined;
  setDeviceState('signed out');
}

function setDeviceState(state) {
  $('device-state').textContent = state;
  log(`Device ${state}`);
  render();
}

// Everything a sender wrote goes in as text, never as HTML.
function element(name, text, className = '') {
  const node = document.createElement(name);
  node.textContent = text;
  node.className = className;
  return node;
}

function button(label, action) {
  const node = element('button', label);
  node.addEventListener('click', guarded(action));
  return node;
}

function sentItem(sent) {
  const item = document.createElement('li');
  const status = sent.reason ? `${inWords(sent.status)} (${sent.reason})` : inWords(sent.status);
  item.append(element('div', `To ${sent.to}`), element('div', sent.text, 'text'), element('div', status, 'note'));
  if (canRetry(sent.status)) item.append(button('Send again', () => retry(sent)));
  return item;
}

function receivedItem(message) {
  const item = document.createElement('li');
  const notes = [
    message.sentAt && `sent ${new Date(message.sentAt).toLocaleString()}`,
    ...message.media.map(({ type }) => `links to ${type}`),
    !message.wantsReadReceipt && 'no read receipt asked for',
    message.isRead && 'read',
  ];
  item.append(element('div', message.text, 'text'), element('div', notes.filter(Boolean).join(' · '), 'note'));
  if (!message.isRead) item.append(button('Mark as read', () => markRead(message)));
  return item;
}

function senderSection([from, messages]) {
  const section = document.createElement('section');
  const list = document.createElement('ul');
  list.append(...messages.map(receivedItem));
  // Reply to `from` as it is. For an SMS it leads back to the sender's phone.
  const reply = button('Reply', async () => {
    $('to').value = from;
    $('text').focus();
  });
  section.append(element('h2', messages[0].sender), reply, list);
  return section;
}

function render() {
  const { received, sent } = store?.read() ?? { received: [], sent: [] };
  $('register').disabled = Boolean(device);
  $('signout').disabled = !device;
  $('clear').disabled = !store;
  $('send').disabled = !(device?.state === 'registered' && device.messages.isSupported);
  $('sent').replaceChildren(...sent.map(sentItem));
  $('received').replaceChildren(...[...bySender(received)].map(senderSection));
}

// Report a failed action instead of leaving an unhandled rejection.
const guarded = (action) => (...args) => action(...args).catch((error) => log(`Failed: ${describe(error)}`));

$('register').addEventListener('click', guarded(register));
$('signout').addEventListener('click', guarded(async () => signOut()));
$('send').addEventListener('click', guarded(sendNew));
$('take').addEventListener('change', guarded(async () => {
  if (!device?.messages.isSupported) return;
  applyHandler();
  log($('take').checked
    ? 'Taking texts. Those the platform kept arrive after a later registration: sign out and register again.'
    : 'Not taking texts: the platform keeps them.');
}));
$('clear').addEventListener('click', guarded(async () => {
  store.clear();
  render();
}));
// Another tab with the same identity changed the saved texts.
window.addEventListener('storage', (event) => {
  if (event.key === store?.key) render();
});
