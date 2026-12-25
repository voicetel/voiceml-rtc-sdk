// The signalling connection dropping, and everything that brings it back:
// the automatic retry, and what the application asks for in the meantime.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode, VoiceMLError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf, parseDigestHeader } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

async function flush(turns = 64): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await settled();
}

function makeRig(overrides: Partial<SipTransportOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  });
  const device = new Device(TOKEN, { transport });
  const errors: VoiceMLError[] = [];
  device.on('error', (error) => errors.push(error));
  devices.push(device);

  return { registrar, transport, device, errors };
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('placing a call after the socket dropped', () => {
  it('reconnects a device that never registered', async () => {
    const { device, registrar } = makeRig();
    const first = await device.connect({ params: { To: '+15550001111' } });
    await flush();
    expect(first.status()).toBe('open');
    first.disconnect();
    await flush();

    registrar.dropConnection();
    await flush();

    const second = await device.connect({ params: { To: '+15550001111' } });
    const callErrors: VoiceMLError[] = [];
    second.on('error', (error) => callErrors.push(error));
    await flush();

    expect(callErrors).toEqual([]);
    expect(second.status()).toBe('open');
    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('unregistered');
  });

  it('waits for a first connection that cannot be opened, and places the call once there is one', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    registrar.script.connectError = new Error('network unreachable');
    let placed: Call | undefined;
    void device.connect().then((call) => (placed = call));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(placed).toBeUndefined();
    expect(device.calls).toEqual([]);
    expect(errors.length).toBeGreaterThan(1);
    expect(new Set(errors.map((error) => error.code))).toEqual(new Set([ErrorCode.UnknownError, ErrorCode.SignalingConnectionClosed]));
    await expect(device.connect()).rejects.toThrow('A Call is already active');

    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();

    expect(placed?.status()).toBe('open');
    expect(device.calls).toEqual([placed]);
  });

  it('gives a connect() that waits up when the device is destroyed', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    registrar.script.connectError = new Error('network unreachable');
    const connecting = expect(device.connect()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(500);

    device.destroy();
    await connecting;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('an attempt to open the socket that several wait for', () => {
  const PAIR = [ErrorCode.UnknownError, ErrorCode.SignalingConnectionClosed];

  it('is reported once for a register() and a connect() made together', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig({ reconnectMinMs: 1_000, reconnectMaxMs: 2_000, reconnectJitter: false });
    registrar.script.connectError = new Error('network unreachable');
    const registering = device.register();
    const connecting = device.connect();
    await flush();
    expect(errors.map(({ code }) => code)).toEqual(PAIR);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(errors.map(({ code }) => code)).toEqual([...PAIR, ...PAIR]);

    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(2_000);
    await registering;
    const call = await connecting;
    await vi.advanceTimersByTimeAsync(100);
    expect(call.status()).toBe('open');
    expect(errors).toHaveLength(4);
  });

  it('is reported once for a register() that joins a reconnect in flight', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig({ reconnectMinMs: 1_000, reconnectMaxMs: 2_000, reconnectJitter: false });
    await device.register();
    registrar.dropConnection();
    await flush();
    errors.length = 0;

    // The open of the reconnect takes its time, and then fails.
    let fail!: (error: Error) => void;
    registrar.script.connectGate = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(registrar.connectCount).toBe(2);
    const registering = device.register();
    await flush();
    registrar.script.connectGate = undefined;
    fail(new Error('network unreachable'));
    await flush();
    expect(errors.map(({ code }) => code)).toEqual(PAIR);

    await vi.advanceTimersByTimeAsync(2_000);
    await registering;
    expect(registrar.connectCount).toBe(3);
    expect(device.state).toBe('registered');
    expect(errors).toHaveLength(2);
  });
});

describe('register() after the socket dropped', () => {
  it('reconnects at once, without waiting for the automatic retry', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig({ reconnectMinMs: 60_000, reconnectMaxMs: 60_000 });
    await device.register();
    registrar.dropConnection();
    await flush();
    expect(device.state).toBe('unregistered');
    errors.length = 0;

    await device.register();

    expect(device.state).toBe('registered');
    expect(errors).toEqual([]);
    expect(registrar.connectCount).toBe(2);
  });

  it('waits, registering, for a connection that cannot be opened yet', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();
    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();
    await flush();
    errors.length = 0;

    let done = false;
    void device.register().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);
    expect(device.state).toBe('registering');
    expect(errors.length).toBeGreaterThan(1);
    expect(new Set(errors.map((error) => error.code))).toEqual(new Set([ErrorCode.UnknownError, ErrorCode.SignalingConnectionClosed]));

    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();

    expect(done).toBe(true);
    expect(device.state).toBe('registered');
  });

  it('rejects one that waited when the registration is refused once connected', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    registrar.script.connectError = new Error('network unreachable');
    const registering = expect(device.register()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });
    await vi.advanceTimersByTimeAsync(300);
    errors.length = 0;

    registrar.script.connectError = undefined;
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    await vi.advanceTimersByTimeAsync(1_000);
    await registering;

    expect(device.state).toBe('unregistered');
    expect(errors.map((error) => error.code)).toEqual([ErrorCode.SignalingConnectionError]);
  });
});

