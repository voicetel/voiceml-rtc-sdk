// The playback paths a call's wiring does not reach on its own: a stop that
// lands before the refusal, a gesture on audio that is already playing, and a
// sink choice that fails after the stop.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaybackError, startPlayback } from '../src/sip/playback.js';

function fakeDocument() {
  const listeners = new Map<string, Set<EventListener>>();
  return Object.assign(new EventTarget(), {
    addEventListener(type: string, listener: EventListener, options?: { signal?: AbortSignal }) {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      listeners.set(type, set);
      options?.signal?.addEventListener('abort', () => set.delete(listener), { once: true });
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(new Event(type));
      }
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  });
}

describe('startPlayback()', () => {
  it('reports nothing when the stop lands before the refusal', async () => {
    let rejectPlay: (error: Error) => void = () => undefined;
    const play = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectPlay = reject;
    }));
    const audio = { play, paused: true };
    const report = vi.fn();
    const stop = startPlayback(audio as unknown as HTMLAudioElement, '', report);

    stop();
    rejectPlay(new DOMException('Gesture required', 'NotAllowedError'));
    await Promise.resolve();
    await Promise.resolve();
    expect(report).not.toHaveBeenCalled();
  });

  it('does not replay on the gesture when the audio is already playing', async () => {
    const blocked = new DOMException('Gesture required', 'NotAllowedError');
    const play = vi.fn()
      .mockRejectedValueOnce(blocked)
      .mockResolvedValue(undefined);
    // paused flips to false once the second play resolves: the element is running.
    const audio = { play, paused: true };
    play.mockImplementation(() => {
      audio.paused = false;
      return Promise.resolve();
    });
    play.mockRejectedValueOnce(blocked);

    const document = fakeDocument();
    vi.stubGlobal('document', document);
    const report = vi.fn();
    const stop = startPlayback(audio as unknown as HTMLAudioElement, '', report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());

    // The element is playing now; the gesture must not replay it.
    audio.paused = false;
    const before = play.mock.calls.length;
    document.dispatch('click');
    expect(play).toHaveBeenCalledTimes(before);
    stop();
    vi.unstubAllGlobals();
  });

  it('reports a sink choice that fails, and plays anyway', async () => {
    const missing = new DOMException('Unavailable', 'NotFoundError');
    const setSinkId = vi.fn().mockRejectedValue(missing);
    const play = vi.fn().mockResolvedValue(undefined);
    const audio = { play, setSinkId, paused: false };
    const report = vi.fn();
    startPlayback(audio as unknown as HTMLAudioElement, 'headset', report);

    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(report.mock.calls[0][0]).toBeInstanceOf(PlaybackError);
    expect(report.mock.calls[0][0].explanation).toBe('Could not select the audio output.');
    expect(setSinkId).toHaveBeenCalledWith('headset');
    expect(play).toHaveBeenCalledOnce();
  });

  it('reports nothing when the sink choice fails after the stop', async () => {
    let rejectSink!: (error: Error) => void;
    const setSinkId = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectSink = reject;
    }));
    const play = vi.fn().mockResolvedValue(undefined);
    const audio = { play, setSinkId, paused: false };
    const report = vi.fn();
    const stop = startPlayback(audio as unknown as HTMLAudioElement, 'headset', report);

    stop();
    rejectSink(new DOMException('Unavailable', 'NotFoundError'));
    await Promise.resolve();
    await Promise.resolve();
    expect(report).not.toHaveBeenCalled();
    // The abort also stopped the play from being attempted.
    expect(play).not.toHaveBeenCalled();
  });

  it('removes its gesture listeners when the stop lands', async () => {
    const blocked = new DOMException('Gesture required', 'NotAllowedError');
    const play = vi.fn().mockRejectedValue(blocked);
    const audio = { play, paused: true };
    const document = fakeDocument();
    vi.stubGlobal('document', document);
    const report = vi.fn();
    const stop = startPlayback(audio as unknown as HTMLAudioElement, '', report);

    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(document.count('click')).toBe(1);
    stop();
    expect(document.count('click')).toBe(0);
    expect(document.count('keydown')).toBe(0);
    vi.unstubAllGlobals();
  });

  describe('an element that may start by itself', () => {
    const blocked = new DOMException('Gesture required', 'NotAllowedError');
    const start = (error: unknown = blocked, readyState = 4) => {
      const audio = Object.assign(new EventTarget(), {
        play: vi.fn().mockRejectedValue(error), paused: true, autoplay: true, readyState,
      });
      const document = fakeDocument();
      vi.stubGlobal('document', document);
      const report = vi.fn();
      const stop = startPlayback(audio as unknown as HTMLAudioElement, '', report);
      return { audio, document, report, stop };
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('raises nothing when it does', async () => {
      const { audio, report } = start();
      await vi.advanceTimersByTimeAsync(1_000);
      audio.paused = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(report).not.toHaveBeenCalled();
    });

    it('is reported once when it stays blocked, and still plays on a click', async () => {
      const { audio, document, report } = start();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(report).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(report).toHaveBeenCalledOnce();
      expect(report.mock.calls[0][0].originalError).toBe(blocked);

      document.dispatch('click');
      expect(audio.play).toHaveBeenCalledTimes(2);
    });

    it('is given its time from when there is audio to play', async () => {
      const { audio, report } = start(blocked, 0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(report).not.toHaveBeenCalled();

      audio.dispatchEvent(new Event('loadeddata'));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(report).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(report).toHaveBeenCalledOnce();
    });

    it('is not reported when the call is over before there is any audio', async () => {
      const { audio, report, stop } = start(blocked, 0);
      await vi.advanceTimersByTimeAsync(0);
      stop();
      audio.dispatchEvent(new Event('loadeddata'));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(report).not.toHaveBeenCalled();
    });

    it('is not reported after the call is over', async () => {
      const { report, stop } = start();
      await vi.advanceTimersByTimeAsync(1_000);
      stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(report).not.toHaveBeenCalled();
    });

    it('is reported at once when it fails for another reason', async () => {
      const { report } = start(new DOMException('No', 'NotSupportedError'));
      await vi.advanceTimersByTimeAsync(0);
      expect(report).toHaveBeenCalledOnce();
    });
  });
});
