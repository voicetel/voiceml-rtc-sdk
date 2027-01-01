import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode, InvalidArgumentError, VoiceMLError } from '../src/errors.js';
import { DEFAULT_ICE_SERVERS, SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import {
  FakeRegistrar,
  headerOf,
  parseDigestHeader,
  verifyDigest,
} from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(FUTURE_EXP, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.vml.voice.tel:8089/ws';

function makeRig(overrides: Partial<SipTransportOptions> = {}, token = TOKEN) {
  const registrar = new FakeRegistrar(DOMAIN);
  const sipOptions: SipTransportOptions = {
    server: SERVER,
    domain: DOMAIN,
    dtmfPauseMs: 25,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  };
  const transport = new SipTransport(sipOptions);
  const device = new Device(token, { transport });
  return { registrar, transport, device, sipOptions };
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

describe('SipTransport construction and configuration', () => {
  it('validates server and domain options', () => {
    expect(() => new SipTransport({ server: '', domain: DOMAIN })).toThrow(InvalidArgumentError);
    expect(() => new SipTransport({ server: SERVER, domain: '' })).toThrow(InvalidArgumentError);
  });

  it('opens no socket at Device construction and supports DeviceOptions.sip shorthand', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const device = new Device(TOKEN, {
      sip: {
        server: SERVER,
        domain: DOMAIN,
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    activeDevices.push(device);

    expect(registrar.connectCount).toBe(0);
    expect(device.state).toBe('unregistered');

    await device.register();
    expect(registrar.connectCount).toBe(1);
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('alice');
  });

  it('carries Device appName/appVersion in feedback publisher metadata', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    const registrar = new FakeRegistrar(DOMAIN);
    registrar.script.endpointEventsUrl = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';
    const device = new Device(TOKEN, {
      appName: 'desk-phone', appVersion: '3.4.5',
      sip: {
        server: SERVER, domain: DOMAIN,
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    activeDevices.push(device);
    await device.register();
    const call = await device.connect({ params: { To: 'client:bob' } });
    await waitForOpen(call);
    await call.postFeedback(4, 'echo');

    const options = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(options.body)).publisher_metadata).toEqual({
      app_name: 'desk-phone', app_version: '3.4.5',
    });

    device.updateOptions({ appName: 'desk-phone-next' });
    await call.postFeedback(5, 'noisy-call');
    const existing = (fetch.mock.calls[1] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(existing.body)).publisher_metadata).toEqual({
      app_name: 'desk-phone', app_version: '3.4.5',
    });

    call.disconnect();
    await vi.waitFor(() => expect(call.status()).toBe('closed'));
    const later = await device.connect({ params: { To: 'client:carol' } });
    await waitForOpen(later);
    await later.postFeedback(5, 'noisy-call');
    const updated = (fetch.mock.calls[2] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(updated.body)).publisher_metadata).toEqual({
      app_name: 'desk-phone-next', app_version: '3.4.5',
    });

    device.updateOptions({ appVersion: undefined } as unknown as Parameters<Device['updateOptions']>[0]);
    later.disconnect();
    await vi.waitFor(() => expect(later.status()).toBe('closed'));
    const withoutVersion = await device.connect({ params: { To: 'client:carol' } });
    await waitForOpen(withoutVersion);
    await withoutVersion.postFeedback(5, 'noisy-call');
    const clearedVersion = (fetch.mock.calls[3] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(clearedVersion.body)).publisher_metadata).toEqual({ app_name: 'desk-phone-next' });

    device.updateOptions({ appName: undefined } as unknown as Parameters<Device['updateOptions']>[0]);
    withoutVersion.disconnect();
    await vi.waitFor(() => expect(withoutVersion.status()).toBe('closed'));
    const withoutMetadata = await device.connect({ params: { To: 'client:carol' } });
    await waitForOpen(withoutMetadata);
    await withoutMetadata.postFeedback(5, 'noisy-call');
    const clearedAll = (fetch.mock.calls[4] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(clearedAll.body)).publisher_metadata).toEqual({});
  });

  it.each([['REGISTER', true], ['INVITE', false]] as const)('discovers EndpointEvents during %s and posts public Call feedback', async (_method, duringRegister) => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
    vi.stubGlobal('fetch', fetch);
    const { device, registrar } = track(makeRig());
    if (duringRegister) registrar.script.endpointEventsUrl = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';
    await device.register();
    if (!duringRegister) registrar.script.endpointEventsUrl = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';

    const call = await device.connect({ params: { To: 'client:bob' } });
    await waitForOpen(call);
    await call.postFeedback(5, 'one-way-audio');

    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://events.voiceml.voicetel.com/v4/EndpointEvents');
    const event = JSON.parse(String(options.body));
    expect(event).toMatchObject({
      group: 'feedback', name: 'received',
      payload: { call_sid: call.parameters.CallSid, direction: 'OUTGOING', quality_score: 5, issue_name: 'one-way-audio' },
    });
  });

  it('uses the same temporary connection ID on an outgoing INVITE and its early feedback', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
    vi.stubGlobal('fetch', fetch);
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    registrar.script.endpointEventsUrl = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';
    await device.register();
    const call = await device.connect({ params: { To: 'client:bob' } });
    expect(call.parameters.CallSid).toBeUndefined();

    await call.postFeedback(2, 'audio-latency');
    expect(fetch).toHaveBeenCalledOnce();
    const options = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    const event = JSON.parse(String(options.body));
    const invite = registrar.received.find(message => message.method === 'INVITE');
    expect(event.payload.temp_call_sid).toMatch(/^TJS[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(event.payload.temp_call_sid).toBe(headerOf(invite!, 'x-voiceml-outbound-connection-id'));
    expect(event.payload.call_sid).toBeUndefined();
  });

  it('offers PCMU before Opus on the wire when configured for the legacy codec order', async () => {
    const { device, registrar } = track(makeRig({ codecPreferences: ['pcmu', 'opus'] }));
    await device.connect({ params: { To: 'client:bob' } });
    await flushMicrotasks();

    const invite = registrar.received.find((message) =>
      message.method === 'INVITE' && headerOf(message, 'proxy-authorization'));
    expect(invite?.body).toMatch(/^m=audio \d+ RTP\/SAVPF 0 111 103 9 8 106 105 13 126$/m);
  });

  it('takes the codec order of updateOptions on the next call', async () => {
    const { device, registrar } = track(makeRig());
    device.updateOptions({ codecPreferences: ['pcmu', 'opus'] });

    await device.connect({ params: { To: 'client:bob' } });
    await flushMicrotasks();

    const invite = registrar.received.find((message) =>
      message.method === 'INVITE' && headerOf(message, 'proxy-authorization'));
    expect(invite?.body).toMatch(/^m=audio \d+ RTP\/SAVPF 0 111 103 9 8 106 105 13 126$/m);
  });

  it('leaves a call on its codecs when updateOptions changes them for the next', async () => {
    const { device, registrar } = track(makeRig());
    const first = await device.connect({ params: { To: 'client:bob' } });
    await flushMicrotasks();
    first.disconnect();
    await flushMicrotasks();

    device.updateOptions({ codecPreferences: ['opus', 'pcmu'] });
    await device.connect({ params: { To: 'client:bob' } });
    await flushMicrotasks();

    expect(registrar.sdhs[0].localDescriptions[0]).toMatch(/^m=audio \d+ RTP\/SAVPF 0 /m);
    expect(registrar.sdhs[1].localDescriptions[0]).toMatch(/^m=audio \d+ RTP\/SAVPF 111 /m);
  });

  it('takes the updated Opus bitrate on the next call', async () => {
    const { device, registrar } = track(makeRig());
    device.updateOptions({ maxAverageBitrate: 16_000 });

    await device.connect({ params: { To: 'client:bob' } });
    await flushMicrotasks();

    expect(registrar.sdhs[0].localDescriptions[0]).toContain('maxaveragebitrate=16000');
  });

  it('validates the signalling timeout it is asked to update to', () => {
    const { device } = track(makeRig());

    expect(() => device.updateOptions({ maxCallSignalingTimeoutMs: -1 })).toThrow(
      '`maxCallSignalingTimeoutMs` must be a positive number',
    );
    expect(() => device.updateOptions({ maxCallSignalingTimeoutMs: 0 })).not.toThrow();
  });

  it('passes default STUN ICE servers and custom ICE servers to the SDH factory', async () => {
    // The owner-approved defaults, pinned so they cannot change silently.
    expect(DEFAULT_ICE_SERVERS).toEqual([
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ]);

    const rigDefault = track(makeRig());
    const call1 = await rigDefault.device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call1);
    expect(rigDefault.registrar.sdhFactoryOptionsSeen[0]).toMatchObject({
      peerConnectionConfiguration: { iceServers: DEFAULT_ICE_SERVERS },
    });

    const customIce: RTCIceServer[] = [{ urls: 'turn:turn.vml.voice.tel:3478', username: 'u', credential: 'p' }];
    const rigCustom = track(makeRig({ iceServers: customIce }));
    const call2 = await rigCustom.device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call2);
    expect(rigCustom.registrar.sdhFactoryOptionsSeen[0]).toMatchObject({
      peerConnectionConfiguration: { iceServers: customIce },
    });
  });
});

