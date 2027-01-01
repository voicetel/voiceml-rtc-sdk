// The subscription manager: the cap, the backoff, the size limit and the
// release that the busy lamp field, the voicemail waiting and the presence
// surfaces share, on a transport whose subscriptions are in memory.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidArgumentError, InvalidStateError } from '../src/errors.js';
import { Logger } from '../src/logger.js';
import { SubscriptionManager } from '../src/subscriptions/manager.js';
import { RETRY_MAX_MS, isFinalReason, isFinalRefusal, retryDelayMs, wasSteady } from '../src/subscriptions/backoff.js';
import { normalizeTarget, resolveTarget, splitAddress } from '../src/subscriptions/target.js';
// The seam's types, as an application names them: from the package root.
import type {
  TransportEventPackage,
  TransportPublication,
  TransportPublishRequest,
  TransportSubscribeRequest,
  TransportSubscription,
  TransportSubscriptionHandlers,
  TransportSubscriptions,
} from '../src/index.js';
import { FakeTransport } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const OWN = `sip:alice@${DOMAIN}`;
const DIALOG = ['application/dialog-info+xml'];
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

class FakeSubscription implements TransportSubscription {
  closed = 0;

  constructor(
    readonly id: number,
    readonly request: TransportSubscribeRequest,
    readonly handlers: TransportSubscriptionHandlers,
  ) {}

  get target(): string {
    return this.request.target;
  }

