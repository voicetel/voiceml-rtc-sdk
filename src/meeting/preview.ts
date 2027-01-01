// Pre-join capture for a meeting: asks for the microphone and camera before
// the meeting opens, shows a live preview stream, measures the microphone
// level with the call volume meter, watches device changes, and leaves any
// live track a session adopts running for the publisher to own.

import { LevelMeter } from '../media/volume.js';
import {
  classifyCaptureResult,
  listMeetingDevices,
  meetingMediaDevices,
  microphoneConstraints,
  previewCameraConstraints,
  unsupportedCaptureResult,
} from './devices.js';
import type {
  MeetingActionResult,
  MeetingDeviceInfo,
  MeetingPreview,
} from './types.js';

/** How often the preview reports the microphone's volume, in milliseconds. */
export const PREVIEW_LEVEL_INTERVAL_MS = 100;

export interface AdoptedPreviewTrack {
  track: MediaStreamTrack;
  stream: MediaStream;
  /** The device the preview captured this track from, when known. */
  deviceId?: string;
}

function deviceIdFromTrack(track: MediaStreamTrack): string | undefined {
  try {
    const settings = typeof track.getSettings === 'function' ? track.getSettings() : undefined;
    return typeof settings?.deviceId === 'string' && settings.deviceId !== '' ? settings.deviceId : undefined;
  } catch {
    return undefined;
  }
}

function previewDeviceId(deviceId: string | undefined): string | undefined {
  return typeof deviceId === 'string' && deviceId !== '' ? deviceId : undefined;
}

/**
 * Whether the live track is what a start asks for. No id asks for whatever is
 * on; an empty one asks for the system default.
 */
function isAskedFor(track: MediaStreamTrack | null, captured: string | undefined, asked: string | undefined): boolean {
  return isLive(track) && (asked === undefined || previewDeviceId(asked) === captured);
}

interface PreviewListenerState {
  level: Array<(level: number) => void>;
  devices: Array<(devices: readonly MeetingDeviceInfo[]) => void>;
}

const previewStates = new WeakMap<MeetingPreview, BrowserMeetingPreview>();

function browserGlobal<T>(name: string): T | undefined {
  return (globalThis as Record<string, unknown>)[name] as T | undefined;
}

