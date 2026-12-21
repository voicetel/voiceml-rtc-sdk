import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { DeviceOptions } from '../src/device.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { FakeTransport, flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(EXP, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

function makeDevice(transport: FakeTransport, edge?: unknown): Device {
  const device = new Device(TOKEN, {
    transport,
    edge: edge as string | string[],
    reportEdgeHint: true,
  });
  devices.push(device);
  return device;
}

function makeRig(options: Partial<DeviceOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.route = { edge: 'east-1', home: 'account-home' };
  const device = new Device(TOKEN, {
    ...options,
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  devices.push(device);
  return { device, registrar };
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+18005550123' } });
  await flushMicrotasks();
  expect(call.status()).toBe('open');
  return call;
}

const requests = (registrar: FakeRegistrar, method: string) =>
  registrar.received.filter((message) => !message.isResponse && message.method === method);

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

describe('Twilio-compatible routing surface', () => {
  it.each([
    undefined,
    'roaming',
    'ashburn',
    ['ashburn', 'dublin'],
    'future-edge-name',
    [],
    null,
    42,
    { edge: 'not-a-hostname' },
  ])('accepts edge %j without changing or interrupting the call', async (edge) => {
    const transport = new FakeTransport();
    const device = makeDevice(transport, edge);
    transport.edge = 'actual-edge';
    transport.home = 'actual-home';

    const call = await device.connect({ params: { To: 'client:bob' } });
    const media = transport.calls[0];
    media.answer();
    device.updateOptions({ edge: 'another-edge', reportEdgeHint: false });

    expect(transport.calls).toHaveLength(1);
    expect(call.status()).toBe('open');
    expect(media.disconnected).toBe(0);
    expect(device.edge).toBe('actual-edge');
    expect(device.home).toBe('actual-home');
  });

  it('exposes the transport outbound connection ID on the public Call', async () => {
    const transport = new FakeTransport();
    const device = makeDevice(transport);
    const call = await device.connect({ params: { To: 'client:bob' } });

    expect(call.outboundConnectionId).toBeUndefined();
    transport.calls[0].outboundConnectionId = 'temp-call-id';
    expect(call.outboundConnectionId).toBe('temp-call-id');
  });
});

describe('SIP edge metadata and optional reporting', () => {
  it('opens lazily, learns actual route metadata and keeps reporting off by default', async () => {
    const { device, registrar } = makeRig({ edge: ['ashburn', 'dublin'] });
    expect(registrar.connectCount).toBe(0);
    expect(registrar.received).toEqual([]);
    expect(device.edge).toBeNull();
    expect(device.home).toBeNull();

    await device.register();
    expect(device.edge).toBe('east-1');
    expect(device.home).toBe('account-home');
    for (const request of requests(registrar, 'REGISTER')) {
      expect(headerOf(request, 'x-voiceml-edge-hint')).toBeUndefined();
    }

    const call = await openCall(device);
    const invite = requests(registrar, 'INVITE').at(-1)!;
    expect(headerOf(invite, 'x-voiceml-edge-hint')).toBeUndefined();
    expect(call.outboundConnectionId).toBeDefined();
    expect(headerOf(invite, 'x-voiceml-outbound-connection-id')).toBe(call.outboundConnectionId);
  });

  it('sanitizes opt-in hints on REGISTER and INVITE, and removes them when disabled', async () => {
    const { device, registrar } = makeRig({
      edge: ['ashburn', 'bad\nvalue'],
      reportEdgeHint: true,
    });
    await device.register();
    expect(headerOf(requests(registrar, 'REGISTER').at(-1)!, 'x-voiceml-edge-hint')).toBe('ashburn,bad?value');

    const call = await openCall(device);
    expect(headerOf(requests(registrar, 'INVITE').at(-1)!, 'x-voiceml-edge-hint')).toBe('ashburn,bad?value');

    device.updateOptions({ edge: 'west-1', reportEdgeHint: false });
    device.updateToken(tokenExpiringAt(EXP + 1, 'alice'));
    await flushMicrotasks();

    expect(headerOf(requests(registrar, 'REGISTER').at(-1)!, 'x-voiceml-edge-hint')).toBeUndefined();
    expect(call.status()).toBe('open');
  });

  it('learns route metadata on an outgoing-only call', async () => {
    const { device } = makeRig({ edge: 'roaming' });
    const call = await openCall(device);

    expect(device.edge).toBe('east-1');
    expect(device.home).toBe('account-home');
    expect(call.outboundConnectionId).toMatch(/^TJS/);
  });

  it('falls back to the credential domain when the platform does not report home', async () => {
    const { device, registrar } = makeRig();
    registrar.script.route = { edge: 'east-1' };

    await device.register();

    expect(device.edge).toBe('east-1');
    expect(device.home).toBe(DOMAIN);
  });

  it.each([
    null,
    42,
    { edge: 'attacker.example' },
    ['ashburn', 42, null],
  ])('keeps malformed runtime edge %j out of SIP routing and reporting', async (edge) => {
    const { device, registrar } = makeRig({
      edge: edge as unknown as string | string[],
      reportEdgeHint: true,
    });

    const call = await openCall(device);
    const invite = requests(registrar, 'INVITE').at(-1)!;

    expect(call.status()).toBe('open');
    expect(invite.requestUri).toBe(`sip:+18005550123@${DOMAIN}`);
    if (edge === null || typeof edge === 'number' || !Array.isArray(edge)) {
      expect(headerOf(invite, 'x-voiceml-edge-hint')).toBeUndefined();
    } else {
      expect(headerOf(invite, 'x-voiceml-edge-hint')).toBe('ashburn');
    }
    expect(invite.raw).not.toContain('attacker.example');
  });

  it('bounds reported hints and neutralizes header injection', async () => {
    const { device, registrar } = makeRig({
      edge: ['a'.repeat(100), '\r\nX-Evil: injected', 'b'.repeat(100), 'c'.repeat(100)],
      reportEdgeHint: true,
    });

    await device.register();
    const register = requests(registrar, 'REGISTER').at(-1)!;
    const hint = headerOf(register, 'x-voiceml-edge-hint');

    expect(hint).toBeDefined();
    expect(hint).toHaveLength(160);
    expect(hint).toMatch(/^[a-z\d_?,-]+$/i);
    expect(headerOf(register, 'x-evil')).toBeUndefined();
    expect(register.raw).not.toContain('X-Evil: injected');
  });
});
