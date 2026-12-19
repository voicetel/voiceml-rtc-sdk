// The demo page: one device, one call at a time, and every event in a log.
//
// The token is read from its field when it is used. It is not stored and
// not logged.

import { Device, isVoiceMLError } from '@voicetel.com/voiceml-rtc';

const $ = (id) => document.getElementById(id);

let device;
let call;

function log(message) {
  const time = new Date().toISOString().slice(11, 23);
  $('log').textContent += `${time}  ${message}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}

// An error's message can quote what the platform sent, which the SDK's log
// redacts and this page would not. So the page shows the code and the SDK's
// own words for it.
function describe(error) {
  return isVoiceMLError(error) ? `${error.code} ${error.name}: ${error.description}` : error.message;
}

function render() {
  $('device-state').textContent = device?.state ?? 'none';
  $('call-state').textContent = call?.status() ?? 'none';
}

function createDevice() {
  const created = new Device($('token').value.trim(), {
    sip: { server: $('server').value.trim() || undefined, domain: $('domain').value.trim() },
    closeProtection: true,
  });

  for (const event of ['registering', 'registered', 'unregistered', 'destroyed', 'tokenWillExpire']) {
    created.on(event, () => {
      log(`device ${event}`);
      render();
    });
  }
  created.on('error', (error) => {
    log(`device error ${describe(error)}`);
    render();
  });
  created.on('incoming', (incoming) => {
    log(`device incoming from ${incoming.parameters.From ?? 'unknown'}`);
    watch(incoming);
  });

  return created;
}

function currentDevice() {
  if (!device || device.state === 'destroyed') {
    device = createDevice();
  }

  return device;
}

function watch(next) {
  call = next;

  for (const event of ['accept', 'cancel', 'disconnect', 'reject', 'reconnecting', 'reconnected', 'ringing', 'mute']) {
    next.on(event, () => {
      log(`call ${event}${event === 'accept' ? ` ${next.parameters.CallSid ?? ''} ${next.codec ?? ''}` : ''}`);
      render();
    });
  }
  next.on('error', (error) => {
    log(`call error ${describe(error)}`);
    render();
  });
  render();
}

const actions = {
  register: () => currentDevice().register(),
  unregister: () => device?.unregister(),
  'update-token': () => device?.updateToken($('token').value.trim()),
  destroy: () => device?.destroy(),
  call: async () => watch(await currentDevice().connect({ params: { To: $('to').value.trim() } })),
  accept: () => call?.accept(),
  reject: () => call?.reject(),
  hangup: () => call?.disconnect(),
  mute: () => call?.mute(!call.isMuted()),
  'send-digits': () => call?.sendDigits($('digits').value.trim()),
};

for (const [id, action] of Object.entries(actions)) {
  $(id).addEventListener('click', async () => {
    try {
      await action();
    } catch (error) {
      log(`${id} refused: ${describe(error)}`);
    }
    render();
  });
}

render();
