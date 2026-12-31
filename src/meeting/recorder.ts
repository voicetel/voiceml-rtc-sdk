// The in-browser meeting recorder: the already-decoding browser mixes the
// local and received audio into one track, draws one 360p video (the shared
// screen when present, otherwise the active speaker), and encodes the combined
// stream with MediaRecorder in ordered parts. Nothing leaves the browser except
// the data events the application uploads.

import { detached, PublicEmitter } from '../emitter.js';
import { InvalidStateError } from '../errors.js';
import type { MeetingPublisher } from './publish.js';
import type { ReceivedMeetingTrack, MeetingSubscriber } from './subscribe.js';
import type {
  MeetingLocalSnapshot,
  MeetingParticipantsView,
  MeetingRecorder,
  MeetingRecorderEvents,
  MeetingRecorderState,
} from './types.js';

/** The recorder's canvas width (640x360 is 360p at 16:9). */
export const RECORDER_WIDTH = 640;
/** The recorder's canvas height. */
export const RECORDER_HEIGHT = 360;
/** How often MediaRecorder delivers an encoded part. */
export const RECORDER_TIMESLICE_MS = 2000;
/** How often the recorder follows source changes and draws a video frame. */
export const RECORDER_SYNC_INTERVAL_MS = 200;
/** The cap on encoded video bits per second. */
export const RECORDER_VIDEO_BITS_PER_SECOND = 800_000;
/** The cap on encoded audio bits per second. */
export const RECORDER_AUDIO_BITS_PER_SECOND = 64_000;

const MIME_CANDIDATES = [
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm',
  'video/mp4',
];

export interface MeetingRecorderContext {
  participantId: string;
  isClosed(): boolean;
  getLocal(): MeetingLocalSnapshot;
  getView(): MeetingParticipantsView;
  readonly publisher: MeetingPublisher;
  readonly subscriber: MeetingSubscriber;
  onClose(listener: () => void): () => void;
}

interface RecorderGlobals {
  MediaRecorder?: typeof MediaRecorder;
  MediaStream?: typeof MediaStream;
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  document?: Document;
}

function globals(): RecorderGlobals {
  return globalThis as unknown as RecorderGlobals;
}

function audioContextConstructor(): typeof AudioContext | undefined {
  const scope = globals();
  const ctor = scope.AudioContext ?? scope.webkitAudioContext;
  return typeof ctor === 'function' ? ctor : undefined;
}

function supportReason(): string | undefined {
  const scope = globals();
  if (typeof scope.MediaRecorder !== 'function') {
    return 'This browser does not provide MediaRecorder for meeting recording.';
  }
  if (audioContextConstructor() === undefined) {
    return 'This browser does not provide Web Audio for meeting recording.';
  }
  if (typeof scope.MediaStream !== 'function') {
    return 'This browser does not provide MediaStream for meeting recording.';
  }
  if (scope.document === undefined || typeof scope.document.createElement !== 'function') {
    return 'This browser does not provide canvas capture for meeting recording.';
  }
  return undefined;
}

function chooseMimeType(): string {
  const Recorder = globals().MediaRecorder;
  if (Recorder === undefined || typeof Recorder.isTypeSupported !== 'function') {
    return '';
  }
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (Recorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // A browser that refuses the query is treated as not knowing the type.
    }
  }
  return '';
}

function videoSource(tracks: readonly ReceivedMeetingTrack[], activeSpeakerId: string | null): MediaStreamTrack | undefined {
  const screen = tracks.find((item) => item.source === 'screen');
  if (screen !== undefined) return screen.track;
  if (activeSpeakerId === null) return undefined;
  return tracks.find((item) => item.source === 'camera' && item.participantId === activeSpeakerId)?.track;
}

class UnsupportedMeetingRecorder extends PublicEmitter<MeetingRecorderEvents> implements MeetingRecorder {
  readonly state: MeetingRecorderState = 'unsupported';
  readonly mimeType = '';
  readonly unsupportedReason: string;

  constructor(reason: string) {
    super();
    this.unsupportedReason = reason;
  }

  async start(): Promise<void> {
    return undefined;
  }

  async stop(): Promise<void> {
    return undefined;
  }
}

class BrowserMeetingRecorder extends PublicEmitter<MeetingRecorderEvents> implements MeetingRecorder {
  private readonly context: MeetingRecorderContext;
  private stateValue: MeetingRecorderState = 'idle';
  private mimeTypeValue = '';
  private audioContext: AudioContext | undefined;
  private destination: MediaStreamAudioDestinationNode | undefined;
  private readonly audioSources = new Map<MediaStreamTrack, MediaStreamAudioSourceNode>();
  private videoElement: HTMLVideoElement | undefined;
  private videoTrack: MediaStreamTrack | undefined;
  private canvas: HTMLCanvasElement | undefined;
  private canvasContext: CanvasRenderingContext2D | undefined;
  private canvasStream: MediaStream | undefined;
  private mediaRecorder: MediaRecorder | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private offClose: (() => void) | undefined;
  private stopping: Promise<void> | undefined;
  private resolveStop: (() => void) | undefined;

