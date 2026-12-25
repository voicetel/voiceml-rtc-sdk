// What the call was before a far-end transfer, held or placed by the other side, in its new dialog.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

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

async function incomingCall(): Promise<{ call: Call; registrar: FakeRegistrar }> {
  const { device, registrar } = makeDevice();
  await device.register();
  let call: Call | undefined;
  device.on('incoming', (incoming) => {
    call = incoming;
    call.accept();
  });
  registrar.sendIncomingInvite({ from: 'bob', callSid: 'CA22222222222222222222222222222222' });
  await vi.waitFor(() => expect(call).toBeDefined());
  await waitForOpen(call!);
  return { call: call!, registrar };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const directions = (body: string) => [...body.matchAll(/^a=(sendonly|recvonly|sendrecv|inactive)$/gm)].map(([, direction]) => direction);

async function transfer(call: Call, registrar: FakeRegistrar, which: 'incoming' | 'outgoing'): Promise<void> {
  const reconnected = vi.fn();
  call.on('reconnected', reconnected);
  registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { which });
  await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
}

describe('the state of a call after a far-end transfer (#379)', () => {
  it('is held on the wire too, when it was held', async () => {
    const { call, registrar } = await outgoingCall();
    await call.hold();
    await transfer(call, registrar, 'outgoing');

    expect(call.isOnHold()).toBe(true);
    expect(directions(authenticatedInvites(registrar).at(-1)!.body)).toEqual(['sendonly']);
    expect(registrar.sdhs[1].audioTrack.enabled).toBe(false);

    await call.hold(false);
    expect(directions(authenticatedInvites(registrar).at(-1)!.body)).toEqual(['sendrecv']);
    expect(registrar.sdhs[1].audioTrack.enabled).toBe(true);
  });

  it('is not held when it was not', async () => {
    const { call, registrar } = await outgoingCall();
    await transfer(call, registrar, 'outgoing');
    expect(call.isOnHold()).toBe(false);
    expect(directions(authenticatedInvites(registrar).at(-1)!.body)).toEqual(['sendrecv']);
  });

  it('waits after a glare as the side that placed the new dialog', async () => {
    const { call, registrar } = await incomingCall();
    await transfer(call, registrar, 'incoming');
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.useFakeTimers();
    registrar.script.inviteBehavior = { mode: 'reject', status: 491, reason: 'Request Pending' };
    registrar.sdhs[1].fakePeerConnection.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(50);
    const offers = authenticatedInvites(registrar).length;
    expect(offers).toBe(2);

    // The side that placed a dialog waits 2.1 to 4 seconds, the other up to 2.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(authenticatedInvites(registrar)).toHaveLength(offers);
    await vi.advanceTimersByTimeAsync(150);
    expect(authenticatedInvites(registrar)).toHaveLength(offers + 1);
  });
});
