// A failure before the initial INVITE is sent rejects connect() itself. No
// public Call exists yet to carry error or disconnect events.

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

/** Expects early setup to reject without a public Call or a late event. */
async function refused(
  device: Device,
  params: Record<string, string>,
  code: (typeof ErrorCode)[keyof typeof ErrorCode],
): Promise<void> {
  const errors: number[] = [];
  device.on('error', (error) => errors.push(error.code));

  await expect(device.connect({ params })).rejects.toMatchObject({ code });
  await settled();

  expect(device.calls).toEqual([]);
  expect(device.isBusy).toBe(false);
  expect(errors).toEqual([]);
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
});

describe('a call that cannot be placed', () => {
  it('rejects for its target, without exposing a Call', async () => {
    const { device } = await connected();

    // Half of a surrogate pair: no address can be written with it.
    await refused(device, { To: '\ud800' }, ErrorCode.MalformedRequest);
  });

  it('rejects for its token before opening a socket', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const device = new Device('not-a-token', {
      sip: { domain: DOMAIN, transportConstructor: registrar.transportConstructor() },
    });
    devices.push(device);

    await refused(device, { To: '+15550001111' }, ErrorCode.AccessTokenInvalidVoice);
    expect(registrar.connectCount).toBe(0);
  });

  it('resolves the call, which ends with disconnect then 31401, when initial microphone acquisition is refused', async () => {
    const { device, registrar } = await connected();
    registrar.sdhOfferError = new DOMException('Permission denied', 'NotAllowedError');

    const heard: string[] = [];
    const call = await device.connect({ params: { To: '+15550001111' } });
    call.on('error', (error) => heard.push(String(error.code)));
    call.on('disconnect', () => heard.push('disconnect'));
    await settled();
    expect(heard).toEqual(['disconnect', '31401']);
    expect(call.status()).toBe('closed');
    expect(registrar.received.some((message) => message.method === 'INVITE')).toBe(false);
    expect(registrar.sdhs[0].closed).toBe(true);
  });

  it('rejects for a destroyed transport', async () => {
    const { device, transport } = await connected();
    transport.destroy();

    await refused(device, { To: '+15550001111' }, ErrorCode.TransportError);
  });

  it('can be retried after an early rejection and resolves the normal setup', async () => {
    const { device, registrar } = await connected();
    await refused(device, { To: '\ud800' }, ErrorCode.MalformedRequest);

    const call = await device.connect({ params: { To: '+15550001111' } });

    expect(device.calls).toEqual([call]);
    expect(call.status()).toBe('connecting');
    expect(registrar.received.some((message) => message.method === 'INVITE')).toBe(true);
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
