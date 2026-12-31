// Subscriptions and the publication on the SIP transport, against the real
// sip.js stack and the fake registrar: every request, its challenge, its
// answer, and what the transport makes of each.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SipTransport } from '../../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../../src/sip/sip-transport.js';
import { ErrorCode, InvalidArgumentError, InvalidStateError, voiceMLError } from '../../src/errors.js';
import { Logger } from '../../src/logger.js';
import { SubscriptionManager } from '../../src/subscriptions/manager.js';
import { FakeRegistrar, headerOf, parseDigestHeader, verifyDigest } from '../helpers/fake-registrar.js';
import { tokenExpiringAt } from '../helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.vml.voice.tel:8089/ws';
const DIALOG = ['application/dialog-info+xml'];
const PIDF = 'application/pidf+xml';
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const tokenFor = (identity: string, seconds = 7_200): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, identity);

const transports: SipTransport[] = [];

function makeRig(options: Partial<SipTransportOptions> = {}, token = tokenFor('alice')) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: SERVER,
    domain: DOMAIN,
    reconnectMinMs: 1_000,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...options,
  });
  transports.push(transport);
  transport.updateToken(token);
  const errors: number[] = [];
  transport.on('error', ({ code }) => errors.push(code));
  return { registrar, transport, errors };
}

function handlers() {
  return { onNotify: vi.fn(), onState: vi.fn() };
}

type Seen = ReturnType<typeof handlers>;
const states = (seen: Seen): string[] => seen.onState.mock.calls.map(([state]) => state);

function requests(registrar: FakeRegistrar, method: string) {
  return registrar.received.filter((message) => !message.isResponse && message.method === method);
}

/** The requests of a method that carried credentials. */
function authenticated(registrar: FakeRegistrar, method: string) {
  return requests(registrar, method).filter((message) =>
    headerOf(message, 'authorization') !== undefined || headerOf(message, 'proxy-authorization') !== undefined);
}

/** Holds back the next 200 to a PUBLISH, until it is let go. */
function holdAnswers(registrar: FakeRegistrar): () => void {
  const wire = registrar as unknown as { deliverToClient(message: string, ...origin: unknown[]): void };
  const deliver = wire.deliverToClient.bind(registrar);
  const held: string[] = [];
  wire.deliverToClient = (message, ...origin) => {
    if (held.length === 0 && message.startsWith('SIP/2.0 200') && /^CSeq: \d+ PUBLISH/m.test(message)) {
      held.push(message);
    } else {
      deliver(message, ...origin);
    }
  };
  return () => held.forEach((message) => deliver(message));
}

/** What the client answered a request with, in order. */
function answers(registrar: FakeRegistrar, method: string): number[] {
  return registrar.received.filter((message) => message.isResponse && headerOf(message, 'cseq')?.endsWith(method))
    .map((message) => message.statusCode ?? 0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const transport of transports.splice(0)) {
    transport.destroy();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a subscription', () => {
  it('is asked for with the event package and the accepted types, challenged and answered by a NOTIFY', async () => {
    const token = tokenFor('alice');
    const { registrar, transport, errors } = makeRig({}, token);
    const seen = handlers();
    const subscription = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);

    expect(subscription.target).toBe(`sip:1001@${DOMAIN}`);
    expect(subscription.event).toBe('dialog');
    await tick(10);

    const [first, second] = requests(registrar, 'SUBSCRIBE');
    expect(first).toMatchObject({ method: 'SUBSCRIBE', requestUri: `sip:1001@${DOMAIN}` });
    expect(headerOf(first, 'event')).toBe('dialog');
    expect(headerOf(first, 'accept')).toBe(DIALOG[0]);
    expect(headerOf(first, 'expires')).toBe('3600');
    expect(headerOf(first, 'authorization')).toBeUndefined();
    expect(second).toBeDefined();
    const digest = parseDigestHeader(headerOf(second, 'authorization') ?? '');
    expect(digest.username).toBe('alice');
    expect(verifyDigest(digest, 'SUBSCRIBE', token)).toBe(true);
    expect(registrar.subscriptions.size).toBe(1);
    expect(registrar.lastSubscriptionMade?.target).toBe(`1001@${DOMAIN}`);
    expect(answers(registrar, 'NOTIFY')).toEqual([200]);

    expect(states(seen)).toEqual(['active']);
    expect(seen.onNotify).toHaveBeenCalledWith({ body: expect.stringContaining('<dialog-info'), contentType: DIALOG[0], initial: true });
    expect(errors).toEqual([]);
    expect(registrar.connectCount).toBe(1);
    expect(requests(registrar, 'REGISTER')).toHaveLength(0);
  });

  it('is challenged as the platform asks, with the device\'s token as its password, and lists every type it reads', async () => {
    const token = tokenFor('alice');
    const { registrar, transport } = makeRig({}, token);
    registrar.script.eventChallenge = 407;
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1002', event: 'presence', accept: [PIDF, 'application/pidf-diff+xml'] }, seen);
    await tick(10);

    const [challenge, answer] = requests(registrar, 'SUBSCRIBE');
    expect(headerOf(challenge, 'proxy-authorization')).toBeUndefined();
    const digest = parseDigestHeader(headerOf(answer, 'proxy-authorization') ?? '');
    expect(verifyDigest(digest, 'SUBSCRIBE', token)).toBe(true);
    expect(headerOf(answer, 'accept')).toBe(`${PIDF}, application/pidf-diff+xml`);
    expect(states(seen)).toEqual(['active']);
    expect(seen.onNotify).toHaveBeenCalledWith({ body: expect.stringContaining('<presence'), contentType: PIDF, initial: true });
  });

  it('needs no challenge where the platform asks none', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.challengeEvents = false;
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'message-summary', accept: ['application/simple-message-summary'] }, seen);
    await tick(10);
    expect(requests(registrar, 'SUBSCRIBE')).toHaveLength(1);
    expect(states(seen)).toEqual(['active']);
    expect(seen.onNotify).toHaveBeenLastCalledWith({ body: expect.stringContaining('Messages-Waiting'), contentType: 'application/simple-message-summary', initial: true });
  });

  it('takes a full address in the device\'s own domain, and refuses what is not one', async () => {
    const { registrar, transport } = makeRig();
    const viaAddress = transport.subscriptions.subscribe({ target: `SIP:1001@${DOMAIN.toUpperCase()}`, event: 'dialog', accept: DIALOG }, handlers());
    expect(viaAddress.target).toBe(`sip:1001@${DOMAIN}`);
    expect(() => transport.subscriptions.subscribe({ target: '1001@elsewhere.invalid', event: 'dialog', accept: DIALOG }, handlers()))
      .toThrow(InvalidArgumentError);
    for (const target of ['1001\r\nEvil: 1', '1001;tag=x', '1001@', '@' + DOMAIN, '', 'a b', 'sip:1001@' + DOMAIN + ':5060', 'x@y@' + DOMAIN]) {
      expect(() => transport.subscriptions.subscribe({ target, event: 'dialog', accept: DIALOG }, handlers())).toThrow(InvalidArgumentError);
    }
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'other' as 'dialog', accept: DIALOG }, handlers()))
      .toThrow(InvalidArgumentError);
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: ['text/plain\r\nX: y'] }, handlers()))
      .toThrow(InvalidArgumentError);
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: ['text/plain', ''] }, handlers()))
      .toThrow(InvalidArgumentError);
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG, expires: 0 }, handlers()))
      .toThrow(InvalidArgumentError);
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG, expires: 2_147_484 }, handlers()))
      .toThrow(InvalidArgumentError);
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, {} as never))
      .toThrow(InvalidArgumentError);
    await expect(viaAddress.close()).resolves.toBeUndefined();
    await tick(10);

    const later = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG, expires: 600 }, handlers());
    await tick(10);
    await expect(later.close()).resolves.toBeUndefined();
    const answer = authenticated(registrar, 'SUBSCRIBE')[0];
    expect(headerOf(answer, 'expires')).toBe('600');
  });

  it('is closed with an un-subscribe in the dialog, and a stale object says nothing more', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    const subscription = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenLastCalledWith('active');

    await subscription.close();
    const unwatch = authenticated(registrar, 'SUBSCRIBE').at(-1)!;
    expect(headerOf(unwatch, 'expires')).toBe('0');
    expect(headerOf(unwatch, 'event')).toBe('dialog');
    expect(headerOf(unwatch, 'call-id')).toBe(headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id'));
    expect(/;tag=/i.test(headerOf(unwatch, 'to') ?? '')).toBe(true);
    // The terminating NOTIFY the un-subscribe is answered with is not news.
    await tick(10);
    expect(seen.onState).toHaveBeenCalledTimes(1);
    expect(seen.onNotify).toHaveBeenCalledTimes(1);

    seen.onState.mockClear();
    seen.onNotify.mockClear();
    // Whatever comes for the dialog now is turned away, and not a word is said.
    registrar.sendNotify({ callId: headerOf(unwatch, 'call-id') ?? '', body: '<later/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY').at(-1)).toBe(481);
    expect(seen.onState).not.toHaveBeenCalled();
    expect(seen.onNotify).not.toHaveBeenCalled();
    await subscription.close();
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
    // No refresh is sent for it any more.
    await tick(4_000_000);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
  });

  it('is told pending while the notifier has not decided, and then active', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'presence', accept: [PIDF] }, seen);
    registrar.script.subscribeState = 'pending';
    await tick(10);
    expect(states(seen)).toEqual(['pending']);
    registrar.script.subscribeState = 'active';
    registrar.sendNotify({ body: '<presence/>' });
    await tick(10);
    expect(states(seen)).toEqual(['pending', 'active']);
    expect(seen.onNotify).toHaveBeenLastCalledWith({ body: '<presence/>', contentType: PIDF });
  });

  it('closes without a word while it still waits for its connection, or its first NOTIFY', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.connectGate = new Promise<void>(() => undefined);
    const seen = handlers();
    const waiting = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await waiting.close();
    registrar.script.connectGate = undefined;
    await tick(5_000);
    expect(requests(registrar, 'SUBSCRIBE')).toHaveLength(0);
    expect(seen.onState).not.toHaveBeenCalled();

    registrar.script.subscribeNotify = false;
    const subscribing = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, handlers());
    await tick(10);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    await subscribing.close();
    const callId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '';
    expect(registrar.subscriptions.has(callId)).toBe(true);
    await tick(40_000);
    expect(seen.onState).not.toHaveBeenCalled();
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
  });
});

