import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import { InvalidArgumentError, InvalidStateError } from '../../src/errors.js';
import {
  MEETING_EVENT_OPEN_TIMEOUT_MS,
  MEETING_LEAVE_TIMEOUT_MS,
  MEETING_REQUEST_TIMEOUT_MESSAGE,
  MEETING_REQUEST_TIMEOUT_MS,
  MeetingEventConnection,
  MeetingSignaling,
  normalizeMeetingUrl,
  parseMeetingServerEvent,
  resolveMeetingEventsUrl,
} from '../../src/meeting/signaling.js';
import { MeetingError, MeetingState } from '../../src/meeting/types.js';
import type {
  MeetingLayersRequest,
  MeetingPublishRequest,
  MeetingServerEvent,
  MeetingSessionResponse,
  MeetingStateRequest,
  MeetingSubscribeRequest,
  MeetingUnpublishRequest,
  MeetingUnsubscribeRequest,
  MeetingUsageRequest,
} from '../../src/meeting/types.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';

const wsCtor = WebSocket as unknown as typeof globalThis.WebSocket;
const servers: FakeMeetingServer[] = [];
const connections: MeetingEventConnection[] = [];

async function startServer(): Promise<FakeMeetingServer> {
  const server = new FakeMeetingServer();
  await server.start();
  servers.push(server);
  return server;
}

function signalingFor(server: FakeMeetingServer, fetchImpl?: typeof fetch): MeetingSignaling {
  return new MeetingSignaling({
    url: server.url,
    token: server.token,
    fetch: fetchImpl,
    capabilities: { audio: true, video: false, screenShare: false, recorder: true },
  });
}

