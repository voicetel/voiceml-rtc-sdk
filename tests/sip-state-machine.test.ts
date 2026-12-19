// The whole S1-b state machine — every row of docs/state-machines.md that a
// wire can carry — driven through the real SIP transport against the fake
// registrar: no network sockets, no browser APIs.
//
// tests/device.test.ts and tests/call.test.ts drive the same rows through a
// transport the tests puppeteer directly; this file is the other half of the
// acceptance: the rows must also hold on SIP over a (fake) secure WebSocket,
// through sip.js. Rows no wire can carry are noted where they stand: after
// destroy() the socket is closed, so no transport event can arrive for a
// destroyed device to ignore.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { DeviceOptions } from '../src/device.js';
import {
  ErrorCode,
  InvalidArgumentError,
  InvalidStateError,
} from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import type { CallMessage } from '../src/types.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.example.com/ws';
const TO = '+18005550123';

// A fixed instant the time-driven tests run at, as in tests/device.test.ts.
const NOW = 1_800_000_000_000;

async function flush(turns = 64): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await settled();
}

function makeRig(
  overrides: Partial<SipTransportOptions> = {},
  deviceOptions: Partial<DeviceOptions> = {},
  token = TOKEN,
) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: SERVER,
    domain: DOMAIN,
    dtmfPauseMs: 25,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  });
  const device = new Device(token, { transport, ...deviceOptions });
  return { registrar, transport, device };
}

const activeDevices: Device[] = [];

function track<T extends { device: Device }>(rig: T): T {
  activeDevices.push(rig.device);
  return rig;
}

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every device event, in order; errors and notices as `name:detail`. */
function recordDevice(device: Device): string[] {
  const events: string[] = [];
  device.on('registering', () => events.push('registering'));
  device.on('registered', () => events.push('registered'));
  device.on('unregistered', () => events.push('unregistered'));
  device.on('destroyed', () => events.push('destroyed'));
  device.on('tokenWillExpire', () => events.push('tokenWillExpire'));
  device.on('incoming', () => events.push('incoming'));
  device.on('error', (error) => events.push(`error:${error.code}`));
  return events;
}

/** Every call event that changes or reports state, in order. */
function recordCall(call: Call): string[] {
  const events: string[] = [];
  call.on('accept', () => events.push('accept'));
  call.on('ringing', (hasEarlyMedia) => events.push(`ringing:${hasEarlyMedia}`));
  call.on('disconnect', () => events.push('disconnect'));
  call.on('error', (error) => events.push(`error:${error.code}`));
  call.on('mute', (isMuted) => events.push(`mute:${isMuted}`));
  call.on('cancel', () => events.push('cancel'));
  call.on('reject', () => events.push('reject'));
  call.on('messageSent', () => events.push('messageSent'));
  call.on('messageReceived', () => events.push('messageReceived'));
  call.on('reconnecting', (error) => events.push(`reconnecting:${error.code}`));
  call.on('reconnected', () => events.push('reconnected'));
  return events;
}

const registersOf = (registrar: FakeRegistrar) =>
  registrar.received.filter((m) => !m.isResponse && m.method === 'REGISTER');

const releasesOf = (registrar: FakeRegistrar) =>
  registersOf(registrar).filter((m) => headerOf(m, 'contact')?.includes('expires=0'));

/** Registers the device and asserts the happy rows did not raise errors. */
async function registered(device: Device, events: string[]): Promise<void> {
  await device.register();
  expect(events).toEqual(['registering', 'registered']);
  expect(device.state).toBe('registered');
}

/** An incoming call, pending on the device. */
async function pendingIncoming(
  device: Device,
  registrar: FakeRegistrar,
  options: Parameters<FakeRegistrar['sendIncomingInvite']>[0] = {},
): Promise<Call> {
  let call: Call | undefined;
  device.on('incoming', (incoming) => {
    call ??= incoming;
  });
  registrar.sendIncomingInvite(options);
  await flush();
  expect(call).toBeDefined();
  return call!;
}

/** An outgoing call, open. */
async function openOutgoing(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: TO } });
  await flush();
  expect(call.status()).toBe('open');
  return call;
}

