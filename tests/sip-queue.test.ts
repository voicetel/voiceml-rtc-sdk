import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import type { TransportCall } from '../src/transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

// Digits and messages that arrive while a call rings: the observable
// contract is 's (sendDigits returns void, sendMessage returns its
// voice event SID at once, messageSent follows the platform's
// acknowledgement), and the traffic goes out once the call opens. This file
// is separate from sip-transport.test.ts so the codec-order pins there and
// the queue here can land independently.

const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(FUTURE_EXP, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.voiceml.voicetel.com:8089/ws';
const CALL_SID = 'CA' + '2'.repeat(32);

function makeRig(overrides: Partial<SipTransportOptions> = {}) {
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
  const device = new Device(TOKEN, { transport });
  activeDevices.push(device);
  return { registrar, transport, device, sipOptions };
}

const activeDevices: Device[] = [];

// The transport call behind a public Call, whose queued sends' promises are
// what these tests watch: the public surface drops them silently.
const transportCallOf = (call: Call): TransportCall => (call as unknown as { media: TransportCall }).media;

const SETTLED = 'The call ended before what was queued while it rang could be sent.';

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('digits and messages that arrive while a call rings', () => {
  async function ringingCall(device: Device): Promise<Call> {
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('ringing');
    return call;
  }

  it('sends DTMF given while the call rings once it is open', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig({ dtmfPauseMs: 500 });
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: CALL_SID };
    const call = await ringingCall(device);

    call.sendDigits('123');
    await flushMicrotasks();
    // Nothing goes out while the dialog is not established: the digits wait
    // for the answer, as the platform takes them only with it.
    expect(registrar.sdhs[0].dtmfSent).toHaveLength(0);

    registrar.answerRingingCall();
    await flushMicrotasks();
    expect(call.status()).toBe('open');
    await vi.advanceTimersByTimeAsync(3 * 170);
    expect(registrar.sdhs[0].dtmfSent.join('')).toBe('123');
  });

  it('exchanges a CallMessage given while the call rings once it is open', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: CALL_SID };
    const call = await ringingCall(device);

    const sentEvents: unknown[] = [];
    call.on('messageSent', (m) => sentEvents.push(m));

    const voiceEventSid = call.sendMessage({
      content: 'confirm',
      contentType: 'text/plain; charset="utf-8"',
      messageType: 'user-defined-message',
    });
    expect(voiceEventSid).toMatch(/^KX[\da-f]{32}$/);
    await flushMicrotasks();
    // The message waits for the answer too: nothing is on the wire yet.
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'MESSAGE')).toBe(false);
    expect(sentEvents).toHaveLength(0);

    registrar.answerRingingCall();
    await flushMicrotasks();
    expect(call.status()).toBe('open');
    await vi.waitFor(() => expect(sentEvents).toHaveLength(1));
    const outMsg = registrar.received.find((m) => !m.isResponse && m.method === 'MESSAGE');
    expect(outMsg).toBeDefined();
    const outPayload = JSON.parse(outMsg!.body) as Record<string, unknown>;
    expect(outPayload.voiceEventSid).toBe(voiceEventSid);
    expect(outPayload.content).toBe('confirm');
  });

  it('drops digits and messages queued while a call that never opens rang', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: CALL_SID };
    const call = await ringingCall(device);

    const sentEvents: unknown[] = [];
    call.on('messageSent', (m) => sentEvents.push(m));
    call.sendDigits('123');
    call.sendMessage({ content: 'confirm', messageType: 'user-defined-message' });

    registrar.rejectRingingCall();
    await flushMicrotasks();
    expect(call.status()).toBe('closed');
    expect(registrar.sdhs[0].dtmfSent).toHaveLength(0);
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'MESSAGE')).toBe(false);
    expect(sentEvents).toHaveLength(0);
  });

  it('rejects the queued sends when a ringing outgoing call is disconnected here', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: CALL_SID };
    const call = await ringingCall(device);
    const media = transportCallOf(call);

    const digits = media.sendDigits('1');
    const message = media.sendMessage({ content: 'confirm', messageType: 'user-defined-message' });
    await flushMicrotasks();
    expect(registrar.sdhs[0].dtmfSent).toHaveLength(0);

    call.disconnect();
    await expect(digits).rejects.toThrow(SETTLED);
    await expect(message).rejects.toThrow(SETTLED);
    expect(registrar.sdhs[0].dtmfSent).toHaveLength(0);
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'MESSAGE')).toBe(false);
  });

  it('rejects the queued sends when a ringing incoming call is rejected here', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    let incoming: Call | undefined;
    device.on('incoming', (c) => {
      incoming = c;
    });
    registrar.sendIncomingInvite({ from: '+12125550123', to: 'alice' });
    await flushMicrotasks();
    expect(incoming).toBeDefined();

    const media = transportCallOf(incoming!);
    const digits = media.sendDigits('1');
    const message = media.sendMessage({ content: 'confirm', messageType: 'user-defined-message' });
    await flushMicrotasks();

    incoming!.reject();
    await expect(digits).rejects.toThrow(SETTLED);
    await expect(message).rejects.toThrow(SETTLED);
    expect(registrar.received.some((m) => !m.isResponse && (m.method === 'INFO' || m.method === 'MESSAGE'))).toBe(false);
  });

  it('rejects the queued sends when a ringing incoming call is ignored', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    let incoming: Call | undefined;
    device.on('incoming', (c) => {
      incoming = c;
    });
    registrar.sendIncomingInvite({ from: '+12125550123', to: 'alice' });
    await flushMicrotasks();
    expect(incoming).toBeDefined();

    const media = transportCallOf(incoming!);
    const digits = media.sendDigits('1');
    await flushMicrotasks();

    incoming!.ignore();
    await expect(digits).rejects.toThrow(SETTLED);
    expect(registrar.received.some((m) => !m.isResponse && (m.method === 'INFO' || m.method === 'MESSAGE'))).toBe(false);
  });
});