describe('a subscription the platform refuses', () => {
  it('ends with the status and the wait the platform named, and is not asked for again', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeReject = { status: 503, reason: 'Service Unavailable', retryAfter: 30 };
    const seen = handlers();
    const subscription = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenCalledOnce();
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'refused', status: 503, retryAfter: 30 });
    await tick(300_000);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    await expect(subscription.close()).resolves.toBeUndefined();
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
  });

  it.each([[403], [404], [489], [423]])('ends with the status alone when it names no wait (SIP %i)', async (status) => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeReject = { status, reason: 'No' };
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'refused', status });
  });

  it('is asked for again, once, with the lifetime a 423 names', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeTooBrief = '1200';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG, expires: 600 }, seen);
    await tick(10);
    const asked = authenticated(registrar, 'SUBSCRIBE').map((message) => headerOf(message, 'expires'));
    expect(asked).toEqual(['600', '1200']);
    expect(states(seen)).toEqual(['active']);
    // The refresh asks for the lifetime that was granted, not the first one.
    registrar.script.subscribeExpires = '3600';
    await tick(1_200 * 900 - 100);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
    await tick(200);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(3);
    const refresh = authenticated(registrar, 'SUBSCRIBE').at(-1)!;
    expect(headerOf(refresh, 'expires')).toBe('1200');
    expect(states(seen)).toEqual(['active', 'active']);
  });

  it('ends with 423 when the lifetime it names is no good, or is refused a second time', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeTooBrief = '600';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG, expires: 600 }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'refused', status: 423 });
    seen.onState.mockClear();

    registrar.script.subscribeAlwaysTooBrief = '900';
    transport.subscriptions.subscribe({ target: '1002', event: 'dialog', accept: DIALOG, expires: 600 }, seen);
    await tick(10);
    expect(authenticated(registrar, 'SUBSCRIBE').map((message) => headerOf(message, 'expires'))).toEqual(['600', '600', '900']);
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'refused', status: 423 });
  });

  it('ends with the status of a redirection', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeReject = { status: 301, reason: 'Moved Permanently' };
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'refused', status: 301 });
  });

  it('ends when no NOTIFY comes to make it, and the request is not left waiting', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeNotify = false;
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(31_000);
    expect(seen.onState).not.toHaveBeenCalled();
    await tick(1_000);
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'timeout' });
    await tick(10);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('ends as it is made by a NOTIFY that is already terminated', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeState = 'terminated';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenCalledOnce();
    expect(seen.onState).toHaveBeenCalledWith('terminated', {});
    expect(answers(registrar, 'NOTIFY')).toEqual([200]);
  });
});

describe('a subscription the notifier ends', () => {
  it.each([
    ['deactivated', undefined, { reason: 'deactivated' }],
    ['timeout', undefined, { reason: 'timeout' }],
    ['probation', 45, { reason: 'probation', retryAfter: 45 }],
    ['noresource', undefined, { reason: 'noresource' }],
  ])('ends with the reason of a terminating NOTIFY (%s), its last document handed over first', async (reason, retryAfter, detail) => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    const order: string[] = [];
    seen.onNotify.mockImplementation(() => order.push('notify'));
    seen.onState.mockImplementation((state) => order.push(state));
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const callId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '';
    order.length = 0;
    seen.onState.mockClear();
    registrar.terminateSubscription(callId, reason, retryAfter);
    await tick(10);
    expect(order).toEqual(['notify', 'terminated']);
    expect(seen.onState).toHaveBeenCalledWith('terminated', detail);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200]);
    // Final for the object: no refresh goes out for it, and nothing more is said.
    await tick(4_000_000);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    expect(seen.onState).toHaveBeenCalledOnce();
  });

  it('expires when it was not refreshed in time', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    registrar.expireSubscriptions();
    await tick(10);
    expect(states(seen)).toEqual(['active', 'terminated']);
    expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'timeout' });
  });
});

