// What of a registration is under way when the page goes into the browser's
// back/forward cache. Its connection is closed on purpose, so no answer comes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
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

function open(registrar: FakeRegistrar) {
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    logLevel: 'silent',
    sip: {
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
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

describe('a page cached with an unregister() under way', () => {
  // The un-REGISTER is on its way, and nothing answers it.
  async function unregistering() {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    events.length = 0;
    registrar.script.registerGate = new Promise<void>(() => undefined);
    const settled = vi.fn();
    void device.unregister().then(() => settled('resolved'), () => settled('rejected'));
    await tick();
    expect(settled).not.toHaveBeenCalled();
    return { registrar, device, events, settled };
  }

  it('resolves it as the connection closes, and says nothing of it later', async () => {
    const { registrar, device, events, settled } = await unregistering();

    hide();
    await tick();
    expect(settled.mock.calls).toEqual([['resolved']]);

    show();
    await tick(45_000);
    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['unregistered']);
    expect(registrar.connectCount).toBe(1);
  });

  it('resolves it when the close takes longer than the page is away, and registers again', async () => {
    const { registrar, device, events, settled } = await unregistering();
    registrar.script.disconnectBarrier = new Promise<void>(() => undefined);

    hide();
    show();
    const registering = device.register();
    await tick(5_000);
    await registering;
    expect(settled.mock.calls).toEqual([['resolved']]);

    await tick(45_000);
    expect(device.state).toBe('registered');
    expect(events).toEqual(['unregistered', 'registering', 'registered']);
  });
});

describe('a page cached with a token for another identity that waits for a REGISTER', () => {
  const registeredAs = (registrar: FakeRegistrar): string[] => registrar.received.flatMap((message) => {
    const authorization = message.method === 'REGISTER' ? headerOf(message, 'authorization') : undefined;
    return authorization === undefined ? [] : [parseDigestHeader(authorization).username ?? ''];
  });

  it.each(['at once', 'before the old connection has closed', 'and its close never ends'])('registers the new identity alone when it is back %s', async (when) => {
    const registrar = new FakeRegistrar(DOMAIN);
    const { device, events } = open(registrar);
    await device.register();
    const seconds = Math.floor(Date.now() / 1000);
    registrar.script.registerGate = new Promise<void>(() => undefined);
    device.updateToken(tokenExpiringAt(seconds + 7_200, 'alice'));
    await tick();
    device.updateToken(tokenExpiringAt(seconds + 7_200, 'bob'));
    await tick();
    expect(registeredAs(registrar)).toEqual(['alice', 'alice']);
    events.length = 0;

    let release: () => void = () => undefined;
    if (when !== 'at once') {
      registrar.script.disconnectBarrier = new Promise<void>((resolve) => { release = resolve; });
    }
    hide();
    if (when === 'at once') {
      await tick();
    }
    expect(registrar.connectCount).toBe(1);
    show();
    await tick();
    if (when === 'before the old connection has closed') {
      registrar.script.disconnectBarrier = undefined;
      release();
    }
    await tick(30_000);

    expect(registeredAs(registrar)).toEqual(['alice', 'alice', 'bob']);
    expect(device.identity).toBe('bob');
    expect(events).toEqual(['unregistered', 'registering', 'registered']);
  });
});
