import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SPEAKING_INTERVAL_MS, DEFAULT_SPEAKING_THRESHOLD, SpeakingDetector } from '../../src/meeting/speaking.js';
import { FakeMediaStream, FakeMediaTrack } from '../helpers/fake-meeting-media.js';

function asTrack(track: FakeMediaTrack): MediaStreamTrack {
  return track as unknown as MediaStreamTrack;
}

class FakeAnalyser {
  fftSize = 256;
  level = 0;
  getByteTimeDomainData(data: Uint8Array): void {
    const amplitude = Math.round(Math.min(1, Math.max(0, this.level)) * 127);
    data.fill(128 + amplitude);
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static failure: Error | undefined;
  readonly analyser = new FakeAnalyser();
  sourceConnected = false;
  sourceDisconnected = false;
  closed = false;
  closeFailure = false;

  constructor() {
    if (FakeAudioContext.failure !== undefined) throw FakeAudioContext.failure;
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource(_stream: MediaStream): { connect: (node: unknown) => void; disconnect: () => void } {
    return {
      connect: () => { this.sourceConnected = true; },
      disconnect: () => { this.sourceDisconnected = true; },
    };
  }

  createAnalyser(): FakeAnalyser {
    return this.analyser;
  }

  async close(): Promise<void> {
    if (this.closeFailure) throw new Error('close failed');
    this.closed = true;
  }

  static reset(): void {
    FakeAudioContext.instances = [];
    FakeAudioContext.failure = undefined;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeAudioContext.reset();
});

describe('local speaking detection', () => {
  it('reports only transitions and releases its audio nodes on stop', () => {
    vi.useFakeTimers();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const track = new FakeMediaTrack('audio', 'mic');
    const speaking: boolean[] = [];
    const detector = new SpeakingDetector(asTrack(track), (value) => speaking.push(value), { intervalMs: 100, threshold: 0.1 });
    expect(detector.start()).toBe(true);
    expect(detector.start()).toBe(true);
    const context = FakeAudioContext.instances[0]!;
    expect(context.sourceConnected).toBe(true);

    vi.advanceTimersByTime(100);
    expect(speaking).toEqual([]);
    context.analyser.level = 0.8;
    vi.advanceTimersByTime(100);
    expect(speaking).toEqual([true]);
    vi.advanceTimersByTime(100);
    expect(speaking).toEqual([true]);
    context.analyser.level = 0;
    vi.advanceTimersByTime(100);
    expect(speaking).toEqual([true, false]);
    context.analyser.level = 0.8;
    vi.advanceTimersByTime(100);
    expect(speaking).toEqual([true, false, true]);

    detector.stop();
    expect(speaking).toEqual([true, false, true, false]);
    expect(context.sourceDisconnected).toBe(true);
    expect(context.closed).toBe(true);
    vi.advanceTimersByTime(500);
    expect(speaking).toHaveLength(4);
    detector.stop();
    expect(speaking).toHaveLength(4);
    expect(DEFAULT_SPEAKING_INTERVAL_MS).toBe(200);
    expect(DEFAULT_SPEAKING_THRESHOLD).toBe(0.02);
  });

  it('uses webkitAudioContext and returns false where Web Audio is unavailable', () => {
    vi.useFakeTimers();
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', FakeAudioContext);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const detector = new SpeakingDetector(asTrack(new FakeMediaTrack('audio', 'mic')), () => undefined, { intervalMs: 10 });
    expect(detector.start()).toBe(true);
    detector.stop();

    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', undefined);
    expect(new SpeakingDetector(asTrack(new FakeMediaTrack('audio', 'mic')), () => undefined).start()).toBe(false);

    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaStream', undefined);
    expect(new SpeakingDetector(asTrack(new FakeMediaTrack('audio', 'mic')), () => undefined).start()).toBe(false);

    vi.stubGlobal('MediaStream', FakeMediaStream);
    FakeAudioContext.failure = new Error('audio unavailable');
    expect(new SpeakingDetector(asTrack(new FakeMediaTrack('audio', 'mic')), () => undefined).start()).toBe(false);
  });

  it('copes with a close failure and empty samples', () => {
    vi.useFakeTimers();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const contextPromise = vi.spyOn(FakeAudioContext.prototype, 'close');
    const detector = new SpeakingDetector(asTrack(new FakeMediaTrack('audio', 'mic')), () => undefined, { intervalMs: 10 });
    detector.start();
    const context = FakeAudioContext.instances[0]!;
    context.closeFailure = true;
    vi.spyOn(context.analyser, 'getByteTimeDomainData').mockImplementation((data) => {
      data.fill(128);
    });
    detector.stop();
    expect(contextPromise).toHaveBeenCalled();
    contextPromise.mockRestore();

    // A detector whose sample buffer is empty never reports speaking.
    const empty = new SpeakingDetector(asTrack(new FakeMediaTrack('audio', 'mic')), () => undefined, { intervalMs: 10 });
    empty.start();
    const emptyContext = FakeAudioContext.instances[1]!;
    Object.defineProperty(emptyContext.analyser, 'fftSize', { value: 0, writable: true });
    vi.spyOn(emptyContext.analyser, 'getByteTimeDomainData').mockImplementation(() => undefined);
    vi.advanceTimersByTime(20);
    empty.stop();
  });
});
