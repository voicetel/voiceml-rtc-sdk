// A call whose signalling connection drops: the socket is opened again for
// it, registered or not, and what it could not send meanwhile is sent then.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory } from 'sip.js';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: '+15555550100' } };
const devices: Device[] = [];

/** A token that is good for this long. */
const tokenFor = (seconds: number): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, 'alice');

function makeRig(token = tokenFor(3600)) {
  vi.useFakeTimers();
  const registrar = new FakeRegistrar(DOMAIN);
  const restarts: string[] = [];
  const factory = registrar.sdhFactory();
  const recording: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = factory(session, options);
    const getDescription = sdh.getDescription.bind(sdh);
    sdh.getDescription = (wanted, modifiers) => {
      if ((wanted as { offerOptions?: RTCOfferOptions } | undefined)?.offerOptions?.iceRestart) {
        restarts.push(session.id);
      }
      return getDescription(wanted, modifiers);
    };
    return sdh;
  };
  const transport = new SipTransport({
    domain: DOMAIN,
    reconnectMinMs: 1_000,
    reconnectMaxMs: 4_000,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: recording,
  });
  const device = new Device(token, { transport, logLevel: 'silent' });
  const codes: number[] = [];
  device.on('error', (error) => codes.push(error.code));
  devices.push(device);

  return { registrar, transport, device, codes, restarts };
}

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** The requests of this method the registrar was sent. */
const requests = (registrar: FakeRegistrar, method: string) =>
  registrar.received.filter((message) => !message.isResponse && message.method === method);

async function place(device: Device, status: string): Promise<Call> {
  const call = await device.connect(TARGET);
  await tick();
  expect(call.status()).toBe(status);
  return call;
}

async function takeCall(device: Device, registrar: FakeRegistrar): Promise<Call> {
  const arrived = new Promise<Call>((resolve) => device.once('incoming', resolve));
  registrar.sendIncomingInvite();
  return arrived;
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a call on a device that never registered', () => {
  it('has the socket opened again, its healthy media left alone, and its hangup delivered', async () => {
    const { device, registrar, restarts, codes } = makeRig();
    const call = await place(device, 'open');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');

    registrar.dropConnection();
    await tick(999);
    expect(registrar.connectCount).toBe(1);
    await tick(1);

    expect(registrar.connectCount).toBe(2);
    // Connected media is not restarted here: the socket coming back is no
    // reason to touch healthy media.
    expect(restarts).toHaveLength(0);
    expect(call.status()).toBe('open');
    expect(codes).toEqual([ErrorCode.SignalingConnectionClosed]);

    call.disconnect();
    await tick();
    expect(requests(registrar, 'BYE')).toHaveLength(1);
    expect(requests(registrar, 'REGISTER')).toEqual([]);
    expect(device.state).toBe('unregistered');
  });

  it('has it tried with backoff while the call lasts, and no longer', async () => {
    const { device, registrar } = makeRig();
    const call = await place(device, 'open');
    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();

    await tick(1_000 + 2_000 + 4_000);
    expect(registrar.connectCount).toBe(4);

    // The hangup is worth a connection for a minute.
    call.disconnect();
    await tick(64_000);
    const attempts = registrar.connectCount;
    expect(attempts).toBeGreaterThan(4);
    await tick(600_000);
    expect(registrar.connectCount).toBe(attempts);

    registrar.script.connectError = undefined;
    await place(device, 'open');
    expect(requests(registrar, 'BYE')).toEqual([]);
  });

  it('has it opened at once when the browser is online again', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      addEventListener: (event: string, listener: () => void) => listeners.set(event, listener),
      removeEventListener: () => undefined,
    });
    const { device, registrar } = makeRig();
    await place(device, 'open');
    registrar.dropConnection();
    await tick();

    listeners.get('online')!();
    await tick();

    expect(registrar.connectCount).toBe(2);
  });

  it('keeps one registration and the same call through popup refocus and repeated browser wake events', async () => {
    const windowListeners = new Map<string, () => void>();
    const documentListeners = new Map<string, () => void>();
    vi.stubGlobal('window', {
      addEventListener: (event: string, listener: () => void) => windowListeners.set(event, listener),
      removeEventListener: () => undefined,
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (event: string, listener: () => void) => documentListeners.set(event, listener),
      removeEventListener: () => undefined,
    });
    const { device, registrar } = makeRig();
    await device.register();
    const call = await place(device, 'open');
    const reconnecting = vi.fn();
    call.on('reconnecting', reconnecting);
    registrar.received.length = 0;
    const connections = registrar.connectCount;

    for (let i = 0; i < 3; i += 1) {
      // A popup refocus may emit focus without a socket or media change. The
      // visibility wake is the supported recovery input when it also fires.
      windowListeners.get('focus')?.();
      windowListeners.get('online')!();
      documentListeners.get('visibilitychange')!();
      await tick();
    }

    expect(registrar.connectCount).toBe(connections);
    expect(requests(registrar, 'REGISTER')).toEqual([]);
    expect(reconnecting).not.toHaveBeenCalled();
    expect(call.status()).toBe('open');
    expect(device.calls).toEqual([call]);
  });

  it('leaves the socket closed when no call is up', async () => {
    const { device, registrar } = makeRig();
    const call = await place(device, 'open');
    call.disconnect();
    await tick();

    registrar.dropConnection();
    await tick(600_000);

    expect(registrar.connectCount).toBe(1);
  });
});

