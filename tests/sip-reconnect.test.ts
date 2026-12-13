// The signalling connection dropping, and everything that brings it back:
// the automatic retry, and what the application asks for in the meantime.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode, VoiceMLError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

async function flush(turns = 64): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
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

  it('reconnects after a first connection that failed', async () => {
    const { device, registrar } = makeRig();
    registrar.script.connectError = new Error('network unreachable');
    const first = await device.connect();
    await flush();
    expect(first.status()).toBe('closed');

    registrar.script.connectError = undefined;
    const second = await device.connect();
    await flush();

    expect(second.status()).toBe('open');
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

  it('leaves the automatic retry running when it fails', async () => {
    vi.useFakeTimers();
    const { device, registrar, errors } = makeRig();
    await device.register();
    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();
    await flush();
    errors.length = 0;

    await device.register();
    expect(device.state).toBe('unregistered');
    expect(errors.map((error) => error.code)).toEqual([ErrorCode.SignalingConnectionError]);

    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(400);
    await flush();

    expect(device.state).toBe('registered');
  });
});
