import { describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
import { InvalidArgumentError } from '../src/errors.js';
import type {
  Blf,
  BlfEvents,
  BlfLine,
  BlfLineState,
  Presence,
  PresenceCapabilities,
  PresenceEntry,
  PresenceEvents,
  PresencePublished,
  PresenceStatus,
  SubscriptionCapability,
  SubscriptionResult,
  SubscriptionState,
  Voicemail,
  VoicemailEvents,
  VoicemailState,
} from '../src/index.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');

function rig(options: ConstructorParameters<typeof Device>[1] = {}): Device {
  return new Device(TOKEN, { transport: new FakeTransport(), ...options });
}

describe('presence feature wiring', () => {
  it('constructs device.blf, device.voicemail and device.presence with the device', () => {
    const device = rig();
    const blf: Blf = device.blf;
    const voicemail: Voicemail = device.voicemail;
    const presence: Presence = device.presence;

    expect(blf.capabilities()).toEqual({ status: 'unsupported', reason: expect.any(String) });
    expect(voicemail.capabilities()).toEqual({ status: 'unsupported', reason: expect.any(String) });
    const capabilities: PresenceCapabilities = presence.capabilities();
    expect(capabilities.watch).toEqual({ status: 'unsupported', reason: expect.any(String) });
    expect(capabilities.publish).toEqual({ status: 'unsupported', reason: expect.any(String) });

    expect(blf.lines.size).toBe(0);
    expect(voicemail.state).toBeNull();
    expect(presence.entries.size).toBe(0);
    expect(presence.published).toBeNull();
    device.destroy();
  });

  it('reports unsupported from every control and emits nothing', async () => {
    const device = rig();
    const lines: BlfLine[] = [];
    const changes: VoicemailState[] = [];
    const entries: PresenceEntry[] = [];
    const blfListener: BlfEvents['line'] = (line) => lines.push(line);
    const voicemailListener: VoicemailEvents['change'] = (state) => changes.push(state);
    const presenceListener: PresenceEvents['entry'] = (entry) => entries.push(entry);
    device.blf.on('line', blfListener);
    device.voicemail.on('change', voicemailListener);
    device.presence.on('entry', presenceListener);

    const results: SubscriptionResult[] = [await device.blf.watch(['1001']), await device.blf.unwatch()];
    expect(results).toEqual([
      { status: 'unsupported', reason: expect.any(String) },
      { status: 'unsupported', reason: expect.any(String) },
    ]);

    expect(await device.voicemail.watch()).toEqual({ status: 'unsupported', reason: expect.any(String) });
    expect(await device.voicemail.unwatch()).toEqual({ status: 'unsupported', reason: expect.any(String) });

    const publish: PresencePublished = { status: 'available', note: 'In a meeting' };
    expect(await device.presence.watch(['alice'])).toEqual({ status: 'unsupported', reason: expect.any(String) });
    expect(await device.presence.unwatch(['alice'])).toEqual({ status: 'unsupported', reason: expect.any(String) });
    expect(await device.presence.publish(publish)).toEqual({ status: 'unsupported', reason: expect.any(String) });
    expect(await device.presence.unpublish()).toEqual({ status: 'unsupported', reason: expect.any(String) });

    expect(lines).toEqual([]);
    expect(changes).toEqual([]);
    expect(entries).toEqual([]);
    device.destroy();
  });

  it('removes every listener when the device is destroyed', () => {
    const device = rig();
    device.blf.on('line', () => undefined);
    device.voicemail.on('change', () => undefined);
    device.presence.on('entry', () => undefined);
    expect(device.blf.listenerCount('line')).toBe(1);

    device.destroy();

    expect(device.blf.listenerCount('line')).toBe(0);
    expect(device.voicemail.listenerCount('change')).toBe(0);
    expect(device.presence.listenerCount('entry')).toBe(0);
  });

  it('accepts maxSubscriptions on the device and updateOptions and rejects invalid values', () => {
    for (const valid of [1, 50, 200]) {
      const device = rig({ maxSubscriptions: valid });
      device.updateOptions({ maxSubscriptions: valid });
      expect(() => device.updateOptions({ maxSubscriptions: 0 })).toThrow(InvalidArgumentError);
      device.destroy();
    }

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new Device(TOKEN, { maxSubscriptions: invalid })).toThrow(InvalidArgumentError);
      const device = rig();
      expect(() => device.updateOptions({ maxSubscriptions: invalid })).toThrow(InvalidArgumentError);
      device.destroy();
    }
  });

  it('exports the section 5 types', () => {
    const state: BlfLineState = 'busy';
    const subscription: SubscriptionState = 'active';
    const status: PresenceStatus = 'away';
    const capability: SubscriptionCapability = { status: 'supported' };
    const line: BlfLine = { target: '1001', state, subscription, updatedAt: 1 };
    const voicemail: VoicemailState = { waiting: true, subscription, updatedAt: 1 };
    const entry: PresenceEntry = { target: 'alice', status, subscription, updatedAt: 1 };
    expect([line.state, voicemail.waiting, entry.status, capability.status]).toEqual(['busy', true, 'away', 'supported']);
  });
});
