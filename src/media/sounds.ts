// The sounds a device plays, at the moments 's SDK plays them: a
// ringtone for an incoming call, one sound when a call that was placed is
// connected and another when a call ends, and a tone for each digit sent.
//
// A browser keeps a page silent until the user has clicked or typed in it.
// A sound it refuses is left out with a warning, and nothing else changes.

import { wavUrl } from './tones.js';
import type { Tone } from './tones.js';

/** The names of the sounds, as 's Device.SoundName has them. */
export const SoundName = {
  Incoming: 'incoming',
  Outgoing: 'outgoing',
  Disconnect: 'disconnect',
  Dtmf0: 'dtmf0',
  Dtmf1: 'dtmf1',
  Dtmf2: 'dtmf2',
  Dtmf3: 'dtmf3',
  Dtmf4: 'dtmf4',
  Dtmf5: 'dtmf5',
  Dtmf6: 'dtmf6',
  Dtmf7: 'dtmf7',
  Dtmf8: 'dtmf8',
  Dtmf9: 'dtmf9',
  DtmfS: 'dtmfs',
  DtmfH: 'dtmfh',
} as const;

export type SoundName = (typeof SoundName)[keyof typeof SoundName];

/** Sounds of the application's own, by name: the URL of an audio file for each. */
export type SoundUrls = Partial<Record<SoundName, string>>;

type Warn = (message: string) => void;

const BUILT_IN = {
  incoming: [
    { frequencies: [523, 659], seconds: 0.3 },
    { frequencies: [659, 784], seconds: 0.3 },
    { frequencies: [], seconds: 0.1 },
    { frequencies: [523, 659], seconds: 0.3 },
    { frequencies: [659, 784], seconds: 0.3 },
    { frequencies: [], seconds: 2.2 },
  ],
  outgoing: [
    { frequencies: [440], seconds: 0.12 },
    { frequencies: [587], seconds: 0.18 },
  ],
  disconnect: [
    { frequencies: [480], seconds: 0.15 },
    { frequencies: [360], seconds: 0.25 },
  ],
} satisfies Record<string, Tone[]>;

type BuiltIn = keyof typeof BUILT_IN;

const isBuiltIn = (name: SoundName): name is BuiltIn => name in BUILT_IN;
const built = new Map<BuiltIn, string>();

function builtIn(name: BuiltIn): string {
  const url = built.get(name) ?? wavUrl(BUILT_IN[name]);
  built.set(name, url);
  return url;
}

/** 's limits, for a file of the application's that goes on for longer. */
const MAX_MS = 3_000;
const MAX_DIGIT_MS = 1_000;