describe('a call on a device whose token has expired', () => {
  it('has the socket opened again without a REGISTER, and the expiry reported once', async () => {
    const { device, registrar, codes, restarts } = makeRig(tokenFor(60));
    await device.register();
    const call = await place(device, 'open');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    await tick(61_000);
    registrar.received.length = 0;

    registrar.dropConnection();
    await tick(1_000);

    expect(registrar.connectCount).toBe(2);
    expect(restarts).toHaveLength(0);
    expect(call.status()).toBe('open');
    expect(requests(registrar, 'REGISTER')).toEqual([]);
    expect(codes).toEqual([ErrorCode.SignalingConnectionClosed, ErrorCode.AccessTokenExpiredVoice]);

    registrar.dropConnection();
    await tick(2_000);
    expect(registrar.connectCount).toBe(3);
    expect(codes).toHaveLength(3);
  });
});

describe('a call ended while signalling is down', () => {
  it('is over at once, and its BYE is sent when signalling is back', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const call = await place(device, 'open');
    const disconnected = vi.fn();
    call.on('disconnect', disconnected);
    registrar.dropConnection();
    await tick();

    call.disconnect();
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(call.status()).toBe('closed');
    expect(device.isBusy).toBe(false);
    // The microphone is let go of with the call, not with the BYE.
    expect(registrar.sdhs[0].closed).toBe(true);
    expect(requests(registrar, 'BYE')).toEqual([]);

    await tick(1_000);
    expect(device.state).toBe('registered');
    const [bye] = requests(registrar, 'BYE');
    expect(headerOf(bye, 'call-id')).toBe(headerOf(requests(registrar, 'INVITE')[0], 'call-id'));
    expect(requests(registrar, 'BYE')).toHaveLength(1);
  });

  it('has its CANCEL sent when it was still ringing', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    const call = await place(device, 'ringing');
    registrar.dropConnection();
    await tick();

    call.disconnect();
    expect(call.status()).toBe('closed');
    await tick(1_000);

    expect(requests(registrar, 'CANCEL')).toHaveLength(1);
    expect(requests(registrar, 'BYE')).toEqual([]);
  });

  it('has its BYE sent when it was an incoming one', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const call = await takeCall(device, registrar);
    call.accept();
    await tick();
    expect(call.status()).toBe('open');
    registrar.dropConnection();
    await tick();

    call.disconnect();
    await tick(1_000);

    expect(requests(registrar, 'BYE')).toHaveLength(1);
  });

  it('has its refusal sent when it was not answered', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const call = await takeCall(device, registrar);
    registrar.dropConnection();
    await tick();

    call.reject();
    expect(registrar.received.some((message) => message.statusCode === 600)).toBe(false);
    await tick(1_000);

    expect(registrar.received.filter((message) => message.statusCode === 600)).toHaveLength(1);
  });

  it('has its chosen refusal status sent with it', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const call = await takeCall(device, registrar);
    registrar.dropConnection();
    await tick();

    call.reject({ statusCode: 603 });
    await tick(1_000);

    expect(registrar.received.filter((message) => message.statusCode === 603)).toHaveLength(1);
    expect(registrar.received.some((message) => message.statusCode === 600)).toBe(false);
  });

  it('sends its BYE before the call placed next', async () => {
    const { device, registrar } = makeRig();
    const call = await place(device, 'open');
    registrar.dropConnection();
    await tick();
    call.disconnect();
    registrar.received.length = 0;

    await place(device, 'open');

    const order = registrar.received.filter((message) => !message.isResponse).map((message) => message.method);
    expect(order.indexOf('BYE')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('BYE')).toBeLessThan(order.indexOf('INVITE'));
  });
});

