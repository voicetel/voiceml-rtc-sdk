import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { PushAdapter, PushNotification, PushRegistration } from '../src/index.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const devices: Device[] = [];

async function flush(turns = 100): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeAdapter(initial: PushRegistration | null) {
  let tokenListener: ((registration: PushRegistration | null) => void) | undefined;
  let notificationListener: ((payload: PushNotification | Record<string, unknown>) => void) | undefined;
  const unsubToken = vi.fn(() => {
    tokenListener = undefined;
  });
  const unsubNotification = vi.fn(() => {
    notificationListener = undefined;
  });
  const adapter: PushAdapter = {
    getRegistration: vi.fn(() => initial),
    onTokenChange: vi.fn((listener) => {
      tokenListener = listener;
      return unsubToken;
    }),
    onNotification: vi.fn((listener) => {
      notificationListener = listener;
      return unsubNotification;
    }),
  };
  return {
    adapter,
    unsubToken,
    unsubNotification,
    emitToken(registration: PushRegistration | null) {
      tokenListener?.(registration);
    },
    emitNotification(payload: PushNotification | Record<string, unknown>) {
      notificationListener?.(payload);
    },
  };
}

function makeRig(adapter: PushAdapter, logLevel?: 'trace') {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    push: adapter,
    reconnectMinMs: 60_000,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(TOKEN, { transport, ...(logLevel ? { logLevel } : {}) });
  devices.push(device);
  return { registrar, transport, device };
}