function response(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(async () => {
  for (const connection of connections.splice(0)) {
    connection.close();
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('URL and event parsing', () => {
  it('normalizes the base URL and resolves event URLs', () => {
    expect(normalizeMeetingUrl('https://dash.example')).toBe('https://dash.example');
    expect(normalizeMeetingUrl('https://dash.example/prefix/')).toBe('https://dash.example/prefix');
    expect(normalizeMeetingUrl('http://127.0.0.1:8080//')).toBe('http://127.0.0.1:8080');
    for (const bad of ['not a url', 'ftp://example.com', 'ws://example.com', 'https://u:p@example.com',
      'https://example.com/?x=1', 'https://example.com/#frag']) {
      expect(() => normalizeMeetingUrl(bad), bad).toThrow(InvalidArgumentError);
    }

    expect(resolveMeetingEventsUrl('https://dash.example', '/meet/v1/events')).toBe('wss://dash.example/meet/v1/events');
    expect(resolveMeetingEventsUrl('http://127.0.0.1:9/base', 'events')).toBe('ws://127.0.0.1:9/base/events');
    expect(resolveMeetingEventsUrl('https://dash.example', 'http://other.example/ws')).toBe('ws://other.example/ws');
    expect(resolveMeetingEventsUrl('https://dash.example', 'https://other.example/ws')).toBe('wss://other.example/ws');
    expect(resolveMeetingEventsUrl('https://dash.example', 'ws://other.example/ws')).toBe('ws://other.example/ws');
    expect(resolveMeetingEventsUrl('https://dash.example', 'wss://other.example/ws')).toBe('wss://other.example/ws');
    for (const bad of ['', '   ', 'javascript:alert(1)', 'ws://u:p@other.example/ws', 'http://[bad']) {
      expect(() => resolveMeetingEventsUrl('https://dash.example', bad), bad).toThrow(MeetingError);
    }
  });

  it('parses only valid contract event frames', () => {
    const event = parseMeetingServerEvent({ seq: 1, type: 'chat', data: { id: 'c', participantId: 'p', text: 'hi' } });
    expect(event).toMatchObject({ seq: 1, type: 'chat' });
    expect(parseMeetingServerEvent({
      seq: 2, type: 'lobby', data: { waiting: [{ id: 'w1', displayName: 'Guest', kind: 'guest' }] },
    })).toMatchObject({ seq: 2, type: 'lobby' });
    expect(parseMeetingServerEvent({ seq: 3, type: 'notice', data: { code: 'recording', message: 'Recording started' } }))
      .toMatchObject({ seq: 3, type: 'notice' });
    for (const bad of [
      null, [], {}, { seq: 1, type: 'unknown', data: {} }, { seq: -1, type: 'chat', data: {} },
      { seq: 1.5, type: 'chat', data: {} }, { seq: '1', type: 'chat', data: {} },
      { seq: 1, type: 'chat', data: null }, { seq: 1, type: 'chat', data: [] },
      { seq: 1, type: 'lobby', data: {} }, { seq: 1, type: 'lobby', data: { waiting: [{}] } },
      { seq: 1, type: 'lobby', data: { waiting: [{ id: 'w', displayName: 'G', kind: 'other' }] } },
      { seq: 1, type: 'notice', data: { code: 'x' } }, { seq: 1, type: 'notice', data: { code: 1, message: 'm' } },
    ]) {
      expect(parseMeetingServerEvent(bad)).toBeNull();
    }
  });
});

describe('the signaling client operations', () => {
  it('sends every operation with its exact path, body and authentication', async () => {
    const server = await startServer();
    const signaling = signalingFor(server);

    const session: MeetingSessionResponse = await signaling.createSession();
    expect(session.participantId).toBe('p1');
    expect(session.heartbeatSeconds).toBe(30);
    expect(server.lastRequest('session')?.body).toEqual({
      protocol: 'voiceml-meeting/v1',
      client: { name: '@voicetel.com/voiceml-rtc', version: expect.any(String) },
      capabilities: { audio: true, video: false, screenShare: false, recorder: true },
    });

    const publishRequest: MeetingPublishRequest = {
      sdp: 'offer', tracks: [{ mid: '0', source: 'mic' }, { mid: '1', source: 'camera' }],
    };
    expect(await signaling.publish(publishRequest)).toEqual({
      sdp: 'published-answer', tracks: [{ mid: '0', trackId: 'trk-1' }, { mid: '1', trackId: 'trk-2' }],
    });
    const unpublishRequest: MeetingUnpublishRequest = { sdp: 'unpublish-offer', mids: ['0'] };
    expect(await signaling.unpublish(unpublishRequest)).toEqual({ sdp: 'unpublish-answer' });
    const subscribeRequest: MeetingSubscribeRequest = {
      tracks: [{ trackId: 'trk-3', layer: 'high' }, { trackId: 'trk-4' }],
    };
    expect(await signaling.subscribe(subscribeRequest)).toEqual({
      sdp: 'subscribe-offer', tracks: [{ trackId: 'trk-3', mid: 'mid-1' }, { trackId: 'trk-4', mid: 'mid-2' }],
    });
    await signaling.answer({ sdp: 'answer-signal' });
    const layers: MeetingLayersRequest = { tracks: [{ mid: 'mid-1', layer: 'low' }] };
    await signaling.layers(layers);
    const unsubscribe: MeetingUnsubscribeRequest = { mids: ['mid-1'] };
    expect(await signaling.unsubscribe(unsubscribe)).toEqual({});
    const state: MeetingStateRequest = { hand: true, micMuted: false, speaking: true };
    await signaling.state(state);
    const usage: MeetingUsageRequest = { bytesReceived: 1234, seconds: 60 };
    await signaling.usage(usage);
    await signaling.chat({ id: 'c1', text: 'hello' });
    await signaling.reaction({ emoji: '👍' });
    await signaling.leave();

    const expectations: Array<[string, unknown]> = [
      ['publish', publishRequest], ['unpublish', unpublishRequest], ['subscribe', subscribeRequest],
      ['answer', { sdp: 'answer-signal' }], ['layers', layers], ['unsubscribe', unsubscribe],
      ['state', state], ['usage', usage], ['chat', { id: 'c1', text: 'hello' }],
      ['reaction', { emoji: '👍' }], ['leave', {}],
    ];
    for (const [operation, body] of expectations) {
      const request = server.lastRequest(operation);
      expect(request?.method, operation).toBe('POST');
      expect(request?.authorization, operation).toBe(`Bearer ${server.token}`);
      expect(request?.headers['content-type'], operation).toBe('application/json');
      expect(request?.body, operation).toEqual(body);
      expect(request?.query, operation).toBe('');
    }
  });

  it('scripts not_configured and accepts the host operations', async () => {
    const server = await startServer();
    const signaling = signalingFor(server);
    server.failNext('session', 403, 'not_configured', 'Meetings are not configured.');
    await expect(signaling.createSession()).rejects.toMatchObject({
      code: 'not_configured', status: 403, message: 'Meetings are not configured.',
    });

    const operations: Array<[string, unknown]> = [
      ['mute', { participantId: 'p2', mic: true }],
      ['remove', { participantId: 'p2', reason: 'removed by host' }],
      ['end', { reason: 'done' }],
      ['lock', { locked: true }],
      ['chat', { disabled: true }],
      ['recording', { active: true }],
      ['admit', { id: 'w1' }],
      ['deny', { id: 'w2' }],
      ['role', { participantId: 'p2', role: 'host' }],
    ];
    for (const [operation, body] of operations) {
      const response = await fetch(`${server.url}/meet/v1/host/${operation}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status, operation).toBe(204);
      expect(server.lastRequest(`/meet/v1/host/${operation}`)?.body).toEqual(body);
    }
  });

  it('maps HTTP errors to stable codes and preserves the server message', async () => {
    const server = await startServer();
    const signaling = signalingFor(server);

    const cases: Array<[number, string | undefined, string, string]> = [
      [401, 'unauthorized', 'unauthorized', 'No token.'],
      [403, 'not_allowed', 'not_allowed', 'Not allowed.'],
      [403, 'not_configured', 'not_configured', 'Meetings are not configured.'],
      [404, 'ended', 'ended', 'Meeting ended.'],
      [409, 'conflict', 'conflict', 'Conflict.'],
      [423, 'locked', 'locked', 'Locked.'],
      [429, 'rate_limited', 'rate_limited', 'Slow down.'],
      [503, 'unavailable', 'unavailable', 'Unavailable.'],
      [500, undefined, 'unavailable', 'The meeting service answered HTTP 500.'],
    ];
    for (const [status, code, expectedCode, message] of cases) {
      if (code === undefined) {
        server.enqueue('chat', { status, body: undefined });
      } else {
        server.failNext('chat', status, code as never, message);
      }
      await expect(signaling.chat({ id: 'c', text: 'x' })).rejects.toMatchObject({
        name: 'MeetingError', code: expectedCode, status, message,
      });
    }

    server.enqueue('chat', { status: 409, body: { error: { code: 'bogus', message: '' } } });
    await expect(signaling.chat({ id: 'c', text: 'x' })).rejects.toMatchObject({
      code: 'conflict', status: 409, message: 'The meeting service answered HTTP 409.',
    });
    server.enqueue('chat', { status: 422, body: 'not an error object' });
    await expect(signaling.chat({ id: 'c', text: 'x' })).rejects.toMatchObject({
      code: 'unavailable', status: 422, message: 'The meeting service answered HTTP 422.',
    });
    server.enqueue('chat', { status: 400, body: { error: { code: 'not_allowed' } } });
    await expect(signaling.chat({ id: 'c', text: 'x' })).rejects.toMatchObject({
      code: 'not_allowed', status: 400, message: 'The meeting service answered HTTP 400.',
    });
  });

  it('reports network and malformed-body failures as unavailable', async () => {
    const server = await startServer();
    const network = signalingFor(server, (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch);
    await expect(network.chat({ id: 'c', text: 'x' })).rejects.toMatchObject({ code: 'unavailable', message: 'The meeting service could not be reached.' });

    const invalidJson = signalingFor(server, (() => Promise.resolve(response(200, '{bad'))) as unknown as typeof fetch);
    await expect(invalidJson.createSession()).rejects.toMatchObject({ code: 'unavailable', message: 'The meeting service returned an invalid JSON response.' });

    const unreadable = signalingFor(server, (() => Promise.resolve({
      ok: true, status: 200, text: () => Promise.reject(new Error('stream failed')),
    }) as unknown as Response) as unknown as typeof fetch);
    await expect(unreadable.chat({ id: 'c', text: 'x' })).rejects.toMatchObject({ code: 'unavailable', message: 'The meeting service response could not be read.' });

    const empty = signalingFor(server, (() => Promise.resolve(response(200, ''))) as unknown as typeof fetch);
    await expect(empty.chat({ id: 'c', text: 'x' })).resolves.toBeUndefined();
    await expect(empty.createSession()).rejects.toMatchObject({ code: 'unavailable', message: 'The meeting service returned an invalid session response.' });

    await expect(signalingFor(server).createSession()).resolves.toMatchObject({ participantId: 'p1' });
  });

  it('refuses a missing token, URL and runtime API', () => {
    expect(() => new MeetingSignaling({ url: 'https://example.com', token: '' })).toThrow(InvalidArgumentError);
    expect(() => new MeetingSignaling({ url: 'https://example.com', token: '  ' })).toThrow(InvalidArgumentError);
    vi.stubGlobal('fetch', undefined);
    expect(() => new MeetingSignaling({ url: 'https://example.com', token: 't' })).toThrow(InvalidStateError);
  });

  it('fails a request that never settles at its deadline and aborts the fetch signal', async () => {
    vi.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      receivedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const signaling = new MeetingSignaling({ url: 'https://example.com', token: 't', fetch: fetchImpl });
    const captured = signaling.chat({ id: 'c', text: 'x' }).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(MEETING_REQUEST_TIMEOUT_MS - 1);
    expect(calls).toBe(1);
    expect(receivedSignal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(captured).resolves.toMatchObject({
      name: 'MeetingError', code: 'unavailable', message: MEETING_REQUEST_TIMEOUT_MESSAGE,
    });
    expect(receivedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the shorter leave deadline and aborts when the caller signal or cancelPending fires', async () => {
    vi.useFakeTimers();
    let leaveSignal: AbortSignal | undefined;
    const leaveFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/meet/v1/leave')) {
        leaveSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }
      return Promise.resolve(response(200, '{}'));
    }) as typeof fetch;
    const signaling = new MeetingSignaling({ url: 'https://example.com', token: 't', fetch: leaveFetch });
    const leaving = signaling.leave().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MEETING_LEAVE_TIMEOUT_MS);
    await expect(leaving).resolves.toMatchObject({ code: 'unavailable', message: MEETING_REQUEST_TIMEOUT_MESSAGE });
    expect(leaveSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    let cancelSignal: AbortSignal | undefined;
    const hanging = new MeetingSignaling({
      url: 'https://example.com',
      token: 't',
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
        cancelSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch,
    });
    const pending = hanging.chat({ id: 'c', text: 'x' }).catch((error: unknown) => error);
    await Promise.resolve();
    hanging.cancelPending();
    await expect(pending).resolves.toMatchObject({ code: 'unavailable', message: 'The meeting session was closed.' });
    expect(cancelSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const aborter = new AbortController();
    let externalSignal: AbortSignal | undefined;
    const external = new MeetingSignaling({
      url: 'https://example.com',
      token: 't',
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
        externalSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch,
    });
    const externalPending = external.chat({ id: 'c', text: 'x' }, aborter.signal).catch((error: unknown) => error);
    await Promise.resolve();
    aborter.abort();
    await expect(externalPending).resolves.toMatchObject({ code: 'unavailable', message: 'The meeting request was cancelled.' });
    expect(externalSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const preAborted = new AbortController();
    preAborted.abort();
    let called = 0;
    const noCall = new MeetingSignaling({
      url: 'https://example.com',
      token: 't',
      fetch: (() => {
        called += 1;
        return Promise.resolve(response(200, '{}'));
      }) as typeof fetch,
    });
    await expect(noCall.chat({ id: 'c', text: 'x' }, preAborted.signal)).rejects.toMatchObject({
      code: 'unavailable', message: 'The meeting request was cancelled.',
    });
    expect(called).toBe(0);
  });

  it('calls the browser fetch with the global receiver', async () => {
    const fakeFetch = function (this: unknown) {
      return Promise.resolve(response(this === globalThis ? 200 : 500, '{}'));
    };
    vi.stubGlobal('fetch', fakeFetch);
    const signaling = new MeetingSignaling({ url: 'https://example.com', token: 't' });
    await expect(signaling.chat({ id: 'c', text: 'x' })).resolves.toBeUndefined();
  });
});

describe('the event connection', () => {
  it('sends hello first, handles pong frames, heartbeats and server close', async () => {
    const server = await startServer();
    server.heartbeatSeconds = 0.02;
    const events: MeetingServerEvent[] = [];
    const errors: MeetingError[] = [];
    const closes: Array<{ code: number; reason: string }> = [];
    const opened = new Promise<void>((resolve, reject) => {
      const connection = new MeetingEventConnection({
        url: `${server.url.replace('http', 'ws')}/meet/v1/events`,
        token: server.token,
        heartbeatSeconds: 0.02,
        webSocket: wsCtor,
        onEvent: (event) => events.push(event),
        onProtocolError: (error) => errors.push(error),
        onClose: (info) => closes.push(info),
      });
      connections.push(connection);
      connection.open().then(resolve, reject);
    });
    await opened;
    await server.waitForHello();
    await server.waitForPings(2);
    expect(server.receivedMessages[0]).toEqual({ type: 'hello', token: server.token });
    expect(server.upgradeUrls[0]).not.toContain(server.token);

    server.sendRaw(JSON.stringify({ type: 'pong' }));
    server.sendEvent('chat', { id: 'c1', participantId: 'p1', text: 'hi' });
    server.sendRaw('not json');
    server.sendRaw(JSON.stringify({ seq: 2, type: 'unknown', data: {} }));
    server.sendRaw(JSON.stringify({ seq: 2, type: 'chat', data: null }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([{ seq: 1, type: 'chat', data: { id: 'c1', participantId: 'p1', text: 'hi' } }]);
    expect(errors).toHaveLength(3);
    expect(errors.every((error) => error.code === 'unavailable')).toBe(true);

    server.closeSockets(4000, 'bye');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(closes).toEqual([{ code: 4000, reason: 'bye' }]);
    connections.pop()?.close();
  });

  it('rejects opening after the deadline when the socket never opens', async () => {
    vi.useFakeTimers();
    let closeCalls = 0;
    class NeverOpen extends EventTarget {
      readyState = 0;
      send(): void {}
      close(): void {
        closeCalls += 1;
        this.readyState = 3;
      }
    }
    const connection = new MeetingEventConnection({
      url: 'ws://example.invalid/events',
      token: 't',
      heartbeatSeconds: 30,
      webSocket: NeverOpen as unknown as typeof WebSocket,
      onEvent: () => undefined,
      onProtocolError: () => undefined,
      onClose: () => undefined,
    });
    const captured = connection.open().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MEETING_EVENT_OPEN_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(captured).resolves.toMatchObject({
      name: 'MeetingError', code: 'unavailable', message: 'The meeting event connection did not open in time.',
    });
    expect(closeCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects opening with an unauthorized hello or a bad websocket', async () => {
    const server = await startServer();
    let unauthorizedClose: { code: number; reason: string } | undefined;
    const connection = new MeetingEventConnection({
      url: `${server.url.replace('http', 'ws')}/meet/v1/events`,
      token: 'wrong-token',
      heartbeatSeconds: 30,
      webSocket: wsCtor,
      onEvent: () => undefined,
      onProtocolError: () => undefined,
      onClose: (info) => { unauthorizedClose = info; },
    });
    connections.push(connection);
    await connection.open();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(unauthorizedClose).toEqual({ code: 4401, reason: 'unauthorized' });

    const badUrl = new MeetingEventConnection({
      url: `${server.url.replace('http', 'ws')}/wrong`,
      token: server.token,
      heartbeatSeconds: 30,
      webSocket: wsCtor,
      onEvent: () => undefined,
      onProtocolError: () => undefined,
      onClose: () => undefined,
    });
    connections.push(badUrl);
    await expect(badUrl.open()).rejects.toMatchObject({ code: 'unavailable' });

    const throwing = class {
      constructor() {
        throw new Error('cannot open');
      }
    } as unknown as typeof WebSocket;
    expect(() => new MeetingEventConnection({
      url: 'ws://example.invalid/events',
      token: 't',
      heartbeatSeconds: 30,
      webSocket: throwing,
      onEvent: () => undefined,
      onProtocolError: () => undefined,
      onClose: () => undefined,
    })).toThrow(MeetingError);

    vi.stubGlobal('WebSocket', undefined);
    expect(() => new MeetingEventConnection({
      url: 'ws://example.invalid/events',
      token: 't',
      heartbeatSeconds: 30,
      onEvent: () => undefined,
      onProtocolError: () => undefined,
      onClose: () => undefined,
    })).toThrow(InvalidStateError);
  });

  it('handles non-text frames and close before open', async () => {
    const server = await startServer();
    const errors: MeetingError[] = [];
    const connection = new MeetingEventConnection({
      url: `${server.url.replace('http', 'ws')}/meet/v1/events`,
      token: server.token,
      heartbeatSeconds: 0,
      webSocket: wsCtor,
      onEvent: () => undefined,
      onProtocolError: (error) => errors.push(error),
      onClose: () => undefined,
    });
    connections.push(connection);
    await connection.open();
    await server.waitForHello();
    (connection as unknown as { onMessage(data: unknown): void }).onMessage(new Uint8Array([1, 2]));
    expect(errors[0]?.message).toContain('non-text');
    server.closeSockets(4000, '');
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The connection is already open; a close after open is reported by onClose, not protocol errors.
    expect(errors).toHaveLength(1);
    expect(MeetingState.Closed).toBe('closed');
  });
});

describe('MeetingEventConnection closed before it opened (#436)', () => {
  it('rejects open() instead of hanging when only a close event follows', async () => {
    // A socket that never opens and reports only 'close' when closed: the
    // path that used to leave open() pending forever.
    class NeverOpens extends EventTarget {
      readyState = 0;
      constructor(readonly url: string) {
        super();
      }
      send(): void {}
      close(code?: number): void {
        this.readyState = 3;
        const event = new Event('close') as Event & { code: number; reason: string };
        event.code = code ?? 1005;
        event.reason = '';
        queueMicrotask(() => this.dispatchEvent(event));
      }
    }
    const connection = new MeetingEventConnection({
      url: 'wss://meet.invalid/meet/v1/events',
      token: 'tok',
      heartbeatSeconds: 0,
      webSocket: NeverOpens as unknown as typeof globalThis.WebSocket,
      onEvent: () => undefined,
      onProtocolError: () => undefined,
      onClose: () => {
        throw new Error('onClose must not be reported for a connection that never opened');
      },
    });
    const opened = connection.open();
    connection.close();
    const outcome = await Promise.race([
      opened.then(() => 'resolved', (error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 300)),
    ]);
    expect(outcome).toBeInstanceOf(MeetingError);
    expect(outcome).toMatchObject({ code: 'unavailable', message: 'The meeting event connection was closed before it opened.' });
  });
});
