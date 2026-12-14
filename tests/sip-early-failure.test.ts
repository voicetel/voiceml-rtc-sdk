// A call that fails before anything is sent: the application has to hear of
// it, although it has the call only once connect() has resolved.

import { afterEach, describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const EXPIRY = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(EXPIRY, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

/** A device whose socket is open, so that placing a call waits for nothing. */
async function connected(overrides: Partial<SipTransportOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  });
  const device = new Device(TOKEN, { transport });
  devices.push(device);
  await device.register();

  return { device, registrar, transport };
}

/** Places a call as an application does, and answers with what it heard. */
async function heard(device: Device, params: Record<string, string>): Promise<string[]> {
  const call = await device.connect({ params });
  const events: string[] = [];
  call.on('error', (error) => events.push(`error:${error.code}`));
  await new Promise<void>((resolve) => {
    call.on('disconnect', () => {
      events.push('disconnect');
      resolve();
    });
  });
  expect(call.status()).toBe('closed');

  return events;
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
});

describe('a call that cannot be placed', () => {
  it('for its target, raises error and then disconnect', async () => {
    const { device } = await connected();

    // Half of a surrogate pair: no address can be written with it.
    expect(await heard(device, { To: '\ud800' })).toEqual([`error:${ErrorCode.MalformedRequest}`, 'disconnect']);
  });

  it('for its token, raises error and then disconnect', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const device = new Device('not-a-token', {
      sip: { domain: DOMAIN, transportConstructor: registrar.transportConstructor() },
    });
    devices.push(device);

    expect(await heard(device, { To: '+15550001111' })).toEqual([`error:${ErrorCode.AccessTokenInvalid}`, 'disconnect']);
    expect(registrar.connectCount).toBe(0);
  });

  it('for a destroyed transport, raises error and then disconnect', async () => {
    const { device, transport } = await connected();
    transport.destroy();

    expect(await heard(device, { To: '+15550001111' })).toEqual([`error:${ErrorCode.TransportError}`, 'disconnect']);
  });

  it('raises nothing once the application has ended it', async () => {
    const { device } = await connected();
    const call = await device.connect({ params: { To: '\ud800' } });
    const events: string[] = [];
    call.on('error', () => events.push('error'));
    call.on('disconnect', () => events.push('disconnect'));

    call.disconnect();
    await settled();

    expect(events).toEqual(['disconnect']);
  });
});

describe('a token that cannot be read', () => {
  it('does not keep the device from giving up the registration the last one made', async () => {
    const { device, registrar } = await connected();
    device.updateToken('not-a-token');

    await device.unregister();

    expect(device.state).toBe('unregistered');
    const last = registrar.received.at(-1)!;
    expect(headerOf(last, 'contact')).toContain('expires=0');
    expect(headerOf(last, 'authorization')).toContain(`token="${TOKEN}"`);
  });
});