  get event(): TransportSubscription['event'] {
    return this.request.event;
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

class FakePublication implements TransportPublication {
  updates: string[] = [];
  closed = 0;

  constructor(readonly request: { contentType: string; body: string }) {}

  async update(body: string): Promise<void> {
    this.updates.push(body);
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

/** The subscriptions of a transport, in memory: the tests say what the platform did. */
class FakeSubscriptions implements TransportSubscriptions {
  readonly made: FakeSubscription[] = [];
  readonly publications: FakePublication[] = [];
  subscribeError: unknown;
  publishError: unknown;

  subscribe(request: TransportSubscribeRequest, handlers: TransportSubscriptionHandlers): TransportSubscription {
    if (this.subscribeError !== undefined) {
      throw this.subscribeError;
    }
    const subscription = new FakeSubscription(this.made.length + 1, request, handlers);
    this.made.push(subscription);
    return subscription;
  }

  async publish(request: { event: 'presence'; contentType: string; body: string; expires?: number }): Promise<TransportPublication> {
    if (this.publishError !== undefined) {
      throw this.publishError;
    }
    const publication = new FakePublication(request);
    this.publications.push(publication);
    return publication;
  }

  /** The latest subscription made for an address and an event package. */
  latest(target: string, event: string): FakeSubscription {
    const found = [...this.made].reverse().find((each) => each.target === target && each.event === event);
    if (!found) {
      throw new Error(`No subscription for ${target} ${event}`);
    }
    return found;
  }

  notify(target: string, event: string, body: string, contentType = DIALOG[0]): void {
    this.latest(target, event).handlers.onNotify({ body, contentType });
  }

  state(target: string, event: string, state: 'pending' | 'active' | 'terminated', detail?: { reason?: string; status?: number; retryAfter?: number }): void {
    this.latest(target, event).handlers.onState(state, detail);
  }
}

class PresenceTransport extends FakeTransport {
  capabilities = { subscriptions: true, publish: true };
  subscriptions = new FakeSubscriptions();
  texting = { address: OWN as string | undefined, ready: true, receiver: undefined, send: async () => undefined };
}

function surface() {
  return { onNotify: vi.fn(), onState: vi.fn() };
}

const states = (seen: ReturnType<typeof surface>): string[] => seen.onState.mock.calls.map(([state]) => state);
const watchOptions = (seen: ReturnType<typeof surface>) => ({ event: 'dialog' as const, accept: DIALOG, onNotify: seen.onNotify, onState: seen.onState });
const address = (user: string): string => `sip:${user}@${DOMAIN}`;

const managers: SubscriptionManager[] = [];
function manager(transport: PresenceTransport, options: ConstructorParameters<typeof SubscriptionManager>[1] = {}) {
  const log = new Logger('test', 'silent');
  const created = new SubscriptionManager(transport, { log, ...options });
  managers.push(created);
  return created;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const each of managers.splice(0)) {
    each.release();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the package root', () => {
  it('names the section 3 types of the transport seam, and nothing of the manager', () => {
    // Types leave no runtime trace; these bindings pin that each is exported.
    const event: TransportEventPackage = 'message-summary';
    const request: TransportSubscribeRequest = { target: '1001', event, accept: DIALOG };
    const handlers: TransportSubscriptionHandlers = { onNotify: () => undefined, onState: () => undefined };
    const subscription: TransportSubscription = { target: request.target, event, close: async () => undefined };
    const publish: TransportPublishRequest = { event: 'presence', contentType: 'application/pidf+xml', body: '<presence/>' };
    const publication: TransportPublication = { update: async () => undefined, close: async () => undefined };
    const seam: TransportSubscriptions = { subscribe: () => subscription, publish: async () => publication };
    expect([request.event, publish.event, typeof handlers.onState, typeof publication.update, typeof seam.subscribe])
      .toEqual(['message-summary', 'presence', 'function', 'function', 'function']);
  });
});

describe('a transport without subscriptions', () => {
  it('is reported unsupported, and constructing the manager over it throws nothing', async () => {
    const plain = new FakeTransport();
    const over = manager(plain as unknown as PresenceTransport);
    expect(over.capabilities).toEqual({ subscriptions: false, publish: false });
    expect(plain).not.toHaveProperty('subscriptions');
    const seen = surface();
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'unsupported', reason: expect.any(String) });
    await expect(over.publish('application/pidf+xml', '<presence/>')).resolves.toMatchObject({ status: 'unsupported' });
    await expect(over.unwatch('dialog')).resolves.toEqual({ status: 'ok' });
    expect(seen.onState).not.toHaveBeenCalled();
  });

  it.each([
    ['the capability flag', { capabilities: {}, subscriptions: new FakeSubscriptions() }],
    ['the member', { capabilities: { subscriptions: true, publish: true } }],
  ])('is reported unsupported with only %s', async (_name, members) => {
    const partial = Object.assign(new FakeTransport(), members) as PresenceTransport;
    const over = manager(partial);
    expect(over.capabilities).toEqual({ subscriptions: false, publish: false });
    const seen = surface();
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toMatchObject({ status: 'unsupported' });
    await expect(over.publish('application/pidf+xml', '<presence/>')).resolves.toMatchObject({ status: 'unsupported' });
  });
});

describe('a target', () => {
  it('is placed in the device\'s own domain, as a user part or a full address', () => {
    expect(normalizeTarget('1001', OWN)).toBe(address('1001'));
    expect(normalizeTarget(`sip:1001@${DOMAIN}`, OWN)).toBe(address('1001'));
    expect(normalizeTarget(`SIPS:1001@${DOMAIN.toUpperCase()}`, OWN)).toBe(address('1001'));
    expect(normalizeTarget('  +12125551234 ', OWN)).toBe(address('+12125551234'));
    expect(normalizeTarget('bob_x.y~z-a+b', OWN)).toBe(address('bob_x.y~z-a+b'));
    expect(resolveTarget('1001', OWN)).toEqual({ user: '1001', domain: DOMAIN, address: address('1001') });
    expect(splitAddress(`sip:alice@${DOMAIN}`)).toEqual({ user: 'alice', domain: DOMAIN, address: OWN });
    expect(splitAddress('alice@' + DOMAIN)).toBeUndefined();
    expect(splitAddress('sip:alice')).toBeUndefined();
    expect(splitAddress('sip:a b@' + DOMAIN)).toBeUndefined();
    expect(splitAddress(`sip:alice@${DOMAIN}.`)).toBeUndefined();
    expect(splitAddress('sip:alice@-bad-.invalid')).toBeUndefined();
    expect(splitAddress(`sip:alice@${'x'.repeat(64)}.invalid`)).toBeUndefined();
    expect(splitAddress(`sip:alice@${Array.from({ length: 5 }, () => 'x'.repeat(60)).join('.')}.invalid`)).toBeUndefined();
    expect(splitAddress(`sip:a+b._~-@${DOMAIN}`)).toEqual({ user: 'a+b._~-', domain: DOMAIN, address: `sip:a+b._~-@${DOMAIN}` });
    expect(() => normalizeTarget(5 as unknown as string, OWN)).toThrow(InvalidArgumentError);
    expect(() => normalizeTarget(undefined as unknown as string, OWN)).toThrow(InvalidArgumentError);
    expect(resolveTarget('1001', { user: 'alice', domain: 'given.invalid', address: 'sip:alice@given.invalid' }).address).toBe('sip:1001@given.invalid');
  });

  it.each([
    '1001@elsewhere.invalid',
    `sip:1001@${DOMAIN}.evil.invalid`,
    'sip:1001@' + DOMAIN + ':5060',
    '1001@',
    '@' + DOMAIN,
    'x@y@' + DOMAIN,
    '',
    '   ',
    '1001\r\nEvil: 1',
    '1001;tag=x',
    '1001?x',
    '<1001>',
    '"1001"',
    '1001 1002',
    'sip:sip:1001@' + DOMAIN,
    'a'.repeat(122),
    '1001/1002',
  ])('is refused when it is %j', (target) => {
    expect(() => normalizeTarget(target, OWN)).toThrow(InvalidArgumentError);
    expect(() => normalizeTarget(`1001@elsewhere.invalid`, OWN)).toThrow(/another domain|own domain/);
  });

  it('cannot be placed while the device has no address', () => {
    expect(() => normalizeTarget('1001', undefined)).toThrow(InvalidArgumentError);
    expect(() => normalizeTarget('1001', 'not an address')).toThrow(InvalidArgumentError);
  });

  it('is placed by the manager through the transport\'s own address, or the one it is given', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    expect(transport.subscriptions.latest(address('1001'), 'dialog').request.target).toBe(address('1001'));
    expect(over.address()).toBe(OWN);

    const renamed = new PresenceTransport();
    renamed.texting.address = 'sip:alice@alias.vml.voice.tel';
    const custom = manager(renamed, { ownAddress: () => 'sip:alice@custom.invalid' });
    expect(custom.address()).toBe('sip:alice@custom.invalid');
    await custom.watch(['1001'], watchOptions(surface()));
    expect(renamed.subscriptions.made[0].target).toBe('sip:1001@custom.invalid');

    const without = new PresenceTransport();
    without.texting.address = undefined;
    const nowhere = manager(without);
    expect(nowhere.address()).toBeUndefined();
    await expect(nowhere.watch(['1001'], watchOptions(surface()))).rejects.toThrow(InvalidArgumentError);
    expect(without.subscriptions.made).toHaveLength(0);
  });
});