describe('a subscription kept alive', () => {
  it('is refreshed before the granted lifetime is over, and the refresh is answered by a NOTIFY', async () => {
    const token = tokenFor('alice');
    const { registrar, transport } = makeRig({}, token);
    registrar.script.subscribeExpires = '60';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const first = requests(registrar, 'SUBSCRIBE')[0];
    await tick(53_900);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    await tick(100);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
    const refresh = authenticated(registrar, 'SUBSCRIBE')[1];
    expect(headerOf(refresh, 'expires')).toBe('60');
    expect(headerOf(refresh, 'event')).toBe('dialog');
    expect(headerOf(refresh, 'call-id')).toBe(headerOf(first, 'call-id'));
    expect(/;tag=/i.test(headerOf(refresh, 'to') ?? '')).toBe(true);
    expect(verifyDigest(parseDigestHeader(headerOf(refresh, 'authorization') ?? ''), 'SUBSCRIBE', token)).toBe(true);
    expect(states(seen)).toEqual(['active', 'active']);
    expect(seen.onNotify).toHaveBeenCalledTimes(2);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200]);
  });

  it.each([[403], [486], [503]])('ends with the status when its refresh is refused (SIP %i)', async (status) => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeExpires = '60';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    registrar.script.refreshReject = { status, reason: 'No' };
    await tick(54_000);
    expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'refused', status });
    await tick(200_000);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
  });

  it.each([[404], [481], [604]])('ends with the status sip.js ends a dialog on, not as a timeout (SIP %i)', async (status) => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeExpires = '60';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    registrar.script.refreshReject = { status, reason: 'Gone' };
    await tick(54_000);
    expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'refused', status });
    await tick(60_000);
    expect(seen.onState).toHaveBeenCalledTimes(2);
  });

  it('ends when its refresh is answered but no NOTIFY follows', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeExpires = '60';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    registrar.script.subscribeNotify = false;
    await tick(54_000);
    expect(seen.onState).toHaveBeenCalledTimes(1);
    await tick(31_000);
    expect(seen.onState).toHaveBeenCalledTimes(1);
    await tick(1_000);
    expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'timeout' });
  });

  it('lets a refresh that is refused without ending the dialog be the last word, and refreshes no more', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeExpires = '60';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await expect(transport.subscriptions.subscribe({ target: '1002', event: 'dialog', accept: DIALOG }, handlers()).close()).resolves.toBeUndefined();
    await tick(10);
    // Only the keep-alive of the connection and the first subscription's refresh remain.
    expect(vi.getTimerCount()).toBe(2);
  });
});

describe('NOTIFY requests out of order or twice', () => {
  it('are turned away with 500, and the next in order is delivered', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const callId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '';
    expect(registrar.subscriptions.get(callId)?.cseq).toBe(1);

    registrar.sendNotify({ callId, cseq: 2, body: '<second/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200]);
    // The same again, and one that went before: turned away by the dialog's sequence guard.
    registrar.sendNotify({ callId, cseq: 2, body: '<again/>' });
    registrar.sendNotify({ callId, cseq: 1, body: '<early/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200, 500, 500]);
    expect(seen.onNotify).toHaveBeenCalledTimes(2);

    registrar.sendNotify({ callId, body: '<next/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200, 500, 500, 200]);
    expect(seen.onNotify).toHaveBeenLastCalledWith({ body: '<next/>', contentType: DIALOG[0] });
    expect(states(seen)).toEqual(['active', 'active', 'active']);
  });

  it('are delivered again when the first one is repeated, as sip.js counts the dialog\'s sequence from its second request', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const callId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '';
    registrar.sendNotify({ callId, cseq: 1, body: '<first again/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200]);
    // A surface reads the version in the document and applies nothing older or the same.
    expect(seen.onNotify).toHaveBeenLastCalledWith({ body: '<first again/>', contentType: DIALOG[0] });
  });

  it('are turned away with 489 when they are for another event package', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const callId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '';
    registrar.sendNotify({ callId, event: 'presence', contentType: PIDF });
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 489]);
    expect(seen.onNotify).toHaveBeenCalledTimes(1);
  });
});

describe('a subscription across the connection', () => {
  it('is made again on the new socket after a drop, and the dialog of the old one is turned away', async () => {
    const { registrar, transport, errors } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const oldCallId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id');
    seen.onState.mockClear();
    seen.onNotify.mockClear();

    registrar.dropConnection();
    await tick(10);
    expect(seen.onState).not.toHaveBeenCalled();
    expect(registrar.connectCount).toBe(1);
    await tick(1_100);
    expect(registrar.connectCount).toBe(2);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
    const again = requests(registrar, 'SUBSCRIBE')[2];
    expect(headerOf(again, 'call-id')).not.toBe(oldCallId);
    expect(headerOf(again, 'event')).toBe('dialog');
    expect(states(seen)).toEqual(['active']);
    expect(seen.onNotify).toHaveBeenCalledTimes(1);

    // A notifier that still has the old dialog sends on it: the client has none.
    registrar.sendNotify({ callId: oldCallId ?? '', body: '<old/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY').at(-1)).toBe(481);
    expect(seen.onNotify).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([31005]);
  });

  it('keeps the socket wanted while the device is not registered, and gets it back after a drop', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(requests(registrar, 'REGISTER')).toHaveLength(0);
    registrar.dropConnection();
    await tick(5_000);
    expect(registrar.connectCount).toBe(2);
    expect(requests(registrar, 'REGISTER')).toHaveLength(0);
    expect(states(seen)).toEqual(['active', 'active']);
  });

  it('is made again when the token is updated, and challenged with the new one', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const oldCallId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id');
    const next = tokenFor('alice', 7_300);
    seen.onState.mockClear();

    transport.updateToken(next);
    await tick(10);
    const subscribed = authenticated(registrar, 'SUBSCRIBE');
    expect(subscribed).toHaveLength(3);
    // The old dialog is unsubscribed, on the old dialog, with the token in force now.
    const unwatch = subscribed[1];
    expect(headerOf(unwatch, 'expires')).toBe('0');
    expect(headerOf(unwatch, 'call-id')).toBe(oldCallId);
    expect(verifyDigest(parseDigestHeader(headerOf(unwatch, 'authorization') ?? ''), 'SUBSCRIBE', next)).toBe(true);
    // And the subscription is made again as a new dialog.
    const again = subscribed[2];
    expect(headerOf(again, 'call-id')).not.toBe(oldCallId);
    expect(headerOf(again, 'expires')).toBe('3600');
    expect(verifyDigest(parseDigestHeader(headerOf(again, 'authorization') ?? ''), 'SUBSCRIBE', next)).toBe(true);
    expect(states(seen)).toEqual(['active']);
    expect(registrar.subscriptions.size).toBe(1);
    expect(requests(registrar, 'REGISTER')).toHaveLength(0);
  });

  it('is dropped and made again without messages while the page is cached, and comes back when it is shown', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    seen.onState.mockClear();
    const before = registrar.received.length;
    // The socket's own close is still on its way when the page is cached.
    let closeIt!: () => void;
    registrar.script.disconnectBarrier = new Promise<void>((resolve) => {
      closeIt = resolve;
    });

    transport.suspend();
    await tick(10);
    // Nothing can be unsubscribed on a closing socket, and no timer of the subscription is left:
    // were the socket's close never to land, nothing more would be sent or said for the dialog.
    expect(registrar.received.length).toBe(before);
    expect(seen.onState).not.toHaveBeenCalled();
    await tick(4_000_000);
    expect(registrar.received.length).toBe(before);
    expect(seen.onState).not.toHaveBeenCalled();
    closeIt();

    const subscribed = transport.subscriptions.subscribe({ target: '1002', event: 'dialog', accept: DIALOG }, handlers());
    await tick(60_000);
    expect(registrar.received.length).toBe(before);
    expect(transport.resume()).toBe(false);
    await tick(5_000);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(3);
    expect(states(seen)).toEqual(['active']);
    await expect(subscribed.close()).resolves.toBeUndefined();
  });

  it('ends when the device takes another identity, and its dialog is unsubscribed with the old credentials', async () => {
    const token = tokenFor('alice');
    const { registrar, transport } = makeRig({}, token);
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const oldCallId = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id');

    transport.updateToken(tokenFor('bob'));
    await tick(10);
    expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'identity' });
    const unwatch = authenticated(registrar, 'SUBSCRIBE').at(-1)!;
    expect(headerOf(unwatch, 'expires')).toBe('0');
    expect(headerOf(unwatch, 'call-id')).toBe(oldCallId);
    expect(verifyDigest(parseDigestHeader(headerOf(unwatch, 'authorization') ?? ''), 'SUBSCRIBE', token)).toBe(true);
    expect(registrar.subscriptions.size).toBe(0);
    expect(seen.onState).toHaveBeenCalledTimes(2);
  });

  it('is released with the transport: unsubscribed, unheard, and with no timer left', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    const subscription = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    seen.onState.mockClear();
    seen.onNotify.mockClear();

    transport.destroy();
    await tick(10);
    const unwatch = authenticated(registrar, 'SUBSCRIBE').at(-1)!;
    expect(headerOf(unwatch, 'expires')).toBe('0');
    expect(registrar.subscriptions.size).toBe(0);
    expect(seen.onState).not.toHaveBeenCalled();
    expect(seen.onNotify).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await expect(subscription.close()).resolves.toBeUndefined();
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, handlers())).toThrow(InvalidStateError);
  });

  it('is not unsubscribed when the page is closing on a socket kept for push wake-ups', async () => {
    const { registrar, transport } = makeRig({ push: { getRegistration: () => ({ provider: 'apns', token: 'voip_token', param: 'com.example.app' }) } });
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    const subscribed = authenticated(registrar, 'SUBSCRIBE').length;

    transport.destroy({ pageClosing: true });
    await tick(10);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(subscribed);
    expect(registrar.subscriptions.size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('whose handler throws keeps the transport working', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    seen.onNotify.mockImplementation(() => {
      throw new Error('a surface with a bug');
    });
    seen.onState.mockImplementation(() => {
      throw new Error('a surface with a bug');
    });
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200]);
    registrar.sendNotify({ body: '<next/>' });
    await tick(10);
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200]);
    registrar.terminateSubscription(headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '');
    await tick(10);
    expect(seen.onState).toHaveBeenCalledTimes(3);
    expect(registrar.received.filter((message) => message.isResponse && message.statusCode === 500)).toHaveLength(0);
  });
});

