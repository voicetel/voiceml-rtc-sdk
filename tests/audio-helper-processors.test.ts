import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { AudioHelper } from '../src/media/audio-helper.js';
import type { AudioProcessor, AudioSink } from '../src/media/audio-helper.js';
import { settled } from './helpers/fake-transport.js';

// The ownership of the streams the audio processors make: a creation that
// is still running when its processor is removed, replaced or the helper is
// destroyed must be torn down through the processor that made it, and never
// recorded where no cleanup could reach it.
//
// The sinks here report a call in progress: a local processor added with
// nothing chosen acquires the default microphone only then, as the restart
// of the input streams does for the default input a call has open.

const device = (kind: MediaDeviceKind, deviceId: string, label = deviceId): MediaDeviceInfo =>
  ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo;

const MIC = device('audioinput', 'mic');
const HEADSET_MIC = device('audioinput', 'headset');
const SPEAKER = device('audiooutput', 'speaker');

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

class Track {
  stopped = false;
  enabled = true;
  constructor(readonly source: string) {}
  stop(): void {
    this.stopped = true;
  }
}

interface Stream {
  readonly name: string;
  getTracks(): Track[];
  getAudioTracks(): Track[];
  clone(): Stream;
}

function stream(name: string): Stream {
  const tracks = [new Track(name)];
  return { name, getTracks: () => tracks, getAudioTracks: () => tracks, clone: () => stream(`${name}-c`) };
}

const live = (each: Stream | MediaStream | null): boolean =>
  each !== null && (each as unknown as Stream).getTracks().some((track) => !track.stopped);

interface Rig {
  helper: AudioHelper;
  getUserMedia: Mock<() => Promise<Stream>>;
  streams: Stream[];
  heldInputs: MediaStream[];
  /** Holds the next getUserMedia until released. */
  holdNextCapture(): () => void;
}

async function makeRig(devices: MediaDeviceInfo[] = [MIC, SPEAKER]): Promise<Rig> {
  vi.stubGlobal('HTMLAudioElement', class {});
  const streams: Stream[] = [];
  let gate: Promise<void> | null = null;
  const getUserMedia = vi.fn(async (): Promise<Stream> => {
    const wait = gate;
    gate = null;
    const made = stream(`raw-${streams.length}`);
    streams.push(made);
    if (wait) {
      await wait;
    }
    return made;
  });
  const media = {
    enumerateDevices: vi.fn(async () => devices),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getUserMedia,
  };
  const heldInputs: MediaStream[] = [];
  const sink: AudioSink = {
    useInput: async () => undefined,
    useOutput: async () => undefined,
    useInputStream: async (acquisition) => {
      heldInputs.push(await acquisition);
    },
    clearInput: async () => undefined,
    // A call is up: see the note at the top.
    busy: () => true,
    rerouteRemote: async () => undefined,
  };
  const helper = new AudioHelper(media as unknown as MediaDevices, sink);
  await settled();
  const holdNextCapture = (): (() => void) => {
    const release = deferred<void>();
    gate = release.promise;
    return () => release.resolve();
  };
  return { helper, getUserMedia, streams, heldInputs, holdNextCapture };
}

interface Processor extends AudioProcessor {
  createProcessedStream: Mock<(stream: MediaStream) => Promise<MediaStream>>;
  destroyProcessedStream: Mock<(stream: MediaStream) => Promise<void>>;
  made: Stream[];
  /** Holds the next createProcessedStream until released. */
  holdNext(): () => void;
}

