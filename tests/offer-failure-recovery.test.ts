// A local offer failure is not SIP glare. Only a real 491 or one of sip.js's
// explicit transaction conflicts may schedule another offer.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestPendingError } from 'sip.js';
import type { Session, SessionDescriptionHandlerFactory } from 'sip.js';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { VoiceMLError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const activeDevices: Device[] = [];

async function flush(turns = 100): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
}

function watch(call: Call): { events: string[]; errors: VoiceMLError[] } {
  const events: string[] = [];
  const errors: VoiceMLError[] = [];
  call.on('reconnecting', ({ code }) => events.push(`reconnecting:${code}`));
  call.on('reconnected', () => events.push('reconnected'));
  call.on('disconnect', () => events.push('disconnect'));
  call.on('error', (error) => {
    events.push(`error:${error.code}`);
    errors.push(error);
  });
  return { events, errors };
}

async function openCall() {
  vi.useFakeTimers();
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.challengeInvite = false;
  const baseFactory = registrar.sdhFactory();
  let session: Session | undefined;
  const factory: SessionDescriptionHandlerFactory = (wanted, options) => {
    session = wanted;
    return baseFactory(wanted, options);
  };
  const transport = new SipTransport({
    domain: DOMAIN,
    reconnectMinMs: 1_000,
    reconnectMaxMs: 1_000,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: factory,
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    transport,
    logLevel: 'silent',
  });
  activeDevices.push(device);
  device.on('error', () => undefined);
  const call = await device.connect({ params: { To: 'client:bob' } });
  await flush();
  expect(call.status()).toBe('open');
  const ice = registrar.sdhs[0].fakePeerConnection;
  ice.setIceConnectionState('connected');
  const offers = (): number =>
    registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length;

  const dropAndRestore = async (): Promise<void> => {
    registrar.dropConnection('network changed');
    await flush();
    transport.reconnectNow();
    await flush();
  };
  return { registrar, transport, device, call, session: session!, ice, offers, dropAndRestore, ...watch(call) };
}

function expectTerminalLocalFailure(
  call: Call,
  events: string[],
  errors: VoiceMLError[],
  fault: Error,
  firstReconnect: number,
): void {
  expect(events).toEqual([`reconnecting:${firstReconnect}`, 'disconnect', 'error:53405']);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ code: ErrorCode.MediaConnectionFailed, originalError: fault });
  expect(call.status()).toBe('closed');
}

afterEach(() => {
  activeDevices.splice(0).forEach((device) => device.destroy());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('local offer and SDP failures', () => {
  it('surfaces getDescription failure during signalling recovery without a synthetic glare retry', async () => {
    const { registrar, call, session, offers, events, errors, dropAndRestore } = await openCall();
    const fault = new Error('Local SDP encoder failed');
    vi.spyOn(registrar.sdhs[0], 'getDescription').mockRejectedValueOnce(fault);

    await dropAndRestore();

    // The offer never reached the network, and its original local failure is
    // terminal rather than a repeating 2.1-4 second synthetic glare timer.
    expect(offers()).toBe(1);
    expectTerminalLocalFailure(call, events, errors, fault, ErrorCode.SignalingConnectionDisconnected);
    expect(registrar.connectCount).toBe(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(offers()).toBe(1);
    expect(events).toHaveLength(3);
    expect(session.state).toBe('Terminated');
  });

  it('surfaces getDescription failure during an ICE restart without a later retry', async () => {
    const { registrar, call, ice, offers, events, errors } = await openCall();
    const fault = new Error('Local SDP encoder failed');
    vi.spyOn(registrar.sdhs[0], 'getDescription').mockRejectedValueOnce(fault);

    ice.setIceConnectionState('failed');
    await flush();

    expect(offers()).toBe(1);
    expectTerminalLocalFailure(call, events, errors, fault, ErrorCode.MediaConnectionFailed);

    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(offers()).toBe(1);
    expect(events).toHaveLength(3);
  });

  it('does not reserve glare handling for an unknown transaction failure', async () => {
    const { call, session, offers, events, errors, dropAndRestore } = await openCall();
    const fault = new Error('Unknown transaction failure');
    vi.spyOn(session, 'invite').mockRejectedValueOnce(fault);

    await dropAndRestore();

    expect(offers()).toBe(1);
    expectTerminalLocalFailure(call, events, errors, fault, ErrorCode.SignalingConnectionDisconnected);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offers()).toBe(1);
  });
});

describe('genuine glare and known transaction conflicts', () => {
  it('retries a real SIP 491 and recovers on the following answer', async () => {
    const { registrar, call, offers, events, errors, dropAndRestore } = await openCall();
    const deliver = registrar.handleClientMessage.bind(registrar);
    let recoveryOffers = 0;
    registrar.handleClientMessage = (raw) => {
      if (!raw.startsWith('INVITE ')) {
        deliver(raw);
        return;
      }
      recoveryOffers += 1;
      const usual = registrar.script.inviteBehavior;
      if (recoveryOffers === 1) {
        registrar.script.inviteBehavior = { mode: 'reject', status: 491, reason: 'Request Pending' };
      }
      deliver(raw);
      registrar.script.inviteBehavior = usual;
    };

    await dropAndRestore();
    expect(offers()).toBe(2);
    expect(call.status()).toBe('reconnecting');
    expect(errors).toEqual([]);

    await vi.advanceTimersByTimeAsync(4_000);
    await flush();
    expect(offers()).toBe(3);
    expect(events).toEqual(['reconnecting:53001', 'reconnected']);
    expect(call.status()).toBe('open');
    expect(errors).toEqual([]);
  });

  it.each([
    new RequestPendingError('Reinvite in progress. Please wait until complete, then try again.'),
    new Error('There is an ongoing re-INVITE client transaction.'),
    new Error('There is an ongoing re-INVITE server transaction.'),
  ])('retries the explicitly known conflict: %s', async (conflict) => {
    const { call, session, offers, events, errors, dropAndRestore } = await openCall();
    vi.spyOn(session, 'invite').mockRejectedValueOnce(conflict);

    await dropAndRestore();
    expect(offers()).toBe(1);
    expect(call.status()).toBe('reconnecting');
    expect(errors).toEqual([]);

    await vi.advanceTimersByTimeAsync(4_000);
    await flush();
    expect(offers()).toBe(2);
    expect(events).toEqual(['reconnecting:53001', 'reconnected']);
    expect(call.status()).toBe('open');
    expect(errors).toEqual([]);
  });
});
