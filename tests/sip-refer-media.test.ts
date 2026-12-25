// The media of a call across a far-end transfer: which connection is watched.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { MediaMonitor } from '../src/media/monitor.js';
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
  vi.restoreAllMocks();
});

async function ringingTransfer() {
  const { call, registrar } = await outgoingCall();
  const events: string[] = [];
  call.on('reconnecting', () => events.push('reconnecting'));
  call.on('reconnected', () => events.push('reconnected'));
  call.on('error', () => events.push('error'));
  call.on('warning', (name) => events.push(`warning:${name}`));
  registrar.script.inviteBehavior = { mode: 'ring-only', ringCode: 183, ringWithSdp: true };
  registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
  await vi.waitFor(() => expect(registrar.sdhs[1]?.remoteDescriptions).toHaveLength(1));
  const [previous, target] = registrar.sdhs;
  return { call, registrar, events, previous, target };
}

function reInvites(registrar: FakeRegistrar): number {
  const [first] = authenticatedInvites(registrar);
  return registrar.received.filter((message) =>
    message.method === 'INVITE' && headerOf(message, 'call-id') === headerOf(first, 'call-id') && /;tag=/.test(headerOf(message, 'to') ?? '')).length;
}

describe('the media of a call across a far-end transfer (#374)', () => {
  it('is watched on the previous connection again when the target refuses', async () => {
    const volumes = vi.spyOn(MediaMonitor.prototype, 'startVolumes');
    const { registrar, events, previous, target } = await ringingTransfer();

    registrar.rejectRingingCall();
    await vi.waitFor(() => expect(events).toContain('reconnected'));
    expect(events).toEqual(['reconnecting', 'error', 'reconnected']);
    expect(volumes.mock.lastCall).toEqual([previous.localMediaStream, previous.remoteMediaStream]);

    target.fakePeerConnection.setIceConnectionState('failed');
    expect(events).toHaveLength(3);

    registrar.script.inviteBehavior = { mode: 'answer' };
    previous.fakePeerConnection.setIceConnectionState('disconnected');
    previous.fakePeerConnection.setIceConnectionState('failed');
    await vi.waitFor(() => expect(reInvites(registrar)).toBeGreaterThan(0));
    expect(events.slice(3)).toEqual(['warning:ice-connectivity-lost', 'reconnecting']);
    previous.fakePeerConnection.setIceConnectionState('connected');
    await vi.waitFor(() => expect(events.at(-1)).toBe('reconnected'));
  });

  it('recovers a previous connection that failed while the target rang', async () => {
    const { registrar, events, previous } = await ringingTransfer();
    previous.fakePeerConnection.setIceConnectionState('failed');
    await flushMicrotasks();
    expect(events).toEqual(['reconnecting']);

    registrar.rejectRingingCall();
    await vi.waitFor(() => expect(reInvites(registrar)).toBeGreaterThan(0));
    expect(events).toEqual(['reconnecting', 'error', 'reconnected', 'reconnecting']);
  });

  it('does not restart the media of a target that has not answered', async () => {
    const { call, registrar, events, target } = await ringingTransfer();
    target.fakePeerConnection.setIceConnectionState('failed');
    await flushMicrotasks();
    expect(events).toEqual(['reconnecting']);

    target.fakePeerConnection.setIceConnectionState('connected');
    registrar.answerRingingCall();
    await vi.waitFor(() => expect(events).toEqual(['reconnecting', 'reconnected']));
    expect(call.status()).toBe('open');
  });
});
