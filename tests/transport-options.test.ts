// What SipTransport refuses at construction, and what it makes of the rest.

import { describe, expect, it } from 'vitest';
import { InvalidArgumentError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { Device } from '../src/device.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const make = (options: Partial<SipTransportOptions>): SipTransport =>
  new SipTransport({ domain: 'example.vml.voice.tel', ...options });

describe('the domain', () => {
  it('is used without the space around it', async () => {
    const registrar = new FakeRegistrar('example.vml.voice.tel');
    const device = new Device(TOKEN, {
      sip: { domain: ' example.vml.voice.tel\n', transportConstructor: registrar.transportConstructor() },
    });

    await device.register();

    expect(device.state).toBe('registered');
    expect(headerOf(registrar.received[0], 'to')).toBe('<sip:alice@example.vml.voice.tel>');
    device.destroy();
  });

  it.each([
    'example example.invalid',
    'example.vml.voice.tel:5061',
    'sip:example.vml.voice.tel',
    'alice@example.vml.voice.tel',
    'x/.vml.voice.tel',
    '-example.vml.voice.tel',
    'example..voice.tel',
    `${'a'.repeat(64)}.voice.tel`,
    `${'abcdefgh.'.repeat(29)}tel`,
  ])('has to be a host name: %j', (domain) => {
    expect(() => make({ domain, server: 'wss://edge.test' })).toThrow(InvalidArgumentError);
    expect(() => make({ domain, server: 'wss://edge.test' })).toThrow('is a host name');
  });

  it.each(['localhost', '192.0.2.10', 'EXAMPLE.vml.voice.tel', 'a-b.example'])('may be %s', (domain) => {
    expect(() => make({ domain, server: 'wss://edge.test' })).not.toThrow();
  });
});

describe('userAgentString', () => {
  it('goes into the requests as it is', async () => {
    const registrar = new FakeRegistrar('example.vml.voice.tel');
    const device = new Device(TOKEN, {
      sip: { domain: 'example.vml.voice.tel', userAgentString: 'Büro/1.0 (kiosk)', transportConstructor: registrar.transportConstructor() },
    });

    await device.register();

    expect(headerOf(registrar.received[0], 'user-agent')).toBe('Büro/1.0 (kiosk)');
    device.destroy();
  });

  it.each(['MyApp/1.0\r\nX-Injected-Header: yes', 'MyApp\n1.0', 'MyApp\r1.0', 'MyApp\u00001.0'])('cannot add a header: %j', (userAgentString) => {
    expect(() => make({ userAgentString })).toThrow(InvalidArgumentError);
  });
});

describe('the options that are lengths of time', () => {
  const names = ['registerExpires', 'reconnectMinMs', 'reconnectMaxMs', 'dtmfPauseMs', 'iceGatheringTimeoutMs'] as const;

  it.each(names)('%s has to be a positive number', (name) => {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
      expect(() => make({ [name]: value })).toThrow(InvalidArgumentError);
      expect(() => make({ [name]: value })).toThrow(`\`${name}\` must be a positive number`);
    }
    expect(() => make({ [name]: 1 })).not.toThrow();
    expect(() => make({ [name]: undefined })).not.toThrow();
  });
});

describe.each(['keepAliveIntervalMs', 'maxCallSignalingTimeoutMs'] as const)('%s', (name) => {
  it('may be zero, unlike another length of time, and nothing below it', () => {
    expect(() => make({ [name]: 0 })).not.toThrow();
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => make({ [name]: value })).toThrow(`\`${name}\` must be a positive number`);
    }
  });
});

describe('iceGatheringTimeoutMs', () => {
  it.each([
    [undefined, 2_000],
    [750, 750],
  ])('given %j has sip.js wait %i ms', async (iceGatheringTimeoutMs, expected) => {
    const registrar = new FakeRegistrar('example.vml.voice.tel');
    const device = new Device(TOKEN, {
      sip: {
        domain: 'example.vml.voice.tel',
        iceGatheringTimeoutMs,
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });

    const call = await device.connect();
    await waitForOpen(call);

    expect(registrar.sdhFactoryOptionsSeen[0]).toMatchObject({ iceGatheringTimeout: expected });
    device.destroy();
  });
});
