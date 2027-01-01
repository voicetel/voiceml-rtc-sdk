// Plays received meeting audio through hidden audio elements. The session
// owns the remote tracks; this class only attaches them to output elements,
// selects the requested output device, and retries autoplay-blocked elements
// on the next user gesture.

import type { MeetingActionResult } from './types.js';

/** The part of a received remote track playback needs. */
export interface MeetingPlaybackTrack {
  readonly trackId: string;
  readonly track: MediaStreamTrack;
  readonly stream?: MediaStream;
}

type PlaybackElement = Omit<HTMLAudioElement, 'setSinkId'> & {
  setSinkId?: (deviceId: string) => Promise<void>;
};

interface PlaybackEntry {
  element: PlaybackElement;
  track: MeetingPlaybackTrack;
  /** Settles when the device given to a new element was applied or refused. */
  sink: Promise<void>;
}

const USER_GESTURES = ['click', 'keydown', 'pointerdown', 'touchstart'] as const;

function browserGlobal<T>(name: string): T | undefined {
  return (globalThis as Record<string, unknown>)[name] as T | undefined;
}

function isAutoplayRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    (error as { name?: unknown }).name === 'NotAllowedError';
}

/** Plays remote audio tracks in hidden elements and routes them to an output device. */
export class MeetingPlayback {
  private readonly entries = new Map<string, PlaybackEntry>();
  private readonly pendingGesture = new Set<PlaybackElement>();
  private outputDeviceId = '';
  private deviceChange: Promise<unknown> = Promise.resolve();
  private gestureAttached = false;

  private readonly onGesture = (): void => {
    this.retryPending();
  };

  /** Attaches an audio track to a new hidden element; video tracks are ignored. */
  add(track: MeetingPlaybackTrack): void {
    if (track.track.kind !== 'audio') return;
    if (this.entries.has(track.trackId)) this.remove(track.trackId);
    const element = this.createElement(track);
    if (element === undefined) return;
    const sink = this.outputDeviceId !== '' && typeof element.setSinkId === 'function'
      ? element.setSinkId(this.outputDeviceId).catch(() => undefined)
      : Promise.resolve();
    this.entries.set(track.trackId, { element, track, sink });
    this.play(element);
  }

  /** Removes the hidden element of a track; the remote track itself is unchanged. */
  remove(trackId: string): void {
    const entry = this.entries.get(trackId);
    if (entry === undefined) return;
    this.entries.delete(trackId);
    this.pendingGesture.delete(entry.element);
    if (this.pendingGesture.size === 0) this.detachGesture();
    try {
      entry.element.pause();
    } catch {
      // A media element that never started can refuse pause.
    }
    entry.element.srcObject = null;
    const parent = entry.element.parentNode as { removeChild?: (child: Node) => void } | null;
    if (parent !== null && typeof parent.removeChild === 'function') {
      parent.removeChild(entry.element);
    } else if (typeof entry.element.remove === 'function') {
      entry.element.remove();
    }
  }

  /**
   * Selects the output device for current and later elements; an empty id is
   * the system default. A refusal leaves the previous device in place. Changes
   * run one after another.
   */
  async setOutputDevice(deviceId: string): Promise<MeetingActionResult> {
    const id = deviceId.trim();
    if (id === '' && deviceId !== '') return { status: 'failed', reason: 'A device id is required.' };
    const change = this.deviceChange.then(() => this.changeOutputDevice(id));
    this.deviceChange = change.catch(() => undefined);
    return change;
  }