describe('public signalling recovery', () => {
  it('reports loss at once and restores the dialog without restarting healthy media', async () => {
    const { device, registrar, restarts } = makeRig();
    const call = await place(device, 'open');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    const events: string[] = [];
    call.on('reconnecting', (error) => events.push(`reconnecting:${error.name}:${error.code}`));
    call.on('reconnected', () => events.push('reconnected'));

    registrar.dropConnection();
    expect(events).toEqual(['reconnecting:ConnectionDisconnected:53001']);
    expect(call.status()).toBe('reconnecting');
    expect(restarts).toEqual([]);

    await tick(1_000);
    expect(registrar.connectCount).toBe(2);
    // Each is challenged once: the call's own, and the one for its dialog.
    expect(requests(registrar, 'INVITE')).toHaveLength(4);
    expect(restarts).toEqual([]);
    expect(events).toEqual(['reconnecting:ConnectionDisconnected:53001', 'reconnected']);
    expect(call.status()).toBe('open');
  });

  it('keeps a local hangup terminal while signalling recovery is outstanding', async () => {
    const { device, registrar, restarts } = makeRig();
    const call = await place(device, 'open');
    const events: string[] = [];
    call.on('reconnecting', (error) => events.push(`reconnecting:${error.code}`));
    call.on('reconnected', () => events.push('reconnected'));
    call.on('disconnect', () => events.push('disconnect'));

    registrar.dropConnection();
    call.disconnect();
    await tick(1_000);

    expect(events).toEqual(['reconnecting:53001', 'disconnect']);
    expect(call.status()).toBe('closed');
    expect(restarts).toEqual([]);
    expect(requests(registrar, 'BYE')).toHaveLength(1);
  });

  it.each([481, 408])('ends a recovered dialog the platform no longer has (%i)', async (status) => {
    const { device, registrar } = makeRig();
    registrar.script.challengeInvite = false;
    const deliver = registrar.handleClientMessage.bind(registrar);
    let invites = 0;
    registrar.handleClientMessage = (raw) => {
      if (raw.startsWith('INVITE ')) {
        invites += 1;
      }
      const usual = registrar.script.inviteBehavior;
      if (invites > 1) {
        registrar.script.inviteBehavior = { mode: 'reject', status, reason: 'Refused' };
      }
      deliver(raw);
      registrar.script.inviteBehavior = usual;
    };
    const call = await place(device, 'open');
    const events: string[] = [];
    call.on('reconnecting', (error) => events.push(`reconnecting:${error.code}`));
    call.on('reconnected', () => events.push('reconnected'));
    call.on('disconnect', () => events.push('disconnect'));
    call.on('error', (error) => events.push(`error:${error.code}`));

    registrar.dropConnection();
    await tick(1_000);

    expect(events).toEqual([
      'reconnecting:53001',
      'disconnect',
      `error:${ErrorCode.MediaConnectionFailed}`,
    ]);
    expect(call.status()).toBe('closed');
  });
});

