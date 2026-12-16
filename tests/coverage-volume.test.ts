// The volume meter of a call's two directions, including the paths a browser
// without an audio context, or one that refuses it, takes.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { VolumeMeter } from '../src/media/volume.js';

function fakeStream(): MediaStream {
  return {} as MediaStream;
}

interface FakeContextOptions {
  state?: string;
  resumeRejects?: boolean;
  closeRejects?: boolean;
  sourceThrows?: boolean;
}

function installAudioContext({ state = 'running', resumeRejects = false, closeRejects = false, sourceThrows = false }: FakeContextOptions = {}) {
  const closed: number[] = [];
  let resumes = 0;
  const analyser = {
    frequencyBinCount: 4,
    getByteFrequencyData(bins: Uint8Array): void {
      bins.fill(128);
    },
  };
  const source = {
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const context = {
    state,
    createMediaStreamSource: vi.fn(() => {
      if (sourceThrows) throw new Error('no source for this stream');
      return source;
    }),
    resume: vi.fn(() => {
      resumes += 1;
      return resumeRejects ? Promise.reject(new Error('refused')) : Promise.resolve();
    }),
    close: vi.fn(() => {
      closed.push(1);
      return closeRejects ? Promise.reject(new Error('already closed')) : Promise.resolve();
    }),
  };
  class FakeAudioContext {
    state = context.state;
    createMediaStreamSource = context.createMediaStreamSource;
    resume = context.resume;
    close = context.close;
  }
  vi.stubGlobal('AudioContext', FakeAudioContext);
  // AnalyserNode is constructed with the context; the fake's analysers answer fixed bytes.
  vi.stubGlobal('AnalyserNode', class {
    frequencyBinCount = analyser.frequencyBinCount;
    getByteFrequencyData = analyser.getByteFrequencyData;
  });
  return { context, source, resumes: () => resumes };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('VolumeMeter.create()', () => {
  it('answers undefined where the browser has no audio context', () => {
    vi.stubGlobal('AudioContext', undefined);
    expect(VolumeMeter.create(fakeStream(), fakeStream())).toBeUndefined();
  });

  it('answers undefined, closing what it made, where the context refuses to be built', () => {
    class Refusing {
      constructor() {
        throw new Error('refused');
      }
    }
    vi.stubGlobal('AudioContext', Refusing);
    expect(VolumeMeter.create(fakeStream(), fakeStream())).toBeUndefined();
  });

  it('answers undefined where the meters cannot be built, closing the context', () => {
    const closed: unknown[] = [];
    class BadSource {
      createMediaStreamSource(): never {
        throw new Error('no source');
      }
      close(): Promise<void> {
        closed.push(1);
        return Promise.resolve();
      }
    }
    vi.stubGlobal('AudioContext', BadSource);
    expect(VolumeMeter.create(fakeStream(), fakeStream())).toBeUndefined();
    expect(closed).toHaveLength(1);
  });

  it('resumes a context the browser holds suspended, and survives a refusal', async () => {
    const { resumes } = installAudioContext({ state: 'suspended' });
    const meter = VolumeMeter.create(fakeStream(), fakeStream());
    expect(meter).toBeDefined();
    await vi.waitFor(() => expect(resumes()).toBe(1));

    const refusing = installAudioContext({ state: 'suspended', resumeRejects: true });
    const second = VolumeMeter.create(fakeStream(), fakeStream());
    expect(second).toBeDefined();
    await vi.waitFor(() => expect(refusing.resumes()).toBe(1));
  });
});

describe('a meter that measures', () => {
  it('reads both directions, on the volume and level scales', () => {
    installAudioContext();
    const meter = VolumeMeter.create(fakeStream(), fakeStream())!;
    const volumes = meter.read();
    // The fake analyser fills every bin with 128: 128/255 on the volume scale,
    // and that times 32767 on the level scale.
    expect(volumes.input).toBeCloseTo(128 / 255, 5);
    expect(volumes.output).toBeCloseTo(128 / 255, 5);
    expect(volumes.inputLevel).toBeCloseTo((128 / 255) * 32_767, 3);
    expect(volumes.outputLevel).toBeCloseTo((128 / 255) * 32_767, 3);
  });

  it('says whether its context runs', () => {
    installAudioContext({ state: 'running' });
    expect(VolumeMeter.create(fakeStream(), fakeStream())!.running).toBe(true);

    installAudioContext({ state: 'suspended' });
    expect(VolumeMeter.create(fakeStream(), fakeStream())!.running).toBe(false);
  });

  it('closes both meters and the context, surviving a close that refuses', async () => {
    const { source, context } = installAudioContext({ closeRejects: true });
    const meter = VolumeMeter.create(fakeStream(), fakeStream())!;
    meter.close();
    expect(source.disconnect).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled();
  });
});
