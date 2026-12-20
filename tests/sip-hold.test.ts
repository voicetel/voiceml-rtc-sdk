import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

// Call hold: a VoiceML extension built on a media re-INVITE. The offer of a
// held call marks every media section sendonly, so the audio this device
// sends stops and the platform is free to play hold music to the far side;
// unholding offers sendrecv again. The state is queryable, and the promise
// tells how the platform took each change.

const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(FUTURE_EXP, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.vml.voice.tel:8089/ws';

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

/** The INVITEs received after the baseline was taken, in order. */
const invAfter = (registrar: FakeRegistrar, from: number) =>
  registrar.received.slice(from).filter((m) => !m.isResponse && m.method === 'INVITE');

/** The media direction of every section of an offer body. */
const directions = (body: string) => [...body.matchAll(/^a=(sendonly|recvonly|sendrecv|inactive)$/gm)].map(([, d]) => d);

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+18005550123' } });
  await flushMicrotasks();
  expect(call.status()).toBe('open');
  return call;
}

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
});

describe('Call hold', () => {
  it('holds an open call with a sendonly re-INVITE, and unholds with sendrecv', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const baseline = registrar.received.length;

    await call.hold();
    expect(call.isOnHold()).toBe(true);
    // Each re-INVITE goes through the registrar's auth challenge first.
    expect(invAfter(registrar, baseline)).toHaveLength(2);
    expect(directions(invAfter(registrar, baseline)[1]!.body)).toEqual(['sendonly']);

    await call.hold(false);
    expect(call.isOnHold()).toBe(false);
    expect(invAfter(registrar, baseline)).toHaveLength(4);
    expect(directions(invAfter(registrar, baseline)[3]!.body)).toEqual(['sendrecv']);
  });

  it('does not re-INVITE for a hold that is already in force, or an unhold that is already off', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const baseline = registrar.received.length;

    await call.hold();
    await call.hold();
    expect(invAfter(registrar, baseline)).toHaveLength(2);

    await call.hold(false);
    await call.hold(false);
    expect(invAfter(registrar, baseline)).toHaveLength(4);
    expect(call.isOnHold()).toBe(false);
  });

  it('refuses to hold a call that is still ringing', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only', callSid: 'CA' + '2'.repeat(32) };
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('ringing');
    const baseline = registrar.received.length;

    await expect(call.hold()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });
    expect(call.isOnHold()).toBe(false);
    expect(invAfter(registrar, baseline)).toHaveLength(0);
  });

  it('keeps the call unheld when the platform refuses the hold offer', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const baseline = registrar.received.length;

    registrar.script.inviteBehavior = { mode: 'reject', status: 488, reason: 'Not Acceptable Here' };
    await expect(call.hold()).rejects.toMatchObject({ code: ErrorCode.UnknownError });
    expect(call.isOnHold()).toBe(false);
    expect(invAfter(registrar, baseline)).toHaveLength(2);
  });

  it('refuses to hold a call that is over', async () => {
    const { device } = makeRig();
    const call = await openCall(device);
    call.disconnect();
    await flushMicrotasks();
    expect(call.status()).toBe('closed');

    await expect(call.hold()).rejects.toThrow('The call is over.');
    expect(call.isOnHold()).toBe(false);
  });
});
