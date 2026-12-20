// How loud the two directions of a call are, measured from their streams
// with the browser's audio analysers.

/** Both volumes, and both levels on the scale samples use. */
export interface Volumes {
  /** 0 to 1. */
  input: number;
  /** 0 to 1. */
  output: number;
  /** 0 to 32767. */
  inputLevel: number;
  /** 0 to 32767. */
  outputLevel: number;
}

const MAX_BYTE = 255;
const MAX_LEVEL = 32_767;

interface Meter {
  read(): { volume: number; level: number };
  close(): void;
}

/**
 * Measures the volumes of two streams.
 */
export class VolumeMeter {
  private readonly context: AudioContext;
  private readonly input: Meter;
  private readonly output: Meter;

  /**
   * Makes a meter, or answers undefined where the browser has no audio
   * context or refuses one. A call goes on without its volumes.
   */
  static create(local: MediaStream, remote: MediaStream): VolumeMeter | undefined {
    if (typeof AudioContext !== 'function') {
      return undefined;
    }

    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      return new VolumeMeter(context, local, remote);
    } catch {
      void context?.close().catch(() => undefined);
      return undefined;
    }
  }

  private constructor(context: AudioContext, local: MediaStream, remote: MediaStream) {
    this.context = context;
    this.input = createMeter(context, local);
    this.output = createMeter(context, remote);
    // A context made outside a user gesture starts suspended, and reads
    // silence until it is resumed.
    if (context.state === 'suspended') {
      void context.resume().catch(() => undefined);
    }
  }

  /** Whether the context runs: one the browser holds suspended hears nothing. */
  get running(): boolean {
    return this.context.state === 'running';
  }

  read(): Volumes {
    const input = this.input.read();
    const output = this.output.read();

    return { input: input.volume, output: output.volume, inputLevel: input.level, outputLevel: output.level };
  }

  close(): void {
    this.input.close();
    this.output.close();
    void this.context.close().catch(() => undefined);
  }
}

/**
 * Measures one stream's volume, for a microphone test that is not part of a
 * call. It uses the same analyser setup as the call's volume meter.
 */
export class LevelMeter {
  private readonly context: AudioContext;
  private readonly meter: Meter;

  /**
   * Makes a meter, or answers undefined where the browser has no audio
   * context or refuses one. Diagnostics report that as unsupported.
   */
  static create(stream: MediaStream): LevelMeter | undefined {
    if (typeof AudioContext !== 'function') {
      return undefined;
    }

    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      return new LevelMeter(context, stream);
    } catch {
      void context?.close().catch(() => undefined);
      return undefined;
    }
  }

  private constructor(context: AudioContext, stream: MediaStream) {
    this.context = context;
    this.meter = createMeter(context, stream);
    // A context made outside a user gesture starts suspended and reads
    // silence until it is resumed.
    if (context.state === 'suspended') {
      void context.resume().catch(() => undefined);
    }
  }

  /** Whether the context runs: one the browser holds suspended hears nothing. */
  get running(): boolean {
    return this.context.state === 'running';
  }

  /** The stream's volume, from 0.0 to 1.0. */
  read(): number {
    return this.meter.read().volume;
  }

  close(): void {
    this.meter.close();
    void this.context.close().catch(() => undefined);
  }
}

// Two analysers per stream: one smoothed, for a volume to show, and one over
// the whole range from silence, for the level a sample carries.
function createMeter(context: AudioContext, stream: MediaStream): Meter {
  const source = context.createMediaStreamSource(stream);
  const shown = new AnalyserNode(context, { fftSize: 32, smoothingTimeConstant: 0.3 });
  const whole = new AnalyserNode(context, {
    fftSize: 32,
    minDecibels: -127,
    maxDecibels: 0,
    smoothingTimeConstant: 0,
  });
  source.connect(shown);
  source.connect(whole);

  const bins = new Uint8Array(shown.frequencyBinCount);
  const average = (analyser: AnalyserNode): number => {
    analyser.getByteFrequencyData(bins);
    return bins.reduce((sum, value) => sum + value, 0) / bins.length / MAX_BYTE;
  };

  return {
    read: () => ({ volume: average(shown), level: average(whole) * MAX_LEVEL }),
    close: () => source.disconnect(),
  };
}
