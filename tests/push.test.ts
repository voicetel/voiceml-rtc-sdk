import { Registerer, UserAgent } from 'sip.js';
import type { Invitation } from 'sip.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidArgumentError } from '../src/errors.js';
import {
  DEFAULT_PUSH_WAKE_TIMEOUT_MS,
  PN_PARAM_PARAM,
  PN_PRID_PARAM,
  PN_PROVIDER_PARAM,
  PushWakeController,
  applyPushContactParams,
  buildPushContactParams,
  isValidPushParamValue,
  normalizePushRegistration,
  parsePushNotification,
  pushRegistrationsEqual,
  redactPushToken,
} from '../src/push/index.js';
import type {
  PushAdapter,
  PushCallEndedNotification,
  PushContactUri,
  PushIncomingCallNotification,
  PushNotification,
  PushRegistration,
} from '../src/push/index.js';
import { BridgeClaimQueue, captureBridgeClaim } from '../src/push/bridge-claims.js';
import { installTokenAuthentication, resolveTokenCredentials } from '../src/sip/auth.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(FUTURE_EXP, 'alice');

async function flushMicrotasks(turns = 32): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeFakeContactUri(): PushContactUri & { params: Map<string, string | null> } {
  const params = new Map<string, string | null>();
  return {
    params,
    setParam(key, value) {
      params.set(key.toLowerCase(), value ?? null);
    },
    getParam(key) {
      return params.get(key.toLowerCase());
    },
    deleteParam(key) {
      return params.delete(key.toLowerCase());
    },
  };
}

function makeMockAdapter(initial: PushRegistration | null = null) {
  let tokenListener: ((reg: PushRegistration | null) => void) | undefined;
  let notificationListener: ((payload: PushNotification | Record<string, unknown>) => void) | undefined;
  const unsubToken = vi.fn(() => {
    tokenListener = undefined;
  });
  const unsubNotif = vi.fn(() => {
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
      return unsubNotif;
    }),
  };

  return {
    adapter,
    unsubToken,
    unsubNotif,
    emitToken(reg: PushRegistration | null) {
      tokenListener?.(reg);
    },
    emitNotification(payload: PushNotification | Record<string, unknown>) {
      notificationListener?.(payload);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RFC 8599 push Contact URI parameters', () => {
  it('validates and builds Contact URI params for APNs and FCM tokens', () => {
    const apns = buildPushContactParams({
      provider: 'apns',
      token: 'aabbccddeeff00112233',
      param: 'com.voicetel.voiceml.voip',
    });
    expect(apns).toEqual({
      [PN_PROVIDER_PARAM]: 'apns',
      [PN_PRID_PARAM]: 'aabbccddeeff00112233',
      [PN_PARAM_PARAM]: 'com.voicetel.voiceml.voip',
    });

    const fcm = buildPushContactParams({
      provider: 'fcm',
      token: 'cb_abc:APA91bXYZ-_123',
      param: '1234567890',
    });
    expect(fcm).toEqual({
      [PN_PROVIDER_PARAM]: 'fcm',
      [PN_PRID_PARAM]: 'cb_abc:APA91bXYZ-_123',
      [PN_PARAM_PARAM]: '1234567890',
    });

    expect(buildPushContactParams({ provider: 'fcm', token: 'tok-123' })).toEqual({
      [PN_PROVIDER_PARAM]: 'fcm',
      [PN_PRID_PARAM]: 'tok-123',
    });

    expect(buildPushContactParams(null)).toEqual({});
    expect(buildPushContactParams(undefined)).toEqual({});
  });

  it('rejects malformed providers, empty tokens, and SIP header/URI injection characters', () => {
    expect(isValidPushParamValue('cb_abc:APA91bXYZ-_123')).toBe(true);
    expect(isValidPushParamValue('')).toBe(false);
    expect(isValidPushParamValue('tok\r\nContact: <sip:evil@h>')).toBe(false);
    expect(isValidPushParamValue('tok;injected=1')).toBe(false);
    expect(isValidPushParamValue('tok>extra')).toBe(false);
    expect(isValidPushParamValue('tok with space')).toBe(false);

    expect(() =>
      normalizePushRegistration({ provider: 'webpush' as 'fcm', token: 'abc' }),
    ).toThrow(InvalidArgumentError);
    expect(() => normalizePushRegistration({ provider: 'apns', token: '   ' })).toThrow(InvalidArgumentError);
    expect(() =>
      normalizePushRegistration({ provider: 'apns', token: 'abc\r\nX-Evil: 1' }),
    ).toThrow(InvalidArgumentError);
    expect(() =>
      normalizePushRegistration({ provider: 'apns', token: 'abc', param: 'bad;param' }),
    ).toThrow(InvalidArgumentError);
    expect(() => normalizePushRegistration('bad' as unknown as PushRegistration)).toThrow(InvalidArgumentError);
  });

  it('applies, updates, and clears RFC 8599 params on a Contact URI in place', () => {
    const uri = makeFakeContactUri();

    expect(
      applyPushContactParams(uri, {
        provider: 'apns',
        token: 'deadbeef',
        param: 'com.voicetel.voiceml.voip',
      }),
    ).toBe(true);
    expect(uri.getParam('pn-provider')).toBe('apns');
    expect(uri.getParam('pn-prid')).toBe('deadbeef');
    expect(uri.getParam('pn-param')).toBe('com.voicetel.voiceml.voip');

    // Updating to a registration without pn-param clears the old pn-param.
    expect(applyPushContactParams(uri, { provider: 'fcm', token: 'fcm:tok' })).toBe(true);
    expect(uri.getParam('pn-provider')).toBe('fcm');
    expect(uri.getParam('pn-prid')).toBe('fcm:tok');
    expect(uri.getParam('pn-param')).toBeUndefined();

    // Opting out (null) removes all pn-* parameters.
    expect(applyPushContactParams(uri, null)).toBe(false);
    expect(uri.params.size).toBe(0);
  });

  it('compares registrations and redacts pn-prid tokens from diagnostic strings', () => {
    const a: PushRegistration = { provider: 'fcm', token: 't1', param: 'p1' };
    const b: PushRegistration = { provider: 'fcm', token: 't1', param: 'p1' };
    const c: PushRegistration = { provider: 'fcm', token: 't2', param: 'p1' };

    expect(pushRegistrationsEqual(null, null)).toBe(true);
    expect(pushRegistrationsEqual(a, null)).toBe(false);
    expect(pushRegistrationsEqual(a, b)).toBe(true);
    expect(pushRegistrationsEqual(a, c)).toBe(false);

    const header =
      'Contact: <sip:alice@client.invalid;transport=ws;pn-provider=fcm;pn-prid=cb_abc:SECRET_TOKEN;pn-param=12345>;expires=600';
    const redacted = redactPushToken(header);
    expect(redacted).not.toContain('SECRET_TOKEN');
    expect(redacted).toContain('pn-prid=<redacted>');
    expect(redacted).toContain('pn-provider=fcm');
    expect(redacted).toContain('pn-param=12345');
  });
});

