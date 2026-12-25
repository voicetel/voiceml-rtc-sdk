// updateToken() on the wire: a token that cannot be read, one the device has
// already, one for another identity, and one the local clock is wrong about.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { ParsedSipMessage } from './helpers/fake-registrar.js';
import { FakeRegistrar, headerOf, parseDigestHeader } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: '+15555550100' } };
const devices: Device[] = [];

const tokenFor = (identity: string, seconds = 3600): string =>
  tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, identity);

/** Gives each user agent a registrar of its own, as each has its own socket. */
function oneEach(registrars: FakeRegistrar[]): ReturnType<FakeRegistrar['transportConstructor']> {
  let next = 0;
  return function transport(logger: unknown, options: unknown) {
    const registrar = registrars[next];
    next += 1;
    return new (registrar.transportConstructor())(logger, options);
  } as unknown as ReturnType<FakeRegistrar['transportConstructor']>;
}

function makeRig(token: string, registrar = new FakeRegistrar(DOMAIN), transportConstructor = registrar.transportConstructor()) {
  const device = new Device(token, {
    logLevel: 'silent',
    sip: {
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor,
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  const events: string[] = [];
  device.on('registered', () => events.push('registered'));
  device.on('unregistered', () => events.push('unregistered'));
  device.on('error', (error) => events.push(`error:${error.code}`));
  devices.push(device);

  return { registrar, device, events };
}

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

interface Register {
  address: string;
  username: string | undefined;
  token: string | undefined;
  gone: boolean;
}

/** What the answered REGISTER requests said: who, signed by whom, and whether to let go. */
function registrations(messages: ParsedSipMessage[]): Register[] {
  return messages.flatMap((message) => {
    const authorization = headerOf(message, 'authorization');
    if (message.method !== 'REGISTER' || authorization === undefined) {
      return [];
    }
    const digest = parseDigestHeader(authorization);
    return [
      {
        address: /sip:([^@]+)@/.exec(headerOf(message, 'to') ?? '')?.[1] ?? '',
        username: digest.username,
        token: digest.token,
        gone: headerOf(message, 'contact')?.includes('expires=0') === true,
      },
    ];
  });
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

describe('a token that cannot be read', () => {
  it('raises 20101 and changes nothing', async () => {
    const alice = tokenFor('alice');
    const { device, registrar, events } = makeRig(alice);
    await device.register();
    registrar.received.length = 0;
    events.length = 0;

    device.updateToken('not-a-token');
    await tick();

    expect(events).toEqual([`error:${ErrorCode.AccessTokenInvalidVoice}`]);
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('alice');
    expect(device.token).toBe(alice);
    expect(registrar.received).toEqual([]);

    const call = await device.connect(TARGET);
    await tick();
    expect(call.status()).toBe('open');
  });
});

describe('a token that cannot be read, on a device that has not connected yet', () => {
  it('raises 20101, and the token there was is used', async () => {
    const alice = tokenFor('alice');
    const { device, events } = makeRig(alice);

    device.updateToken('not-a-token');
    expect(events).toEqual([]);
    await tick();

    expect(events).toEqual([`error:${ErrorCode.AccessTokenInvalidVoice}`]);
    expect(device.token).toBe(alice);
    await device.register();
    expect(device.identity).toBe('alice');
  });

  it('is reported by register() when the device was made with it, and can be replaced', async () => {
    const { device, events } = makeRig('not-a-token');
    await tick();
    expect(events).toEqual([]);

    await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.AccessTokenInvalidVoice });
    device.updateToken(tokenFor('alice'));
    await device.register();
    expect(device.identity).toBe('alice');
  });
});

describe('the token the device has already', () => {
  it('sends nothing', async () => {
    const alice = tokenFor('alice');
    const { device, registrar } = makeRig(alice);
    await device.register();
    registrar.received.length = 0;

    device.updateToken(alice);
    await tick();

    expect(registrar.received).toEqual([]);
  });
});

describe('a token for another identity', () => {
  it('gives the old address up with the old token and registers the new one with the new', async () => {
    const [alice, bob] = [tokenFor('alice'), tokenFor('bob')];
    const [first, second] = [new FakeRegistrar(DOMAIN), new FakeRegistrar(DOMAIN)];
    const { device, events } = makeRig(alice, first, oneEach([first, second]));
    await device.register();
    first.received.length = 0;
    events.length = 0;

    device.updateToken(bob);
    expect(device.identity).toBe('alice');
    await tick();

    expect(events).toEqual(['unregistered', 'registered']);
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('bob');
    expect(registrations(first.received)).toEqual([{ address: 'alice', username: 'alice', token: alice, gone: true }]);
    expect(registrations(second.received)).toEqual([{ address: 'bob', username: 'bob', token: bob, gone: false }]);
    expect(first.activeTransport!.isConnected()).toBe(false);
    expect(second.activeTransport!.isConnected()).toBe(true);
  });

  it('refuses a call that still reaches the old address', async () => {
    const [first, second] = [new FakeRegistrar(DOMAIN), new FakeRegistrar(DOMAIN)];
    const { device } = makeRig(tokenFor('alice'), first, oneEach([first, second]));
    await device.register();
    const incoming = vi.fn();
    device.on('incoming', incoming);

    device.updateToken(tokenFor('bob'));
    first.sendIncomingInvite();
    await tick();

    expect(incoming).not.toHaveBeenCalled();
    expect(first.received.some((message) => message.statusCode === 480)).toBe(true);
  });

  it('waits for the call in progress, whose socket it leaves alone', async () => {
    const [alice, bob] = [tokenFor('alice'), tokenFor('bob')];
    const { device, registrar, events } = makeRig(alice);
    await device.register();
    const call = await device.connect(TARGET);
    await tick();
    registrar.received.length = 0;
    events.length = 0;

    device.updateToken(bob);
    await tick(5_000);
    expect(call.status()).toBe('open');
    expect(device.identity).toBe('alice');
    expect(registrations(registrar.received)).toEqual([]);

    // Still alice's call, so it is alice that registers again for it.
    registrar.dropConnection();
    await tick(1_000);
    expect(device.identity).toBe('alice');
    expect(registrations(registrar.received)).toEqual([
      { address: 'alice', username: 'alice', token: alice, gone: false },
    ]);
    registrar.received.length = 0;
    events.length = 0;

    call.disconnect();
    await tick(2_000);
    expect(registrar.received.some((message) => message.method === 'BYE')).toBe(true);
    expect(events).toEqual(['unregistered', 'registered']);
    expect(device.identity).toBe('bob');
    expect(registrations(registrar.received).at(-1)).toMatchObject({ address: 'bob', token: bob });
  });

  it('waits for a registration under way', async () => {
    const [alice, bob] = [tokenFor('alice'), tokenFor('bob')];
    const { device, registrar, events } = makeRig(alice);
    const deliver = registrar.handleClientMessage.bind(registrar);
    const held: string[] = [];
    registrar.handleClientMessage = (raw) => held.push(raw);
    const registering = device.register();
    await tick();
    expect(held).toHaveLength(1);

    device.updateToken(bob);
    registrar.handleClientMessage = deliver;
    held.forEach(deliver);
    await registering;
    await tick(2_000);

    expect(registrations(registrar.received)[0]).toMatchObject({ address: 'alice', token: alice });
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('bob');
    expect(events.at(-1)).toBe('registered');
    expect(events.filter((event) => event.startsWith('error'))).toEqual([]);
  });

  it('is forgotten when the first identity is given again before the call ends', async () => {
    const [alice, bob] = [tokenFor('alice'), tokenFor('bob')];
    const { device, registrar } = makeRig(alice);
    await device.register();
    const call = await device.connect(TARGET);
    await tick();

    device.updateToken(bob);
    device.updateToken(tokenFor('alice', 7_200));
    await tick();
    call.disconnect();
    await tick(2_000);

    expect(device.identity).toBe('alice');
    expect(registrations(registrar.received).every(({ address }) => address === 'alice')).toBe(true);
  });

  it('places the next call from the new address on a device that never registered', async () => {
    const { device, registrar, events } = makeRig(tokenFor('alice'));
    const first = await device.connect(TARGET);
    await tick();
    first.disconnect();
    await tick();
    registrar.received.length = 0;

    device.updateToken(tokenFor('bob'));
    const second = await device.connect(TARGET);
    await tick();

    expect(second.status()).toBe('open');
    const invite = registrar.received.find((message) => message.method === 'INVITE')!;
    expect(headerOf(invite, 'from')).toContain(`sip:bob@${DOMAIN}`);
    expect(events).toEqual([]);
    expect(registrations(registrar.received)).toEqual([]);
  });

  it('is tried again when the first attempt fails', async () => {
    const { device, registrar } = makeRig(tokenFor('alice'));
    await device.register();
    registrar.script.connectError = new Error('network unreachable');

    device.updateToken(tokenFor('bob'));
    await tick();
    expect(device.state).toBe('unregistered');

    registrar.script.connectError = undefined;
    await tick(1_000);
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('bob');
  });
});

describe('a token that has expired by the local clock', () => {
  it('is offered to the platform, whose word it is', async () => {
    const { device, registrar, events } = makeRig(tokenFor('alice', -60));

    await device.register();
    expect(device.state).toBe('registered');

    // The clock is wrong, so it does not keep the device from coming back.
    events.length = 0;
    registrar.dropConnection();
    await tick(1_000);
    expect(events).toEqual([`error:${ErrorCode.SignalingConnectionClosed}`, 'unregistered', 'registered']);
  });

  it('is reported as expired, once, when the platform refuses it without a reason', async () => {
    const { device, registrar, events } = makeRig(tokenFor('alice', -60));
    registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 32202 };

    await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.AccessTokenExpiredVoice });
    await tick(60_000);

    expect(events).toEqual(['unregistered', `error:${ErrorCode.AccessTokenExpiredVoice}`]);
    expect(registrations(registrar.received)).toHaveLength(1);
  });

  it('is refused for a call by the platform, as for a registration', async () => {
    const { device, registrar } = makeRig(tokenFor('alice', -60));
    registrar.script.inviteBehavior = { mode: 'reject', status: 403, reason: 'Forbidden', errorCode: 20104 };
    const call = await device.connect(TARGET);
    const codes: number[] = [];
    call.on('error', (error) => codes.push(error.code));
    await tick();

    expect(codes).toEqual([ErrorCode.AccessTokenExpiredVoice]);
    expect(call.status()).toBe('closed');
  });
});