describe('watching', () => {
  it('asks the transport for each target, and keeps the ones watched already', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await expect(over.watch(['1001', `sip:1002@${DOMAIN}`, `1003@${DOMAIN.toUpperCase()}`, '1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    const requests = transport.subscriptions.made.map((each) => each.request);
    expect(requests.map((request) => request.target)).toEqual([address('1001'), address('1002'), address('1003')]);
    expect(requests[0]).toMatchObject({ event: 'dialog', accept: DIALOG });
    expect(requests[0].expires).toBeUndefined();
    expect(over.count).toBe(3);

    await expect(over.watch(['1001'], watchOptions(surface()))).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.made).toHaveLength(3);
    expect(over.at('1001', 'dialog')).toMatchObject({ target: '1001', address: address('1001'), event: 'dialog', state: 'pending', attempts: 0 });
    expect(over.at(`sip:1001@${DOMAIN}`, 'dialog')?.address).toBe(address('1001'));
    expect(over.at('1001', 'presence')).toBeUndefined();
    expect(over.at('9999', 'dialog')).toBeUndefined();
    expect(over.all('dialog').map((watch) => watch.address)).toEqual([address('1001'), address('1002'), address('1003')]);
    expect(over.all('presence')).toEqual([]);

    await expect(over.watch(['1002'], { ...watchOptions(surface()), expires: 300 })).resolves.toEqual({ status: 'ok' });
    const fresh = await over.watch(['1004'], { ...watchOptions(surface()), expires: 300 });
    expect(fresh).toEqual({ status: 'ok' });
    expect(transport.subscriptions.latest(address('1004'), 'dialog').request.expires).toBe(300);
  });

  it('refuses a call with a target that cannot be placed, and adds nothing', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await expect(over.watch(['1001', '1002@elsewhere.invalid'], watchOptions(seen))).rejects.toThrow(InvalidArgumentError);
    expect(transport.subscriptions.made).toHaveLength(0);
    expect(over.count).toBe(0);
    await expect(over.watch([], watchOptions(seen))).rejects.toThrow(InvalidArgumentError);
    await expect(over.watch(['1001', 5 as unknown as string], watchOptions(seen))).rejects.toThrow(InvalidArgumentError);
    await expect(over.watch(['1001'], { ...watchOptions(seen), event: 'nope' as 'dialog' })).rejects.toThrow(InvalidArgumentError);
    await expect(over.watch(['1001'], { ...watchOptions(seen), accept: [] })).resolves.toEqual({ status: 'ok' });
    await expect(over.watch(['1001'], { ...watchOptions(seen), accept: [''] })).rejects.toThrow(InvalidArgumentError);
    await expect(over.watch(['1001'], { ...watchOptions(seen), accept: 'text/plain' as unknown as string[] })).rejects.toThrow(InvalidArgumentError);
    await expect(over.watch(['1001'], { ...watchOptions(seen), onNotify: undefined as unknown as () => void })).rejects.toThrow(InvalidArgumentError);
    await expect(over.watch(['1001'], undefined as never)).rejects.toThrow(InvalidArgumentError);
    expect(transport.subscriptions.made).toHaveLength(1);
  });

  it('is refused as a whole over the cap, and never by dropping a watch', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport, { maxSubscriptions: 2 });
    const seen = surface();
    await expect(over.watch(['1001', '1002', '1003'], watchOptions(seen))).resolves.toMatchObject({ status: 'refused', reason: expect.stringMatching(/at most 2/i) });
    expect(transport.subscriptions.made).toHaveLength(0);
    expect(over.count).toBe(0);

    await expect(over.watch(['1001', '1001', '1002'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(over.count).toBe(2);
    await expect(over.watch(['1003'], watchOptions(seen))).resolves.toMatchObject({ status: 'refused' });
    expect([...transport.subscriptions.made].map((each) => each.closed)).toEqual([0, 0]);
    // A target watched already is no addition.
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(over.count).toBe(2);
  });

  it('caps every surface together, at 50 by default, and counts a refused watch no more', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    expect(over.maxSubscriptions).toBe(50);
    const many = Array.from({ length: 50 }, (_, index) => String(1000 + index));
    await expect(over.watch(many.slice(0, 25), watchOptions(surface()))).resolves.toEqual({ status: 'ok' });
    await expect(over.watch(many.slice(25), { ...watchOptions(surface()), event: 'presence' })).resolves.toEqual({ status: 'ok' });
    await expect(over.watch(['9999'], { ...watchOptions(surface()), event: 'message-summary' })).resolves.toMatchObject({ status: 'refused' });
    expect(over.count).toBe(50);

    for (const user of many.slice(0, 3)) {
      transport.subscriptions.state(address(user), 'dialog', 'terminated', { status: 404 });
    }
    expect(over.count).toBe(47);
    await expect(over.watch(['9997', '9998', '9999'], { ...watchOptions(surface()), event: 'message-summary' })).resolves.toEqual({ status: 'ok' });
    await expect(over.watch(['9996'], { ...watchOptions(surface()), event: 'message-summary' })).resolves.toMatchObject({ status: 'refused' });
  });

  it('fails, adding nothing, when the transport cannot take the watches', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    transport.subscriptions.subscribeError = new InvalidStateError('Transport has been destroyed.');
    await expect(over.watch(['1001'], watchOptions(surface()))).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('destroyed') });
    expect(over.count).toBe(0);
    expect(over.all('dialog')).toEqual([]);

    // A watch refused for good is asked for again by a new call, and refused again if that fails.
    transport.subscriptions.subscribeError = undefined;
    await over.watch(['1002'], watchOptions(surface()));
    transport.subscriptions.state(address('1002'), 'dialog', 'terminated', { status: 403 });
    expect(over.at('1002', 'dialog')?.state).toBe('refused');
    transport.subscriptions.subscribeError = new InvalidStateError('Transport has been destroyed.');
    await expect(over.watch(['1002'], watchOptions(surface()))).resolves.toMatchObject({ status: 'failed' });
    expect(over.at('1002', 'dialog')?.state).toBe('refused');
    expect(over.count).toBe(0);
  });

  it('asks again for a watch refused for good when it is asked to watch once more', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { status: 404 });
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'refused', detail: { status: 404 } });
    expect(transport.subscriptions.made).toHaveLength(1);

    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.made).toHaveLength(2);
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'pending', detail: undefined, attempts: 0 });
    expect(states(seen)).toEqual(['refused', 'pending']);
  });

  it('tells the surface each state, and what the transport said of it', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'pending');
    transport.subscriptions.state(address('1001'), 'dialog', 'active');
    expect(states(seen)).toEqual(['pending', 'active']);
    expect(over.at('1001', 'dialog')?.state).toBe('active');
    expect(() => {
      (over.at('1001', 'dialog') as { state: string }).state = 'refused';
    }).toThrow(TypeError);
  });

  it('tells nothing of a watch that was unwatched while its states were on the way', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    const late = transport.subscriptions.latest(address('1001'), 'dialog');
    await over.unwatch('dialog', ['1001']);
    expect(late.closed).toBe(1);
    late.handlers.onState('active');
    late.handlers.onNotify({ body: '<late/>', contentType: DIALOG[0] });
    expect(seen.onState).not.toHaveBeenCalled();
    expect(seen.onNotify).not.toHaveBeenCalled();
  });
});