describe('Device state machine on the wire', () => {
  describe('register()', () => {
    it('from unregistered: registering, then registered, and the identity the token grants', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);

      expect(registrar.connectCount).toBe(0);
      expect(device.identity).toBeNull();

      await device.register();

      expect(events).toEqual(['registering', 'registered']);
      expect(device.state).toBe('registered');
      expect(device.identity).toBe('alice');
      expect(registrar.connectCount).toBe(1);
    });

    it('from unregistered, refused: back to unregistered with error(20104); the promise rejects', async () => {
      const { device, registrar } = track(makeRig());
      registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 31205 };
      const events = recordDevice(device);

      await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.AccessTokenExpiredVoice });

      expect(events).toEqual(['registering', 'unregistered', `error:${ErrorCode.AccessTokenExpiredVoice}`]);
      expect(device.state).toBe('unregistered');
    });

    it('while registering: refuses, naming the state', async () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);

      const first = device.register();
      expect(device.state).toBe('registering');

      await expect(device.register()).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.register()).rejects.toThrow('Must be "unregistered".');
      await first;

      expect(device.state).toBe('registered');
      expect(events).toEqual(['registering', 'registered']);
    });

    it('while registered: refuses, and nothing changes', async () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      await expect(device.register()).rejects.toBeInstanceOf(InvalidStateError);

      expect(device.state).toBe('registered');
      expect(events).toEqual(['registering', 'registered']);
    });

    it('while destroyed: refuses', async () => {
      const { device } = track(makeRig());
      device.destroy();

      await expect(device.register()).rejects.toBeInstanceOf(InvalidStateError);
      expect(device.state).toBe('destroyed');
    });
  });

  describe('unregister()', () => {
    it('from unregistered: refuses', async () => {
      const { device } = track(makeRig());

      await expect(device.unregister()).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.unregister()).rejects.toThrow('Must be "registered".');
      expect(device.state).toBe('unregistered');
    });

    it('while registering: refuses', async () => {
      const { device } = track(makeRig());

      const first = device.register();
      expect(device.state).toBe('registering');
      await expect(device.unregister()).rejects.toBeInstanceOf(InvalidStateError);
      await first;

      expect(device.state).toBe('registered');
    });

    it('from registered: gives the registration up on the server, then unregistered', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      await device.unregister();

      expect(events).toEqual(['registering', 'registered', 'unregistered']);
      expect(device.state).toBe('unregistered');
      // The release is challenged like any REGISTER: one bare, one authenticated.
      expect(releasesOf(registrar)).toHaveLength(2);
    });

    it('from registered, refused: error, the device stays registered, and the promise rejects', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      registrar.script.registerReject = { status: 500, reason: 'Server Internal Error' };
      await expect(device.unregister()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });

      expect(device.state).toBe('registered');
      expect(events).toEqual(['registering', 'registered', `error:${ErrorCode.SignalingConnectionError}`]);
    });

    it('while destroyed: refuses', async () => {
      const { device } = track(makeRig());
      await device.register();
      device.destroy();

      await expect(device.unregister()).rejects.toBeInstanceOf(InvalidStateError);
      expect(device.state).toBe('destroyed');
    });
  });

  describe('connect()', () => {
    it('from unregistered and idle: resolves an OUTGOING call in connecting, and opens it', async () => {
      const { device, registrar } = track(makeRig());

      expect(registrar.connectCount).toBe(0);

      const call = await device.connect({ params: { To: TO } });

      expect(call.direction).toBe('OUTGOING');
      expect(call.status()).toBe('connecting');
      expect(device.state).toBe('unregistered');

      await flush();

      expect(call.status()).toBe('open');
      expect(registrar.connectCount).toBe(1);
    });

    it('while registering: places the call alongside the registration', async () => {
      const { device } = track(makeRig());

      const first = device.register();
      const call = await device.connect({ params: { To: TO } });
      await flush(128);
      await first;

      expect(call.status()).toBe('open');
      expect(device.state).toBe('registered');
    });

    it('from registered and idle: resolves the call', async () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      const call = await device.connect({ params: { To: TO } });
      await flush();

      expect(call.status()).toBe('open');
      expect(device.state).toBe('registered');
    });

    it('while busy: refuses, naming the active call', async () => {
      const { device } = track(makeRig());
      await openOutgoing(device);

      expect(device.isBusy).toBe(true);
      await expect(device.connect({ params: { To: TO } })).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.connect({ params: { To: TO } })).rejects.toThrow('A Call is already active');
    });

    it('while a call is pending: does not refuse — pending invitations do not make the device busy', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      const pending = await pendingIncoming(device, registrar);
      expect(device.isBusy).toBe(false);

      const call = await device.connect({ params: { To: TO } });
      await flush();

      expect(call.status()).toBe('open');
      expect(pending.status()).toBe('closed');
      // The pending invitation was ignored, not declined: no final response went out.
      expect(registrar.received.some((m) => m.isResponse && (m.statusCode ?? 0) >= 300)).toBe(false);
    });

    it('while destroyed: refuses', async () => {
      const { device } = track(makeRig());
      device.destroy();

      await expect(device.connect({ params: { To: TO } })).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.connect({ params: { To: TO } })).rejects.toThrow('Device has been destroyed.');
    });
  });

  describe('updateToken() and updateOptions()', () => {
    it('in every live state: returns, raises nothing, and insists on a string token', () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);

      device.updateToken(TOKEN);
      device.updateOptions({ allowIncomingWhileBusy: true });
      expect(events).toEqual([]);
      expect(device.state).toBe('unregistered');

      expect(() => device.updateToken(42 as never)).toThrow(InvalidArgumentError);
      expect(events).toEqual([]);
    });

    it('while registered: keeps the state and the identity', async () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
      device.updateOptions({});

      expect(device.state).toBe('registered');
      expect(device.identity).toBe('alice');
      expect(events).toEqual(['registering', 'registered']);
    });

    it('while destroyed: both refuse', async () => {
      const { device } = track(makeRig());
      await device.register();
      device.destroy();

      expect(() => device.updateToken(TOKEN)).toThrow(InvalidStateError);
      expect(() => device.updateOptions({})).toThrow(InvalidStateError);
    });
  });

  describe('destroy()', () => {
    it('from unregistered: destroyed, and quiet afterwards', () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);

      device.destroy();

      expect(events).toEqual(['destroyed']);
      expect(device.state).toBe('destroyed');

      // A second destroy is a no-op, and no listener is left to raise.
      device.destroy();
      expect(events).toEqual(['destroyed']);
    });

    it('from registering: unregistered, then destroyed; the pending register() still resolves', async () => {
      const { device } = track(makeRig());
      const events = recordDevice(device);

      const first = device.register();
      expect(device.state).toBe('registering');

      device.destroy();
      await expect(first).resolves.toBeUndefined();

      expect(events).toEqual(['registering', 'unregistered', 'destroyed']);
      expect(device.state).toBe('destroyed');
    });

    it('from registered with an open call: unregistered, destroyed; the call is ended and the registration given up', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      const call = await openOutgoing(device);
      const callEvents = recordCall(call);

      device.destroy();

      expect(events).toEqual(['registering', 'registered', 'unregistered', 'destroyed']);
      expect(call.status()).toBe('closed');
      expect(callEvents).toEqual(['disconnect']);
      expect(device.state).toBe('destroyed');

      await flush(200);

      expect(releasesOf(registrar)).toHaveLength(2);
      expect(registrar.received.some((m) => !m.isResponse && m.method === 'BYE')).toBe(true);
      expect(registrar.activeTransport!.isConnected()).toBe(false);
    });

    it('with a pending invitation: declines it, so the caller knows', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      const pending = await pendingIncoming(device, registrar);
      device.destroy();
      await flush(200);

      expect(pending.status()).toBe('closed');
      expect(registrar.received.some((m) => m.isResponse && m.statusCode === 600)).toBe(true);
      expect(device.state).toBe('destroyed');
    });
  });

  describe('what the transport reports', () => {
    it('unregistered on a dropped socket, and registered again once the transport re-registers by itself', async () => {
      vi.useFakeTimers();
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      registrar.dropConnection('socket reset');
      await flush();

      expect(device.state).toBe('unregistered');
      expect(events).toEqual([
        'registering',
        'registered',
        `error:${ErrorCode.SignalingConnectionClosed}`,
        'unregistered',
      ]);

      await vi.advanceTimersByTimeAsync(100);
      await flush();

      expect(device.state).toBe('registered');
      expect(events).toEqual([
        'registering',
        'registered',
        `error:${ErrorCode.SignalingConnectionClosed}`,
        'unregistered',
        'registering',
        'registered',
      ]);
    });

    it('error(20104) after a drop: retries halt until a new token is given and register() is called', async () => {
      vi.useFakeTimers();
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      registrar.dropConnection('socket reset');
      registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 31205 };
      await vi.advanceTimersByTimeAsync(100);
      await flush();

      expect(device.state).toBe('unregistered');
      expect(events.at(-1)).toBe(`error:${ErrorCode.AccessTokenExpiredVoice}`);

      const connects = registrar.connectCount;
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
      expect(registrar.connectCount).toBe(connects);
      expect(device.state).toBe('unregistered');

      registrar.script.registerReject = undefined;
      device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'));
      await device.register();

      expect(device.state).toBe('registered');
      expect(events.at(-1)).toBe('registered');
    });

    it('tokenWillExpire once, tokenRefreshMs before the token expires, counted from the registration', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { device } = track(makeRig({}, {}, tokenExpiringAt(NOW / 1000 + 60)));
      const events = recordDevice(device);
      await registered(device, events);
      events.length = 0;

      await vi.advanceTimersByTimeAsync(49_999);
      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(events).toEqual(['tokenWillExpire']);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(events).toEqual(['tokenWillExpire']);
    });

    it('updateToken() while registered reschedules tokenWillExpire for the new token', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { device } = track(makeRig({}, {}, tokenExpiringAt(NOW / 1000 + 60)));
      const events = recordDevice(device);
      await registered(device, events);
      events.length = 0;

      await vi.advanceTimersByTimeAsync(40_000);
      device.updateToken(tokenExpiringAt(NOW / 1000 + 120));

      // Due 70 s after the new token was given: 120 s of life minus the 10 s window.
      await vi.advanceTimersByTimeAsync(69_999);
      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(events).toEqual(['tokenWillExpire']);
    });
  });

  describe('incoming calls', () => {
    it('while idle: incoming(call), INCOMING and pending', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);

      const call = await pendingIncoming(device, registrar, { from: 'bob', to: 'alice' });

      expect(events).toEqual(['registering', 'registered', 'incoming']);
      expect(call.direction).toBe('INCOMING');
      expect(call.status()).toBe('pending');
      expect(device.calls).toEqual([call]);
      expect(device.isBusy).toBe(false);
    });

    it('while busy by default: no event, and the invitation is left for another registration', async () => {
      const { device, registrar } = track(makeRig());
      const events = recordDevice(device);
      await registered(device, events);
      const open = await openOutgoing(device);
      events.length = 0;

      registrar.sendIncomingInvite({ from: 'bob', to: 'alice' });
      await flush();

      expect(events).toEqual([]);
      expect(device.calls).toEqual([open]);
      expect(registrar.received.some((m) => m.isResponse && (m.statusCode ?? 0) >= 300)).toBe(false);
    });

    it('while busy with allowIncomingWhileBusy: incoming(call), and accepting it ends the call in progress', async () => {
      const { device, registrar } = track(makeRig({}, { allowIncomingWhileBusy: true }));
      const events = recordDevice(device);
      await registered(device, events);

      const first = await openOutgoing(device);
      const firstEvents = recordCall(first);
      const second = await pendingIncoming(device, registrar, { from: 'bob', to: 'alice' });

      expect(device.calls).toEqual([first, second]);

      second.accept();

      // The device is busy before the new media opens, and the call in
      // progress is ended at once.
      expect(second.status()).toBe('connecting');
      expect(device.isBusy).toBe(true);
      expect(first.status()).toBe('closed');
      expect(firstEvents).toEqual(['disconnect']);

      await flush();
      expect(second.status()).toBe('open');
      expect(device.calls).toEqual([second]);
    });

    // The row `destroyed | transport incoming | ignored` cannot be driven on
    // the wire: destroy() closes the socket, so no invitation can arrive.
    // tests/device.test.ts drives it against the network-free transport.
  });
});

