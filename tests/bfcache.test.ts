// A page that goes into the browser's back/forward cache and comes back, with
// the real SIP transport. Nothing of the page runs in between, so what is to
// happen has to happen inside `pagehide`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { SipTransportOptions } from '../src/index.js';
import { FakeRegistrar, headerOf, parseDigestHeader } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];
const pageListeners = new Map<string, (event: { persisted: boolean }) => void>();

beforeEach(() => {
  vi.useFakeTimers();
  pageListeners.clear();
  vi.stubGlobal('window', {
    addEventListener: (name: string, listener: (event: { persisted: boolean }) => void) => pageListeners.set(name, listener),
    removeEventListener: () => undefined,
  });
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const hide = (): void => pageListeners.get('pagehide')!({ persisted: true });
const show = (): void => pageListeners.get('pageshow')!({ persisted: true });

function open(registrar: FakeRegistrar, sip: Partial<SipTransportOptions> = {}) {
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    logLevel: 'silent',
    sip: {
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      ...sip,
    },
  });
  devices.push(device);
  const events: string[] = [];
  for (const name of ['registering', 'registered', 'unregistered', 'destroyed'] as const) {
    device.on(name, () => events.push(name));
  }
  device.on('error', (error) => events.push(`error ${error.code}`));
  return { device, events };
}

const bindings = (registrar: FakeRegistrar): string[] => [...(registrar.bindings.get(`alice@${DOMAIN}`) ?? [])];

