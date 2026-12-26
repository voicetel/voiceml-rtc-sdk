import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { Call } from '../src/call';
import { Device } from '../src/device';
import type { DeviceEvents, DeviceOptions } from '../src/device';
import { InvalidArgumentError, InvalidStateError, VoiceMLError, voiceMLError } from '../src/errors';
import { Logger } from '../src/logger';
import { VERSION } from '../src/version';
import { FakeTransport, recorder, tokenExpiringAt } from './helpers/fake-transport';

const DEVICE_EVENTS = [
  'destroyed',
  'error',
  'incoming',
  'registered',
  'registering',
  'tokenWillExpire',
  'unregistered',
] as const satisfies readonly (keyof DeviceEvents)[];

// A fixed instant the tests run at, so that none depends on the day.
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const TOKEN = tokenExpiringAt((NOW + HOUR) / 1000, 'alice');
const DEFAULT_CLOSE_PROTECTION = 'A call is currently in progress. Leaving or reloading the page will end the call.';
const ARRIVING = { From: '+15550001111', CallSid: 'CA11111111111111111111111111111111', To: 'client:alice' };

type Made = {
  device: Device;
  transport: FakeTransport;
  /** Every event raised, in order. */
  events: string[];
  /** The arguments the index-th raising of an event took. */
  args: (event: string, index?: number) => unknown[];
};

function makeDevice(options: Partial<DeviceOptions> = {}, token = TOKEN): Made {
  const transport = new FakeTransport();
  const device = new Device(token, { transport, ...options });
  const { log, sequence, on } = recorder();

  for (const name of DEVICE_EVENTS) {
    device.on(name, ((...args: unknown[]) => on(name, ...args)) as never);
  }

  return { device, transport, events: sequence, args: (event, index = 0) => log[event]?.[index] ?? [] };
}

/** A device that has not registered. */
function unregistered(): Made {
  return makeDevice();
}

/** A device whose registration is in flight, held open until finish is called. */
function registering(): Made & { pending: Promise<void>; finish: () => void } {
  const made = makeDevice();
  const finish = made.transport.holdRegistration();

  return { ...made, pending: made.device.register(), finish };
}

/**
 * A device that has registered. The events of registering are cleared: a
 * test is about what happens from here on.
 */
async function registered(options: Partial<DeviceOptions> = {}, token = TOKEN): Promise<Made> {
  const made = makeDevice(options, token);
  await made.device.register();
  made.events.length = 0;

  return made;
}

/** A device that has been destroyed. */
function destroyed(): Made {
  const made = makeDevice();
  made.device.destroy();

  return made;
}

/** Has the platform deliver a call, and answers with it and its transport call. */
function arrive(made: Made): { call: Call; media: ReturnType<FakeTransport['deliver']> } {
  let raised: Call | undefined;

  made.device.once('incoming', (call) => {
    raised = call;
  });

  const media = made.transport.deliver(ARRIVING, { FirstName: 'Jane' });

  return { call: raised as Call, media };
}

