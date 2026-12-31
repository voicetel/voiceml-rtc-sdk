import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import { InvalidStateError } from '../../src/errors.js';
import type { MeetingPublisher } from '../../src/meeting/publish.js';
import {
  createRecorder,
  RECORDER_AUDIO_BITS_PER_SECOND,
  RECORDER_HEIGHT,
  RECORDER_SYNC_INTERVAL_MS,
  RECORDER_TIMESLICE_MS,
  RECORDER_VIDEO_BITS_PER_SECOND,
  RECORDER_WIDTH,
  type MeetingRecorderContext,
} from '../../src/meeting/recorder.js';
import { Meeting } from '../../src/meeting/session.js';
import type { MeetingSubscriber, ReceivedMeetingTrack } from '../../src/meeting/subscribe.js';
import type {
  MeetingLocalSnapshot,
  MeetingParticipantsView,
  MeetingRecorder,
  MeetingRecorderState,
  MeetingTrack,
} from '../../src/meeting/types.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';
import { FakeMediaDevices, FakeMediaStream, FakeMediaTrack, FakeRTCPeerConnection } from '../helpers/fake-meeting-media.js';

const wsCtor = WebSocket as unknown as typeof globalThis.WebSocket;

class RecorderSourceNode {
  connected = 0;
  disconnected = 0;
  connectedTo: unknown;
  connect(destination: unknown): void {
    this.connected += 1;
    this.connectedTo = destination;
  }
  disconnect(): void {
    this.disconnected += 1;
  }
}

class RecorderDestination {
  readonly stream = new FakeMediaStream([new FakeMediaTrack('audio', 'destination-audio')]);
}

class FakeRecorderAudioContext {
  static instances: FakeRecorderAudioContext[] = [];
  static failure: Error | undefined;
  readonly sources: Array<{ stream: MediaStream; node: RecorderSourceNode }> = [];
  destination: RecorderDestination | undefined;
  closed = 0;
  closeFailure = false;

  constructor() {
    if (FakeRecorderAudioContext.failure !== undefined) throw FakeRecorderAudioContext.failure;
    FakeRecorderAudioContext.instances.push(this);
  }

  createMediaStreamDestination(): MediaStreamAudioDestinationNode {
    this.destination = new RecorderDestination();
    return this.destination as unknown as MediaStreamAudioDestinationNode;
  }

  readonly silence = { offset: { value: 1 }, connectedTo: undefined as unknown, started: 0 };

  createConstantSource(): ConstantSourceNode {
    const { silence } = this;
    return {
      offset: silence.offset,
      connect: (destination: unknown) => { silence.connectedTo = destination; },
      start: () => { silence.started += 1; },
    } as unknown as ConstantSourceNode;
  }

  createMediaStreamSource(stream: MediaStream): MediaStreamAudioSourceNode {
    const node = new RecorderSourceNode();
    this.sources.push({ stream, node });
    return node as unknown as MediaStreamAudioSourceNode;
  }

  close(): Promise<void> {
    this.closed += 1;
    if (this.closeFailure) return Promise.reject(new Error('close failed'));
    return Promise.resolve();
  }

  static reset(): void {
    FakeRecorderAudioContext.instances = [];
    FakeRecorderAudioContext.failure = undefined;
  }
}

class FakeCanvasContext {
  fillStyle = '';
  readonly fillRects: number[][] = [];
  readonly draws: unknown[][] = [];
  drawFailure: Error | undefined;

  fillRect(x: number, y: number, width: number, height: number): void {
    this.fillRects.push([x, y, width, height]);
  }

  drawImage(...args: unknown[]): void {
    if (this.drawFailure !== undefined) throw this.drawFailure;
    this.draws.push(args);
  }
}

class FakeCanvas {
  static id = 0;
  width = 0;
  height = 0;
  context: FakeCanvasContext | null = new FakeCanvasContext();
  captureFps: number | undefined;
  captureFailure: Error | undefined;
  readonly stream = new FakeMediaStream([new FakeMediaTrack('video', `canvas-video-${++FakeCanvas.id}`)]);

  getContext(kind: string): unknown {
    return kind === '2d' ? this.context : null;
  }

  captureStream(fps?: number): MediaStream {
    if (this.captureFailure !== undefined) throw this.captureFailure;
    this.captureFps = fps;
    return this.stream as unknown as MediaStream;
  }

  static reset(): void {
    FakeCanvas.id = 0;
  }
}

