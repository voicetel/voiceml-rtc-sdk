// The REGISTER exchange: what a failed one reports and what follows it, and
// what it leaves behind on the registerer sip.js keeps.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode, VoiceMLError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const NOW = Math.floor(Date.now() / 1000);
const tokenOf = (hours: number): string => tokenExpiringAt(NOW + hours * 3600, 'alice');
const devices: Device[] = [];

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    domain: DOMAIN,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenOf(1), { transport, logLevel: 'silent' });
  const errors: VoiceMLError[] = [];
  device.on('error', (error) => errors.push(error));
  devices.push(device);

  return { registrar, transport, device, errors };
}

/** Leaves every REGISTER unanswered until the returned function is called. */
function dropRegisters(registrar: FakeRegistrar): () => void {
  const deliver = registrar.handleClientMessage.bind(registrar);
  const spy = vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
    if (!raw.startsWith('REGISTER ')) {
      deliver(raw);
    }
  });
  return () => spy.mockRestore();
}

interface Listeners {
  listeners: unknown[];
}

/** The listeners sip.js holds for this transport's registerer. */
function listenerCounts(transport: SipTransport): number[] {
  const { registerer } = transport as unknown as {
    registerer: { stateChange: Listeners; waitingChange: Listeners };
  };
  return [registerer.stateChange.listeners.length, registerer.waitingChange.listeners.length];
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a re-REGISTER with a new token that fails', () => {
  it.each([
    ['500', { status: 500, reason: 'Server Internal Error' }],
    ['503', { status: 503, reason: 'Service Unavailable' }],
    ['408', { status: 408, reason: 'Request Timeout' }],
  ])('is tried again after a %s', async (_, registerReject) => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();

    registrar.script.registerReject = registerReject;
    device.updateToken(tokenOf(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(device.state).toBe('unregistered');
    expect(errors).toHaveLength(1);

    registrar.script.registerReject = undefined;
    await vi.advanceTimersByTimeAsync(100);
    expect(device.state).toBe('registered');
    expect(errors).toHaveLength(1);
  });

  it('is tried again when its answer is lost', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();

    const restore = dropRegisters(registrar);
    device.updateToken(tokenOf(2));
    // sip.js gives a request up after 32 seconds.
    await vi.advanceTimersByTimeAsync(32_000);
    expect(device.state).toBe('unregistered');
    expect(errors).toHaveLength(1);

    restore();
    await vi.advanceTimersByTimeAsync(100);
    expect(device.state).toBe('registered');
  });

  it('is not tried again once the token itself is refused as expired', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();

    registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 31205 };
    device.updateToken(tokenOf(2));
    await vi.advanceTimersByTimeAsync(0);
    registrar.received.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(errors.map((error) => error.code)).toEqual([ErrorCode.AccessTokenExpiredVoice]);
    expect(registrar.received.filter((message) => message.method === 'REGISTER')).toEqual([]);
  });
});

describe('a token replaced while its REGISTER is unanswered', () => {
  it.each([31205, 20104])('is refused with %i without a word, and the new one keeps its expiry notice', async (errorCode) => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();
    const notices = vi.fn();
    device.on('tokenWillExpire', notices);
    // Holds the REGISTER signed with the second token.
    const deliver = registrar.handleClientMessage.bind(registrar);
    const second = tokenOf(2);
    let held: string | undefined;
    const spy = vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
      if (raw.includes(second)) {
        held = raw;
      } else {
        deliver(raw);
      }
    });
    device.updateToken(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(held).toBeDefined();

    // Ten minutes, not hours: fake timers fire every keepalive and
    // re-registration on the way to the notice, and hours of them took this
    // test past the 5 s timeout under the coverage run.
    device.updateToken(tokenExpiringAt(NOW + 600, 'alice'));
    spy.mockRestore();
    registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode };
    deliver(held!);
    registrar.script.registerReject = undefined;
    await vi.advanceTimersByTimeAsync(0);

    expect(errors).toEqual([]);
    expect(device.state).toBe('registered');
    await vi.advanceTimersByTimeAsync(600_000 - 60_000);
    expect(notices).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(55_000);
    expect(notices).toHaveBeenCalledTimes(1);
  });
});

describe('a socket that drops with a REGISTER unanswered', () => {
  it('is reported once by the first registration, with the reason', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    const restore = dropRegisters(registrar);
    const registering = device.register();
    await vi.advanceTimersByTimeAsync(0);

    registrar.dropConnection('closed (code: 1006)');
    await expect(registering).rejects.toMatchObject({
      code: ErrorCode.SignalingConnectionClosed,
      message: 'ConnectionError (31005): A connection error occurred during the call',
    });

    expect(device.state).toBe('unregistered');
    expect(errors.map((error) => error.code)).toEqual([ErrorCode.SignalingConnectionClosed]);
    // The message the SDK gives it. What the transport said of the socket
    // is on the cause.
    expect(errors[0].message).toBe('ConnectionError (31005): A connection error occurred during the call');
    expect(errors[0].originalError).toMatchObject({ message: 'closed (code: 1006)' });

    restore();
    await vi.advanceTimersByTimeAsync(100);
    expect(device.state).toBe('registered');
    expect(errors).toHaveLength(1);
  });

  it('is reported once by a registration with a new token', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();
    const restore = dropRegisters(registrar);
    device.updateToken(tokenOf(2));
    await vi.advanceTimersByTimeAsync(0);

    registrar.dropConnection();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors.map((error) => error.code)).toEqual([ErrorCode.SignalingConnectionClosed]);

    restore();
    await vi.advanceTimersByTimeAsync(100);
    expect(device.state).toBe('registered');
  });
});

describe('a registerer used for many exchanges', () => {
  it('keeps no listener of those that are over', async () => {
    const { device, transport, registrar, errors } = makeRig();
    await device.register();
    const before = listenerCounts(transport);

    for (let hours = 2; hours < 14; hours += 1) {
      registrar.received.length = 0;
      device.updateToken(tokenOf(hours));
      await vi.waitFor(() =>
        expect(registrar.received.filter((message) => message.method === 'REGISTER')).toHaveLength(2),
      );
    }
    await vi.waitFor(() => expect(listenerCounts(transport)).toEqual(before));

    expect(device.state).toBe('registered');
    expect(errors).toEqual([]);
  });
});