  constructor(context: MeetingRecorderContext) {
    super();
    this.context = context;
  }

  get state(): MeetingRecorderState {
    return this.stateValue;
  }

  /** The container type MediaRecorder reports (empty until known). */
  get mimeType(): string {
    return this.mimeTypeValue;
  }

  async start(): Promise<void> {
    if (this.stateValue === 'recording' || this.stopping !== undefined) return;
    if (this.context.isClosed()) throw new InvalidStateError('The meeting session is closed.');
    this.cleanup();
    try {
      this.mimeTypeValue = chooseMimeType();
      this.createAudioGraph();
      this.createCanvas();
      this.createMediaRecorder();
      this.syncAudio();
      this.syncVideo();
      this.drawFrame();
      this.timer = setInterval(() => this.tick(), RECORDER_SYNC_INTERVAL_MS);
      this.mediaRecorder!.start(RECORDER_TIMESLICE_MS);
      this.offClose = this.context.onClose(() => { void this.stop(); });
      this.setState('recording');
    } catch (error) {
      this.cleanup();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stateValue === 'idle' || this.stateValue === 'stopped') return;
    if (this.stopping !== undefined) return this.stopping;
    const recorder = this.mediaRecorder;
    if (recorder === undefined) {
      this.finishStop();
      return;
    }
    this.stopping = new Promise<void>((resolve) => { this.resolveStop = resolve; });
    this.clearTimer();
    this.unsubscribeClose();
    try {
      recorder.stop();
    } catch {
      this.finishStop();
    }
    return this.stopping;
  }

  private unsubscribeClose(): void {
    this.offClose?.();
    this.offClose = undefined;
  }

  private createAudioGraph(): void {
    const Ctor = audioContextConstructor();
    if (Ctor === undefined) throw new InvalidStateError('Web Audio is not available for meeting recording.');
    this.audioContext = new Ctor();
    this.destination = this.audioContext.createMediaStreamDestination();
    // A destination nothing is connected to gives no audio, and MediaRecorder
    // then writes no picture either: silence stands in until somebody is heard.
    const silence = this.audioContext.createConstantSource();
    silence.offset.value = 0;
    silence.connect(this.destination);
    silence.start();
  }

  private createCanvas(): void {
    const doc = globals().document;
    if (doc === undefined) throw new InvalidStateError('Canvas capture is not available for meeting recording.');
    const canvas = doc.createElement('canvas');
    if (typeof canvas.getContext !== 'function') {
      throw new InvalidStateError('Canvas capture is not available for meeting recording.');
    }
    canvas.width = RECORDER_WIDTH;
    canvas.height = RECORDER_HEIGHT;
    const context = canvas.getContext('2d');
    if (context === null) throw new InvalidStateError('A 2D canvas is not available for meeting recording.');
    const stream = typeof canvas.captureStream === 'function' ? canvas.captureStream(15) : undefined;
    if (stream === undefined) throw new InvalidStateError('Canvas capture is not available for meeting recording.');
    this.canvas = canvas;
    this.canvasContext = context;
    this.canvasStream = stream;
  }

  private createMediaRecorder(): void {
    const Recorder = globals().MediaRecorder;
    const Stream = globals().MediaStream;
    if (Recorder === undefined || Stream === undefined || this.destination === undefined || this.canvasStream === undefined) {
      throw new InvalidStateError('MediaRecorder is not available for meeting recording.');
    }
    const tracks = [
      ...this.destination.stream.getAudioTracks(),
      ...this.canvasStream.getVideoTracks(),
    ];
    const recordStream = new Stream(tracks);
    const options: MediaRecorderOptions = {
      videoBitsPerSecond: RECORDER_VIDEO_BITS_PER_SECOND,
      audioBitsPerSecond: RECORDER_AUDIO_BITS_PER_SECOND,
    };
    if (this.mimeTypeValue !== '') options.mimeType = this.mimeTypeValue;
    const recorder = new Recorder(recordStream, options);
    recorder.ondataavailable = (event) => this.onData(event.data);
    recorder.onstop = () => this.finishStop();
    this.mediaRecorder = recorder;
  }

  private onData(data: Blob | undefined): void {
    if (data === undefined || data === null) return;
    if (this.mimeTypeValue === '' && typeof data.type === 'string' && data.type !== '') {
      this.mimeTypeValue = data.type;
    }
    if (typeof data.size === 'number' && data.size === 0) return;
    this.emitSafe('data', data);
  }

  private finishStop(): void {
    const resolve = this.resolveStop;
    this.resolveStop = undefined;
    this.cleanup();
    this.stopping = undefined;
    this.setState('stopped');
    resolve?.();
  }