class FakeVideo {
  muted = false;
  playsInline = false;
  srcObject: MediaStream | null = null;
  readonly playCalls: number[] = [];
  readonly pauseCalls: number[] = [];
  playFailure: Error | undefined;

  play(): Promise<void> {
    this.playCalls.push(Date.now());
    if (this.playFailure !== undefined) return Promise.reject(this.playFailure);
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls.push(Date.now());
  }
}

interface FakeDocumentEnv {
  canvases: FakeCanvas[];
  videos: FakeVideo[];
  nextCanvas: () => FakeCanvas | null;
  nextVideo: () => FakeVideo | null;
  document: { createElement(tag: string): unknown };
}

function fakeDocument(): FakeDocumentEnv {
  const env: FakeDocumentEnv = {
    canvases: [],
    videos: [],
    nextCanvas: () => new FakeCanvas(),
    nextVideo: () => new FakeVideo(),
    document: {
      createElement(tag: string): unknown {
        if (tag === 'canvas') {
          const canvas = env.nextCanvas();
          if (canvas !== null) env.canvases.push(canvas);
          return canvas ?? {};
        }
        if (tag === 'video') {
          const video = env.nextVideo();
          if (video !== null) env.videos.push(video);
          return video ?? {};
        }
        throw new Error(`unexpected element ${tag}`);
      },
    },
  };
  return env;
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static supported: string[] = ['video/webm;codecs=vp8,opus'];
  static isTypeSupportedFailure: Error | undefined;
  static constructorFailure: Error | undefined;
  readonly stream: MediaStream;
  readonly options: MediaRecorderOptions | undefined;
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  timeslice: number | undefined;
  stopCalls = 0;
  stopFailure: Error | undefined;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(stream: MediaStream, options?: MediaRecorderOptions) {
    if (FakeMediaRecorder.constructorFailure !== undefined) throw FakeMediaRecorder.constructorFailure;
    this.stream = stream;
    this.options = options;
    FakeMediaRecorder.instances.push(this);
  }

  static isTypeSupported(type: string): boolean {
    if (FakeMediaRecorder.isTypeSupportedFailure !== undefined) throw FakeMediaRecorder.isTypeSupportedFailure;
    return FakeMediaRecorder.supported.includes(type);
  }

  start(timeslice?: number): void {
    this.state = 'recording';
    this.timeslice = timeslice;
  }

  stop(): void {
    this.stopCalls += 1;
    if (this.stopFailure !== undefined) throw this.stopFailure;
    this.state = 'inactive';
  }

  emitData(data: Blob): void {
    this.ondataavailable?.({ data });
  }

  finish(): void {
    this.onstop?.();
  }

  static reset(): void {
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.supported = ['video/webm;codecs=vp8,opus'];
    FakeMediaRecorder.isTypeSupportedFailure = undefined;
    FakeMediaRecorder.constructorFailure = undefined;
  }
}

interface RecorderHarness {
  recorder: MeetingRecorder & { mimeType?: string };
  context: MeetingRecorderContext;
  publisher: { getLocalAudioTrack: ReturnType<typeof vi.fn> };
  subscriber: { getReceivedTracks: ReturnType<typeof vi.fn> };
  received: ReceivedMeetingTrack[];
  documentEnv: FakeDocumentEnv;
  setActiveSpeaker(id: string | null): void;
  setLocalTrack(track: FakeMediaTrack | undefined): void;
  closeSession(): void;
  closed: boolean;
}

function installGlobals(options: {
  audio?: boolean;
  mediaRecorder?: boolean;
  mediaStream?: boolean;
  audioContext?: boolean;
  document?: boolean;
  supported?: string[];
} = {}): FakeDocumentEnv {
  FakeRecorderAudioContext.reset();
  FakeMediaRecorder.reset();
  FakeCanvas.reset();
  if (options.supported !== undefined) FakeMediaRecorder.supported = options.supported;
  const documentEnv = fakeDocument();
  vi.stubGlobal('AudioContext', options.audioContext === false ? undefined : FakeRecorderAudioContext);
  vi.stubGlobal('MediaStream', options.mediaStream === false ? undefined : FakeMediaStream);
  vi.stubGlobal('MediaRecorder', options.mediaRecorder === false ? undefined : FakeMediaRecorder);
  vi.stubGlobal('document', options.document === false ? undefined : documentEnv.document);
  return documentEnv;
}