/** The REGISTER requests the registrar received. */
function registers(registrar: FakeRegistrar) {
  return registrar.received.filter((message) => message.method === 'REGISTER');
}

/** Leaves REGISTER requests unanswered until the returned function is called. */
function holdRegisters(registrar: FakeRegistrar): () => void {
  const deliver = registrar.handleClientMessage.bind(registrar);
  const held: string[] = [];
  const spy = vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
    if (raw.startsWith('REGISTER ')) {
      held.push(raw);
    } else {
      deliver(raw);
    }
  });

  return () => {
    spy.mockRestore();
    for (const raw of held.splice(0)) {
      deliver(raw);
    }
  };
}

const tokenOf = (registrar: FakeRegistrar): string | undefined => {
  const header = headerOf(registers(registrar).at(-1)!, 'authorization');
  return header === undefined ? undefined : parseDigestHeader(header).token;
};

describe('requests that overlap', () => {
  it('makes one REGISTER exchange of two wake-ups', async () => {
    const { device, transport, registrar, errors } = makeRig({ reconnectMinMs: 60_000 });
    await device.register();
    registrar.dropConnection();
    await flush();
    errors.length = 0;
    registrar.received.length = 0;

    transport.reconnectNow();
    transport.reconnectNow();
    await flush();

    expect(device.state).toBe('registered');
    expect(errors).toEqual([]);
    // One exchange: the request, and the same one answering the challenge.
    expect(registers(registrar)).toHaveLength(2);
    expect(registrar.connectCount).toBe(2);
  });

  it('reports a failed reconnect once when two wake-ups asked for it', async () => {
    const { device, transport, registrar, errors } = makeRig({ reconnectMinMs: 60_000 });
    await device.register();
    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();
    await flush();
    errors.length = 0;

    transport.reconnectNow();
    transport.reconnectNow();
    await flush();

    // One attempt, which raises both of its errors.
    expect(errors.map((error) => error.code)).toEqual([ErrorCode.UnknownError, ErrorCode.SignalingConnectionClosed]);
  });

  it('leaves a registration under way alone when the page wakes', async () => {
    const { device, transport, registrar, errors } = makeRig();
    const release = holdRegisters(registrar);
    const registering = device.register();
    await vi.waitFor(() => expect(registrar.connectCount).toBe(1));
    await flush();

    transport.reconnectNow();
    await flush();
    release();
    await registering;
    await flush();

    expect(device.state).toBe('registered');
    expect(errors).toEqual([]);
    expect(registers(registrar)).toHaveLength(2);
  });

  it('registers with a token given during a registration', async () => {
    const { device, registrar, errors } = makeRig();
    await device.register();
    const second = tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice');
    const third = tokenExpiringAt(Math.floor(Date.now() / 1000) + 9000, 'alice');
    registrar.received.length = 0;

    device.updateToken(second);
    device.updateToken(third);
    await flush(200);

    expect(errors).toEqual([]);
    expect(device.state).toBe('registered');
    expect(tokenOf(registrar)).toBe(third);
    // The exchange under way, and one more for however many tokens came.
    expect(registers(registrar)).toHaveLength(4);
  });

  it('registers with the new token when the one in use is refused as expired meanwhile', async () => {
    const { device, registrar } = makeRig();
    const release = holdRegisters(registrar);
    const registering = device.register();
    await flush();
    const fresh = tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice');
    device.updateToken(fresh);
    registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 31205 };
    device.once('error', () => {
      registrar.script.registerReject = undefined;
    });
    release();
    await expect(registering).rejects.toMatchObject({ code: ErrorCode.AccessTokenExpiredVoice });
    await flush(200);

    expect(device.state).toBe('registered');
    expect(tokenOf(registrar)).toBe(fresh);
  });

  it('unregisters once a refresh under way has settled', async () => {
    const { device, registrar, errors } = makeRig();
    await device.register();

    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await device.unregister();
    await flush(200);

    expect(errors).toEqual([]);
    expect(device.state).toBe('unregistered');
    expect(headerOf(registers(registrar).at(-1)!, 'contact')).toContain('expires=0');
  });

  it('gives up a REGISTER whose socket dropped, rejects its caller, and does not wait for its answer', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    holdRegisters(registrar);
    const registering = device.register();
    // Own the public rejection before the socket can fail the exchange.
    const rejected = expect(registering).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionClosed });
    await flush();
    expect(device.state).toBe('registering');

    vi.restoreAllMocks();
    registrar.dropConnection();
    await rejected;
    await flush();
    expect(device.state).toBe('unregistered');
    await vi.advanceTimersByTimeAsync(140);
    await flush();
    expect(device.state).toBe('registered');

    // The abandoned request times out long after, and changes nothing.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(device.state).toBe('registered');
    expect(headerOf(registers(registrar).at(-1)!, 'contact')).not.toContain('expires=0');
  });
});

