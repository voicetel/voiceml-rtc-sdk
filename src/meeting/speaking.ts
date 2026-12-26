// Local speaking detection for a meeting: samples the microphone through a
// Web Audio analyser and reports only transitions between speaking and
// silent, never the raw level.

/** The RMS threshold above which the local microphone counts as speaking. */
export const DEFAULT_SPEAKING_THRESHOLD = 0.02;

/** How often the local microphone is sampled by default. */
export const DEFAULT_SPEAKING_INTERVAL_MS = 200;

export interface SpeakingDetectorOptions {
  threshold?: number;
  intervalMs?: number;
}

interface AudioContextWithWebkit {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

function audioContextConstructor(): typeof AudioContext | undefined {
  const scope = globalThis as unknown as AudioContextWithWebkit;
  const ctor = scope.AudioContext ?? scope.webkitAudioContext;
  return typeof ctor === 'function' ? ctor : undefined;
}

function rmsLevel(data: Uint8Array): number {
  if (data.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const sample of data) {
    const centred = (sample - 128) / 128;
    sum += centred * centred;
  }
  return Math.sqrt(sum / data.length);
}

/** Reports speaking transitions from a microphone track's audio level. */
export class SpeakingDetector {
  private readonly track: MediaStreamTrack;
  private readonly onSpeaking: (speaking: boolean) => void;
  private readonly threshold: number;
  private readonly intervalMs: number;
  private context: AudioContext | undefined;
  private source: MediaStreamAudioSourceNode | undefined;
  private analyser: AnalyserNode | undefined;
  private samples: Uint8Array<ArrayBuffer> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private speaking = false;
  private started = false;

  constructor(track: MediaStreamTrack, onSpeaking: (speaking: boolean) => void, options: SpeakingDetectorOptions = {}) {
    this.track = track;
    this.onSpeaking = onSpeaking;
    this.threshold = options.threshold ?? DEFAULT_SPEAKING_THRESHOLD;
    this.intervalMs = options.intervalMs ?? DEFAULT_SPEAKING_INTERVAL_MS;
  }

  /** Starts sampling; returns false where Web Audio is unavailable. */
  start(): boolean {
    if (this.started) {
      return true;
    }
    const Ctor = audioContextConstructor();
    if (Ctor === undefined || typeof MediaStream !== 'function') {
      return false;
    }
    try {
      this.context = new Ctor();
      this.source = this.context.createMediaStreamSource(new MediaStream([this.track]));
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = 256;
      this.source.connect(this.analyser);
      this.samples = new Uint8Array(this.analyser.fftSize);
      this.started = true;
      this.timer = setInterval(() => this.sample(), this.intervalMs);
      return true;
    } catch {
      this.cleanup();
      return false;
    }
  }

  /** Stops sampling and releases the audio nodes and context. */
  stop(): void {
    const wasSpeaking = this.speaking;
    this.speaking = false;
    this.cleanup();
    if (wasSpeaking) {
      this.onSpeaking(false);
    }
  }

  private sample(): void {
    if (!this.started || this.analyser === undefined || this.samples === undefined) {
      return;
    }
    this.analyser.getByteTimeDomainData(this.samples);
    const speaking = rmsLevel(this.samples) >= this.threshold;
    if (speaking === this.speaking) {
      return;
    }
    this.speaking = speaking;
    this.onSpeaking(speaking);
  }

  private cleanup(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    try {
      this.source?.disconnect();
    } catch {
      // Disconnected nodes are fine.
    }
    this.source = undefined;
    this.analyser = undefined;
    this.samples = undefined;
    this.started = false;
    if (this.context !== undefined) {
      void this.context.close().catch(() => undefined);
      this.context = undefined;
    }
  }
}
