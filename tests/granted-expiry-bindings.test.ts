// The lifetime the registrar granted to this device's own binding, when its
// answer lists the bindings of the user's other devices too.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { grantedExpiryFor, grantedExpiryFrom } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const tokenFor = (identity: string, seconds = 7_200): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, identity);

async function makeRig(script: (registrar: FakeRegistrar) => void) {
  const registrar = new FakeRegistrar(DOMAIN);
  script(registrar);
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
  const refuseUnregister = async (): Promise<void> => {
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    await expect(device.unregister()).rejects.toMatchObject({ code: expect.any(Number) });
    registrar.script.registerReject = undefined;
  };
  return { registrar, device, registers, refuseUnregister };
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

describe('a registrar answer that lists other devices of the user', () => {
  it('is read for this device binding, not for the first one listed', async () => {
    const { device, registers, refuseUnregister } = await makeRig((registrar) => {
      registrar.script.registerExpires = '60';
      registrar.script.otherBindings = [
        '<sip:desktop1@203.0.113.7:5060;transport=ws>;expires=3600',
        '"Bob mobile" <sip:mobile2@203.0.113.8;transport=ws>;expires=1800',
      ];
    });
    await refuseUnregister();
    expect(device.state).toBe('registered');

    // Half of this device's 60 s, not of another device's hour.
    const before = registers();
    await tick(40_000);
    expect(registers()).toBeGreaterThan(before);
    expect(device.state).toBe('registered');
  });

  it('keeps the grant of the request sent again after a 423', async () => {
    const { registrar, device, registers, refuseUnregister } = await makeRig((registrar) => {
      registrar.script.registerExpires = '60';
      registrar.script.otherBindings = ['<sip:desktop1@203.0.113.7;transport=ws>;expires=30'];
    });

    // The refresh sip.js sends is too brief; it sends it again for 120 s.
    registrar.script.registerTooBrief = '120';
    registrar.script.registerExpires = '120';
    await tick(60_000);
    expect(registrar.script.registerTooBrief).toBeUndefined();
    expect(registrar.received.some((message) => message.isResponse === false && message.method === 'REGISTER'
      && /expires=120/.test(headerOf(message, 'contact') ?? ''))).toBe(true);

    await refuseUnregister();
    const before = registers();
    await tick(50_000);
    // Half of 120 s: not yet, neither by the other device's 30 s.
    expect(registers()).toBe(before);
    await tick(15_000);
    expect(registers()).toBeGreaterThan(before);
    expect(device.state).toBe('registered');
  });
});

describe('grantedExpiryFrom', () => {
  it('reads the expires parameter alone', () => {
    expect(grantedExpiryFrom('<sip:a@h>;expires=60')).toBe(60);
    expect(grantedExpiryFrom('<sip:a@h> ; Expires = 90')).toBe(90);
    expect(grantedExpiryFrom('<sip:a@h>;x-expires=60')).toBeUndefined();
    expect(grantedExpiryFrom('<sip:a@h>;x-expires=60;expires=30')).toBe(30);
    expect(grantedExpiryFrom('<sip:a@h>')).toBeUndefined();
  });

  it('takes no grant from expires=0', () => {
    expect(grantedExpiryFrom('<sip:a@h>;expires=0')).toBeUndefined();
  });
});

describe('grantedExpiryFor', () => {
  const contacts = [
    '<sip:other@h;transport=ws>;expires=3600',
    '"me, really" <sip:mine@h;transport=ws>;expires=60',
    'sip:third@h;expires=300',
  ];

  it('picks the Contact of this user agent', () => {
    expect(grantedExpiryFor(contacts, 'mine')).toBe(60);
    expect(grantedExpiryFor(contacts, 'third')).toBe(300);
  });

  it('takes the shortest grant when none is ours', () => {
    expect(grantedExpiryFor(contacts, 'nobody')).toBe(60);
    expect(grantedExpiryFor(contacts, undefined)).toBe(60);
    expect(grantedExpiryFor([], 'mine')).toBeUndefined();
  });

  it('gives no grant for our own expires=0', () => {
    expect(grantedExpiryFor(['<sip:mine@h>;expires=0', '<sip:other@h>;expires=60'], 'mine')).toBeUndefined();
  });
});