describe('parsePushNotification', () => {
  it('parses FCM incoming_call, APNs VoIP, snake_case, and call_ended payloads', () => {
    expect(
      parsePushNotification({
        type: 'incoming_call',
        callId: 'call-1@edge',
        callerNumber: '+15551234567',
        callerName: 'Alice',
        verStat: 'TN-Validation-Passed-A',
      }),
    ).toEqual({
      type: 'incoming_call',
      callId: 'call-1@edge',
      callerNumber: '+15551234567',
      callerName: 'Alice',
      verStat: 'TN-Validation-Passed-A',
    });

    // APNs PushKit payload has no `type` property.
    expect(
      parsePushNotification({
        callerName: 'Bob',
        callerNumber: '+15550009999',
        callId: 'apns-call-2',
      }),
    ).toEqual({
      type: 'incoming_call',
      callId: 'apns-call-2',
      callerNumber: '+15550009999',
      callerName: 'Bob',
    });

    // Snake-case OpenSIPS payload fields.
    expect(
      parsePushNotification({
        call_id: 'sip-3',
        caller_id: '+15557654321',
        caller_name: 'Carol',
        verstat: 'TN-Validation-Passed-B',
      }),
    ).toEqual({
      type: 'incoming_call',
      callId: 'sip-3',
      callerNumber: '+15557654321',
      callerName: 'Carol',
      verStat: 'TN-Validation-Passed-B',
    });

    // Android call_ended payload.
    expect(
      parsePushNotification({
        type: 'call_ended',
        callId: 'call-1@edge',
        reason: 'answered',
        callerNumber: '+15551234567',
      }),
    ).toEqual({
      type: 'call_ended',
      callId: 'call-1@edge',
      reason: 'answered',
      callerNumber: '+15551234567',
    });
  });

  it('ignores non-call and malformed push payloads', () => {
    expect(parsePushNotification(null)).toBeNull();
    expect(parsePushNotification('hello')).toBeNull();
    expect(parsePushNotification([])).toBeNull();
    expect(parsePushNotification({})).toBeNull();
    expect(parsePushNotification({ type: 'offline_message', sender: '+15551112222' })).toBeNull();
    expect(parsePushNotification({ type: 'incoming_call' })).toBeNull();
    expect(parsePushNotification({ type: 'incoming_call', callId: '  ', callerName: '' })).toBeNull();
    expect(parsePushNotification({ type: 'incoming_call', verStat: 'TN-Validation-Passed-A' })).toBeNull();
    expect(parsePushNotification({ type: 'call_ended' })).toBeNull();
  });

  it('accepts a compact-JWE client notification without exposing its token', () => {
    const token = 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXY.Y2lwaGVy.dGFn';
    const parsed = parsePushNotification({
      twi_call_sid: 'CA55555555555555555555555555555555',
      twi_from: '+15550001111', twi_to: 'client:alice', twi_bridge_token: token,
    });
    expect(parsed).toEqual({ type: 'incoming_call', callerNumber: '+15550001111' });
    expect(JSON.stringify(parsed)).not.toContain(token);
  });

  it.each([
    '', '   ', 'not-a-jwe', 'one.two.three', 42, null,
    'eyJh..aXY.Y2lwaGVy.dGFn\r\nX-Injected: true',
  ])('rejects only the malformed bridge capability %j, not the ordinary wake', token => {
    expect(parsePushNotification({ twi_bridge_token: token, twi_from: '+15550001111' })).toEqual({
      type: 'incoming_call', callerNumber: '+15550001111',
    });
  });
});