function registerContacts(registrar: FakeRegistrar): string[] {
  return registrar.received
    .filter((message) => !message.isResponse && message.method === 'REGISTER' && headerOf(message, 'authorization'))
    .filter((message) => !headerOf(message, 'contact')?.includes('expires=0'))
    .map((message) => /<([^>]+)>/.exec(headerOf(message, 'contact') ?? '')?.[1] ?? '');
}

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SipTransport push registration', () => {
  it('registers without a stalled adapter and refreshes the Contact on late resolution', async () => {
    vi.useFakeTimers();
    let finish!: (registration: PushRegistration) => void;
    const read = new Promise<PushRegistration>((resolve) => { finish = resolve; });
    const { device, registrar } = makeRig({ getRegistration: () => read });
    const registering = device.register();
    await vi.advanceTimersByTimeAsync(5000);
    await registering;
    expect(registerContacts(registrar)).toHaveLength(1);
    expect(registerContacts(registrar)[0]).not.toContain('pn-prid');
    finish({ provider: 'fcm', token: 'late-token' });
    await vi.advanceTimersByTimeAsync(0);
    expect(registerContacts(registrar).at(-1)).toContain('pn-prid=late-token');
  });

  it('forwards native wake, end and timeout events through Device', async () => {
    vi.useFakeTimers();
    const { device } = makeRig({ getRegistration: () => null });
    const events: string[] = [];
    device.on('incomingPush', (push) => events.push(`wake:${push.callId}`));
    device.on('callEndedPush', (push) => events.push(`end:${push.callId}`));
    device.on('wakeTimeout', (push) => events.push(`timeout:${push.callId}`));
    await device.register();
    await device.unregister();
    expect(device.handlePushNotification({ type: 'incoming_call', callId: 'one' })?.callId).toBe('one');
    await vi.advanceTimersByTimeAsync(0);
    expect(device.state).toBe('registered');
    device.handlePushNotification({ type: 'call_ended', callId: 'one' });
    device.handlePushNotification({ type: 'incoming_call', callId: 'two' });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(events).toEqual(['wake:one', 'end:one', 'wake:two', 'timeout:two']);
    device.destroy();
    expect(device.handlePushNotification({ type: 'incoming_call', callId: 'three' })).toBeNull();
  });

  it('carries RFC 8599 Contact parameters, re-registers on rotation and opt-out, and cleans up', async () => {
    const initial: PushRegistration = {
      provider: 'apns',
      token: 'voip_token_v1',
      param: 'com.voicetel.voiceml.voip',
    };
    const mock = makeAdapter(initial);
    const { registrar, device } = makeRig(mock.adapter);
    await device.register();

    expect(mock.adapter.getRegistration).toHaveBeenCalledTimes(1);
    expect(registerContacts(registrar).at(-1)).toContain('pn-provider=apns');
    expect(registerContacts(registrar).at(-1)).toContain('pn-prid=voip_token_v1');
    expect(registerContacts(registrar).at(-1)).toContain('pn-param=com.voicetel.voiceml.voip');

    mock.emitToken({ provider: 'fcm', token: 'fcm:token_v2', param: '1234567890' });
    await flush();
    expect(registerContacts(registrar).at(-1)).toContain('pn-provider=fcm');
    expect(registerContacts(registrar).at(-1)).toContain('pn-prid=fcm:token_v2');
    expect(registerContacts(registrar).at(-1)).toContain('pn-param=1234567890');

    mock.emitToken(null);
    await flush();
    const withoutPush = registerContacts(registrar).at(-1)!;
    expect(withoutPush).toContain('transport=ws');
    expect(withoutPush).not.toContain('pn-provider');
    expect(withoutPush).not.toContain('pn-prid');
    expect(withoutPush).not.toContain('pn-param');

    device.destroy();
    expect(mock.unsubToken).toHaveBeenCalledTimes(1);
    expect(mock.unsubNotification).toHaveBeenCalledTimes(1);
  });

  it('does not leak the push token through SIP trace logging', async () => {
    const lines: string[] = [];
    for (const method of ['debug', 'log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((line: string) => {
        lines.push(String(line));
      });
    }
    const pushToken = 'secret_push_token_trace';
    const mock = makeAdapter({ provider: 'fcm', token: pushToken });
    const { device } = makeRig(mock.adapter, 'trace');
    await device.register();

    expect(lines.join('\n')).toContain('[sip.js]');
    expect(lines.join('\n')).not.toContain(pushToken);
  });

  it('wakes, reconnects and registers for a parked call', async () => {
    const mock = makeAdapter({ provider: 'fcm', token: 'wake-token' });
    const { registrar, device } = makeRig(mock.adapter);
    await device.register();
    registrar.dropConnection('app suspended');
    await flush();
    expect(device.state).toBe('unregistered');

    mock.emitNotification({ type: 'incoming_call', callId: 'parked-call', callerNumber: '+15550001111' });
    await flush();

    expect(registrar.connectCount).toBe(2);
    expect(device.state).toBe('registered');
    const incoming = vi.fn();
    device.on('incoming', incoming);
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await flush();
    expect(incoming).toHaveBeenCalledTimes(1);
  });

  it('consumes an anonymous wake with the parked INVITE, so no timeout fires on the ringing call', async () => {
    vi.useFakeTimers();
    const mock = makeAdapter({ provider: 'apns', token: 'voip-token' });
    const { registrar, device } = makeRig(mock.adapter);
    const events: string[] = [];
    device.on('incomingPush', (push) => events.push(`push:${push.callId ?? 'anonymous'}`));
    device.on('wakeTimeout', (push) => events.push(`timeout:${push.callId ?? 'anonymous'}`));
    await device.register();

    // A type-less APNs VoIP wake: no callId, so nothing correlates it with
    // the INVITE but its arrival.
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15550001111' });
    await vi.advanceTimersByTimeAsync(0);
    const incoming = vi.fn();
    device.on('incoming', incoming);
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    expect(incoming).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(45_000);
    expect(events).toEqual(['push:anonymous']);
  });

  it('does not re-arm a wake for a push redelivered after the INVITE arrived', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const mock = makeAdapter({ provider: 'fcm', token: 'wake-token' });
    const { registrar, device } = makeRig(mock.adapter);
    const events: string[] = [];
    device.on('incomingPush', (push) => events.push(`push:${push.callId}`));
    device.on('wakeTimeout', (push) => events.push(`timeout:${push.callId}`));
    await device.register();

    mock.emitNotification({ type: 'incoming_call', callId: 'in-call-8', callerNumber: '+15550001111' });
    await vi.advanceTimersByTimeAsync(0);
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);

    // FCM is at-least-once: the same wake arrives again after the delivery.
    mock.emitNotification({ type: 'incoming_call', callId: 'in-call-8', callerNumber: '+15550001111' });
    await vi.advanceTimersByTimeAsync(45_000);

    expect(events).toEqual(['push:in-call-8']);
  });

  it('does not report a call that goes on here as ended, when the platform says it was answered', async () => {
    const mock = makeAdapter({ provider: 'fcm', token: 'wake-token' });
    const { registrar, device } = makeRig(mock.adapter);
    await device.register();
    const ended = vi.fn();
    device.on('callEndedPush', ended);
    let call: Call | undefined;
    device.on('incoming', (arrived) => (call = arrived));
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await flush();
    const callId = headerOf(registrar.received.find(({ statusCode }) => statusCode === 180 || statusCode === 100)!, 'call-id')!;
    call!.accept();
    await flush();
    expect(call!.status()).toBe('open');

    const push = { type: 'call_ended', callId, reason: 'answered' };
    expect(device.handlePushNotification(push)).toMatchObject({ type: 'call_ended' });
    expect(ended).not.toHaveBeenCalled();
    expect(call!.status()).toBe('open');

    // One that another device answered is reported.
    device.handlePushNotification({ ...push, callId: 'another' });
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it.each(['call_ended', 'decline'])('rejects a pre-INVITE %s notification', async (action) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const mock = makeAdapter({ provider: 'fcm', token: 'wake-token' });
    const { registrar, device } = makeRig(mock.adapter);
    await device.register();
    const incoming = vi.fn();
    device.on('incoming', incoming);

    if (action === 'call_ended') {
      mock.emitNotification({ type: 'call_ended', callId: 'in-call-8', reason: 'cancelled' });
    } else {
      device.declinePushCall('in-call-8');
    }
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await flush();

    expect(incoming).not.toHaveBeenCalled();
    expect(registrar.received.some((message) => message.isResponse && message.statusCode === 486)).toBe(true);
  });
});