describe('the offer that asks for the dialog on a new socket', () => {
  /** Answers the offers after the first INVITE by script, the rest as usual. */
  function script(registrar: FakeRegistrar, statuses: Array<number | 'silent'>): { offers: number } {
    registrar.script.challengeInvite = false;
    const deliver = registrar.handleClientMessage.bind(registrar);
    const sent = { offers: -1 };
    registrar.handleClientMessage = (raw) => {
      const status = raw.startsWith('INVITE ') ? statuses[sent.offers++] : undefined;
      if (status === 'silent') {
        return;
      }
      const usual = registrar.script.inviteBehavior;
      if (status !== undefined && status !== 200) {
        registrar.script.inviteBehavior = { mode: 'reject', status, reason: 'Refused' };
      }
      deliver(raw);
      registrar.script.inviteBehavior = usual;
    };
    return sent;
  }

  async function dropped(statuses: Array<number | 'silent'>) {
    const rig = makeRig();
    const sent = script(rig.registrar, statuses);
    const call = await place(rig.device, 'open');
    const events: string[] = [];
    call.on('reconnecting', ({ code }) => events.push(`reconnecting:${code}`));
    call.on('reconnected', () => events.push('reconnected'));
    call.on('disconnect', () => events.push('disconnect'));
    call.on('error', ({ code }) => events.push(`error:${code}`));
    rig.registrar.dropConnection();
    await tick(1_000);
    return { ...rig, call, sent, events };
  }

  it('is made again after a glare, and the call reconnects then', async () => {
    const { call, sent, events } = await dropped([491, 200]);
    expect(sent.offers).toBe(1);
    expect(call.status()).toBe('reconnecting');

    await tick(4_000);
    expect(sent.offers).toBe(2);
    expect(events).toEqual(['reconnecting:53001', 'reconnected']);
    expect(call.status()).toBe('open');
  });

  it.each([488, 500])('shows that the platform has the call when it is refused (%i)', async (status) => {
    const { call, events } = await dropped([status]);
    expect(events).toEqual(['reconnecting:53001', 'reconnected']);
    expect(call.status()).toBe('open');
  });

  it('that went down with its socket ends nothing, and is made again on the next one', async () => {
    const { call, registrar, sent, events } = await dropped(['silent', 200]);
    expect(sent.offers).toBe(1);
    registrar.dropConnection();
    await tick(1_000);
    expect(call.status()).toBe('reconnecting');

    // sip.js gives the first up after 32 seconds, as a 408 of its own.
    await tick(40_000);
    expect(sent.offers).toBe(2);
    expect(events).toEqual(['reconnecting:53001', 'reconnecting:53001', 'reconnected']);
    expect(call.status()).toBe('open');
  });

  it('is not made for a call that was hung up from the event', async () => {
    const { device, registrar } = makeRig();
    const sent = script(registrar, []);
    const call = await place(device, 'open');
    call.on('reconnecting', () => call.disconnect());
    registrar.dropConnection();
    await tick(10_000);

    expect(call.status()).toBe('closed');
    expect(sent.offers).toBe(0);
    expect(requests(registrar, 'BYE')).toHaveLength(1);
  });

  it('is left to the ICE restart when the media was lost as well', async () => {
    const { device, registrar, restarts } = makeRig();
    const sent = script(registrar, [200]);
    const call = await place(device, 'open');
    registrar.dropConnection();
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    await tick(5_000);

    expect(restarts).toHaveLength(1);
    expect(sent.offers).toBe(1);
    expect(call.status()).toBe('reconnecting');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    expect(call.status()).toBe('open');
  });

  it('is not made for a call that rings still, which is no reconnection', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    const call = await place(device, 'ringing');
    const reconnecting = vi.fn();
    call.on('reconnecting', reconnecting);
    registrar.dropConnection();
    await tick(1_000);

    expect(reconnecting).not.toHaveBeenCalled();
    expect(call.status()).toBe('ringing');
  });

  it('keeps one ringing outgoing call through reconnect and settles its final answer once', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    const call = await place(device, 'ringing');
    const disconnected = vi.fn();
    call.on('disconnect', disconnected);
    registrar.dropConnection();
    await tick(1_000);

    await tick(40_000);

    expect(call.status()).toBe('ringing');
    expect(device.calls).toEqual([call]);

    registrar.rejectRingingCall(undefined, 408, 'Request Timeout');
    await tick();

    expect(call.status()).toBe('closed');
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('settles a pending incoming call once at its no-answer deadline after a lost cancellation', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const call = await takeCall(device, registrar);
    const cancelled = vi.fn();
    const disconnected = vi.fn();
    call.on('cancel', cancelled);
    call.on('disconnect', disconnected);
    registrar.dropConnection();
    registrar.sendIncomingCancel();
    await tick(1_000);

    expect(call.status()).toBe('pending');
    expect(device.calls).toEqual([call]);

    await tick(660_000);

    expect(call.status()).toBe('closed');
    expect(cancelled.mock.calls.length + disconnected.mock.calls.length).toBe(1);
  });

  it('is announced again for each attempt to open the socket that fails, after the error of the device', async () => {
    const { device, registrar } = makeRig();
    const call = await place(device, 'open');
    const events: string[] = [];
    device.on('error', ({ code }) => events.push(`device:${code}`));
    call.on('reconnecting', ({ code }) => events.push(`reconnecting:${code}`));
    call.on('reconnected', () => events.push('reconnected'));
    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();
    await tick(1_000 + 2_000);
    registrar.script.connectError = undefined;
    await tick(4_000);

    const failed = ['device:31005', 'reconnecting:53001'];
    const unopened = ['device:31000', ...failed];
    expect(events).toEqual([...failed, ...unopened, ...unopened, 'reconnected']);
  });
});

