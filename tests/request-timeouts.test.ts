// Requests the platform does not answer, and how long a call rings here.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: '+15555550100' } };
const devices: Device[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** The liveness questions the registrar has been sent. */
const questions = (registrar: FakeRegistrar): number =>
  registrar.received.filter((message) => message.method === 'OPTIONS').length;

function makeRig(sipOptions: Partial<SipTransportOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    logLevel: 'silent',
    sip: {
      domain: DOMAIN,
      reconnectMinMs: 1_000,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      ...sipOptions,
    },
  });
  devices.push(device);
  return { registrar, device };
}

/** Leaves the requests of these methods unanswered. */
function drop(registrar: FakeRegistrar, ...methods: string[]): void {
  const deliver = registrar.handleClientMessage.bind(registrar);
  vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
    if (!methods.some((method) => raw.startsWith(`${method} `))) {
      deliver(raw);
    }
  });
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect(TARGET);
  await tick();
  expect(call.status()).toBe('open');
  return call;
}

describe('a request that is not answered', () => {
  it.each([
    ['MESSAGE', (call: Call) => call.sendMessage({ content: { a: 1 }, messageType: 'user-defined-message' })],
    ['INFO', (call: Call) => call.sendDigits('1')],
  ])('%s fails after ten seconds, and the call goes on', async (method, send) => {
    const { registrar, device } = makeRig();
    registrar.allowRtpDtmf = false;
    const call = await openCall(device);
    const errors: string[] = [];
    call.on('error', (error) => errors.push(error.message));
    drop(registrar, method);

    const sending = send(call);
    await tick(9_999);
    expect(errors).toEqual([]);
    await tick(1);
    await sending;

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`(${ErrorCode.SignalingConnectionError}): The platform did not answer within 10 seconds`);
    await tick(60_000);
    expect(errors).toHaveLength(1);
    expect(call.status()).toBe('open');
  });

  it('INVITE fails the call after ten seconds without so much as a 100', async () => {
    const { registrar, device } = makeRig();
    drop(registrar, 'INVITE');
    const call = await device.connect(TARGET);
    const events: string[] = [];
    call.on('error', (error) => events.push(`error:${error.code}`));
    call.on('disconnect', () => events.push('disconnect'));

    await tick(9_999);
    expect(call.status()).toBe('connecting');
    await tick(1);

    expect(events).toEqual([`error:${ErrorCode.SignalingConnectionError}`, 'disconnect']);
    expect(device.isBusy).toBe(false);
  });

  it('does not end a call the platform has and the far side has not answered', async () => {
    const { registrar, device } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    const call = await device.connect(TARGET);

    await tick(120_000);

    expect(call.status()).toBe('ringing');
  });

  it('leaves nothing behind when the application ends the call first', async () => {
    const { registrar, device } = makeRig();
    drop(registrar, 'INVITE');
    const call = await device.connect(TARGET);
    const errors = vi.fn();
    call.on('error', errors);
    await tick(5_000);

    call.disconnect();
    await tick(60_000);

    expect(errors).not.toHaveBeenCalled();
  });

  it('leaves no timer armed when the device is destroyed mid-INVITE', async () => {
    const { registrar, device } = makeRig({ keepAliveIntervalMs: 0 });
    drop(registrar, 'INVITE');
    await device.connect(TARGET);
    await tick(5_000);

    // The INVITE deadline is due five seconds from now. destroy() releases
    // the call, and a released call has nothing left to wait for: after the
    // destroy nothing may be pending beyond the zero the destroy leaves.
    device.destroy();
    await tick();
    expect(vi.getTimerCount()).toBe(0);

    await tick(60_000);
    expect(questions(registrar)).toBe(0);
  });

  it('sends no liveness question for a call the application ended during signalling loss', async () => {
    const { registrar, device } = makeRig({ keepAliveIntervalMs: 0 });
    const call = await openCall(device);

    // An in-dialog MESSAGE with no answer arms the ten-second deadline.
    drop(registrar, 'MESSAGE');
    call.sendMessage({ content: { a: 1 }, messageType: 'user-defined-message' });
    await tick();

    // Signalling dies and the application gives the call up: the BYE is
    // queued, and the call is untracked without a `closed` of its own.
    registrar.dropConnection();
    await tick();
    call.disconnect();
    await tick();
    const asked = questions(registrar);

    // The socket reopens within a second and liveness runs again; the
    // deadline would fire within ten and ask the platform about a call
    // that is gone.
    await tick(60_000);
    expect(questions(registrar)).toBe(asked);
  });

  it('REGISTER has the connection checked, and a dead one opened again', async () => {
    const { registrar, device } = makeRig();
    await device.register();
    const connections = registrar.connectCount;
    const deliver = registrar.handleClientMessage.bind(registrar);
    vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
      if (registrar.connectCount > connections) {
        deliver(raw);
      }
    });

    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await tick(14_999);
    expect(device.state).toBe('registered');
    await tick(1);
    expect(device.state).toBe('unregistered');

    await tick(1_000);
    expect(device.state).toBe('registered');
  });
});

describe('a call that rings here', () => {
  async function arrive() {
    const { registrar, device } = makeRig();
    await device.register();
    const arrived = new Promise<Call>((resolve) => device.once('incoming', resolve));
    registrar.sendIncomingInvite();
    const call = await arrived;
    const refused = (): boolean => registrar.received.some((message) => (message.statusCode ?? 0) >= 400);
    return { registrar, device, call, refused };
  }

  it('goes on ringing for as long as the platform lets it', async () => {
    const { registrar, call, refused } = await arrive();
    const cancelled = vi.fn();
    call.on('cancel', cancelled);

    await tick(600_000);
    expect(call.status()).toBe('pending');
    expect(refused()).toBe(false);

    registrar.sendIncomingCancel();
    await tick();
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('is not declined for being ignored, and does not hold the connection', async () => {
    const { registrar, device, call, refused } = await arrive();
    call.ignore();
    await device.unregister();

    await tick(600_000);
    expect(refused()).toBe(false);

    registrar.dropConnection();
    await tick(60_000);
    expect(registrar.connectCount).toBe(1);
  });
});
