// A socket that says it is open after the other end is gone: the platform is
// asked whether it is there, and one that does not answer is given up.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: '+15555550100' } };
const devices: Device[] = [];

/** A page whose window and document events the test raises. */
const page = {
  listeners: new Map<string, () => void>(),
  visibilityState: 'visible',
  raise(event: string): void {
    this.listeners.get(event)?.();
  },
};

function makeRig(options: Partial<SipTransportOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 24 * 3600, 'alice'), {
    logLevel: 'silent',
    sip: {
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      ...options,
    },
  });
  const events: string[] = [];
  device.on('registered', () => events.push('registered'));
  device.on('unregistered', () => events.push('unregistered'));
  device.on('error', (error) => events.push(`error:${error.code}`));
  devices.push(device);

  return { registrar, device, events };
}

/** The socket stays open and nothing comes back on it, until a new one is opened. */
function goSilent(registrar: FakeRegistrar): void {
  const connections = registrar.connectCount;
  const deliver = registrar.handleClientMessage.bind(registrar);
  vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
    if (registrar.connectCount > connections) {
      deliver(raw);
    }
  });
}

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const questions = (registrar: FakeRegistrar): number =>
  registrar.received.filter((message) => message.method === 'OPTIONS').length;

beforeEach(() => {
  vi.useFakeTimers();
  page.listeners.clear();
  page.visibilityState = 'visible';
  const target = {
    addEventListener: (event: string, listener: () => void) => page.listeners.set(event, listener),
    removeEventListener: (event: string) => page.listeners.delete(event),
  };
  vi.stubGlobal('window', target);
  vi.stubGlobal('document', {
    ...target,
    get visibilityState() {
      return page.visibilityState;
    },
  });
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a socket on which the platform stops answering', () => {
  it('is given up 15 seconds after it was last heard of, without an error, and opened again', async () => {
    const { device, registrar, events } = makeRig();
    await device.register();
    events.length = 0;
    goSilent(registrar);

    await tick(14_999);
    expect(device.state).toBe('registered');
    await tick(1);
    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['unregistered']);

    await tick(1_000);
    expect(device.state).toBe('registered');
    expect(registrar.connectCount).toBe(2);
  });

  it.each(['online', 'visibilitychange'])('is given up within five seconds of %s', async (event) => {
    const { device, registrar, events } = makeRig();
    await device.register();
    events.length = 0;
    goSilent(registrar);

    page.raise(event);
    await tick(4_999);
    expect(device.state).toBe('registered');
    await tick(1);
    expect(device.state).toBe('unregistered');

    await tick(1_000);
    expect(events).toEqual(['unregistered', 'registered']);
  });

  it('is given no more time by a wake while a question waits', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    goSilent(registrar);
    await tick(11_000);

    page.raise('online');
    await tick(3_999);
    expect(device.state).toBe('registered');
    await tick(1);

    expect(device.state).toBe('unregistered');
  });

  it('is given up during a call on a device that is not registered, and the call goes on', async () => {
    const { device, registrar, events } = makeRig();
    const call = await device.connect(TARGET);
    await tick();
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    goSilent(registrar);

    page.raise('online');
    await tick(6_000);
    expect(registrar.connectCount).toBe(2);
    expect(call.status()).toBe('open');
    expect(events).toEqual([]);

    call.disconnect();
    await tick();
    expect(registrar.received.some((message) => message.method === 'BYE')).toBe(true);
  });

  it('ends a registration that waits for its answer there, and the next one succeeds', async () => {
    const { device, registrar, events } = makeRig();
    const call = await device.connect(TARGET);
    await tick();
    call.disconnect();
    await tick();
    goSilent(registrar);

    const registering = device.register();
    // Attach the rejection consumer before a timer can abandon the exchange.
    const rejected = expect(registering).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionClosed });
    page.raise('online');
    await tick(5_000);
    await rejected;
    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['unregistered', `error:${ErrorCode.SignalingConnectionClosed}`]);

    await tick(1_000);
    expect(device.state).toBe('registered');
  });

  it('opens another connection when the close event never comes', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    goSilent(registrar);

    // A NAT forgot the connection: the close handshake gets no answer, so the
    // browser's close event never fires. The transport still marks itself
    // closed, but onDisconnect is never delivered.
    registrar.activeTransport!.onDisconnect = undefined;

    await tick(15_000);

    // The give-up scheduled the reconnect itself, without waiting for a close
    // event that is not coming.
    await tick(1_000);
    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
  });
});

describe('a socket on which the platform answers', () => {
  it('is asked about at the interval, and kept', async () => {
    const { device, registrar, events } = makeRig({ keepAliveIntervalMs: 20_000 });
    await device.register();
    events.length = 0;

    await tick(100_000);

    expect(questions(registrar)).toBe(5);
    expect(events).toEqual([]);
    expect(registrar.connectCount).toBe(1);
  });

  it('is not asked about while anything else arrives on it', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    device.on('incoming', (call) => call.ignore());
    for (let i = 0; i < 10; i += 1) {
      await tick(9_000);
      registrar.sendIncomingInvite();
    }
    expect(questions(registrar)).toBe(0);

    await tick(10_000);
    expect(questions(registrar)).toBe(1);
  });

  it('is kept when something else arrives in place of the answer', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const deliver = registrar.handleClientMessage.bind(registrar);
    vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
      if (!raw.startsWith('OPTIONS')) {
        deliver(raw);
      }
    });
    device.on('incoming', (call) => call.ignore());

    await tick(14_000);
    registrar.sendIncomingInvite();
    await tick(14_000);

    expect(device.state).toBe('registered');
    expect(registrar.connectCount).toBe(1);
  });

  it('is kept whatever the answer is', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const socket = registrar.activeTransport!;
    const deliver = socket.onMessage!;
    socket.onMessage = (raw) =>
      deliver(/CSeq: \d+ OPTIONS/.test(raw) ? raw.replace('SIP/2.0 200 OK', 'SIP/2.0 483 Too Many Hops') : raw);

    await tick(120_000);

    expect(device.state).toBe('registered');
    expect(registrar.connectCount).toBe(1);
  });

  it('is asked about only on a wake when the interval is zero', async () => {
    const { device, registrar } = makeRig({ keepAliveIntervalMs: 0 });
    await device.register();

    await tick(200_000);
    expect(questions(registrar)).toBe(0);

    page.raise('online');
    await tick();
    expect(questions(registrar)).toBe(1);
  });

  it('is left alone when the page is hidden', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    page.visibilityState = 'hidden';
    page.raise('visibilitychange');
    await tick();

    expect(questions(registrar)).toBe(0);
  });
});

describe('when there is no socket', () => {
  it('asks nothing, after a drop or destroy()', async () => {
    const { device, registrar } = makeRig({ reconnectMinMs: 600_000, reconnectMaxMs: 600_000 });
    await device.register();
    registrar.dropConnection();
    await tick(120_000);
    expect(questions(registrar)).toBe(0);

    device.destroy();
    await tick(120_000);
    expect(questions(registrar)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
