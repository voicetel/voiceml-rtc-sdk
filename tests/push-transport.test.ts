import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { PushWakeController, buildPushContactParams } from '../src/index.js';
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
    .map((message) => /<([^>]+)>/.exec(headerOf(message, 'contact') ?? '')?.[1] ?? '');
}

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SipTransport push registration', () => {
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

  it.each(['call_ended', 'decline'])('rejects a pre-INVITE %s notification', async (action) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const mock = makeAdapter({ provider: 'fcm', token: 'wake-token' });
    const { registrar, transport, device } = makeRig(mock.adapter);
    await device.register();
    const incoming = vi.fn();
    device.on('incoming', incoming);

    if (action === 'call_ended') {
      mock.emitNotification({ type: 'call_ended', callId: 'in-call-8', reason: 'cancelled' });
    } else {
      transport.declinePushCall('in-call-8');
    }
    registrar.sendIncomingInvite({ from: '+15550001111', to: 'alice' });
    await flush();

    expect(incoming).not.toHaveBeenCalled();
    expect(registrar.received.some((message) => message.isResponse && message.statusCode === 486)).toBe(true);
  });
});

describe('public push exports', () => {
  it('exports the controller and Contact parameter helpers from the package root', () => {
    expect(PushWakeController).toBeDefined();
    expect(buildPushContactParams({ provider: 'fcm', token: 'token' })).toEqual({
      'pn-provider': 'fcm',
      'pn-prid': 'token',
    });
  });
});
