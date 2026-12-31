// device.presence: the status other users publish, and the user's own.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { InvalidArgumentError, InvalidStateError } from '../src/errors.js';
import type { PresenceEntry } from '../src/index.js';
import { parsePidf, writePidf } from '../src/presence/pidf.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';
import { DOMAIN, EventTransport, address } from './subscriptions/event-transport.js';

const tokenFor = (identity = 'alice', seconds = 7_200): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, identity);
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const devices: Device[] = [];

function onDevice<T extends FakeTransport>(transport: T) {
  const device = new Device(tokenFor(), { transport, logLevel: 'warn' });
  devices.push(device);
  const heard: PresenceEntry[] = [];
  device.presence.on('entry', (entry) => heard.push(entry));
  return { transport, device, presence: device.presence, seen: () => heard.splice(0).map(({ target, status, note, subscription }) => [target, status, note, subscription]) };
}

const rig = () => onDevice(new EventTransport());

function live() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.vml.voice.tel:8089/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenFor(), { transport });
  devices.push(device);
  return { registrar, device, presence: device.presence };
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

describe('watching presence', () => {
  it('follows what users publish, and is unknown until somebody has', async () => {
    const { transport, presence, seen } = rig();
    expect(presence.capabilities()).toEqual({ watch: { status: 'supported' }, publish: { status: 'supported' } });
    await expect(presence.watch(['bob', 'carol'])).resolves.toEqual({ status: 'ok' });
    expect(transport.made.map(({ request }) => request)).toEqual(['bob', 'carol']
      .map((user) => ({ target: address(user), event: 'presence', accept: ['application/pidf+xml'] })));
    expect([...presence.entries.values()].map(({ target, status }) => [target, status])).toEqual([['bob', 'unknown'], ['carol', 'unknown']]);

    transport.state('bob', 'active');
    transport.notify('bob', writePidf(address('bob'), { status: 'dnd', note: 'Focus' }));
    transport.notify('bob', writePidf(address('bob'), { status: 'dnd', note: 'Focus' }));
    transport.notify('bob', writePidf(address('bob'), { status: 'offline' }));
    // Active, and nobody has published: that is not offline.
    transport.state('carol', 'active');
    transport.notify('carol', '');
    expect(seen()).toEqual([
      ['bob', 'unknown', undefined, 'active'], ['bob', 'dnd', 'Focus', 'active'], ['bob', 'offline', undefined, 'active'],
      ['carol', 'unknown', undefined, 'active'],
    ]);
    transport.notify('bob', ' \r\n');
    expect(seen()).toEqual([['bob', 'unknown', undefined, 'active']]);
  });

  it('changes nothing for a document it cannot read, and is unknown once the subscription ended', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { transport, presence, seen } = rig();
    await presence.watch(['bob']);
    transport.state('bob', 'active');
    transport.notify('bob', writePidf(address('bob'), { status: 'away' }));
    seen();
    transport.notify('bob', '<presence>');
    expect(seen()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    transport.state('bob', 'terminated', { reason: 'refused', status: 403 });
    expect(seen()).toEqual([['bob', 'unknown', undefined, 'refused']]);
    await presence.unwatch(['bob']);
    expect(presence.entries.size).toBe(0);
    await expect(presence.watch(['bob@elsewhere.example'])).rejects.toThrow(InvalidArgumentError);
  });

  it('hands out a copy of the entries, so mutating it cannot reach the surface', async () => {
    const { transport, presence } = rig();
    await presence.watch(['bob']);
    transport.state('bob', 'active');
    transport.notify('bob', writePidf(address('bob'), { status: 'away' }));
    const view = presence.entries as Map<string, PresenceEntry>;
    view.clear();
    view.set('carol', { target: 'carol', status: 'busy', subscription: 'active', updatedAt: Date.now() });

    // The surface is untouched, and still follows the platform.
    expect(presence.entries.size).toBe(1);
    expect(presence.entries.get('bob')?.status).toBe('away');
    transport.notify('bob', writePidf(address('bob'), { status: 'dnd', note: 'Focus' }));
    expect(presence.entries.get('bob')).toMatchObject({ status: 'dnd', note: 'Focus' });
    expect(presence.entries.has('carol')).toBe(false);
  });
});

