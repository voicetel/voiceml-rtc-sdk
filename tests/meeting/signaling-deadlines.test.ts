import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_EVENT_OPEN_TIMEOUT_MS,
  MEETING_LEAVE_TIMEOUT_MS,
  MEETING_REQUEST_TIMEOUT_MESSAGE,
  MEETING_REQUEST_TIMEOUT_MS,
  MeetingEventConnection,
  MeetingSignaling,
} from '../../src/meeting/signaling.js';

function response(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('signaling deadlines and cancellation', () => {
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
    expect(vi.getTimerCount()).toBe(0);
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
});