describe('a publication', () => {
  const body = (status: string): string =>
    `<?xml version="1.0"?><presence xmlns="urn:ietf:params:xml:ns:pidf" entity="sip:alice@${DOMAIN}"><tuple id="t"><status><basic>${status}</basic></status></tuple></presence>`;
  const publish = (transport: SipTransport, expires?: number) =>
    transport.subscriptions.publish(expires === undefined
      ? { event: 'presence', contentType: PIDF, body: body('open') }
      : { event: 'presence', contentType: PIDF, body: body('open'), expires });

  it('is published for the device\'s own address, challenged, and kept by the entity tag and the lifetime the platform grants', async () => {
    const token = tokenFor('alice');
    const { registrar, transport, errors } = makeRig({}, token);
    registrar.script.publishExpires = '1800';
    const publication = await publish(transport);

    const [first, second] = requests(registrar, 'PUBLISH');
    expect(first).toMatchObject({ method: 'PUBLISH', requestUri: `sip:alice@${DOMAIN}` });
    expect(headerOf(first, 'event')).toBe('presence');
    expect(headerOf(first, 'expires')).toBe('3600');
    expect(headerOf(first, 'content-type')).toBe(PIDF);
    expect(headerOf(first, 'from')).toContain(`sip:alice@${DOMAIN}`);
    expect(headerOf(first, 'to')).toContain(`sip:alice@${DOMAIN}`);
    expect(headerOf(first, 'sip-if-match')).toBeUndefined();
    expect(first.body).toBe(body('open'));
    expect(headerOf(second, 'authorization')).toBeDefined();
    expect(verifyDigest(parseDigestHeader(headerOf(second, 'authorization') ?? ''), 'PUBLISH', token)).toBe(true);
    expect(registrar.publications.size).toBe(1);
    expect([...registrar.publications.values()][0]).toMatchObject({ target: `sip:alice@${DOMAIN}`, event: 'presence', body: body('open'), expires: 1_800 });
    expect(errors).toEqual([]);
    await publication.close();
  });

  it('is challenged as the platform asks', async () => {
    const token = tokenFor('alice');
    const { registrar, transport } = makeRig({}, token);
    registrar.script.eventChallenge = 407;
    await publish(transport);
    const [, answer] = requests(registrar, 'PUBLISH');
    expect(verifyDigest(parseDigestHeader(headerOf(answer, 'proxy-authorization') ?? ''), 'PUBLISH', token)).toBe(true);
    expect(registrar.publications.size).toBe(1);
  });

  it('is changed with its entity tag quoted, and removed with a lifetime of zero', async () => {
    const { registrar, transport } = makeRig();
    const publication = await publish(transport);
    await publication.update(body('closed'));
    const change = authenticated(registrar, 'PUBLISH')[1];
    expect(headerOf(change, 'sip-if-match')).toBe('etag-1');
    expect(headerOf(change, 'expires')).toBe('3600');
    expect(change.body).toBe(body('closed'));
    expect([...registrar.publications.values()][0].body).toBe(body('closed'));

    await publication.close();
    const removal = authenticated(registrar, 'PUBLISH')[2];
    expect(headerOf(removal, 'expires')).toBe('0');
    expect(headerOf(removal, 'sip-if-match')).toBe('etag-1');
    expect(headerOf(removal, 'content-type')).toBeUndefined();
    expect(removal.body).toBe('');
    expect(registrar.publications.size).toBe(0);
    await expect(publication.close()).resolves.toBeUndefined();
    await expect(publication.update('x')).rejects.toThrow(InvalidStateError);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    await tick(4_000_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    await tick(10);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('sends changes one after another, each quoting the entity tag the answer before it granted', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishRotatesEtag = true;
    const publication = await publish(transport);
    const changes = Promise.all([publication.update(body('away')), publication.update(body('busy')), publication.update(body('open'))]);
    await changes;
    expect(authenticated(registrar, 'PUBLISH').slice(1).map((message) => headerOf(message, 'sip-if-match'))).toEqual(['etag-1', 'etag-2', 'etag-3']);
    expect([...registrar.publications.keys()]).toEqual(['etag-4']);
    expect(registrar.publishes.at(-1)?.body).toBe(body('open'));
  });

  it('is refreshed at nine tenths of the lifetime granted, with no document', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    await publish(transport);
    await tick(53_900);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(1);
    await tick(200);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);
    const refresh = authenticated(registrar, 'PUBLISH')[1];
    expect(headerOf(refresh, 'sip-if-match')).toBe('etag-1');
    expect(headerOf(refresh, 'expires')).toBe('60');
    expect(refresh.body).toBe('');
    expect(registrar.publications.size).toBe(1);
  });

  it('is published afresh, once, when the platform no longer knows its entity tag', async () => {
    const { registrar, transport } = makeRig();
    const publication = await publish(transport);
    registrar.expirePublications();
    await publication.update(body('away'));
    const [, change, fresh] = authenticated(registrar, 'PUBLISH');
    expect(headerOf(change, 'sip-if-match')).toBe('etag-1');
    expect(headerOf(fresh, 'sip-if-match')).toBeUndefined();
    expect(fresh.body).toBe(body('away'));
    expect([...registrar.publications.keys()]).toEqual(['etag-2']);
    // The next change quotes the entity tag the fresh publication was granted.
    await publication.update(body('open'));
    expect(headerOf(authenticated(registrar, 'PUBLISH')[3], 'sip-if-match')).toBe('etag-2');
  });

  it('is given up with the status when the fresh publication is not known either', async () => {
    const { registrar, transport } = makeRig();
    const publication = await publish(transport);
    registrar.expirePublications();
    registrar.script.publishReject = { status: 412, reason: 'Conditional Request Failed' };
    await expect(publication.update(body('away'))).rejects.toThrow(/SIP 412/);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    expect(registrar.publications.size).toBe(0);
    // A later change still finds the platform refusing, and is told so.
    await expect(publication.update(body('open'))).rejects.toThrow(/SIP 412/);
  });

  it('asks once for the lifetime a 423 names, and is refused with it when that is too brief too', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishTooBrief = '120';
    await publish(transport, 60);
    expect(authenticated(registrar, 'PUBLISH').map((message) => headerOf(message, 'expires'))).toEqual(['60', '120']);
    expect([...registrar.publications.values()][0].expires).toBe(120);

    registrar.script.publishTooBrief = '600';
    registrar.script.publishReject = { status: 423, reason: 'Interval Too Brief' };
    await expect(publish(transport, 120)).rejects.toThrow(/SIP 423/);
    expect(authenticated(registrar, 'PUBLISH').map((message) => headerOf(message, 'expires'))).toEqual(['60', '120', '120', '600']);
    expect(registrar.publications.size).toBe(1);
  });

  it('is refused with the status when the platform will not take it, and nothing is kept', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishReject = { status: 403, reason: 'Forbidden' };
    await expect(publish(transport)).rejects.toMatchObject({ code: ErrorCode.Authorization, message: expect.stringContaining('SIP 403') });
    expect(registrar.publications.size).toBe(0);
    await tick(10);
    expect(vi.getTimerCount()).toBe(1);

    registrar.script.publishReject = undefined;
    await expect(publish(transport)).resolves.toBeDefined();
    expect(registrar.publications.size).toBe(1);
  });

  it('is refused when the answer names no entity tag', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishWithoutEtag = true;
    await expect(publish(transport)).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError, message: expect.stringContaining('entity tag') });
    await tick(10);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('waits no longer than it takes the platform to say, when it says nothing', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishSilent = true;
    const publishing = publish(transport);
    const settled = vi.fn();
    void publishing.then(settled, settled);
    await tick(9_900);
    expect(settled).not.toHaveBeenCalled();
    await tick(200);
    expect(settled).toHaveBeenCalledOnce();
    await expect(publishing).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError, message: expect.stringContaining('did not say') });
    // A late answer is listened for until the SIP transaction itself ends, 32 seconds after the request.
    await tick(23_000);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('needs the presence event, a content type a header carries, a document of at most 64 KB, and a lifetime', async () => {
    const { registrar, transport } = makeRig();
    await expect(transport.subscriptions.publish({ event: 'dialog' as 'presence', contentType: PIDF, body: 'x' })).rejects.toThrow(InvalidArgumentError);
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain\r\nX: y', body: 'x' })).rejects.toThrow(InvalidArgumentError);
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: '' })).rejects.toThrow(InvalidArgumentError);
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: 'x' })).resolves.toBeDefined();
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: 'x'.repeat(64 * 1024 + 1) })).rejects.toThrow(InvalidArgumentError);
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: 'x', expires: -1 })).rejects.toThrow(InvalidArgumentError);
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: 'x', expires: 1.5 })).rejects.toThrow(InvalidArgumentError);
    expect(registrar.publishes).toHaveLength(1);
  });

  it('retries a refused refresh with backoff and keeps the publication alive', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    const publication = await publish(transport);
    registrar.script.publishReject = { status: 503, reason: 'Service Unavailable' };
    await tick(54_100);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);

    // The first refusal is answered by the retry, which grants a fresh lifetime.
    registrar.script.publishReject = undefined;
    await tick(2_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    expect(registrar.publications.size).toBe(1);

    // The accepted retry schedules the next refresh beyond the first lifetime.
    await tick(54_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(4);
    await publication.close();
  });

  it('retries a refresh whose answer times out', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    const publication = await publish(transport);
    registrar.script.publishSilent = true;
    await tick(64_100);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);

    registrar.script.publishSilent = false;
    await tick(2_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    expect(registrar.publications.size).toBe(1);
    await publication.close();
  });

  it('is given up at a final refusal, says so, and is live again with the next change', async () => {
    const { registrar, transport } = makeRig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    transport.setLogger(new Logger('test', 'warn'));
    registrar.script.publishExpires = '60';
    const publication = await publish(transport);
    expect(publication.live).toBe(true);
    registrar.script.publishReject = { status: 403, reason: 'Forbidden' };
    await tick(54_100);
    await tick(300_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);
    expect(publication.live).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();

    registrar.script.publishReject = undefined;
    registrar.expirePublications();
    await publication.update(body('away'));
    expect(publication.live).toBe(true);
    expect([...registrar.publications.values()].map((each) => each.body)).toEqual([body('away')]);
    await publication.close();
  });

  it('is given up after ten retries, and tried again from the start on a new connection', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    const publication = await publish(transport);
    registrar.script.publishReject = { status: 503, reason: 'Service Unavailable' };
    await tick(54_100);
    // 2 + 4 + ... + 256 seconds, and twice the longest.
    await tick(1_110_000 - 200);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(11);
    expect(publication.live).toBe(true);
    await tick(1_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(12);
    expect(publication.live).toBe(false);
    await tick(600_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(12);

    registrar.expirePublications();
    registrar.dropConnection();
    await tick(5_000);
    expect(authenticated(registrar, 'PUBLISH').length).toBeGreaterThan(12);
    expect(publication.live).toBe(false);
    registrar.script.publishReject = undefined;
    await tick(10_000);
    expect(publication.live).toBe(true);
    expect([...registrar.publications.values()].map((each) => each.body)).toEqual([body('open')]);
    await publication.close();
  });

  it('is asked for with its document when the platform forgot it and then refused it afresh', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    const publication = await publish(transport);
    registrar.expirePublications();
    // The refresh gets 412, and the publication made afresh 503.
    const taken = registrar.received.length;
    const refuse = vi.spyOn(registrar.publications, 'has').mockImplementation(() => {
      registrar.script.publishReject = { status: 503, reason: 'Service Unavailable' };
      return false;
    });
    await tick(54_100);
    refuse.mockRestore();
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    expect(registrar.received.length).toBeGreaterThan(taken);
    registrar.script.publishReject = undefined;
    await tick(2_000);
    const last = authenticated(registrar, 'PUBLISH').at(-1)!;
    expect(headerOf(last, 'sip-if-match')).toBeUndefined();
    expect(last.body).toBe(body('open'));
    expect(publication.live).toBe(true);
    await publication.close();
  });

  it('cancels a pending retry when it is closed', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    const publication = await publish(transport);
    registrar.script.publishReject = { status: 503, reason: 'Service Unavailable' };
    await tick(54_100);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);

    registrar.script.publishReject = undefined;
    await publication.close();
    const sent = authenticated(registrar, 'PUBLISH').length;
    await tick(10_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(sent);
    expect(registrar.publications.size).toBe(0);
  });

  it('is published again after the socket is replaced, and when the token is updated', async () => {
    const token = tokenFor('alice');
    const next = tokenFor('alice', 7_300);
    const { registrar, transport } = makeRig({}, token);
    const publication = await publish(transport);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(1);

    registrar.dropConnection();
    await tick(5_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);
    const again = authenticated(registrar, 'PUBLISH')[1];
    expect(headerOf(again, 'sip-if-match')).toBe('etag-1');
    expect(again.body).toBe(body('open'));
    expect(verifyDigest(parseDigestHeader(headerOf(again, 'authorization') ?? ''), 'PUBLISH', token)).toBe(true);
    expect(registrar.publications.size).toBe(1);

    transport.updateToken(next);
    await tick(10);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    const withNewToken = authenticated(registrar, 'PUBLISH')[2];
    expect(headerOf(withNewToken, 'sip-if-match')).toBe('etag-1');
    expect(verifyDigest(parseDigestHeader(headerOf(withNewToken, 'authorization') ?? ''), 'PUBLISH', next)).toBe(true);
    await publication.close();
    expect(registrar.publications.size).toBe(0);
  });

  it('is dropped and made again without messages while the page is cached', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '60';
    await publish(transport);
    transport.suspend();
    await tick(10);
    expect(vi.getTimerCount()).toBe(0);
    await tick(120_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(1);
    transport.resume();
    await tick(5_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);
    expect(headerOf(authenticated(registrar, 'PUBLISH')[1], 'sip-if-match')).toBe('etag-1');
  });

  it('whose first request is under way when the socket drops is not published, and says so', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishSilent = true;
    const publishing = publish(transport);
    await tick(10);
    registrar.dropConnection();
    await expect(publishing).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionClosed });
    registrar.script.publishSilent = false;
    await tick(5_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(1);
    expect(registrar.publications.size).toBe(0);
  });

  it('is removed when the transport is destroyed, and nothing is left', async () => {
    const { registrar, transport } = makeRig();
    const publication = await publish(transport);
    transport.destroy();
    await tick(10);
    const removal = authenticated(registrar, 'PUBLISH')[1];
    expect(headerOf(removal, 'expires')).toBe('0');
    expect(headerOf(removal, 'sip-if-match')).toBe('etag-1');
    expect(registrar.publications.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(publication.close()).resolves.toBeUndefined();
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: PIDF, body: body('open') })).rejects.toThrow(InvalidStateError);
  });

  it('is removed with the old credentials when the device takes another identity', async () => {
    const token = tokenFor('alice');
    const { registrar, transport } = makeRig({}, token);
    await publish(transport);
    transport.updateToken(tokenFor('bob'));
    await tick(10);
    const removal = authenticated(registrar, 'PUBLISH')[1];
    expect(headerOf(removal, 'expires')).toBe('0');
    expect(headerOf(removal, 'sip-if-match')).toBe('etag-1');
    expect(verifyDigest(parseDigestHeader(headerOf(removal, 'authorization') ?? ''), 'PUBLISH', token)).toBe(true);
    expect(registrar.publications.size).toBe(0);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);
  });

  it('tells its capabilities', () => {
    const { transport } = makeRig();
    expect(transport.capabilities).toMatchObject({ subscriptions: true, publish: true });
    expect(Object.isFrozen(transport.capabilities)).toBe(true);
  });
});