  private tick(): void {
    if (this.stateValue !== 'recording') return;
    try {
      this.syncAudio();
      this.syncVideo();
      this.drawFrame();
    } catch {
      // A source that cannot be added yet is retried on the next tick.
    }
  }

  private desiredAudioTracks(): Map<MediaStreamTrack, true> {
    const desired = new Map<MediaStreamTrack, true>();
    const local = this.context.publisher.getLocalAudioTrack();
    if (local !== undefined) desired.set(local, true);
    for (const received of this.context.subscriber.getReceivedTracks()) {
      if (received.track.kind === 'audio') desired.set(received.track, true);
    }
    return desired;
  }

  private pruneAudioSources(desired: Map<MediaStreamTrack, true>): void {
    for (const [track, node] of this.audioSources) {
      if (desired.has(track)) continue;
      try {
        node.disconnect();
      } catch {
        // A disconnected node is fine.
      }
      this.audioSources.delete(track);
    }
  }

  private connectAudioSources(
    desired: Map<MediaStreamTrack, true>,
    context: AudioContext,
    destination: MediaStreamAudioDestinationNode,
  ): void {
    for (const track of desired.keys()) {
      if (this.audioSources.has(track)) continue;
      const node = context.createMediaStreamSource(new (globals().MediaStream!)([track]));
      node.connect(destination);
      this.audioSources.set(track, node);
    }
  }

  private syncAudio(): void {
    const context = this.audioContext;
    const destination = this.destination;
    if (context === undefined || destination === undefined) return;
    const desired = this.desiredAudioTracks();
    this.pruneAudioSources(desired);
    this.connectAudioSources(desired, context, destination);
  }

  private syncVideo(): void {
    const activeSpeaker = this.context.getView().activeSpeakerId;
    const desired = videoSource(this.context.subscriber.getReceivedTracks(), activeSpeaker);
    if (desired === this.videoTrack) return;
    this.detachVideo();
    if (desired === undefined) return;
    const doc = globals().document;
    const Stream = globals().MediaStream;
    if (doc === undefined || Stream === undefined) return;
    const video = doc.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new Stream([desired]);
    const playing = video.play();
    if (playing !== undefined && typeof playing.catch === 'function') {
      playing.catch(() => undefined);
    }
    this.videoTrack = desired;
    this.videoElement = video;
  }

  private detachVideo(): void {
    if (this.videoElement !== undefined) {
      this.videoElement.pause();
      this.videoElement.srcObject = null;
    }
    this.videoElement = undefined;
    this.videoTrack = undefined;
  }

  private drawFrame(): void {
    const context = this.canvasContext;
    const canvas = this.canvas;
    if (context === undefined || canvas === undefined) return;
    context.fillStyle = '#000';
    context.fillRect(0, 0, RECORDER_WIDTH, RECORDER_HEIGHT);
    if (this.videoElement === undefined) return;
    try {
      context.drawImage(this.videoElement, 0, 0, RECORDER_WIDTH, RECORDER_HEIGHT);
    } catch {
      // The video element may not have decoded its first frame yet.
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private cleanup(): void {
    this.clearTimer();
    this.unsubscribeClose();
    for (const node of this.audioSources.values()) {
      try {
        node.disconnect();
      } catch {
        // A disconnected node is fine.
      }
    }
    this.audioSources.clear();
    if (this.audioContext !== undefined) {
      const closing = this.audioContext.close();
      if (closing !== undefined && typeof closing.catch === 'function') {
        closing.catch(() => undefined);
      }
    }
    this.audioContext = undefined;
    this.stopStream(this.destination?.stream);
    this.destination = undefined;
    this.detachVideo();
    this.stopStream(this.canvasStream);
    this.canvasStream = undefined;
    if (this.canvas !== undefined) {
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    this.canvas = undefined;
    this.canvasContext = undefined;
    if (this.mediaRecorder !== undefined) {
      this.mediaRecorder.ondataavailable = null;
      this.mediaRecorder.onstop = null;
    }
    this.mediaRecorder = undefined;
  }

  private stopStream(stream: MediaStream | undefined): void {
    if (stream === undefined || typeof stream.getTracks !== 'function') return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // A stopped track is fine.
      }
    }
  }

  private emitSafe<K extends keyof MeetingRecorderEvents>(event: K, ...args: Parameters<MeetingRecorderEvents[K]>): void {
    detached(() => {
      this.emit(event, ...args);
    });
  }

  private setState(next: MeetingRecorderState): void {
    if (this.stateValue === next) return;
    this.stateValue = next;
    this.emitSafe('state', next);
  }
}

/** Builds the in-browser recorder for a meeting session. */
export function createRecorder(context: MeetingRecorderContext): MeetingRecorder {
  const reason = supportReason();
  if (reason !== undefined) return new UnsupportedMeetingRecorder(reason);
  return new BrowserMeetingRecorder(context);
}

export type { ReceivedMeetingTrack };