function processor(name: string): Processor {
  const made: Stream[] = [];
  let gate: Promise<void> | null = null;
  return {
    made,
    createProcessedStream: vi.fn(async () => {
      const wait = gate;
      gate = null;
      const out = stream(`${name}-${made.length}`);
      made.push(out);
      if (wait) {
        await wait;
      }
      return out as unknown as MediaStream;
    }),
    destroyProcessedStream: vi.fn(async () => undefined),
    holdNext() {
      const release = deferred<void>();
      gate = release.promise;
      return () => release.resolve();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('local processor creation is owned by its generation', () => {
  it('removed while the microphone opens: the processor is never used and nothing is left', async () => {
    const { helper, holdNextCapture, streams } = await makeRig();
    const p = processor('p');
    const release = holdNextCapture();
    const added = helper.addProcessor(p);
    await settled();

    const removed = helper.removeProcessor(p);
    release();
    await added;
    await removed;

    expect(p.createProcessedStream).not.toHaveBeenCalled();
    expect(helper.localProcessedStream).toBeNull();
    expect(helper.inputStream).toBe(streams.at(-1));
  });

  it('removed while the processor creates: the late result is destroyed through it, not recorded', async () => {
    const { helper } = await makeRig();
    const p = processor('p');
    const release = p.holdNext();
    const added = helper.addProcessor(p);
    await settled();
    expect(p.createProcessedStream).toHaveBeenCalledOnce();

    const removed = helper.removeProcessor(p);
    release();
    await added;
    await removed;

    const late = p.made[0]!;
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(late);
    expect(live(late)).toBe(false);
    expect(helper.localProcessedStream).toBeNull();
    expect(helper.inputStream).not.toBe(late);
  });

  it('replaced while the processor creates: the newer processor\'s stream stays and the old one is destroyed', async () => {
    const { helper } = await makeRig();
    const first = processor('first');
    const second = processor('second');
    const release = first.holdNext();
    const added = helper.addProcessor(first);
    await settled();

    const removed = helper.removeProcessor(first);
    const replaced = helper.addProcessor(second);
    release();
    await Promise.all([added, removed, replaced]);

    expect(first.destroyProcessedStream).toHaveBeenCalledWith(first.made[0]);
    expect(live(first.made[0]!)).toBe(false);
    expect(helper.localProcessedStream).toBe(second.made.at(-1));
    expect(live(helper.localProcessedStream)).toBe(true);
    // Both the removal and the addition reacquire in turn: every earlier
    // stream of the newer processor was replaced through it, the last kept.
    expect(second.destroyProcessedStream).not.toHaveBeenCalledWith(helper.localProcessedStream);
    for (const earlier of second.made.slice(0, -1)) {
      expect(second.destroyProcessedStream).toHaveBeenCalledWith(earlier);
    }
  });

  it('removed and added back while the processor creates: only the newest creation is kept', async () => {
    const { helper } = await makeRig();
    const p = processor('p');
    const release = p.holdNext();
    const added = helper.addProcessor(p);
    await settled();

    const removed = helper.removeProcessor(p);
    const again = helper.addProcessor(p);
    release();
    await Promise.all([added, removed, again]);

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(helper.localProcessedStream).toBe(p.made.at(-1));
    expect(p.made.at(-1)).not.toBe(p.made[0]);
  });

  it('destroyed while the processor creates: the late result is destroyed and so is the microphone', async () => {
    const { helper, streams } = await makeRig();
    const p = processor('p');
    const release = p.holdNext();
    const added = helper.addProcessor(p);
    await settled();

    helper.destroy();
    release();
    await expect(added).rejects.toThrow();

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(live(streams[0]!)).toBe(false);
    expect(helper.localProcessedStream).toBeNull();
    expect(helper.inputStream).toBeNull();
  });

  it('destroyed while the microphone opens: no processor is called and the microphone is closed', async () => {
    const { helper, holdNextCapture, streams } = await makeRig();
    const p = processor('p');
    const release = holdNextCapture();
    const added = helper.addProcessor(p);
    await settled();

    helper.destroy();
    release();
    await expect(added).rejects.toThrow();

    expect(p.createProcessedStream).not.toHaveBeenCalled();
    expect(live(streams[0]!)).toBe(false);
    expect(helper.inputStream).toBeNull();
  });

  it('a processed stream from a removed processor is still destroyed by destroy()', async () => {
    const { helper } = await makeRig();
    const p = processor('p');
    await helper.addProcessor(p);
    const processed = helper.localProcessedStream;

    helper.destroy();

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
    expect(live(processed)).toBe(false);
  });

  it('a sink that refuses the acquisition gets the processed stream destroyed through its processor', async () => {
    const { helper } = await makeRig();
    const sinkHelper = helper as unknown as { sink: AudioSink };
    sinkHelper.sink.useInputStream = async (acquisition) => {
      await acquisition;
      throw new Error('refused');
    };
    const p = processor('p');

    await expect(helper.addProcessor(p)).rejects.toThrow('refused');

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(helper.localProcessedStream).toBeNull();
  });

  it('a sink that never consumes the acquisition: the late processed stream is destroyed through its processor', async () => {
    const { helper, streams } = await makeRig();
    const sinkHelper = helper as unknown as { sink: AudioSink };
    // Resolves without ever looking at the acquisition, so take() runs
    // before the creation lands and gets nothing to hand out.
    sinkHelper.sink.useInputStream = async () => undefined;
    const p = processor('p');

    await helper.addProcessor(p);
    await settled();

    expect(helper.localProcessedStream).toBeNull();
    expect(helper.inputStream).toBe(streams[0]);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(live(streams[0]!)).toBe(true);
  });
});

describe('remote processor creation is owned by its generation', () => {
  it('removed while the processor creates: the late result is destroyed and the raw stream played', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const release = p.holdNext();
    const raw = stream('caller') as unknown as MediaStream;
    const played = helper.processRemoteStream(raw);
    await settled();

    await helper.removeProcessor(p, true);
    release();

    expect(await played).toBe(raw);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(helper.remoteProcessedStream).toBeNull();
  });

  it('replaced while the processor creates: the old result does not overwrite the newer processor\'s', async () => {
    const { helper } = await makeRig();
    const first = processor('first');
    const second = processor('second');
    await helper.addProcessor(first, true);
    const release = first.holdNext();
    const raw = stream('caller') as unknown as MediaStream;
    const stale = helper.processRemoteStream(raw);
    await settled();

    await helper.removeProcessor(first, true);
    await helper.addProcessor(second, true);
    const fresh = await helper.processRemoteStream(raw);
    release();

    expect(await stale).toBe(raw);
    expect(first.destroyProcessedStream).toHaveBeenCalledWith(first.made[0]);
    expect(helper.remoteProcessedStream).toBe(fresh);
    expect(fresh).toBe(second.made[0]);
    expect(live(fresh)).toBe(true);
  });

  it('destroyed while the processor creates: the late result is destroyed', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const release = p.holdNext();
    const raw = stream('caller') as unknown as MediaStream;
    const played = helper.processRemoteStream(raw);
    await settled();

    helper.destroy();
    release();

    expect(await played).toBe(raw);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(helper.remoteProcessedStream).toBeNull();
  });
});

describe('a local processor is not bypassed while the devices are unknown', () => {
  // A rig whose readings of the devices resolve only when told to, as a
  // browser's first enumerateDevices() can still be running when the
  // application adds a processor.
  async function deferredRig() {
    vi.stubGlobal('HTMLAudioElement', class {});
    const readings: Deferred<MediaDeviceInfo[]>[] = [];
    const listeners = new Set<() => void>();
    const streams: Stream[] = [];
    const getUserMedia = vi.fn(async (): Promise<Stream> => {
      const made = stream(`raw-${streams.length}`);
      streams.push(made);
      return made;
    });
    const media = {
      enumerateDevices: vi.fn(() => {
        const reading = deferred<MediaDeviceInfo[]>();
        readings.push(reading);
        return reading.promise;
      }),
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
      getUserMedia,
    };
    const heldInputs: MediaStream[] = [];
    const sink: AudioSink = {
      useInput: async () => undefined,
      useOutput: async () => undefined,
      useInputStream: async (acquisition) => {
        heldInputs.push(await acquisition);
      },
      clearInput: async () => undefined,
      // A call is up: see the note at the top.
    busy: () => true,
    };
    const helper = new AudioHelper(media as unknown as MediaDevices, sink);
    const devicechange = (): void => listeners.forEach((listener) => listener());
    return { helper, readings, getUserMedia, streams, heldInputs, devicechange };
  }

  it('added right after construction, it waits for the first reading and captures through the processor', async () => {
    const { helper, readings, getUserMedia, streams, heldInputs } = await deferredRig();
    const p = processor('p');

    const added = helper.addProcessor(p);
    await settled();
    expect(getUserMedia).not.toHaveBeenCalled();
    readings[0]!.resolve([MIC, SPEAKER]);
    await added;

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(p.createProcessedStream).toHaveBeenCalledWith(streams[0]);
    expect(helper.inputStream).toBe(p.made[0]);
    expect(heldInputs).toEqual(p.made);
  });

  it('with no microphone listed until permission, the first reading that lists one acquires through it', async () => {
    const { helper, readings, getUserMedia, heldInputs, devicechange } = await deferredRig();
    readings[0]!.resolve([]);
    await settled();
    const p = processor('p');

    await helper.addProcessor(p);
    expect(getUserMedia).not.toHaveBeenCalled();

    devicechange();
    readings[1]!.resolve([MIC, SPEAKER]);
    await settled();

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(p.createProcessedStream).toHaveBeenCalledOnce();
    expect(helper.inputDevice).toBe(MIC);
    expect(helper.inputStream).toBe(p.made[0]);
    // Every stream the calls were handed went through the processor.
    expect(heldInputs).toEqual(p.made);
  });

  it('a processor taken off before the microphone is listed is not used when it is', async () => {
    const { helper, readings, getUserMedia, devicechange } = await deferredRig();
    readings[0]!.resolve([]);
    await settled();
    const p = processor('p');
    await helper.addProcessor(p);
    await helper.removeProcessor(p);

    devicechange();
    readings[1]!.resolve([MIC, SPEAKER]);
    await settled();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(p.createProcessedStream).not.toHaveBeenCalled();
  });

  it('the retry happens once, not on every later reading', async () => {
    const { helper, readings, getUserMedia, devicechange } = await deferredRig();
    readings[0]!.resolve([]);
    await settled();
    await helper.addProcessor(processor('p'));

    devicechange();
    readings[1]!.resolve([MIC, SPEAKER]);
    await settled();
    devicechange();
    readings[2]!.resolve([MIC, SPEAKER]);
    await settled();

    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('a reading that never settles does not hold addProcessor or the selections after it', async () => {
    vi.useFakeTimers();
    try {
      const { helper, readings, getUserMedia } = await deferredRig();
      const p = processor('p');
      let added = false;
      const adding = helper.addProcessor(p).then(() => {
        added = true;
      });
      await vi.advanceTimersByTimeAsync(4999);
      expect(added).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await adding;
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(readings).toHaveLength(1);

      // The turn queue is free again: a later reading that lists a
      // microphone acquires it through the processor.
      void helper.refresh();
      readings[1]!.resolve([MIC, SPEAKER]);
      await vi.advanceTimersByTimeAsync(0);
      expect(getUserMedia).toHaveBeenCalledOnce();
      expect(helper.inputStream).toBe(p.made[0]);
      await helper.setInputDevice('mic');
      expect(helper.inputDevice).toBe(MIC);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a reading that lands within the wait still decides the acquisition', async () => {
    vi.useFakeTimers();
    try {
      const { helper, readings, getUserMedia } = await deferredRig();
      const p = processor('p');
      const adding = helper.addProcessor(p);
      await vi.advanceTimersByTimeAsync(1000);
      readings[0]!.resolve([MIC, SPEAKER]);
      await adding;
      expect(getUserMedia).toHaveBeenCalledOnce();
      expect(helper.inputStream).toBe(p.made[0]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a pass-through processor does not have its source stopped', () => {
  function passThrough(): Processor {
    const p = processor('pass');
    p.createProcessedStream.mockImplementation(async (source: MediaStream) => source);
    return p;
  }

  it('a local processor that hands back the microphone: removal leaves the microphone open', async () => {
    const { helper, streams, getUserMedia } = await makeRig();
    const p = passThrough();
    await helper.addProcessor(p);
    const mic = streams.at(-1)!;
    expect(helper.localProcessedStream).toBe(mic);
    // The reacquisition the removal queues fails: the microphone held is
    // what the calls keep sending, so the teardown must not have stopped it.
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('busy'), { name: 'NotReadableError' }));

    await expect(helper.removeProcessor(p)).rejects.toThrow();

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(mic);
    expect(helper.localProcessedStream).toBeNull();
    expect(helper.inputStream).toBe(mic);
    expect(live(mic)).toBe(true);
  });

  it('a failed reacquisition keeps the live call and later calls on a live processed stream', async () => {
    const { helper, getUserMedia, heldInputs } = await makeRig();
    const p = processor('p');
    await helper.addProcessor(p);
    const processed = helper.localProcessedStream!;
    const callInput = heldInputs.at(-1)!;
    expect(live(processed)).toBe(true);
    expect(live(callInput)).toBe(true);

    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('busy'), { name: 'NotReadableError' }));
    await expect(helper.removeProcessor(p)).rejects.toThrow();

    expect(live(processed)).toBe(true);
    expect(live(callInput)).toBe(true);
    expect(live(helper.inputStream)).toBe(true);
    expect(helper.localProcessedStream).toBe(processed);
    expect(p.destroyProcessedStream).not.toHaveBeenCalledWith(processed);
  });

  it('a local processor that hands back the microphone: destroy() still closes the microphone it held', async () => {
    const { helper, streams } = await makeRig();
    const p = passThrough();
    await helper.addProcessor(p);
    const mic = streams.at(-1)!;

    helper.destroy();

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(mic);
    expect(live(mic)).toBe(false);
  });

  it('a remote processor that hands back the call\'s stream: removal leaves the remote tracks playing', async () => {
    const { helper } = await makeRig();
    const p = passThrough();
    await helper.addProcessor(p, true);
    const remote = stream('call-1') as unknown as MediaStream;
    expect(await helper.processRemoteStream(remote)).toBe(remote);

    await helper.removeProcessor(p, true);

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(remote);
    expect(live(remote)).toBe(true);
  });

  it('a remote processor that hands back the call\'s stream: the call\'s end leaves its tracks alone', async () => {
    const { helper } = await makeRig();
    const p = passThrough();
    await helper.addProcessor(p, true);
    const remote = stream('call-1') as unknown as MediaStream;
    await helper.processRemoteStream(remote);

    helper.retainRemoteStreams([]);

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(remote);
    expect(live(remote)).toBe(true);
  });

  it('a late pass-through result for a removed remote processor leaves the stream it returns playing', async () => {
    const { helper } = await makeRig();
    const p = passThrough();
    await helper.addProcessor(p, true);
    const remote = stream('call-1') as unknown as MediaStream;
    const processing = helper.processRemoteStream(remote);
    await helper.removeProcessor(p, true);

    expect(await processing).toBe(remote);
    expect(live(remote)).toBe(true);
  });
});

describe('a lost microphone takes its processed stream with it', () => {
  const DEFAULT_MIC = device('audioinput', 'default');

  // A rig whose device list changes on demand, measuring the input volume
  // with a fake AudioContext whose frames run when told to.
  async function lossRig(initial: MediaDeviceInfo[]) {
    vi.stubGlobal('HTMLAudioElement', class {});
    const frames: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (callback: () => void): number => frames.push(callback));
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      createAnalyser() {
        return { fftSize: 0, smoothingTimeConstant: 0, frequencyBinCount: 4, getByteFrequencyData: (b: Uint8Array) => b.fill(64) };
      }
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      async close() {
        this.state = 'closed';
      }
    });
    let devices = initial;
    const listeners = new Set<() => void>();
    const streams: Stream[] = [];
    const getUserMedia = vi.fn(async (): Promise<Stream> => {
      const made = stream(`raw-${streams.length}`);
      streams.push(made);
      return made;
    });
    const media = {
      enumerateDevices: vi.fn(async () => devices),
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
      getUserMedia,
    };
    const heldInputs: MediaStream[] = [];
    const sink: AudioSink = {
      useInput: async () => undefined,
      useOutput: async () => undefined,
      useInputStream: async (acquisition) => {
        heldInputs.push(await acquisition);
      },
      clearInput: async () => undefined,
      // A call is up: see the note at the top.
    busy: () => true,
    };
    const helper = new AudioHelper(media as unknown as MediaDevices, sink);
    await settled();
    const plug = async (next: MediaDeviceInfo[]): Promise<void> => {
      devices = next;
      listeners.forEach((listener) => listener());
      await settled();
    };
    const runFrames = (): void => {
      frames.splice(0).forEach((frame) => frame());
    };
    const polling = (): boolean => (helper as unknown as { pollingVolume: boolean }).pollingVolume;
    return { helper, plug, getUserMedia, heldInputs, runFrames, frames, polling };
  }

  it('an explicitly selected sole microphone lost: the processed stream is destroyed and nothing is reported', async () => {
    const { helper, plug } = await lossRig([MIC, SPEAKER]);
    const p = processor('p');
    await helper.setInputDevice('mic');
    await helper.addProcessor(p);
    const processed = helper.localProcessedStream;
    expect(live(processed)).toBe(true);

    await plug([SPEAKER]);

    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
    expect(helper.localProcessedStream).toBeNull();
    expect(live(processed)).toBe(false);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
  });

  it('the default microphone a processor captured lost: the processed stream is destroyed', async () => {
    const { helper, plug } = await lossRig([DEFAULT_MIC, SPEAKER]);
    const p = processor('p');
    await helper.addProcessor(p);
    expect(helper.inputDevice).toBe(DEFAULT_MIC);
    const processed = helper.localProcessedStream;

    await plug([SPEAKER]);

    expect(helper.inputStream).toBeNull();
    expect(live(processed)).toBe(false);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
  });

  it('volume polling stops with the lost processed stream', async () => {
    const { helper, plug, runFrames, frames, polling } = await lossRig([MIC, SPEAKER]);
    const p = processor('p');
    await helper.setInputDevice('mic');
    await helper.addProcessor(p);
    const levels: number[] = [];
    helper.on('inputVolume', (level) => levels.push(level));
    expect(polling()).toBe(true);
    runFrames();
    await settled();
    expect(levels.length).toBe(1);

    await plug([SPEAKER]);
    runFrames();
    await settled();

    expect(polling()).toBe(false);
    expect(frames).toHaveLength(0);
    expect(levels.length).toBe(1);
  });

  it('with a fallback, the fallback is acquired through the processor and the old stream destroyed', async () => {
    const { helper, plug, heldInputs } = await lossRig([MIC, HEADSET_MIC, SPEAKER]);
    const p = processor('p');
    await helper.setInputDevice('headset');
    await helper.addProcessor(p);
    const processed = helper.localProcessedStream;

    await plug([MIC, SPEAKER]);

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
    expect(helper.inputDevice).toBe(MIC);
    expect(helper.inputStream).toBe(p.made.at(-1));
    expect(heldInputs.at(-1)).toBe(p.made.at(-1));
  });

  it('a microphone plugged back in later is acquired through the processor', async () => {
    const { helper, plug, heldInputs } = await lossRig([MIC, SPEAKER]);
    const p = processor('p');
    await helper.setInputDevice('mic');
    await helper.addProcessor(p);
    await plug([SPEAKER]);

    await plug([MIC, SPEAKER]);

    expect(helper.inputDevice).toBe(MIC);
    expect(helper.inputStream).toBe(p.made.at(-1));
    expect(live(helper.inputStream)).toBe(true);
    expect(heldInputs.at(-1)).toBe(p.made.at(-1));
  });
});

describe('remote processed streams are owned per call', () => {
  it('sequential calls: each call\'s end destroys exactly its own processed stream', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const first = stream('call-1') as unknown as MediaStream;
    const second = stream('call-2') as unknown as MediaStream;

    const one = await helper.processRemoteStream(first);
    helper.retainRemoteStreams([]);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(one);
    expect(live(one)).toBe(false);
    expect(helper.remoteProcessedStream).toBeNull();

    const two = await helper.processRemoteStream(second);
    expect(helper.remoteProcessedStream).toBe(two);
    helper.retainRemoteStreams([]);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(two);
    expect(p.destroyProcessedStream).toHaveBeenCalledTimes(2);
  });

  it('overlapping calls: the older call\'s end leaves the newer call\'s stream alone', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const first = stream('call-1') as unknown as MediaStream;
    const second = stream('call-2') as unknown as MediaStream;
    const one = await helper.processRemoteStream(first);
    const two = await helper.processRemoteStream(second);
    expect(helper.remoteProcessedStream).toBe(two);

    helper.retainRemoteStreams([second]);

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(one);
    expect(p.destroyProcessedStream).not.toHaveBeenCalledWith(two);
    expect(live(one)).toBe(false);
    expect(live(two)).toBe(true);
    expect(helper.remoteProcessedStream).toBe(two);
  });

  it('overlapping calls: the newer call\'s end leaves the older one\'s, which is reported again', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const first = stream('call-1') as unknown as MediaStream;
    const second = stream('call-2') as unknown as MediaStream;
    const one = await helper.processRemoteStream(first);
    const two = await helper.processRemoteStream(second);

    helper.retainRemoteStreams([first]);

    expect(live(two)).toBe(false);
    expect(live(one)).toBe(true);
    expect(helper.remoteProcessedStream).toBe(one);
  });

  it('a call that ends while its processing runs gets the late result destroyed', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const raw = stream('call-1') as unknown as MediaStream;
    const release = p.holdNext();
    const played = helper.processRemoteStream(raw);
    await settled();

    helper.retainRemoteStreams([]);
    release();

    expect(await played).toBe(raw);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(p.made[0]);
    expect(live(p.made[0]!)).toBe(false);
    expect(helper.remoteProcessedStream).toBeNull();
  });

  it('processing the same call again replaces and destroys its earlier stream', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const raw = stream('call-1') as unknown as MediaStream;
    const first = await helper.processRemoteStream(raw);

    const again = await helper.processRemoteStream(raw);

    expect(again).not.toBe(first);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(first);
    expect(live(again)).toBe(true);
    expect(helper.remoteProcessedStream).toBe(again);
  });

  it('removing the processor and destroy() reach every call\'s stream, not only the last', async () => {
    const { helper } = await makeRig();
    const p = processor('remote');
    await helper.addProcessor(p, true);
    const one = await helper.processRemoteStream(stream('call-1') as unknown as MediaStream);
    const two = await helper.processRemoteStream(stream('call-2') as unknown as MediaStream);

    await helper.removeProcessor(p, true);

    expect(live(one)).toBe(false);
    expect(live(two)).toBe(false);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(one);
    expect(p.destroyProcessedStream).toHaveBeenCalledWith(two);

    const q = processor('again');
    await helper.addProcessor(q, true);
    const three = await helper.processRemoteStream(stream('call-3') as unknown as MediaStream);
    const four = await helper.processRemoteStream(stream('call-4') as unknown as MediaStream);
    helper.destroy();
    expect(live(three)).toBe(false);
    expect(live(four)).toBe(false);
  });
});

