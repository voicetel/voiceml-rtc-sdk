// device.voicemail: the messages waiting for the device's own address.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { VoicemailState } from '../src/index.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';
import { DOMAIN, EventTransport, address } from './subscriptions/event-transport.js';

const tokenFor = (identity = 'alice'): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + 7_200, identity);
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const waiting = (counts?: string): string => `Messages-Waiting: yes\r\n${counts ? `Voice-Message: ${counts}\r\n` : ''}`;
const devices: Device[] = [];

function rig() {
  const transport = new EventTransport();
  const device = new Device(tokenFor(), { transport, logLevel: 'warn' });
  devices.push(device);
  const heard: VoicemailState[] = [];
  device.voicemail.on('change', (state) => heard.push(state));
  return { transport, device, voicemail: device.voicemail, seen: () => heard.splice(0) };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('voicemail waiting', () => {
  it('watches the device\'s own address, once, and is null until the platform has said', async () => {
    const { transport, voicemail, seen } = rig();
    expect(voicemail.capabilities()).toEqual({ status: 'supported' });
    await expect(voicemail.watch()).resolves.toEqual({ status: 'ok' });
    await expect(voicemail.watch()).resolves.toEqual({ status: 'ok' });
    expect(transport.made.map(({ request }) => request)).toEqual([
      { target: address('alice'), event: 'message-summary', accept: ['application/simple-message-summary'] },
    ]);
    transport.state('alice', 'active');
    expect(voicemail.state).toBeNull();
    expect(seen()).toEqual([]);

    transport.notify('alice', waiting('2/1 (1/0)'));
    const state = { waiting: true, newMessages: 2, oldMessages: 1, newUrgent: 1, oldUrgent: 0, subscription: 'active', updatedAt: Date.now() };
    expect(seen()).toEqual([state]);
    expect(voicemail.state).toEqual(state);
    expect(Object.isFrozen(voicemail.state)).toBe(true);
  });

  it('says only what differs, and drops the counts a later notification does not give', async () => {
    const { transport, voicemail, seen } = rig();
    await voicemail.watch();
    transport.state('alice', 'active');
    transport.notify('alice', waiting('1/0'));
    expect(seen()).toHaveLength(1);
    await tick(1_000);
    transport.state('alice', 'active');
    transport.notify('alice', waiting('1/0'));
    expect(seen()).toEqual([]);
    transport.notify('alice', waiting());
    expect(seen()).toStrictEqual([{ waiting: true, subscription: 'active', updatedAt: Date.now() }]);
  });

  it('keeps the state while the subscription is made again, and through a body it cannot read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { transport, voicemail, seen } = rig();
    await voicemail.watch();
    transport.state('alice', 'active');
    transport.notify('alice', waiting('3/0'));
    seen();
    transport.notify('alice', 'Messages-Waiting: perhaps');
    expect(warn).toHaveBeenCalledOnce();
    expect(seen()).toEqual([]);

    transport.state('alice', 'terminated', { reason: 'deactivated' });
    expect(voicemail.state).toMatchObject({ waiting: true, newMessages: 3, subscription: 'terminated' });
    await tick(2_000);
    transport.state('alice', 'active');
    expect(seen().map(({ newMessages, subscription }) => [newMessages, subscription]))
      .toEqual([[3, 'terminated'], [3, 'pending'], [3, 'active']]);
    transport.notify('alice', 'Messages-Waiting: no');
    expect(seen()).toMatchObject([{ waiting: false, subscription: 'active' }]);
  });

  it('is refused for good on 403 and 404, and asked for again only by the application', async () => {
    const { transport, voicemail, seen } = rig();
    await voicemail.watch();
    transport.state('alice', 'terminated', { reason: 'refused', status: 404 });
    await tick(600_000);
    // Nothing is known of the messages, and the application hears why, once.
    expect(voicemail.state).toBeNull();
    expect(seen()).toMatchObject([{ waiting: false, subscription: 'refused' }]);
    expect(transport.made).toHaveLength(1);
    await voicemail.watch();
    expect(transport.made).toHaveLength(2);
    transport.notify('alice', waiting('1/0'));
    expect(seen()).toMatchObject([{ waiting: true, newMessages: 1 }]);
  });

  it('says nothing of a refusal once the application has stopped watching', async () => {
    const { transport, voicemail, seen } = rig();
    await voicemail.watch();
    transport.state('alice', 'terminated', { reason: 'refused', status: 403 });
    void voicemail.unwatch();
    await tick(10);
    expect(seen()).toEqual([]);
  });

  it('stops with unwatch and with the device', async () => {
    const { transport, device, voicemail, seen } = rig();
    await voicemail.watch();
    transport.notify('alice', waiting('1/0'));
    seen();
    await expect(voicemail.unwatch()).resolves.toEqual({ status: 'ok' });
    expect(voicemail.state).toBeNull();
    expect(transport.made[0].closed).toBe(true);
    transport.notify('alice', waiting('2/0'));
    expect(seen()).toEqual([]);

    await voicemail.watch();
    transport.notify('alice', waiting('2/0'));
    expect(seen()).toHaveLength(1);
    device.destroy();
    expect(voicemail.state).toBeNull();
    await expect(voicemail.watch()).resolves.toMatchObject({ status: 'failed' });
  });

  it('watches nothing new when the application stops as the address changes', async () => {
    const { transport, voicemail, seen } = rig();
    await voicemail.watch();
    transport.notify('alice', waiting('1/0'));
    seen();
    transport.state('alice', 'terminated', { reason: 'identity' });
    transport.texting.address = address('bob');
    await voicemail.unwatch();
    await tick(600_000);
    expect(transport.made).toHaveLength(1);
    expect(voicemail.state).toBeNull();
  });

  it('fails without an address, and can be asked for later', async () => {
    const { transport, voicemail } = rig();
    transport.texting.address = undefined;
    await expect(voicemail.watch()).resolves.toMatchObject({ status: 'failed' });
    transport.texting.address = address('alice');
    await expect(voicemail.watch()).resolves.toEqual({ status: 'ok' });
  });

  it('forgets one user\'s messages when the device becomes another, and watches the new address', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    registrar.script.notifyBodies = { 'message-summary': waiting('5/0') };
    const transport = new SipTransport({
      server: 'wss://edge.vml.voice.tel:8089/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    });
    const device = new Device(tokenFor('alice'), { transport });
    devices.push(device);
    const heard: VoicemailState[] = [];
    device.voicemail.on('change', (state) => heard.push(state));
    await device.voicemail.watch();
    await tick(10);
    expect(device.voicemail.state).toMatchObject({ newMessages: 5 });

    registrar.script.notifyBodies = { 'message-summary': waiting('1/0') };
    const before = registrar.received.length;
    device.updateToken(tokenFor('bob'));
    await tick(600_000);
    const asked = registrar.received.slice(before)
      .filter((message) => message.method === 'SUBSCRIBE' && headerOf(message, 'expires') !== '0')
      .map((message) => message.requestUri);
    expect(new Set(asked)).toEqual(new Set([address('bob')]));
    expect(heard.map(({ newMessages, waiting: any }) => [any, newMessages])).toEqual([[true, 5], [true, 5], [false, undefined], [true, 1]]);
    expect(heard.map(({ subscription }) => subscription)).toEqual(['active', 'terminated', 'pending', 'active']);
    expect(device.voicemail.state).toMatchObject({ newMessages: 1, subscription: 'active' });
  });
});
