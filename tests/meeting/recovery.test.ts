import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import {
  createRecovery,
  MEDIA_RETRY_BASE_DELAY_MS,
  MEDIA_RETRY_MAX_DELAY_MS,
  RECOVERY_BASE_DELAY_MS,
  RECOVERY_FIRST_DELAY_MS,
  RECOVERY_MAX_DELAY_MS,
  type MeetingRecovery,
  type MeetingRecoveryContext,
} from '../../src/meeting/recovery.js';
import { MEETING_REQUEST_TIMEOUT_MS, MeetingSignaling } from '../../src/meeting/signaling.js';
import type { MeetingPublisher } from '../../src/meeting/publish.js';
import { Meeting, type MeetingSession } from '../../src/meeting/session.js';
import type { MeetingSubscriber } from '../../src/meeting/subscribe.js';
import {
  MeetingError,
  MeetingState,
  type MeetingErrorCode,
  type MeetingParticipantsView,
  type MeetingPolicy,
  type MeetingState as MeetingStateValue,
} from '../../src/meeting/types.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';
import { FakeMediaDevices, FakeMediaStream, FakeMediaTrack, FakeRTCPeerConnection } from '../helpers/fake-meeting-media.js';

const wsCtor = WebSocket as unknown as typeof globalThis.WebSocket;

function policy(): MeetingPolicy {
  return {
    camera: {
      high: { rid: 'h', width: 640, height: 360, frameRate: 24, maxBitrate: 400_000 },
      low: { rid: 'l', width: 320, height: 180, frameRate: 15, maxBitrate: 120_000 },
    },
    screen: { rid: 'h', width: 1280, height: 720, frameRate: 5, maxBitrate: 500_000 },
    microphone: { codec: 'opus', maxBitrate: 32_000, dtx: true },
    maxHighLayers: { camera: 1, screen: 1 },
    budgetMode: 'normal',
  };
}

function view(): MeetingParticipantsView {
  return {
    byId: {}, byTrack: {}, bySource: {}, activeSpeakerId: null,
    recording: false, budgetMode: 'normal', locked: false, chatDisabled: false,
  };
}

interface Tools {
  recovery: MeetingRecovery;
  context: MeetingRecoveryContext;
  reconnect: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  renew: ReturnType<typeof vi.fn>;
  report: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  setMicrophoneEnabled: ReturnType<typeof vi.fn>;
  stopVideo: ReturnType<typeof vi.fn>;
  stopScreenShare: ReturnType<typeof vi.fn>;
}

function makeTools(): Tools {
  const reconnect = vi.fn(async () => undefined);
  const end = vi.fn();
  const renew = vi.fn();
  const report = vi.fn();
  const reset = vi.fn();
  const restore = vi.fn(async () => ({ status: 'ok' as const }));
  const setMicrophoneEnabled = vi.fn(async () => ({ status: 'ok' as const }));
  const stopVideo = vi.fn(async () => ({ status: 'ok' as const }));
  const stopScreenShare = vi.fn(async () => ({ status: 'ok' as const }));
  const publisher = {
    setMicrophoneEnabled,
    startVideo: vi.fn(async () => ({ status: 'ok' as const })),
    stopVideo,
    startScreenShare: vi.fn(async () => ({ status: 'ok' as const })),
    stopScreenShare,
    selectCamera: vi.fn(async () => ({ status: 'ok' as const })),
    selectMicrophone: vi.fn(async () => ({ status: 'ok' as const })),
    getLocalAudioTrack: vi.fn(() => undefined),
    restore,
    onPolicy: vi.fn(),
    onMode: vi.fn(),
    onMuted: vi.fn(),
    onTerminal: vi.fn(),
    destroy: vi.fn(),
  } as unknown as MeetingPublisher;
  const subscriber = {
    setLayer: vi.fn(async () => ({ status: 'ok' as const })),
    setOutputDevice: vi.fn(async () => ({ status: 'ok' as const })),
    reset,
    onLocalAudioTrack: vi.fn(),
    onLocalTracks: vi.fn(),
    onPolicy: vi.fn(),
    onMode: vi.fn(),
    onTrackPublished: vi.fn(),
    onTrackUnpublished: vi.fn(),
    onSnapshot: vi.fn(),
    onTerminal: vi.fn(),
    destroy: vi.fn(),
    getReceivedTracks: vi.fn(() => []),
    getReceivedTrack: vi.fn(() => undefined),
  } as unknown as MeetingSubscriber;
  const context: MeetingRecoveryContext = {
    reconnect,
    end,
    renew,
    report,
    publisher,
    subscriber,
    getState: () => MeetingState.Connected,
    getPolicy: () => policy(),
    getView: () => view(),
  };
  const recovery = createRecovery(context);
  return {
    recovery, context, reconnect, end, renew, report, reset, restore, setMicrophoneEnabled, stopVideo, stopScreenShare,
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index++) {
    await Promise.resolve();
  }
}