describe('media that fails while signalling is down', () => {
  it('is restarted when the socket is back, and the call goes on', async () => {
    const { device, registrar, restarts } = makeRig();
    const call = await place(device, 'open');
    const ice = registrar.sdhs[0].fakePeerConnection;
    const errors = vi.fn();
    call.on('error', errors);

    registrar.dropConnection();
    ice.setIceConnectionState('failed');
    await tick(999);
    expect(call.status()).toBe('reconnecting');
    expect(restarts).toEqual([]);

    await tick(1);
    expect(restarts).toHaveLength(1);
    ice.setIceConnectionState('connected');
    expect(call.status()).toBe('open');
    expect(errors).not.toHaveBeenCalled();
  });

  it('ends the call when the retry budget runs out and the socket does not come back', async () => {
    const { device, registrar } = makeRig();
    const call = await place(device, 'open');
    registrar.script.connectError = new Error('network unreachable');

    registrar.dropConnection();
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    await tick(9_999);
    expect(call.status()).toBe('reconnecting');
    // The first attempt's deadline retries with backoff, as documented,
    // until the 30 seconds' budget from the first `reconnecting` runs out.
    await tick(15_000);
    expect(call.status()).toBe('reconnecting');
    await tick(20_000);

    expect(call.status()).toBe('closed');
  });

  it('holds the recovery’s end until the socket is back, waiting for both', async () => {
    const { device, registrar, transport } = makeRig();
    const call = await place(device, 'open');
    const ice = registrar.sdhs[0].fakePeerConnection;
    const events: string[] = [];
    call.on('reconnecting', ({ code }) => events.push(`reconnecting:${code}`));
    call.on('warning-cleared', () => events.push('warning-cleared'));
    call.on('reconnected', () => events.push('reconnected'));
    registrar.script.connectError = new Error('network unreachable');

    registrar.dropConnection();
    ice.setIceConnectionState('failed');
    await tick();
    expect(events).toEqual(['reconnecting:53001', 'reconnecting:53405']);

    // The media returns while the socket is still down: the call says
    // `reconnected` only when the signalling is open as well.
    ice.setIceConnectionState('connected');
    await tick();
    expect(events).toEqual(['reconnecting:53001', 'reconnecting:53405', 'warning-cleared']);
    expect(call.status()).toBe('reconnecting');

    registrar.script.connectError = undefined;
    transport.reconnectNow();
    await tick();
    expect(events).toEqual(['reconnecting:53001', 'reconnecting:53405', 'warning-cleared', 'reconnected']);
    expect(call.status()).toBe('open');
  });
});