describe('a page that goes into the back/forward cache', () => {
  it('closes the connection at once and opens none while it is there', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    events.length = 0;

    hide();

    expect(registrar.activeTransport!.isConnected()).toBe(false);
    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['unregistered']);

    pageListeners.get('online')?.({ persisted: false });
    await tick(120_000);
    expect(registrar.connectCount).toBe(1);
    expect(events).toEqual(['unregistered']);
  });

  it('registers the same contact when it is back', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    const before = bindings(registrar);
    events.length = 0;

    hide();
    await tick();
    show();
    await tick();

    expect(device.state).toBe('registered');
    expect(events).toEqual(['unregistered', 'registering', 'registered']);
    expect(bindings(registrar)).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it('registers only the newest token after a refresh while cached', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device } = open(registrar);
    await device.register();
    const connections = registrar.connectCount;
    const initialRequests = registrar.received.length;
    const second = tokenExpiringAt(Math.floor(Date.now() / 1000) + 7_200, 'alice');
    const third = tokenExpiringAt(Math.floor(Date.now() / 1000) + 9_000, 'alice');

    hide();
    device.updateToken(second);
    device.updateToken(third);
    await tick();

    expect(registrar.connectCount).toBe(connections);

    show();
    await tick();

    expect(device.state).toBe('registered');
    expect(bindings(registrar)).toHaveLength(1);
    const registrations = registrar.received
      .slice(initialRequests)
      .filter((message) => !message.isResponse && message.method === 'REGISTER');
    expect(registrations.length).toBeGreaterThan(0);
    const tokens = registrations.flatMap((message) => {
      const authorization = headerOf(message, 'authorization');
      return authorization === undefined ? [] : [parseDigestHeader(authorization).token];
    });
    expect(tokens).toContain(third);
    expect(tokens.every((token) => token === third)).toBe(true);
  });

  it('does so each time, and takes calls again', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device } = open(registrar);
    await device.register();
    for (let i = 0; i < 3; i += 1) {
      hide();
      await tick();
      show();
      await tick();
    }
    const incoming = vi.fn();
    device.on('incoming', incoming);

    registrar.sendIncomingInvite();
    await tick();

    expect(registrar.connectCount).toBe(4);
    expect(incoming).toHaveBeenCalledOnce();
  });

  it('waits for the old connection to close before a restore opens another', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    events.length = 0;
    let release!: () => void;
    registrar.script.disconnectBarrier = new Promise<void>((resolve) => { release = resolve; });

    hide();
    show();
    await tick();

    // The old close has not fired its disconnect event or resolved yet. A
    // replacement made now would be ended by that delayed event.
    expect(registrar.connectCount).toBe(1);
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);

    registrar.script.disconnectBarrier = undefined;
    release();
    await tick();
    await tick(1_000);

    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
    expect(events).toEqual(['unregistered', 'registering', 'registered']);
  });

  it('still handles a genuine drop after the delayed-close restoration', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    let release!: () => void;
    registrar.script.disconnectBarrier = new Promise<void>((resolve) => { release = resolve; });
    hide();
    show();
    await tick();
    registrar.script.disconnectBarrier = undefined;
    release();
    await tick();
    await tick(1_000);
    expect(device.state).toBe('registered');
    events.length = 0;

    registrar.dropConnection();
    await tick();

    expect(events).toContain(`error ${ErrorCode.SignalingConnectionClosed}`);
    expect(events).toContain('unregistered');
  });

  it('destroy cancels a restore that waits for the old close', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    let release!: () => void;
    registrar.script.disconnectBarrier = new Promise<void>((resolve) => { release = resolve; });
    hide();
    show();
    await tick();
    expect(registrar.connectCount).toBe(1);

    device.destroy();
    registrar.script.disconnectBarrier = undefined;
    release();
    await tick();
    await tick(1_000);

    expect(registrar.connectCount).toBe(1);
    expect(device.state).toBe('destroyed');
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);
  });

  it('replaces an old connection whose close lags, instead of waiting it out', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    events.length = 0;
    let release!: () => void;
    registrar.script.disconnectBarrier = new Promise<void>((resolve) => { release = resolve; });

    hide();
    show();
    await tick();

    // Within the second, the restoration waits for the intentional close.
    expect(registrar.connectCount).toBe(1);
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);

    // The close lags: a network path that died while the page was cached
    // reports it only after the browser's own TCP timeout, minutes on. The
    // wait must run out and the replacement open — not fail every retry
    // cycle with 31005 on a promise that can never resolve.
    await tick(1_100);
    await tick();

    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);

    // The late close of the old connection cannot kill the replacement:
    // the connect aborted it, as sip.js's does, and its event is ignored.
    registrar.script.disconnectBarrier = undefined;
    release();
    await tick();
    await tick(1_000);

    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);
  });

  it('does not strand the wait when the page is hidden again during it', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    events.length = 0;
    let release!: () => void;
    registrar.script.disconnectBarrier = new Promise<void>((resolve) => { release = resolve; });

    hide();
    show();
    await tick();
    expect(registrar.connectCount).toBe(1);

    // A rapid second hide replaces the close while the first wait is
    // pending; the wait on the replaced close must not strand the flag.
    hide();
    show();

    await tick(1_100);
    await tick(1_100);
    await tick();

    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);

    registrar.script.disconnectBarrier = undefined;
    release();
    await tick();

    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
  });

  it('goes on trying when the network is not there yet', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    events.length = 0;
    hide();
    await tick();

    registrar.script.connectError = new Error('offline');
    show();
    await tick();
    expect(device.state).toBe('registering');
    expect(events).toEqual([
      'unregistered', 'registering', `error ${ErrorCode.UnknownError}`, `error ${ErrorCode.SignalingConnectionClosed}`,
    ]);

    registrar.script.connectError = undefined;
    // The failed register() grew the backoff from its minimum, so the retry
    // waits one doubled delay.
    await tick(2_000);
    expect(device.state).toBe('registered');
  });

  it('remembers a registration that was being restored as it went', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device } = open(registrar);
    await device.register();
    registrar.dropConnection();
    await tick();
    expect(device.state).toBe('unregistered');

    hide();
    await tick(60_000);
    expect(registrar.connectCount).toBe(1);
    show();
    await tick();

    expect(device.state).toBe('registered');
  });

  it('leaves a device that unregistered as it is, and still able to call', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    await device.unregister();
    events.length = 0;

    hide();
    await tick();
    show();
    await tick(60_000);

    expect(events).toEqual([]);
    expect(registrar.connectCount).toBe(1);
    const call = await device.connect({ params: { To: 'client:bob' } });
    await tick();
    expect(call.status()).toBe('open');
  });

  it('gives up a register() under way without an error event, and registers when it is back', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    const pass = registrar.handleClientMessage.bind(registrar);
    const spy = vi.spyOn(registrar, 'handleClientMessage').mockImplementation(() => undefined);
    const registering = expect(device.register()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionClosed });
    await tick();
    expect(device.state).toBe('registering');

    hide();
    await registering;
    expect(events).toEqual(['registering', 'unregistered']);

    spy.mockImplementation(pass);
    show();
    await tick();
    expect(device.state).toBe('registered');
    expect(events).toEqual(['registering', 'unregistered', 'registering', 'registered']);
  });

  it('shows before the doomed opening socket settles, without a spurious error', async () => {
    const sockets: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('WebSocket', class {
      readonly close = vi.fn();
      constructor() {
        sockets.push(this);
      }
      addEventListener(): void {}
    });
    const { device, events } = open(new FakeRegistrar(DOMAIN), { transportConstructor: undefined });
    void device.register().catch(() => undefined);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    // The page is hidden and shown again before the first socket ever opens:
    // its close is the page's own act, not a fault, and one replacement socket
    // is opened.
    hide();
    show();
    await tick(1_000);

    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);
    expect(sockets).toHaveLength(2);
    expect(device.state).toBe('registering');
  });

  it('gives up a WebSocket that is still opening', async () => {
    const sockets: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('WebSocket', class {
      readonly close = vi.fn();
      constructor() {
        sockets.push(this);
      }
      addEventListener(): void {}
    });
    const { device, events } = open(new FakeRegistrar(DOMAIN), { transportConstructor: undefined });
    const registering = expect(device.register()).rejects.toThrow();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    hide();
    await registering;

    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(events).toEqual(['registering', 'unregistered']);

    show();
    await tick();
    expect(sockets).toHaveLength(2);
    expect(device.state).toBe('registering');
  });
});