const servers: FakeMeetingServer[] = [];
const sessions: MeetingSession[] = [];

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for recovery condition');
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

function mediaTrack(): FakeMediaTrack {
  const track = new FakeMediaTrack('audio', 'mic');
  return track;
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try { session.destroy(); } catch { /* already closed */ }
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeRTCPeerConnection.reset();
  for (const server of servers.splice(0)) {
    await server.stop();
  }
});

describe('recovery controller', () => {
  it('resets, reconnects and restores in order, and leaves what is live to the publisher', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await flush();
    expect(tools.reconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reset).toHaveBeenCalledTimes(1);
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.restore).toHaveBeenCalledTimes(1);
    expect(tools.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(tools.stopVideo).not.toHaveBeenCalled();
    expect(tools.stopScreenShare).not.toHaveBeenCalled();
    expect(tools.end).not.toHaveBeenCalled();
    expect(tools.reset.mock.invocationCallOrder[0]).toBeLessThan(tools.reconnect.mock.invocationCallOrder[0]!);
    expect(tools.reconnect.mock.invocationCallOrder[0]).toBeLessThan(tools.restore.mock.invocationCallOrder[0]!);

    tools.recovery.onConnected();
    tools.recovery.destroy();
  });

  it('delays the first reconnect attempt and cancels it on destroy', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS - 1);
    await flush();
    expect(tools.reconnect).not.toHaveBeenCalled();
    tools.recovery.destroy();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS * 4);
    expect(tools.reconnect).not.toHaveBeenCalled();
    expect(tools.restore).not.toHaveBeenCalled();
  });

  it('retries retryable failures with exponential backoff and caps the delay', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.reconnect.mockRejectedValue(new MeetingError('unavailable', 'down'));
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.restore).not.toHaveBeenCalled();
    expect(tools.end).not.toHaveBeenCalled();

    let delay = RECOVERY_BASE_DELAY_MS;
    for (let attempt = 2; attempt <= 6; attempt++) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      await flush();
      expect(tools.reconnect).toHaveBeenCalledTimes(attempt - 1);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(tools.reconnect).toHaveBeenCalledTimes(attempt);
      delay = Math.min(RECOVERY_MAX_DELAY_MS, delay * 2);
    }
    expect(delay).toBe(RECOVERY_MAX_DELAY_MS);
    // The next retry is capped at the maximum delay, then succeeds and resets the counter.
    tools.reconnect.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(RECOVERY_MAX_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(7);
    expect(tools.restore).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // A later failure starts again from the first delay, then the base delay.
    tools.reconnect.mockRejectedValueOnce(new MeetingError('unavailable', 'down again'));
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost again' });
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(RECOVERY_BASE_DELAY_MS - 1);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(9);
    tools.recovery.destroy();
    await vi.advanceTimersByTimeAsync(RECOVERY_MAX_DELAY_MS * 4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a failed media restore or non-MeetingError as retryable and keeps trying', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.restore.mockResolvedValueOnce({ status: 'failed', reason: 'publish failed', originalError: new Error('x') });
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.restore).toHaveBeenCalledTimes(1);
    expect(tools.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RECOVERY_BASE_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(2);
    expect(tools.restore).toHaveBeenCalledTimes(2);
    expect(tools.end).not.toHaveBeenCalled();

    tools.reconnect.mockRejectedValueOnce(new Error('socket conflict'));
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost second time' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    tools.recovery.destroy();
  });

  it('treats removed, ended, unauthorized, full/locked/blocked and refused answers as terminal', async () => {
    vi.useFakeTimers();
    const codes: MeetingErrorCode[] = [
      'removed', 'ended', 'unauthorized', 'room_full', 'locked', 'budget_blocked', 'not_allowed', 'not_configured',
    ];
    for (const code of codes) {
      const tools = makeTools();
      tools.reconnect.mockRejectedValue(new MeetingError(code, `reason-${code}`, 403));
      tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
      await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
      await flush();
      expect(tools.end, code).toHaveBeenCalledTimes(1);
      const error = tools.end.mock.calls[0]?.[0] as MeetingError;
      expect(error.code, code).toBe(code);
      expect(error.message, code).toBe(`reason-${code}`);
      expect(tools.restore, code).not.toHaveBeenCalled();
      expect(tools.reconnect, code).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount(), code).toBe(0);
      tools.recovery.onDisconnected({ code: 4000, reason: 'again' });
      await flush();
      expect(tools.reconnect, code).toHaveBeenCalledTimes(1);
      tools.recovery.destroy();
    }
  });

  it('keeps retrying rate limits, conflicts and audio-only budget responses', async () => {
    for (const code of ['rate_limited', 'conflict', 'budget_audio_only', 'unavailable'] as const) {
      vi.useFakeTimers();
      const tools = makeTools();
      tools.reconnect.mockRejectedValueOnce(new MeetingError(code, 'retry'));
      tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
      await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
      await flush();
      expect(tools.end, code).not.toHaveBeenCalled();
      expect(vi.getTimerCount(), code).toBe(1);
      tools.recovery.destroy();
      await flush();
    }
  });

  it('cancels a scheduled retry on destroy and ignores a reconnect that finishes after destroy', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.reconnect.mockRejectedValueOnce(new MeetingError('unavailable', 'down'));
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    tools.recovery.destroy();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RECOVERY_MAX_DELAY_MS * 2);
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.end).not.toHaveBeenCalled();

    let resolveReconnect!: () => void;
    const pending = makeTools();
    pending.reconnect.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveReconnect = resolve; }));
    pending.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(pending.reconnect).toHaveBeenCalledTimes(1);
    pending.recovery.destroy();
    resolveReconnect();
    await flush();
    expect(pending.restore).not.toHaveBeenCalled();
    expect(pending.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(pending.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails an attempt whose createSession request never settles and retries after backoff', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    const signaling = new MeetingSignaling({
      url: 'https://example.com',
      token: 't',
      fetch: (() => new Promise<Response>(() => undefined)) as typeof fetch,
    });
    tools.reconnect.mockImplementation(async () => {
      await signaling.createSession();
    });
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.restore).not.toHaveBeenCalled();
    expect(tools.end).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(MEETING_REQUEST_TIMEOUT_MS - 1);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.end).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RECOVERY_BASE_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(2);
    expect(tools.restore).not.toHaveBeenCalled();
    tools.recovery.destroy();
    signaling.cancelPending();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('queues a disconnect that arrives while an attempt is in flight', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    let resolveFirst!: () => void;
    tools.reconnect.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }));
    tools.recovery.onDisconnected({ code: 4000, reason: 'first' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    tools.recovery.onDisconnected({ code: 4000, reason: 'second' });
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    resolveFirst();
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(2);
    expect(tools.restore).toHaveBeenCalled();
    tools.recovery.destroy();
  });

  it('reports an error thrown by the terminal callback instead of leaving an unhandled rejection', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.reconnect.mockRejectedValue(new MeetingError('unauthorized', 'no'));
    const reported: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => { reported.push(error); });
    tools.end.mockImplementation(() => { throw new Error('listener failed'); });
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toBe('listener failed');
  });

  it('holds a scheduled attempt while suspended and runs it after resume', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    tools.recovery.suspend();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS * 4);
    await flush();
    expect(tools.reconnect).not.toHaveBeenCalled();
    tools.recovery.resume();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    expect(tools.restore).toHaveBeenCalledTimes(1);
    tools.recovery.destroy();
  });

  it('holds a disconnect that arrives while suspended and retries after resume, then with backoff', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.reconnect.mockRejectedValue(new MeetingError('unavailable', 'down'));
    tools.recovery.suspend();
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_MAX_DELAY_MS * 2);
    await flush();
    expect(tools.reconnect).not.toHaveBeenCalled();
    expect(tools.end).not.toHaveBeenCalled();
    tools.recovery.resume();
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    // The failed attempt continues the normal backoff from the base delay.
    await vi.advanceTimersByTimeAsync(RECOVERY_BASE_DELAY_MS - 1);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(2);
    tools.recovery.destroy();
  });

  it('does not start a queued attempt mid-flight when a suspend arrives during it', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    let resolveFirst!: () => void;
    tools.reconnect.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }));
    tools.recovery.onDisconnected({ code: 4000, reason: 'first' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    // A second loss queues behind the in-flight attempt, then the page may leave.
    tools.recovery.onDisconnected({ code: 4000, reason: 'second' });
    tools.recovery.suspend();
    resolveFirst();
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(1);
    tools.recovery.resume();
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(tools.reconnect).toHaveBeenCalledTimes(2);
    tools.recovery.destroy();
  });

  it('ignores suspend and resume once destroyed or after the hold released nothing', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await flush();
    tools.recovery.suspend();
    tools.recovery.destroy();
    expect(vi.getTimerCount()).toBe(0);
    tools.recovery.resume();
    await vi.advanceTimersByTimeAsync(RECOVERY_MAX_DELAY_MS * 2);
    await flush();
    expect(tools.reconnect).not.toHaveBeenCalled();
    expect(tools.end).not.toHaveBeenCalled();

    // A suspend without anything pending just parks the controller; resume starts nothing.
    const idle = makeTools();
    idle.recovery.suspend();
    idle.recovery.suspend();
    idle.recovery.resume();
    idle.recovery.resume();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(idle.reconnect).not.toHaveBeenCalled();
    idle.recovery.onDisconnected({ code: 4000, reason: 'after resume' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    await flush();
    expect(idle.reconnect).toHaveBeenCalledTimes(1);
    idle.recovery.destroy();
  });
});