describe('publishing presence', () => {
  it('publishes the user\'s status, replaces it and removes it', async () => {
    const { transport, presence } = rig();
    expect(presence.published).toBeNull();
    await expect(presence.publish({ status: 'busy', note: ' On  site ' })).resolves.toEqual({ status: 'ok' });
    expect(presence.published).toEqual({ status: 'busy', note: 'On site' });
    await presence.publish({ status: 'available' });
    expect(transport.publishRequests).toHaveLength(1);
    expect(transport.publishRequests[0]).toMatchObject({ event: 'presence', contentType: 'application/pidf+xml' });
    expect(transport.published.map(parsePidf)).toEqual([{ status: 'busy', note: 'On site' }, { status: 'available' }]);
    await expect(presence.unpublish()).resolves.toEqual({ status: 'ok' });
    await expect(presence.unpublish()).resolves.toEqual({ status: 'ok' });
    expect(transport.unpublished).toBe(1);
    expect(presence.published).toBeNull();
  });

  it('makes one publication of changes asked for at once, in their order', async () => {
    const { transport, presence } = rig();
    await Promise.all([presence.publish({ status: 'busy' }), presence.publish({ status: 'away' }), presence.unpublish(), presence.publish({ status: 'dnd' })]);
    expect(transport.published.map((body) => parsePidf(body).status)).toEqual(['busy', 'away', 'dnd']);
    expect([transport.publishRequests.length, transport.unpublished]).toEqual([2, 1]);
    expect(presence.published).toEqual({ status: 'dnd' });
  });

  it('keeps what is published when a change is refused, and nothing when the publication is gone', async () => {
    const { transport, presence } = rig();
    transport.publishError = new Error('busy here');
    await expect(presence.publish({ status: 'busy' })).resolves.toMatchObject({ status: 'failed' });
    expect(presence.published).toBeNull();
    transport.publishError = undefined;
    await presence.publish({ status: 'busy' });
    transport.publishError = new Error('busy here');
    await expect(presence.publish({ status: 'away' })).resolves.toMatchObject({ status: 'failed' });
    expect(presence.published).toEqual({ status: 'busy' });
    transport.publishError = new InvalidStateError('The publication is closed.');
    await presence.publish({ status: 'away' });
    expect(presence.published).toBeNull();
  });

  it('reports no status while the transport cannot keep it, and still removes it', async () => {
    const { transport, presence } = rig();
    await presence.publish({ status: 'busy' });
    transport.live = false;
    expect(presence.published).toBeNull();
    transport.publishError = new Error('busy here');
    await expect(presence.publish({ status: 'away' })).resolves.toMatchObject({ status: 'failed' });
    // A new connection brought it back: it is what the user published last.
    transport.live = true;
    expect(presence.published).toEqual({ status: 'busy' });
    await expect(presence.leave()).resolves.toEqual({ status: 'ok' });
    expect(transport.unpublished).toBe(1);
  });

  it('refuses a status that cannot be published, and one without an address', async () => {
    const { transport, presence } = rig();
    await expect(presence.publish({ status: 'unknown' })).rejects.toThrow(InvalidArgumentError);
    transport.texting.address = undefined;
    await expect(presence.publish({ status: 'away' })).resolves.toMatchObject({ status: 'failed' });
    expect(transport.published).toEqual([]);
  });

  it('is supported apart from watching', async () => {
    const { transport, presence } = rig();
    transport.capabilities = { subscriptions: true, publish: false };
    expect(presence.capabilities()).toMatchObject({ watch: { status: 'supported' }, publish: { status: 'unsupported' } });
    await expect(presence.publish({ status: 'away' })).resolves.toMatchObject({ status: 'unsupported' });
    await expect(presence.unpublish()).resolves.toMatchObject({ status: 'unsupported' });
  });
});