describe('what the transport cannot be asked, or the platform does not say', () => {
  it('ends a subscription when no connection can be made for it, with a reason', async () => {
    let reads = 0;
    const token = tokenFor('alice');
    const { registrar, transport } = makeRig({
      credentials: (): { identity: string; domain: string; token: string } => {
        reads += 1;
        // The address is read first; the agent's credentials then, and those fail.
        if (reads > 1) {
          throw voiceMLError(ErrorCode.Authorization, 'The credential store is away.');
        }
        return { identity: 'alice', domain: DOMAIN, token };
      },
    }, token);
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(seen.onState).toHaveBeenCalledOnce();
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'connection' });
    expect(requests(registrar, 'SUBSCRIBE')).toHaveLength(0);
  });

  it('refuses a subscription whose accepted types are not a list', () => {
    const { transport } = makeRig();
    expect(() => transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: 'application/x' as unknown as string[] }, handlers()))
      .toThrow(InvalidArgumentError);
  });

  it('hands over a NOTIFY without a document as a state alone', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    seen.onNotify.mockClear();
    registrar.sendNotify({ body: '' });
    await tick(10);
    expect(states(seen)).toEqual(['active', 'active']);
    expect(seen.onNotify).not.toHaveBeenCalled();
    expect(answers(registrar, 'NOTIFY')).toEqual([200, 200]);
  });

  it('hands over a presence NOTIFY without a document, which says that nobody publishes', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: 'bob', event: 'presence', accept: [PIDF] }, seen);
    await tick(10);
    expect(seen.onNotify).toHaveBeenCalledTimes(1);
    registrar.sendNotify({ body: '' });
    await tick(10);
    expect(seen.onNotify).toHaveBeenCalledTimes(2);
    expect(seen.onNotify).toHaveBeenLastCalledWith({ body: '', contentType: '' });
    // One that ends the subscription is told by its state.
    registrar.sendNotify({ body: '', state: 'terminated', reason: 'noresource' });
    await tick(10);
    expect(seen.onNotify).toHaveBeenCalledTimes(2);
    expect(states(seen).at(-1)).toBe('terminated');
  });

  it('ends a subscription whose refresh is redirected', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeExpires = '60';
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    registrar.script.refreshReject = { status: 302, reason: 'Moved Temporarily' };
    await tick(54_100);
    expect(seen.onState).toHaveBeenLastCalledWith('terminated', { reason: 'refused', status: 302 });
  });

  it('closes a subscription without messages when the socket is down', async () => {
    const { registrar, transport } = makeRig();
    const subscription = transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, handlers());
    await tick(10);
    registrar.dropConnection();
    await tick(10);
    const sent = registrar.received.length;
    await expect(subscription.close()).resolves.toBeUndefined();
    await tick(5_000);
    expect(registrar.received.length).toBe(sent);
    expect(registrar.subscriptions.size).toBe(1);
  });

  it('keeps a subscription waiting for its connection through a token update, and sends it once', async () => {
    const { registrar, transport } = makeRig();
    const next = tokenFor('alice', 7_300);
    registrar.dropConnection();
    await tick(10);
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    transport.updateToken(next);
    await tick(5_000);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    expect(verifyDigest(parseDigestHeader(headerOf(authenticated(registrar, 'SUBSCRIBE')[0], 'authorization') ?? ''), 'SUBSCRIBE', next)).toBe(true);
    expect(states(seen)).toEqual(['active']);
  });

  it('ends a subscription still waiting for its first NOTIFY when the device takes another identity, without an un-subscribe', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.subscribeNotify = false;
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    transport.updateToken(tokenFor('bob'));
    await tick(10);
    expect(seen.onState).toHaveBeenCalledWith('terminated', { reason: 'identity' });
    expect(authenticated(registrar, 'SUBSCRIBE').filter((message) => headerOf(message, 'expires') === '0')).toHaveLength(0);
  });

  it('unsubscribes each of several subscriptions as it is destroyed', async () => {
    const { registrar, transport } = makeRig();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, handlers());
    transport.subscriptions.subscribe({ target: '1002', event: 'dialog', accept: DIALOG }, handlers());
    transport.subscriptions.subscribe({ target: 'sip:alice@' + DOMAIN, event: 'message-summary', accept: ['application/simple-message-summary'] }, handlers());
    await tick(10);
    expect(registrar.subscriptions.size).toBe(3);
    transport.destroy();
    await tick(10);
    expect(authenticated(registrar, 'SUBSCRIBE').filter((message) => headerOf(message, 'expires') === '0')).toHaveLength(3);
    expect(registrar.subscriptions.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what the platform grants or refuses a publication', () => {
  const body = (status: string): string => `<presence>${status}</presence>`;

  it('is refused by a 423 that names no lifetime, or one it already has', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishReject = { status: 423, reason: 'Interval Too Brief' };
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open'), expires: 600 }))
      .rejects.toThrow(/SIP 423/);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(1);
    registrar.script.publishReject = undefined;
    // A Min-Expires that is no longer than the lifetime asked for is no answer to go on.
    registrar.script.publishTooBrief = '600';
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open'), expires: 600 }))
      .rejects.toThrow(/SIP 423/);
    expect(authenticated(registrar, 'PUBLISH').map((message) => headerOf(message, 'expires'))).toEqual(['600', '600']);
  });

  it('is refused by a redirection with its status', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishReject = { status: 302, reason: 'Moved' };
    await expect(transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') }))
      .rejects.toMatchObject({ message: expect.stringContaining('SIP 302') });
  });

  it('keeps the lifetime it asked for when the platform names a longer one', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishExpires = '7200';
    const publication = await transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open'), expires: 600 });
    await tick(600 * 900 + 100);
    const refresh = authenticated(registrar, 'PUBLISH')[1];
    expect(headerOf(refresh, 'expires')).toBe('600');
    await publication.close();
  });

  it('retries a refused re-publish after the socket is replaced', async () => {
    const { registrar, transport } = makeRig();
    const publication = await transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') });
    registrar.dropConnection();
    registrar.script.publishReject = { status: 503, reason: 'Service Unavailable' };
    for (let attempt = 0; attempt < 100 && authenticated(registrar, 'PUBLISH').length < 2; attempt += 1) {
      await tick(100);
    }
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);

    // The first re-publish is refused; the retry carries the same document.
    registrar.script.publishReject = undefined;
    await tick(2_000);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(3);
    expect(registrar.publishes.at(-1)?.body).toBe(body('open'));
    expect(registrar.publications.size).toBe(1);
    await publication.update(body('away'));
    expect(registrar.publishes.at(-1)?.body).toBe(body('away'));
    await publication.close();
  });

  it('rejects a change with no document or one over 64 KB', async () => {
    const { transport } = makeRig();
    const publication = await transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') });
    await expect(publication.update('')).rejects.toThrow(InvalidArgumentError);
    await expect(publication.update('x'.repeat(64 * 1024 + 1))).rejects.toThrow(InvalidArgumentError);
    await publication.close();
  });

  it('is removed under the entity tag a change under way was given', async () => {
    const { registrar, transport } = makeRig();
    registrar.script.publishRotatesEtag = true;
    const publication = await transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') });
    const changing = publication.update(body('away'));
    await Promise.resolve();
    const closing = publication.close();
    await expect(changing).rejects.toMatchObject({ name: 'TransportError' });
    await tick(20);
    await closing;
    expect(registrar.publishes).toHaveLength(2);
    expect(headerOf(authenticated(registrar, 'PUBLISH').at(-1)!, 'sip-if-match')).toBe('etag-2');
    expect(registrar.publications.size).toBe(0);
  });

  it.each(['another user', 'destroy()'])('is removed under that entity tag on %s, also when it was the first document', async (end) => {
    for (const first of [true, false]) {
      const { registrar, transport } = makeRig();
      registrar.script.publishRotatesEtag = true;
      await transport.register();
      const publishing = transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') });
      let changing: Promise<unknown> = publishing;
      if (first) {
        // On the wire, and not answered yet.
        for (let turn = 0; turn < 50 && requests(registrar, 'PUBLISH').length === 0; turn += 1) await Promise.resolve();
      } else {
        changing = (await publishing).update(body('away'));
        await Promise.resolve();
      }
      const told = expect(changing).rejects.toBeDefined();
      if (end === 'destroy()') {
        transport.destroy();
      } else {
        transport.updateToken(tokenFor('bob'));
      }
      await told;
      await tick(3_000);
      expect(registrar.publishes).toHaveLength(first ? 1 : 2);
      expect(registrar.publications.size).toBe(0);
      // The platform takes it from a registered device only: the un-REGISTER of the old address follows it.
      const sent = registrar.received.filter(({ isResponse }) => !isResponse);
      const removal = sent.map((message) => message.method).lastIndexOf('PUBLISH');
      const leaving = sent.findIndex((message) => message.method === 'REGISTER' && /expires=0/i.test(headerOf(message, 'contact') ?? '')
        && headerOf(message, 'to')?.includes('alice'));
      expect(leaving).toBeGreaterThan(removal);
    }
  });

  it('keeps the entity tag of an answer that came too late, and removes what was closed before it', async () => {
    for (const closed of [false, true]) {
      const { registrar, transport } = makeRig();
      registrar.script.publishRotatesEtag = true;
      const publication = await transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') });
      // The platform takes the change, and its answer is under way for longer than it is waited for.
      const deliver = holdAnswers(registrar);
      const changing = expect(publication.update(body('away'))).rejects.toMatchObject({ message: expect.stringContaining('did not say') });
      await tick(10_100);
      await changing;
      const closing = closed ? publication.close() : undefined;
      if (closed) await tick(5_000);
      deliver();
      await tick(20);
      await closing;
      if (!closed) {
        await publication.update(body('busy'));
        expect([...registrar.publications.values()].map((each) => each.body)).toEqual([body('busy')]);
        await publication.close();
      }
      expect(registrar.publications.size).toBe(0);
    }
  });

  it('tells a change under way that the publication is closed, and closes without waiting for the platform', async () => {
    const { registrar, transport } = makeRig();
    const publication = await transport.subscriptions.publish({ event: 'presence', contentType: 'text/plain', body: body('open') });
    registrar.script.publishSilent = true;
    const changing = publication.update(body('away'));
    await tick(10);
    const closing = publication.close();
    await expect(changing).rejects.toMatchObject({ name: 'TransportError', message: expect.stringContaining('closed') });
    await tick(10_100);
    await expect(closing).resolves.toBeUndefined();
    expect(registrar.publishes).toHaveLength(1);
  });
});