function makeHarness(options: {
  audio?: boolean;
  mediaRecorder?: boolean;
  mediaStream?: boolean;
  audioContext?: boolean;
  document?: boolean;
  supported?: string[];
} = {}): RecorderHarness {
  const documentEnv = installGlobals(options);
  let localTrack: FakeMediaTrack | undefined = new FakeMediaTrack('audio', 'local-audio');
  let activeSpeakerId: string | null = null;
  let closed = false;
  const received: ReceivedMeetingTrack[] = [];
  const closeListeners = new Set<() => void>();
  const publisher = { getLocalAudioTrack: vi.fn(() => localTrack as unknown as MediaStreamTrack | undefined) };
  const subscriber = { getReceivedTracks: vi.fn(() => received) };
  const context: MeetingRecorderContext = {
    participantId: 'p1',
    isClosed: () => closed,
    getLocal: () => ({
      participantId: 'p1', role: 'member', displayName: 'Alice',
      micMuted: false, cameraOff: false, hand: false, sharingScreen: false,
    }) as MeetingLocalSnapshot,
    getView: () => ({
      byId: {}, byTrack: {}, bySource: {}, activeSpeakerId,
      recording: false, budgetMode: 'normal', locked: false, chatDisabled: false,
    }) as MeetingParticipantsView,
    publisher: publisher as unknown as MeetingPublisher,
    subscriber: subscriber as unknown as MeetingSubscriber,
    onClose: (listener) => {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };
  const recorder = createRecorder(context) as MeetingRecorder & { mimeType?: string };
  return {
    recorder, context, publisher, subscriber, received, documentEnv,
    setActiveSpeaker: (id) => { activeSpeakerId = id; },
    setLocalTrack: (track) => { localTrack = track; },
    closeSession: () => {
      closed = true;
      for (const listener of [...closeListeners]) listener();
    },
    get closed() { return closed; },
  };
}

function audioReceived(id: string, participantId = 'p2'): { received: ReceivedMeetingTrack; track: FakeMediaTrack } {
  const track = new FakeMediaTrack('audio', id);
  return {
    track,
    received: {
      trackId: id, mid: `mid-${id}`, participantId, source: 'mic', track: track as unknown as MediaStreamTrack,
      stream: new FakeMediaStream([track]) as unknown as MediaStream,
    },
  };
}

function videoReceived(id: string, participantId: string, source: 'camera' | 'screen'): {
  received: ReceivedMeetingTrack;
  track: FakeMediaTrack;
} {
  const track = new FakeMediaTrack('video', id);
  return {
    track,
    received: {
      trackId: id, mid: `mid-${id}`, participantId, source, track: track as unknown as MediaStreamTrack,
      stream: new FakeMediaStream([track]) as unknown as MediaStream,
    },
  };
}

function trackOf(stream: FakeMediaStream): FakeMediaTrack {
  return stream.getTracks()[0]!;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeRecorderAudioContext.reset();
  FakeMediaRecorder.reset();
  FakeCanvas.reset();
});

