// What keeps a registration, what ends one, and what each leaves behind.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: 'client:carol' } };
const devices: Device[] = [];
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const tokenFor = (identity: string, seconds = 7_200): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, identity);

async function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const device = new Device(tokenFor('alice'), {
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
  const errors: number[] = [];
  device.on('error', ({ code }) => errors.push(code));
  await device.register();
  const registers = () => registrar.received.filter((message) =>
    !message.isResponse && message.method === 'REGISTER' && headerOf(message, 'authorization') !== undefined).length;
  return { registrar, device, errors, registers };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.useRealTimers();
});

describe('a refused unregister()', () => {
  it('leaves a registration that is still refreshed, and restored after a drop', async () => {
    const { registrar, device, registers } = await makeRig();
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    await expect(device.unregister()).rejects.toMatchObject({ code: expect.any(Number) });
    registrar.script.registerReject = undefined;
    expect(device.state).toBe('registered');

    const before = registers();
    await tick(600_000);
    expect(registers()).toBeGreaterThan(before);
    expect(device.state).toBe('registered');

    registrar.dropConnection();
    expect(device.state).toBe('unregistered');
    await tick(5_000);
    expect(device.state).toBe('registered');
  });

  it('can be repeated, and is not undone then', async () => {
    const { registrar, device, registers } = await makeRig();
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    await device.unregister().catch(() => undefined);
    registrar.script.registerReject = undefined;
    await device.unregister();
    expect(device.state).toBe('unregistered');

    const before = registers();
    await tick(1_200_000);
    expect(registers()).toBe(before);
    expect(device.state).toBe('unregistered');
  });

  it('refreshes before a shorter registrar-granted binding expires', async () => {
    // The registrar grants 60 s where the REGISTER asks for 600.
    const registrar = new FakeRegistrar(DOMAIN);
    registrar.script.registerExpires = '60';
    const device = new Device(tokenFor('alice'), {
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
    await device.register();
    const registers = () => registrar.received.filter((message) =>
      !message.isResponse && message.method === 'REGISTER' && headerOf(message, 'authorization') !== undefined).length;

    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    await expect(device.unregister()).rejects.toMatchObject({ code: expect.any(Number) });
    registrar.script.registerReject = undefined;
    expect(device.state).toBe('registered');

    // Half of the granted 60 s: the refresh must already have gone out.
    const before = registers();
    await tick(40_000);
    expect(registers()).toBeGreaterThan(before);
    expect(device.state).toBe('registered');
  });
});

describe('an unregister() whose socket is lost', () => {
  it('settles with it, and raises one error', async () => {
    const { registrar, device, errors } = await makeRig();
    registrar.script.registerGate = new Promise<void>(() => undefined);
    const unregistering = device.unregister();
    const settled = vi.fn();
    void unregistering.then(settled, settled);
    await tick(10);
    registrar.dropConnection();
    await tick(10);
    expect(settled).toHaveBeenCalledOnce();
    expect(device.state).toBe('unregistered');
    await tick(60_000);
    expect(errors).toEqual([31005]);
  });
});

describe('a registrar that says when to come back', () => {
  it('is left alone until then, while a call has its connection restored', async () => {
    const { registrar, device, registers } = await makeRig();
    const call = await device.connect(TARGET);
    await tick(100);
    expect(call.status()).toBe('open');

    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable\r\nRetry-After: 300' };
    registrar.dropConnection();
    await tick(5_000);
    const connections = registrar.connectCount;
    const asked = registers();
    registrar.script.registerReject = undefined;

    registrar.dropConnection();
    await tick(5_000);
    expect(registrar.connectCount).toBeGreaterThan(connections);
    expect(registers()).toBe(asked);
    expect(device.state).not.toBe('registered');
    expect(call.status()).toBe('open');

    await tick(300_000);
    expect(device.state).toBe('registered');
  });

  it('no longer holds anything back once it has accepted a registration', async () => {
    const { registrar, device } = await makeRig();
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable\r\nRetry-After: 300' };
    registrar.dropConnection();
    await tick(5_000);
    expect(device.state).toBe('unregistered');
    registrar.script.registerReject = undefined;
    await device.register();

    registrar.dropConnection();
    await tick(5_000);
    expect(device.state).toBe('registered');
  });

  it('is not left alone for longer than an hour, nor asked in a loop of timers', async () => {
    const { registrar, device, registers } = await makeRig();
    // Above 2^31-1 ms, which a timer takes for none at all.
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable\r\nRetry-After: 3000000' };
    registrar.dropConnection();
    await tick(5_000);
    registrar.script.registerReject = undefined;
    const asked = registers();

    const timers = vi.spyOn(globalThis, 'setTimeout');
    await tick(10_000);
    expect(timers.mock.calls.length).toBeLessThan(20);
    timers.mockRestore();

    await tick(3_500_000);
    expect(registers()).toBe(asked);
    await tick(100_000);
    expect(device.state).toBe('registered');
  });

  describe('on a page that wakes', () => {
    const listeners = new Map<string, () => void>();

    beforeEach(() => {
      const target = {
        addEventListener: (event: string, listener: () => void) => listeners.set(event, listener),
        removeEventListener: (event: string) => listeners.delete(event),
      };
      vi.stubGlobal('window', target);
      vi.stubGlobal('document', { ...target, visibilityState: 'visible' });
    });

    afterEach(() => {
      listeners.clear();
      vi.unstubAllGlobals();
    });

    async function refused() {
      const rig = await makeRig();
      rig.registrar.script.registerReject = { status: 503, reason: 'Service Unavailable\r\nRetry-After: 300' };
      rig.registrar.dropConnection();
      await tick(5_000);
      rig.registrar.script.registerReject = undefined;
      return rig;
    }

    it.each(['online', 'visibilitychange'])('is still left alone after %s, and asked when it said', async (event) => {
      const { device, registers } = await refused();
      const asked = registers();

      for (let i = 0; i < 3; i += 1) {
        listeners.get(event)!();
        await tick(5_000);
      }
      expect(registers()).toBe(asked);
      expect(device.state).toBe('unregistered');

      await tick(300_000);
      expect(device.state).toBe('registered');
    });

    it('has the socket reopened, without a REGISTER', async () => {
      const { registrar, registers } = await refused();
      const asked = registers();
      registrar.dropConnection();
      await tick(5_000);
      const connections = registrar.connectCount;

      listeners.get('online')!();
      await tick(5_000);
      expect(registrar.connectCount).toBe(connections + 1);
      expect(registers()).toBe(asked);
    });

    it('is asked at once by register()', async () => {
      const { device } = await refused();
      listeners.get('online')!();
      await tick(10);
      await device.register();
      expect(device.state).toBe('registered');
    });
  });
});

describe('destroy()', () => {
  it('ends an agent that was kept to send a hangup of the former identity', async () => {
    const { registrar, device } = await makeRig();
    const call = await device.connect(TARGET);
    await tick(100);
    registrar.script.connectError = new Error('offline');
    registrar.dropConnection();
    call.disconnect();
    device.updateToken(tokenFor('bob'));
    await tick(10);

    device.destroy();
    await tick(10);
    const connections = registrar.connectCount;
    registrar.script.connectError = undefined;
    expect(vi.getTimerCount()).toBe(0);
    await tick(120_000);
    expect(registrar.connectCount).toBe(connections);
  });

  it('leaves no contact when a new token waits behind a refresh', async () => {
    const { registrar, device, registers } = await makeRig();
    const first = registers();
    await tick(540_000);
    let release!: () => void;
    registrar.script.registerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // sip.js refreshes by itself, and the REGISTER with the new token waits
    // for the answer to that one.
    await tick(59_000);
    expect(registers()).toBe(first + 1);
    device.updateToken(tokenFor('alice', 7_300));
    await tick(10);
    device.destroy();
    registrar.script.registerGate = undefined;
    release();
    await tick(10_000);
    expect([...registrar.bindings.values()].reduce((sum, contacts) => sum + contacts.size, 0)).toBe(0);
  });
});
