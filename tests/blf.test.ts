// device.blf: the lines an application watches, on a transport whose
// subscriptions are in memory and, for what a new dialog changes, on the
// SIP transport.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { InvalidArgumentError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { BlfLine, DeviceOptions } from '../src/index.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';
import { DOMAIN, EventTransport, address } from './subscriptions/event-transport.js';

type Dialog = [id: string, state: string, direction?: string];
const info = (version: number, dialogs: Dialog[], state = 'full'): string =>
  `<dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" version="${version}" state="${state}" entity="sip:x@example.invalid">${
    dialogs.map(([id, phase, direction]) => `<dialog id="${id}"${direction ? ` direction="${direction}"` : ''}><state>${phase}</state></dialog>`).join('')
  }</dialog-info>`;
const tokenFor = (seconds = 7_200): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, 'alice');
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const devices: Device[] = [];

function rig(options: DeviceOptions = {}) {
  const transport = new EventTransport();
  const device = new Device(tokenFor(), { transport, logLevel: 'warn', ...options });
  devices.push(device);
  const heard: BlfLine[] = [];
  device.blf.on('line', (line) => heard.push(line));
  const seen = (): string[] => heard.splice(0).map((line) => `${line.target} ${line.state} ${line.subscription}`);
  return { transport, device, blf: device.blf, seen, heard };
}

