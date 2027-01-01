// Watches and publications of a device that registers on the alias its token
// names, and is told the real name of its domain with the answer.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { parsePidf } from '../src/presence/pidf.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const ACCOUNT = `AC${'1'.repeat(32)}`;
const ALIAS = `${ACCOUNT.toLowerCase()}.vml.voice.tel`;
const REAL = 'acme.vml.voice.tel';
const OTHER = 'other.vml.voice.tel';
const tokenFor = (identity = 'alice'): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + 7_200, identity, ACCOUNT);
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const devices: Device[] = [];

function rig() {
  const registrar = new FakeRegistrar(ALIAS);
  registrar.script.registeredDomain = REAL;
  const transport = new SipTransport({
    server: 'wss://edge.vml.voice.tel:8089/ws',
    domain: ALIAS,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenFor(), { transport });
  devices.push(device);
  device.on('error', () => undefined);
  return { registrar, device, blf: device.blf, presence: device.presence, voicemail: device.voicemail };
}

/** Holds the answer to every REGISTER, also the one that gives an old identity up, until they are let go. */
function gate(registrar: FakeRegistrar): () => void {
  let open: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (open = resolve));
  Object.defineProperty(registrar.script, 'registerGate', { configurable: true, get: () => held, set: () => undefined });
  return open;
}

const requests = (registrar: FakeRegistrar, method: string) =>
  registrar.received.filter((message) => !message.isResponse && message.method === method);
/** Where each subscription held was asked for. */
const targets = (registrar: FakeRegistrar): string[] => [...registrar.subscriptions.keys()].map((id) => requests(registrar, 'SUBSCRIBE')
  .find((message) => headerOf(message, 'call-id') === id)?.requestUri?.replace('sip:', '') ?? '').sort();
const lamps = (device: Device) => [...device.blf.lines.values()].map(({ target, subscription }) => [target, subscription]);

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

describe('a watch made before the first registration is answered', () => {
  it('is sent to the domain the platform names, once, and is found again by its target', async () => {
    const { registrar, device, blf, presence } = rig();
    void device.register();
    await blf.watch(['1001']);
    await presence.watch(['bob']);
    await tick(20);
    expect(targets(registrar)).toEqual([`1001@${REAL}`, `bob@${REAL}`]);

    // By its user, by either name of the domain: one watch.
    for (const target of ['1001', `sip:1001@${REAL}`, `1001@${ALIAS}`]) {
      await expect(blf.watch([target])).resolves.toEqual({ status: 'ok' });
    }
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(registrar.subscriptions.size).toBe(2);

    void blf.unwatch(['1001']);
    await tick(20);
    expect(blf.lines.size).toBe(0);
    expect(targets(registrar)).toEqual([`bob@${REAL}`]);
    const removals = requests(registrar, 'SUBSCRIBE').filter((message) => headerOf(message, 'expires') === '0');
    expect(new Set(removals.map((message) => headerOf(message, 'call-id'))).size).toBe(1);
  });

  it('is asked for again when the platform ends it, and not refused', async () => {
    const { registrar, device, blf } = rig();
    void device.register();
    await blf.watch(['1001']);
    await tick(20);
    registrar.terminateSubscription([...registrar.subscriptions.keys()][0]);
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'terminated']]);
    await tick(2_100);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(targets(registrar)).toEqual([`1001@${REAL}`]);
  });

  it('is refused for good when the platform says that it no longer exists', async () => {
    const { registrar, device, blf } = rig();
    void device.register();
    await blf.watch(['1001']);
    await tick(20);
    const lines: string[] = [];
    blf.on('line', (line) => lines.push(line.subscription));
    const asked = requests(registrar, 'SUBSCRIBE').length;
    registrar.terminateSubscription([...registrar.subscriptions.keys()][0], 'noresource');
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'refused']]);
    await tick(600_000);
    expect(lines.filter((state) => state === 'refused')).toHaveLength(1);
    expect(lamps(device)).toEqual([['1001', 'refused']]);
    expect(requests(registrar, 'SUBSCRIBE')).toHaveLength(asked);
  });

  it('of the device\'s own mailbox keeps what it knows when the subscription is made again', async () => {
    const { registrar, device, voicemail } = rig();
    void device.register();
    await voicemail.watch();
    await tick(20);
    expect(targets(registrar)).toEqual([`alice@${REAL}`]);
    const known = voicemail.state;
    expect(known).not.toBeNull();
    registrar.terminateSubscription([...registrar.subscriptions.keys()][0]);
    await tick(20);
    expect(voicemail.state).toMatchObject({ waiting: known?.waiting, subscription: 'terminated' });
  });
});