describe('a watch that ended', () => {
  it('is asked for again with a backoff that doubles from two seconds to five minutes', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    expect(retryDelayMs(0)).toBe(2_000);
    const waits = [2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300];
    for (const [index, seconds] of waits.entries()) {
      transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
      expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'deactivated' }, address('1001'));
      expect(over.at('1001', 'dialog')).toMatchObject({ state: 'terminated', attempts: index + 1, detail: { reason: 'deactivated' } });
      const made = transport.subscriptions.made.length;
      await tick(seconds * 1_000 - 1);
      expect(transport.subscriptions.made).toHaveLength(made);
      await tick(1);
      expect(transport.subscriptions.made).toHaveLength(made + 1);
      expect(over.at('1001', 'dialog')?.state).toBe('pending');
      expect(seen.onState).toHaveBeenLastCalledWith('pending', { reason: 'deactivated' }, address('1001'));
    }
    expect(retryDelayMs(40)).toBe(RETRY_MAX_MS);
    expect(retryDelayMs(-5)).toBe(2_000);
    expect(retryDelayMs(Number.NaN)).toBe(2_000);
    expect(retryDelayMs(3, 0)).toBe(8_000);
    expect(retryDelayMs(3, -1)).toBe(8_000);
    expect(retryDelayMs(3, Number.POSITIVE_INFINITY)).toBe(8_000);
    expect(transport.subscriptions.latest(address('1001'), 'dialog').request.target).toBe(address('1001'));
  });

  it('is left alone as long as the platform asked, and no longer than an hour', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { status: 503, retryAfter: 60 });
    expect(over.at('1001', 'dialog')?.state).toBe('terminated');
    await tick(59_999);
    expect(transport.subscriptions.made).toHaveLength(1);
    await tick(1);
    expect(transport.subscriptions.made).toHaveLength(2);

    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { status: 503, retryAfter: 3_600_000 });
    expect(retryDelayMs(1, 3_600_000)).toBe(3_600_000);
    await tick(3_599_999);
    expect(transport.subscriptions.made).toHaveLength(2);
    await tick(1);
    expect(transport.subscriptions.made).toHaveLength(3);
  });

  it('asks at the backoff when the Retry-After is shorter than it', async () => {
    expect(retryDelayMs(5, 30)).toBe(32_000);
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { status: 503, retryAfter: 1 });
    await tick(1_999);
    expect(transport.subscriptions.made).toHaveLength(1);
    await tick(1);
    expect(transport.subscriptions.made).toHaveLength(2);
  });

  it('is asked for again from the start once it stayed active', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    for (let index = 0; index < 4; index += 1) {
      transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'timeout' });
      await tick([2, 4, 8, 16][index] * 1_000);
    }
    expect(over.at('1001', 'dialog')?.attempts).toBe(4);
    transport.subscriptions.state(address('1001'), 'dialog', 'active');
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'active', attempts: 4 });
    await tick(40_000);
    // A refresh is answered with another NOTIFY: the time goes on from the first.
    transport.subscriptions.state(address('1001'), 'dialog', 'active');
    await tick(20_000);
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'timeout' });
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'terminated', attempts: 1 });
    await tick(1_999);
    expect(transport.subscriptions.made).toHaveLength(5);
    await tick(1);
    expect(transport.subscriptions.made).toHaveLength(6);
  });

  it('is asked for at growing intervals when it is taken and ended soon after, again and again', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    for (const seconds of [2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
      transport.subscriptions.state(address('1001'), 'dialog', 'active');
      await tick(1_000);
      transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
      const made = transport.subscriptions.made.length;
      await tick(seconds * 1_000 - 1);
      expect(transport.subscriptions.made).toHaveLength(made);
      await tick(1);
      expect(transport.subscriptions.made).toHaveLength(made + 1);
    }
    // Asked for by the application, it starts over.
    await over.unwatch('dialog');
    await over.watch(['1001'], watchOptions(surface()));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    expect(over.at('1001', 'dialog')?.attempts).toBe(1);
  });

  it('counts as steady after a minute, or after the wait it had reached when that is longer', () => {
    expect(wasSteady(59_999, 0)).toBe(false);
    expect(wasSteady(60_000, 0)).toBe(true);
    expect(wasSteady(60_000, 5)).toBe(true);
    expect(wasSteady(127_999, 7)).toBe(false);
    expect(wasSteady(128_000, 7)).toBe(true);
    expect(wasSteady(RETRY_MAX_MS, 40)).toBe(true);
  });

  it.each([123, null, {}])('ends and asks again when a transport gives a reason that is no text (%j)', async (reason) => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'active');
    seen.onState.mockClear();
    const detail = { reason } as unknown as { reason: string };
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', detail);
    expect(seen.onState).toHaveBeenCalledExactlyOnceWith('terminated', detail, address('1001'));
    expect(over.at('1001', 'dialog')?.state).toBe('terminated');
    await tick(600_000);
    expect(transport.subscriptions.made.length).toBeGreaterThan(1);
  });

  it.each(['rejected', 'noresource', 'invariant', 'NoResource'])('is refused for good when the platform ends it as %s', async (reason) => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001', '1002'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'active');
    seen.onState.mockClear();
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason, retryAfter: 5 });
    expect(seen.onState).toHaveBeenCalledExactlyOnceWith('refused', { reason, retryAfter: 5 }, address('1001'));
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'refused', detail: { reason, retryAfter: 5 } });
    expect(over.count).toBe(1);
    await tick(600_000);
    expect(transport.subscriptions.made).toHaveLength(2);
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.made).toHaveLength(3);
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'pending', detail: undefined, attempts: 0 });
  });

  it.each(['deactivated', 'timeout', 'probation', 'giveup', 'somethingelse'])('is asked for again when the platform ends it as %s', async (reason) => {
    expect(isFinalReason(reason)).toBe(false);
    expect(isFinalReason(undefined)).toBe(false);
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason });
    expect(over.at('1001', 'dialog')?.state).toBe('terminated');
    await tick(2_000);
    expect(transport.subscriptions.made).toHaveLength(2);
  });

  it.each([[403], [404]])('is refused for good after a %i, and asked for again no more', async (status) => {
    expect(isFinalRefusal(status)).toBe(true);
    expect(isFinalRefusal(401)).toBe(false);
    expect(isFinalRefusal(undefined)).toBe(false);
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001', '1002'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'refused', status, retryAfter: 5 });
    expect(seen.onState).toHaveBeenLastCalledWith('refused', { reason: 'refused', status, retryAfter: 5 }, address('1001'));
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'refused', detail: { reason: 'refused', status, retryAfter: 5 }, attempts: 0 });
    expect(over.count).toBe(1);
    await tick(600_000);
    expect(transport.subscriptions.made).toHaveLength(2);
    expect(seen.onState).toHaveBeenCalledOnce();
    expect(over.all('dialog').map((watch) => watch.state)).toEqual(['refused', 'pending']);
  });

  it('bounds finally-refused records per event package and keeps re-arming working', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport, { maxSubscriptions: 3 });
    const seen = surface();
    const users = ['1001', '1002', '1003', '1004', '1005', '1006'];
    for (const user of users) {
      await expect(over.watch([user], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
      transport.subscriptions.state(address(user), 'dialog', 'terminated', { status: 404 });
    }
    expect(over.count).toBe(0);
    expect(seen.onState.mock.calls.filter(([state]) => state === 'refused')).toHaveLength(users.length);
    // The cap keeps the three newest refused records and drops the oldest three.
    expect(over.all('dialog').map((watch) => watch.address)).toEqual(['1004', '1005', '1006'].map(address));
    expect(over.at('1001', 'dialog')).toBeUndefined();
    expect(over.at('1004', 'dialog')).toMatchObject({ state: 'refused', detail: { status: 404 } });

    // Refused records of another event package are bounded on their own.
    for (const user of ['2001', '2002', '2003', '2004']) {
      await expect(over.watch([user], { ...watchOptions(seen), event: 'presence' })).resolves.toEqual({ status: 'ok' });
      transport.subscriptions.state(address(user), 'presence', 'terminated', { status: 403 });
    }
    expect(over.all('presence').map((watch) => watch.address)).toEqual(['2002', '2003', '2004'].map(address));
    expect(over.all('dialog')).toHaveLength(3);

    // An evicted address is fresh again and asks the transport anew.
    const beforeEvicted = transport.subscriptions.made.length;
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'pending', detail: undefined });
    expect(transport.subscriptions.made).toHaveLength(beforeEvicted + 1);

    // A retained refused record is re-armed in place, as before.
    const beforeRetained = transport.subscriptions.made.length;
    await expect(over.watch(['1004'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(over.at('1004', 'dialog')).toMatchObject({ state: 'pending', detail: undefined });
    expect(transport.subscriptions.made).toHaveLength(beforeRetained + 1);

    await expect(over.unwatch('dialog')).resolves.toEqual({ status: 'ok' });
    expect(over.all('dialog')).toEqual([]);
    expect(over.all('presence')).toHaveLength(3);
  });

  it('evicts the longest-refused record, not the oldest watch', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport, { maxSubscriptions: 2 });
    const seen = surface();
    await over.watch(['1001', '1002'], watchOptions(seen));
    // 1002 is refused first, then 1003 is watched and refused, and only then
    // is the long-lived 1001 refused. The longest-refused (1002) gives way,
    // not the oldest watch (1001).
    transport.subscriptions.state(address('1002'), 'dialog', 'terminated', { status: 404 });
    await over.watch(['1003'], watchOptions(seen));
    transport.subscriptions.state(address('1003'), 'dialog', 'terminated', { status: 404 });
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { status: 404 });
    expect(over.all('dialog').map((watch) => watch.address)).toEqual([address('1001'), address('1003')]);
    expect(over.count).toBe(0);
    expect(seen.onState).toHaveBeenLastCalledWith('refused', { status: 404 }, address('1001'));
  });

  it('is asked for again no more once the application stopped watching', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001', '1002'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    transport.subscriptions.state(address('1002'), 'dialog', 'terminated', { status: 503 });
    await expect(over.unwatch('dialog', ['1001'])).resolves.toEqual({ status: 'ok' });
    await tick(10_000);
    // The other one was asked for again at its backoff; the unwatched one never is.
    expect(transport.subscriptions.made.filter((each) => each.target === address('1001'))).toHaveLength(1);
    expect(transport.subscriptions.made.filter((each) => each.target === address('1002'))).toHaveLength(2);
    expect(over.all('dialog').map((watch) => watch.address)).toEqual([address('1002')]);
    expect(seen.onState.mock.calls.map(([state]) => state)).toEqual(['terminated', 'terminated', 'pending']);
    await expect(over.unwatch('dialog')).resolves.toEqual({ status: 'ok' });
    expect(vi.getTimerCount()).toBe(0);

    await expect(over.unwatch('dialog', ['nobody', '1001', 'elsewhere@elsewhere.invalid', ''])).resolves.toEqual({ status: 'ok' });
    await expect(over.unwatch('dialog')).resolves.toEqual({ status: 'ok' });
    // A subscription that ended is final already, and is not closed again; the one made again is.
    expect(transport.subscriptions.made.map((each) => each.closed)).toEqual([0, 0, 1]);
    expect(over.all('dialog')).toEqual([]);
    expect(over.count).toBe(0);
  });

  it('is asked for again later still when the transport cannot take the retry, and kept pending by a late active', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    // The retry is refused by the transport: said at debug, and tried again at the next backoff.
    transport.subscriptions.subscribeError = new InvalidStateError('Transport has been destroyed.');
    await tick(2_000);
    expect(over.at('1001', 'dialog')?.state).toBe('terminated');
    expect(seen.onState).toHaveBeenCalledOnce();
    transport.subscriptions.subscribeError = undefined;
    await tick(4_000);
    expect(transport.subscriptions.made).toHaveLength(2);
    expect(over.at('1001', 'dialog')?.state).toBe('pending');

    // A transport that loses its subscriptions altogether is no reason to stop asking in time.
    const seam = transport.subscriptions;
    transport.subscriptions = undefined as unknown as FakeSubscriptions;
    seam.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    // It has not been active since: the wait goes on doubling.
    await tick(8_000);
    expect(over.at('1001', 'dialog')).toMatchObject({ state: 'terminated', attempts: 4 });
    expect(vi.getTimerCount()).toBe(1);
    transport.subscriptions = seam;
    await tick(16_000);
    expect(seam.made).toHaveLength(3);

    // Active again after it ended: the retry that was due is called off.
    seam.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    seam.state(address('1001'), 'dialog', 'active');
    expect(over.at('1001', 'dialog')?.state).toBe('active');
    await tick(600_000);
    expect(seam.made).toHaveLength(3);
  });

  it('doubles its wait while the transport cannot take it, up to five minutes', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.watch(['1001'], watchOptions(surface()));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    const asked: number[] = [];
    transport.subscriptions.subscribe = () => {
      asked.push(Date.now());
      throw new InvalidStateError('No connection.');
    };
    const started = Date.now();
    await tick(1_800_000);
    const waits = asked.map((at, index) => at - (asked[index - 1] ?? started));
    expect(waits.slice(0, 10)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, RETRY_MAX_MS, RETRY_MAX_MS]);
    expect(over.at('1001', 'dialog')?.attempts).toBe(asked.length + 1);
  });

  it('is refused for good when the device has moved to another domain, and gives way to a new watch of the target', async () => {
    const transport = new PresenceTransport();
    let own = OWN;
    const over = new SubscriptionManager(transport, { ownAddress: () => own });
    const seen = surface();
    await over.watch(['1001', '1002'], watchOptions(seen));
    own = 'sip:bob@other.vml.voice.tel';
    for (const target of ['1001', '1002']) {
      transport.subscriptions.state(address(target), 'dialog', 'terminated', { reason: 'identity' });
    }
    transport.subscriptions.subscribeError = new InvalidArgumentError('Another domain.');
    await tick(2_000);
    expect(over.all('dialog')[0]).toMatchObject({ target: '1001', state: 'refused', detail: { reason: 'target' } });
    expect(seen.onState).toHaveBeenLastCalledWith('refused', { reason: 'target' }, address('1002'));
    expect(vi.getTimerCount()).toBe(0);

    transport.subscriptions.subscribeError = undefined;
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    // The other target is left as it is.
    expect(over.all('dialog').map((watch) => [watch.address, watch.state])).toEqual([
      [address('1002'), 'refused'], ['sip:1001@other.vml.voice.tel', 'pending'],
    ]);
    over.release();
  });

  it('lets go of a terminated watch when its target is re-watched in another domain before the retry', async () => {
    const transport = new PresenceTransport();
    let own = OWN;
    const over = new SubscriptionManager(transport, { ownAddress: () => own });
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    own = 'sip:bob@other.vml.voice.tel';
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'identity' });
    expect(over.all('dialog')[0]).toMatchObject({ address: address('1001'), state: 'terminated' });
    expect(vi.getTimerCount()).toBe(1);

    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(over.all('dialog').map((watch) => [watch.address, watch.state])).toEqual([
      ['sip:1001@other.vml.voice.tel', 'pending'],
    ]);
    expect(vi.getTimerCount()).toBe(0);

    transport.subscriptions.state('sip:1001@other.vml.voice.tel', 'dialog', 'active');
    await tick(2_100);
    expect(over.all('dialog').map((watch) => [watch.address, watch.state])).toEqual([
      ['sip:1001@other.vml.voice.tel', 'active'],
    ]);
    expect(seen.onState).not.toHaveBeenCalledWith('refused', expect.anything(), address('1001'));

    await expect(over.unwatch('dialog', ['1001'])).resolves.toEqual({ status: 'ok' });
    expect(over.all('dialog')).toEqual([]);
    over.release();
  });

  it('replaces waiting watches from the previous domain without counting them twice at the cap', async () => {
    const transport = new PresenceTransport();
    let own = OWN;
    const over = new SubscriptionManager(transport, { ownAddress: () => own, log: new Logger('test', 'silent'), maxSubscriptions: 2 });
    const seen = surface();
    await expect(over.watch(['1001', '1002'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    own = 'sip:bob@other.vml.voice.tel';
    for (const target of ['1001', '1002']) {
      transport.subscriptions.state(address(target), 'dialog', 'terminated', { reason: 'identity' });
    }
    await expect(over.watch(['1001', '1002'], watchOptions(seen))).resolves.toEqual({ status: 'ok' });
    expect(over.count).toBe(2);
    expect(over.all('dialog').map((watch) => [watch.address, watch.state])).toEqual([
      ['sip:1001@other.vml.voice.tel', 'pending'],
      ['sip:1002@other.vml.voice.tel', 'pending'],
    ]);
    expect(vi.getTimerCount()).toBe(0);

    // A new target beyond the cap is still refused as a whole, dropping nothing.
    await expect(over.watch(['1003'], watchOptions(seen))).resolves.toMatchObject({ status: 'refused' });
    expect(over.count).toBe(2);
    expect(over.all('dialog')).toHaveLength(2);
    over.release();
  });

  it('is asked for again no more once the device is destroyed', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'terminated', { reason: 'deactivated' });
    over.release();
    over.release();
    await tick(10_000);
    expect(transport.subscriptions.made).toHaveLength(1);
    expect(over.count).toBe(0);
    expect(over.all('dialog')).toEqual([]);
    await expect(over.watch(['1001'], watchOptions(seen))).resolves.toMatchObject({ status: 'failed' });
    await expect(over.publish('application/pidf+xml', '<presence/>')).resolves.toMatchObject({ status: 'failed' });
    await expect(over.unwatch('dialog')).resolves.toEqual({ status: 'ok' });
  });
});