describe('destroy()', () => {
  const isConnected = (registrar: FakeRegistrar): boolean => registrar.activeTransport!.isConnected();
  const released = (registrar: FakeRegistrar) =>
    registers(registrar).filter((message) => headerOf(message, 'contact')?.includes('expires=0'));

  it('has the registrar let the registration go before it closes the socket', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const socket = registrar.activeTransport!;
    const deliver = socket.onMessage!;
    let answered: string | undefined;
    socket.onMessage = (raw) => {
      answered = raw;
      deliver(raw);
    };

    device.destroy();
    expect(device.state).toBe('destroyed');
    expect(isConnected(registrar)).toBe(true);
    await flush(200);

    const requests = released(registrar);
    expect(requests).toHaveLength(2);
    expect(headerOf(requests[1], 'authorization')).toContain(`token="${TOKEN}"`);
    expect(answered).toMatch(/^SIP\/2\.0 200 /);
    expect(isConnected(registrar)).toBe(false);
  });

  it('closes the socket at the deadline when the registrar does not answer', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    await device.register();
    holdRegisters(registrar);

    device.destroy();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(isConnected(registrar)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(isConnected(registrar)).toBe(false);
  });

  it('gives up a registration that completes after it', async () => {
    const { device, registrar } = makeRig();
    const release = holdRegisters(registrar);
    void device.register();
    await flush();

    device.destroy();
    release();
    await flush(200);

    expect(released(registrar)).toHaveLength(2);
    expect(isConnected(registrar)).toBe(false);
    expect(device.state).toBe('destroyed');
  });

  it('closes the socket at once when nothing was registered', async () => {
    const { device, registrar } = makeRig();
    const call = await device.connect();
    await flush();
    expect(call.status()).toBe('open');

    device.destroy();
    await flush();

    expect(registers(registrar)).toEqual([]);
    expect(isConnected(registrar)).toBe(false);
  });

  it('stays destroyed when an offline active call’s network returns', async () => {
    const { device, registrar, errors } = makeRig();
    const call = await device.connect();
    await flush();
    expect(call.status()).toBe('open');
    vi.useFakeTimers();
    registrar.dropConnection();
    await vi.advanceTimersByTimeAsync(0);
    const connections = registrar.connectCount;
    errors.length = 0;
    const later = vi.fn();
    device.on('registered', later);
    device.on('error', later);
    call.on('reconnected', later);

    device.destroy();
    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();

    expect(registrar.connectCount).toBe(connections);
    expect(later).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(device.state).toBe('destroyed');
    expect(call.status()).toBe('closed');
  });

  it('refuses a call that arrives while the registration is being given up', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const release = holdRegisters(registrar);

    device.destroy();
    registrar.sendIncomingInvite();
    await flush();
    expect(registrar.received.some((message) => message.statusCode === 480)).toBe(true);

    release();
    await flush(200);
  });
});

