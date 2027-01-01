// The playback paths a call's wiring does not reach on its own: a stop that
// lands before the refusal, a gesture on audio that is already playing, and a
// sink choice that fails after the stop.

import { afterEach, describe, expect, it, vi } from 'vitest';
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

  describe('a key press that is no user gesture', () => {
    const refused = new DOMException('A user gesture is required', 'NotAllowedError');
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const begin = (audio: object, deviceId = '') => {
      const document = fakeDocument();
      vi.stubGlobal('document', document);
      const report = vi.fn();
      const stop = startPlayback({ paused: true, ...audio } as unknown as HTMLAudioElement, deviceId, report);
      return { document, report, stop };
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each(['click', 'keydown'])('leaves the audio waiting for the next %s', async (gesture) => {
      const play = vi.fn().mockRejectedValueOnce(refused).mockRejectedValueOnce(refused).mockResolvedValue(undefined);
      const { document, report } = begin({ play });
      await settle();
      document.dispatch('keydown');
      await settle();
      expect(play).toHaveBeenCalledTimes(2);
      document.dispatch(gesture);
      await settle();
      expect(play).toHaveBeenCalledTimes(3);
      expect(report).toHaveBeenCalledOnce();
      expect(document.count('click') + document.count('keydown')).toBe(0);
    });

    it('leaves the chosen speaker waiting for the next click', async () => {
      const setSinkId = vi.fn().mockRejectedValueOnce(refused).mockRejectedValueOnce(refused).mockResolvedValue(undefined);
      const { document, report } = begin({ play: vi.fn().mockResolvedValue(undefined), setSinkId, sinkId: '' }, 'headset');
      await settle();
      document.dispatch('keydown');
      await settle();
      document.dispatch('click');
      await settle();
      expect(setSinkId).toHaveBeenCalledTimes(3);
      expect(report).not.toHaveBeenCalled();
    });

    it('is waited out a few times, and a refused click ends it', async () => {
      const play = vi.fn().mockRejectedValue(refused);
      const { document, report } = begin({ play });
      await settle();
      for (let i = 0; i < 20; i += 1) {
        document.dispatch('keydown');
        await settle();
      }
      expect(play).toHaveBeenCalledTimes(6);
      expect(report).toHaveBeenCalledOnce();
      expect(document.count('keydown')).toBe(0);
      expect(document.count('click')).toBe(1);

      document.dispatch('click');
      await settle();
      expect(play).toHaveBeenCalledTimes(7);
      expect(report).toHaveBeenCalledTimes(2);
      expect(document.count('click')).toBe(0);
    });

    it('does not hide another failure, and a stop ends the wait', async () => {
      const broken = vi.fn().mockRejectedValueOnce(refused).mockRejectedValue(new DOMException('Broken', 'NotSupportedError'));
      const failing = begin({ play: broken });
      await settle();
      failing.document.dispatch('keydown');
      await settle();
      expect(failing.report).toHaveBeenCalledTimes(2);
      expect(failing.document.count('click')).toBe(0);

      const waiting = begin({ play: vi.fn().mockRejectedValue(refused) });
      await settle();
      waiting.document.dispatch('keydown');
      await settle();
      waiting.stop();
      expect(waiting.document.count('click') + waiting.document.count('keydown')).toBe(0);
    });
  });

  describe('a speaker that needs a gesture', () => {
    const refused = new DOMException('A user gesture is required', 'NotAllowedError');
    const start = (setSinkId: ReturnType<typeof vi.fn>) => {
      const audio = { play: vi.fn().mockResolvedValue(undefined), setSinkId, sinkId: '', paused: false };
      const document = fakeDocument();
      vi.stubGlobal('document', document);
      const report = vi.fn();
      const stop = startPlayback(audio as unknown as HTMLAudioElement, 'headset', report);
      return { audio, document, report, stop };
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('is chosen on the next click, and the audio plays meanwhile without an error', async () => {
      const setSinkId = vi.fn().mockRejectedValueOnce(refused).mockResolvedValue(undefined);
      const { audio, document, report } = start(setSinkId);
      await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
      expect(setSinkId).toHaveBeenCalledOnce();

      document.dispatch('click');
      document.dispatch('keydown');
      expect(setSinkId.mock.calls).toEqual([['headset'], ['headset']]);
      expect(audio.play).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
    });

    it('is reported when it is refused again', async () => {
      const { audio, document, report } = start(vi.fn().mockRejectedValue(refused));
      await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
      document.dispatch('click');
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
      expect(report.mock.calls[0][0]).toMatchObject({ explanation: 'Could not select the audio output.', originalError: refused });
      expect(document.count('click')).toBe(0);
    });

    it('is left alone when another one was chosen since, or the call is over', async () => {
      const setSinkId = vi.fn().mockRejectedValue(refused);
      const { audio, document } = start(setSinkId);
      await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
      audio.sinkId = 'loudspeaker';
      document.dispatch('click');
      expect(setSinkId).toHaveBeenCalledOnce();

      const other = start(vi.fn().mockRejectedValue(refused));
      await vi.waitFor(() => expect(other.audio.play).toHaveBeenCalledOnce());
      other.stop();
      expect(other.document.count('click')).toBe(0);
    });
  });
});