const codeOf = (args: unknown[]): number => (args[0] as VoiceMLError).code;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a device as it is created', () => {
  it('is unregistered, and opens nothing: no connection is made until asked', () => {
    const { device, transport, events } = unregistered();

    expect(device.state).toBe('unregistered');
    expect(device.isBusy).toBe(false);
    expect(device.calls).toEqual([]);
    expect(device.identity).toBeNull();
    expect(transport.registered).toBe(false);
    expect(transport.calls).toEqual([]);
    expect(events).toEqual([]);
  });

  it('destroys the transport and opens no audio when a transport refuses the token during construction', () => {
    const transport = new FakeTransport();
    transport.tokenUpdateError = new Error('unreadable token');
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('navigator', { mediaDevices });

    expect(() => new Device(TOKEN, { transport })).toThrow('unreadable token');

    expect(transport.destroyed).toBe(true);
    expect(mediaDevices.addEventListener).not.toHaveBeenCalled();
  });

  it('holds its token, and gives it to the transport at once', () => {
    const { device, transport } = unregistered();

    expect(device.token).toBe(TOKEN);
    expect(transport.token).toBe(TOKEN);
  });

  it.each([undefined, null, 42, {}])('refuses a token that is not a string: %j', (token) => {
    expect(() => new Device(token as never, { transport: new FakeTransport() })).toThrow(InvalidArgumentError);
    expect(() => new Device(token as never, { transport: new FakeTransport() })).toThrow('Parameter "token" must be of type "string".');
  });

  it('refuses a token that names no account, and says what is needed', () => {
    const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const noAccount = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'not-a-sid', exp: (NOW + HOUR) / 1000, grants: { identity: 'alice' } })}.signature`;
    expect(() => new Device(noAccount, {} as DeviceOptions)).toThrow(InvalidArgumentError);
    expect(() => new Device(noAccount, {} as DeviceOptions)).toThrow('The token names no account, so no client domain follows from it');
  });
});

// The table of a device's life: from each state, what each method does.
// Every row is the documented behaviour of the Device.
describe.each([
  ['unregistered', async (): Promise<Made> => unregistered()],
  ['registering', async (): Promise<Made> => registering()],
  ['registered', async (): Promise<Made> => registered()],
  ['destroyed', async (): Promise<Made> => destroyed()],
] as const)('a device that is %s', (state, make) => {
  const isUnregistered = state === 'unregistered';
  const isRegistered = state === 'registered';
  const isDestroyed = state === 'destroyed';

  it('is in that state', async () => {
    expect((await make()).device.state).toBe(state);
  });

  it(`register(): ${isUnregistered ? 'registers it: registering, then registered' : 'refuses, naming the state'}`, async () => {
    const { device, transport, events } = await make();

    if (isUnregistered) {
      await expect(device.register()).resolves.toBeUndefined();

      expect(device.state).toBe('registered');
      expect(transport.registered).toBe(true);
      expect(events).toEqual(['registering', 'registered']);
    } else {
      await expect(device.register()).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.register()).rejects.toThrow(`Attempt to register when device is in state "${state}". Must be "unregistered".`);
    }
  });

  it(`unregister(): ${isRegistered ? 'unregisters it' : 'refuses, naming the state'}`, async () => {
    const { device, transport, events } = await make();

    if (isRegistered) {
      await expect(device.unregister()).resolves.toBeUndefined();

      expect(device.state).toBe('unregistered');
      expect(transport.registered).toBe(false);
      expect(events).toEqual(['unregistered']);
    } else {
      await expect(device.unregister()).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.unregister()).rejects.toThrow(`Attempt to unregister when device is in state "${state}". Must be "registered".`);
    }
  });

  it(`connect(): ${isDestroyed ? 'refuses: the device is destroyed' : 'places a call, whatever state it is in'}`, async () => {
    const { device, events } = await make();

    // What is asserted is what connect raises, not how the state was reached.
    events.length = 0;

    if (isDestroyed) {
      await expect(device.connect()).rejects.toBeInstanceOf(InvalidStateError);
      await expect(device.connect()).rejects.toThrow('Device has been destroyed.');
    } else {
      const call = await device.connect({ params: { To: '+15550001234' } });

      expect(call).toBeInstanceOf(Call);
      expect(call.direction).toBe('OUTGOING');
      expect(call.status()).toBe('connecting');
      expect(call.customParameters.get('To')).toBe('+15550001234');
      expect(device.state).toBe(state);
      expect(device.isBusy).toBe(true);
      expect(device.calls).toEqual([call]);
      expect(events).toEqual([]);
    }
  });

  it(`updateToken(): ${isDestroyed ? 'refuses: the device is destroyed' : 'takes the token'}`, async () => {
    const { device, transport } = await make();
    const fresh = tokenExpiringAt((NOW + 2 * HOUR) / 1000, 'alice');

    if (isDestroyed) {
      expect(() => device.updateToken(fresh)).toThrow(InvalidStateError);
      expect(() => device.updateToken(fresh)).toThrow('Attempt to "updateToken" when device is in state "destroyed".');
    } else {
      device.updateToken(fresh);

      expect(device.token).toBe(fresh);
      expect(transport.token).toBe(fresh);
      expect(device.state).toBe(state);
    }
  });

  it(`destroy(): ${isDestroyed ? 'raises nothing more' : `destroys it${isUnregistered ? '' : ', raising unregistered first'}`}`, async () => {
    const { device, transport, events } = await make();

    // What is asserted is what destroy raises, not how the state was reached.
    events.length = 0;

    device.destroy();

    expect(device.state).toBe('destroyed');
    expect(transport.destroyed).toBe(true);
    expect(events).toEqual(isDestroyed ? [] : isUnregistered ? ['destroyed'] : ['unregistered', 'destroyed']);
  });
});

describe('register()', () => {
  it('raises registering at once, with no argument, and before anything is known', () => {
    const { device, events, args } = registering();

    expect(device.state).toBe('registering');
    expect(events).toEqual(['registering']);
    expect(args('registering')).toEqual([]);
    expect(device.identity).toBeNull();
  });

  it('raises registered, with no argument, once the transport has it', async () => {
    const { device, transport, events, args, pending, finish } = registering();

    finish();
    await pending;

    expect(device.state).toBe('registered');
    expect(transport.registered).toBe(true);
    expect(events).toEqual(['registering', 'registered']);
    expect(args('registered')).toEqual([]);
  });

  it('is the identity of the token once registered, and null until then', async () => {
    const { device } = await registered();

    expect(device.identity).toBe('alice');
  });

  it('takes a transport that resolves without announcing the registration as registered', async () => {
    const { device, transport, events } = unregistered();
    transport.silentRegistration = true;

    await device.register();

    expect(device.state).toBe('registered');
    // The device announces its own change of state, however it learned of it.
    expect(events).toEqual(['registering', 'registered']);
  });

  it('reports a failure with error, has the device unregistered by then, and rejects', async () => {
    const { device, transport, events, args } = unregistered();
    transport.registerError = new Error('no route to the platform');

    await expect(device.register()).rejects.toMatchObject({ code: 31000, message: 'UnknownError (31000): no route to the platform' });

    expect(device.state).toBe('unregistered');
    expect(transport.registered).toBe(false);
    expect(events).toEqual(['registering', 'unregistered', 'error']);
    expect(codeOf(args('error'))).toBe(31000);
    expect((args('error')[0] as VoiceMLError).message).toBe('UnknownError (31000): no route to the platform');
  });

  it('lets the error handler register the device again', async () => {
    const { device, transport } = unregistered();
    const seen: string[] = [];

    // A fault that is over by the time the handler runs. One that lasted
    // would be retried forever by a handler that retries on every error: a
    // handler is to back off, as it is with any SDK.
    transport.registerError = voiceMLError(53000);
    device.on('error', () => {
      seen.push(device.state);
      transport.registerError = undefined;
      void device.register();
    });

    await expect(device.register()).rejects.toBeInstanceOf(VoiceMLError);
    await vi.advanceTimersByTimeAsync(0);

    expect(seen).toEqual(['unregistered']);
    expect(device.state).toBe('registered');
  });

  it('reports a refusal the platform gives by its error', async () => {
    const { device, transport, args } = unregistered();
    const refused = voiceMLError(31202, 'signature');

    transport.registerError = refused;
    await expect(device.register()).rejects.toBe(refused);

    expect(args('error')).toEqual([refused]);
  });

  it('is not put through when the device was destroyed while the transport worked', async () => {
    const { device, events, pending, finish, transport } = registering();

    device.destroy();
    events.length = 0;
    finish();
    await pending;

    expect(device.state).toBe('destroyed');
    expect(events).toEqual([]);
    expect(transport.destroyed).toBe(true);
  });

  it('raises no failure when the device was destroyed while the transport worked, and it failed', async () => {
    const { device, events, pending, finish, transport } = registering();

    transport.registerError = new Error('too late');
    device.destroy();
    events.length = 0;
    finish();
    await expect(pending).resolves.toBeUndefined();

    expect(device.state).toBe('destroyed');
    expect(events).toEqual([]);
  });
});

describe('unregister()', () => {
  it('reports a failure with error, rejects, and leaves the device registered', async () => {
    const { device, transport, events } = await registered();
    vi.spyOn(transport, 'unregister').mockRejectedValue(new Error('the platform did not answer'));

    await expect(device.unregister()).rejects.toThrow('the platform did not answer');

    expect(device.state).toBe('registered');
    expect(events).toEqual(['error']);
  });

  it('does not end a call in progress', async () => {
    const { device } = await registered();
    const call = await device.connect();

    await device.unregister();

    expect(call.status()).toBe('connecting');
  });

  it('keeps the identity it had', async () => {
    const { device } = await registered();

    await device.unregister();

    expect(device.identity).toBe('alice');
  });
});

describe('the registration dropping', () => {
  it('has the device unregistered, and registered again when the transport recovers', async () => {
    const { device, transport, events } = await registered();

    transport.goOffline();

    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['unregistered']);

    transport.registered = true;
    transport.emit('registered');

    expect(device.state).toBe('registered');
    expect(events).toEqual(['unregistered', 'registered']);
  });

  it('takes a registration away that was still being set up', () => {
    const { device, transport, events } = registering();

    transport.goOffline();

    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['registering', 'unregistered']);
  });
});

describe('connect()', () => {
  it('resolves at once with the call connecting, and with no parameters from the platform yet', async () => {
    const { device } = await registered();

    const call = await device.connect({ params: { To: '+15550001234', agent: 'Smith' } });

    expect(call.parameters).toEqual({});
    expect([...call.customParameters]).toEqual([
      ['To', '+15550001234'],
      ['agent', 'Smith'],
    ]);
  });

  it('passes the transport a copy of the parameters', async () => {
    const { device, transport } = await registered();
    const params = { To: '+15550001234' };

    await device.connect({ params });
    params.To = 'changed afterwards';

    expect(transport.calls[0].customParameters.get('To')).toBe('+15550001234');
  });

  it('rejects an early transport setup failure without exposing a Call, and can retry', async () => {
    const { device, transport, events } = await registered();
    const failure = voiceMLError(53000, 'offline');
    vi.spyOn(transport, 'connect').mockImplementationOnce(() => {
      throw failure;
    });

    await expect(device.connect()).rejects.toBe(failure);

    expect(device.calls).toEqual([]);
    expect(device.isBusy).toBe(false);
    expect(events).toEqual([]);

    const call = await device.connect();
    expect(device.calls).toEqual([call]);
    expect(call.status()).toBe('connecting');
  });

  it('reserves the outgoing slot during early setup without exposing a busy Call', async () => {
    const { device, transport } = await registered();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connect = transport.connect.bind(transport);
    vi.spyOn(transport, 'connect').mockImplementationOnce(async (params) => {
      await gate;
      return connect(params);
    });

    const placing = device.connect();
    expect(device.calls).toEqual([]);
    expect(device.isBusy).toBe(false);
    await expect(device.connect()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(device.connect()).rejects.toThrow('A Call is already active');
    expect(transport.calls).toEqual([]);

    release();
    const call = await placing;
    expect(device.calls).toEqual([call]);
    expect(device.isBusy).toBe(true);
  });

  it('ends the outgoing call when replacing the active call accepts another one', async () => {
    const made = await registered({ allowIncomingWhileBusy: true });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connect = made.transport.connect.bind(made.transport);
    vi.spyOn(made.transport, 'connect').mockImplementationOnce(async (params) => {
      await gate;
      return connect(params);
    });
    const placing = made.device.connect();
    const first = arrive(made);
    const second = arrive(made);
    first.call.on('disconnect', () => second.call.accept());
    first.call.accept();

    release();
    const outgoing = await placing;

    expect(outgoing.status()).toBe('closed');
    expect(second.call.status()).toBe('connecting');
    expect(made.device.calls).toEqual([second.call]);
    expect(made.transport.calls.at(-1)!.disconnected).toBe(1);
  });

  it('lets a replaced call\'s disconnectAll handler end the outgoing call being placed', async () => {
    const made = await registered({ allowIncomingWhileBusy: true });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connect = made.transport.connect.bind(made.transport);
    vi.spyOn(made.transport, 'connect').mockImplementationOnce(async (params) => {
      await gate;
      return connect(params);
    });
    const placing = made.device.connect();
    const first = arrive(made);
    const pending = arrive(made);
    first.call.on('disconnect', () => made.device.disconnectAll());
    first.call.accept();

    release();
    const outgoing = await placing;

    expect(outgoing.status()).toBe('closed');
    expect(pending.call.status()).toBe('closed');
    expect(made.device.calls).toEqual([]);
    expect(made.transport.calls.at(-1)!.disconnected).toBe(1);
  });

  it('cleans up a custom transport call that finishes after destroy()', async () => {
    const { device, transport } = await registered();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connect = transport.connect.bind(transport);
    vi.spyOn(transport, 'connect').mockImplementationOnce(async (params) => {
      await gate;
      return connect(params);
    });

    const placing = device.connect();
    device.destroy();
    release();

    await expect(placing).rejects.toBeInstanceOf(InvalidStateError);
    expect(device.calls).toEqual([]);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0].disconnected).toBe(1);
  });

  it('places a call without parameters', async () => {
    const { device } = await registered();

    const call = await device.connect();

    expect(call.customParameters.size).toBe(0);
  });

  it('checks the UTF-8 size of all keys and values before dialing', async () => {
    const { device, transport } = makeDevice();
    const params = { To: 'x', note: 'é'.repeat(396) };
    await expect(device.connect({ params: { ...params, id: '' } })).rejects.toMatchObject({ code: 31103 });
    expect(transport.calls).toHaveLength(0);
    await device.connect({ params: { ...params, a: '' } });
    expect(transport.calls).toHaveLength(1);
  });

  it('leaves what goes wrong with a call to the call', async () => {
    const made = await registered();
    const outgoing = await made.device.connect();
    const heard: number[] = [];
    outgoing.on('error', (error) => heard.push(error.code));
    made.transport.calls[0].fail(53405);
    made.transport.calls[0].hangUp(voiceMLError(31002));

    expect(heard).toEqual([53405, 31002]);
    expect(made.events).not.toContain('error');
  });

  it.each([20101, 20104, 31201, 31202, 31203, 31204, 31205, 31207])(
    'raises a refusal of its token (%i) with the call it was found by, before the call does',
    async (code) => {
      const made = await registered();
      const call = await made.device.connect();
      const order: string[] = [];
      made.device.on('error', () => order.push('device.error'));
      call.on('error', () => order.push('call.error'));
      call.on('disconnect', () => order.push('call.disconnect'));
      const error = voiceMLError(code);
      made.transport.calls[0].hangUp(error);

      expect(made.args('error')).toEqual([error, call]);
      expect(order).toEqual(['device.error', 'call.error', 'call.disconnect']);
    },
  );

  it('refuses a second call while one is active', async () => {
    const { device, transport } = await registered();
    await device.connect();

    await expect(device.connect()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(device.connect()).rejects.toThrow('A Call is already active');

    expect(transport.calls).toHaveLength(1);
  });

  it('ignores all pending invitations when placing a call', async () => {
    const made = await registered();
    const first = arrive(made);
    const second = arrive(made);
    expect(made.device.calls).toEqual([first.call, second.call]);
    const placed = await made.device.connect();
    expect(made.device.calls).toEqual([placed]);
    expect(first.media.ignored).toBe(1);
    expect(second.media.ignored).toBe(1);
  });

  it('becomes busy on acceptance and replaces the active call on a second acceptance', async () => {
    const made = await registered();
    const first = arrive(made);
    const second = arrive(made);
    first.call.accept();
    expect(made.device.isBusy).toBe(true);
    second.call.accept();
    expect(first.media.disconnected).toBe(1);
    expect(made.device.calls).toEqual([second.call]);
  });

  it('releases every ended call on a long-lived device', async () => {
    const { device } = await registered();
    for (let i = 0; i < 200; i++) (await device.connect()).disconnect();
    expect(device['callsList'].size).toBe(0);
  });

  it('takes another call once the last is over', async () => {
    const { device, transport } = await registered();
    const first = await device.connect();

    first.disconnect();

    expect(device.isBusy).toBe(false);
    expect(device.calls).toEqual([]);

    const second = await device.connect();

    expect(second).not.toBe(first);
    expect(device.calls).toEqual([second]);
    expect(transport.calls).toHaveLength(2);
  });
});

describe('a call arriving', () => {
  it('raises incoming with the call: pending, incoming, carrying what the platform and the application sent', async () => {
    const made = await registered();

    const { media, call } = arrive(made);

    expect(made.events).toEqual(['incoming']);
    expect(made.args('incoming')).toEqual([call]);
    expect(call).toBeInstanceOf(Call);
    expect(call.direction).toBe('INCOMING');
    expect(call.status()).toBe('pending');
    expect(call.parameters).toMatchObject(ARRIVING);
    expect(call.customParameters.get('FirstName')).toBe('Jane');
    expect(made.device.isBusy).toBe(false);
    expect(made.device.calls).toEqual([call]);

    // Answering it is the application's to do: the device leaves it alone.
    expect(media.accepted).toBe(0);
    expect(media.ignored).toBe(0);
    expect(media.rejected).toBe(0);
  });

  it('is the application\'s to answer: accepting it is no concern of the device', async () => {
    const made = await registered();

    const { call, media } = arrive(made);

    call.accept();

    expect(made.events).toEqual(['incoming']);
    expect(call.status()).toBe('connecting');
    expect(media.accepted).toBe(1);
    expect(made.device.calls).toEqual([call]);
  });

  it('is ignored while the device is on a call, and goes on ringing wherever else it may', async () => {
    const made = await registered();
    await made.device.connect();
    made.events.length = 0;

    const { media } = arrive(made);

    expect(made.events).toEqual([]);
    expect(media.ignored).toBe(1);
    expect(made.device.calls).toHaveLength(1);
  });

  it('is raised while the device is on a call when told to', async () => {
    const made = await registered({ allowIncomingWhileBusy: true });
    await made.device.connect();
    made.events.length = 0;

    const { media } = arrive(made);

    expect(made.events).toEqual(['incoming']);
    expect(made.device.calls).toHaveLength(2);
    expect(media.ignored).toBe(0);
  });

  it.each([
    ['declined', (call: Call): void => call.reject()],
    ['ignored', (call: Call): void => call.ignore()],
    ['cancelled by the caller', (_call: Call, media: ReturnType<FakeTransport['deliver']>): void => media.cancel()],
    // A call that was not answered is not disconnected: it is declined or
    // ignored. Disconnecting ends a call that was answered.
    ['answered, then disconnected', (call: Call): void => {
      call.accept();
      call.disconnect();
    }],
  ] as const)('frees the device once it is %s', async (_, end) => {
    const made = await registered();
    const { call, media } = arrive(made);

    (end as (call: Call, media: ReturnType<FakeTransport['deliver']>) => void)(call, media);

    expect(call.status()).toBe('closed');
    expect(made.device.isBusy).toBe(false);
    expect(made.device.calls).toEqual([]);
  });

  it('is ignored by a destroyed device', () => {
    const made = destroyed();
    made.events.length = 0;

    const { media } = arrive(made);

    expect(media.ignored).toBe(1);
  });
});

describe('disconnectAll()', () => {
  it('ends every call the device is on', async () => {
    const made = await registered({ allowIncomingWhileBusy: true });
    const placed = await made.device.connect();
    const { call: arrivedCall } = arrive(made);
    arrivedCall.accept();

    made.device.disconnectAll();

    expect(placed.status()).toBe('closed');
    expect(arrivedCall.status()).toBe('closed');
    expect(made.transport.calls.map((call) => call.disconnected)).toEqual([1, 1]);
    expect(made.device.calls).toEqual([]);
  });

  it('does not touch a call that was not answered', async () => {
    const made = await registered();

    const { media } = arrive(made);
    made.device.disconnectAll();

    expect(media.disconnected).toBe(0);
  });
});

describe('destroy()', () => {
  it('declines the calls not answered, and ends the others, before raising destroyed', async () => {
    const made = await registered({ allowIncomingWhileBusy: true });
    const placed = await made.device.connect();
    const { call: pending } = arrive(made);
    made.events.length = 0;

    made.device.destroy();

    expect(placed.status()).toBe('closed');
    expect(pending.status()).toBe('closed');
    expect(made.transport.calls[0].disconnected).toBe(1);
    expect(made.transport.calls[1].rejected).toBe(1);
    expect(made.events).toEqual(['unregistered', 'destroyed']);
    expect(made.device.calls).toEqual([]);
  });

  it('removes every listener, and raises nothing afterwards', async () => {
    const { device, transport, events } = await registered();
    const reported = vi.spyOn(globalThis, 'reportError');

    device.destroy();
    events.length = 0;
    transport.emit('error', voiceMLError(31005));
    transport.emit('registered');
    transport.deliver();

    expect(device.eventNames()).toEqual([]);
    expect(device.listenerCount('error')).toBe(0);
    expect(events).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });

  it('detaches its logger even when a listener throws from destroy()', async () => {
    Logger.setLevel('error');
    const made = await registered();
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    made.device.on('destroyed', () => {
      throw new Error('listener failed');
    });
    try {
      expect(() => made.device.destroy()).toThrow('listener failed');
      Logger.setLevel('debug');
      (made.device as unknown as { log: Logger }).log.debug('after detach');
      expect(debug).not.toHaveBeenCalled();
    } finally {
      Logger.setLevel('error');
    }
  });

  it('is over for good: nothing more can be asked of the device', async () => {
    const { device } = destroyed();

    await expect(device.register()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(device.unregister()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(device.connect()).rejects.toBeInstanceOf(InvalidStateError);
    expect(() => device.updateToken(TOKEN)).toThrow(InvalidStateError);
    expect(() => device.updateOptions({})).toThrow(InvalidStateError);
    expect(device.isBusy).toBe(false);
    expect(device.calls).toEqual([]);
  });

  it('destroys nothing twice: a second destroy raises nothing and throws nothing', () => {
    const { device, transport } = destroyed();
    const { sequence, on } = recorder();

    device.on('destroyed', (() => on('destroyed')) as never);

    expect(() => device.destroy()).not.toThrow();

    expect(sequence).toEqual([]);
    expect(transport.destroyed).toBe(true);
  });
});

describe('updateToken()', () => {
  it.each([undefined, null, 42])('refuses a token that is not a string: %j', async (token) => {
    const { device, transport } = await registered();

    expect(() => device.updateToken(token as never)).toThrow(InvalidArgumentError);
    expect(() => device.updateToken(token as never)).toThrow('Parameter "token" must be of type "string".');
    expect(transport.token).toBe(TOKEN);
  });

  it('is the identity of the new token once that is registered, and not before', async () => {
    const { device, transport } = await registered();

    device.updateToken(tokenExpiringAt((NOW + HOUR) / 1000, 'bob'));
    expect(device.identity).toBe('alice');

    transport.emit('unregistered');
    transport.emit('registered');
    expect(device.identity).toBe('bob');
  });

  it('goes on with the token it has when the transport cannot read the new one', async () => {
    const { device, transport } = await registered();
    const errors: number[] = [];
    device.on('error', (error) => errors.push(error.code));
    vi.spyOn(transport, 'updateToken').mockImplementation(() => {
      throw new Error('unreadable');
    });

    expect(() => device.updateToken('not-a-token')).not.toThrow();
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);

    expect(errors).toEqual([20101]);
    expect(device.token).toBe(TOKEN);
    expect(device.identity).toBe('alice');
    expect(device.state).toBe('registered');
  });

  it('raises no error for a device that was destroyed meanwhile', async () => {
    const { device, transport } = await registered();
    const reported = vi.fn();
    vi.stubGlobal('reportError', reported);
    vi.spyOn(transport, 'updateToken').mockImplementation(() => {
      throw new Error('unreadable');
    });

    device.updateToken('not-a-token');
    device.destroy();
    await vi.advanceTimersByTimeAsync(0);

    expect(reported).not.toHaveBeenCalled();
  });

  it('with the token the device has, gives the transport nothing to do', async () => {
    const { device, transport } = await registered();
    const given = vi.spyOn(transport, 'updateToken');

    device.updateToken(device.token);

    expect(given).not.toHaveBeenCalled();
  });

  it('changes no state', async () => {
    const { device } = await registered();

    device.updateToken(tokenExpiringAt((NOW + HOUR) / 1000));

    expect(device.state).toBe('registered');
  });
});

describe('updateOptions()', () => {
  it('throws when the device is destroyed', () => {
    const { device } = destroyed();

    expect(() => device.updateOptions({ allowIncomingWhileBusy: true })).toThrow(InvalidStateError);
    expect(() => device.updateOptions({ allowIncomingWhileBusy: true })).toThrow(
      'Attempt to "updateOptions" when device is in state "destroyed".',
    );
  });

  it('toggles allowIncomingWhileBusy without recreating the device', async () => {
    const made = await registered();
    await made.device.connect();
    made.events.length = 0;

    made.device.updateOptions({ allowIncomingWhileBusy: true });
    const first = arrive(made);

    expect(made.events).toEqual(['incoming']);
    expect(first.media.ignored).toBe(0);

    made.events.length = 0;
    made.device.updateOptions({ allowIncomingWhileBusy: false });
    const second = arrive(made);

    expect(made.events).toEqual([]);
    expect(second.media.ignored).toBe(1);
  });

  it('gives tokenWillExpire another lead from the next connection on', async () => {
    const { device, transport, events } = await registered({}, tokenExpiringAt(NOW / 1000 + 60));

    device.updateOptions({ tokenRefreshMs: 20_000 });
    transport.emit('connected');
    await vi.advanceTimersByTimeAsync(39_999);

    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(events).toEqual(['tokenWillExpire']);
  });

  it('changes the log level at runtime', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const { device } = await registered();

    expect(debug).not.toHaveBeenCalled();

    device.updateOptions({ logLevel: 'debug' });
    await device.unregister();

    expect(debug).toHaveBeenCalledWith('[Device] State change: unregistered');
  });

  it('arms, replaces and disarms closeProtection', async () => {
    type Listener = (event: { preventDefault: () => void; returnValue: unknown }) => void;
    const listeners = new Set<Listener>();
    vi.stubGlobal('window', {
      addEventListener: (name: string, handler: Listener): void => {
        if (name === 'beforeunload') {
          listeners.add(handler);
        }
      },
      removeEventListener: (name: string, handler: Listener): void => {
        if (name === 'beforeunload') {
          listeners.delete(handler);
        }
      },
    });

    const { device } = await registered();
    await device.connect();

    device.updateOptions({ closeProtection: 'Hold on' });
    expect(listeners.size).toBe(1);

    const firstEvent = { preventDefault: vi.fn<() => void>(), returnValue: undefined as unknown };
    for (const listener of listeners) {
      listener(firstEvent);
    }
    expect(firstEvent.returnValue).toBe('Hold on');

    device.updateOptions({ closeProtection: true });
    expect(listeners.size).toBe(1);

    const secondEvent = { preventDefault: vi.fn<() => void>(), returnValue: undefined as unknown };
    for (const listener of listeners) {
      listener(secondEvent);
    }
    expect(secondEvent.returnValue).toBe(DEFAULT_CLOSE_PROTECTION);

    device.updateOptions({ closeProtection: false });
    expect(listeners.size).toBe(0);
  });
});

describe('tokenWillExpire', () => {
  const IN_A_MINUTE = tokenExpiringAt(NOW / 1000 + 60);

  it('is raised ten seconds before the token expires, with the device', async () => {
    const { device, events, args } = await registered({}, IN_A_MINUTE);

    await vi.advanceTimersByTimeAsync(49_999);

    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(events).toEqual(['tokenWillExpire']);
    expect(args('tokenWillExpire')).toEqual([device]);
  });

  it('is raised once', async () => {
    const { events } = await registered({}, IN_A_MINUTE);

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(events).toEqual(['tokenWillExpire']);
  });

  it('takes its lead from tokenRefreshMs', async () => {
    const { events } = await registered({ tokenRefreshMs: 30_000 }, IN_A_MINUTE);

    await vi.advanceTimersByTimeAsync(29_999);

    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(events).toEqual(['tokenWillExpire']);
  });

  it('notifies immediately inside the window and only once across registration', async () => {
    const { events } = await registered({}, tokenExpiringAt(NOW / 1000 + 5));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['tokenWillExpire']);
  });

  it('splits long delays without firing early', async () => {
    const delay = 800 * HOUR;
    const { events } = await registered({}, tokenExpiringAt((NOW + delay) / 1000));
    await vi.advanceTimersByTimeAsync(delay - 10001);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['tokenWillExpire']);
  });

  it.each([0, -5])('skips an expired token (%i seconds)', async (seconds) => {
    const { events } = await registered({}, tokenExpiringAt(NOW / 1000 + seconds));

    await vi.advanceTimersByTimeAsync(HOUR);

    expect(events).toEqual([]);
  });

  it('is not raised for a token that does not say when it expires', async () => {
    const { events } = await registered({}, 'not-a-token');

    await vi.advanceTimersByTimeAsync(HOUR);

    expect(events).toEqual([]);
  });

  it('keeps the same deadline across registration', async () => {
    const made = unregistered();

    await vi.advanceTimersByTimeAsync(HOUR / 2);
    await made.device.register();
    made.events.length = 0;
    await vi.advanceTimersByTimeAsync(HOUR / 2 - 10_000 - 1);

    expect(made.events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(made.events).toEqual(['tokenWillExpire']);
  });

  it('warns a device that only places calls from its first call on', async () => {
    const idle = unregistered();
    const calling = unregistered();
    await calling.device.connect();

    await vi.advanceTimersByTimeAsync(HOUR);

    expect(idle.events).toEqual([]);
    expect(calling.events).toEqual(['tokenWillExpire']);
  });

  it('counts from the first registration or call with a transport that does not report its connection', async () => {
    const registers = unregistered();
    registers.transport.reportsConnection = false;
    await registers.device.register();
    const calls = unregistered();
    calls.transport.reportsConnection = false;
    await calls.device.connect();

    await vi.advanceTimersByTimeAsync(HOUR);

    expect(registers.events).toContain('tokenWillExpire');
    expect(calls.events).toEqual(['tokenWillExpire']);
  });

  it('continues after unregistering', async () => {
    const { device, events } = await registered();

    await device.unregister();
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(events).toEqual(['unregistered', 'tokenWillExpire']);
  });

  it('starts again for a new token', async () => {
    const { device, events } = await registered();
    await vi.advanceTimersByTimeAsync(HOUR - 10_000);

    expect(events).toEqual(['tokenWillExpire']);

    // The new token expires two hours from the start and is given at
    // 59m50s, so its notice is due at 1h59m50s: an hour after it was given.
    device.updateToken(tokenExpiringAt((NOW + 2 * HOUR) / 1000));
    events.length = 0;
    await vi.advanceTimersByTimeAsync(HOUR - 1);

    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(events).toEqual(['tokenWillExpire']);
  });

  it('is not left to fire once the platform has said the token expired', async () => {
    const { transport, events } = await registered();

    transport.refuse(31205);
    events.length = 0;
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(events).toEqual([]);
  });

  it('is still raised after another error', async () => {
    const { transport, events } = await registered();

    transport.refuse(31005);
    events.length = 0;
    await vi.advanceTimersByTimeAsync(HOUR - 10_000);

    expect(events).toEqual(['tokenWillExpire']);
  });

  it('is not raised once the device is destroyed', async () => {
    const { device, events } = await registered();

    device.destroy();
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(events).toEqual(['unregistered', 'destroyed']);
  });
});

describe('error', () => {
  it('is raised with what the transport reports, and nothing else changes', async () => {
    const { device, transport, events, args } = await registered();
    const refused = voiceMLError(31204, 'no voice grant');

    transport.refuse(31204, 'no voice grant');

    expect(events).toEqual(['error']);
    expect(args('error')).toEqual([refused]);
    expect(device.state).toBe('registered');
  });

  it('is not raised for a device that has no listener left', async () => {
    const { device, transport } = await registered();
    const heard = vi.fn();

    device.once('error', heard);
    device.off('error', heard);

    transport.refuse(31005);

    expect(heard).not.toHaveBeenCalled();
  });
});

describe('closeProtection', () => {
  type Listener = (event: { preventDefault: () => void; returnValue: unknown }) => void;

  function stubWindow(): {
    added: Array<[string, Listener]>;
    removed: Array<[string, Listener]>;
    leave: () => { preventDefault: Mock<() => void>; returnValue: unknown };
  } {
    const added: Array<[string, Listener]> = [];
    const removed: Array<[string, Listener]> = [];
    const listeners = new Map<string, Listener>();

    vi.stubGlobal('window', {
      addEventListener: (name: string, handler: Listener): void => {
        added.push([name, handler]);
        listeners.set(name, handler);
      },
      removeEventListener: (name: string, handler: Listener): void => {
        removed.push([name, handler]);
      },
    });

    return {
      added,
      removed,
      leave: () => {
        const event = { preventDefault: vi.fn<() => void>(), returnValue: undefined as unknown };
        listeners.get('beforeunload')?.(event);

        return event;
      },
    };
  }

  it('is off by default: leaving the page on a call is not questioned', async () => {
    const window = stubWindow();
    const { device } = await registered();
    await device.connect();

    expect(window.added.map(([name]) => name)).toEqual(['pagehide', 'pageshow']);
  });

  it('with true, asks to confirm leaving while on a call, in the SDK\'s words', async () => {
    const window = stubWindow();
    const { device } = await registered({ closeProtection: true });
    await device.connect();

    const event = window.leave();

    expect(window.added.map(([name]) => name)).toEqual(['beforeunload', 'pagehide', 'pageshow']);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.returnValue).toBe(DEFAULT_CLOSE_PROTECTION);
  });

  it('with a string, asks in those words', async () => {
    const window = stubWindow();
    const { device } = await registered({ closeProtection: 'Stay: the caller is still on the line.' });
    await device.connect();

    expect(window.leave().returnValue).toBe('Stay: the caller is still on the line.');
  });

  it('does not ask when there is no call', async () => {
    const window = stubWindow();
    await registered({ closeProtection: true });

    const event = window.leave();

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.returnValue).toBeUndefined();
  });

  it('stops asking once the call is over', async () => {
    const window = stubWindow();
    const { device } = await registered({ closeProtection: true });
    const call = await device.connect();

    call.disconnect();

    expect(window.leave().preventDefault).not.toHaveBeenCalled();
  });

  it('is taken down when the device is destroyed', async () => {
    const window = stubWindow();
    const { device } = await registered({ closeProtection: true });

    device.destroy();

    expect(window.removed.map(([name]) => name)).toEqual(['beforeunload', 'pagehide', 'pageshow']);
  });
});

describe('the page being hidden', () => {
  function stubWindow(): {
    added: Array<[string, (event: { persisted: boolean }) => void]>;
    removed: Array<[string, (event: { persisted: boolean }) => void]>;
    hide: (persisted: boolean) => void;
    show: (persisted: boolean) => void;
  } {
    const added: Array<[string, (event: { persisted: boolean }) => void]> = [];
    const removed: Array<[string, (event: { persisted: boolean }) => void]> = [];
    const listeners = new Map<string, (event: { persisted: boolean }) => void>();

    vi.stubGlobal('window', {
      addEventListener: (name: string, handler: (event: { persisted: boolean }) => void): void => {
        added.push([name, handler]);
        listeners.set(name, handler);
      },
      removeEventListener: (name: string, handler: (event: { persisted: boolean }) => void): void => {
        removed.push([name, handler]);
      },
    });

    return {
      added,
      removed,
      hide: (persisted) => listeners.get('pagehide')?.({ persisted }),
      show: (persisted) => listeners.get('pageshow')?.({ persisted }),
    };
  }

  it('ends the device, its call and its registration when the page is hidden', async () => {
    const window = stubWindow();
    const { device, transport } = await registered();
    const call = await device.connect();

    window.hide(false);

    expect(window.added.map(([name]) => name)).toEqual(['pagehide', 'pageshow']);
    expect(device.state).toBe('destroyed');
    expect(call.status()).toBe('closed');
    expect(transport.calls[0].disconnected).toBeGreaterThan(0);
    expect(transport.destroyed).toBe(true);
  });

  it('unregisters a device without a call when the page is kept, and registers it when it is back', async () => {
    const window = stubWindow();
    const { device, transport, events } = await registered();

    window.hide(true);
    expect(device.state).toBe('unregistered');
    expect(transport.suspended).toBe(true);
    expect(transport.destroyed).toBe(false);
    expect(events).toEqual(['unregistered']);

    window.show(true);
    expect(transport.suspended).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.state).toBe('registered');
    expect(events).toEqual(['unregistered', 'registering', 'registered']);
  });

  it('brings a device that was not registered back as it was', async () => {
    const window = stubWindow();
    const { device, transport, events } = makeDevice();

    window.hide(true);
    expect(transport.suspended).toBe(true);
    window.show(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.suspended).toBe(false);
    expect(device.state).toBe('unregistered');
    expect(events).toEqual([]);
  });

  it('does nothing when a page is shown that was not in the cache', async () => {
    const window = stubWindow();
    const { device, events } = await registered();

    window.show(false);
    window.show(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(device.state).toBe('registered');
    expect(events).toEqual([]);
  });

  it('keeps the expiry notice for when the page is back', async () => {
    const window = stubWindow();
    const made = makeDevice({}, tokenExpiringAt(Math.floor(Date.now() / 1000) + 60));
    (await made.device.connect()).disconnect();

    window.hide(true);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(made.events).not.toContain('tokenWillExpire');

    window.show(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(made.events.filter((name) => name === 'tokenWillExpire')).toHaveLength(1);

    // It was given: another visit to the cache does not repeat it.
    window.hide(true);
    window.show(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(made.events.filter((name) => name === 'tokenWillExpire')).toHaveLength(1);
  });

  it('reports a registration that fails when the page is back', async () => {
    const window = stubWindow();
    const made = await registered();

    window.hide(true);
    made.transport.registerError = voiceMLError(31005);
    window.show(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(made.device.state).toBe('unregistered');
    expect(made.args('error')).toEqual([expect.objectContaining({ code: 31005 })]);
  });

  it('leaves a device alone whose transport cannot close for the cache', async () => {
    const window = stubWindow();
    const { device, transport } = await registered();
    Object.assign(transport, { suspend: undefined });

    window.hide(true);

    expect(device.state).toBe('registered');
    expect(transport.destroyed).toBe(false);
  });

  it('ends a device that is rung, or that is placing a call, even when the page is kept', async () => {
    const window = stubWindow();
    const rung = await registered();
    arrive(rung);
    window.hide(true);
    expect(rung.device.state).toBe('destroyed');

    const calling = await registered();
    const connecting = calling.device.connect();
    window.hide(true);
    expect(calling.device.state).toBe('destroyed');
    await expect(connecting).rejects.toThrow();
  });

  it('does not spare a device on a call, even when the page is kept for restoration', async () => {
    const window = stubWindow();
    const { device } = await registered();
    await device.connect();

    window.hide(true);

    expect(device.state).toBe('destroyed');
  });

  it('is taken down when the device is destroyed', async () => {
    const window = stubWindow();
    const { device } = await registered();

    device.destroy();

    expect(window.removed.map(([name]) => name)).toEqual(['pagehide', 'pageshow']);
  });
});

describe('logging', () => {
  it('says nothing by default', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

    await registered();

    expect(debug).not.toHaveBeenCalled();
  });

  it('names each change of state at the debug level', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

    await registered({ logLevel: 'debug' });

    expect(debug).toHaveBeenCalledWith('[Device] State change: registering');
    expect(debug).toHaveBeenCalledWith('[Device] State change: registered');
  });
});

describe('the statics', () => {
  it('name the states as documented', () => {
    expect(Device.State).toEqual({
      Unregistered: 'unregistered',
      Registering: 'registering',
      Registered: 'registered',
      Destroyed: 'destroyed',
    });
  });

  it('give the package name and the version', () => {
    expect(Device.packageName).toBe('@voicetel.com/voiceml-rtc');
    expect(Device.version).toBe(VERSION);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/);
  });

  it('name the events and the sounds as documented', () => {
    expect(Device.EventName).toEqual({
      Error: 'error',
      Incoming: 'incoming',
      IncomingPush: 'incomingPush',
      CallEndedPush: 'callEndedPush',
      WakeTimeout: 'wakeTimeout',
      Destroyed: 'destroyed',
      Unregistered: 'unregistered',
      Registering: 'registering',
      Registered: 'registered',
      TokenWillExpire: 'tokenWillExpire',
    });

    expect(Device.SoundName.Incoming).toBe('incoming');
    expect(Device.SoundName.Outgoing).toBe('outgoing');
    expect(Device.SoundName.Disconnect).toBe('disconnect');
    expect(Device.SoundName.Dtmf0).toBe('dtmf0');
    expect(Device.SoundName.Dtmf9).toBe('dtmf9');
    expect(Device.SoundName.DtmfS).toBe('dtmfs');
    expect(Device.SoundName.DtmfH).toBe('dtmfh');
  });

  it('names a sound extension, and keeps no audio context of its own', () => {
    expect(Device.extension).toBe('ogg');
    expect(Device.audioContext).toBeUndefined();
  });

  it.each([
    ['maybe', 'ogg'],
    ['probably', 'ogg'],
    ['', 'mp3'],
    ['no', 'mp3'],
  ] as const)('chooses the sound extension the browser supports: %s → %s', (answer, expected) => {
    const canPlayType = vi.fn().mockReturnValue(answer);
    vi.stubGlobal('document', { createElement: () => ({ canPlayType }) });

    expect(Device.extension).toBe(expected);
    expect(canPlayType).toHaveBeenCalledWith("audio/ogg;codecs='vorbis'");
  });

  it('falls back to mp3 when the browser cannot answer the sound probe', () => {
    vi.stubGlobal('document', {
      createElement: () => ({ canPlayType: () => { throw new Error('no media probe'); } }),
    });

    expect(Device.extension).toBe('mp3');
  });

  it('is not supported where there is no browser', () => {
    expect(Device.isSupported).toBe(false);
  });

  it('is supported where the browser has a peer connection and a microphone', () => {
    vi.stubGlobal('window', { RTCPeerConnection: class {} });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async (): Promise<MediaStream> => ({}) as MediaStream } });

    expect(Device.isSupported).toBe(true);
  });

  it('is not supported where the browser has no microphone', () => {
    vi.stubGlobal('window', { RTCPeerConnection: class {} });
    vi.stubGlobal('navigator', {});

    expect(Device.isSupported).toBe(false);
  });
});

describe('the documented options', () => {
  it('accepts the application name and version, and logs them at debug', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

    const { device } = makeDevice({ appName: 'Console', appVersion: '2.1.0', logLevel: 'debug' });

    expect(device.state).toBe('unregistered');
    expect(debug).toHaveBeenCalledWith('[Device] Application: Console 2.1.0');
  });

  it('says nothing about the application when none was given', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

    makeDevice({ logLevel: 'debug' });

    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('Application'));
  });

  it('accepts disableAudioContextSounds as a sound playback option', () => {
    const { device } = makeDevice({ disableAudioContextSounds: true });

    expect(device.state).toBe('unregistered');
  });

  it('accepts the codecPreferences option, which a custom transport ignores', () => {
    const { device } = makeDevice({ codecPreferences: ['pcmu', 'opus'] });

    expect(device.state).toBe('unregistered');
  });
});