/** Rewrites what the registrar answers, before the client reads it. */
function rewriteAnswers(registrar: FakeRegistrar, rewrite: (raw: string) => string): () => void {
  const socket = registrar.activeTransport!;
  const deliver = socket.onMessage!;
  socket.onMessage = (raw) => deliver(rewrite(raw));

  return () => {
    socket.onMessage = deliver;
  };
}

describe('an answer sip.js keeps to itself', () => {
  it('has the device unregistered when a refresh is refused, and registered again by the retry', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig({ registerExpires: 100 });
    await device.register();
    const states: string[] = [];
    device.on('unregistered', () => states.push('unregistered'));
    device.on('registered', () => states.push('registered'));

    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    await vi.advanceTimersByTimeAsync(99_000);
    expect(device.state).toBe('unregistered');

    registrar.script.registerReject = undefined;
    await vi.advanceTimersByTimeAsync(400);
    expect(device.state).toBe('registered');
    expect(states).toEqual(['unregistered', 'registered']);
  });

  it('says nothing when a refresh succeeds', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig({ registerExpires: 100 });
    await device.register();
    const unregistered = vi.fn();
    device.on('unregistered', unregistered);
    registrar.received.length = 0;

    await vi.advanceTimersByTimeAsync(99_000 * 3);

    // The one-time nonce challenges each refresh afresh; none of it is
    // news to the device.
    expect(registers(registrar).length).toBeGreaterThanOrEqual(4);
    expect(unregistered).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(device.state).toBe('registered');
  });

  it.each([
    ['names another contact', (raw: string) => raw.replace(/Contact: <sip:[^@]+@/, 'Contact: <sip:someone@')],
    ['names no contact', (raw: string) => raw.replace(/Contact: .*\r\n/, '')],
  ])('fails a registration whose answer %s, and the next one works', async (_, rewrite) => {
    const { device, registrar, errors } = makeRig();
    // Opens the socket, so that there is something to rewrite.
    const call = await device.connect();
    await flush();
    call.disconnect();
    await flush();
    const restore = rewriteAnswers(registrar, (raw) => (/CSeq: \d+ REGISTER/.test(raw) ? rewrite(raw) : raw));

    await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });
    expect(device.state).toBe('unregistered');
    expect(errors.map((error) => error.code)).toEqual([ErrorCode.SignalingConnectionError]);

    restore();
    await device.register();
    expect(device.state).toBe('registered');
  });

  it('registers with the longer interval a registrar asks for', async () => {
    const { device, registrar, errors } = makeRig({ registerExpires: 60 });
    const call = await device.connect();
    await flush();
    call.disconnect();
    await flush();
    rewriteAnswers(registrar, (raw) =>
      raw.startsWith('SIP/2.0 200') && raw.includes('expires=60') && raw.includes('REGISTER')
        ? raw.replace('SIP/2.0 200 OK', 'SIP/2.0 423 Interval Too Brief').replace('Expires: 60', 'Min-Expires: 300')
        : raw,
    );

    await device.register();

    expect(errors).toEqual([]);
    expect(device.state).toBe('registered');
    expect(headerOf(registers(registrar).at(-1)!, 'contact')).toContain('expires=300');
  });

  it('reconnects at the minimum delay when resumed after the backoff grew', async () => {
    vi.useFakeTimers();
    const { device, registrar, transport } = makeRig({ reconnectMinMs: 100, reconnectMaxMs: 800, reconnectJitter: false });
    await device.register();
    registrar.script.connectError = new Error('offline');
    registrar.dropConnection();
    await flush();

    // The backoff grows through three failed reconnects: 100, 200, 400 ms.
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(400);
    await flush();

    // Suspend and resume: the next reconnect must fire at the minimum delay,
    // not at the grown maximum.
    const connections = registrar.connectCount;
    transport.suspend();
    transport.resume();

    await vi.advanceTimersByTimeAsync(99);
    expect(registrar.connectCount).toBe(connections);
    await vi.advanceTimersByTimeAsync(1);
    expect(registrar.connectCount).toBe(connections + 1);
  });
});