describe('a notification', () => {
  function warned() {
    const transport = new PresenceTransport();
    const log = new Logger('test', 'warn');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const over = manager(transport, { log });
    return { transport, over, warn };
  }

  it('is handed to the surface, and one over 64 KB is dropped with one warning', async () => {
    const { transport, over, warn } = warned();
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.notify(address('1001'), 'dialog', '<dialog-info/>');
    expect(seen.onNotify).toHaveBeenCalledWith({ body: '<dialog-info/>', contentType: DIALOG[0] }, address('1001'));
    expect(warn).not.toHaveBeenCalled();

    transport.subscriptions.notify(address('1001'), 'dialog', 'x'.repeat(64 * 1024));
    expect(seen.onNotify).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    transport.subscriptions.notify(address('1001'), 'dialog', 'x'.repeat(64 * 1024 + 1));
    expect(seen.onNotify).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('over the 64 KB limit');
    expect(over.at('1001', 'dialog')?.state).toBe('pending');
  });

  it('that a surface cannot read changes nothing and is one warning, whatever it throws', async () => {
    const { transport, warn } = warned();
    const seen = surface();
    const applied: string[] = [];
    seen.onNotify.mockImplementation(() => {
      throw new SyntaxError('not XML');
    });
    const over = manager(transport, { log: new Logger('test', 'warn') });
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.notify(address('1001'), 'dialog', '<broken');
    expect(applied).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('could not be read');
    expect(over.at('1001', 'dialog')?.state).toBe('pending');

    seen.onNotify.mockImplementation(() => {
      throw 'a string';
    });
    transport.subscriptions.notify(address('1001'), 'dialog', '<broken');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(over.at('1001', 'dialog')?.state).toBe('pending');
  });

  it('without a body is dropped with a warning', async () => {
    const { transport, over, warn } = warned();
    const seen = surface();
    await over.watch(['1001'], watchOptions(seen));
    const subscription = transport.subscriptions.latest(address('1001'), 'dialog');
    subscription.handlers.onNotify({ body: undefined as unknown as string, contentType: DIALOG[0] });
    expect(seen.onNotify).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('without a body');
  });

  it('does not reach a surface whose state handler throws, and the throw is one warning', async () => {
    const { transport, warn } = warned();
    const seen = surface();
    seen.onState.mockImplementation(() => {
      throw new Error('a surface with a bug');
    });
    const over = manager(transport, { log: new Logger('test', 'warn') });
    await over.watch(['1001'], watchOptions(seen));
    transport.subscriptions.state(address('1001'), 'dialog', 'active');
    expect(over.at('1001', 'dialog')?.state).toBe('active');
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('state handler');
  });
});