describe('a publication on the platform', () => {
  const bodies = (registrar: FakeRegistrar) => registrar.publishes.map(({ requestUri, body }) => [requestUri, parsePidf(body).status]);
  const removals = (registrar: FakeRegistrar) => registrar.received.filter((message) => message.method === 'PUBLISH'
    && headerOf(message, 'expires') === '0' && headerOf(message, 'authorization') !== undefined);

  it('is made again after a reconnect, and never twice', async () => {
    const { registrar, device, presence } = live();
    const publishing = presence.publish({ status: 'busy' });
    await tick(10);
    await expect(publishing).resolves.toEqual({ status: 'ok' });
    device.updateToken(tokenFor('alice', 9_000));
    await tick(10);
    expect(bodies(registrar)).toEqual([[address('alice'), 'busy'], [address('alice'), 'busy']]);
    expect(headerOf(registrar.publishes[1], 'sip-if-match')).toBe('etag-1');
    expect(presence.published).toEqual({ status: 'busy' });
  });

  it('is removed when the device unregisters, and when it is destroyed', async () => {
    const { registrar, device, presence } = live();
    void device.register();
    await tick(10);
    void presence.publish({ status: 'available' });
    await tick(10);
    const leaving = device.unregister();
    await tick(10);
    await leaving;
    expect(removals(registrar).length).toBe(1);
    expect(presence.published).toBeNull();

    void presence.publish({ status: 'available' });
    await tick(10);
    expect(presence.published).toEqual({ status: 'available' });
    device.destroy();
    await tick(10);
    expect(removals(registrar).length).toBe(2);
    expect(presence.published).toBeNull();
  });

  it('is removed on unregister also when it was still being published', async () => {
    const { registrar, device, presence } = live();
    void device.register();
    await tick(10);
    const publishing = presence.publish({ status: 'available' });
    const leaving = device.unregister();
    await tick(10);
    await expect(publishing).resolves.toEqual({ status: 'ok' });
    await leaving;
    expect(removals(registrar).length).toBe(1);
    expect(device.state).toBe('unregistered');
  });

  it('is removed before the device unregisters, as the edge asks, unless the device is destroyed meanwhile', async () => {
    const { registrar, device, presence } = live();
    void device.register();
    await tick(10);
    void presence.publish({ status: 'available' });
    await tick(10);
    registrar.script.publishSilent = true;
    const registers = registrar.received.filter(({ method }) => method === 'REGISTER').length;
    const leaving = device.unregister();
    await tick(10);
    // The removal is out and not answered yet.
    expect(removals(registrar).length).toBe(1);
    expect(registrar.received.filter(({ method }) => method === 'REGISTER')).toHaveLength(registers);
    device.destroy();
    await tick(20_000);
    await expect(leaving).resolves.toBeUndefined();
    expect(device.state).toBe('destroyed');
  });

  it('is not carried over to another identity, which publishes its own', async () => {
    const { registrar, device, presence } = live();
    void presence.publish({ status: 'busy' });
    await tick(10);
    device.updateToken(tokenFor('bob'));
    expect(presence.published).toBeNull();
    await tick(10);
    const publishing = presence.publish({ status: 'away' });
    await tick(10);
    await expect(publishing).resolves.toEqual({ status: 'ok' });
    expect(bodies(registrar)).toEqual([[address('alice'), 'busy'], [address('bob'), 'away']]);
    expect(presence.published).toEqual({ status: 'away' });
  });

  it('is refused by the platform with a result', async () => {
    const { registrar, presence } = live();
    registrar.script.publishReject = { status: 403, reason: 'Forbidden' };
    const publishing = presence.publish({ status: 'busy' });
    await tick(10);
    await expect(publishing).resolves.toMatchObject({ status: 'failed', reason: expect.any(String) });
    expect(presence.published).toBeNull();
  });
});
