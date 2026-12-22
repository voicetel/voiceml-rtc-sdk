// The bindings a registrar holds for a browser tab: one, whatever the page
// does. Before, every load of a page registered a Contact of its own, and the
// one before it was rung for each call until it expired.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { FakeLocks, FakeStorage } from './helpers/fake-tab.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];
const pageListeners = new Map<string, (event: { persisted: boolean }) => void>();
let locks: FakeLocks;

/** The page of a tab: its storage is the tab's, the locks are the origin's. */
function page(storage: FakeStorage | undefined): void {
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('navigator', { locks });
}

beforeEach(() => {
  vi.useFakeTimers();
  pageListeners.clear();
  locks = new FakeLocks();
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

function start(registrar: FakeRegistrar, identity = 'alice'): Device {
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, identity), {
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
  return device;
}

const bindings = (registrar: FakeRegistrar, identity = 'alice'): string[] => [
  ...(registrar.bindings.get(`${identity}@${DOMAIN}`) ?? []),
];

/** A page that dies with its tab's reload: nothing it sends on its way out arrives. */
async function die(registrar: FakeRegistrar, device: Device): Promise<void> {
  const spy = vi.spyOn(registrar, 'handleClientMessage').mockImplementation(() => undefined);
  device.destroy();
  await tick(10_000);
  spy.mockRestore();
}

describe('the bindings of a browser tab', () => {
  it('stay one over a reload whose un-REGISTER never left', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const storage = new FakeStorage();
    page(storage);
    const first = start(registrar);
    await first.register();
    const before = bindings(registrar);
    expect(before).toHaveLength(1);

    await die(registrar, first);
    expect(bindings(registrar)).toEqual(before);

    await start(registrar).register();

    expect(bindings(registrar)).toEqual(before);
  });

  it('are two for two tabs, one duplicated from the other', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const storage = new FakeStorage();
    page(storage);
    await start(registrar).register();

    page(storage.copy());
    await start(registrar).register();

    expect(bindings(registrar)).toHaveLength(2);
  });

  it('are one for each client of a tab', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(new FakeStorage());
    await start(registrar).register();
    await start(registrar, 'bob').register();

    expect(bindings(registrar)).toHaveLength(1);
    expect(bindings(registrar, 'bob')).toHaveLength(1);
    expect(bindings(registrar, 'bob')).not.toEqual(bindings(registrar));
  });

  it('are as before where the browser keeps nothing: one for each load', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(undefined);
    const first = start(registrar);
    await first.register();
    await die(registrar, first);

    await start(registrar).register();

    expect(bindings(registrar)).toHaveLength(2);
  });

  it('is the same one when a cached page is shown again, and no lock is held while it is cached', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(new FakeStorage());
    const device = start(registrar);
    await device.register();
    const before = bindings(registrar);
    expect(locks.held.size).toBe(1);

    pageListeners.get('pagehide')!({ persisted: true });
    await tick();
    expect(locks.held.size).toBe(0);

    pageListeners.get('pageshow')!({ persisted: true });
    await tick(5_000);

    expect(device.state).toBe('registered');
    expect(bindings(registrar)).toEqual(before);
    expect(locks.held.size).toBe(1);
  });

  it('lets the address go when the device is destroyed', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(new FakeStorage());
    const device = start(registrar);
    await device.register();
    expect(locks.held.size).toBe(1);

    device.destroy();
    await tick();

    expect(locks.held.size).toBe(0);
  });

  it('takes another address for another identity, and lets the first go', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const storage = new FakeStorage();
    page(storage);
    const device = start(registrar);
    await device.register();
    const [alice] = [...locks.held];

    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'bob'));
    await tick(5_000);

    expect(device.state).toBe('registered');
    expect(bindings(registrar, 'bob')).toHaveLength(1);
    expect(locks.held.has(alice)).toBe(false);
    expect(locks.held.size).toBe(1);
    expect(storage.items.size).toBe(2);
  });

  it('holds no lock for a page that is cached while its address is being taken', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(new FakeStorage());
    const device = start(registrar);
    const registering = device.register().catch(() => undefined);

    pageListeners.get('pagehide')!({ persisted: true });
    await tick();
    await registering;
    expect(locks.held.size).toBe(0);

    pageListeners.get('pageshow')!({ persisted: true });
    await tick(5_000);
    expect(locks.held.size).toBe(1);
    expect(bindings(registrar)).toHaveLength(1);
  });

  it('lets go of an address that arrives after the device was destroyed', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(new FakeStorage());
    let open: () => void = () => undefined;
    locks.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const device = start(registrar);
    const registering = device.register().catch(() => undefined);
    await tick();

    device.destroy();
    open();
    await tick();
    await registering;

    expect(locks.held.size).toBe(0);
    expect(bindings(registrar)).toHaveLength(0);
  });

  it('does not take an address for a device destroyed while it was being taken', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    page(new FakeStorage());
    const device = start(registrar);
    const registering = device.register().catch(() => undefined);

    device.destroy();
    await tick();
    await registering;

    expect(locks.held.size).toBe(0);
    expect(bindings(registrar)).toHaveLength(0);
  });
});