function streamForTrack(track: MediaStreamTrack): MediaStream {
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

function combinedStream(tracks: readonly MediaStreamTrack[]): MediaStream {
  const Stream = browserGlobal<typeof MediaStream>('MediaStream');
  if (typeof Stream === 'function') {
    try {
      return new Stream([...tracks]);
    } catch {
      // Fall through to a minimal stream below.
    }
  }
  return {
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
  } as unknown as MediaStream;
}

function stopTrack(track: MediaStreamTrack | undefined): void {
  if (track !== undefined && typeof track.stop === 'function') {
    try {
      track.stop();
    } catch {
      // A track that already ended is fine.
    }
  }
}

function stopStream(stream: MediaStream | undefined): void {
  if (stream === undefined) return;
  const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
  for (const track of tracks) stopTrack(track);
}

function firstTrack(stream: MediaStream, kind: 'audio' | 'video'): MediaStreamTrack | undefined {
  const tracks = kind === 'audio' && typeof stream.getAudioTracks === 'function'
    ? stream.getAudioTracks()
    : kind === 'video' && typeof stream.getVideoTracks === 'function'
      ? stream.getVideoTracks()
      : stream.getTracks().filter((track) => track.kind === kind);
  return tracks[0];
}

function stopExtraTracks(stream: MediaStream, keep: MediaStreamTrack, kind: 'audio' | 'video'): void {
  for (const track of stream.getTracks()) {
    if (track !== keep && track.kind === kind) stopTrack(track);
  }
}

function isLive(track: MediaStreamTrack | null | undefined): track is MediaStreamTrack {
  return track !== null && track !== undefined && track.readyState !== 'ended';
}

class BrowserMeetingPreview implements MeetingPreview {
  private microphoneTrack: MediaStreamTrack | null = null;
  private cameraTrack: MediaStreamTrack | null = null;
  private currentStream: MediaStream = combinedStream([]);
  private meter: LevelMeter | undefined;
  private levelTimer: ReturnType<typeof setInterval> | undefined;
  private deviceListenerAttached = false;
  private deviceMedia: Partial<MediaDevices> | undefined;
  private microphoneGeneration = 0;
  private cameraGeneration = 0;
  private microphoneDeviceId: string | undefined;
  private cameraDeviceId: string | undefined;
  private readonly listeners: PreviewListenerState = { level: [], devices: [] };

  constructor() {
    previewStates.set(this, this);
    this.attachDeviceListener();
  }

  get microphone(): MediaStreamTrack | null {
    return this.microphoneTrack;
  }

  get camera(): MediaStreamTrack | null {
    return this.cameraTrack;
  }

  get stream(): MediaStream {
    return this.currentStream;
  }

  on(event: 'level', listener: (level: number) => void): this;
  on(event: 'devices', listener: (devices: readonly MeetingDeviceInfo[]) => void): this;
  on(event: 'level' | 'devices', listener: ((level: number) => void) | ((devices: readonly MeetingDeviceInfo[]) => void)): this {
    if (event === 'level') {
      this.listeners.level.push(listener as (level: number) => void);
    } else {
      this.listeners.devices.push(listener as (devices: readonly MeetingDeviceInfo[]) => void);
    }
    return this;
  }

  off(event: 'level' | 'devices', listener: (...args: never[]) => void): this {
    const list = event === 'level' ? this.listeners.level : this.listeners.devices;
    const index = list.findIndex((each) => (each as unknown) === listener);
    if (index >= 0) list.splice(index, 1);
    return this;
  }

  async startMicrophone(deviceId?: string): Promise<MeetingActionResult> {
    this.attachDeviceListener();
    if (isAskedFor(this.microphoneTrack, this.microphoneDeviceId, deviceId)) {
      // The choice is back on the device that is on: one still being opened is not wanted any more.
      if (deviceId !== undefined) this.microphoneGeneration += 1;
      return { status: 'ok' };
    }
    this.clearEndedSource('mic');
    const media = meetingMediaDevices();
    if (typeof media?.getUserMedia !== 'function') {
      return unsupportedCaptureResult('mic');
    }
    const generation = ++this.microphoneGeneration;
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ audio: microphoneConstraints(deviceId), video: false });
    } catch (error) {
      return classifyCaptureResult(error, 'mic');
    }
    try {
      const track = firstTrack(stream, 'audio');
      if (track === undefined) {
        stopStream(stream);
        return { status: 'failed', reason: 'The microphone returned no audio track.' };
      }
      stopExtraTracks(stream, track, 'audio');
      if (generation !== this.microphoneGeneration) {
        stopTrack(track);
        return { status: 'failed', reason: 'The meeting preview was stopped.' };
      }
      // A device that is on stays on until the new one has opened, and when it does not.
      stopTrack(this.microphoneTrack ?? undefined);
      this.microphoneTrack = track;
      this.microphoneDeviceId = previewDeviceId(deviceId);
      this.refreshStream();
      this.startLevelMeter(track);
      return { status: 'ok' };
    } catch (error) {
      stopStream(stream);
      return classifyCaptureResult(error, 'mic');
    }
  }

  async startCamera(deviceId?: string): Promise<MeetingActionResult> {
    this.attachDeviceListener();
    if (isAskedFor(this.cameraTrack, this.cameraDeviceId, deviceId)) {
      // The choice is back on the device that is on: one still being opened is not wanted any more.
      if (deviceId !== undefined) this.cameraGeneration += 1;
      return { status: 'ok' };
    }
    this.clearEndedSource('camera');
    const media = meetingMediaDevices();
    if (typeof media?.getUserMedia !== 'function') {
      return unsupportedCaptureResult('camera');
    }
    const generation = ++this.cameraGeneration;
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ audio: false, video: previewCameraConstraints(deviceId) });
    } catch (error) {
      return classifyCaptureResult(error, 'camera');
    }
    try {
      const track = firstTrack(stream, 'video');
      if (track === undefined) {
        stopStream(stream);
        return { status: 'failed', reason: 'The camera returned no video track.' };
      }
      stopExtraTracks(stream, track, 'video');
      if (generation !== this.cameraGeneration) {
        stopTrack(track);
        return { status: 'failed', reason: 'The meeting preview was stopped.' };
      }
      // A device that is on stays on until the new one has opened, and when it does not.
      stopTrack(this.cameraTrack ?? undefined);
      this.cameraTrack = track;
      this.cameraDeviceId = previewDeviceId(deviceId);
      this.refreshStream();
      return { status: 'ok' };
    } catch (error) {
      stopStream(stream);
      return classifyCaptureResult(error, 'camera');
    }
  }

  stopMicrophone(): void {
    this.microphoneGeneration += 1;
    this.microphoneDeviceId = undefined;
    if (this.microphoneTrack !== null) {
      stopTrack(this.microphoneTrack);
      this.microphoneTrack = null;
    }
    this.stopLevelMeter();
    this.refreshStream();
  }

  stopCamera(): void {
    this.cameraGeneration += 1;
    this.cameraDeviceId = undefined;
    if (this.cameraTrack !== null) {
      stopTrack(this.cameraTrack);
      this.cameraTrack = null;
    }
    this.refreshStream();
  }

  stop(): void {
    this.stopMicrophone();
    this.stopCamera();
    this.detachDeviceListener();
  }

  /** Takes one live preview track for the publisher; the adopted track is no longer stopped by the preview. */
  adoptTrack(source: 'mic' | 'camera'): AdoptedPreviewTrack | undefined {
    const track = source === 'mic' ? this.microphoneTrack : this.cameraTrack;
    if (!isLive(track)) return undefined;
    const stream = streamForTrack(track);
    // Only an explicitly remembered device id is handed over. A default
    // capture must leave selection unset so later captures follow the current
    // system default; getSettings() is only a fallback for foreign previews.
    const deviceId = source === 'mic' ? this.microphoneDeviceId : this.cameraDeviceId;
    if (source === 'mic') {
      this.microphoneGeneration += 1;
      this.microphoneTrack = null;
      this.microphoneDeviceId = undefined;
      this.stopLevelMeter();
    } else {
      this.cameraGeneration += 1;
      this.cameraTrack = null;
      this.cameraDeviceId = undefined;
    }
    this.refreshStream();
    return deviceId !== undefined ? { track, stream, deviceId } : { track, stream };
  }

  private clearEndedSource(source: 'mic' | 'camera'): void {
    if (source === 'mic' && this.microphoneTrack !== null && !isLive(this.microphoneTrack)) {
      this.stopMicrophone();
    } else if (source === 'camera' && this.cameraTrack !== null && !isLive(this.cameraTrack)) {
      this.stopCamera();
    }
  }

  private refreshStream(): void {
    const tracks: MediaStreamTrack[] = [];
    if (this.microphoneTrack !== null) tracks.push(this.microphoneTrack);
    if (this.cameraTrack !== null) tracks.push(this.cameraTrack);
    this.currentStream = combinedStream(tracks);
  }

  private startLevelMeter(track: MediaStreamTrack): void {
    this.stopLevelMeter();
    const meter = LevelMeter.create(streamForTrack(track));
    if (meter === undefined) return;
    this.meter = meter;
    this.levelTimer = setInterval(() => {
      if (this.meter === undefined) return;
      const level = this.meter.read();
      for (const listener of [...this.listeners.level]) listener(level);
    }, PREVIEW_LEVEL_INTERVAL_MS);
  }

  private stopLevelMeter(): void {
    if (this.levelTimer !== undefined) {
      clearInterval(this.levelTimer);
      this.levelTimer = undefined;
    }
    if (this.meter !== undefined) {
      this.meter.close();
      this.meter = undefined;
    }
  }

  private readonly onDeviceChange = (): void => {
    void listMeetingDevices().then((devices) => {
      for (const listener of [...this.listeners.devices]) listener(devices);
    });
  };

  private attachDeviceListener(): void {
    if (this.deviceListenerAttached) return;
    const media = meetingMediaDevices();
    if (typeof media?.addEventListener !== 'function') return;
    this.deviceMedia = media;
    media.addEventListener('devicechange', this.onDeviceChange);
    this.deviceListenerAttached = true;
  }

  private detachDeviceListener(): void {
    if (!this.deviceListenerAttached) return;
    const media = this.deviceMedia ?? meetingMediaDevices();
    if (typeof media?.removeEventListener === 'function') {
      media.removeEventListener('devicechange', this.onDeviceChange);
    }
    this.deviceMedia = undefined;
    this.deviceListenerAttached = false;
  }
}

/** Creates a pre-join preview that captures and displays microphone/camera tracks. */
export function createMeetingPreview(): MeetingPreview {
  return new BrowserMeetingPreview();
}

/** The publisher's seam: takes a live microphone or camera track from a preview, if it has one. */
export function adoptPreviewTrack(preview: MeetingPreview, source: 'mic' | 'camera'): AdoptedPreviewTrack | undefined {
  const state = previewStates.get(preview);
  if (state !== undefined) return state.adoptTrack(source);
  const track = source === 'mic' ? preview.microphone : preview.camera;
  if (!isLive(track)) return undefined;
  const deviceId = deviceIdFromTrack(track);
  return deviceId !== undefined
    ? { track, stream: streamForTrack(track), deviceId }
    : { track, stream: streamForTrack(track) };
}


