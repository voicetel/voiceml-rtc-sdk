// Identity change across connect, push and offline dialog termination:
// the UserAgent From/To, digest username, token and device identity must all
// agree, and a queued BYE must survive the replacement of its user agent.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { ParsedSipMessage } from './helpers/fake-registrar.js';
import { FakeRegistrar, headerOf, parseDigestHeader } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: '+15555550100' } };
const devices: Device[] = [];
const transports: SipTransport[] = [];

const tokenFor = (identity: string, seconds = 3600): string =>
  tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, identity);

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
  devices.push(device);
  return { registrar, device };
}

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** The From user and the digest username of each authenticated outgoing INVITE. */
function inviteIdentity(messages: ParsedSipMessage[]): Array<{ from: string; digest: string }> {
  return messages.flatMap((message) => {
    const authorization = headerOf(message, 'proxy-authorization');
    if (message.method !== 'INVITE' || authorization === undefined) {
      return [];
    }
    const digest = parseDigestHeader(authorization).username ?? '';
    const from = /<(?:sip|sips):([^@>;]+)@/.exec(headerOf(message, 'from') ?? '')?.[1] ?? '';
    return [{ from, digest }];
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  for (const transport of transports.splice(0)) {
    transport.destroy();
  }
  vi.useRealTimers();
});

describe('a token for another identity adopted before any user agent', () => {
  it('places the first call from the new address, not the old', async () => {
    const { device, registrar } = makeRig(tokenFor('alice'));
    const connecting = device.connect(TARGET);
    device.updateToken(tokenFor('bob'));

    await connecting;
    await tick();
    const call = device.calls[0];
    expect(call.status()).toBe('open');
    expect(inviteIdentity(registrar.received)[0]).toEqual({ from: 'bob', digest: 'bob' });
  });
});

describe('an identity update during an offline connect', () => {
  it('places the first INVITE as the new identity once connectivity returns', async () => {
    const { device, registrar } = makeRig(tokenFor('alice'));
    registrar.script.connectError = new Error('network unreachable');

    const connecting = device.connect(TARGET);
    await tick();
    device.updateToken(tokenFor('bob'));
    await tick();

    registrar.script.connectError = undefined;
    await tick(1_000);
    await tick(1_000);

    const call = await connecting;
    expect(call.status()).toBe('open');
    expect(inviteIdentity(registrar.received)[0]).toEqual({ from: 'bob', digest: 'bob' });
  });
});

describe("an identity update while a pending register's first open is in flight", () => {
  it('does not restart the retired agent, and the next register is the new identity', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const transport = new SipTransport({
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    });
    transports.push(transport);
    // A standalone transport takes its token the way a Device hands it over.
    transport.updateToken(tokenFor('alice'));

    let releaseGate!: () => void;
    registrar.script.connectGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    // The transport loads sip.js dynamically; warm it so the open below is
    // reachable within flushed microtasks under the fake timers.
    await import('sip.js');

    // register()'s first open hangs in CONNECTING — a long window on a
    // dropped network. No connection waiter exists yet: those appear only
    // after a failed attempt.
    const registering = transport.register();
    registering.catch(() => undefined);
    for (let i = 0; i < 100 && registrar.connectCount === 0; i += 1) {
      await tick(10);
    }
    expect(registrar.connectCount).toBe(1);

    // Nothing needs the socket any more: unregister, then switch identity.
    // changeIdentity has no registration, no waiter, no call and no queued
    // termination, so it installs no replacement open.
    await transport.unregister();
    transport.updateToken(tokenFor('bob'));

    // Retiring the old agent stops it, which rejects the hanging open. Its
    // stale caller must not restart the retired agent: that socket would
    // outlive every bookkeeping, even destroy(), which stops only the
    // current agent's one.
    await tick(1_000);
    expect(registrar.connectCount).toBe(1);
    await expect(registering).rejects.toThrow('Transport is not available.');

    // With connectivity back, a fresh register opens the new agent's socket
    // exactly once and authenticates as the new identity.
    registrar.script.connectGate = undefined;
    releaseGate();
    await transport.register();
    await tick();
    expect(registrar.connectCount).toBe(2);
    const authenticated = registrar.received.filter(
      (message) => message.method === 'REGISTER' && headerOf(message, 'authorization') !== undefined,
    );
    expect(parseDigestHeader(headerOf(authenticated.at(-1)!, 'authorization')!).username).toBe('bob');
  });
});

describe('a queued dialog termination across an identity change', () => {
  it('sends the old identity\u2019s BYE once the old socket reconnects', async () => {
    const [first, second] = [new FakeRegistrar(DOMAIN), new FakeRegistrar(DOMAIN)];
    const { device } = makeRig(tokenFor('alice'), first, oneEach([first, second]));
    await device.register();

    const call = await device.connect(TARGET);
    await tick();
    expect(call.status()).toBe('open');

    // Offline, the call is closed: its BYE is queued, not sent.
    first.dropConnection();
    await tick();
    call.disconnect();
    await tick();
    expect(first.received.some((message) => message.method === 'BYE')).toBe(false);

    // Switching identity must not discard the queued BYE.
    device.updateToken(tokenFor('bob'));
    await tick(1_000);

    // The old agent reconnects and flushes its BYE with its own credentials.
    expect(first.received.some((message) => message.method === 'BYE')).toBe(true);
    expect(device.identity).toBe('bob');
  });
});