describe('meeting recorder support and lifecycle', () => {
  it('reports unsupported with a reason when any browser API is missing', async () => {
    const base = makeHarness({ mediaRecorder: false, mediaStream: false, audioContext: false, document: false });
    expect(base.recorder.state).toBe('unsupported');
    expect((base.recorder as MeetingRecorder).unsupportedReason).toContain('recording');
    await base.recorder.start();
    await base.recorder.stop();
    expect(base.recorder.state).toBe('unsupported');

    const noRecorder = makeHarness({ mediaRecorder: false });
    expect((noRecorder.recorder as MeetingRecorder).unsupportedReason).toContain('MediaRecorder');
    const noAudio = makeHarness({ audioContext: false });
    expect((noAudio.recorder as MeetingRecorder).unsupportedReason).toContain('Web Audio');
    const noStream = makeHarness({ mediaStream: false });
    expect((noStream.recorder as MeetingRecorder).unsupportedReason).toContain('MediaStream');
    const noDocument = makeHarness({ document: false });
    expect((noDocument.recorder as MeetingRecorder).unsupportedReason).toContain('canvas');
  });

  it('creates the audio graph, canvas and MediaRecorder with bounded encoding', async () => {
    const h = makeHarness();
    const states: MeetingRecorderState[] = [];
    h.recorder.on('state', (state) => states.push(state));
    h.received.push(audioReceived('remote-mic').received);
    expect(h.recorder.state).toBe('idle');

    await h.recorder.start();
    expect(h.recorder.state).toBe('recording');
    expect(states).toEqual(['recording']);
    expect(h.recorder.mimeType).toBe('video/webm;codecs=vp8,opus');
    const audioContext = FakeRecorderAudioContext.instances[0]!;
    expect(audioContext.destination?.stream.getAudioTracks()).toHaveLength(1);
    expect(audioContext.sources).toHaveLength(2);
    expect(audioContext.sources.every((source) => source.node.connectedTo === audioContext.destination)).toBe(true);
    const canvas = h.documentEnv.canvases[0]!;
    expect(canvas.width).toBe(RECORDER_WIDTH);
    expect(canvas.height).toBe(RECORDER_HEIGHT);
    expect(canvas.captureFps).toBe(15);
    expect(canvas.context?.fillRects).toContainEqual([0, 0, RECORDER_WIDTH, RECORDER_HEIGHT]);
    expect(canvas.context?.draws).toEqual([]);

    const recorder = FakeMediaRecorder.instances[0]!;
    expect(recorder.stream.getAudioTracks()).toHaveLength(1);
    expect(recorder.stream.getVideoTracks()).toHaveLength(1);
    expect(recorder.options).toEqual({
      mimeType: 'video/webm;codecs=vp8,opus',
      videoBitsPerSecond: RECORDER_VIDEO_BITS_PER_SECOND,
      audioBitsPerSecond: RECORDER_AUDIO_BITS_PER_SECOND,
    });
    expect(recorder.timeslice).toBe(RECORDER_TIMESLICE_MS);
    expect(RECORDER_VIDEO_BITS_PER_SECOND).toBe(800_000);
    expect(RECORDER_AUDIO_BITS_PER_SECOND).toBe(64_000);
    expect(RECORDER_SYNC_INTERVAL_MS).toBe(200);

    // Starting while already recording is a no-op.
    await h.recorder.start();
    expect(FakeMediaRecorder.instances).toHaveLength(1);
  });

  it('feeds silence to the recording, so that it has data while nobody is heard', async () => {
    const h = makeHarness();
    h.setLocalTrack(undefined);
    await h.recorder.start();
    const audioContext = FakeRecorderAudioContext.instances[0]!;
    expect(audioContext.sources).toHaveLength(0);
    expect(audioContext.silence).toEqual({ offset: { value: 0 }, connectedTo: audioContext.destination, started: 1 });
  });

  it('follows audio and video source changes without restarting the recording', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const mic1 = audioReceived('remote-1');
    const camera = videoReceived('camera-p2', 'p2', 'camera');
    const screen = videoReceived('screen-p3', 'p3', 'screen');
    h.received.push(mic1.received);
    h.setActiveSpeaker('p2');
    h.received.push(camera.received);
    await h.recorder.start();
    const audioContext = FakeRecorderAudioContext.instances[0]!;
    expect(audioContext.sources).toHaveLength(2);
    expect(h.documentEnv.videos).toHaveLength(1);
    expect(h.documentEnv.videos[0]?.srcObject?.getTracks()[0]).toBe(camera.track);
    const canvas = h.documentEnv.canvases[0]!;
    expect(canvas.context?.draws).toEqual([[h.documentEnv.videos[0], 0, 0, RECORDER_WIDTH, RECORDER_HEIGHT]]);

    // New remote microphone and local device replacement connect on the next tick.
    const mic2 = audioReceived('remote-2');
    h.received.push(mic2.received);
    const replacementLocal = new FakeMediaTrack('audio', 'local-new');
    h.setLocalTrack(replacementLocal);
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(audioContext.sources).toHaveLength(4);
    const oldLocalSource = audioContext.sources.find((item) => (item.stream.getTracks()[0] as unknown as FakeMediaTrack).id === 'local-audio');
    expect(oldLocalSource?.node.disconnected).toBe(1);

    // A shared screen takes the canvas; removing it returns to the active speaker.
    h.received.push(screen.received);
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(h.documentEnv.videos).toHaveLength(2);
    expect(h.documentEnv.videos[0]?.pauseCalls).toHaveLength(1);
    expect(h.documentEnv.videos[0]?.srcObject).toBeNull();
    expect(h.documentEnv.videos[1]?.srcObject?.getTracks()[0]).toBe(screen.track);
    expect(canvas.context?.draws.at(-1)?.[0]).toBe(h.documentEnv.videos[1]);
    h.received.splice(h.received.indexOf(screen.received), 1);
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(h.documentEnv.videos).toHaveLength(3);
    expect(h.documentEnv.videos[1]?.srcObject).toBeNull();
    expect(h.documentEnv.videos[2]?.srcObject?.getTracks()[0]).toBe(camera.track);

    // The active speaker changing to someone else switches the canvas again; no camera draws black.
    const camera3 = videoReceived('camera-p4', 'p4', 'camera');
    h.received.push(camera3.received);
    h.setActiveSpeaker('p4');
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(h.documentEnv.videos.at(-1)?.srcObject?.getTracks()[0]).toBe(camera3.track);
    h.setActiveSpeaker('unknown');
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(h.documentEnv.videos.at(-1)?.srcObject).toBeNull();
    expect(canvas.context?.draws).toHaveLength(5);

    // Removing a received microphone disconnects its node.
    h.received.splice(h.received.indexOf(mic2.received), 1);
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(audioContext.sources).toHaveLength(4);
    expect(audioContext.sources.filter((item) => item.node.disconnected === 0)).toHaveLength(2);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
  });

  it('delivers data parts in order and stops cleanly with the final part', async () => {
    const h = makeHarness();
    const states: MeetingRecorderState[] = [];
    const parts: Blob[] = [];
    h.recorder.on('state', (state) => states.push(state));
    h.recorder.on('data', (part) => parts.push(part));
    await h.recorder.start();
    const mediaRecorder = FakeMediaRecorder.instances[0]!;
    const part1 = new Blob(['one'], { type: 'video/webm;codecs=vp8,opus' });
    const part2 = new Blob(['two'], { type: 'video/webm;codecs=vp8,opus' });
    mediaRecorder.emitData(part1);
    mediaRecorder.emitData(new Blob([], { type: 'video/webm;codecs=vp8,opus' }));
    mediaRecorder.emitData(part2);
    expect(parts).toEqual([part1, part2]);

    const stopping = h.recorder.stop();
    expect(mediaRecorder.stopCalls).toBe(1);
    expect(h.recorder.state).toBe('recording');
    const finalPart = new Blob(['final'], { type: 'video/webm;codecs=vp8,opus' });
    mediaRecorder.emitData(finalPart);
    mediaRecorder.finish();
    await stopping;
    expect(parts).toEqual([part1, part2, finalPart]);
    expect(h.recorder.state).toBe('stopped');
    expect(states).toEqual(['recording', 'stopped']);
    expect(mediaRecorder.stopCalls).toBe(1);
    await h.recorder.stop();
    expect(mediaRecorder.stopCalls).toBe(1);

    const audioContext = FakeRecorderAudioContext.instances[0]!;
    expect(audioContext.closed).toBe(1);
    expect(audioContext.sources.every((source) => source.node.disconnected === 1)).toBe(true);
    expect(trackOf(audioContext.destination!.stream).stopCount).toBe(1);
    expect(trackOf(h.documentEnv.canvases[0]!.stream).stopCount).toBe(1);
    expect(h.documentEnv.canvases[0]?.width).toBe(0);
    expect(h.documentEnv.canvases[0]?.height).toBe(0);
    expect(h.recorder.mimeType).toBe('video/webm;codecs=vp8,opus');
  });

  it('reports an unknown container type from the first part when isTypeSupported finds none', async () => {
    const mp4 = makeHarness({ supported: [] });
    FakeMediaRecorder.supported = ['video/mp4'];
    // supported comes from reset + supplied list; start over with a fresh harness:
    const mp4Known = makeHarness({ supported: ['video/mp4'] });
    await mp4Known.recorder.start();
    expect(FakeMediaRecorder.instances.at(-1)?.options?.mimeType).toBe('video/mp4');
    void mp4;
    const unknown = makeHarness({ supported: [] });
    FakeMediaRecorder.isTypeSupportedFailure = new Error('no query');
    await unknown.recorder.start();
    const recorder = FakeMediaRecorder.instances.at(-1)!;
    expect(recorder.options?.mimeType).toBeUndefined();
    expect(unknown.recorder.mimeType).toBe('');
    recorder.emitData(new Blob(['x'], { type: 'video/mp4' }));
    expect(unknown.recorder.mimeType).toBe('video/mp4');
    const noStatic = makeHarness();
    const original = FakeMediaRecorder.isTypeSupported;
    Object.defineProperty(FakeMediaRecorder, 'isTypeSupported', { value: undefined, configurable: true });
    await noStatic.recorder.start();
    expect(FakeMediaRecorder.instances.at(-1)?.options?.mimeType).toBeUndefined();
    Object.defineProperty(FakeMediaRecorder, 'isTypeSupported', { value: original, configurable: true });
  });

  it('stops and delivers the last part when the session closes, and unregisters otherwise', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const parts: Blob[] = [];
    h.recorder.on('data', (part) => parts.push(part));
    await h.recorder.start();
    const mediaRecorder = FakeMediaRecorder.instances[0]!;
    h.closeSession();
    expect(mediaRecorder.stopCalls).toBe(1);
    mediaRecorder.emitData(new Blob(['last'], { type: 'video/webm;codecs=vp8,opus' }));
    mediaRecorder.finish();
    await Promise.resolve();
    expect(parts.map((part) => part.size)).toEqual([4]);
    expect(h.recorder.state).toBe('stopped');
    expect(vi.getTimerCount()).toBe(0);
    h.closeSession();
    expect(mediaRecorder.stopCalls).toBe(1);

    vi.useFakeTimers();
    const normal = makeHarness();
    await normal.recorder.start();
    await normal.recorder.start();
    const recorder = FakeMediaRecorder.instances.at(-1)!;
    const stopPromise = normal.recorder.stop();
    recorder.finish();
    await stopPromise;
    normal.closeSession();
    expect(recorder.stopCalls).toBe(1);

    const idle = makeHarness();
    await idle.recorder.stop();
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it('handles stop failures and restarts after stopping', async () => {
    const h = makeHarness();
    await h.recorder.start();
    const first = FakeMediaRecorder.instances[0]!;
    first.stopFailure = new Error('stop failed');
    await h.recorder.stop();
    expect(h.recorder.state).toBe('stopped');

    const replacementTrack = new FakeMediaTrack('audio', 'local-2');
    h.setLocalTrack(replacementTrack);
    await h.recorder.start();
    expect(h.recorder.state).toBe('recording');
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    // A second start while recording is a no-op.
    await h.recorder.start();
    expect(FakeMediaRecorder.instances).toHaveLength(2);
  });

  it('rejects start when closed or a browser step fails and cleans up partial resources', async () => {
    const closed = makeHarness();
    closed.closeSession();
    await expect(closed.recorder.start()).rejects.toBeInstanceOf(InvalidStateError);

    const audioFail = makeHarness();
    FakeRecorderAudioContext.failure = new Error('audio failed');
    await expect(audioFail.recorder.start()).rejects.toThrow('audio failed');
    expect(audioFail.recorder.state).toBe('idle');
    FakeRecorderAudioContext.failure = undefined;

    const noCanvas = makeHarness();
    noCanvas.documentEnv.nextCanvas = () => null;
    await expect(noCanvas.recorder.start()).rejects.toBeInstanceOf(InvalidStateError);
    expect(FakeRecorderAudioContext.instances.at(-1)?.closed).toBe(1);

    const nullContext = makeHarness();
    nullContext.documentEnv.nextCanvas = () => {
      const canvas = new FakeCanvas();
      canvas.context = null;
      return canvas;
    };
    await expect(nullContext.recorder.start()).rejects.toBeInstanceOf(InvalidStateError);

    const noCapture = makeHarness();
    noCapture.documentEnv.nextCanvas = () => {
      const canvas = new FakeCanvas();
      canvas.captureFailure = new Error('no capture');
      return canvas;
    };
    await expect(noCapture.recorder.start()).rejects.toThrow('no capture');

    const recorderFail = makeHarness();
    FakeMediaRecorder.constructorFailure = new Error('recorder failed');
    await expect(recorderFail.recorder.start()).rejects.toThrow('recorder failed');
    expect(FakeRecorderAudioContext.instances.at(-1)?.closed).toBe(1);
    FakeMediaRecorder.constructorFailure = undefined;

    vi.useFakeTimers();
    const drawFailure = makeHarness();
    const video = videoReceived('camera', 'p2', 'camera');
    drawFailure.received.push(video.received);
    drawFailure.setActiveSpeaker('p2');
    await drawFailure.recorder.start();
    const canvas = drawFailure.documentEnv.canvases[0]!;
    canvas.context!.drawImage = () => { throw new Error('draw failed'); };
    // A draw failure during a tick is ignored and recording continues.
    vi.advanceTimersByTime(RECORDER_SYNC_INTERVAL_MS);
    expect(drawFailure.recorder.state).toBe('recording');
    const stopping = drawFailure.recorder.stop();
    FakeMediaRecorder.instances.at(-1)!.finish();
    await stopping;
    expect(drawFailure.recorder.state).toBe('stopped');
  });

  it('ignores unsupported source operations during recording and cleans up on destroy through the session', async () => {
    vi.useFakeTimers();
    const server = new FakeMeetingServer();
    await server.start();
    FakeRecorderAudioContext.reset();
    FakeMediaRecorder.reset();
    FakeCanvas.reset();
    const documentEnv = fakeDocument();
    vi.stubGlobal('AudioContext', FakeRecorderAudioContext);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('document', documentEnv.document);
    const media = new FakeMediaDevices();
    const mic = new FakeMediaTrack('audio', 'session-mic');
    media.queueAudio(new FakeMediaStream([mic]));
    vi.stubGlobal('navigator', { mediaDevices: media });
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const session = await Meeting.connect({
      url: server.url, token: server.token, audio: true, webSocket: wsCtor,
    });
    await server.waitForHello();
    await vi.advanceTimersByTimeAsync(10);
    const recorder = session.createRecorder() as MeetingRecorder & { mimeType?: string };
    const parts: Blob[] = [];
    recorder.on('data', (part) => parts.push(part));
    await recorder.start();
    expect(recorder.state).toBe('recording');
    const mediaRecorder = FakeMediaRecorder.instances[0]!;
    session.destroy();
    expect(mediaRecorder.stopCalls).toBe(1);
    mediaRecorder.emitData(new Blob(['final'], { type: 'video/webm;codecs=vp8,opus' }));
    mediaRecorder.finish();
    await Promise.resolve();
    expect(parts).toHaveLength(1);
    expect(recorder.state).toBe('stopped');
    expect(FakeRecorderAudioContext.instances[0]?.closed).toBe(1);
    expect(documentEnv.canvases[0]?.width).toBe(0);
    expect(mic.stopCount).toBe(1);
    await server.stop();
    void server;
    // Unused session test model helpers are kept for type checking.
    const _track: MeetingTrack = { id: 't', participantId: 'p', source: 'mic' };
    void _track;
    void trackOf;
    void videoReceived;
  });
});

