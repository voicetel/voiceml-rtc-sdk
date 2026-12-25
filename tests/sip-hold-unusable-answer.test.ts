// A re-INVITE of this device whose answer the browser cannot apply: sip.js
// hangs up over it and still reports the acceptance.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../src/errors.js';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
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

async function outgoingCall(): Promise<{ call: Call; registrar: FakeRegistrar }> {
  const { device, registrar } = makeDevice();
  const call = await device.connect({ params: { To: 'client:bob' } });
  await waitForOpen(call);
  return { call, registrar };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
});

function eventsOf(call: Call): string[] {
  const events: string[] = [];
  call.on('disconnect', () => events.push('disconnect'));
  call.on('error', (error) => events.push(`error:${error.code}`));
  call.on('reconnected', () => events.push('reconnected'));
  return events;
}

async function callThatRefusesAnswers() {
  const { call, registrar } = await outgoingCall();
  registrar.sdhs[0].setDescription = () => Promise.reject(new Error('unusable answer'));
  return { call, registrar, events: eventsOf(call) };
}

describe('an answer to a re-INVITE that cannot be applied (#412)', () => {
  it('rejects the hold and ends the call as a media failure', async () => {
    const { call, registrar, events } = await callThatRefusesAnswers();
    await expect(call.hold()).rejects.toMatchObject({ code: ErrorCode.MediaConnectionFailed });
    await flushMicrotasks();

    expect(call.isOnHold()).toBe(false);
    expect(call.status()).toBe('closed');
    expect(events).toEqual(['disconnect', `error:${ErrorCode.MediaConnectionFailed}`]);
    expect(registrar.received.filter(({ method }) => method === 'BYE')).toHaveLength(1);
  });

  it('is no recovery when the offer was an ICE restart', async () => {
    const { registrar, events } = await callThatRefusesAnswers();
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    await vi.waitFor(() => expect(events).toContain('disconnect'));
    await flushMicrotasks();
    expect(events).toEqual(['disconnect', `error:${ErrorCode.MediaConnectionFailed}`]);
  });

  it('is no recovery when the offer asked for the dialog on a new socket', async () => {
    const { registrar, events } = await callThatRefusesAnswers();
    registrar.dropConnection();
    await vi.waitFor(() => expect(events).toContain('disconnect'), { timeout: 5_000 });
    await flushMicrotasks();
    expect(events).toEqual(['disconnect', `error:${ErrorCode.MediaConnectionFailed}`]);
  });

  it('leaves a hang-up of the far side during a hold a plain one', async () => {
    const { call, registrar } = await outgoingCall();
    const events = eventsOf(call);
    registrar.script.inviteBehavior = { mode: 'never-answer' };
    void call.hold().catch(() => undefined);
    await flushMicrotasks();
    registrar.sendRemoteBye();
    await vi.waitFor(() => expect(events).toContain('disconnect'));
    await flushMicrotasks();
    expect(events).toEqual(['disconnect']);
  });
});