describe('Client Call Notification bridge claims', () => {
  const one = 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXYtb25l.Y2lwaGVyLWFsbGE.dGFnLW9uZQ';
  const two = 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXYtdHdv.Y2lwaGVyLWJlbGE.dGFnLXR3bw';
  const payload = (token: string, to = 'client:alice') => ({
    twi_call_sid: 'CA55555555555555555555555555555555', twi_to: to, twi_bridge_token: token,
  });

  it('binds a claim to the current account/identity and refuses a different target', () => {
    expect(captureBridgeClaim(payload(one), TOKEN)).toEqual({
      token: one, account: 'AC11111111111111111111111111111111', identity: 'alice',
    });
    expect(captureBridgeClaim(payload(one, 'client:bob'), TOKEN)).toBeUndefined();
    expect(captureBridgeClaim(payload(one), 'opaque-token')).toBeUndefined();
  });

  it('deduplicates, consumes once, retains FIFO order and drops only the matching wake', () => {
    const queue = new BridgeClaimQueue();
    const first = captureBridgeClaim(payload(one), TOKEN)!;
    const second = captureBridgeClaim(payload(two), TOKEN)!;
    const wakeOne: PushIncomingCallNotification = { type: 'incoming_call' };
    const wakeDuplicate: PushIncomingCallNotification = { type: 'incoming_call' };
    const wakeTwo: PushIncomingCallNotification = { type: 'incoming_call' };
    queue.add(first, wakeOne);
    queue.add(first, wakeDuplicate);
    queue.add(second, wakeTwo);
    expect(queue.size).toBe(2);

    // A metadata merge replaces the controller's notification object. The
    // queue follows that replacement, so only the old reference is harmless.
    queue.dropWake(wakeOne);
    expect(queue.size).toBe(2);
    queue.dropWake(wakeDuplicate);
    expect(queue.size).toBe(1);
    expect(queue.take(TOKEN, 'alice')).toBe(two);
    expect(queue.take(TOKEN, 'alice')).toBeUndefined();
    expect(queue.has(two)).toBe(true);
    queue.add(second, wakeTwo);
    expect(queue.size).toBe(0);

    queue.add(first, wakeOne);
    queue.retain(tokenExpiringAt(FUTURE_EXP, 'bob'), 'bob');
    expect(queue.size).toBe(0);
  });

  it('drops every token merged into one Call-ID on timeout or end', () => {
    const queue = new BridgeClaimQueue();
    const first = captureBridgeClaim({ ...payload(one), callId: 'shared-call' }, TOKEN)!;
    const second = captureBridgeClaim({ ...payload(two), callId: 'shared-call' }, TOKEN)!;
    queue.add(first, { type: 'incoming_call', callId: 'shared-call' });
    queue.add(second, { type: 'incoming_call', callId: 'shared-call' });
    queue.dropWake({ type: 'incoming_call', callId: 'shared-call' });
    expect(queue.size).toBe(0);

    queue.add(first, { type: 'incoming_call', callId: 'shared-call' });
    queue.dropCall('shared-call');
    expect(queue.size).toBe(0);
  });
});