describe('SipTransport registration and token digest auth', () => {
  it('answers 401 challenge with token as digest password and extra token="<JWT>" parameter', async () => {
    const { device, registrar } = track(makeRig());
    const events: string[] = [];
    device.on('registering', () => events.push('registering'));
    device.on('registered', () => events.push('registered'));

    await device.register();

    expect(events).toEqual(['registering', 'registered']);
    expect(device.state).toBe('registered');
    expect(device.identity).toBe('alice');

    const registers = registrar.received.filter((m) => !m.isResponse && m.method === 'REGISTER');
    expect(registers.length).toBe(2);
    expect(headerOf(registers[0], 'authorization')).toBeUndefined();

    const authHeader = headerOf(registers[1], 'authorization');
    expect(authHeader).toBeDefined();
    const digest = parseDigestHeader(authHeader!);
    expect(digest.username).toBe('alice');
    expect(digest.realm).toBe(DOMAIN);
    expect(digest.token).toBe(TOKEN);
    expect(verifyDigest(digest, 'REGISTER', TOKEN)).toBe(true);
  });

  it('accepts a custom credentials resolver function', async () => {
    const { device, registrar } = track(
      makeRig({
        credentials: (tok) => ({ identity: 'custom_user', domain: DOMAIN, token: tok }),
      }),
    );

    await device.register();

    const authed = registrar.received.find(
      (m) => !m.isResponse && m.method === 'REGISTER' && headerOf(m, 'authorization') !== undefined,
    );
    expect(authed).toBeDefined();
    const digest = parseDigestHeader(headerOf(authed!, 'authorization')!);
    expect(digest.username).toBe('custom_user');
    expect(digest.token).toBe(TOKEN);
  });

  it('clears feedback retries immediately when an identity change is deferred by a call', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    vi.stubGlobal('fetch', fetch);
    const { device } = track(makeRig({
      endpointEventsUrl: 'https://events.voiceml.voicetel.com/v4/EndpointEvents',
    }));
    const call = await device.connect({ params: { To: 'client:bob' } });
    await waitForOpen(call);
    await call.postFeedback(3, 'echo');
    expect(fetch).toHaveBeenCalledOnce();

    device.updateToken(tokenExpiringAt(FUTURE_EXP + 3600, 'bob', 'AC99999999999999999999999999999999'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(call.status()).toBe('open');
  });

  it('discovers events from the new identity INVITE after an offline connect', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://events-west.voiceml.voicetel.com/v4/EndpointEvents';
    const fetch = vi.fn(() => Promise.resolve(new Response('{"status":"OK"}', { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    const { device, registrar } = track(makeRig());
    registrar.script.connectError = new Error('network unreachable');
    registrar.script.endpointEventsUrl = endpoint;

    const connecting = device.connect({ params: { To: 'client:bob' } });
    await vi.advanceTimersByTimeAsync(0);
    device.updateToken(tokenExpiringAt(FUTURE_EXP + 3600, 'bob'));
    await vi.advanceTimersByTimeAsync(0);
    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);

    const call = await connecting;
    expect(call.status()).toBe('open');
    const invite = registrar.received.find(message => message.method === 'INVITE' && headerOf(message, 'proxy-authorization'));
    expect(parseDigestHeader(headerOf(invite!, 'proxy-authorization')!).username).toBe('bob');
    await call.postFeedback(4, 'echo');
    expect(fetch).toHaveBeenCalledOnce();
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(endpoint);
  });

  it('clears feedback when a custom resolver cannot prove account continuity', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    vi.stubGlobal('fetch', fetch);
    const { device } = track(makeRig({
      endpointEventsUrl: 'https://events.voiceml.voicetel.com/v4/EndpointEvents',
      credentials: token => ({ identity: 'custom_user', domain: DOMAIN, token }),
    }, 'opaque-token-one'));
    await device.register();
    const call = await device.connect({ params: { To: 'client:bob' } });
    await waitForOpen(call);
    await call.postFeedback(3, 'echo');
    expect(fetch).toHaveBeenCalledOnce();

    device.updateToken('opaque-token-two');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('ignores a stale pre-change REGISTER endpoint across an A-B-A token sequence', async () => {
    const oldEndpoint = 'https://events-east.voiceml.voicetel.com/v4/EndpointEvents';
    const currentEndpoint = 'https://events-west.voiceml.voicetel.com/v4/EndpointEvents';
    const fetch = vi.fn(() => Promise.resolve(new Response('{"status":"OK"}', { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    const { device, registrar } = track(makeRig());
    let release!: () => void;
    registrar.script.registerGate = new Promise<void>(resolve => { release = resolve; });
    registrar.script.endpointEventsUrl = oldEndpoint;
    let incoming!: Call;
    device.on('incoming', call => { incoming = call; });

    const registering = device.register();
    await vi.waitFor(() => expect(registrar.received.some(message =>
      message.method === 'REGISTER' && headerOf(message, 'authorization') !== undefined)).toBe(true));
    device.updateToken(tokenExpiringAt(FUTURE_EXP + 3600, 'alice', 'AC99999999999999999999999999999999'));
    device.updateToken(TOKEN);

    registrar.sendIncomingInvite({ to: 'alice', endpointEventsUrl: currentEndpoint });
    await flushMicrotasks();
    expect(incoming).toBeDefined();
    registrar.script.endpointEventsUrl = undefined;
    release();
    await registering;
    await flushMicrotasks();
    await incoming.postFeedback(4, 'echo');

    expect(fetch).toHaveBeenCalledOnce();
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(currentEndpoint);
  });

  it('halts retries on 31205 and resumes automatically with updateToken()', async () => {
    vi.useFakeTimers();
    const { device, registrar } = track(makeRig());
    registrar.script.registerReject = { status: 403, reason: 'Forbidden', errorCode: 31205 };

    const errors: VoiceMLError[] = [];
    device.on('error', (err) => errors.push(err));

    await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.AccessTokenExpiredVoice });
    expect(device.state).toBe('unregistered');
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.AccessTokenExpiredVoice);

    // Advancing timers must not trigger any further REGISTER attempts while token is expired.
    const countAfterFail = registrar.received.filter((m) => !m.isResponse && m.method === 'REGISTER').length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(registrar.received.filter((m) => !m.isResponse && m.method === 'REGISTER').length).toBe(countAfterFail);

    // The previous registration intent is still active.
    const freshToken = tokenExpiringAt(FUTURE_EXP + 3600, 'alice');
    registrar.script.registerReject = undefined;
    device.updateToken(freshToken);
    await vi.advanceTimersByTimeAsync(1);
    expect(device.state).toBe('registered');

    const latestAuth = [...registrar.received]
      .reverse()
      .find((m) => !m.isResponse && m.method === 'REGISTER' && headerOf(m, 'authorization') !== undefined);
    expect(parseDigestHeader(headerOf(latestAuth!, 'authorization')!).token).toBe(freshToken);
  });

  it('re-registers with a refreshed token via updateToken() without dropping an active call', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();

    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    const freshToken = tokenExpiringAt(FUTURE_EXP + 7200, 'alice');
    device.updateToken(freshToken);
    await flushMicrotasks();

    expect(call.status()).toBe('open');
    expect(device.state).toBe('registered');

    const authedRegisters = registrar.received.filter(
      (m) => !m.isResponse && m.method === 'REGISTER' && headerOf(m, 'authorization') !== undefined,
    );
    const lastDigest = parseDigestHeader(headerOf(authedRegisters[authedRegisters.length - 1], 'authorization')!);
    expect(lastDigest.token).toBe(freshToken);
  });

  it('unregisters cleanly while leaving an active call running', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();

    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    await device.unregister();

    expect(device.state).toBe('unregistered');
    expect(call.status()).toBe('open');
    const unreg = registrar.received.find(
      (m) =>
        !m.isResponse &&
        m.method === 'REGISTER' &&
        (headerOf(m, 'expires') === '0' || (headerOf(m, 'contact') ?? '').includes('expires=0')),
    );
    expect(unreg).toBeDefined();
  });
});

describe('SipTransport outgoing calls', () => {
  it('places an outgoing call without registering, answers 407 proxy auth with token, passes params and codec-ordered SDP, and opens', async () => {
    const { device, registrar } = track(makeRig());
    expect(device.state).toBe('unregistered');

    const params = { To: '+18005550123', LeadId: '42', ['__proto__']: 'custom' };
    const call = await device.connect({ params });
    const events: string[] = [];
    let earlyMediaArg: boolean | undefined;
    call.on('ringing', (early) => {
      events.push('ringing');
      earlyMediaArg = early;
    });
    let acceptSnapshot:
      | { callSid?: string | undefined; accountSid?: string | undefined; codec?: string | undefined }
      | undefined;
    call.on('accept', () => {
      events.push('accept');
      acceptSnapshot = {
        callSid: call.parameters.CallSid,
        accountSid: call.parameters.AccountSid,
        codec: call.codec,
      };
    });
    call.on('disconnect', () => events.push('disconnect'));

    expect(call.status()).toBe('connecting');
    expect(call.customParameters.get('To')).toBe('+18005550123');
    expect(call.customParameters.get('LeadId')).toBe('42');
    expect(call.customParameters.get('__proto__')).toBe('custom');

    await waitForOpen(call);

    expect(device.state).toBe('unregistered');
    expect(events).toEqual(['ringing', 'accept']);
    expect(earlyMediaArg).toBe(false);
    expect(call.status()).toBe('open');
    expect(call.parameters.CallSid).toBe('CA11111111111111111111111111111111');
    expect(call.parameters.AccountSid).toBe('AC11111111111111111111111111111111');
    expect(call.codec).toBe('opus');
    expect(acceptSnapshot).toEqual({
      callSid: 'CA11111111111111111111111111111111',
      accountSid: 'AC11111111111111111111111111111111',
      codec: 'opus',
    });
    expect(acceptSnapshot).toEqual({
      callSid: 'CA11111111111111111111111111111111',
      accountSid: 'AC11111111111111111111111111111111',
      codec: 'opus',
    });

    const invites = registrar.received.filter((m) => !m.isResponse && m.method === 'INVITE');
    expect(invites.length).toBe(2);
    const authedInvite = invites[1];
    const proxyAuth = headerOf(authedInvite, 'proxy-authorization');
    expect(proxyAuth).toBeDefined();
    expect(parseDigestHeader(proxyAuth!).token).toBe(TOKEN);
    expect(verifyDigest(parseDigestHeader(proxyAuth!), 'INVITE', TOKEN)).toBe(true);
    expect(authedInvite.requestUri).toBe(`sip:+18005550123@${DOMAIN}`);
    expect(JSON.parse(headerOf(authedInvite, 'x-voiceml-params')!)).toEqual(params);

    // The SDP of the INVITE has PCMU and Opus (with FEC) first, and the others after them.
    expect(registrar.sdhs[0].localDescriptions[0]).toContain('m=audio 49170 RTP/SAVPF 0 111 103 9 8 106 105 13 126');
    expect(registrar.sdhs[0].localDescriptions[0]).toContain('useinbandfec=1');

    // Hang up locally -> sends BYE.
    call.disconnect();
    await flushMicrotasks();

    expect(call.status()).toBe('closed');
    expect(events).toEqual(['ringing', 'accept', 'disconnect']);
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'BYE')).toBe(true);
  });

  it('reports early media on 183 Session Progress and supports CANCEL before answer', async () => {
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = {
      mode: 'ring-only',
      ringCode: 183,
      ringWithSdp: true,
      callSid: 'CA18300000000000000000000000000000',
    };

    const call = await device.connect({ params: { To: '+18005550123' } });
    let earlySeen: boolean | undefined;
    call.on('ringing', (hasEarly) => {
      earlySeen = hasEarly;
    });

    await flushMicrotasks();

    expect(call.status()).toBe('ringing');
    expect(earlySeen).toBe(true);
    expect(call.parameters.CallSid).toBe('CA18300000000000000000000000000000');

    call.disconnect();
    await flushMicrotasks();

    expect(call.status()).toBe('closed');
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'CANCEL')).toBe(true);
  });

  it.each([180, 183] as const)('reports client rejection after %i on the call alone before disconnect', async (ringCode) => {
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = { mode: 'ring-only', ringCode };
    let cause: unknown;
    const events: string[] = [];
    device.on('error', () => events.push('device.error'));
    const call = await device.connect({ params: { To: 'client:bob' } });
    call.on('ringing', () => events.push('ringing'));
    call.on('error', (error) => {
      events.push(`${error.name}:${error.code}:${call.status()}`);
      cause = error.originalError;
    });
    call.on('disconnect', () => events.push(`disconnect:${call.status()}`));
    await flushMicrotasks();
    registrar.rejectRingingCall();
    await flushMicrotasks();
    expect(events).toEqual(['ringing', 'UnknownError:31000:ringing', 'disconnect:closed']);
    expect(cause).toMatchObject({ code: 31486, message: expect.stringContaining('SIP 486') });
  });

  it('reports a client rejection of 600 Busy Everywhere on the call alone before disconnect', async () => {
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    let cause: unknown;
    const events: string[] = [];
    device.on('error', () => events.push('device.error'));
    const call = await device.connect({ params: { To: 'client:bob' } });
    call.on('ringing', () => events.push('ringing'));
    call.on('error', (error) => {
      events.push(`${error.name}:${error.code}:${call.status()}`);
      cause = error.originalError;
    });
    call.on('disconnect', () => events.push(`disconnect:${call.status()}`));
    await flushMicrotasks();
    registrar.rejectRingingCall(undefined, 600, 'Busy Everywhere');
    await flushMicrotasks();
    expect(events).toEqual(['ringing', 'UnknownError:31000:ringing', 'disconnect:closed']);
    expect(cause).toMatchObject({ code: 31002, message: expect.stringContaining('SIP 600') });
  });

  it('reports an immediate 600 Busy Everywhere on the call alone as ConnectionDeclined', async () => {
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = { mode: 'reject', status: 600, reason: 'Busy Everywhere' };
    const events: string[] = [];
    device.on('error', (error) => events.push(`device:${error.code}`));
    const call = await device.connect({ params: { To: 'client:bob' } });
    call.on('error', (error) => events.push(`call:${error.code}`));
    await flushMicrotasks();
    expect(events).toEqual(['call:31002']);
  });

  it.each([
    ['client:bob', false, undefined, 31486],
    ['client:bob', true, 31005, 31005],
    ['+18005550123', true, undefined, 31486],
  ] as const)('reports a refusal of %s on the call alone (ringing %s, explicit code %s)', async (To, ringFirst, code, expected) => {
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = ringFirst
      ? { mode: 'ring-only' }
      : { mode: 'reject', status: 486, reason: 'Busy Here' };
    const events: string[] = [];
    device.on('error', (error) => events.push(`device:${error.code}`));
    const call = await device.connect({ params: { To } });
    call.on('error', (error) => events.push(`call:${error.code}`));
    await flushMicrotasks();
    if (ringFirst) {
      registrar.rejectRingingCall(code);
      await flushMicrotasks();
    }
    expect(events).toEqual([`call:${expected}`]);
  });

  it('emits error and disconnect when outgoing INVITE is rejected with 486 Busy Here', async () => {
    const { device, registrar } = track(makeRig());
    registrar.script.inviteBehavior = {
      mode: 'reject',
      status: 486,
      reason: 'Busy Here',
    };

    const call = await device.connect({ params: { To: '+18005550123' } });
    const errors: VoiceMLError[] = [];
    let disconnected = false;
    call.on('error', (err) => errors.push(err));
    call.on('disconnect', () => {
      disconnected = true;
    });

    await flushMicrotasks();

    expect(call.status()).toBe('closed');
    expect(disconnected).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.BusyHere);
  });

  it('closes an open outgoing call when the far side sends BYE', async () => {
    const { device, registrar } = track(makeRig());
    const call = await device.connect({ params: { To: '+18005550123' } });
    let disconnected = false;
    call.on('disconnect', () => {
      disconnected = true;
    });

    await waitForOpen(call);

    registrar.sendRemoteBye('outgoing');
    await flushMicrotasks();
    expect(registrar.received.at(-1)).toMatchObject({ statusCode: 200, headers: { cseq: ['101 BYE'] } });

    expect(call.status()).toBe('closed');
    expect(disconnected).toBe(true);
  });

  it('reports an outgoing answer media failure instead of losing it on termination', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();
    const push = registrar.sdhs.push.bind(registrar.sdhs);
    registrar.sdhs.push = (...sdhs) => {
      for (const sdh of sdhs) {
        sdh.setDescription = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
      }
      return push(...sdhs);
    };

    const call = await device.connect({ params: { To: '+18005550123' } });
    const events: (string | number)[] = [];
    call.on('error', (error) => events.push(error.code));
    call.on('disconnect', () => events.push('disconnect'));
    await flushMicrotasks();

    expect(events).toEqual(['disconnect', ErrorCode.MicrophonePermissionDenied]);
  });
});

