// A far-end transfer whose target never answers, or whose socket goes first.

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

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
  vi.useRealTimers();
});

function eventsOf(call: Call): string[] {
  const events: string[] = [];
  call.on('error', (error) => events.push(`error:${error.code}`));
  call.on('reconnecting', (error) => events.push(`reconnecting:${error.code}`));
  call.on('reconnected', () => events.push('reconnected'));
  call.on('disconnect', () => events.push('disconnect'));
  return events;
}

function sentIn(registrar: FakeRegistrar, invite: number, method: string): number {
  const callId = headerOf(authenticatedInvites(registrar)[invite], 'call-id');
  return registrar.received.filter((message) => message.method === method && headerOf(message, 'call-id') === callId).length;
}

describe('a far-end transfer whose target INVITE gets no answer (#378)', () => {
  it('returns to the previous dialog after the deadline, and cancels the INVITE', async () => {
    const { call, registrar } = await outgoingCall();
    const events = eventsOf(call);
    const from = call.parameters.From;
    registrar.script.inviteBehavior = { mode: 'never-answer' };
    vi.useFakeTimers();
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(authenticatedInvites(registrar)).toHaveLength(2);
    expect(events).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(events).toEqual([
      `reconnecting:${ErrorCode.SignalingConnectionError}`,
      `error:${ErrorCode.SignalingConnectionError}`,
      'reconnected',
    ]);
    expect(call.status()).toBe('open');
    expect(call.parameters.From).toBe(from);
    expect(sentIn(registrar, 0, 'BYE')).toBe(0);
    expect(registrar.sdhs[1].closed).toBe(true);

    // A CANCEL waits for a provisional response (RFC 3261, 9.1). Neither it
    // nor the 487 that follows is the end of the call.
    registrar.ringUnansweredInvite();
    await vi.advanceTimersByTimeAsync(100);
    expect(sentIn(registrar, 1, 'CANCEL')).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(3);
    expect(call.status()).toBe('open');
  });

  it('recovers the previous dialog when the socket goes while the target rings', async () => {
    const { call, registrar } = await outgoingCall();
    const events = eventsOf(call);
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.waitFor(() => expect(authenticatedInvites(registrar)).toHaveLength(2));
    await flushMicrotasks();
    const messageSent = vi.fn();
    call.on('messageSent', messageSent);
    call.sendMessage({ content: 'kept', messageType: 'user-defined-message' });
    const offers = sentIn(registrar, 0, 'INVITE');

    registrar.script.inviteBehavior = { mode: 'answer' };
    registrar.dropConnection();
    await vi.waitFor(() => expect(events).toContain('reconnected'), { timeout: 5_000 });
    expect(events).toEqual([
      `reconnecting:${ErrorCode.SignalingConnectionError}`,
      `error:${ErrorCode.SignalingConnectionDisconnected}`,
      `reconnecting:${ErrorCode.SignalingConnectionDisconnected}`,
      'reconnected',
    ]);
    expect(sentIn(registrar, 0, 'INVITE')).toBeGreaterThan(offers);
    expect(sentIn(registrar, 0, 'BYE')).toBe(0);
    expect(sentIn(registrar, 1, 'CANCEL')).toBe(1);
    await vi.waitFor(() => expect(messageSent).toHaveBeenCalledOnce());
    expect(call.status()).toBe('open');
  });
});