describe('a status published before the first registration is answered', () => {
  it('is the published one after it, in a document for the address it is sent for', async () => {
    const { registrar, device, presence } = rig();
    void device.register();
    const publishing = presence.publish({ status: 'busy' });
    await tick(20);
    await expect(publishing).resolves.toEqual({ status: 'ok' });
    expect(presence.published).toEqual({ status: 'busy' });
    expect(registrar.publishes[0]).toMatchObject({ requestUri: `sip:alice@${REAL}` });
    expect(registrar.publishes[0].body).toContain(`entity="sip:alice@${REAL}"`);
    expect(parsePidf(registrar.publishes[0].body)).toMatchObject({ status: 'busy' });

    // A change of that publication, not a new one.
    void presence.publish({ status: 'away' });
    await tick(20);
    expect(headerOf(registrar.publishes[1], 'sip-if-match')).toBeDefined();
  });

  it('is not published for another user who takes the device meanwhile', async () => {
    const { registrar, device, presence } = rig();
    const open = gate(registrar);
    device.register().catch(() => undefined);
    const publishing = presence.publish({ status: 'busy', note: 'Private to alice' });
    await tick(20);
    device.updateToken(tokenFor('bob'));
    open();
    await tick(200);
    await expect(publishing).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('identity') });
    expect(registrar.publishes).toEqual([]);
    expect(presence.published).toBeNull();
  });
});

describe('a token for another user', () => {
  async function watching() {
    const made = rig();
    await Promise.all([made.device.register(), tick(20)]);
    void made.blf.watch(['1001']);
    void made.presence.watch(['carol']);
    void made.voicemail.watch();
    await tick(20);
    expect(made.registrar.subscriptions.size).toBe(3);
    return made;
  }

  it('makes the watches again as that user, also when the registration is answered after the first retry', async () => {
    const { registrar, device, presence } = await watching();
    const open = gate(registrar);
    device.updateToken(tokenFor('bob'));
    await tick(5_000);
    expect(lamps(device)).toEqual([['1001', 'pending']]);
    open();
    await tick(200);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(presence.entries.get('carol')?.subscription).toBe('active');
    expect(targets(registrar)).toEqual([`1001@${REAL}`, `bob@${REAL}`, `carol@${REAL}`]);
  });

  it('keeps a re-watched target active when the old domain watch is still waiting for its retry, and unwatch leaves no record', async () => {
    const { registrar, device, blf, presence } = rig();
    await Promise.all([device.register(), tick(20)]);
    await blf.watch(['1001']);
    await presence.watch(['1001']);
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(presence.entries.get('1001')?.subscription).toBe('active');

    registrar.script.registeredDomain = OTHER;
    device.updateToken(tokenFor('bob'));
    await tick(200);
    expect(lamps(device)).toEqual([['1001', 'terminated']]);
    expect(presence.entries.get('1001')?.subscription).toBe('terminated');

    // Re-watch in the named new domain before the old watch's 2 s retry fires.
    await blf.watch(['1001']);
    await presence.watch(['1001']);
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(presence.entries.get('1001')?.subscription).toBe('active');

    // The old retry would have fired by now; the new watch stays active.
    await tick(2_500);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(presence.entries.get('1001')?.subscription).toBe('active');
    expect(targets(registrar)).toEqual([`1001@${OTHER}`, `1001@${OTHER}`]);

    await blf.unwatch(['1001']);
    await presence.unwatch(['1001']);
    await tick(20);
    expect(blf.lines.size).toBe(0);
    expect(presence.entries.size).toBe(0);
    expect(targets(registrar)).toEqual([]);
  });

  it('re-watches a full cap of lamps in the new domain before the old retry', async () => {
    const { registrar, device, blf } = rig();
    device.updateOptions({ maxSubscriptions: 2 });
    await Promise.all([device.register(), tick(20)]);
    await blf.watch(['1001', '1002']);
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'active'], ['1002', 'active']]);

    registrar.script.registeredDomain = OTHER;
    device.updateToken(tokenFor('bob'));
    await tick(200);
    expect(lamps(device)).toEqual([['1001', 'terminated'], ['1002', 'terminated']]);
    await expect(blf.watch(['1001', '1002'])).resolves.toEqual({ status: 'ok' });
    await tick(20);
    expect(lamps(device)).toEqual([['1001', 'active'], ['1002', 'active']]);
    await tick(2_500);
    expect(lamps(device)).toEqual([['1001', 'active'], ['1002', 'active']]);

    await expect(blf.watch(['1003'])).resolves.toMatchObject({ status: 'refused' });
    expect(blf.lines.size).toBe(2);
    await blf.unwatch();
    await tick(20);
    expect(blf.lines.size).toBe(0);
  });

  it.each([0, 5_000])('in a different domain ends them as refused, with an answer after %i ms, and follows that user\'s own mailbox', async (wait) => {
    const { registrar, device, blf, presence } = await watching();
    registrar.script.registeredDomain = OTHER;
    const open = gate(registrar);
    device.updateToken(tokenFor('bob'));
    await tick(wait);
    open();
    await tick(10_000);
    expect(lamps(device)).toEqual([['1001', 'refused']]);
    expect(presence.entries.get('carol')?.subscription).toBe('refused');
    expect(targets(registrar)).toEqual([`bob@${OTHER}`]);

    // One can be let go by its target, and one watched in the new domain.
    await presence.unwatch(['carol']);
    expect(presence.entries.size).toBe(0);
    void blf.watch(['1001']);
    await tick(200);
    expect(lamps(device)).toEqual([['1001', 'active']]);
    expect(targets(registrar)).toEqual([`1001@${OTHER}`, `bob@${OTHER}`]);
  });
});