describe('SipTransport incoming calls and re-INVITE', () => {
  it('reports incoming microphone denial before disconnect', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();
    registrar.sdhOfferError = new DOMException('Permission denied', 'NotAllowedError');
    const events: (string | number)[] = [];
    device.on('incoming', (call) => {
      call.on('error', (e) => events.push(e.code));
      call.on('disconnect', () => events.push('disconnect'));
      call.accept();
    });
    registrar.sendIncomingInvite({ from: 'bob', to: 'alice' });
    await flushMicrotasks();
    expect(events).toEqual(['disconnect', 31401]);
  });

  it('reports an incoming answer media failure instead of losing it on termination', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();
    const push = registrar.sdhs.push.bind(registrar.sdhs);
    registrar.sdhs.push = (...sdhs) => {
      for (const sdh of sdhs) {
        sdh.setDescription = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
      }
      return push(...sdhs);
    };

    const events: (string | number)[] = [];
    device.on('incoming', (call) => {
      call.on('error', (error) => events.push(error.code));
      call.on('disconnect', () => events.push('disconnect'));
      call.accept();
    });
    registrar.sendIncomingInvite({ from: 'bob', to: 'alice' });
    await flushMicrotasks();

    expect(events).toEqual(['disconnect', ErrorCode.MicrophonePermissionDenied]);
  });

  it('reports outgoing microphone denial on the call, after its disconnect', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();
    registrar.sdhOfferError = new DOMException('Permission denied', 'NotAllowedError');
    const events: (string | number)[] = [];
    const errors: VoiceMLError[] = [];
    const call = await device.connect({ params: { To: '+18005550123' } });
    call.on('error', (e) => {
      events.push(e.code);
      errors.push(e);
    });
    call.on('disconnect', () => events.push('disconnect'));
    await flushMicrotasks();
    expect(events).toEqual(['disconnect', 31401]);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe('PermissionDeniedError');
    expect(call.status()).toBe('closed');
    expect(device.calls).toEqual([]);
  });

  it('delivers an incoming INVITE, extracts headers, answers with filtered SDP, and handles mid-call re-INVITE', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();

    let incomingCall: Call | undefined;
    device.on('incoming', (call) => {
      incomingCall = call;
    });

    registrar.sendIncomingInvite({
      from: '+12125550123',
      to: 'alice',
      callSid: 'CA77777777777777777777777777777777',
      accountSid: 'AC11111111111111111111111111111111',
      customParams: { FirstName: 'Jane', Ticket: '900' },
      callerVerified: true,
    });
    await flushMicrotasks();

    expect(incomingCall).toBeDefined();
    const call = incomingCall!;
    expect(call.direction).toBe('INCOMING');
    expect(call.status()).toBe('pending');
    expect(call.parameters.CallSid).toBe('CA77777777777777777777777777777777');
    expect(call.parameters.From).toBe('+12125550123');
    expect(call.customParameters.get('FirstName')).toBe('Jane');
    expect(call.customParameters.get('Ticket')).toBe('900');
    expect(call.callerInfo).toEqual({ isVerified: true });
    expect(call.codec).toBe('opus');

    let acceptCount = 0;
    call.on('accept', () => {
      acceptCount += 1;
    });

    call.accept();
    await flushMicrotasks();

    expect(call.status()).toBe('open');
    expect(acceptCount).toBe(1);
    expect(registrar.sdhs[0].localDescriptions[0]).toContain('m=audio 49172 RTP/SAVPF 0 111 126');

    registrar.sendRemoteBye('incoming');
    await flushMicrotasks();
    expect(registrar.received.at(-1)).toMatchObject({ statusCode: 200, headers: { cseq: ['2 BYE'] } });
    expect(call.status()).toBe('closed');
  });

  it('handles mid-call re-INVITE on an established call without re-emitting accept', async () => {
    const { device, registrar } = track(makeRig());
    const call = await device.connect({ params: { To: '+18005550123' } });
    let acceptCount = 0;
    call.on('accept', () => {
      acceptCount += 1;
    });
    await waitForOpen(call);
    expect(acceptCount).toBe(1);

    registrar.sendRemoteReInvite();
    await flushMicrotasks();

    expect(call.status()).toBe('open');
    expect(acceptCount).toBe(1);
    expect(registrar.sdhs[0].localDescriptions.length).toBe(2);
  });

  it('rejects an incoming call with SIP 600', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();

    let incomingCall: Call | undefined;
    device.on('incoming', (call) => {
      incomingCall = call;
    });

    registrar.sendIncomingInvite({ callSid: 'CA10101010101010101010101010101010' });
    await flushMicrotasks();

    let rejected = false;
    incomingCall!.on('reject', () => {
      rejected = true;
    });

    incomingCall!.reject();
    await flushMicrotasks();

    expect(rejected).toBe(true);
    expect(incomingCall!.status()).toBe('closed');
    expect(registrar.received.some((m) => m.isResponse && m.statusCode === 600 && m.reasonPhrase === 'Busy Everywhere')).toBe(true);
  });

  it('ignores an incoming call locally without sending any final SIP rejection', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();

    let incomingCall: Call | undefined;
    device.on('incoming', (call) => {
      incomingCall = call;
    });

    registrar.sendIncomingInvite({ callSid: 'CA20202020202020202020202020202020' });
    await flushMicrotasks();

    incomingCall!.ignore();
    await flushMicrotasks();

    expect(incomingCall!.status()).toBe('closed');
    expect(registrar.received.some((m) => m.isResponse && (m.statusCode ?? 0) >= 400)).toBe(false);
  });

  it('emits cancel when the caller cancels an unanswered incoming call', async () => {
    const { device, registrar } = track(makeRig());
    await device.register();

    let incomingCall: Call | undefined;
    device.on('incoming', (call) => {
      incomingCall = call;
    });

    registrar.sendIncomingInvite({ callSid: 'CA30303030303030303030303030303030' });
    await flushMicrotasks();

    let cancelled = false;
    incomingCall!.on('cancel', () => {
      cancelled = true;
    });

    registrar.sendIncomingCancel();
    await flushMicrotasks();

    expect(cancelled).toBe(true);
    expect(incomingCall!.status()).toBe('closed');
  });
});