describe('PushWakeController', () => {
  it('does not let a stale startup registration overwrite an explicit opt-out', async () => {
    const stale: PushRegistration = { provider: 'fcm', token: 'stale-token', param: 'project' };
    let resolveInitial!: (registration: PushRegistration | null) => void;
    const initial = new Promise<PushRegistration | null>((resolve) => {
      resolveInitial = resolve;
    });
    const mock = makeMockAdapter();
    mock.adapter.getRegistration = vi.fn(() => initial);

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => undefined,
    });

    const startup = controller.start();
    await flushMicrotasks(1);
    expect(mock.adapter.getRegistration).toHaveBeenCalledTimes(1);

    // A live revocation must win even though it leaves currentRegistration null.
    mock.emitToken(null);
    resolveInitial(stale);

    await expect(startup).resolves.toBeNull();
    expect(controller.currentRegistration).toBeNull();

    const uri = makeFakeContactUri();
    applyPushContactParams(uri, stale);
    expect(controller.applyToContact(uri)).toBe(false);
    expect(uri.params.size).toBe(0);
    controller.destroy();
  });

  it('goes on without push when the adapter never answers its registration read', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    mock.adapter.getRegistration = vi.fn(() => new Promise<PushRegistration | null>(() => undefined));

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => undefined,
    });

    const startup = controller.start();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(startup).resolves.toBeNull();
    expect(controller.currentRegistration).toBeNull();

    controller.destroy();
    vi.useRealTimers();
  });

  it('clears the registration read deadline when destroyed', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    mock.adapter.getRegistration = vi.fn(() => new Promise<PushRegistration | null>(() => undefined));
    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => undefined,
    });
    const startup = controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    controller.destroy();

    expect(vi.getTimerCount()).toBe(0);
    await expect(startup).resolves.toBeNull();
    vi.useRealTimers();
  });

  describe('a registration read that answers after the deadline', () => {
    const late: PushRegistration = { provider: 'fcm', token: 'late-token', param: 'demo-project' };
    const start = () => {
      const mock = makeMockAdapter();
      let answer!: (registration: PushRegistration | null) => void;
      let fail!: (error: Error) => void;
      mock.adapter.getRegistration = vi.fn(() => new Promise<PushRegistration | null>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }));
      const onRegistrationChange = vi.fn();
      const onError = vi.fn();
      const controller = new PushWakeController({ adapter: mock.adapter, onWake: () => undefined, onRegistrationChange, onError });
      void controller.start();
      return { mock, controller, onRegistrationChange, onError, answer: (value: PushRegistration | null) => answer(value), fail: (error: Error) => fail(error) };
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is taken as a change of the registration', async () => {
      const { controller, onRegistrationChange, answer } = start();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(controller.currentRegistration).toBeNull();
      answer(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.currentRegistration).toMatchObject({ token: 'late-token' });
      expect(onRegistrationChange).toHaveBeenCalledOnce();
      controller.destroy();
    });

    it('does not replace one that was announced meanwhile, an opt-out included', async () => {
      for (const announced of [{ ...late, token: 'newer' }, null]) {
        const { mock, controller, answer } = start();
        await vi.advanceTimersByTimeAsync(12_000);
        mock.emitToken(announced);
        answer(late);
        await vi.advanceTimersByTimeAsync(0);
        expect(controller.currentRegistration?.token).toBe(announced?.token);
        controller.destroy();
      }
    });

    it('is reported when it fails, and is nothing after destroy()', async () => {
      const failing = start();
      await vi.advanceTimersByTimeAsync(12_000);
      failing.fail(new Error('refused'));
      await vi.advanceTimersByTimeAsync(0);
      expect(failing.onError).toHaveBeenCalledOnce();
      failing.controller.destroy();

      const over = start();
      await vi.advanceTimersByTimeAsync(12_000);
      over.controller.destroy();
      over.answer(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(over.onRegistrationChange).not.toHaveBeenCalled();
    });
  });

  it.each(['onTokenChange', 'onNotification'] as const)(
    'reports a synchronous %s subscription throw through start()',
    async (method) => {
      const failure = new Error(`${method} unavailable`);
      const errors: unknown[] = [];
      const mock = makeMockAdapter();
      mock.adapter[method] = vi.fn(() => {
        throw failure;
      });

      const controller = new PushWakeController({
        adapter: mock.adapter,
        onWake: () => undefined,
        onError: (error) => errors.push(error),
      });

      const startup = controller.start();
      await expect(startup).resolves.toBeNull();
      expect(errors).toEqual([failure]);
      expect(mock.adapter.getRegistration).not.toHaveBeenCalled();
      controller.destroy();
    },
  );

  it('loads the initial registration, deduplicates wakes, and clears timeout when INVITE arrives', async () => {
    vi.useFakeTimers();
    const initial: PushRegistration = {
      provider: 'apns',
      token: 'aa11bb22cc33',
      param: 'com.voicetel.voiceml.voip',
    };
    const mock = makeMockAdapter(initial);
    const wakes: PushIncomingCallNotification[] = [];
    const timeouts: PushIncomingCallNotification[] = [];

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: (n) => {
        wakes.push(n);
      },
    });
    controller.on('wakeTimeout', (n) => timeouts.push(n));

    const resolved = await controller.start();
    expect(resolved).toEqual(initial);
    expect(controller.currentRegistration).toEqual(initial);

    // Calling start() again reuses the initial startup without double-subscribing.
    expect(await controller.start()).toEqual(initial);
    expect(mock.adapter.onNotification).toHaveBeenCalledTimes(1);

    mock.emitNotification({
      type: 'incoming_call',
      callId: 'parked-1',
      callerNumber: '+15551112222',
    });
    // Duplicate push for the same Call-ID must not fire a second wake.
    mock.emitNotification({
      type: 'incoming_call',
      callId: 'parked-1',
      callerName: 'Alice',
    });

    await flushMicrotasks();
    expect(wakes).toHaveLength(1);
    expect(controller.pendingWakes).toHaveLength(1);
    expect(controller.pendingWakes[0].callerName).toBe('Alice');

    expect(controller.noteInviteArrived('parked-1')).toBe('accept');
    expect(controller.pendingWakes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(DEFAULT_PUSH_WAKE_TIMEOUT_MS + 1_000);
    expect(timeouts).toHaveLength(0);

    controller.destroy();
    expect(mock.unsubToken).toHaveBeenCalledTimes(1);
    expect(mock.unsubNotif).toHaveBeenCalledTimes(1);
  });

  it('emits wakeTimeout when no SIP INVITE arrives before the deadline', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    const timeouts: PushIncomingCallNotification[] = [];

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => undefined,
      wakeTimeoutMs: 5_000,
    });
    controller.on('wakeTimeout', (n) => timeouts.push(n));
    await controller.start();

    mock.emitNotification({ type: 'incoming_call', callId: 'lost-call', callerNumber: '+15559990000' });
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15558880000' });
    expect(controller.pendingWakes).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(timeouts).toHaveLength(2);
    expect(controller.pendingWakes).toHaveLength(0);
    controller.destroy();
  });

  it('consumes an anonymous wake with the INVITE that matches no identified wake', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    const timeouts: PushIncomingCallNotification[] = [];
    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => undefined,
      wakeTimeoutMs: 5_000,
    });
    controller.on('wakeTimeout', (n) => timeouts.push(n));
    await controller.start();

    // A type-less APNs VoIP payload arms an anonymous wake, and the parked
    // INVITE — which always carries its own SIP Call-ID — arrives.
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15550009999' });
    await flushMicrotasks();
    expect(controller.pendingWakes).toHaveLength(1);
    expect(controller.noteInviteArrived('sip-callid-1')).toBe('accept');
    expect(controller.pendingWakes).toHaveLength(0);

    // The consumed wake's timeout must not fire on the call that is ringing.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(timeouts).toHaveLength(0);
    controller.destroy();
  });

  it('dedups a duplicate type-less wake and ignores a late copy after the INVITE', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    const wakes: PushIncomingCallNotification[] = [];
    const pushes: PushIncomingCallNotification[] = [];
    const timeouts: PushIncomingCallNotification[] = [];
    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: (n) => {
        wakes.push(n);
      },
      wakeTimeoutMs: 5_000,
    });
    controller.on('incomingPush', (n) => pushes.push(n));
    controller.on('wakeTimeout', (n) => timeouts.push(n));
    await controller.start();

    const push = { type: 'incoming_call' as const, callerNumber: '+15550009999' };
    // Both copies before the INVITE count as one anonymous wake.
    mock.emitNotification(push);
    mock.emitNotification(push);
    await flushMicrotasks();
    expect(pushes).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    expect(controller.pendingWakes).toHaveLength(1);

    expect(controller.noteInviteArrived('sip-callid-1')).toBe('accept');
    // A late copy after the INVITE must neither alert nor arm a timeout.
    mock.emitNotification(push);
    await flushMicrotasks();
    expect(pushes).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    expect(controller.pendingWakes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(timeouts).toHaveLength(0);

    // Two different anonymous calls still arm, and both INVITEs are accepted.
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15551110000' });
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15552220000' });
    await flushMicrotasks();
    expect(pushes).toHaveLength(3);
    expect(controller.noteInviteArrived('sip-callid-2')).toBe('accept');
    expect(controller.noteInviteArrived('sip-callid-3')).toBe('accept');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(timeouts).toHaveLength(0);
    controller.destroy();
  });

  it('drops a redelivered wake push once the INVITE arrived', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    const wakes: PushIncomingCallNotification[] = [];
    const pushes: PushIncomingCallNotification[] = [];
    const timeouts: PushIncomingCallNotification[] = [];
    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: (n) => {
        wakes.push(n);
      },
      wakeTimeoutMs: 5_000,
    });
    controller.on('incomingPush', (n) => pushes.push(n));
    controller.on('wakeTimeout', (n) => timeouts.push(n));
    await controller.start();

    mock.emitNotification({ type: 'incoming_call', callId: 'parked-9', callerNumber: '+15550008888' });
    await flushMicrotasks();
    expect(controller.noteInviteArrived('parked-9')).toBe('accept');
    controller.noteAnswered('parked-9');

    // FCM and APNs are at-least-once: the same wake can arrive again after
    // the INVITE was delivered, even for a call answered here. It must not
    // re-arm a wake that nothing could cancel any more.
    mock.emitNotification({ type: 'incoming_call', callId: 'parked-9', callerNumber: '+15550008888' });
    await flushMicrotasks();
    expect(pushes).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    expect(controller.pendingWakes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(timeouts).toHaveLength(0);

    // The delivered memory expires with the retention window, so a genuinely
    // reused Call-ID can wake again afterwards.
    await vi.advanceTimersByTimeAsync(120_000);
    mock.emitNotification({ type: 'incoming_call', callId: 'parked-9' });
    await flushMicrotasks();
    expect(pushes).toHaveLength(2);
    expect(controller.noteInviteArrived('parked-9')).toBe('accept');
    controller.destroy();
  });

  it('rejects late identified and anonymous INVITEs after wakeTimeout for the retention window', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    const wakes: PushIncomingCallNotification[] = [];
    const timeouts: PushIncomingCallNotification[] = [];
    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: (notification) => {
        wakes.push(notification);
      },
      wakeTimeoutMs: 5_000,
    });
    controller.on('wakeTimeout', (notification) => timeouts.push(notification));
    await controller.start();

    mock.emitNotification({ type: 'incoming_call', callId: 'expired-call' });
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15558880000' });
    await flushMicrotasks();
    expect(wakes).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(timeouts).toHaveLength(2);
    expect(controller.pendingWakes).toHaveLength(0);

    // Timeout is terminal for the wake, not an advisory event. Repeated late
    // INVITEs must not recreate UI that the timeout already tore down.
    expect(controller.noteInviteArrived('expired-call')).toBe('reject');
    expect(controller.noteInviteArrived('expired-call')).toBe('reject');
    expect(controller.noteInviteArrived(undefined)).toBe('reject');
    expect(controller.noteInviteArrived(undefined)).toBe('reject');
    expect(controller.noteInviteArrived('unrelated-call')).toBe('accept');

    // A duplicate push for an expired Call-ID cannot reopen the wake either.
    mock.emitNotification({ type: 'incoming_call', callId: 'expired-call' });
    await flushMicrotasks();
    expect(wakes).toHaveLength(2);
    expect(controller.pendingWakes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(controller.noteInviteArrived('expired-call')).toBe('accept');
    expect(controller.noteInviteArrived(undefined)).toBe('accept');
    controller.destroy();
  });

  it('cancels pending wakes on call_ended or user decline and rejects late INVITEs', async () => {
    vi.useFakeTimers();
    const mock = makeMockAdapter();
    const wakes: PushIncomingCallNotification[] = [];
    const ended: PushCallEndedNotification[] = [];
    const timeouts: PushIncomingCallNotification[] = [];

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: (n) => {
        wakes.push(n);
      },
      wakeTimeoutMs: 5_000,
    });
    controller.on('callEndedPush', (n) => ended.push(n));
    controller.on('wakeTimeout', (n) => timeouts.push(n));
    await controller.start();

    // Case 1: call_ended arrives before INVITE.
    mock.emitNotification({ type: 'incoming_call', callId: 'call-ended-early' });
    mock.emitNotification({ type: 'call_ended', callId: 'call-ended-early', reason: 'answered' });
    // A late duplicate incoming push for the ended call is ignored.
    mock.emitNotification({ type: 'incoming_call', callId: 'call-ended-early' });

    await flushMicrotasks();
    expect(wakes).toHaveLength(1);
    expect(ended).toEqual([{ type: 'call_ended', callId: 'call-ended-early', reason: 'answered' }]);
    expect(controller.noteInviteArrived('call-ended-early')).toBe('reject');

    // Case 2: user declines from push UI before INVITE lands.
    mock.emitNotification({ type: 'incoming_call', callId: 'declined-call' });
    controller.declinePendingCall('declined-call');
    expect(controller.noteInviteArrived('declined-call')).toBe('reject');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(timeouts).toHaveLength(0);
    controller.destroy();
  });

  it('handles token rotation, opt-out, invalid token errors, and ignores post-destroy events', async () => {
    const mock = makeMockAdapter({ provider: 'fcm', token: 'tok-1', param: 'proj-1' });
    const changes: Array<PushRegistration | null> = [];
    const errors: unknown[] = [];

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => undefined,
      onRegistrationChange: (reg) => {
        changes.push(reg);
      },
      onError: (err) => {
        errors.push(err);
      },
    });
    await controller.start();

    // Identical token does not trigger a spurious re-registration.
    mock.emitToken({ provider: 'fcm', token: 'tok-1', param: 'proj-1' });
    await flushMicrotasks();
    expect(changes).toHaveLength(0);

    // Invalid token reports error and keeps the valid registration intact.
    mock.emitToken({ provider: 'fcm', token: 'bad\r\ntoken' });
    await flushMicrotasks();
    expect(errors).toHaveLength(1);
    expect(controller.currentRegistration?.token).toBe('tok-1');

    // Valid rotation triggers onRegistrationChange.
    mock.emitToken({ provider: 'fcm', token: 'tok-2', param: 'proj-1' });
    await flushMicrotasks();
    expect(changes).toEqual([{ provider: 'fcm', token: 'tok-2', param: 'proj-1' }]);

    // Opt-out clears registration.
    mock.emitToken(null);
    await flushMicrotasks();
    expect(changes).toEqual([{ provider: 'fcm', token: 'tok-2', param: 'proj-1' }, null]);
    expect(controller.currentRegistration).toBeNull();

    // Events after destroy are ignored.
    controller.destroy();
    expect(controller.handleNotification({ type: 'incoming_call', callId: 'after-destroy' })).toBeNull();
    expect(controller.noteInviteArrived('after-destroy')).toBe('reject');
  });

  it('routes adapter and callback rejections to onError, matches anonymous wakes, and expires ended-call memory', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const timeouts: PushIncomingCallNotification[] = [];
    const mock = makeMockAdapter();
    (mock.adapter.getRegistration as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('plugin offline'));

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: () => Promise.reject(new Error('wake failed')),
      onRegistrationChange: () => Promise.reject(new Error('reregister failed')),
      onError: (err) => {
        errors.push(err);
      },
      wakeTimeoutMs: 5_000,
    });
    controller.on('wakeTimeout', (n) => timeouts.push(n));

    expect(await controller.start()).toBeNull();
    expect(errors).toHaveLength(1);

    mock.emitToken({ provider: 'fcm', token: 'tok-err' });
    await flushMicrotasks();
    expect(errors).toHaveLength(2);

    // Anonymous wake (no callId) cleared by noteInviteArrived(undefined).
    mock.emitNotification({ type: 'incoming_call', callerNumber: '+15550001234' });
    await flushMicrotasks();
    expect(errors).toHaveLength(3);
    expect(controller.pendingWakes).toHaveLength(1);
    expect(controller.noteInviteArrived(undefined)).toBe('accept');
    expect(controller.pendingWakes).toHaveLength(0);

    // Ended call retention clears after 120 s so a reused ID is no longer rejected.
    controller.declinePendingCall('ephemeral-id');
    expect(controller.noteInviteArrived('ephemeral-id')).toBe('reject');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(controller.noteInviteArrived('ephemeral-id')).toBe('accept');
    expect(timeouts).toHaveLength(0);

    controller.destroy();
  });

  it('carries RFC 8599 Contact URI params on sip.js REGISTER, rotates tokens, and wakes to receive a parked INVITE', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const initial: PushRegistration = {
      provider: 'apns',
      token: 'voip_token_v1',
      param: 'com.voicetel.voiceml.voip',
    };
    const mock = makeMockAdapter(initial);

    const uaRef: { current: UserAgent | undefined } = { current: undefined };
    const registererRef: { current: Registerer | undefined } = { current: undefined };
    const receivedInvites: Invitation[] = [];

    const controller = new PushWakeController({
      adapter: mock.adapter,
      onWake: async () => {
        const ua = uaRef.current;
        const registerer = registererRef.current;
        if (!ua || !registerer) {
          return;
        }
        controller.applyToContact(ua.contact.uri);
        if (!ua.isConnected()) {
          await ua.reconnect();
        }
        await new Promise<void>((resolve, reject) => {
          void registerer
            .register({
              requestDelegate: {
                onAccept: () => resolve(),
                onReject: () => reject(new Error('REGISTER rejected')),
              },
            })
            .catch(reject);
        });
      },
      onRegistrationChange: async () => {
        const ua = uaRef.current;
        const registerer = registererRef.current;
        if (!ua || !registerer) {
          return;
        }
        controller.applyToContact(ua.contact.uri);
        if (ua.isConnected()) {
          await new Promise<void>((resolve, reject) => {
            void registerer
              .register({
                requestDelegate: {
                  onAccept: () => resolve(),
                  onReject: () => reject(new Error('REGISTER rejected')),
                },
              })
              .catch(reject);
          });
        }
      },
    });

    const initialReg = await controller.start();
    const creds = resolveTokenCredentials(TOKEN, DOMAIN);
    const uri = UserAgent.makeURI(`sip:${creds.identity}@${creds.domain}`);
    expect(uri).toBeDefined();
    const ua = new UserAgent({
      uri: uri!,
      authorizationUsername: creds.identity,
      authorizationPassword: creds.token,
      contactParams: { transport: 'ws', ...buildPushContactParams(initialReg) },
      gracefulShutdown: false,
      logBuiltinEnabled: false,
      logConfiguration: false,
      logLevel: 'error',
      transportConstructor: registrar.transportConstructor(),
      transportOptions: { server: 'wss://edge.vml.voice.tel:8089/ws' },
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      delegate: {
        onInvite: (invitation) => {
          const decision = controller.noteInviteArrived(invitation.request.callId);
          if (decision === 'reject') {
            void invitation.reject({ statusCode: 486 });
            return;
          }
          receivedInvites.push(invitation);
        },
      },
    });
    uaRef.current = ua;
    installTokenAuthentication(ua, () => creds);
    await ua.start();

    const registerer = new Registerer(ua, { expires: 600, logConfiguration: false });
    registererRef.current = registerer;
    await new Promise<void>((resolve, reject) => {
      void registerer
        .register({
          requestDelegate: {
            onAccept: () => resolve(),
            onReject: () => reject(new Error('Initial REGISTER rejected')),
          },
        })
        .catch(reject);
    });

    // Verify RFC 8599 params sit INSIDE the Contact URI (`<sip:...;pn-prid=...>`),
    // never as Contact header parameters.
    const firstRegister = registrar.received.find(
      (m) => !m.isResponse && m.method === 'REGISTER' && headerOf(m, 'authorization') !== undefined,
    )!;
    const contactHeader = headerOf(firstRegister, 'contact')!;
    const contactUriMatch = /<([^>]+)>/.exec(contactHeader);
    expect(contactUriMatch).not.toBeNull();
    expect(contactUriMatch![1]).toContain('pn-provider=apns');
    expect(contactUriMatch![1]).toContain('pn-prid=voip_token_v1');
    expect(contactUriMatch![1]).toContain('pn-param=com.voicetel.voiceml.voip');

    // Rotate the push token and verify the refreshed REGISTER carries the new pn-prid.
    mock.emitToken({
      provider: 'apns',
      token: 'voip_token_v2',
      param: 'com.voicetel.voiceml.voip',
    });
    await flushMicrotasks();

    const rotatedRegister = [...registrar.received]
      .reverse()
      .find((m) => !m.isResponse && m.method === 'REGISTER')!;
    const rotatedContact = /<([^>]+)>/.exec(headerOf(rotatedRegister, 'contact')!)![1];
    expect(rotatedContact).toContain('pn-prid=voip_token_v2');

    // Simulate the mobile app sleeping (socket dropped), woken by an incoming_call push.
    registrar.dropConnection('app suspended');
    expect(ua.isConnected()).toBe(false);

    mock.emitNotification({
      type: 'incoming_call',
      callId: 'parked-wake-call',
      callerNumber: '+15552223333',
      callerName: 'Wake Caller',
    });
    await flushMicrotasks();

    // App reconnected and re-registered with the push Contact URI.
    expect(ua.isConnected()).toBe(true);
    expect(registrar.connectCount).toBe(2);

    // Registrar injects the parked INVITE after the wake REGISTER lands.
    const callId = registrar.sendIncomingInvite({ from: '+15552223333', to: 'alice' });
    await flushMicrotasks();

    expect(receivedInvites).toHaveLength(1);
    expect(receivedInvites[0].request.callId).toBe(callId);

    controller.destroy();
    await ua.stop();
  });
});