async function watching(...targets: string[]) {
  const made = rig();
  await expect(made.blf.watch(targets)).resolves.toEqual({ status: 'ok' });
  for (const target of targets) {
    made.transport.state(target, 'active');
  }
  made.seen();
  return made;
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

describe('watching lines', () => {
  it('asks for the dialog event package, and shows each line as unknown until the platform says', async () => {
    const { transport, blf, seen } = rig();
    expect(blf.capabilities()).toEqual({ status: 'supported' });
    await expect(blf.watch(['1001', `sip:1002@${DOMAIN}`])).resolves.toEqual({ status: 'ok' });
    expect(transport.made.map(({ request }) => request)).toEqual([
      { target: address('1001'), event: 'dialog', accept: ['application/dialog-info+xml'] },
      { target: address('1002'), event: 'dialog', accept: ['application/dialog-info+xml'] },
    ]);
    expect([...blf.lines.keys()]).toEqual(['1001', `sip:1002@${DOMAIN}`]);
    expect(blf.lines.get('1001')).toEqual({ target: '1001', state: 'unknown', subscription: 'pending', updatedAt: Date.now() });
    expect(seen()).toEqual([]);

    // Watched already, by another way of writing it: kept.
    await blf.watch([address('1001')]);
    expect(transport.made).toHaveLength(2);
    expect(blf.lines.size).toBe(2);
  });

  it('hands out a copy of the lines, so mutating it cannot reach the surface', async () => {
    const { blf, transport } = await watching('1001');
    const view = blf.lines as Map<string, BlfLine>;
    view.clear();
    view.set('9999', { target: '9999', state: 'busy', subscription: 'active', updatedAt: Date.now() });
    view.delete('1001');

    // The surface is untouched, and still follows the platform.
    expect(blf.lines.size).toBe(1);
    expect(blf.lines.get('1001')?.state).toBe('unknown');
    transport.notify('1001', info(1, [['a', 'confirmed']]));
    expect(blf.lines.get('1001')?.state).toBe('busy');
    expect(blf.lines.has('9999')).toBe(false);
  });

  it('hears a platform that answers before subscribe returned', async () => {
    const { transport, blf, seen } = rig();
    transport.atOnce = (handlers) => {
      handlers.onState('active');
      handlers.onNotify({ body: info(0, [['a', 'early']]), contentType: 'application/dialog-info+xml', initial: true });
    };
    await blf.watch(['1001']);
    expect(seen()).toEqual(['1001 ringing active']);
    expect(blf.lines.get('1001')?.state).toBe('ringing');
  });

  it('refuses another domain and more lines than the cap, and adds none of them', async () => {
    const { device, transport, blf } = rig({ maxSubscriptions: 2 });
    await expect(blf.watch(['1001', 'sip:1002@other.example.invalid'])).rejects.toThrow(InvalidArgumentError);
    await expect(blf.watch([])).rejects.toThrow(InvalidArgumentError);
    await expect(blf.watch(['1', '2', '3'])).resolves.toMatchObject({ status: 'refused' });
    expect(blf.lines.size).toBe(0);
    expect(transport.made).toEqual([]);

    device.updateOptions({ maxSubscriptions: 3 });
    await expect(blf.watch(['1', '2', '3'])).resolves.toEqual({ status: 'ok' });
    // Lower than what is watched: those stay, and no more are taken.
    device.updateOptions({ maxSubscriptions: 1 });
    expect(blf.lines.size).toBe(3);
    await expect(blf.watch(['4'])).resolves.toMatchObject({ status: 'refused' });
  });

  it('stops for the named lines, or for all, and says nothing more of them', async () => {
    const { transport, blf, seen } = await watching('1001', '1002', '1003');
    await expect(blf.unwatch(['1001', 'nobody'])).resolves.toEqual({ status: 'ok' });
    expect([...blf.lines.keys()]).toEqual(['1002', '1003']);
    expect(transport.made[0].closed).toBe(true);
    transport.notify('1001', info(1, [['a', 'confirmed']]));
    expect(seen()).toEqual([]);

    await blf.unwatch();
    expect(blf.lines.size).toBe(0);
    expect(transport.made.every(({ closed }) => closed)).toBe(true);
    // Watched again, it starts from nothing.
    await blf.watch(['1001']);
    expect(blf.lines.get('1001')).toMatchObject({ state: 'unknown', subscription: 'pending' });
  });

  it('keeps refused lines past the cap and raises pending when one is watched again', async () => {
    const { transport, blf, seen } = rig({ maxSubscriptions: 2 });
    for (const target of ['1001', '1002', '1003']) {
      await expect(blf.watch([target])).resolves.toEqual({ status: 'ok' });
      transport.state(target, 'terminated', { reason: 'refused', status: 404 });
    }
    // The manager dropped the oldest refusal (1001), but the surface keeps
    // showing every refused line until the application watches or unwatches it.
    expect([...blf.lines.keys()]).toEqual(['1001', '1002', '1003']);
    expect([...blf.lines.values()].map((line) => line.subscription)).toEqual(['refused', 'refused', 'refused']);
    expect(seen()).toEqual(['1001 unknown refused', '1002 unknown refused', '1003 unknown refused']);

    // Watching the evicted target asks again and raises pending, like a retained one.
    await expect(blf.watch(['1001'])).resolves.toEqual({ status: 'ok' });
    expect(seen()).toEqual(['1001 unknown pending']);
    expect(blf.lines.get('1001')).toMatchObject({ subscription: 'pending' });
    transport.state('1001', 'terminated', { reason: 'refused', status: 404 });
    expect(seen()).toEqual(['1001 unknown refused']);

    // Watched once more, it is accepted.
    await expect(blf.watch(['1001'])).resolves.toEqual({ status: 'ok' });
    expect(seen()).toEqual(['1001 unknown pending']);
    transport.state('1001', 'active');
    expect(seen()).toEqual(['1001 unknown active']);
    transport.notify('1001', info(1, [['a', 'confirmed']]));
    expect(seen()).toEqual(['1001 busy active']);
    expect(blf.lines.get('1001')?.state).toBe('busy');

    // Unwatch removes named refused lines, also those the manager already forgot, and all.
    await expect(blf.unwatch(['1002', '1003'])).resolves.toEqual({ status: 'ok' });
    expect([...blf.lines.keys()]).toEqual(['1001']);
    await expect(blf.unwatch()).resolves.toEqual({ status: 'ok' });
    expect(blf.lines.size).toBe(0);
  });

  it('drops an evicted refused line on unwatch with another spelling of its target', async () => {
    const cases: Array<[string, string]> = [
      [address('1002'), '1002'],
      ['1002', address('1002')],
    ];
    for (const [watched, unwatched] of cases) {
      const { transport, blf, seen } = rig({ maxSubscriptions: 1 });
      await expect(blf.watch([watched])).resolves.toEqual({ status: 'ok' });
      transport.state('1002', 'terminated', { reason: 'refused', status: 404 });
      await expect(blf.watch(['1003'])).resolves.toEqual({ status: 'ok' });
      transport.state('1003', 'terminated', { reason: 'refused', status: 404 });
      expect(blf.lines.has(watched)).toBe(true);
      expect(seen()).toEqual([`${watched} unknown refused`, '1003 unknown refused']);

      await expect(blf.unwatch([unwatched])).resolves.toEqual({ status: 'ok' });
      expect([...blf.lines.keys()]).toEqual(['1003']);
      expect(seen()).toEqual([]);
    }
  });

  it('is over with the device', async () => {
    const { transport, device, blf, seen } = await watching('1001');
    device.destroy();
    transport.state('1001', 'terminated', { reason: 'deactivated' });
    transport.notify('1001', info(1, [['a', 'confirmed']]));
    expect(blf.lines.size).toBe(0);
    expect(seen()).toEqual([]);
    await expect(blf.watch(['1001'])).resolves.toMatchObject({ status: 'failed' });
    await tick(600_000);
    expect(transport.made).toHaveLength(1);
  });
});

describe('the state of a line', () => {
  it.each<[string, Dialog[], string, string | undefined]>([
    ['no dialog', [], 'idle', undefined],
    ['every dialog ended', [['a', 'terminated', 'initiator'], ['b', 'terminated']], 'idle', undefined],
    ['trying', [['a', 'trying', 'initiator']], 'ringing', 'outbound'],
    ['proceeding', [['a', 'proceeding', 'initiator']], 'ringing', 'outbound'],
    ['early', [['a', 'early', 'recipient']], 'ringing', 'inbound'],
    ['confirmed', [['a', 'confirmed', 'recipient']], 'busy', 'inbound'],
    ['a call and a second one ringing', [['a', 'confirmed', 'initiator'], ['b', 'early', 'recipient']], 'busy', 'inbound'],
    ['a direction it does not know', [['a', 'confirmed', 'sideways']], 'busy', undefined],
  ])('with %s', async (_what, dialogs, state, direction) => {
    const { transport, blf } = await watching('1001');
    transport.notify('1001', info(1, dialogs));
    const line = blf.lines.get('1001');
    expect(line).toMatchObject({ state, subscription: 'active' });
    expect(line?.direction).toBe(direction);
    expect(Object.isFrozen(line)).toBe(true);
  });

  it('follows a call through full and partial notifications, and says only what changed', async () => {
    const { transport, seen } = await watching('1001', '1002');
    const steps: Array<[string, string[]]> = [
      [info(0, []), ['1001 idle active']],
      [info(1, [['a', 'trying']], 'partial'), ['1001 ringing active']],
      [info(2, [['a', 'early']], 'partial'), []],
      [info(3, [['a', 'confirmed']], 'partial'), ['1001 busy active']],
      [info(4, [['b', 'early']], 'partial'), []],
      [info(5, [['a', 'terminated']], 'partial'), ['1001 ringing active']],
      [info(6, [['c', 'confirmed']]), ['1001 busy active']],
      [info(7, []), ['1001 idle active']],
    ];
    for (const [body, expected] of steps) {
      transport.notify('1001', body);
      expect(seen(), body).toEqual(expected);
    }
  });

  it('ignores an older version, until the subscription starts again', async () => {
    const { transport, seen } = await watching('1001');
    transport.notify('1001', info(5, [['a', 'confirmed']]));
    expect(seen()).toEqual(['1001 busy active']);
    transport.notify('1001', info(4, []));
    transport.notify('1001', info(4, [['a', 'terminated']], 'partial'));
    expect(seen()).toEqual([]);
    transport.notify('1001', info(0, []), true);
    expect(seen()).toEqual(['1001 idle active']);
  });

  it('is kept when a body cannot be read, with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { transport, blf, seen } = await watching('1001');
    transport.notify('1001', info(1, [['a', 'confirmed']]));
    seen();
    const before = blf.lines.get('1001');
    transport.notify('1001', '<dialog-info version="2" state="full">');
    expect(blf.lines.get('1001')).toBe(before);
    expect(seen()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('is unknown while the subscription is over, and comes back with it', async () => {
    const { transport, blf, seen } = await watching('1001');
    transport.notify('1001', info(7, [['a', 'confirmed']]));
    seen();
    transport.state('1001', 'terminated', { reason: 'deactivated' });
    expect(seen()).toEqual(['1001 unknown terminated']);
    expect(blf.lines.get('1001')?.direction).toBeUndefined();
    await tick(2_000);
    expect(seen()).toEqual(['1001 unknown pending']);
    transport.state('1001', 'active');
    transport.notify('1001', info(0, []));
    expect(seen()).toEqual(['1001 unknown active', '1001 idle active']);

    transport.state('1001', 'terminated', { reason: 'refused', status: 404 });
    expect(seen()).toEqual(['1001 unknown refused']);
    // Asked for again by the application.
    await blf.watch(['1001']);
    expect(seen()).toEqual(['1001 unknown pending']);
  });

  it('reaches every line though a listener throws, which is reported as uncaught', async () => {
    const report = vi.fn();
    vi.stubGlobal('reportError', report);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { transport, blf } = await watching('1001');
    const failure = new Error('listener');
    blf.on('line', () => {
      throw failure;
    });
    transport.notify('1001', info(1, [['a', 'confirmed']]));
    expect(blf.lines.get('1001')?.state).toBe('busy');
    expect(report).toHaveBeenCalledWith(failure);
    expect(warn).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('on the SIP transport', () => {
  it('follows the line after the dialog was made again for a new token, though its versions restart', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    registrar.script.notifyBodies = { dialog: info(9, [['a', 'confirmed', 'recipient']]) };
    const token = tokenFor();
    const transport = new SipTransport({
      server: 'wss://edge.vml.voice.tel:8089/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    });
    const device = new Device(token, { transport });
    devices.push(device);
    await expect(device.blf.watch(['1001'])).resolves.toEqual({ status: 'ok' });
    await tick(10);
    expect(device.blf.lines.get('1001')).toMatchObject({ state: 'busy', direction: 'inbound', subscription: 'active' });

    registrar.script.notifyBodies = { dialog: info(0, []) };
    device.updateToken(tokenFor(9_000));
    await tick(10);
    expect(device.blf.lines.get('1001')).toMatchObject({ state: 'idle', subscription: 'active' });

    // Unsubscribed with the device.
    expect(registrar.subscriptions.size).toBe(1);
    device.destroy();
    await tick(2_000);
    expect(registrar.subscriptions.size).toBe(0);
  });
});

describe('lines of a domain the device has left', () => {
  it('are refused, and watched in the new domain when they are asked for there', async () => {
    const { transport, blf, seen } = await watching('1001');
    transport.texting.address = 'sip:bob@other.vml.voice.tel';
    transport.state('1001', 'terminated', { reason: 'identity' });
    transport.atOnce = () => {
      throw new InvalidArgumentError('Another domain.');
    };
    await vi.advanceTimersByTimeAsync(600_000);
    expect(seen()).toEqual(['1001 unknown terminated', '1001 unknown refused']);
    transport.atOnce = undefined;
    await expect(blf.watch(['1001'])).resolves.toEqual({ status: 'ok' });
    expect([...blf.lines].map(([target, { subscription }]) => [target, subscription])).toEqual([['1001', 'pending']]);
    expect(transport.made.at(-1)?.request.target).toBe('sip:1001@other.vml.voice.tel');
  });
});
