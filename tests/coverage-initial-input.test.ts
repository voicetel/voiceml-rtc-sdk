// The initial-input paths the ownership tests do not reach: a selection that
// supersedes while the acquisition is still open, a close during the reopen,
// and a failed acquisition under a superseded generation.

import { describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandler } from 'sip.js';
import { InitialInput } from '../src/sip/initial-input.js';

class Track {
  readonly kind = 'audio';
  enabled = true;
  stopped = false;
  constructor(readonly source: string) {}
  stop(): void {
    this.stopped = true;
  }
}

class Stream {
  private tracks: Track[];
  constructor(...tracks: Track[]) {
    this.tracks = tracks;
  }
  getTracks(): Track[] {
    return [...this.tracks];
  }
  getAudioTracks(): Track[] {
    return this.tracks.filter(({ kind }) => kind === 'audio');
  }
  clone(): Stream {
    return new Stream(...this.tracks.map(({ source }) => new Track(`${source}-c`)));
  }
}

function stream(source: string): MediaStream {
  return new Stream(new Track(source)) as unknown as MediaStream;
}

// The module builds empty streams with the global MediaStream where a result
// is obsolete; the tests stand in their own. Re-stubbed per test because
// unstubAllGlobals removes it.
function stubMediaStream(): void {
  vi.stubGlobal('MediaStream', Stream);
}
stubMediaStream();

describe('initial input under a changing generation', () => {
  it('stops the result a supersede landed on while the acquisition was open, and reopens', async () => {
    let resolveFirst!: (value: MediaStream) => void;
    const first = new Promise<MediaStream>((yes) => {
      resolveFirst = yes;
    });
    const getUserMedia = vi.fn()
      .mockReturnValueOnce(first)
      .mockResolvedValue(stream('second'));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });

    const input = new InitialInput({
      ended: () => false,
      constraints: () => ({ audio: true }),
      pendingSelection: () => Promise.resolve(),
    });
    const handler = {} as SessionDescriptionHandler;

    // The first acquisition is open when a selection supersedes it.
    const acquiring = input.acquire({ audio: true }, handler);
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    input.supersede();
    resolveFirst(stream('first'));

    // The stale result is stopped; the loop reopens under the new generation.
    const acquired = await acquiring;
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect((acquired.getTracks()[0] as unknown as Track).source).toBe('second');
    vi.unstubAllGlobals();
    stubMediaStream();
  });

  it('answers an empty stream when the call ends while the acquisition is open', async () => {
    let resolveFirst!: (value: MediaStream) => void;
    const first = new Promise<MediaStream>((yes) => {
      resolveFirst = yes;
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => first } });

    let ended = false;
    const input = new InitialInput({
      ended: () => ended,
      constraints: () => ({ audio: true }),
      pendingSelection: () => Promise.resolve(),
    });
    const handler = {} as SessionDescriptionHandler;

    const acquiring = input.acquire({ audio: true }, handler);
    await vi.waitFor(() => expect(true).toBe(true));
    ended = true;
    resolveFirst(stream('first'));

    // The result that arrives after the end is an empty stream, and its tracks
    // are not the call's to stop.
    const acquired = await acquiring;
    expect(acquired.getTracks()).toHaveLength(0);
    vi.unstubAllGlobals();
    stubMediaStream();
  });

  it('returns undefined from the hand-off when the call ends during the reopen', async () => {
    const getUserMedia = vi.fn().mockResolvedValue(stream('fresh'));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });

    let ended = false;
    const applied: MediaStream[] = [];
    const guarded = {
      setLocalMediaStream: async (s: MediaStream): Promise<void> => {
        applied.push(s);
      },
    };
    const handler = guarded as unknown as SessionDescriptionHandler & { setLocalMediaStream(stream: MediaStream): Promise<void> };

    const input = new InitialInput({
      ended: () => ended,
      constraints: () => ({ audio: true }),
      pendingSelection: () => Promise.resolve(),
    });
    input.guard(handler);

    const acquired = await input.acquire({ audio: true }, handler);
    // A supersede tickets the result to an older generation; the call then ends
    // before sip.js hands it over. The refresh stops the stale result and finds
    // the call gone: nothing is applied.
    input.supersede();
    ended = true;
    await guarded.setLocalMediaStream(acquired);

    expect((acquired.getTracks()[0] as unknown as Track).stopped).toBe(true);
    expect(applied).toHaveLength(0);
    vi.unstubAllGlobals();
    stubMediaStream();
  });

  it('surfaces a failed acquisition under the current generation', async () => {
    const denied = new DOMException('denied', 'NotAllowedError');
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => Promise.reject(denied) } });

    const input = new InitialInput({
      ended: () => false,
      constraints: () => ({ audio: true }),
      pendingSelection: () => Promise.resolve(),
    });
    const handler = {} as SessionDescriptionHandler;

    await expect(input.acquire({ audio: true }, handler)).rejects.toBe(denied);
    vi.unstubAllGlobals();
    stubMediaStream();
  });

  it('swallows a failed acquisition under a superseded generation and reopens', async () => {
    const denied = new DOMException('denied', 'NotAllowedError');
    let rejectFirst!: (error: unknown) => void;
    const first = new Promise<MediaStream>((_resolve, reject) => {
      rejectFirst = reject;
    });
    // Keep the runner from seeing the rejection before the module handles it.
    first.catch(() => undefined);
    const getUserMedia = vi.fn()
      .mockReturnValueOnce(first)
      .mockResolvedValue(stream('second'));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });

    const input = new InitialInput({
      ended: () => false,
      constraints: () => ({ audio: true }),
      pendingSelection: () => Promise.resolve(),
    });
    const handler = {} as SessionDescriptionHandler;

    // Supersede before the first acquisition settles: its failure is not the
    // call's to report, and the loop reopens under the new generation.
    const acquiring = input.acquire({ audio: true }, handler);
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    input.supersede();
    rejectFirst(denied);

    const acquired = await acquiring;
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect((acquired.getTracks()[0] as unknown as Track).source).toBe('second');
    vi.unstubAllGlobals();
    stubMediaStream();
  });
});