describe('the subscription manager on the SIP transport', () => {
  it('watches, is asked for again at its backoff, publishes and releases through the transport', async () => {
    const { registrar, transport } = makeRig();
    const manager = new SubscriptionManager(transport, { log: new Logger('test', 'silent') });
    const onNotify = vi.fn();
    const onState = vi.fn();
    expect(manager.capabilities).toEqual({ subscriptions: true, publish: true });
    expect(manager.address()).toBe(`sip:alice@${DOMAIN}`);

    await expect(manager.watch(['1001'], { event: 'dialog', accept: DIALOG, onNotify, onState })).resolves.toEqual({ status: 'ok' });
    await tick(10);
    expect(manager.at('1001', 'dialog')).toMatchObject({ state: 'active', address: `sip:1001@${DOMAIN}` });
    expect(onNotify).toHaveBeenCalledOnce();

    // The platform ends it: asked for again at the backoff, on a new dialog.
    const first = headerOf(requests(registrar, 'SUBSCRIBE')[0], 'call-id') ?? '';
    registrar.terminateSubscription(first, 'deactivated');
    await tick(10);
    expect(manager.at('1001', 'dialog')?.state).toBe('terminated');
    expect(onState).toHaveBeenLastCalledWith('terminated', { reason: 'deactivated' }, `sip:1001@${DOMAIN}`);
    await tick(2_000);
    expect(manager.at('1001', 'dialog')?.state).toBe('active');
    expect(headerOf(requests(registrar, 'SUBSCRIBE').at(-1)!, 'call-id')).not.toBe(first);
    expect(registrar.subscriptions.size).toBe(1);

    await expect(manager.publish(PIDF, `<presence xmlns="urn:ietf:params:xml:ns:pidf" entity="sip:alice@${DOMAIN}"/>`)).resolves.toEqual({ status: 'ok' });
    expect(registrar.publications.size).toBe(1);
    await expect(manager.unwatch('dialog')).resolves.toEqual({ status: 'ok' });
    expect(registrar.subscriptions.size).toBe(0);
    manager.release();
    await tick(10);
    expect(registrar.publications.size).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    expect(manager.count).toBe(0);
  });

  it('reports what the SIP transport cannot be asked once it is destroyed', async () => {
    const { transport } = makeRig();
    const manager = new SubscriptionManager(transport, { log: new Logger('test', 'silent') });
    transport.destroy();
    await expect(manager.watch(['1001'], { event: 'dialog', accept: DIALOG, onNotify: vi.fn() })).resolves.toMatchObject({ status: 'failed' });
    await expect(manager.publish(PIDF, '<presence/>')).resolves.toMatchObject({ status: 'failed' });
  });
});