describe('SipTransport media controls: mute, DTMF, SIP MESSAGE and ICE reconnection', () => {
  it('mutes and unmutes local audio tracks', async () => {
    const { device, registrar } = track(makeRig());
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();

    const sdh = registrar.sdhs[0];
    expect(call.getLocalStream()).toBe(sdh.localMediaStream);
    expect(call.getRemoteStream()).toBe(sdh.remoteMediaStream);
    expect(sdh.audioTrack.enabled).toBe(true);

    call.mute(true);
    expect(call.isMuted()).toBe(true);
    expect(sdh.audioTrack.enabled).toBe(false);

    call.mute(false);
    expect(call.isMuted()).toBe(false);
    expect(sdh.audioTrack.enabled).toBe(true);
  });

  it('sends DTMF via RFC 4733 RTP when supported, honoring w pauses', async () => {
    vi.useFakeTimers();
    const { device, registrar } = track(makeRig({ dtmfPauseMs: 500 }));
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();

    call.sendDigits('123w456');
    call.sendDigits('#');
    await vi.advanceTimersByTimeAsync(1109);
    expect(registrar.sdhs[0].dtmfSent.join('')).toBe('123');
    await vi.advanceTimersByTimeAsync(581);
    expect(registrar.sdhs[0].dtmfSent.join('')).toBe('123456#');
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'INFO')).toBe(false);
  });

  it('falls back to SIP INFO application/dtmf-relay when RTP DTMF is unavailable', async () => {
    const { device, registrar } = track(makeRig());
    registrar.allowRtpDtmf = false;

    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();

    call.sendDigits('4*');
    await vi.waitFor(() => {
      expect(registrar.received.filter((m) => !m.isResponse && m.method === 'INFO')).toHaveLength(2);
    });

    const infos = registrar.received.filter((m) => !m.isResponse && m.method === 'INFO');
    expect(infos).toHaveLength(2);
    expect(headerOf(infos[0], 'content-type')).toBe('application/dtmf-relay');
    expect(infos[0].body).toBe('Signal=4\r\nDuration=100');
    expect(infos[1].body).toBe('Signal=*\r\nDuration=100');
  });

  it('exchanges CallMessages over in-dialog SIP MESSAGE in both directions', async () => {
    const { device, registrar } = track(makeRig());
    const call = await device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call);

    const sentEvents: unknown[] = [];
    const receivedEvents: unknown[] = [];
    call.on('messageSent', (m) => sentEvents.push(m));
    call.on('messageReceived', (m) => receivedEvents.push(m));

    const voiceEventSid = call.sendMessage({
      content: 'confirm',
      contentType: 'text/plain; charset="utf-8"',
      messageType: 'user-defined-message',
    });

    expect(sentEvents).toHaveLength(0);
    await vi.waitFor(() => expect(sentEvents).toHaveLength(1));
    const outMsg = registrar.received.find((m) => !m.isResponse && m.method === 'MESSAGE');
    expect(outMsg).toBeDefined();
    const outPayload = JSON.parse(outMsg!.body) as Record<string, unknown>;
    expect(outMsg!.headers['content-type']).toEqual(['application/json']);
    expect(outPayload.contentType).toBe('text/plain; charset="utf-8"');
    expect(outPayload.content).toBe('confirm');
    expect(typeof outPayload.voiceEventSid).toBe('string');
    expect(outPayload.voiceEventSid).toBe(voiceEventSid);

    registrar.sendRemoteMessage({
      content: { ack: true },
      contentType: 'application/json',
      messageType: 'user-defined-message',
      voiceEventSid: 'KX11111111111111111111111111111111',
    });
    await flushMicrotasks();

    expect(receivedEvents).toEqual([
      {
        content: { ack: true },
        contentType: 'application/json',
        messageType: 'user-defined-message',
        voiceEventSid: 'KX11111111111111111111111111111111',
      },
    ]);
  });

  it('emits reconnecting and reconnected when ICE drops and recovers', async () => {
    const { device, registrar } = track(makeRig());
    const call = await device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call);

    const states: string[] = [];
    call.on('reconnecting', (err) => states.push(`reconnecting:${err.code}`));
    call.on('reconnected', () => states.push('reconnected'));

    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('failed');
    expect(call.status()).toBe('reconnecting');

    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    expect(call.status()).toBe('open');
    expect(states).toEqual([`reconnecting:${ErrorCode.MediaConnectionFailed}`, 'reconnected']);
  });
});