describe('media that is lost', () => {
  it('is replaced at once, then with growing waits, and is reported twice at most', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    tools.recovery.onMediaLost('receive');
    expect(tools.renew).toHaveBeenCalledTimes(1);
    tools.recovery.onMediaLost('receive');
    expect(tools.renew).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MEDIA_RETRY_BASE_DELAY_MS);
    expect(tools.renew).toHaveBeenCalledTimes(2);
    for (let index = 0; index < 8; index += 1) tools.recovery.onMediaLost('receive');
    await vi.advanceTimersByTimeAsync(MEDIA_RETRY_MAX_DELAY_MS);
    expect(tools.renew).toHaveBeenCalledTimes(3);
    tools.recovery.onMediaLost('receive');
    await vi.advanceTimersByTimeAsync(MEDIA_RETRY_MAX_DELAY_MS - 1);
    expect(tools.renew).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(tools.renew).toHaveBeenCalledTimes(4);
    expect(tools.report.mock.calls.map(([error]) => (error as MeetingError).message)).toEqual([
      'The meeting media connection was lost.',
      'The meeting media connection could not be established. The network may block it.',
    ]);
    tools.recovery.onMediaConnected('receive');
    tools.recovery.onMediaLost('receive');
    expect(tools.renew).toHaveBeenCalledTimes(5);
    expect(tools.report).toHaveBeenCalledTimes(3);
    tools.recovery.destroy();
  });

  it('counts the sides apart and reports one failure of both once', () => {
    const tools = makeTools();
    tools.recovery.onMediaLost('publish');
    tools.recovery.onMediaLost('receive');
    expect(tools.report).toHaveBeenCalledTimes(1);
    tools.recovery.onMediaConnected('publish');
    tools.recovery.onMediaLost('receive');
    expect(tools.report).toHaveBeenCalledTimes(2);
    tools.recovery.destroy();
  });

  it('reports media diagnostics with the side and defaults when the browser has none', async () => {
    const tools = makeTools();
    const details = {
      everConnected: true,
      connectionState: 'failed',
      iceConnectionState: 'failed',
      negotiationAgeMs: 1200,
      localCandidates: [{ type: 'host', protocol: 'udp', addressFamily: 'ipv4' as const, count: 1 }],
      remoteCandidates: [],
      pairTried: true,
    };
    tools.recovery.onMediaLost('receive', Promise.resolve(details));
    expect(tools.renew).toHaveBeenCalledTimes(1);
    await flush();
    const error = tools.report.mock.calls[0]?.[0] as MeetingError;
    expect(error).toBeInstanceOf(MeetingError);
    expect(error.media).toEqual({ side: 'receive', ...details });
    tools.recovery.destroy();

    const fallback = makeTools();
    fallback.recovery.onMediaLost('publish');
    const fallbackError = fallback.report.mock.calls[0]?.[0] as MeetingError;
    expect(fallbackError.media).toEqual({
      side: 'publish',
      everConnected: false,
      connectionState: 'unknown',
      iceConnectionState: 'unknown',
      negotiationAgeMs: null,
      localCandidates: [],
      remoteCandidates: [],
      pairTried: false,
    });
    fallback.recovery.destroy();
  });

  it('does not report diagnostics that arrive after destroy', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    let resolve!: (value: {
      everConnected: boolean; connectionState: string; iceConnectionState: string;
      negotiationAgeMs: number | null; localCandidates: []; remoteCandidates: []; pairTried: boolean;
    }) => void;
    const pending = new Promise<Parameters<typeof resolve>[0]>((yes) => { resolve = yes; });
    tools.recovery.onMediaLost('receive', pending);
    tools.recovery.destroy();
    resolve({
      everConnected: false, connectionState: 'failed', iceConnectionState: 'failed',
      negotiationAgeMs: 0, localCandidates: [], remoteCandidates: [], pairTried: false,
    });
    await flush();
    expect(tools.report).not.toHaveBeenCalled();
  });

  it('is replaced after an attempt that is under way, and by any attempt that starts', async () => {
    vi.useFakeTimers();
    const tools = makeTools();
    let finish: () => void = () => undefined;
    tools.reconnect.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(RECOVERY_FIRST_DELAY_MS);
    tools.recovery.onMediaLost('receive');
    expect(tools.renew).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(tools.renew).toHaveBeenCalledTimes(1);

    tools.recovery.onMediaLost('receive');
    tools.recovery.onDisconnected({ code: 4000, reason: 'lost' });
    await vi.advanceTimersByTimeAsync(MEDIA_RETRY_MAX_DELAY_MS);
    expect(tools.reconnect).toHaveBeenCalledTimes(2);
    expect(tools.renew).toHaveBeenCalledTimes(1);

    tools.recovery.onMediaLost('receive');
    tools.recovery.destroy();
    tools.recovery.onMediaLost('receive');
    await vi.advanceTimersByTimeAsync(MEDIA_RETRY_MAX_DELAY_MS);
    expect(tools.renew).toHaveBeenCalledTimes(1);
  });
});

