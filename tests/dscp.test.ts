// 's `dscp` option: the audio of a call is marked high priority when
// the call establishes — on by default — and `updateOptions` changes it for
// the calls from now on.

import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import type { FakeRtpSender } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.example.com/ws';
const TO = '+18005550123';
const SID = 'CA11111111111111111111111111111111';

const devices: Device[] = [];

async function flush(): Promise<void> {
  for (let i = 0; i < 64; i += 1) {
    await Promise.resolve();
  }
  await settled();
}

function makeRig(overrides: Partial<SipTransportOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: SERVER,
    domain: DOMAIN,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  });
  const device = new Device(TOKEN, { transport });
  devices.push(device);
  return { registrar, transport, device };
}

function senderOf(registrar: FakeRegistrar, sdh = 0): FakeRtpSender {
  return registrar.sdhs[sdh].fakePeerConnection.getSenders()[0];
}

function marked(sender: FakeRtpSender): boolean {
  return sender.parameters.priority === 'high';
}

async function openOutgoing(device: Device, registrar: FakeRegistrar): Promise<Call> {
  await device.register();
  registrar.script.inviteBehavior = { mode: 'answer', ringCode: 180, ringWithSdp: false, callSid: SID };
  const call = await device.connect({ params: { To: TO } });
  await flush();
  expect(call.status()).toBe('open');
  return call;
}

afterEach(async () => {
  devices.splice(0).forEach((device) => device.destroy());
  await settled();
});

describe('the dscp option', () => {
  it('marks the audio sender of an outgoing call, and is on by default', async () => {
    const { device, registrar } = makeRig();
    await openOutgoing(device, registrar);

    const sender = senderOf(registrar);
    expect(sender.setParametersCalls).toBe(1);
    expect(sender.parameters.priority).toBe('high');
    expect(sender.parameters.encodings).toEqual([{ priority: 'high', networkPriority: 'high' }]);
  });

  it('marks the audio sender of an incoming call that is accepted', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const pending: Call[] = [];
    device.on('incoming', (call) => pending.push(call));
    registrar.sendIncomingInvite();
    await flush();

    pending[0].accept();
    await flush();
    expect(marked(senderOf(registrar))).toBe(true);
  });

  it('leaves the sender alone when it is off', async () => {
    const { device, registrar } = makeRig({ dscp: false });
    await openOutgoing(device, registrar);

    const sender = senderOf(registrar);
    expect(sender.setParametersCalls).toBe(0);
    expect(marked(sender)).toBe(false);
  });

  it('updateOptions({ dscp: false }) takes it off the calls from now on', async () => {
    const { device, registrar } = makeRig();
    device.updateOptions({ dscp: false });
    const first = await openOutgoing(device, registrar);
    expect(marked(senderOf(registrar))).toBe(false);

    first.disconnect();
    await flush();
    device.updateOptions({ dscp: true });
    const second = await device.connect({ params: { To: TO } });
    await flush();
    expect(second.status()).toBe('open');
    expect(marked(senderOf(registrar, 1))).toBe(true);
  });

  it('leaves a sender without the parameters API alone, as  does', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const pending: Call[] = [];
    device.on('incoming', (call) => pending.push(call));
    registrar.sendIncomingInvite();
    await flush();

    // The accept makes the media handler: take the API away from its sender
    // before the established call marks it.
    pending[0].accept();
    const sender = senderOf(registrar);
    // A shadow of the prototype's method: the instance has none.
    (sender as { getParameters?: unknown }).getParameters = undefined;
    await flush();

    expect(pending[0].status()).toBe('open');
    expect(sender.setParametersCalls).toBe(0);
    expect(marked(sender)).toBe(false);
  });
});