describe('SipTransport reconnection and wake recovery', () => {
  it('reconnects and re-registers with exponential backoff after a dropped socket while keeping an open call', async () => {
    vi.useFakeTimers();
    const { device, registrar } = track(makeRig({ reconnectMinMs: 100, reconnectMaxMs: 400 }));
    await device.register();

    const call = await device.connect({ params: { To: '+18005550123' } });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    const deviceEvents: string[] = [];
    device.on('unregistered', () => deviceEvents.push('unregistered'));
    device.on('registered', () => deviceEvents.push('registered'));
    device.on('error', (err) => deviceEvents.push(`error:${err.code}`));

    // First reconnect attempt fails, second succeeds -> proves backoff progression (100ms then 200ms).
    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection('socket reset');
    await flushMicrotasks();

    expect(device.state).toBe('unregistered');
    expect(call.status()).toBe('reconnecting');
    expect(deviceEvents).toEqual([`error:${ErrorCode.SignalingConnectionClosed}`, 'unregistered']);

    // First retry at 100 ms fails.
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(device.state).toBe('unregistered');
    expect(registrar.connectCount).toBe(2);

    // Clear fault so second retry succeeds at 200 ms.
    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(199);
    await flushMicrotasks();
    expect(registrar.connectCount).toBe(2);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(registrar.connectCount).toBe(3);
    expect(device.state).toBe('registered');
    expect(call.status()).toBe('open');
  });

  it('samples a new jitter delay without shrinking the next backoff', async () => {
    vi.useFakeTimers();
    const { device, registrar } = track(makeRig({ reconnectJitter: undefined }));
    await device.register();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    registrar.script.connectError = new Error('offline');
    registrar.dropConnection();
    await vi.advanceTimersByTimeAsync(59);
    expect(registrar.connectCount).toBe(1);
    random.mockReturnValue(0.75);
    await vi.advanceTimersByTimeAsync(1);
    expect(registrar.connectCount).toBe(2);
    await vi.advanceTimersByTimeAsync(239);
    expect(registrar.connectCount).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(registrar.connectCount).toBe(3);
  });

  it('reconnects immediately when the browser comes back online or wakes from sleep', async () => {
    vi.useFakeTimers();
    const windowListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      visibilityState: 'hidden',
      addEventListener: (name: string, fn: () => void) => {
        if (!docListeners.has(name)) docListeners.set(name, new Set());
        docListeners.get(name)!.add(fn);
      },
      removeEventListener: (name: string, fn: () => void) => {
        docListeners.get(name)?.delete(fn);
      },
    };
    vi.stubGlobal('window', {
      addEventListener: (name: string, fn: () => void) => {
        if (!windowListeners.has(name)) windowListeners.set(name, new Set());
        windowListeners.get(name)!.add(fn);
      },
      removeEventListener: (name: string, fn: () => void) => {
        windowListeners.get(name)?.delete(fn);
      },
    });
    vi.stubGlobal('document', fakeDoc);

    const { device, registrar } = track(makeRig({ reconnectMinMs: 60_000 }));
    await device.register();

    // Drop connection; backoff timer is 60s away, but online event wakes it immediately.
    registrar.dropConnection('offline');
    await flushMicrotasks();
    expect(device.state).toBe('unregistered');

    for (const fn of windowListeners.get('online') ?? []) {
      fn();
    }
    await flushMicrotasks();
    expect(device.state).toBe('registered');

    // Drop again and wake via visibilitychange -> visible.
    registrar.dropConnection('sleep');
    await flushMicrotasks();
    expect(device.state).toBe('unregistered');

    fakeDoc.visibilityState = 'visible';
    for (const fn of docListeners.get('visibilitychange') ?? []) {
      fn();
    }
    await flushMicrotasks();
    expect(device.state).toBe('registered');

    // Destroy cleans up all browser listeners.
    device.destroy();
    expect(windowListeners.get('online')?.size ?? 0).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
  });
});