describe('a failed reacquisition leaves the processed stream the calls are sending', () => {
  // A processor set and a microphone chosen: the calls send clones of the
  // processed stream, which must outlive any acquisition that does not commit.
  async function inUse() {
    const rig = await makeRig([MIC, HEADSET_MIC, SPEAKER]);
    const p = processor('p');
    await rig.helper.addProcessor(p);
    await rig.helper.setInputDevice('mic');
    const processed = rig.helper.localProcessedStream;
    const input = rig.helper.inputStream;
    expect(processed).toBe(p.made.at(-1));
    expect(live(processed)).toBe(true);
    p.destroyProcessedStream.mockClear();
    return { ...rig, p, processed, input };
  }

  function expectKept(rig: Awaited<ReturnType<typeof inUse>>): void {
    expect(rig.helper.localProcessedStream).toBe(rig.processed);
    expect(live(rig.processed)).toBe(true);
    expect(rig.p.destroyProcessedStream).not.toHaveBeenCalledWith(rig.processed);
    expect(rig.helper.inputStream).toBe(rig.input);
    expect(rig.helper.inputDevice?.deviceId).toBe('mic');
  }

  it('constraints the microphone refuses: the processed stream and its tracks survive', async () => {
    const rig = await inUse();
    rig.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('over'), { name: 'OverconstrainedError' }));

    await expect(rig.helper.setAudioConstraints({ sampleRate: 1 })).rejects.toThrow();

    expectKept(rig);
    expect(rig.p.destroyProcessedStream).not.toHaveBeenCalled();
  });

  it('another microphone that cannot be read: the processed stream and its tracks survive', async () => {
    const rig = await inUse();
    rig.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('busy'), { name: 'NotReadableError' }));

    await expect(rig.helper.setInputDevice('headset')).rejects.toThrow();

    expectKept(rig);
    expect(rig.p.destroyProcessedStream).not.toHaveBeenCalled();
  });

  it('a sink that refuses: the new processed stream is destroyed and the one in use survives', async () => {
    const rig = await inUse();
    const sinkHelper = rig.helper as unknown as { sink: AudioSink };
    sinkHelper.sink.useInputStream = async (acquisition) => {
      await acquisition;
      throw new Error('nothing changed');
    };

    await expect(rig.helper.setInputDevice('headset')).rejects.toThrow('nothing changed');

    expectKept(rig);
    const refused = rig.p.made.at(-1)!;
    expect(refused).not.toBe(rig.processed);
    expect(rig.p.destroyProcessedStream).toHaveBeenCalledWith(refused);
    expect(live(refused)).toBe(false);
  });

  it('a reacquisition that commits replaces the processed stream and destroys the old one', async () => {
    const rig = await inUse();

    await rig.helper.setInputDevice('headset');

    const next = rig.p.made.at(-1)!;
    expect(next).not.toBe(rig.processed);
    expect(rig.helper.localProcessedStream).toBe(next);
    expect(live(next)).toBe(true);
    expect(rig.p.destroyProcessedStream).toHaveBeenCalledWith(rig.processed);
    expect(live(rig.processed)).toBe(false);
  });

  it('the processed stream in use stays reported while the reacquisition runs', async () => {
    const rig = await inUse();
    const release = rig.holdNextCapture();

    const changing = rig.helper.setInputDevice('headset');
    await settled();
    expect(rig.helper.localProcessedStream).toBe(rig.processed);
    expect(live(rig.processed)).toBe(true);
    release();
    await changing;

    expect(live(rig.processed)).toBe(false);
  });
});