/** One sound, on each of the devices it belongs on. */
class Sound {
  private devices: readonly string[] = [''];
  private readonly elements = new Map<string, HTMLAudioElement>();
  /** The latest play requested of each element, so an old completion cannot stop a new one. */
  private readonly pending = new Map<HTMLAudioElement, symbol>();
  /** Counts what was asked of it, so that a late start knows it was stopped. */
  private turn = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly url: string,
    private readonly loop: boolean,
    private readonly maxMs: number | undefined,
    private readonly warn: Warn,
  ) {}

  /**
   * Plays it once without being heard. Safari lets an element play later, as
   * when a call arrives, only if it has played in a click before.
   */
  prime(): void {
    const turn = this.turn;
    const element = this.elementFor('');
    element.muted = true;
    void this.requestPlay(element, turn, true).catch(() => undefined);
  }

  /** Plays it from its beginning. */
  play(): void {
    this.stop();
    const { turn } = this;
    for (const device of this.devices) {
      this.start(device, turn).catch((error: unknown) => {
        // Stopping an element that has not started yet fails its start.
        if (turn === this.turn) {
          this.warn(`A sound could not be played: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }
    if (this.maxMs !== undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.stop();
      }, this.maxMs);
    }
  }

  stop(): void {
    this.turn += 1;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [device, element] of this.elements) {
      element.pause();
      element.currentTime = 0;
      if (!this.devices.includes(device)) {
        this.elements.delete(device);
      }
    }
  }

  /** Plays on these devices from the next time on. */
  useDevices(devices: readonly string[]): void {
    this.devices = devices.length > 0 ? devices.map((device) => (device === 'default' ? '' : device)) : [''];
  }

  private async start(device: string, turn: number): Promise<void> {
    const element = this.elementFor(device);
    if (device !== '' && element.sinkId !== device) {
      await element.setSinkId(device);
    }
    if (turn === this.turn) {
      element.muted = false;
      element.loop = this.loop;
      await this.requestPlay(element, turn);
    }
  }

  /** A stopped request pauses if its play resolves late, unless a newer request owns the element. */
  private async requestPlay(element: HTMLAudioElement, turn: number, prime = false): Promise<void> {
    const request = Symbol();
    this.pending.set(element, request);
    try {
      await element.play();
    } catch (error) {
      if (this.pending.get(element) === request) {
        this.pending.delete(element);
      }
      throw error;
    }
    if (this.pending.get(element) !== request) {
      return;
    }
    this.pending.delete(element);
    if (prime || turn !== this.turn) {
      element.pause();
      element.currentTime = 0;
    }
  }

  private elementFor(device: string): HTMLAudioElement {
    const element = this.elements.get(device) ?? new Audio(this.url);
    this.elements.set(device, element);
    return element;
  }
}

type DigitName = Exclude<SoundName, BuiltIn>;

/** The pairs 's SDK plays: close to a telephone's, and not mistaken for one when a microphone hears them. */
const DIGIT_TONES: Record<DigitName, readonly [number, number]> = {
  dtmf0: [1360, 960],
  dtmf1: [1230, 720],
  dtmf2: [1360, 720],
  dtmf3: [1480, 720],
  dtmf4: [1230, 790],
  dtmf5: [1360, 790],
  dtmf6: [1480, 790],
  dtmf7: [1230, 870],
  dtmf8: [1360, 870],
  dtmf9: [1480, 870],
  dtmfh: [1480, 960],
  dtmfs: [1230, 960],
};
const DIGIT_GAP_MS = 200;
const PAUSE_MS = 500;

let shared: AudioContext | undefined;

/** The audio context the digits are played with, made on the first use. Undefined where there is none. */
export function sharedAudioContext(): AudioContext | undefined {
  if (typeof AudioContext !== 'undefined') {
    shared ??= new AudioContext();
  }
  return shared;
}

const digitName = (digit: string): DigitName => `dtmf${{ '*': 's', '#': 'h' }[digit] ?? digit}` as DigitName;

type DigitTone = { stop: () => void };

function playDigitTone(digit: string, active: Set<DigitTone>): void {
  const context = sharedAudioContext();
  if (!context) {
    return;
  }
  if (context.state === 'suspended') {
    void context.resume().catch(() => undefined);
  }
  const gain = context.createGain();
  gain.gain.value = 0.1;
  gain.connect(context.destination);
  const oscillators: OscillatorNode[] = [];
  let finished = false;

  const finish = (stop: boolean): void => {
    if (finished) {
      return;
    }
    finished = true;
    if (stop) {
      oscillators.forEach((oscillator) => oscillator.stop(context.currentTime));
    }
    oscillators.forEach((oscillator) => oscillator.disconnect());
    gain.disconnect();
    active.delete(tone);
  };

  const tone: DigitTone = { stop: () => finish(true) };
  active.add(tone);
  DIGIT_TONES[digitName(digit)].forEach((frequency) => {
    const oscillator = context.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start();
    oscillators.push(oscillator);
    oscillator.stop(context.currentTime + 0.1);
    oscillator.addEventListener('ended', () => finish(false));
  });
}

/** The sounds of a device. Where the browser plays no audio, it plays none. */
export class Sounds {
  private sounds = new Map<SoundName, Sound>();
  private readonly defaultDigits = new Map<DigitName, Sound>();
  private readonly digitTimers = new Set<ReturnType<typeof setTimeout>>();
  /** These nodes belong to this device, though their AudioContext is shared. */
  private readonly digitTones = new Set<DigitTone>();
  private ringtoneDevices: readonly string[] = [];
  private speakers: readonly string[] = [];
  private destroyed = false;

  constructor(
    private readonly warn: Warn,
    urls: SoundUrls = {},
    private disableAudioContextSounds = false,
    private readonly digitsEnabled: () => boolean = () => true,
  ) {
    this.use(urls);
  }

  /** Takes the application's own sounds in place of those there were. */
  use(urls: SoundUrls): void {
    if (this.destroyed) {
      return;
    }
    this.sounds.forEach((sound) => sound.stop());
    this.sounds = new Map();
    this.defaultDigits.forEach((sound) => sound.stop());
    this.defaultDigits.clear();
    if (typeof Audio === 'undefined') {
      return;
    }

    for (const name of Object.values(SoundName)) {
      const ours = isBuiltIn(name);
      const url = urls[name] || (ours ? builtIn(name) : undefined);
      // A digit without a file of the application's is played as a tone.
      if (url) {
        const ringtone = name === 'incoming';
        const sound = new Sound(url, ringtone, ringtone ? undefined : ours ? MAX_MS : MAX_DIGIT_MS, this.warn);
        this.sounds.set(name, sound);
        // Every sound is primed, built-in or the application's, so a browser
        // that enforces the gesture rule lets it play later.
        sound.prime();
      }
    }
    this.route();
  }

  /** Chooses audio elements or AudioContext for digits without an application URL. */
  setAudioContextDisabled(disabled: boolean): void {
    this.disableAudioContextSounds = disabled;
    if (!disabled) {
      this.defaultDigits.forEach((sound) => sound.stop());
      this.defaultDigits.clear();
    }
  }

  /** Stops every sound and delayed digit, and keeps late events from starting another. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.digitTimers.forEach(clearTimeout);
    this.digitTimers.clear();
    this.sounds.forEach((sound) => sound.stop());
    this.defaultDigits.forEach((sound) => sound.stop());
    this.digitTones.forEach((tone) => tone.stop());
    this.digitTones.clear();
  }

  play(name: BuiltIn): void {
    if (!this.destroyed) {
      this.sounds.get(name)?.play();
    }
  }

  stop(name: BuiltIn): void {
    this.sounds.get(name)?.stop();
  }

  /** Plays a tone for each digit, at 's pace. A `w` is a pause. */
  playDigits(digits: string): void {
    if (this.destroyed) {
      return;
    }
    let playedInRun = 0;
    let at = 0;
    for (const digit of digits) {
      if (digit === 'w') {
        // The pause that is sent counts from the first digit before it.
        at += Math.max(0, PAUSE_MS - playedInRun * DIGIT_GAP_MS);
        playedInRun = 0;
      } else {
        if (at === 0) {
          this.playDigit(digit);
        } else {
          const timer = setTimeout(() => {
            this.digitTimers.delete(timer);
            this.playDigit(digit);
          }, at);
          this.digitTimers.add(timer);
        }
        at += DIGIT_GAP_MS;
        playedInRun += 1;
      }
    }
  }

  private playDigit(digit: string): void {
    if (this.destroyed || !this.digitsEnabled()) {
      return;
    }
    const name = digitName(digit);
    const own = this.sounds.get(name);
    if (own) {
      own.play();
      return;
    }
    try {
      if (this.disableAudioContextSounds) {
        this.playDefaultDigit(name);
      } else {
        playDigitTone(digit, this.digitTones);
      }
    } catch (error) {
      this.warn(`A digit could not be played: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private playDefaultDigit(name: DigitName): void {
    if (typeof Audio === 'undefined') {
      return;
    }

    let sound = this.defaultDigits.get(name);
    if (!sound) {
      sound = new Sound(wavUrl([{ frequencies: DIGIT_TONES[name], seconds: 0.1 }]), false, MAX_DIGIT_MS, this.warn);
      sound.useDevices(this.speakers);
      this.defaultDigits.set(name, sound);
    }
    sound.play();
  }

  /** The devices the ringtone is played on. */
  useRingtoneDevices(devices: readonly string[]): void {
    this.ringtoneDevices = devices;
    this.route();
  }

  /** The devices every other sound is played on. */
  useSpeakers(devices: readonly string[]): void {
    this.speakers = devices;
    this.route();
  }

  private route(): void {
    this.sounds.forEach((sound, name) => sound.useDevices(name === 'incoming' ? this.ringtoneDevices : this.speakers));
    this.defaultDigits.forEach((sound) => sound.useDevices(this.speakers));
  }
}
