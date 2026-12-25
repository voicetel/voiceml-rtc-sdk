// What an application sends while a far-end transfer has no dialog to carry it.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

function makeDevice() {
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.inviteBehavior = {
    mode: 'answer',
    callSid: 'CA11111111111111111111111111111111',
    accountSid: 'AC11111111111111111111111111111111',
  };
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport });
  devices.push(device);
  return { device, registrar };
}

function authenticatedInvites(registrar: FakeRegistrar) {
  return registrar.received.filter((message) => message.method === 'INVITE' && headerOf(message, 'Proxy-Authorization'));
}

async function outgoingCall(): Promise<{ call: Call; registrar: FakeRegistrar }> {
  const { device, registrar } = makeDevice();
  const call = await device.connect({ params: { To: 'client:bob' } });
  await waitForOpen(call);
  return { call, registrar };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
});

describe('what is sent while a far-end transfer is in progress (#373)', () => {
  it.each(['answers', 'refuses'] as const)('goes out once the target %s, and blocks nothing after it', async (outcome) => {
    const { call, registrar } = await outgoingCall();
    const reconnected = vi.fn();
    const messageSent = vi.fn();
    call.on('reconnected', reconnected);
    call.on('error', () => undefined);
    call.on('messageSent', messageSent);
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.waitFor(() => expect(authenticatedInvites(registrar)).toHaveLength(2));

    call.sendDigits('1');
    call.sendMessage({ content: { hello: 'there' }, messageType: 'user-defined-message' });
    await flushMicrotasks();
    expect(messageSent).not.toHaveBeenCalled();

    if (outcome === 'answers') {
      registrar.answerRingingCall();
    } else {
      registrar.rejectRingingCall();
    }
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    call.sendDigits('2');

    const dialog = registrar.sdhs[outcome === 'answers' ? 1 : 0];
    await vi.waitFor(() => expect(dialog.dtmfSent).toEqual(['1', '2']), { timeout: 3_000 });
    await vi.waitFor(() => expect(messageSent).toHaveBeenCalledOnce());
    const message = registrar.received.find((each) => each.method === 'MESSAGE')!;
    const invite = authenticatedInvites(registrar)[outcome === 'answers' ? 1 : 0];
    expect(headerOf(message, 'call-id')).toBe(headerOf(invite, 'call-id'));
  });
});