  private async changeOutputDevice(id: string): Promise<MeetingActionResult> {
    const current = [...this.entries.values()];
    const unsupported = current.some(({ element }) => typeof element.setSinkId !== 'function');
    if (unsupported || (current.length === 0 && !this.supportsOutputSelection())) {
      return {
        status: 'unsupported',
        reason: 'This browser does not support choosing an audio output device.',
      };
    }

    // Elements added while the change waits start on the previous device and
    // are moved in the next round, before the change is reported.
    const seen = new Set<PlaybackEntry>();
    const moved: PlaybackElement[] = [];
    for (;;) {
      const entries = [...this.entries.values()].filter((entry) => !seen.has(entry));
      if (entries.length === 0) break;
      const outcomes = await Promise.allSettled(entries.map(async (entry) => {
        seen.add(entry);
        await entry.sink;
        await entry.element.setSinkId!(id);
        moved.push(entry.element);
      }));
      const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (rejected !== undefined) {
        // Roll back every element that already moved so audio is never split
        // between the refused device and the previous one.
        const previous = this.outputDeviceId;
        await Promise.allSettled(moved.map(async (element) => {
          await element.setSinkId!(previous);
        }));
        return {
          status: 'failed',
          reason: 'The audio output device could not be selected.',
          originalError: rejected.reason,
        };
      }
    }

    this.outputDeviceId = id;
    return { status: 'ok' };
  }

  /** Stops playback and removes every element and gesture listener. */
  destroy(): void {
    for (const trackId of [...this.entries.keys()]) this.remove(trackId);
    this.pendingGesture.clear();
    this.detachGesture();
  }

  private createElement(track: MeetingPlaybackTrack): PlaybackElement | undefined {
    const doc = browserGlobal<Document>('document');
    if (doc === undefined || typeof doc.createElement !== 'function') return undefined;
    const element = doc.createElement('audio') as PlaybackElement;
    element.hidden = true;
    element.style.display = 'none';
    element.setAttribute('aria-hidden', 'true');
    element.autoplay = false;
    element.srcObject = track.stream ?? this.streamForTrack(track.track);
    doc.body?.appendChild(element);
    return element;
  }

  private streamForTrack(track: MediaStreamTrack): MediaStream {
    const Stream = browserGlobal<typeof MediaStream>('MediaStream');
    if (typeof Stream === 'function') {
      try {
        return new Stream([track]);
      } catch {
        // Fall through to a minimal stream below.
      }
    }
    return {
      getTracks: () => [track],
      getAudioTracks: () => (track.kind === 'audio' ? [track] : []),
      getVideoTracks: () => (track.kind === 'video' ? [track] : []),
    } as unknown as MediaStream;
  }

  private play(element: PlaybackElement): void {
    let result: Promise<void> | undefined;
    try {
      result = element.play();
    } catch {
      this.deferUntilGesture(element);
      return;
    }
    if (result === undefined || typeof result.catch !== 'function') return;
    void result.catch((error: unknown) => {
      if (isAutoplayRefusal(error)) this.deferUntilGesture(element);
    });
  }

  private isCurrent(element: PlaybackElement): boolean {
    for (const entry of this.entries.values()) {
      if (entry.element === element) return true;
    }
    return false;
  }

  private deferUntilGesture(element: PlaybackElement): void {
    if (!this.isCurrent(element)) return;
    this.pendingGesture.add(element);
    if (this.gestureAttached) return;
    const doc = browserGlobal<Document>('document');
    if (doc === undefined || typeof doc.addEventListener !== 'function') return;
    for (const type of USER_GESTURES) doc.addEventListener(type, this.onGesture, true);
    this.gestureAttached = true;
  }

  private detachGesture(): void {
    if (!this.gestureAttached) return;
    const doc = browserGlobal<Document>('document');
    if (doc !== undefined && typeof doc.removeEventListener === 'function') {
      for (const type of USER_GESTURES) doc.removeEventListener(type, this.onGesture, true);
    }
    this.gestureAttached = false;
  }

  private retryPending(): void {
    const pending = [...this.pendingGesture];
    this.pendingGesture.clear();
    for (const element of pending) {
      if (this.isCurrent(element)) this.play(element);
    }
    if (this.pendingGesture.size === 0) this.detachGesture();
  }

  private supportsOutputSelection(): boolean {
    const Ctor = browserGlobal<{ prototype?: { setSinkId?: unknown } }>('HTMLAudioElement');
    if (Ctor !== undefined) return typeof Ctor.prototype?.setSinkId === 'function';
    const doc = browserGlobal<Document>('document');
    if (doc === undefined || typeof doc.createElement !== 'function') return false;
    try {
      const probe = doc.createElement('audio') as PlaybackElement;
      return typeof probe.setSinkId === 'function';
    } catch {
      return false;
    }
  }
}