describe('beside a registration', () => {
  /** The methods asked for, by their first request. OPTIONS is the keep-alive. */
  const order = (registrar: FakeRegistrar, from = 0): string[] => [...new Set(registrar.received.slice(from)
    .filter(({ isResponse, method }) => !isResponse && method !== 'OPTIONS').map(({ method }) => method ?? ''))];
  const open = '<presence>open</presence>';
  /** Holds the answer to the next REGISTER. */
  function hold(registrar: FakeRegistrar): () => void {
    let release = (): void => undefined;
    registrar.script.registerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  it('waits for the answer to a REGISTER under way', async () => {
    const { registrar, transport } = makeRig();
    const answer = hold(registrar);
    const registering = transport.register();
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    const publishing = transport.subscriptions.publish({ event: 'presence', contentType: 'application/pidf+xml', body: open });
    await tick(1_000);
    expect(order(registrar)).toEqual(['REGISTER']);
    expect(seen.onState).not.toHaveBeenCalled();

    answer();
    await tick(10);
    await registering;
    await publishing;
    expect(states(seen)).toEqual(['active']);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(1);
  });

  it('is made again after a reconnect only once the device is registered there, however often the socket drops', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    void transport.register();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    void transport.subscriptions.publish({ event: 'presence', contentType: 'application/pidf+xml', body: open });
    await tick(10);
    const before = registrar.received.length;

    hold(registrar);
    registrar.dropConnection();
    await tick(2_000);
    expect(registrar.connectCount).toBe(2);
    expect(order(registrar, before)).toEqual(['REGISTER']);
    // Dropped again while the REGISTER is unanswered.
    const answer = hold(registrar);
    registrar.dropConnection();
    await tick(10_000);
    expect(registrar.connectCount).toBe(3);
    expect(order(registrar, before)).toEqual(['REGISTER']);

    answer();
    await tick(10);
    expect(states(seen)).toEqual(['active', 'active']);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
    expect(authenticated(registrar, 'PUBLISH')).toHaveLength(2);
  });

  it('goes on waiting while a refused registration is tried again', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    void transport.register();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    registrar.dropConnection();
    await tick(20_000);
    expect(authenticated(registrar, 'REGISTER').length).toBeGreaterThan(2);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(1);
    registrar.script.registerReject = undefined;
    await tick(60_000);
    expect(states(seen)).toEqual(['active', 'active']);
  });

  it.each([
    ['is refused and not tried again', async (transport: SipTransport, registrar: FakeRegistrar) => {
      registrar.script.registerReject = { status: 403, reason: 'Forbidden' };
      await expect(Promise.all([transport.register(), tick(1_000)])).rejects.toBeDefined();
    }],
    ['is given up by the application', async (transport: SipTransport, registrar: FakeRegistrar) => {
      const answer = hold(registrar);
      void transport.register().catch(() => undefined);
      await tick(10);
      void transport.unregister();
      answer();
      await tick(10);
    }],
  ])('lets the platform decide when the registration %s', async (_when, end) => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    const ended = end(transport, registrar);
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await ended;
    await tick(10);
    expect(states(seen)).toEqual(['active']);
    // One asked for afterwards does not wait either.
    transport.subscriptions.subscribe({ target: '1002', event: 'dialog', accept: DIALOG }, handlers());
    await tick(10);
    expect(authenticated(registrar, 'SUBSCRIBE')).toHaveLength(2);
  });

  it.each<[string, (transport: SipTransport, registrar: FakeRegistrar) => void]>([
    ['a new connection', (_transport, registrar) => registrar.dropConnection()],
    ['a new token', (transport) => transport.updateToken(tokenFor('alice', 7_300))],
  ])('waits again for the registration that %s brings, after one that was refused', async (_what, bring) => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    registrar.script.registerReject = { status: 403, reason: 'Forbidden' };
    void transport.register().catch(() => undefined);
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    expect(states(seen)).toEqual(['active']);

    registrar.script.registerReject = undefined;
    const before = registrar.received.length;
    const answer = hold(registrar);
    bring(transport, registrar);
    await tick(5_000);
    // The old dialog can be ended, but none is made.
    expect(registrar.received.slice(before).filter((each) => each.method === 'REGISTER').length).toBeGreaterThan(0);
    expect(registrar.received.slice(before).filter((each) => each.method === 'SUBSCRIBE' && headerOf(each, 'expires') !== '0')).toEqual([]);
    answer();
    await tick(10);
    expect(states(seen)).toEqual(['active', 'active']);
  });

  it('is made again without a registration when that is given up while the socket is down', async () => {
    const { registrar, transport } = makeRig();
    const seen = handlers();
    void transport.register();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    await tick(10);
    hold(registrar);
    registrar.dropConnection();
    await tick(2_000);
    expect(registrar.connectCount).toBe(2);
    registrar.dropConnection();
    const before = registrar.received.length;
    await transport.unregister();
    await tick(10_000);
    expect(order(registrar, before)).toEqual(['SUBSCRIBE']);
    expect(states(seen)).toEqual(['active', 'active']);
  });

  it('is let go before the registration when the transport is destroyed', async () => {
    const { registrar, transport } = makeRig();
    void transport.register();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, handlers());
    void transport.subscriptions.publish({ event: 'presence', contentType: 'application/pidf+xml', body: open });
    await tick(10);
    const before = registrar.received.length;
    transport.destroy();
    await tick(10);
    expect(order(registrar, before)).toEqual(['SUBSCRIBE', 'PUBLISH', 'REGISTER']);
    expect(registrar.publications.size).toBe(0);
    expect(registrar.subscriptions.size).toBe(0);
  });

  it('says nothing more when the transport is destroyed while it waits', async () => {
    const { registrar, transport } = makeRig();
    hold(registrar);
    void transport.register().catch(() => undefined);
    const seen = handlers();
    transport.subscriptions.subscribe({ target: '1001', event: 'dialog', accept: DIALOG }, seen);
    const publishing = transport.subscriptions.publish({ event: 'presence', contentType: 'application/pidf+xml', body: open });
    const refused = expect(publishing).rejects.toBeDefined();
    await tick(10);
    transport.destroy();
    await tick(60_000);
    await refused;
    expect(seen.onState).not.toHaveBeenCalled();
    expect(requests(registrar, 'SUBSCRIBE')).toHaveLength(0);
    expect(requests(registrar, 'PUBLISH')).toHaveLength(0);
  });
});
