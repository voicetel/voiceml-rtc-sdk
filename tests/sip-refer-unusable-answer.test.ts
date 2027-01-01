// A 200 whose answer the browser cannot apply: sip.js hangs up on it and still reports the acceptance.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { ErrorCode } from '../src/errors.js';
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

/** Refuses the remote description of every media handler from the given one on. */
function refuseAnswersFrom(registrar: FakeRegistrar, first: number): void {
  const push = registrar.sdhs.push.bind(registrar.sdhs);
  registrar.sdhs.push = (...sdhs) => {
    for (const sdh of sdhs) {
      if (registrar.sdhs.length >= first) {
        sdh.setDescription = () => Promise.reject(new Error('unusable answer'));
      }
    }
    return push(...sdhs);
  };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
});

describe('an answer that cannot be applied (#375)', () => {
  it('leaves the call with the previous dialog when it is the transfer target\'s', async () => {
    const { call, registrar } = await outgoingCall();
    const before = { ...call.parameters };
    const events: string[] = [];
    for (const name of ['error', 'reconnected', 'disconnect', 'accept'] as const) {
      call.on(name, () => events.push(name));
    }
    refuseAnswersFrom(registrar, 1);
    registrar.script.inviteBehavior = { mode: 'answer', callSid: 'CA33333333333333333333333333333333' };
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);

    await vi.waitFor(() => expect(events).toContain('reconnected'));
    await flushMicrotasks();
    expect(events).toEqual(['error', 'reconnected']);
    expect(call.status()).toBe('open');
    expect(call.parameters).toEqual(before);
    const [first, target] = authenticatedInvites(registrar).map((invite) => headerOf(invite, 'call-id'));
    const byes = registrar.received.filter((message) => message.method === 'BYE').map((bye) => headerOf(bye, 'call-id'));
    expect(byes).toContain(target);
    expect(byes).not.toContain(first);
    expect(registrar.sdhs[0].closed).toBe(false);
  });

  it('ends a first call once, and never opens it', async () => {
    const { device, registrar } = makeDevice();
    refuseAnswersFrom(registrar, 0);
    const events: string[] = [];
    const errors: unknown[] = [];
    const call = await device.connect({ params: { To: 'client:bob' } });
    call.on('accept', () => events.push('accept'));
    call.on('error', (error) => {
      events.push('error');
      errors.push(error);
    });
    call.on('disconnect', () => events.push('disconnect'));

    await vi.waitFor(() => expect(events).toContain('disconnect'));
    await flushMicrotasks();
    expect(events).toEqual(['disconnect', 'error']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: ErrorCode.MediaConnectionFailed });
    expect(call.status()).toBe('closed');
  });
});