describe('publishing', () => {
  it('publishes the document for the device, changes it, and removes it', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    expect(over.published).toBeUndefined();
    await expect(over.publish('application/pidf+xml', '<presence>open</presence>')).resolves.toEqual({ status: 'ok' });
    expect(over.published).toBe('<presence>open</presence>');
    expect(transport.subscriptions.publications).toHaveLength(1);
    expect(transport.subscriptions.publications[0].request).toEqual({ event: 'presence', contentType: 'application/pidf+xml', body: '<presence>open</presence>' });

    await expect(over.publish('application/pidf+xml', '<presence>away</presence>')).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.publications).toHaveLength(1);
    expect(transport.subscriptions.publications[0].updates).toEqual(['<presence>away</presence>']);
    expect(over.published).toBe('<presence>away</presence>');

    await expect(over.unpublish()).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.publications[0].closed).toBe(1);
    expect(over.published).toBeUndefined();
    await expect(over.unpublish()).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.publications[0].closed).toBe(1);

    await expect(over.publish('application/pidf+xml', '<presence>open</presence>', 300)).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.publications[1].request).toEqual({ event: 'presence', contentType: 'application/pidf+xml', body: '<presence>open</presence>', expires: 300 });
  });

  it('is one, whatever is asked for before the platform answered', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    const answers: Array<() => void> = [];
    const seam = transport.subscriptions;
    const publish = seam.publish.bind(seam);
    seam.publish = async (request) => {
      await new Promise<void>((resolve) => {
        answers.push(resolve);
      });
      return publish(request);
    };
    const type = 'application/pidf+xml';
    const first = over.publish(type, '<one/>');
    const second = over.publish(type, '<two/>');
    await tick();
    expect(answers).toHaveLength(1);
    answers[0]();
    await expect(Promise.all([first, second])).resolves.toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(seam.publications.map(({ updates }) => updates)).toEqual([['<two/>']]);
    expect(over.published).toBe('<two/>');
    await over.unpublish();

    // Removed while it is being made.
    const third = over.publish(type, '<three/>');
    const removed = over.unpublish();
    await tick();
    answers[1]();
    await expect(Promise.all([third, removed])).resolves.toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(seam.publications.map(({ closed }) => closed)).toEqual([1, 1]);
    expect(over.published).toBeUndefined();

    // Destroyed while it is being made, with another change waiting.
    const fourth = over.publish(type, '<four/>');
    const fifth = over.publish(type, '<five/>');
    await tick();
    over.release();
    answers[2]();
    await expect(fourth).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('destroyed') });
    await expect(fifth).resolves.toMatchObject({ status: 'failed' });
    expect(seam.publications.map(({ closed }) => closed)).toEqual([1, 1, 1]);
    expect(over.published).toBeUndefined();
  });

  it('needs a content type and a document', async () => {
    const over = manager(new PresenceTransport());
    await expect(over.publish('', '<presence/>')).rejects.toThrow(InvalidArgumentError);
    await expect(over.publish('application/pidf+xml', '')).rejects.toThrow(InvalidArgumentError);
    await expect(over.publish(undefined as unknown as string, '<presence/>')).rejects.toThrow(InvalidArgumentError);
    await expect(over.publish('application/pidf+xml', 5 as unknown as string)).rejects.toThrow(InvalidArgumentError);
  });

  it('is failed with the reason when the transport cannot take it', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    transport.subscriptions.publishError = new InvalidStateError('Transport has been destroyed.');
    await expect(over.publish('application/pidf+xml', '<presence/>')).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('destroyed') });
    expect(over.published).toBeUndefined();

    transport.subscriptions.publishError = undefined;
    await over.publish('application/pidf+xml', '<presence/>');
    const publication = transport.subscriptions.publications[0];
    publication.update = async () => {
      throw new Error('SIP 412');
    };
    publication.close = async () => {
      throw new Error('SIP 503');
    };
    await expect(over.publish('application/pidf+xml', '<next/>')).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('SIP 412') });
    expect(over.published).toBe('<presence/>');
    await expect(over.unpublish()).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('SIP 503') });
    expect(over.published).toBeUndefined();
  });

  it('makes a new publication when the transport let go of the one it had', async () => {
    const transport = new PresenceTransport();
    const over = manager(transport);
    await over.publish('application/pidf+xml', '<presence/>');
    const gone = transport.subscriptions.publications[0];
    gone.update = async () => {
      throw new InvalidStateError('The publication is closed.');
    };
    await expect(over.publish('application/pidf+xml', '<next/>')).resolves.toMatchObject({ status: 'failed' });
    expect(over.published).toBeUndefined();
    await expect(over.publish('application/pidf+xml', '<next/>')).resolves.toEqual({ status: 'ok' });
    expect(transport.subscriptions.publications).toHaveLength(2);
    expect(over.published).toBe('<next/>');
    await over.unpublish();
    expect(transport.subscriptions.publications[1].closed).toBe(1);
    expect(transport.subscriptions.publications[0].closed).toBe(0);
  });

  it('needs no transport capability to be found wanting', async () => {
    const transport = new PresenceTransport();
    transport.capabilities = { subscriptions: true, publish: false };
    const over = manager(transport);
    expect(over.capabilities).toEqual({ subscriptions: true, publish: false });
    await expect(over.publish('application/pidf+xml', '<presence/>')).resolves.toMatchObject({ status: 'unsupported' });
    await expect(over.watch(['1001'], watchOptions(surface()))).resolves.toEqual({ status: 'ok' });
  });
});

describe('the manager itself', () => {
  it('logs at the shared level unless it is given a log, and stops following it when released', async () => {
    const transport = new PresenceTransport();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    Logger.setLevel('warn');
    const following = new SubscriptionManager(transport);
    managers.push(following);
    await following.watch(['1001'], watchOptions(surface()));
    transport.subscriptions.notify(address('1001'), 'dialog', 'x'.repeat(64 * 1024 + 1));
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('[Subscriptions]');
    following.release();
    transport.subscriptions.notify(address('1001'), 'dialog', 'x'.repeat(64 * 1024 + 1));
    expect(warn).toHaveBeenCalledOnce();
    Logger.setLevel('error');
    warn.mockRestore();
  });

  it('takes the cap it is given, and refuses one that is not a count', () => {
    const transport = new PresenceTransport();
    expect(manager(transport, { maxSubscriptions: 0 }).maxSubscriptions).toBe(0);
    expect(manager(transport).maxSubscriptions).toBe(50);
    for (const max of [-1, 1.5, Number.NaN, '10' as unknown as number]) {
      expect(() => manager(transport, { maxSubscriptions: max })).toThrow(InvalidArgumentError);
    }
  });

});