describe('listener failures in the meeting recorder', () => {
  function reportedErrors(): unknown[] {
    const errors: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => errors.push(error));
    return errors;
  }

  it('keeps start, data and stop working when listeners throw', async () => {
    const errors = reportedErrors();
    const stateError = new Error('state listener failed');
    const dataError = new Error('data listener failed');
    const h = makeHarness();
    const parts: Blob[] = [];
    h.recorder.on('state', () => { throw stateError; });
    h.recorder.on('data', (part) => {
      parts.push(part);
      throw dataError;
    });

    await expect(h.recorder.start()).resolves.toBeUndefined();
    expect(h.recorder.state).toBe('recording');
    const audioContext = FakeRecorderAudioContext.instances[0]!;
    expect(audioContext.closed).toBe(0);
    const mediaRecorder = FakeMediaRecorder.instances[0]!;

    const first = new Blob(['one'], { type: 'video/webm;codecs=vp8,opus' });
    const second = new Blob(['two'], { type: 'video/webm;codecs=vp8,opus' });
    mediaRecorder.emitData(first);
    mediaRecorder.emitData(second);
    expect(parts).toEqual([first, second]);

    const stopping = h.recorder.stop();
    mediaRecorder.finish();
    await expect(stopping).resolves.toBeUndefined();
    expect(h.recorder.state).toBe('stopped');
    expect(audioContext.closed).toBe(1);
    expect(errors).toContain(stateError);
    expect(errors).toContain(dataError);
  });

  it('still finishes a stop triggered by the session close when the state listener throws', async () => {
    vi.useFakeTimers();
    const errors = reportedErrors();
    const stateError = new Error('state listener failed');
    const h = makeHarness();
    h.recorder.on('state', () => { throw stateError; });
    await h.recorder.start();
    const mediaRecorder = FakeMediaRecorder.instances[0]!;

    h.closeSession();
    mediaRecorder.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.recorder.state).toBe('stopped');
    expect(FakeRecorderAudioContext.instances[0]?.closed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(errors).toContain(stateError);
  });
});