describe('session recovery and terminal cleanup', () => {
  async function startServer(): Promise<FakeMeetingServer> {
    const server = new FakeMeetingServer();
    await server.start();
    servers.push(server);
    return server;
  }

  async function openAudioSession(server: FakeMeetingServer): Promise<{ session: MeetingSession; track: FakeMediaTrack; media: FakeMediaDevices }> {
    const media = new FakeMediaDevices();
    const track = mediaTrack();
    media.queueAudio(new FakeMediaStream([track]));
    vi.stubGlobal('navigator', { mediaDevices: media });
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const instancesBefore = FakeRTCPeerConnection.instances.length;
    const publishesBefore = server.requestsFor('publish').length;
    const session = await Meeting.connect({
      url: server.url,
      token: server.token,
      audio: true,
      webSocket: wsCtor,
    });
    sessions.push(session);
    await server.waitForHello();
    await waitFor(() => server.requestsFor('publish').length === publishesBefore + 1 &&
      FakeRTCPeerConnection.instances.length === instancesBefore + 1);
    return { session, track, media };
  }

  it('reconnects the event socket with a fresh snapshot and restores publications once', async () => {
    const server = await startServer();
    const { session, track } = await openAudioSession(server);
    const errors: MeetingError[] = [];
    const states: MeetingStateValue[] = [];
    session.on('error', (error) => errors.push(error));
    session.on('state', (state) => states.push(state));
    const firstPc = FakeRTCPeerConnection.instances[0]!;
    const initialEntries = server.snapshot.participants.length;
    server.snapshot = {
      ...server.snapshot,
      participants: [
        ...server.snapshot.participants,
        {
          id: 'p2', displayName: 'Bob', role: 'member',
          state: { micMuted: false, cameraOff: false, hand: false, speaking: false },
        },
      ],
    };

    server.closeSockets(4000, 'network lost');
    await waitFor(() => server.hellos.length === 2 && server.requestsFor('session').length === 2 &&
      server.requestsFor('publish').length === 2 && session.state === MeetingState.Connected);
    expect(session.state).toBe(MeetingState.Connected);
    expect(states).toContain(MeetingState.Reconnecting);
    expect(states.at(-1)).toBe(MeetingState.Connected);
    expect(errors[0]?.code).toBe('unavailable');
    expect(errors[0]?.message).toBe('network lost');
    expect(session.participants.byId.p2?.displayName).toBe('Bob');
    expect(server.snapshot.participants).toHaveLength(initialEntries + 1);
    expect(firstPc.closeCalls).toBe(1);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(FakeRTCPeerConnection.instances[1]!.closeCalls).toBe(0);
    expect(track.stopCount).toBe(0);
    expect(server.requestsFor('publish')).toHaveLength(2);
    expect(server.lastRequest('publish')?.body).toMatchObject({ tracks: [{ source: 'mic' }] });
    session.destroy();
  });

  it('stops capture and closes connections when removed or ended arrives', async () => {
    for (const type of ['removed', 'ended'] as const) {
      const server = await startServer();
      const { session, track } = await openAudioSession(server);
      const seen: Array<string | undefined> = [];
      session.on('error', () => undefined);
      if (type === 'removed') session.on('removed', (reason) => seen.push(reason));
      else session.on('ended', (reason) => seen.push(reason));
      const pc = FakeRTCPeerConnection.instances[0]!;
      const states: MeetingStateValue[] = [];
      session.on('state', (state) => states.push(state));
      server.sendEvent(type, { reason: `${type} by host` });
      await waitFor(() => session.state === MeetingState.Closed);
      expect(seen).toEqual([`${type} by host`]);
      expect(states.at(-1)).toBe(MeetingState.Closed);
      expect(track.stopCount).toBe(1);
      expect(pc.closeCalls).toBe(1);
      expect(server.hellos).toHaveLength(1);
    }
  });

  it('ends cleanly and exposes the reason when reconnect is unauthorized or blocked', async () => {
    for (const [status, code, message] of [
      [401, 'unauthorized', 'token expired'],
      [403, 'budget_blocked', 'no funds'],
      [403, 'not_configured', 'meetings not configured'],
      [404, 'ended', 'meeting ended'],
      [409, 'removed', 'removed from room'],
    ] as const) {
      const server = await startServer();
      const { session, track } = await openAudioSession(server);
      const errors: MeetingError[] = [];
      session.on('error', (error) => errors.push(error));
      const pc = FakeRTCPeerConnection.instances[0]!;
      server.failNext('session', status, code, message);
      server.closeSockets(4000, 'network lost');
      await waitFor(() => session.state === MeetingState.Closed);
      expect(session.state, code).toBe(MeetingState.Closed);
      expect(errors.at(-1)?.code, code).toBe(code);
      expect(errors.at(-1)?.message, code).toBe(message);
      expect(track.stopCount, code).toBe(1);
      expect(pc.closeCalls, code).toBe(1);
      expect(server.hellos).toHaveLength(1);
      expect(server.requestsFor('session')).toHaveLength(2);
    }
  });

  it('closes everything when destroyed during a reconnect backoff', async () => {
    const server = await startServer();
    const { session, track } = await openAudioSession(server);
    session.on('error', () => undefined);
    const pc = FakeRTCPeerConnection.instances[0]!;
    server.failNext('session', 503, 'unavailable', 'down');
    server.closeSockets(4000, 'network lost');
    await waitFor(() => server.requestsFor('session').length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    session.destroy();
    expect(session.state).toBe(MeetingState.Closed);
    expect(track.stopCount).toBe(1);
    expect(pc.closeCalls).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(server.requestsFor('session')).toHaveLength(2);
    expect(server.hellos).toHaveLength(1);
  });

  it('restores publications while a capture waits on the user and publishes the late track once', async () => {
    const server = await startServer();
    const { session, track, media } = await openAudioSession(server);
    session.on('error', () => undefined);
    const firstPc = FakeRTCPeerConnection.instances[0]!;
    const camera = new FakeMediaTrack('video', 'late-camera');
    const sources = (): string[][] => server.requestsFor('publish').map((request) =>
      (request.body as { tracks: Array<{ source: string }> }).tracks.map((item) => item.source));
    let grant!: (stream: FakeMediaStream) => void;
    media.queueVideo(new Promise<FakeMediaStream>((resolve) => { grant = resolve; }));
    const starting = session.startVideo();
    await waitFor(() => media.calls.length === 2);

    server.closeSockets(4000, 'network lost');
    await waitFor(() => server.hellos.length === 2 && sources().length === 2 && session.state === MeetingState.Connected);
    expect(sources()).toEqual([['mic'], ['mic']]);
    expect(firstPc.closeCalls).toBe(1);
    expect(track.stopCount).toBe(0);
    expect(media.calls).toHaveLength(2);

    grant(new FakeMediaStream([camera]));
    expect(await starting).toEqual({ status: 'ok' });
    await waitFor(() => sources().length === 3);
    expect(sources()).toEqual([['mic'], ['mic'], ['mic', 'camera']]);
    expect(camera.stopCount).toBe(0);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(FakeRTCPeerConnection.instances[1]!.transceivers.map((item) => item.sender.track)).toEqual([track, camera]);
    session.destroy();
    expect(camera.stopCount).toBe(1);
    expect(track.stopCount).toBe(1);
  });
});
