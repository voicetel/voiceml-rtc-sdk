import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { PushAdapter, PushNotification, PushRegistration, PushUnsubscribe } from '../src/index.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const BRIDGE_ONE = 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXYtb25l.Y2lwaGVyLWFsbGE.dGFnLW9uZQ';
const BRIDGE_TWO = 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXYtdHdv.Y2lwaGVyLWJlbGE.dGFnLXR3bw';
const devices: Device[] = [];

function bridgePayload(token: string): Record<string, unknown> {
  return {
    twi_call_sid: 'CA55555555555555555555555555555555',
    twi_from: '+15550001111', twi_to: 'client:alice', twi_bridge_token: token,
  };
}

function bridgeHeaders(registrar: FakeRegistrar): string[] {
  return registrar.received
    .filter(message => !message.isResponse && message.method === 'REGISTER')
    .map(message => headerOf(message, 'x-voiceml-bridge-token'))
    .filter((value): value is string => value !== undefined);
}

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

function makeRig(adapter?: PushAdapter, logLevel?: 'trace') {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    ...(adapter ? { push: adapter } : {}),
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

  it('does not raise wakeTimeout for a type-less wake redelivered after the INVITE', async () => {
    vi.useFakeTimers();
    const mock = makeAdapter({ provider: 'apns', token: 'voip-token' });
    const { registrar, device } = makeRig(mock.adapter);
    const incomingPush = vi.fn();
    const wakeTimeout = vi.fn();
    const incoming = vi.fn();
    device.on('incomingPush', incomingPush);
    device.on('wakeTimeout', wakeTimeout);
    device.on('incoming', incoming);
    await device.register();

    const push = { type: 'incoming_call', callerNumber: '+15550001111' };
    mock.emitNotification(push);
    mock.emitNotification(push);
    await vi.advanceTimersByTimeAsync(0);
    expect(incomingPush).toHaveBeenCalledOnce();

    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    expect(incoming).toHaveBeenCalledTimes(1);

    mock.emitNotification(push);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(incomingPush).toHaveBeenCalledOnce();
    expect(wakeTimeout).not.toHaveBeenCalled();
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

  it('registers nothing for a new push token while an expired access token keeps the device from it', async () => {
    const mock = makeAdapter({ provider: 'fcm', token: 'one' });
    const { registrar, device } = makeRig(mock.adapter);
    await device.register();
    const events: string[] = [];
    device.on('registering', () => events.push('registering'));
    device.on('registered', () => events.push('registered'));
    device.on('unregistered', () => events.push('unregistered'));
    device.on('error', ({ code }) => events.push(`error ${code}`));
    registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 20104 };
    mock.emitToken({ provider: 'fcm', token: 'two' });
    await flush();
    expect(events).toEqual(['unregistered', 'error 20104']);
    events.length = 0;
    registrar.script.registerReject = undefined;
    const asked = registrar.received.length;

    mock.emitToken({ provider: 'fcm', token: 'three' });
    await flush();
    expect(events).toEqual([]);
    expect(registrar.received).toHaveLength(asked);

    // A fresh access token ends the pause, and registers the newest push token.
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await flush();
    expect(events).toEqual(['registering', 'registered']);
    const last = registrar.received.filter(({ method }) => method === 'REGISTER').map((message) => headerOf(message, 'contact')!);
    expect(last.some((contact) => contact.includes('three'))).toBe(true);
  });

  it('does not report a call accepted here as ended while its media is being set up', async () => {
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
    expect(call!.status()).toBe('connecting');
    mock.emitNotification({ type: 'call_ended', callId, reason: 'answered' });
    await flush();

    expect(ended).not.toHaveBeenCalled();
    expect(call!.status()).toBe('open');
  });

  it('reports a call that rings here and was answered elsewhere', async () => {
    const mock = makeAdapter({ provider: 'fcm', token: 'wake-token' });
    const { registrar, device } = makeRig(mock.adapter);
    await device.register();
    const ended = vi.fn();
    device.on('callEndedPush', ended);
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await flush();
    const callId = headerOf(registrar.received.find(({ statusCode }) => statusCode === 180 || statusCode === 100)!, 'call-id')!;

    mock.emitNotification({ type: 'call_ended', callId, reason: 'answered' });
    expect(ended).toHaveBeenCalledOnce();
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

  it('redeems a manual client notification once on authenticated REGISTER, then rings ordinarily', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    const incoming = vi.fn();
    const incomingPush = vi.fn();
    const wakeTimeout = vi.fn();
    device.on('incoming', incoming);
    device.on('incomingPush', incomingPush);
    device.on('wakeTimeout', wakeTimeout);

    const parsed = device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    expect(parsed).toEqual({ type: 'incoming_call', callerNumber: '+15550001111' });
    expect(JSON.stringify(parsed)).not.toContain(BRIDGE_ONE);
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(device.state).toBe('registered');

    const registers = registrar.received.filter(message => !message.isResponse && message.method === 'REGISTER');
    expect(headerOf(registers[0]!, 'x-voiceml-bridge-token')).toBeUndefined();
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);

    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incoming).toHaveBeenCalledOnce();

    // A same-principal token refresh cannot replay the consumed claim.
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);

    // Redelivery after consumption neither wakes nor puts the token on a later
    // REGISTER. The consumed tombstone survives the token refresh above.
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incomingPush).toHaveBeenCalledOnce();
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(wakeTimeout).not.toHaveBeenCalled();
  });

  it.each([
    ['with a caller', (token: string) => bridgePayload(token)],
    ['without a caller', (token: string) => ({ twi_to: 'client:alice', twi_bridge_token: token })],
  ])('wakes again for a second bridge call from the same caller inside the late-copy window %s', async (_name, payload) => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    const incoming = vi.fn();
    const incomingPush = vi.fn();
    device.on('incoming', incoming);
    device.on('incomingPush', incomingPush);

    device.handlePushNotification(payload(BRIDGE_ONE));
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incomingPush).toHaveBeenCalledOnce();
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);

    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incoming).toHaveBeenCalledOnce();

    // A new bridge token from the same caller inside 120 s is a new waiting call.
    device.handlePushNotification(payload(BRIDGE_TWO));
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incomingPush).toHaveBeenCalledTimes(2);
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE, BRIDGE_TWO]);

    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incoming).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['with a caller', (token: string) => bridgePayload(token)],
    ['without a caller', (token: string) => ({ twi_to: 'client:alice', twi_bridge_token: token })],
  ])('keeps two pending bridge calls from the same caller separate and redeems both %s', async (_name, payload) => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    const incoming = vi.fn();
    const incomingPush = vi.fn();
    device.on('incoming', incoming);
    device.on('incomingPush', incomingPush);
    let release!: () => void;
    registrar.script.registerGate = new Promise<void>(resolve => { release = resolve; });

    device.handlePushNotification(payload(BRIDGE_ONE));
    await vi.waitFor(() => expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]));
    device.handlePushNotification(payload(BRIDGE_TWO));
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incomingPush).toHaveBeenCalledTimes(2);

    // The first INVITE arrives before the second claim's authenticated REGISTER.
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incoming).toHaveBeenCalledOnce();

    release();
    await vi.waitFor(() => expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE, BRIDGE_TWO]));
    const authenticated = registrar.received.filter(message =>
      !message.isResponse && message.method === 'REGISTER' && headerOf(message, 'authorization'));
    expect(headerOf(authenticated[0]!, 'x-voiceml-bridge-token')).toBe(BRIDGE_ONE);
    expect(headerOf(authenticated[1]!, 'x-voiceml-bridge-token')).toBe(BRIDGE_TWO);

    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(incoming).toHaveBeenCalledTimes(2);
  });

  it('redeems two distinct waiting calls FIFO while the first response is held', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    let release!: () => void;
    registrar.script.registerGate = new Promise<void>(resolve => { release = resolve; });

    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.waitFor(() => expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]));
    device.handlePushNotification(bridgePayload(BRIDGE_TWO));
    await vi.advanceTimersByTimeAsync(0);
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);

    release();
    await vi.waitFor(() => expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE, BRIDGE_TWO]));
    const authenticated = registrar.received.filter(message =>
      !message.isResponse && message.method === 'REGISTER' && headerOf(message, 'authorization'));
    expect(headerOf(authenticated[0]!, 'x-voiceml-bridge-token')).toBe(BRIDGE_ONE);
    expect(headerOf(authenticated[1]!, 'x-voiceml-bridge-token')).toBe(BRIDGE_TWO);
  });

  it('redeems a claim that comes after the authenticated request of a registration without one', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    let release!: () => void;
    registrar.script.registerGate = new Promise<void>(resolve => { release = resolve; });
    const registering = device.register();
    const authenticated = () => registrar.received.filter(message =>
      !message.isResponse && message.method === 'REGISTER' && headerOf(message, 'authorization')).length;
    await vi.waitFor(() => expect(authenticated()).toBe(1));

    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    // The wake joins the registration that is under way.
    await vi.advanceTimersByTimeAsync(10);
    release();
    await registering;
    await vi.waitFor(() => expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(authenticated()).toBe(2);
    expect(device.state).toBe('registered');
  });

  it('does not register for ever for a claim the registrar never asks for', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    registrar.script.challengeRegister = false;
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.waitFor(() => expect(device.state).toBe('registered'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registrar.received.filter(message => !message.isResponse && message.method === 'REGISTER').length).toBeLessThan(3);
  });

  it('captures adapter-delivered client notifications through the same one-shot path', async () => {
    const mock = makeAdapter(null);
    const { device, registrar } = makeRig(mock.adapter);
    await device.register();
    mock.emitNotification(bridgePayload(BRIDGE_ONE));
    await flush();
    expect(device.state).toBe('registered');
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
  });

  it('never moves a pending claim from Alice to Bob before the socket opens', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    let release!: () => void;
    registrar.script.connectGate = new Promise<void>(resolve => { release = resolve; });
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.advanceTimersByTimeAsync(0);
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'bob'));
    release();
    await vi.waitFor(() => expect(device.state).toBe('registered'));

    expect(device.identity).toBe('bob');
    expect(bridgeHeaders(registrar)).toEqual([]);
  });

  it('does not replay a claim when the socket drops after its authenticated request was constructed', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    let release!: () => void;
    registrar.script.registerGate = new Promise<void>(resolve => { release = resolve; });
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.waitFor(() => expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]));

    registrar.dropConnection('lost after authentication');
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(device.state).toBe('registered');
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
  });

  it('does not inherit the claim on a stale-digest retry', async () => {
    const { device, registrar } = makeRig();
    registrar.script.staleRegister = true;
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.waitFor(() => expect(device.state).toBe('registered'));
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
  });

  it('wakes without a claim for a malformed bridge token', async () => {
    const { device, registrar } = makeRig();
    const parsed = device.handlePushNotification({
      twi_from: '+15550001111', twi_bridge_token: 'not-a-jwe',
    });
    expect(parsed).toEqual({ type: 'incoming_call', callerNumber: '+15550001111' });
    await vi.waitFor(() => expect(device.state).toBe('registered'));
    expect(bridgeHeaders(registrar)).toEqual([]);
  });

  it('does not loop registrations when a registrar answers without a challenge', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    registrar.script.challengeRegister = false;
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(device.state).toBe('registered');
    const requests = registrar.received.filter(message => !message.isResponse && message.method === 'REGISTER').length;
    expect(requests).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(registrar.received.filter(message => !message.isResponse && message.method === 'REGISTER')).toHaveLength(requests);
    expect(bridgeHeaders(registrar)).toEqual([]);
  });

  it('preserves class-based adapters while capturing their notifications', async () => {
    class ClassAdapter implements PushAdapter {
      #registration: PushRegistration | null = null;
      private listener: ((payload: PushNotification | Record<string, unknown>) => void) | undefined;
      getRegistration(): PushRegistration | null { return this.#registration; }
      onNotification(listener: (payload: PushNotification | Record<string, unknown>) => void): PushUnsubscribe {
        this.listener = listener;
        return () => { this.listener = undefined; };
      }
      emit(payload: Record<string, unknown>): void { this.listener?.(payload); }
    }
    const adapter = new ClassAdapter();
    const { device, registrar } = makeRig(adapter);
    await device.register();
    adapter.emit(bridgePayload(BRIDGE_ONE));
    await flush();
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
  });

  it('retains the consumed tombstone across unregister and a later register', async () => {
    const { device, registrar } = makeRig();
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await vi.waitFor(() => expect(device.state).toBe('registered'));
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
    await device.unregister();

    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    await flush();
    expect(device.state).toBe('unregistered');
    await device.register();
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
  });

  it('processes call_ended even when its bridge token is already pending', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    let release!: () => void;
    registrar.script.connectGate = new Promise<void>(resolve => { release = resolve; });
    const ended = vi.fn();
    const wakeTimeout = vi.fn();
    device.on('callEndedPush', ended);
    device.on('wakeTimeout', wakeTimeout);
    const incoming = { ...bridgePayload(BRIDGE_ONE), callId: 'bridge-call-one' };
    device.handlePushNotification(incoming);
    device.handlePushNotification({ ...incoming, type: 'call_ended', reason: 'cancelled' });
    expect(ended).toHaveBeenCalledOnce();

    release();
    await vi.waitFor(() => expect(device.state).toBe('registered'));
    expect(bridgeHeaders(registrar)).toEqual([]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(wakeTimeout).not.toHaveBeenCalled();
  });

  it('does not resurrect a claim declined by a synchronous incomingPush listener', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    device.on('incomingPush', notification => {
      if (notification.callId) device.declinePushCall(notification.callId);
    });
    device.handlePushNotification({ ...bridgePayload(BRIDGE_ONE), callId: 'decline-during-event' });
    await flush();
    expect(device.state).toBe('registered');
    expect(bridgeHeaders(registrar)).toEqual([]);
  });

  it('drops a pending anonymous claim when its INVITE arrives before the wake registration', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const incoming = vi.fn();
    device.on('incoming', incoming);
    device.handlePushNotification(bridgePayload(BRIDGE_ONE));
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await flush();
    expect(incoming).toHaveBeenCalledOnce();

    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await flush();
    expect(bridgeHeaders(registrar)).toEqual([]);
  });

  it('still registers when an incomingPush listener redelivers the same Call-ID', async () => {
    const { device, registrar } = makeRig();
    const payload = { ...bridgePayload(BRIDGE_ONE), callId: 'nested-redelivery' };
    device.on('incomingPush', () => { device.handlePushNotification(payload); });
    device.handlePushNotification(payload);
    await vi.waitFor(() => expect(device.state).toBe('registered'));
    expect(bridgeHeaders(registrar)).toEqual([BRIDGE_ONE]);
  });
});