describe('Call state machine on the wire', () => {
  describe('a pending incoming call', () => {
    it('accept(): connecting at once with no event, then open with accept(call) once the media is up', async () => {
      const { device, registrar } = track(makeRig());
      await device.register();
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      call.accept();

      expect(call.status()).toBe('connecting');
      expect(device.isBusy).toBe(true);
      expect(events).toEqual([]);

      await flush();

      expect(call.status()).toBe('open');
      expect(events).toEqual(['accept']);
    });

    it('accept() whose microphone is refused: disconnect, then error, and the call is closed', async () => {
      const { device, registrar } = track(makeRig());
      await device.register();
      registrar.sdhOfferError = new DOMException('Permission denied', 'NotAllowedError');
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      call.accept();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['disconnect', `error:${ErrorCode.MicrophonePermissionDenied}`]);
    });

    it('reject(): closed with reject, and the caller is told with 600', async () => {
      const { device, registrar } = track(makeRig());
      await device.register();
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      call.reject();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['reject']);
      expect(registrar.received.some((m) => m.isResponse && m.statusCode === 600 && m.reasonPhrase === 'Busy Everywhere')).toBe(true);
    });

    it.each([
      [486, 'Busy Here'],
      [603, 'Decline'],
      [503, 'Service Unavailable'],
    ] as const)('reject({ statusCode: %s }): the caller is told with %s, and not with 600', async (statusCode, reasonPhrase) => {
      const { device, registrar } = track(makeRig());
      await device.register();
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      call.reject({ statusCode });
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['reject']);
      expect(registrar.received.some((m) => m.isResponse && m.statusCode === statusCode && m.reasonPhrase === reasonPhrase)).toBe(true);
      expect(registrar.received.some((m) => m.isResponse && m.statusCode === 600)).toBe(false);
    });

    it('ignore(): closed, no event, and the caller keeps ringing', async () => {
      const { device, registrar } = track(makeRig());
      await device.register();
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      call.ignore();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual([]);
      // No final response went out: as far as the caller knows, it is still ringing.
      expect(registrar.received.some((m) => m.isResponse && (m.statusCode ?? 0) >= 300)).toBe(false);
    });

    it('disconnect(): a no-op — reject() or ignore() ends a pending call', async () => {
      const { device, registrar } = track(makeRig());
      await device.register();
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      call.disconnect();
      await flush();

      expect(call.status()).toBe('pending');
      expect(events).toEqual([]);
    });

    it('remote cancel: closed with cancel', async () => {
      const { device, registrar } = track(makeRig());
      await device.register();
      const call = await pendingIncoming(device, registrar);
      const events = recordCall(call);

      registrar.sendIncomingCancel();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['cancel']);
    });
  });

  describe('an outgoing call being placed', () => {
    it('remote ringing: ringing(false) in ringing; disconnect() from there cancels the INVITE', async () => {
      const { device, registrar } = track(makeRig());
      registrar.script.inviteBehavior = { mode: 'ring-only', ringCode: 180 };
      const call = await device.connect({ params: { To: TO } });
      const events = recordCall(call);
      await flush();

      expect(call.status()).toBe('ringing');
      expect(events).toEqual(['ringing:false']);

      call.disconnect();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['ringing:false', 'disconnect']);
      expect(registrar.received.some((m) => !m.isResponse && m.method === 'CANCEL')).toBe(true);
    });

    it('early media: ringing(true), with the parameters the platform sent so far', async () => {
      const { device, registrar } = track(makeRig());
      registrar.script.inviteBehavior = {
        mode: 'ring-only',
        ringCode: 183,
        ringWithSdp: true,
        callSid: 'CA18300000000000000000000000000000',
      };
      const call = await device.connect({ params: { To: TO } });
      const events = recordCall(call);
      await flush();

      expect(call.status()).toBe('ringing');
      expect(events).toEqual(['ringing:true']);
      expect(call.parameters.CallSid).toBe('CA18300000000000000000000000000000');
    });

    it('disconnect() while still connecting: closed at once', async () => {
      const { device } = track(makeRig());
      const call = await device.connect({ params: { To: TO } });
      const events = recordCall(call);
      expect(call.status()).toBe('connecting');

      call.disconnect();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['disconnect']);

      await flush();
      expect(call.status()).toBe('closed');
      expect(events).toEqual(['disconnect']);
    });

    it('the media opening: open with accept(call), emitted only the first time', async () => {
      const { device, registrar } = track(makeRig());
      const call = await device.connect({ params: { To: TO } });
      const events = recordCall(call);
      await flush();

      expect(call.status()).toBe('open');
      expect(events).toEqual(['ringing:false', 'accept']);
      expect(call.parameters.CallSid).toBe('CA11111111111111111111111111111111');

      // A mid-call re-INVITE reopens the media without announcing a new call.
      registrar.sendRemoteReInvite();
      await flush();

      expect(call.status()).toBe('open');
      expect(events).toEqual(['ringing:false', 'accept']);
    });

    it('refusal (486 Busy Here): error, then disconnect', async () => {
      const { device, registrar } = track(makeRig());
      registrar.script.inviteBehavior = { mode: 'reject', status: 486, reason: 'Busy Here' };
      const call = await device.connect({ params: { To: TO } });
      const events = recordCall(call);
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual([`error:${ErrorCode.BusyHere}`, 'disconnect']);
      expect(device.calls).toEqual([]);
    });

    it.each([
      [603, 'Decline', ErrorCode.Decline],
      [503, 'Service Unavailable', ErrorCode.TemporarilyUnavailable],
    ] as const)('refusal (%s %s): the reason maps to %s', async (status, reason, code) => {
      const { device, registrar } = track(makeRig());
      registrar.script.inviteBehavior = { mode: 'reject', status, reason };
      const call = await device.connect({ params: { To: TO } });
      const events = recordCall(call);
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual([`error:${code}`, 'disconnect']);
      expect(device.calls).toEqual([]);
    });
  });

  describe('an open call', () => {
    it('disconnect(): closed, and BYE reaches the server', async () => {
      const { device, registrar } = track(makeRig());
      await registered(device, recordDevice(device));
      const call = await openOutgoing(device);
      const events = recordCall(call);

      call.disconnect();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['disconnect']);
      expect(registrar.received.some((m) => !m.isResponse && m.method === 'BYE')).toBe(true);
      expect(device.calls).toEqual([]);
    });

    it('remote hangup: answered, then closed with disconnect', async () => {
      const { device, registrar } = track(makeRig());
      const call = await openOutgoing(device);
      const events = recordCall(call);

      registrar.sendRemoteBye();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual(['disconnect']);
      const last = registrar.received.at(-1)!;
      expect(last).toMatchObject({ isResponse: true, statusCode: 200 });
      expect(headerOf(last, 'cseq')).toMatch(/BYE$/);
    });

    it('mute(): the event only when the state changed, and the local track follows', async () => {
      const { device, registrar } = track(makeRig());
      const call = await openOutgoing(device);
      const events = recordCall(call);
      const { audioTrack } = registrar.sdhs[0];

      call.mute();
      expect(call.isMuted()).toBe(true);
      expect(audioTrack.enabled).toBe(false);
      expect(events).toEqual(['mute:true']);

      call.mute(true);
      expect(events).toEqual(['mute:true']);

      call.mute(false);
      expect(call.isMuted()).toBe(false);
      expect(audioTrack.enabled).toBe(true);
      expect(events).toEqual(['mute:true', 'mute:false']);

      call.disconnect();
      call.mute();
      expect(events).toEqual(['mute:true', 'mute:false', 'disconnect']);
    });

    it('sendDigits(): tones go out on the wire, illegal characters throw, and a closed call sends nothing', async () => {
      const { device, registrar } = track(makeRig());
      registrar.allowRtpDtmf = false; // the SIP INFO fallback, which the fake registrar records
      const call = await openOutgoing(device);

      await call.sendDigits('1');
      await flush();

      const infos = () => registrar.received.filter((m) => !m.isResponse && m.method === 'INFO');
      expect(infos()).toHaveLength(1);
      expect(infos()[0].body).toContain('Signal=1');

      expect(() => call.sendDigits('a')).toThrow(InvalidArgumentError);
      expect(infos()).toHaveLength(1);

      call.disconnect();
      await call.sendDigits('2');
      await flush();
      expect(infos()).toHaveLength(1);
    });

    it('sendMessage(): messageSent with a voiceEventSid, and the MESSAGE reaches the server', async () => {
      const { device, registrar } = track(makeRig());
      const call = await openOutgoing(device);
      const events = recordCall(call);

      let sent: CallMessage | undefined;
      call.on('messageSent', (message) => {
        sent = message;
      });

      await call.sendMessage({
        content: JSON.stringify({ state: 'ready' }),
        contentType: 'application/json',
        messageType: 'call-progress',
      });
      await flush();

      expect(events).toEqual(['messageSent']);
      expect(typeof sent?.voiceEventSid).toBe('string');
      const message = registrar.received.find((m) => !m.isResponse && m.method === 'MESSAGE');
      expect(message?.body).toContain('ready');

      // Bad fields throw before anything is sent; a closed call refuses.
      expect(() => call.sendMessage({ content: undefined as never, contentType: 'application/json', messageType: 'x' })).toThrow(InvalidArgumentError);
      expect(() => call.sendMessage({ content: 'x', contentType: 'application/json', messageType: '' })).toThrow(InvalidArgumentError);
      expect(registrar.received.filter((m) => !m.isResponse && m.method === 'MESSAGE')).toHaveLength(1);

      call.disconnect();
      expect(() => call.sendMessage({ content: 'x', contentType: 'application/json', messageType: 'y' })).toThrow(InvalidStateError);
    });

    it('without a CallSid yet: sendMessage refuses', async () => {
      const { device, registrar } = track(makeRig());
      registrar.script.inviteBehavior = { mode: 'ring-only', ringCode: 180 };
      const call = await device.connect({ params: { To: TO } });
      await flush();

      expect(call.parameters.CallSid).toBeUndefined();
      expect(() => call.sendMessage({ content: 'x', contentType: 'application/json', messageType: 'y' })).toThrow(InvalidStateError);
      expect(() => call.sendMessage({ content: 'x', contentType: 'application/json', messageType: 'y' })).toThrow('Call has no CallSid');
    });
  });

  describe('media lost and restored', () => {
    it('open → reconnecting on lost media, → open on restored media, without a second accept', async () => {
      const { device, registrar } = track(makeRig());
      const call = await openOutgoing(device);
      const events = recordCall(call);
      const ice = registrar.sdhs[0].fakePeerConnection;

      // A failure, not a plain disconnection: the call enters `reconnecting`
      // only when a restart actually begins, and a disconnection begins
      // one only with the low-bytes evidence, which this rig has no
      // statistics to bring.
      ice.setIceConnectionState('failed');
      expect(call.status()).toBe('reconnecting');
      expect(events).toEqual([`reconnecting:${ErrorCode.MediaConnectionFailed}`]);

      ice.setIceConnectionState('connected');
      expect(call.status()).toBe('open');
      expect(events).toEqual([`reconnecting:${ErrorCode.MediaConnectionFailed}`, 'reconnected']);
    });

    it('disconnect() while reconnecting: closed', async () => {
      const { device, registrar } = track(makeRig());
      const call = await openOutgoing(device);
      const events = recordCall(call);
      registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
      expect(call.status()).toBe('reconnecting');

      call.disconnect();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual([`reconnecting:${ErrorCode.MediaConnectionFailed}`, 'disconnect']);
    });
  });

  describe('a closed call', () => {
    it('is terminal: every method is a no-op and nothing the wire says raises an event', async () => {
      const { device, registrar } = track(makeRig());
      const call = await openOutgoing(device);
      call.disconnect();
      await flush();
      const events = recordCall(call);

      call.accept();
      call.reject();
      call.ignore();
      call.disconnect();
      call.mute();
      await call.sendDigits('3');

      registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
      registrar.sendRemoteBye();
      await flush();

      expect(call.status()).toBe('closed');
      expect(events).toEqual([]);
      expect(device.calls).toEqual([]);
    });
  });
});