describe('an identity change while a call rings', () => {
  const said = (registrar: FakeRegistrar, method: string): number =>
    registrar.received.filter((message) => !message.isResponse && message.method === method).length;

  it('waits for a call out, which can still be cancelled at the far side', async () => {
    const { registrar, device } = makeRig(tokenFor('alice'));
    registrar.script.inviteBehavior = { mode: 'ring-only', ringCode: 180 };
    await device.register();
    const connecting = device.connect(TARGET);
    await tick(100);
    const call = await connecting;
    expect(call.status()).toBe('ringing');

    device.updateToken(tokenFor('bob'));
    await tick(5_000);
    expect(device.identity).toBe('alice');
    expect(call.status()).toBe('ringing');

    call.disconnect();
    await tick(5_000);
    expect(said(registrar, 'CANCEL')).toBe(1);
    expect(device.isBusy).toBe(false);
    expect(device.identity).toBe('bob');
    expect(device.state).toBe('registered');
  });

  it('waits for a call in, which can still be answered', async () => {
    const { registrar, device } = makeRig(tokenFor('alice'));
    await device.register();
    const calls: Call[] = [];
    device.on('incoming', (call) => calls.push(call));
    registrar.sendIncomingInvite({ from: 'carol' });
    await tick(100);
    const errors: number[] = [];
    calls[0].on('error', ({ code }) => errors.push(code));

    device.updateToken(tokenFor('bob'));
    await tick(1_000);
    calls[0].accept();
    await tick(1_000);
    expect(errors).toEqual([]);
    expect(calls[0].status()).toBe('open');

    calls[0].disconnect();
    await tick(5_000);
    expect(device.identity).toBe('bob');
  });
});

describe('an identity change that waits for a REGISTER whose socket is lost', () => {
  /** The digest username of each authenticated REGISTER. */
  const registeredAs = (registrar: FakeRegistrar): string[] => registrar.received.flatMap((message) => {
    const authorization = message.method === 'REGISTER' ? headerOf(message, 'authorization') : undefined;
    return authorization === undefined ? [] : [parseDigestHeader(authorization).username ?? ''];
  });

  function watched(token: string) {
    const rig = makeRig(token);
    const events: string[] = [];
    rig.device.on('registering', () => events.push('registering'));
    rig.device.on('registered', () => events.push(`registered:${rig.device.identity}`));
    rig.device.on('unregistered', () => events.push('unregistered'));
    rig.device.on('error', ({ code }) => events.push(`error:${code}`));
    return { ...rig, events };
  }

  const silence = (registrar: FakeRegistrar): void => {
    registrar.script.registerGate = new Promise<void>(() => undefined);
  };

  it('registers the new identity next, without the old token, which has expired', async () => {
    const { registrar, device, events } = watched(tokenFor('alice', 60));
    await device.register();
    silence(registrar);
    device.updateToken(tokenFor('alice', 5));
    await tick(10);
    expect(registeredAs(registrar)).toEqual(['alice', 'alice']);
    device.updateToken(tokenFor('bob'));
    await tick(6_000);
    events.length = 0;

    registrar.dropConnection();
    await tick(30_000);

    expect(registeredAs(registrar)).toEqual(['alice', 'alice', 'bob']);
    expect(events).toEqual(['error:31005', 'unregistered', 'registering', 'registered:bob']);
  });

  it('does so when the REGISTER lost was that of a reconnect', async () => {
    const { registrar, device, events } = watched(tokenFor('alice'));
    await device.register();
    silence(registrar);
    registrar.dropConnection();
    await tick(1_100);
    expect(registeredAs(registrar)).toEqual(['alice', 'alice']);
    device.updateToken(tokenFor('bob'));
    events.length = 0;

    registrar.dropConnection();
    await tick(30_000);

    expect(registeredAs(registrar)).toEqual(['alice', 'alice', 'bob']);
    expect(events).toEqual(['error:31005', 'unregistered', 'registering', 'registered:bob']);
  });

  it('does so when the REGISTER lost was that of register(), which rejects', async () => {
    const { registrar, device, events } = watched(tokenFor('alice'));
    silence(registrar);
    const registering = device.register();
    const outcome = expect(registering).rejects.toMatchObject({ code: 31005 });
    await vi.waitFor(() => expect(registeredAs(registrar)).toEqual(['alice']));
    device.updateToken(tokenFor('bob'));

    registrar.dropConnection();
    await tick(30_000);
    await outcome;

    expect(registeredAs(registrar)).toEqual(['alice', 'bob']);
    expect(events).toEqual(['registering', 'unregistered', 'error:31005', 'registering', 'registered:bob']);
  });

  it('is tried again when the new socket cannot be opened', async () => {
    const { registrar, device, events } = watched(tokenFor('alice'));
    await device.register();
    silence(registrar);
    device.updateToken(tokenFor('alice', 7_200));
    await tick(10);
    device.updateToken(tokenFor('bob'));

    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();
    await tick(500);
    registrar.script.connectError = undefined;
    await tick(30_000);

    expect(registeredAs(registrar)).toEqual(['alice', 'alice', 'bob']);
    expect(events.at(-1)).toBe('registered:bob');
  });
});
