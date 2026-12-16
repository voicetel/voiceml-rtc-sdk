// sip.js is loaded when a device first connects. In a bundled application it
// can be a chunk of its own, which cannot be fetched while the network is down.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
let failures = 0;
let loads = 0;

async function makeDevice() {
  const { Device } = await import('../src/device.js');
  const { SipTransport } = await import('../src/sip/sip-transport.js');
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.test/ws',
    domain: DOMAIN,
    reconnectMinMs: 20,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport });
  const errors: number[] = [];
  device.on('error', ({ code }) => errors.push(code));
  return { device, errors };
}

describe('a sip.js that cannot be loaded', () => {
  beforeEach(() => {
    vi.resetModules();
    loads = 0;
    vi.doMock('sip.js', async (original) => {
      loads += 1;
      if (loads <= failures) throw new TypeError('Failed to fetch dynamically imported module');
      return original();
    });
  });

  afterEach(() => {
    vi.doUnmock('sip.js');
  });

  it('is loaded anew, and the device registers without another call', async () => {
    failures = 2;
    const { device, errors } = await makeDevice();
    await device.register();
    expect(device.state).toBe('registered');
    expect(errors).toEqual([31005, 31005]);
    expect(loads).toBe(3);
    device.destroy();
  });

  it('lets a call be placed once it is there', async () => {
    failures = 1;
    const { device } = await makeDevice();
    const call = await device.connect({ params: { To: 'client:bob' } });
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    device.destroy();
  });

  it('is given up when the device is destroyed', async () => {
    failures = Infinity;
    const { device } = await makeDevice();
    const registering = device.register();
    await vi.waitFor(() => expect(loads).toBeGreaterThan(1));
    device.destroy();
    // It settles, as any registration does that the application ends.
    await registering;
    expect(device.state).toBe('destroyed');
    const then = loads;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(loads).toBe(then);
  });
});
