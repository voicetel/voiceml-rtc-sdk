import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cameraConstraints,
  classifyCaptureResult,
  listMeetingDevices,
  microphoneConstraints,
  screenConstraints,
  unsupportedCaptureResult,
} from '../../src/meeting/devices.js';
import { createMeetingPreview } from '../../src/meeting/preview.js';
import { createPublisher, PUBLISH_RETRY_DELAYS_MS } from '../../src/meeting/publish.js';
import type { MeetingPublishContext, MeetingPublisher } from '../../src/meeting/publish.js';
import { MeetingError } from '../../src/meeting/types.js';
import type {
  MeetingActionResult,
  MeetingIceServer,
  MeetingParticipantsView,
  MeetingPolicy,
  MeetingPublishRequest,
  MeetingPublishResponse,
  MeetingState,
  MeetingStateRequest,
  MeetingUnpublishRequest,
  MeetingUnpublishResponse,
} from '../../src/meeting/types.js';
import {
  FakeMediaDevices,
  FakeMediaStream,
  FakeMediaTrack,
  FakeRTCPeerConnection,
  SlowGatheringConnection,
  type FakeTransceiver,
} from '../helpers/fake-meeting-media.js';

function policy(overrides: Partial<MeetingPolicy> = {}): MeetingPolicy {
  return {
    camera: {
      high: { rid: 'h', width: 640, height: 360, frameRate: 24, maxBitrate: 400_000 },
      low: { rid: 'l', width: 320, height: 180, frameRate: 15, maxBitrate: 120_000 },
    },
    screen: { rid: 'h', width: 1280, height: 720, frameRate: 5, maxBitrate: 500_000 },
    microphone: { codec: 'opus', maxBitrate: 32_000, dtx: true },
    maxHighLayers: { camera: 1, screen: 1 },
    budgetMode: 'normal',
    ...overrides,
  };
}

const ICE: MeetingIceServer[] = [
  { urls: 'stun:stun.example.invalid:3478' },
  { urls: ['turn:turn.example.invalid:3478'], username: 'user', credential: 'secret' },
];

const VIEW: MeetingParticipantsView = {
  byId: {}, byTrack: {}, bySource: {}, activeSpeakerId: null, recording: false,
  budgetMode: 'normal', locked: false, chatDisabled: false,
};

interface Harness {
  publisher: MeetingPublisher;
  media: FakeMediaDevices;
  signaling: {
    publish: ReturnType<typeof vi.fn>;
    unpublish: ReturnType<typeof vi.fn>;
    state: ReturnType<typeof vi.fn>;
  };
  publishRequests: MeetingPublishRequest[];
  unpublishRequests: MeetingUnpublishRequest[];
  stateRequests: MeetingStateRequest[];
  patches: Array<Record<string, unknown>>;
  audioCallbacks: Array<FakeMediaTrack | undefined>;
  localCallbacks: string[][];
  setState(state: MeetingState): void;
}

function harness(options: {
  audio?: boolean;
  video?: boolean;
  policy?: MeetingPolicy;
  withRtc?: boolean;
  withMedia?: boolean;
  /** The connection class to construct in place of the default fake. */
  connection?: new (configuration?: RTCConfiguration) => FakeRTCPeerConnection;
  onLocalPatch?: MeetingPublishContext['onLocalPatch'];
  onLocalAudioTrack?: MeetingPublishContext['onLocalAudioTrack'];
  onLocalTracks?: MeetingPublishContext['onLocalTracks'];
} = {}): Harness {
  const media = new FakeMediaDevices();
  vi.stubGlobal('RTCPeerConnection', options.withRtc === false ? undefined : options.connection ?? FakeRTCPeerConnection);
  vi.stubGlobal('navigator', options.withMedia === false ? undefined : { mediaDevices: media });
  const publishRequests: MeetingPublishRequest[] = [];
  const unpublishRequests: MeetingUnpublishRequest[] = [];
  const stateRequests: MeetingStateRequest[] = [];
  const patches: Array<Record<string, unknown>> = [];
  const audioCallbacks: Array<FakeMediaTrack | undefined> = [];
  const localCallbacks: string[][] = [];
  let state: MeetingState = 'connected';
  const signaling = {
    publish: vi.fn(async (request: MeetingPublishRequest) => {
      publishRequests.push(request);
      return { sdp: `answer:${request.sdp}`, tracks: request.tracks.map((track) => ({ mid: track.mid, trackId: `trk-${track.mid}` })) };
    }),
    unpublish: vi.fn(async (request: MeetingUnpublishRequest) => {
      unpublishRequests.push(request);
      return { sdp: 'unpublish-answer' };
    }),
    state: vi.fn(async (request: MeetingStateRequest) => {
      stateRequests.push(request);
    }),
  };
  const context: MeetingPublishContext = {
    signaling,
    policy: options.policy ?? policy(),
    iceServers: ICE,
    audio: options.audio === true,
    video: options.video === true,
    participantId: 'p1',
    getState: () => state,
    getLocal: () => ({
      participantId: 'p1', role: 'member', displayName: 'Alice',
      micMuted: false, cameraOff: false, hand: false, sharingScreen: false,
    }),
    getView: () => VIEW,
    onLocalPatch: (patch) => {
      patches.push(patch as Record<string, unknown>);
      options.onLocalPatch?.(patch);
    },
    onLocalAudioTrack: (track) => {
      audioCallbacks.push(track as FakeMediaTrack | undefined);
      options.onLocalAudioTrack?.(track);
    },
    onLocalTracks: (tracks) => {
      localCallbacks.push(tracks.map((local) => `${local.source}:${local.track.id}`));
      options.onLocalTracks?.(tracks);
    },
  };
  const publisher = createPublisher(context);
  return {
    publisher, media, signaling, publishRequests, unpublishRequests, stateRequests, patches, audioCallbacks, localCallbacks,
    setState: (next) => { state = next; },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for publisher condition');
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

function audioStream(id = 'mic-track'): { stream: FakeMediaStream; track: FakeMediaTrack } {
  const track = new FakeMediaTrack('audio', id);
  return { stream: new FakeMediaStream([track]), track };
}

function videoStream(id = 'camera-track'): { stream: FakeMediaStream; track: FakeMediaTrack } {
  const track = new FakeMediaTrack('video', id);
  return { stream: new FakeMediaStream([track]), track };
}

function screenStream(options: { audio?: number } = {}): {
  stream: FakeMediaStream;
  video: FakeMediaTrack;
  audio: FakeMediaTrack[];
} {
  const video = new FakeMediaTrack('video', 'screen-video');
  const audio = Array.from({ length: options.audio ?? 0 }, (_, index) => new FakeMediaTrack('audio', `screen-audio-${index}`));
  return { stream: new FakeMediaStream([video, ...audio]), video, audio };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Whether a promise settled within a short time, for operations that must not wait on a capture. */
async function settles<T>(promise: Promise<T>, timeoutMs = 300): Promise<
  { settled: true; value: T } | { settled: true; error: unknown } | { settled: false }
> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ settled: true as const, value }),
        (error: unknown) => ({ settled: true as const, error }),
      ),
      new Promise<{ settled: false }>((resolve) => { timer = setTimeout(() => resolve({ settled: false }), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The limit the publisher puts on one ICE gathering wait, in milliseconds. */
const GATHER_LIMIT_MS = 5000;

/** Runs the pending promise steps until the condition holds, without advancing the fake clock. */
async function settleUntil(condition: () => boolean): Promise<void> {
  for (let ticks = 0; !condition() && ticks < 500; ticks++) {
    await Promise.resolve();
  }
  expect(condition(), 'the publisher did not reach the expected step').toBe(true);
}

/** Lets every pending promise step run, without advancing the fake clock. */
async function drain(): Promise<void> {
  for (let ticks = 0; ticks < 200; ticks++) {
    await Promise.resolve();
  }
}

/** A start or a stop parked in the ICE gathering wait of its negotiation. */
interface Parked {
  pc: SlowGatheringConnection;
  result: Promise<MeetingActionResult>;
}

/** Runs the action until its negotiation waits for ICE gathering, which then only the test can end. */
async function parkInGathering(action: () => Promise<MeetingActionResult>): Promise<Parked> {
  const result = action();
  await settleUntil(() => vi.getTimerCount() === 1);
  const pc = FakeRTCPeerConnection.instances.at(-1) as SlowGatheringConnection;
  expect(pc.iceGatheringState).toBe('gathering');
  return { pc, result };
}

/** Lets a gathering wait that survived a close run to its limit, so the test sees what follows it. */
async function passGatheringLimit(): Promise<void> {
  await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS);
}

const CLOSED: MeetingActionResult = { status: 'failed', reason: 'The meeting session is closed.' };

/** What closes a session, from the publisher's point of view. */
type Close = 'destroy()' | 'leave()';

const CLOSERS: Record<Close, (h: Harness) => void> = {
  'destroy()': (h) => h.publisher.destroy(),
  // MeetingSession.leave() ends the publisher the way its finish() does: onTerminal('left'), then the closed state.
  'leave()': (h) => {
    h.publisher.onTerminal('left');
    h.setState('closed');
  },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeRTCPeerConnection.reset();
});

describe('capture devices', () => {
  it('lists microphones, cameras and audio outputs and ignores an unreadable device list', async () => {
    expect(await listMeetingDevices()).toEqual([]);
    const media = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: media });
    const all = await listMeetingDevices();
    expect(all.map((device) => device.kind)).toEqual(['audioinput', 'audioinput', 'videoinput', 'videoinput', 'audiooutput']);
    expect(all[1]).toMatchObject({ deviceId: 'mic-2', label: 'USB mic', groupId: 'g2' });
    const microphones = await listMeetingDevices('audioinput');
    expect(microphones).toHaveLength(2);
    const outputs = await listMeetingDevices('audiooutput');
    expect(outputs).toHaveLength(1);
    media.enumerateFailure = new Error('denied');
    expect(await listMeetingDevices()).toEqual([]);
  });

  it('derives constraints from the policy and classifies capture failures', () => {
    const p = policy();
    expect(microphoneConstraints()).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    expect(microphoneConstraints('mic-2')).toMatchObject({ deviceId: { exact: 'mic-2' } });
    expect(microphoneConstraints('')).not.toHaveProperty('deviceId');
    expect(cameraConstraints(p)).toEqual({
      width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 },
    });
    expect(cameraConstraints(p, 'cam-2')).toMatchObject({ deviceId: { exact: 'cam-2' } });
    expect(screenConstraints(p)).toEqual({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 5 } },
      audio: true,
    });

    expect(classifyCaptureResult(Object.assign(new Error('no'), { name: 'NotAllowedError' }), 'mic').status).toBe('denied');
    expect(classifyCaptureResult(Object.assign(new Error('none'), { name: 'NotFoundError' }), 'camera').status).toBe('failed');
    expect(classifyCaptureResult(Object.assign(new Error('none'), { name: 'NotFoundError' }), 'screen').reason).toContain('screen share');
    expect(classifyCaptureResult(Object.assign(new Error('none'), { name: 'NotFoundError' }), 'screenAudio').reason).toContain('screen share');
    expect(classifyCaptureResult(Object.assign(new Error('none'), { name: 'NotSupportedError' }), 'camera').status).toBe('unsupported');
    expect(classifyCaptureResult('plain string', 'mic')).toMatchObject({
      status: 'failed', reason: 'The microphone could not be captured.',
    });
    expect(unsupportedCaptureResult('mic').reason).toContain('getUserMedia');
    expect(unsupportedCaptureResult('screen').reason).toContain('getDisplayMedia');
    expect(unsupportedCaptureResult('screenAudio').reason).toContain('getDisplayMedia');
  });
});

describe('microphone publishing', () => {
  it('acquires, publishes, mutes and unmutes without renegotiating', async () => {
    const h = harness();
    const { stream, track } = audioStream();
    h.media.queueAudio(stream);

    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.media.calls[0]).toEqual({ method: 'getUserMedia', constraints: { audio: microphoneConstraints(), video: false } });
    expect(h.publishRequests).toEqual([{ sdp: 'offer:mid-1', tracks: [{ mid: 'mid-1', source: 'mic' }] }]);
    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.configuration?.iceServers).toEqual([
      { urls: 'stun:stun.example.invalid:3478' },
      { urls: ['turn:turn.example.invalid:3478'], username: 'user', credential: 'secret' },
    ]);
    expect(pc.transceivers[0]?.init).toMatchObject({
      direction: 'sendonly', streams: [stream], sendEncodings: [{ maxBitrate: 32_000 }],
    });
    expect(h.stateRequests).toEqual([{ micMuted: false }]);
    expect(h.patches).toEqual([{ micMuted: false }]);
    expect(track.enabled).toBe(true);
    expect(h.audioCallbacks).toEqual([track]);
    expect(h.publisher.getLocalAudioTrack()).toBe(track);

    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(1);
    expect(h.media.calls).toHaveLength(1);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: false });

    expect(await h.publisher.setMicrophoneEnabled(false)).toEqual({ status: 'ok' });
    expect(track.enabled).toBe(false);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: true });
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
    expect(h.publishRequests).toHaveLength(1);

    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(track.enabled).toBe(true);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: false });
    expect(track.stopCount).toBe(0);
  });

  it('reports unsupported, denied, failed and no-track captures distinctly', async () => {
    const unsupported = harness({ withMedia: false });
    expect(await unsupported.publisher.setMicrophoneEnabled(true)).toEqual({
      status: 'unsupported', reason: expect.stringContaining('getUserMedia'),
    });

    const h = harness();
    h.media.queueAudio(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const denied = await h.publisher.setMicrophoneEnabled(true);
    expect(denied.status).toBe('denied');
    expect(denied.originalError).toBeInstanceOf(Error);
    expect(h.publishRequests).toEqual([]);

    h.media.queueAudio(Object.assign(new Error('missing'), { name: 'NotFoundError' }));
    const missing = await h.publisher.setMicrophoneEnabled(true);
    expect(missing).toMatchObject({ status: 'failed', reason: 'The selected microphone device is not available.' });

    const wrong = videoStream('wrong-kind');
    h.media.queueAudio(wrong.stream);
    expect(await h.publisher.setMicrophoneEnabled(true)).toMatchObject({
      status: 'failed', reason: 'The microphone returned no audio track.',
    });
    expect(wrong.track.stopCount).toBe(1);

    expect(await h.publisher.setMicrophoneEnabled(false)).toEqual({ status: 'ok' });
    expect(h.publishRequests).toEqual([]);
  });

  it('auto-starts requested audio and stops a late permission result after destroy', async () => {
    const h = harness({ audio: true });
    const { stream, track } = audioStream();
    h.media.queueAudio(stream);
    await waitFor(() => h.publishRequests.length === 1);
    expect(track.enabled).toBe(true);

    const late = harness();
    const instancesBefore = FakeRTCPeerConnection.instances.length;
    const deferredStream = deferred<FakeMediaStream>();
    const lateTrack = new FakeMediaTrack('audio', 'late');
    late.media.queueAudio(deferredStream.promise);
    const pending = late.publisher.setMicrophoneEnabled(true);
    await waitFor(() => late.media.calls.length === 1);
    late.publisher.destroy();
    deferredStream.resolve(new FakeMediaStream([lateTrack]));
    expect(await pending).toMatchObject({ status: 'failed', reason: 'The meeting session is closed.' });
    expect(lateTrack.stopCount).toBe(1);
    expect(late.publishRequests).toEqual([]);
    expect(FakeRTCPeerConnection.instances.length).toBe(instancesBefore);
  });
});

describe('camera and screen publishing', () => {
  it('publishes simulcast camera with the policy encodings and replaces its device without renegotiation', async () => {
    const h = harness();
    expect(await h.publisher.selectCamera('')).toMatchObject({ status: 'failed' });
    expect(await h.publisher.selectCamera('cam-2')).toEqual({ status: 'ok' });
    expect(h.media.calls).toEqual([]);

    const first = videoStream('cam-track');
    h.media.queueVideo(first.stream);
    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    expect(h.media.calls.at(-1)?.constraints).toEqual({
      audio: false,
      video: { ...cameraConstraints(policy()), deviceId: { exact: 'cam-2' } },
    });
    expect(h.publishRequests).toEqual([{ sdp: 'offer:mid-1', tracks: [{ mid: 'mid-1', source: 'camera' }] }]);
    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.transceivers[0]?.init?.sendEncodings).toEqual([
      { rid: 'h', maxBitrate: 400_000, maxFramerate: 24, scaleResolutionDownBy: 1 },
      { rid: 'l', maxBitrate: 120_000, maxFramerate: 15, scaleResolutionDownBy: 2 },
    ]);
    expect(h.stateRequests).toEqual([{ cameraOff: false }]);
    expect(h.patches).toEqual([{ cameraOff: false }]);

    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(1);

    const replacement = videoStream('cam-new');
    h.media.queueVideo(replacement.stream);
    expect(await h.publisher.selectCamera('cam-1')).toEqual({ status: 'ok' });
    expect(first.track.stopCount).toBe(1);
    expect(replacement.track.stopCount).toBe(0);
    const sender = pc.transceivers[0]!.sender;
    expect(sender.replaceCalls).toEqual([replacement.track]);
    expect(h.publishRequests).toHaveLength(1);
    expect(h.media.calls.at(-1)?.constraints).toMatchObject({ video: { deviceId: { exact: 'cam-1' } } });

    // A failed replacement leaves the active camera in place and stops the new stream.
    h.media.queueVideo(Object.assign(new Error('busy'), { name: 'NotReadableError' }));
    expect(await h.publisher.selectCamera('cam-2')).toMatchObject({ status: 'failed' });
    expect(sender.track).toBe(replacement.track);
    expect(h.publishRequests).toHaveLength(1);

    // A sender that refuses replaceTrack stops the new stream too.
    sender.replaceFailure = new Error('cannot replace');
    const third = videoStream('cam-third');
    h.media.queueVideo(third.stream);
    expect(await h.publisher.selectCamera('cam-2')).toMatchObject({ status: 'failed' });
    expect(third.track.stopCount).toBe(1);
    expect(sender.track).toBe(replacement.track);
  });

  it('prefers VP8 for camera and screen tracks where codec preferences are supported', async () => {
    const codecs: RTCRtpCodec[] = [
      { mimeType: 'video/H264', clockRate: 90_000 },
      { mimeType: 'video/rtx', clockRate: 90_000, sdpFmtpLine: 'apt=102' },
      { mimeType: 'video/VP9', clockRate: 90_000 },
      { mimeType: 'video/VP8', clockRate: 90_000 },
      { mimeType: 'video/rtx', clockRate: 90_000, sdpFmtpLine: 'apt=96' },
    ];
    const getCapabilities = vi.fn((kind: string) =>
      kind === 'video' ? { codecs, headerExtensions: [] } : null);
    vi.stubGlobal('RTCRtpSender', { getCapabilities });
    const h = harness();

    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    const camera = videoStream();
    h.media.queueVideo(camera.stream);
    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    const screen = screenStream();
    h.media.queueScreen(screen.stream);
    expect(await h.publisher.startScreenShare()).toEqual({ status: 'ok' });

    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(getCapabilities).toHaveBeenCalledWith('video');
    expect(pc.transceivers).toHaveLength(3);
    expect(pc.transceivers[0]!.codecPreferencesCalls).toEqual([]);
    const expected: RTCRtpCodec[] = [
      { mimeType: 'video/VP8', clockRate: 90_000 },
      { mimeType: 'video/rtx', clockRate: 90_000, sdpFmtpLine: 'apt=96' },
      { mimeType: 'video/H264', clockRate: 90_000 },
      { mimeType: 'video/rtx', clockRate: 90_000, sdpFmtpLine: 'apt=102' },
      { mimeType: 'video/VP9', clockRate: 90_000 },
    ];
    expect(pc.transceivers[1]!.codecPreferencesCalls).toEqual([expected]);
    expect(pc.transceivers[2]!.codecPreferencesCalls).toEqual([expected]);
  });

  it('keeps the browser codec order when setCodecPreferences is unavailable', async () => {
    const codecs: RTCRtpCodec[] = [
      { mimeType: 'video/H264', clockRate: 90_000 },
      { mimeType: 'video/VP8', clockRate: 90_000 },
    ];
    const getCapabilities = vi.fn(() => ({ codecs, headerExtensions: [] }));
    vi.stubGlobal('RTCRtpSender', { getCapabilities });
    FakeRTCPeerConnection.supportsSetCodecPreferences = false;
    const h = harness();

    const camera = videoStream();
    h.media.queueVideo(camera.stream);
    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    const screen = screenStream();
    h.media.queueScreen(screen.stream);
    expect(await h.publisher.startScreenShare()).toEqual({ status: 'ok' });

    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.transceivers[0]!.codecPreferencesCalls).toEqual([]);
    expect(pc.transceivers[1]!.codecPreferencesCalls).toEqual([]);
    expect(h.publishRequests.at(-1)?.tracks).toEqual([
      { mid: 'mid-1', source: 'camera' },
      { mid: 'mid-2', source: 'screen' },
    ]);
  });

  it('refuses video and screen publishing in audio-only mode without dropping audio', async () => {
    const h = harness();
    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    h.publisher.onMode('audio_only');
    const calls = h.media.calls.length;
    expect(await h.publisher.startVideo()).toMatchObject({ status: 'failed', reason: expect.stringContaining('audio-only') });
    expect(await h.publisher.startScreenShare()).toMatchObject({ status: 'failed', reason: expect.stringContaining('audio-only') });
    expect(h.media.calls).toHaveLength(calls);
    expect(mic.track.stopCount).toBe(0);
    expect(mic.track.enabled).toBe(true);
    expect(await h.publisher.setMicrophoneEnabled(false)).toEqual({ status: 'ok' });
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
  });

  it('stops active video when the mode becomes audio-only and handles policy updates', async () => {
    const h = harness();
    const camera = videoStream();
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    h.publisher.onMode('audio_only');
    await waitFor(() => h.unpublishRequests.length === 1);
    expect(h.unpublishRequests[0]).toMatchObject({ mids: ['mid-1'] });
    expect(camera.track.stopCount).toBe(1);
    expect(h.patches.some((patch) => patch.cameraOff === true)).toBe(true);
    h.publisher.onPolicy(policy({ budgetMode: 'normal' }));
    expect(h.patches.at(-1)).toEqual({ cameraOff: true });
  });

  it('leaves the video out of the restore when the session comes back audio-only', async () => {
    const h = harness();
    const camera = videoStream();
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    h.publisher.onPolicy(policy({ budgetMode: 'audio_only' }));
    expect(await h.publisher.restore()).toEqual({ status: 'ok' });
    expect(camera.track.stopCount).toBe(1);
    expect(h.publishRequests).toHaveLength(1);
    expect(h.unpublishRequests).toHaveLength(0);
  });

  it('puts no newly chosen device on a camera that was stopped while the device was applied', async () => {
    const h = harness();
    const camera = videoStream();
    const chosen = videoStream();
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    h.media.queueVideo(chosen.stream);
    const sender = FakeRTCPeerConnection.instances[0]!.transceivers[0]!.sender;
    const replace = sender.replaceTrack.bind(sender);
    let stopping: Promise<unknown> | undefined;
    sender.replaceTrack = async (track) => {
      await replace(track);
      stopping ??= h.publisher.stopVideo();
    };
    expect(await h.publisher.selectCamera('cam-2')).toEqual({ status: 'ok' });
    expect(await stopping).toEqual({ status: 'ok' });
    expect(camera.track.stopCount).toBe(1);
    expect(chosen.track.stopCount).toBe(1);
    expect(h.publisher.getLocalTracks()).toEqual([]);
  });

  it('stops a mode change while capture is pending and stops tracks when negotiation fails', async () => {
    const h = harness();
    const pending = deferred<FakeMediaStream>();
    const camera = videoStream();
    h.media.queueVideo(pending.promise);
    const running = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 1);
    h.publisher.onMode('audio_only');
    pending.resolve(camera.stream);
    expect(await running).toMatchObject({ status: 'failed', reason: expect.stringContaining('audio-only') });
    expect(camera.track.stopCount).toBe(1);

    const failure = harness();
    failure.signaling.publish.mockRejectedValueOnce(new Error('publish refused'));
    const failedCamera = videoStream();
    failure.media.queueVideo(failedCamera.stream);
    const result = await failure.publisher.startVideo();
    expect(result).toMatchObject({ status: 'failed', reason: 'The meeting media could not be published.' });
    expect(result.originalError).toBeInstanceOf(Error);
    expect(failedCamera.track.stopCount).toBe(1);
    expect(FakeRTCPeerConnection.instances[0]?.transceivers[0]).toMatchObject({ stopped: 1, removed: true });
    expect(failure.patches.at(-1)).toEqual({ cameraOff: true });
  });

  it('does not accumulate live or offered transceivers across failed publishes', async () => {
    const h = harness();
    h.signaling.publish.mockRejectedValue(new Error('publish refused'));

    const first = videoStream('first-failed');
    h.media.queueVideo(first.stream);
    expect(await h.publisher.startVideo()).toMatchObject({ status: 'failed' });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const liveTransceivers = () => pc.transceivers.filter((transceiver) => transceiver.stopped === 0 && !transceiver.removed);
    expect(pc.transceivers).toHaveLength(1);
    expect(pc.transceivers[0]).toMatchObject({ stopped: 1, removed: true });
    expect(liveTransceivers()).toHaveLength(0);
    expect(first.track.stopCount).toBe(1);

    const second = videoStream('second-failed');
    h.media.queueVideo(second.stream);
    expect(await h.publisher.startVideo()).toMatchObject({ status: 'failed' });
    expect(liveTransceivers()).toHaveLength(0);
    expect(pc.transceivers.every((transceiver) => transceiver.stopped === 1 && transceiver.removed)).toBe(true);
    expect(pc.offers).toEqual(['offer:mid-1', 'offer:mid-2']);
    expect(second.track.stopCount).toBe(1);
  });

  it('reports unsupported and failed camera captures', async () => {
    const unsupported = harness({ withMedia: false });
    expect(await unsupported.publisher.startVideo()).toMatchObject({ status: 'unsupported' });

    const h = harness();
    h.media.queueVideo(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    expect((await h.publisher.startVideo()).status).toBe('denied');
    h.media.queueVideo(audioStream().stream);
    expect(await h.publisher.startVideo()).toMatchObject({ status: 'failed', reason: 'The camera returned no video track.' });

    const noRtc = harness({ withRtc: false });
    const stream = videoStream();
    noRtc.media.queueVideo(stream.stream);
    expect(await noRtc.publisher.startVideo()).toMatchObject({ status: 'unsupported' });
    expect(stream.track.stopCount).toBe(1);

    const ctorFailure = harness();
    FakeRTCPeerConnection.createdFailure = new Error('constructor failed');
    const another = videoStream();
    ctorFailure.media.queueVideo(another.stream);
    expect(await ctorFailure.publisher.startVideo()).toMatchObject({ status: 'unsupported' });
    expect(another.track.stopCount).toBe(1);
    FakeRTCPeerConnection.createdFailure = undefined;

    const addFailure = harness();
    FakeRTCPeerConnection.addTransceiverFailure = new Error('add failed');
    const rejected = videoStream();
    addFailure.media.queueVideo(rejected.stream);
    expect(await addFailure.publisher.startVideo()).toMatchObject({ status: 'failed' });
    expect(rejected.track.stopCount).toBe(1);
    FakeRTCPeerConnection.addTransceiverFailure = undefined;

    const remoteFailure = harness();
    const remoteStream = videoStream();
    remoteFailure.media.queueVideo(remoteStream.stream);
    const spy = vi.spyOn(FakeRTCPeerConnection.prototype, 'setRemoteDescription').mockRejectedValueOnce(new Error('remote refused'));
    expect(await remoteFailure.publisher.startVideo()).toMatchObject({
      status: 'failed', reason: 'The meeting media could not be published.',
    });
    expect(remoteStream.track.stopCount).toBe(1);
    spy.mockRestore();
  });

  it('publishes screen share with optional screen audio and stops on track ended or stop', async () => {
    const h = harness();
    const screen = screenStream({ audio: 2 });
    h.media.queueScreen(screen.stream);
    expect(await h.publisher.startScreenShare()).toEqual({ status: 'ok' });
    expect(h.media.calls[0]?.method).toBe('getDisplayMedia');
    expect(h.media.calls[0]?.constraints).toEqual(screenConstraints(policy()));
    expect(h.publishRequests[0]).toEqual({
      sdp: 'offer:mid-1,mid-2',
      tracks: [{ mid: 'mid-1', source: 'screen' }, { mid: 'mid-2', source: 'screenAudio' }],
    });
    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.transceivers[0]?.init).toMatchObject({
      direction: 'sendonly',
      sendEncodings: [{ maxBitrate: 500_000, maxFramerate: 5 }],
    });
    expect(pc.transceivers[1]?.init?.sendEncodings).toEqual([{ maxBitrate: 32_000 }]);
    expect(screen.audio[1]?.stopCount).toBe(1);
    expect(h.patches).toEqual([{ sharingScreen: true }]);

    expect(await h.publisher.startScreenShare()).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(1);

    // Browser ended event stops screen video + audio and unpublishes both mids.
    screen.video.end();
    await waitFor(() => h.unpublishRequests.length === 1);
    expect(h.unpublishRequests[0]).toMatchObject({ mids: ['mid-1', 'mid-2'] });
    expect(screen.video.stopCount).toBe(1);
    expect(screen.audio[0]?.stopCount).toBe(1);
    expect(pc.transceivers.every((transceiver) => transceiver.stopped === 0 && transceiver.direction === 'inactive')).toBe(true);
    expect(pc.transceivers.every((transceiver) => transceiver.sender.track === null)).toBe(true);
    expect(h.patches.at(-1)).toEqual({ sharingScreen: false });

    // Stop again is a no-op.
    expect(await h.publisher.stopScreenShare()).toEqual({ status: 'ok' });
    expect(h.unpublishRequests).toHaveLength(1);
  });

  it('publishes screen video alone, stops on command, and handles errors', async () => {
    const h = harness();
    const screen = screenStream();
    h.media.queueScreen(screen.stream);
    expect(await h.publisher.startScreenShare()).toEqual({ status: 'ok' });
    expect(h.publishRequests[0]?.tracks).toEqual([{ mid: 'mid-1', source: 'screen' }]);
    expect(h.unpublishRequests).toEqual([]);
    expect(await h.publisher.stopScreenShare()).toEqual({ status: 'ok' });
    expect(h.unpublishRequests[0]).toMatchObject({ mids: ['mid-1'] });
    expect(screen.video.stopCount).toBe(1);

    const unsupported = harness({ withMedia: false });
    expect(await unsupported.publisher.startScreenShare()).toMatchObject({ status: 'unsupported' });

    const denied = harness();
    denied.media.queueScreen(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    expect((await denied.publisher.startScreenShare()).status).toBe('denied');
    const wrong = audioStream();
    denied.media.queueScreen(wrong.stream);
    expect(await denied.publisher.startScreenShare()).toMatchObject({
      status: 'failed', reason: 'Screen sharing returned no video track.',
    });
    expect(wrong.track.stopCount).toBe(1);

    const failure = harness();
    failure.signaling.unpublish.mockRejectedValueOnce(new Error('unpublish failed'));
    const screen2 = screenStream();
    failure.media.queueScreen(screen2.stream);
    await failure.publisher.startScreenShare();
    const stopped = await failure.publisher.stopScreenShare();
    expect(stopped).toMatchObject({ status: 'failed', reason: 'The meeting media could not be unpublished.' });
    expect(screen2.video.stopCount).toBe(1);
    expect(FakeRTCPeerConnection.instances[0]?.transceivers[0]).toMatchObject({ stopped: 0, direction: 'inactive' });
    expect(FakeRTCPeerConnection.instances[0]?.transceivers[0]?.sender.track).toBeNull();
  });

  it('auto-starts requested video and stops a pending screen capture after destroy', async () => {
    const h = harness({ video: true });
    const camera = videoStream();
    h.media.queueVideo(camera.stream);
    await waitFor(() => h.publishRequests.length === 1);
    expect(camera.track.enabled).toBe(true);

    const late = harness();
    const deferredScreen = deferred<FakeMediaStream>();
    const screen = screenStream();
    late.media.queueScreen(deferredScreen.promise);
    const sharing = late.publisher.startScreenShare();
    await waitFor(() => late.media.calls.length === 1);
    late.publisher.destroy();
    deferredScreen.resolve(screen.stream);
    expect(await sharing).toMatchObject({ status: 'failed', reason: 'The meeting session is closed.' });
    expect(screen.video.stopCount).toBe(1);
    expect(late.publishRequests).toEqual([]);
  });
});

describe('renegotiating a published track without stopping its transceiver', () => {
  it('keeps a camera that was the first transceiver in the BUNDLE group when it is stopped and started again', async () => {
    const h = harness();
    const first = videoStream('first-camera');
    h.media.queueVideo(first.stream);
    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.transceivers).toHaveLength(1);

    expect(await h.publisher.stopVideo()).toEqual({ status: 'ok' });
    expect(h.unpublishRequests[0]).toMatchObject({ mids: ['mid-1'] });
    expect(pc.transceivers[0]).toMatchObject({ stopped: 0, direction: 'inactive' });
    expect(pc.transceivers[0]!.sender.track).toBeNull();
    expect(first.track.stopCount).toBe(1);

    const second = videoStream('second-camera');
    h.media.queueVideo(second.stream);
    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    expect(h.publishRequests[1]).toMatchObject({ tracks: [{ mid: 'mid-2', source: 'camera' }] });
    expect(pc.transceivers.map((transceiver) => [transceiver.mid, transceiver.stopped, transceiver.direction])).toEqual([
      ['mid-1', 0, 'inactive'],
      ['mid-2', 0, 'sendonly'],
    ]);
    expect(pc.transceivers[1]!.sender.track).toBe(second.track);
  });
});

describe('a microphone muted by a host', () => {
  /** The service closes the publication of a microphone a host mutes, and says so with this event. */
  async function hostMuted(): Promise<{ h: Harness; mic: ReturnType<typeof audioStream>; pc: FakeRTCPeerConnection }> {
    const h = harness();
    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    h.publisher.onMuted({ participantId: 'p1', mic: true });
    await drain();
    return { h, mic, pc: FakeRTCPeerConnection.instances[0]! };
  }

  it('is kept, and published again when the participant unmutes', async () => {
    const { h, mic, pc } = await hostMuted();
    expect(mic.track.enabled).toBe(false);
    expect(mic.track.stopCount).toBe(0);
    expect(pc.transceivers[0]).toMatchObject({ stopped: 0, direction: 'inactive' });
    expect(pc.transceivers[0]!.sender.track).toBeNull();
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);

    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.media.calls).toHaveLength(1);
    expect(h.publishRequests.map((request) => request.tracks)).toEqual([
      [{ mid: 'mid-1', source: 'mic' }], [{ mid: 'mid-2', source: 'mic' }],
    ]);
    expect(pc.transceivers.map((transceiver) => transceiver.mid)).toEqual(['mid-1', 'mid-2']);
    expect(pc.transceivers[0]).toMatchObject({ stopped: 0, direction: 'inactive' });
    expect(pc.transceivers[1]).toMatchObject({ stopped: 0, direction: 'sendonly' });
    expect(pc.transceivers[1]!.sender.track).toBe(mic.track);
    expect(mic.track.enabled).toBe(true);
    expect(h.patches.at(-1)).toEqual({ micMuted: false });
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: false });

    // Published again, it is muted and unmuted in place as before.
    expect(await h.publisher.setMicrophoneEnabled(false)).toEqual({ status: 'ok' });
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(2);
  });

  it('stays muted and closed when it cannot be published again, and the next unmute tries again', async () => {
    const { h, mic } = await hostMuted();
    h.signaling.publish.mockRejectedValueOnce(new Error('refused'));
    expect(await h.publisher.setMicrophoneEnabled(true)).toMatchObject({ status: 'failed' });
    expect(mic.track.enabled).toBe(false);
    expect(mic.track.stopCount).toBe(0);
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
    expect(h.stateRequests).toEqual([{ micMuted: false }]);

    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.publishRequests.at(-1)?.tracks).toEqual([{ mid: 'mid-3', source: 'mic' }]);
    expect(mic.track.enabled).toBe(true);
  });

  it('is not published by another source that starts meanwhile', async () => {
    const { h, mic } = await hostMuted();
    h.media.queueVideo(videoStream().stream);
    expect(await h.publisher.startVideo()).toEqual({ status: 'ok' });
    expect(h.publishRequests.at(-1)?.tracks.map((track) => track.source)).toEqual(['camera']);
    expect(mic.track.enabled).toBe(false);
  });

  it('stays muted when the host mutes again while it is published', async () => {
    const { h, mic } = await hostMuted();
    const answer = deferred<MeetingPublishResponse>();
    h.signaling.publish.mockImplementationOnce(() => answer.promise);
    const unmuting = h.publisher.setMicrophoneEnabled(true);
    await waitFor(() => h.signaling.publish.mock.calls.length === 2);
    h.publisher.onMuted({ participantId: 'p1', mic: true });
    answer.resolve({ sdp: 'answer', tracks: [{ mid: 'mid-2', trackId: 'trk-mid-2' }] });
    expect(await unmuting).toEqual({ status: 'failed', reason: 'The microphone was muted by a host.' });
    await drain();
    expect(mic.track.enabled).toBe(false);
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
    expect(h.stateRequests).toEqual([{ micMuted: false }]);

    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.signaling.publish).toHaveBeenCalledTimes(3);
  });

  it('stays muted when the mute overtakes an unmute that was already asked for', async () => {
    const h = harness();
    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.setMicrophoneEnabled(false);
    const unmuting = h.publisher.setMicrophoneEnabled(true);
    h.publisher.onMuted({ participantId: 'p1', mic: true });
    await unmuting;
    await drain();
    expect(mic.track.enabled).toBe(false);
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
  });

  it('takes another device while it is closed, and publishes that one', async () => {
    const { h, mic } = await hostMuted();
    const usb = audioStream('usb');
    h.media.queueAudio(usb.stream);
    expect(await h.publisher.selectMicrophone('mic-2')).toEqual({ status: 'ok' });
    expect(mic.track.stopCount).toBe(1);
    expect(usb.track.enabled).toBe(false);
    expect(h.publishRequests).toHaveLength(1);
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(usb.track.enabled).toBe(true);
    expect(FakeRTCPeerConnection.instances[0]!.transceivers.at(-1)?.sender.track).toBe(usb.track);
  });

  it('comes back muted after a reconnect, already published', async () => {
    const { h, mic } = await hostMuted();
    expect(await h.publisher.restore()).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(2);
    expect(mic.track.enabled).toBe(false);
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(2);
    expect(mic.track.enabled).toBe(true);
  });

  it('is left alone when the publication the mute was about is gone, or the session closed', async () => {
    const restored = harness();
    const mic = audioStream();
    restored.media.queueAudio(mic.stream);
    await restored.publisher.setMicrophoneEnabled(true);
    const restoring = restored.publisher.restore();
    restored.publisher.onMuted({ participantId: 'p1', mic: true });
    await restoring;
    await drain();
    expect(mic.track.enabled).toBe(false);
    expect(await restored.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(restored.publishRequests).toHaveLength(2);

    const { h, mic: kept } = await hostMuted();
    h.signaling.publish.mockImplementationOnce(async () => { h.setState('closed'); throw new Error('gone'); });
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual(CLOSED);
    expect(kept.track.enabled).toBe(false);
  });
});

describe('adopting pre-join preview tracks', () => {
  it('publishes live preview tracks without a new capture, applies mute state and encodings, and owns them', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const microphone = audioStream('preview-mic');
    const camera = videoStream('preview-camera');
    previewMedia.queueAudio(microphone.stream).queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone('mic-2');
    await preview.startCamera('cam-1');

    const h = harness({ audio: true, video: true });
    h.publisher.onMuted({ participantId: 'p1', mic: true });
    const adopted = await h.publisher.adopt(preview);
    expect(adopted).toEqual({ status: 'ok' });
    expect(h.media.calls).toHaveLength(0);
    expect(h.publishRequests).toHaveLength(1);
    expect(h.publishRequests[0]?.tracks.map((item) => item.source)).toEqual(['mic', 'camera']);
    expect(microphone.track.enabled).toBe(false);
    expect(preview.microphone).toBeNull();
    expect(preview.camera).toBeNull();

    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.transceivers[0]!.init?.sendEncodings?.[0]?.maxBitrate).toBe(32_000);
    expect(pc.transceivers[1]!.init?.sendEncodings?.map((encoding) => encoding.rid)).toEqual(['h', 'l']);

    // The preview no longer stops adopted tracks; the publisher does.
    preview.stop();
    expect(microphone.track.stopCount).toBe(0);
    expect(camera.track.stopCount).toBe(0);
    await expect(h.publisher.stopVideo()).resolves.toEqual({ status: 'ok' });
    expect(camera.track.stopCount).toBe(1);
    h.publisher.destroy();
    expect(microphone.track.stopCount).toBe(1);
  });

  it('remembers the adopted preview device ids for later camera and microphone captures', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const microphone = audioStream('preview-chosen-mic');
    const camera = videoStream('preview-chosen-camera');
    previewMedia.queueAudio(microphone.stream).queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone('mic-2');
    await preview.startCamera('cam-2');

    const h = harness({ audio: true, video: true });
    await expect(h.publisher.adopt(preview)).resolves.toEqual({ status: 'ok' });

    h.media.queueVideo(videoStream('camera-after-toggle').stream);
    await expect(h.publisher.stopVideo()).resolves.toEqual({ status: 'ok' });
    await expect(h.publisher.startVideo()).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls[0]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: false, video: cameraConstraints(policy(), 'cam-2') },
    });

    h.media.queueAudio(audioStream('mic-after-end').stream);
    microphone.track.end();
    await waitFor(() => h.publisher.getLocalAudioTrack() === undefined);
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls[1]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: microphoneConstraints('mic-2'), video: false },
    });

    h.media.queueAudio(audioStream('mic-override').stream);
    await expect(h.publisher.selectMicrophone('mic-default')).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls[2]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: microphoneConstraints('mic-default'), video: false },
    });

    h.media.queueVideo(videoStream('camera-override').stream);
    await expect(h.publisher.selectCamera('cam-1')).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls[3]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: false, video: cameraConstraints(policy(), 'cam-1') },
    });
  });

  it('leaves device selection unset when an adopted preview was captured without a device id', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const microphone = audioStream('preview-default-mic');
    const camera = videoStream('preview-default-camera');
    expect(microphone.track.getSettings().deviceId).toBe('preview-default-mic');
    expect(camera.track.getSettings().deviceId).toBe('preview-default-camera');
    previewMedia.queueAudio(microphone.stream).queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone();
    await preview.startCamera();

    const h = harness({ audio: true, video: true });
    await expect(h.publisher.adopt(preview)).resolves.toEqual({ status: 'ok' });

    h.media.queueVideo(videoStream('camera-unset').stream);
    await expect(h.publisher.stopVideo()).resolves.toEqual({ status: 'ok' });
    await expect(h.publisher.startVideo()).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls[0]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: false, video: cameraConstraints(policy(), undefined) },
    });

    h.media.queueAudio(audioStream('mic-unset').stream);
    microphone.track.end();
    await waitFor(() => h.publisher.getLocalAudioTrack() === undefined);
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls[1]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: microphoneConstraints(undefined), video: false },
    });
  });

  it('falls back to normal capture for ended or missing preview tracks', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const previewTrack = audioStream('preview-ended');
    previewMedia.queueAudio(previewTrack.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone();
    (preview.microphone as unknown as FakeMediaTrack).end();
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'failed' });
    expect(preview.microphone).not.toBeNull();
    expect((preview.microphone as unknown as FakeMediaTrack).readyState).toBe('ended');

    const h = harness({ audio: true, video: true });
    const fallbackAudio = audioStream('fallback-mic');
    const fallbackVideo = videoStream('fallback-camera');
    h.media.queueAudio(fallbackAudio.stream).queueVideo(fallbackVideo.stream);
    const adopted = await h.publisher.adopt(preview);
    expect(adopted).toEqual({ status: 'ok' });
    expect(h.media.calls.map((call) => call.constraints)).toEqual([
      { audio: microphoneConstraints(), video: false },
      { audio: false, video: cameraConstraints(policy(), undefined) },
    ]);
    expect(h.publishRequests.at(-1)?.tracks.map((item) => item.source)).toEqual(['mic', 'camera']);
    expect(h.audioCallbacks.at(-1)).toBe(fallbackAudio.track);
    preview.stop();
  });

  it('publishes a fallback microphone muted when a host mute arrived before the adopt', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const preview = createMeetingPreview();
    const h = harness({ audio: true, video: false });
    const fallback = audioStream('fallback-muted');
    h.media.queueAudio(fallback.stream);
    h.publisher.onMuted({ participantId: 'p1', mic: true });
    expect(await h.publisher.adopt(preview)).toEqual({ status: 'ok' });
    expect(h.publisher.getLocalAudioTrack()).toBe(fallback.track);
    expect(fallback.track.enabled).toBe(false);
    expect(h.stateRequests).toEqual([{ micMuted: true }]);
    expect(h.patches).toEqual([{ micMuted: true }, { micMuted: true }]);
  });

  it('skips camera in audio-only mode and stops failed adopted streams', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const microphone = audioStream('audio-only-mic');
    const camera = videoStream('audio-only-camera');
    previewMedia.queueAudio(microphone.stream).queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone();
    await preview.startCamera();

    const h = harness({ audio: true, video: true, policy: policy({ budgetMode: 'audio_only' }) });
    await expect(h.publisher.adopt(preview)).resolves.toEqual({ status: 'ok' });
    expect(h.media.calls).toHaveLength(0);
    expect(h.publishRequests[0]?.tracks.map((item) => item.source)).toEqual(['mic']);
    expect(preview.camera).toBe(camera.track);
    preview.stop();
    expect(camera.track.stopCount).toBe(1);

    const secondMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: secondMedia });
    const failedMic = audioStream('no-rtc-mic');
    secondMedia.queueAudio(failedMic.stream);
    const second = createMeetingPreview();
    await second.startMicrophone();
    const noRtc = harness({ audio: true, video: false, withRtc: false });
    await expect(noRtc.publisher.adopt(second)).resolves.toMatchObject({ status: 'unsupported' });
    expect(failedMic.track.stopCount).toBe(1);
    second.stop();
  });
});

describe('microphone selection, forced mute and shutdown', () => {
  it('selects a microphone before capture and replaces an active one without renegotiation', async () => {
    const h = harness();
    expect(await h.publisher.selectMicrophone('')).toMatchObject({ status: 'failed' });
    expect(await h.publisher.selectMicrophone('mic-2')).toEqual({ status: 'ok' });
    expect(h.media.calls).toEqual([]);
    const first = audioStream('mic-first');
    h.media.queueAudio(first.stream);
    await h.publisher.setMicrophoneEnabled(true);
    expect(h.media.calls[0]?.constraints).toMatchObject({ audio: { deviceId: { exact: 'mic-2' } } });
    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.transceivers[0]?.sender.replaceCalls).toEqual([]);

    h.media.queueAudio(audioStream('mic-new').stream);
    expect(await h.publisher.selectMicrophone('mic-default')).toEqual({ status: 'ok' });
    expect(first.track.stopCount).toBe(1);
    expect(h.publisher.getLocalAudioTrack()).toBe(pc.transceivers[0]?.sender.track);
    expect(h.audioCallbacks.at(-1)).toBe(pc.transceivers[0]?.sender.track);
    expect(pc.transceivers[0]?.sender.replaceCalls).toHaveLength(1);
    expect(h.publishRequests).toHaveLength(1);

    // When muted, the replacement track arrives muted.
    await h.publisher.setMicrophoneEnabled(false);
    const replacement = audioStream('mic-muted');
    h.media.queueAudio(replacement.stream);
    expect(await h.publisher.selectMicrophone('mic-2')).toEqual({ status: 'ok' });
    expect(replacement.track.enabled).toBe(false);
    expect(first.track.stopCount).toBe(1);
    expect(pc.transceivers[0]?.sender.track).toBe(replacement.track);
  });

  it('applies forced mute locally and removes forced video or screen shares', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    const screen = screenStream({ audio: 1 });
    h.media.queueAudio(mic.stream).queueVideo(camera.stream).queueScreen(screen.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    await h.publisher.startScreenShare();

    h.publisher.onMuted({ participantId: 'someone-else', mic: true, camera: true, screen: true });
    expect(mic.track.enabled).toBe(true);
    expect(h.unpublishRequests).toEqual([]);

    h.publisher.onMuted({ participantId: 'p1', mic: true, camera: true, screen: true });
    expect(mic.track.enabled).toBe(false);
    await waitFor(() => h.unpublishRequests.some((request) => request.mids.includes('mid-2')));
    expect(h.patches.at(-1)).toMatchObject({ cameraOff: true, sharingScreen: false });
    expect(camera.track.stopCount).toBe(1);
    expect(screen.video.stopCount).toBe(1);
    expect(h.unpublishRequests.at(-1)?.mids).toEqual(expect.arrayContaining(['mid-2', 'mid-3', 'mid-4']));
  });

  it('stops every track and closes the connection on terminal and destroy', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    const screen = screenStream({ audio: 1 });
    h.media.queueAudio(mic.stream).queueVideo(camera.stream).queueScreen(screen.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    await h.publisher.startScreenShare();
    const pc = FakeRTCPeerConnection.instances[0]!;
    const transceivers: FakeTransceiver[] = pc.transceivers;
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
    h.publisher.onTerminal('left');
    expect(h.audioCallbacks.at(-1)).toBeUndefined();
    expect(h.publisher.getLocalAudioTrack()).toBeUndefined();
    expect(mic.track.stopCount).toBe(1);
    expect(camera.track.stopCount).toBe(1);
    expect(screen.video.stopCount).toBe(1);
    expect(screen.audio[0]?.stopCount).toBe(1);
    expect(transceivers.every((transceiver) => transceiver.stopped === 1)).toBe(true);
    expect(pc.closeCalls).toBe(1);
    h.publisher.destroy();
    expect(pc.closeCalls).toBe(1);
    expect(await h.publisher.setMicrophoneEnabled(true)).toMatchObject({ status: 'failed', reason: 'The meeting session is closed.' });
    expect(await h.publisher.startVideo()).toMatchObject({ status: 'failed' });
    expect(await h.publisher.stopVideo()).toMatchObject({ status: 'failed' });
    expect(await h.publisher.startScreenShare()).toMatchObject({ status: 'failed' });
    expect(await h.publisher.stopScreenShare()).toMatchObject({ status: 'failed' });
    expect(await h.publisher.selectCamera('cam-1')).toMatchObject({ status: 'failed' });
    expect(await h.publisher.selectMicrophone('mic-1')).toMatchObject({ status: 'failed' });
  });

  it('handles track-ended events for microphone and camera and ignores events after destroy', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    h.media.queueAudio(mic.stream).queueVideo(camera.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    mic.track.end();
    await waitFor(() => h.unpublishRequests.length === 1);
    expect(h.unpublishRequests[0]).toMatchObject({ mids: ['mid-1'] });
    expect(h.patches.some((patch) => patch.micMuted === true)).toBe(true);
    camera.track.end();
    await waitFor(() => h.unpublishRequests.length === 2);
    expect(h.unpublishRequests[1]).toMatchObject({ mids: ['mid-2'] });
    expect(h.patches.some((patch) => patch.cameraOff === true)).toBe(true);

    h.publisher.destroy();
    h.publisher.onMuted({ participantId: 'p1', mic: true, camera: true, screen: true });
    h.publisher.onMode('audio_only');
    h.publisher.onPolicy(policy({ budgetMode: 'blocked' }));
    expect(h.unpublishRequests).toHaveLength(2);
  });

  it('rejects state reports silently and stops a track when the session is closed during replace', async () => {
    const h = harness();
    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    h.signaling.state.mockRejectedValueOnce(new Error('state unavailable'));
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });

    const deferredStream = deferred<FakeMediaStream>();
    const late = audioStream('late-replace');
    h.media.queueAudio(deferredStream.promise);
    const replacement = h.publisher.selectMicrophone('mic-2');
    await waitFor(() => h.media.calls.length === 2);
    h.publisher.destroy();
    deferredStream.resolve(late.stream);
    expect(await replacement).toMatchObject({ status: 'failed', reason: 'The meeting session is closed.' });
    expect(late.track.stopCount).toBe(1);
  });

  it('restores publications on a new connection without stopping or duplicating active tracks', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    h.media.queueAudio(mic.stream).queueVideo(camera.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    const oldPc = FakeRTCPeerConnection.instances[0]!;
    const requestsBefore = h.publishRequests.length;
    const callbacksBefore = h.audioCallbacks.length;

    expect(await h.publisher.restore()).toEqual({ status: 'ok' });
    expect(oldPc.closeCalls).toBe(1);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    const newPc = FakeRTCPeerConnection.instances[1]!;
    expect(newPc.transceivers).toHaveLength(2);
    expect(newPc.transceivers.map((item) => item.sender.track)).toEqual([mic.track, camera.track]);
    expect(h.publishRequests).toHaveLength(requestsBefore + 1);
    expect(h.publishRequests.at(-1)?.tracks).toEqual([
      { mid: 'mid-1', source: 'mic' },
      { mid: 'mid-2', source: 'camera' },
    ]);
    expect(mic.track.stopCount).toBe(0);
    expect(camera.track.stopCount).toBe(0);
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
    expect(h.audioCallbacks).toHaveLength(callbacksBefore);

    expect(await h.publisher.stopVideo()).toEqual({ status: 'ok' });
    expect(camera.track.stopCount).toBe(1);
    mic.track.end();
    await waitFor(() => h.unpublishRequests.length >= 2);
    expect(await h.publisher.restore()).toEqual({ status: 'ok' });
    expect(newPc.closeCalls).toBe(1);
  });

  it('keeps active tracks through failed restore paths and publishes them on retry', async () => {
    const publishFailure = harness();
    const mic = audioStream();
    publishFailure.media.queueAudio(mic.stream);
    await publishFailure.publisher.setMicrophoneEnabled(true);
    publishFailure.signaling.publish.mockRejectedValueOnce(new Error('publish down'));
    expect(await publishFailure.publisher.restore()).toMatchObject({ status: 'failed' });
    expect(mic.track.stopCount).toBe(0);
    expect(publishFailure.publisher.getLocalAudioTrack()).toBe(mic.track);
    expect(await publishFailure.publisher.restore()).toEqual({ status: 'ok' });

    const addFailure = harness();
    const mic2 = audioStream('mic-2');
    addFailure.media.queueAudio(mic2.stream);
    await addFailure.publisher.setMicrophoneEnabled(true);
    FakeRTCPeerConnection.addTransceiverFailure = new Error('add refused');
    expect(await addFailure.publisher.restore()).toMatchObject({ status: 'failed' });
    expect(mic2.track.stopCount).toBe(0);
    expect(addFailure.publisher.getLocalAudioTrack()).toBe(mic2.track);
    FakeRTCPeerConnection.addTransceiverFailure = undefined;
    expect(await addFailure.publisher.restore()).toEqual({ status: 'ok' });

    const noRtc = harness();
    const mic3 = audioStream('mic-3');
    noRtc.media.queueAudio(mic3.stream);
    await noRtc.publisher.setMicrophoneEnabled(true);
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(await noRtc.publisher.restore()).toMatchObject({ status: 'unsupported' });
    expect(mic3.track.stopCount).toBe(0);
    expect(noRtc.publisher.getLocalAudioTrack()).toBe(mic3.track);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    expect(await noRtc.publisher.restore()).toEqual({ status: 'ok' });

    expect(await noRtc.publisher.stopVideo()).toEqual({ status: 'ok' });
    noRtc.publisher.destroy();
    expect(await noRtc.publisher.restore()).toMatchObject({ status: 'failed', reason: 'The meeting session is closed.' });
  });

  it('refuses replacement when the sender is missing and handles non-video screen capture without audio', async () => {
    const h = harness();
    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    await h.publisher.setMicrophoneEnabled(true);
    const pc = FakeRTCPeerConnection.instances[0]!;
    (pc.transceivers[0]!.sender as unknown as { replaceTrack: unknown }).replaceTrack = undefined;
    const newTrack = audioStream('new-mic');
    h.media.queueAudio(newTrack.stream);
    expect(await h.publisher.selectMicrophone('mic-2')).toMatchObject({ status: 'unsupported' });
    expect(newTrack.track.stopCount).toBe(1);
    expect(mic.track.stopCount).toBe(0);
  });
});

describe('a capture that waits on the user', () => {
  it('mutes the microphone while a camera capture is waiting', async () => {
    const h = harness();
    const mic = audioStream();
    h.media.queueAudio(mic.stream);
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    const prompt = deferred<FakeMediaStream>();
    h.media.queueVideo(prompt.promise);
    const starting = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 2);
    const reports = h.stateRequests.length;
    const patches = h.patches.length;

    const muted = await settles(h.publisher.setMicrophoneEnabled(false));
    expect(muted).toEqual({ settled: true, value: { status: 'ok' } });
    expect(mic.track.enabled).toBe(false);
    expect(h.patches.slice(patches)).toEqual([{ micMuted: true }]);
    expect(h.stateRequests.slice(reports)).toEqual([{ micMuted: true }]);
    expect(h.publishRequests).toHaveLength(1);

    prompt.resolve(videoStream().stream);
    expect(await starting).toEqual({ status: 'ok' });
    expect(h.publishRequests[1]?.tracks.map((track) => track.source)).toEqual(['mic', 'camera']);
    expect(mic.track.enabled).toBe(false);
    expect(h.stateRequests.at(-1)).toEqual({ cameraOff: false });
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
  });

  it('removes forced camera and screen sources without waiting for a capture', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    const screen = screenStream({ audio: 1 });
    const late = videoStream('late-camera');
    h.media.queueAudio(mic.stream).queueVideo(camera.stream).queueScreen(screen.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    await h.publisher.startScreenShare();
    const pending = deferred<FakeMediaStream>();
    h.media.queueVideo(pending.promise);
    const selecting = h.publisher.selectCamera('cam-1');
    await waitFor(() => h.media.calls.length === 4);

    h.publisher.onMuted({ participantId: 'p1', camera: true, screen: true });
    expect(await settles(waitFor(() => h.unpublishRequests.length === 1))).toMatchObject({ settled: true });
    expect(h.unpublishRequests[0]?.mids).toEqual(expect.arrayContaining(['mid-2', 'mid-3', 'mid-4']));
    expect(camera.track.stopCount).toBe(1);
    expect(screen.video.stopCount).toBe(1);
    expect(screen.audio[0]?.stopCount).toBe(1);
    expect(h.patches.at(-1)).toEqual({ cameraOff: true, sharingScreen: false });
    expect(mic.track.enabled).toBe(true);

    // The replacement arrives after its camera was removed: it is stopped, not applied.
    pending.resolve(late.stream);
    expect(await selecting).toEqual({ status: 'ok' });
    expect(late.track.stopCount).toBe(1);
    expect(FakeRTCPeerConnection.instances[0]?.transceivers[1]?.sender.replaceCalls).toEqual([null]);
    expect(h.publishRequests).toHaveLength(3);
  });

  it('removes video for a mode change without waiting for a capture', async () => {
    const h = harness();
    const mic = audioStream('mic-mode');
    const camera = videoStream('camera-mode');
    const screen = screenStream();
    const picker = deferred<FakeMediaStream>();
    h.media.queueAudio(mic.stream).queueVideo(camera.stream).queueScreen(picker.promise);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    const sharing = h.publisher.startScreenShare();
    await waitFor(() => h.media.calls.length === 3);

    h.publisher.onMode('audio_only');
    expect(await settles(waitFor(() => h.unpublishRequests.length === 1))).toMatchObject({ settled: true });
    expect(h.unpublishRequests[0]?.mids).toEqual(['mid-2']);
    expect(camera.track.stopCount).toBe(1);
    expect(mic.track.stopCount).toBe(0);

    picker.resolve(screen.stream);
    expect(await sharing).toMatchObject({ status: 'failed', reason: expect.stringContaining('audio-only') });
    expect(screen.video.stopCount).toBe(1);
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
  });

  it('removes a track that ended without waiting for a capture', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    const late = videoStream('late-camera');
    const pending = deferred<FakeMediaStream>();
    h.media.queueAudio(mic.stream).queueVideo(camera.stream);
    await h.publisher.setMicrophoneEnabled(true);
    await h.publisher.startVideo();
    h.media.queueVideo(pending.promise);
    const selecting = h.publisher.selectCamera('cam-1');
    await waitFor(() => h.media.calls.length === 3);

    camera.track.end();
    expect(await settles(waitFor(() => h.unpublishRequests.length === 1))).toMatchObject({ settled: true });
    expect(h.unpublishRequests[0]?.mids).toEqual(['mid-2']);
    expect(h.patches.at(-1)).toEqual({ cameraOff: true });

    pending.resolve(late.stream);
    expect(await selecting).toEqual({ status: 'ok' });
    expect(late.track.stopCount).toBe(1);
    expect(h.publishRequests).toHaveLength(2);
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
  });

  it('restores publications without waiting, then publishes the late capture once', async () => {
    const h = harness();
    const mic = audioStream();
    const camera = videoStream();
    const prompt = deferred<FakeMediaStream>();
    h.media.queueAudio(mic.stream).queueVideo(prompt.promise);
    await h.publisher.setMicrophoneEnabled(true);
    const starting = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 2);

    expect(await settles(h.publisher.restore())).toEqual({ settled: true, value: { status: 'ok' } });
    expect(h.publishRequests).toHaveLength(2);
    expect(h.publishRequests[1]?.tracks).toEqual([{ mid: 'mid-1', source: 'mic' }]);
    expect(FakeRTCPeerConnection.instances[0]?.closeCalls).toBe(1);
    expect(mic.track.stopCount).toBe(0);

    prompt.resolve(camera.stream);
    expect(await starting).toEqual({ status: 'ok' });
    expect(h.publishRequests).toHaveLength(3);
    expect(h.publishRequests[2]?.tracks).toEqual([{ mid: 'mid-1', source: 'mic' }, { mid: 'mid-2', source: 'camera' }]);
    expect(h.publishRequests.filter((request) => request.tracks.some((track) => track.source === 'camera'))).toHaveLength(1);
    expect(FakeRTCPeerConnection.instances[1]?.transceivers.map((item) => item.sender.track)).toEqual([mic.track, camera.track]);
    expect(camera.track.stopCount).toBe(0);
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);

    // Closed while the capture still waits: the late stream is stopped and nothing is published.
    const closed = harness();
    const closedMic = audioStream('mic-closed');
    const lateCamera = videoStream('late-camera');
    const never = deferred<FakeMediaStream>();
    closed.media.queueAudio(closedMic.stream).queueVideo(never.promise);
    await closed.publisher.setMicrophoneEnabled(true);
    const lateStart = closed.publisher.startVideo();
    await waitFor(() => closed.media.calls.length === 2);
    expect(await closed.publisher.restore()).toEqual({ status: 'ok' });
    closed.publisher.destroy();
    never.resolve(lateCamera.stream);
    expect(await lateStart).toEqual({ status: 'failed', reason: 'The meeting session is closed.' });
    expect(lateCamera.track.stopCount).toBe(1);
    expect(closed.publishRequests.filter((request) => request.tracks.some((track) => track.source === 'camera'))).toHaveLength(0);
  });

  it('keeps a host mute that arrives while the microphone start is waiting', async () => {
    const h = harness();
    const prompt = deferred<FakeMediaStream>();
    const mic = audioStream('host-muted');
    h.media.queueAudio(prompt.promise);
    const starting = h.publisher.setMicrophoneEnabled(true);
    await waitFor(() => h.media.calls.length === 1);

    h.publisher.onMuted({ participantId: 'p1', mic: true });
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
    prompt.resolve(mic.stream);
    expect(await starting).toEqual({ status: 'ok' });
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
    expect(mic.track.enabled).toBe(false);
    expect(h.patches.filter((patch) => patch.micMuted === false)).toEqual([]);
    expect(h.stateRequests.filter((request) => request.micMuted === false)).toEqual([]);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: true });
    expect(h.publishRequests).toHaveLength(1);

    // An explicit unmute afterwards still wins.
    expect(await h.publisher.setMicrophoneEnabled(true)).toEqual({ status: 'ok' });
    expect(mic.track.enabled).toBe(true);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: false });
  });

  it('mutes the microphone while its own start is waiting', async () => {
    const h = harness();
    const prompt = deferred<FakeMediaStream>();
    const mic = audioStream('muted-during-start');
    h.media.queueAudio(prompt.promise);
    const starting = h.publisher.setMicrophoneEnabled(true);
    await waitFor(() => h.media.calls.length === 1);

    expect(await settles(h.publisher.setMicrophoneEnabled(false))).toEqual({ settled: true, value: { status: 'ok' } });
    expect(h.patches.at(-1)).toEqual({ micMuted: true });
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: true });
    prompt.resolve(mic.stream);
    expect(await starting).toEqual({ status: 'ok' });
    expect(h.publisher.getLocalAudioTrack()).toBe(mic.track);
    expect(mic.track.enabled).toBe(false);
    expect(h.stateRequests.filter((request) => request.micMuted === false)).toEqual([]);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: true });
  });

  it('keeps the call order of mute and unmute issued during a microphone capture', async () => {
    const h = harness();
    const prompt = deferred<FakeMediaStream>();
    const mic = audioStream('ordered');
    h.media.queueAudio(prompt.promise);
    const muting = h.publisher.setMicrophoneEnabled(false);
    const starting = h.publisher.setMicrophoneEnabled(true);
    await waitFor(() => h.media.calls.length === 1);
    expect(await muting).toEqual({ status: 'ok' });
    prompt.resolve(mic.stream);
    expect(await starting).toEqual({ status: 'ok' });
    expect(mic.track.enabled).toBe(true);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: false });

    // Live, then muted, then live again while the first capture waits: the last call wins, with one publication.
    const again = harness();
    const waiting = deferred<FakeMediaStream>();
    const slowMic = audioStream('slow-mic');
    const lastMic = audioStream('last-wins');
    again.media.queueAudio(waiting.promise).queueAudio(lastMic.stream);
    const first = again.publisher.setMicrophoneEnabled(true);
    await waitFor(() => again.media.calls.length === 1);
    expect(await settles(again.publisher.setMicrophoneEnabled(false))).toEqual({ settled: true, value: { status: 'ok' } });
    const last = again.publisher.setMicrophoneEnabled(true);
    await waitFor(() => again.media.calls.length === 2);
    waiting.resolve(slowMic.stream);
    expect(await Promise.all([first, last])).toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(lastMic.track.enabled).toBe(true);
    expect(again.publisher.getLocalAudioTrack()).toBe(lastMic.track);
    expect(slowMic.track.stopCount).toBe(1);
    expect(again.publishRequests).toHaveLength(1);
    expect(again.stateRequests.at(-1)).toEqual({ micMuted: false });
  });

  it('cancels a start that a later stop or forced removal supersedes', async () => {
    const h = harness();
    const prompt = deferred<FakeMediaStream>();
    const camera = videoStream('stopped-camera');
    h.media.queueVideo(prompt.promise);
    const starting = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 1);
    expect(await settles(h.publisher.stopVideo())).toEqual({ settled: true, value: { status: 'ok' } });
    prompt.resolve(camera.stream);
    expect(await starting).toEqual({ status: 'failed', reason: 'The start was cancelled.' });
    expect(camera.track.stopCount).toBe(1);

    const picker = deferred<FakeMediaStream>();
    const screen = screenStream();
    h.media.queueScreen(picker.promise);
    const sharing = h.publisher.startScreenShare();
    await waitFor(() => h.media.calls.length === 2);
    expect(await settles(h.publisher.stopScreenShare())).toEqual({ settled: true, value: { status: 'ok' } });
    picker.resolve(screen.stream);
    expect(await sharing).toEqual({ status: 'failed', reason: 'The start was cancelled.' });
    expect(screen.video.stopCount).toBe(1);

    const forced = deferred<FakeMediaStream>();
    const forcedCamera = videoStream('forced-camera');
    h.media.queueVideo(forced.promise);
    const forcedStart = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 3);
    h.publisher.onMuted({ participantId: 'p1', camera: true });
    forced.resolve(forcedCamera.stream);
    expect(await forcedStart).toEqual({ status: 'failed', reason: 'The start was cancelled.' });
    expect(forcedCamera.track.stopCount).toBe(1);
    expect(h.patches).toEqual([]);
    expect(h.publishRequests).toEqual([]);
  });

  it('starts the camera on a device chosen while its capture was waiting', async () => {
    const h = harness();
    const prompt = deferred<FakeMediaStream>();
    const first = videoStream('first-camera');
    h.media.queueVideo(prompt.promise);
    const starting = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 1);
    const chosen = videoStream('chosen-camera');
    h.media.queueVideo(chosen.stream);
    const selecting = h.publisher.selectCamera('cam-2');
    await waitFor(() => h.media.calls.length === 2);
    expect(h.media.calls[1]?.constraints).toMatchObject({ video: { deviceId: { exact: 'cam-2' } } });

    prompt.resolve(first.stream);
    expect(await Promise.all([starting, selecting])).toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(first.track.stopCount).toBe(1);
    expect(chosen.track.stopCount).toBe(0);
    expect(h.publishRequests).toHaveLength(1);
    expect(h.publishRequests[0]?.tracks.map((track) => track.source)).toEqual(['camera']);
    expect(h.publisher.getLocalAudioTrack()).toBeUndefined();
  });

  it('publishes once when a source is started again while its first capture waits', async () => {
    const h = harness();
    const prompt = deferred<FakeMediaStream>();
    const waiting = videoStream('waiting-camera');
    const quick = videoStream('quick-camera');
    h.media.queueVideo(prompt.promise).queueVideo(quick.stream);
    const first = h.publisher.startVideo();
    const second = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 2);

    prompt.resolve(waiting.stream);
    expect(await Promise.all([first, second])).toEqual([{ status: 'ok' }, { status: 'ok' }]);
    expect(h.publishRequests).toHaveLength(1);
    expect(h.publishRequests[0]?.tracks.map((track) => track.source)).toEqual(['camera']);
    expect([waiting.track.stopCount, quick.track.stopCount].sort()).toEqual([0, 1]);
    expect(h.patches.filter((patch) => patch.cameraOff === true)).toEqual([]);
  });

  it('keeps the newest device selection when an older capture answers last', async () => {
    const h = harness();
    const camera = videoStream('camera');
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    const pc = FakeRTCPeerConnection.instances[0]!;
    const slow = deferred<FakeMediaStream>();
    const slowCamera = videoStream('slow-camera');
    const fastCamera = videoStream('fast-camera');
    h.media.queueVideo(slow.promise).queueVideo(fastCamera.stream);
    const older = h.publisher.selectCamera('cam-1');
    const newer = h.publisher.selectCamera('cam-2');
    await waitFor(() => h.media.calls.length === 3);
    expect(await newer).toEqual({ status: 'ok' });
    expect(fastCamera.track.stopCount).toBe(0);

    slow.resolve(slowCamera.stream);
    expect(await older).toEqual({ status: 'ok' });
    expect(slowCamera.track.stopCount).toBe(1);
    expect(pc.transceivers[0]?.sender.replaceCalls).toEqual([fastCamera.track]);
    expect(camera.track.stopCount).toBe(1);
    expect(h.media.calls[2]?.constraints).toMatchObject({ video: { deviceId: { exact: 'cam-2' } } });
  });

  it('captures a source missing from the adopted preview without holding mute', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const microphone = audioStream('preview-mic');
    previewMedia.queueAudio(microphone.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone();
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'failed' });

    const h = harness({ audio: true, video: true });
    const prompt = deferred<FakeMediaStream>();
    const camera = videoStream('late-camera');
    h.media.queueVideo(prompt.promise);
    const adopting = h.publisher.adopt(preview);
    await waitFor(() => h.media.calls.length === 1);
    expect(await settles(h.publisher.setMicrophoneEnabled(false))).toEqual({ settled: true, value: { status: 'ok' } });
    expect(microphone.track.enabled).toBe(false);
    expect(h.publishRequests.map((request) => request.tracks.map((track) => track.source))).toEqual([['mic']]);
    const mutedAt = h.patches.length;

    prompt.resolve(camera.stream);
    expect(await adopting).toEqual({ status: 'ok' });
    expect(h.publishRequests.map((request) => request.tracks.map((track) => track.source))).toEqual([['mic'], ['mic', 'camera']]);
    expect(camera.track.stopCount).toBe(0);
    expect(microphone.track.enabled).toBe(false);
    expect(h.patches.slice(mutedAt)).toEqual([{ cameraOff: false }]);
    expect(h.publisher.getLocalAudioTrack()).toBe(microphone.track);
    preview.stop();
  });
});

// A negotiation waits for ICE gathering behind a slow relay; a close does not
// wait for it. The fake clock shows whether its five-second timer survives.

describe.each(['destroy()', 'leave()'] as const)('a publish negotiation in flight when %s closes the session', (close) => {
  it('leaves no ICE gathering timer behind', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('parked-camera').stream);
    const { result } = await parkInGathering(() => h.publisher.startVideo());

    CLOSERS[close](h);
    expect(vi.getTimerCount()).toBe(0);
    expect(await result).toEqual(CLOSED);
  });

  it('sends no publish afterwards', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('parked-camera').stream);
    const { result } = await parkInGathering(() => h.publisher.startVideo());

    CLOSERS[close](h);
    await passGatheringLimit();
    await result;
    expect(h.publishRequests).toEqual([]);
    expect(h.stateRequests).toEqual([]);
  });

  it('applies nothing to the closed connection', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('parked-camera').stream);
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());
    const offer = pc.localDescription;
    const setRemote = vi.spyOn(pc, 'setRemoteDescription');

    CLOSERS[close](h);
    expect(pc.closeCalls).toBe(1);
    await passGatheringLimit();
    await result;
    expect(setRemote).not.toHaveBeenCalled();
    expect(pc.remoteDescription).toBeNull();
    expect(pc.localDescription).toBe(offer);
    expect(pc.gatheringListenerCount).toBe(0);
  });

  it('stops the track, reports the closed failure and emits no local patch after the close', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    const camera = videoStream('parked-camera');
    h.media.queueVideo(camera.stream);
    const { result } = await parkInGathering(() => h.publisher.startVideo());

    CLOSERS[close](h);
    expect(camera.track.stopCount).toBe(1);
    expect(camera.track.readyState).toBe('ended');
    await passGatheringLimit();
    await result;
    expect(h.patches).toEqual([]);
    expect(h.stateRequests).toEqual([]);
    expect(await result).toEqual(CLOSED);
  });
});

describe('a publish negotiation still awaiting a step when destroy() closes the session', () => {
  it('applies nothing when the close lands while the offer is created', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    const camera = videoStream('offer-pending');
    h.media.queueVideo(camera.stream);
    const offer = deferred<RTCSessionDescriptionInit>();
    vi.spyOn(SlowGatheringConnection.prototype, 'createOffer').mockImplementationOnce(() => offer.promise);
    const starting = h.publisher.startVideo();
    await settleUntil(() => FakeRTCPeerConnection.instances.length === 1);
    const pc = FakeRTCPeerConnection.instances[0] as SlowGatheringConnection;

    h.publisher.destroy();
    offer.resolve({ type: 'offer', sdp: 'offer:late' });
    await drain();
    expect(pc.localDescription).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.publishRequests).toEqual([]);
    expect(h.patches).toEqual([]);
    expect(await starting).toEqual(CLOSED);
  });

  it('starts no gathering wait when the close lands while the local description is set', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('description-pending').stream);
    const described = deferred<void>();
    // Gathering starts with the local description, which the test holds back.
    vi.spyOn(SlowGatheringConnection.prototype, 'setLocalDescription').mockImplementationOnce(async function (this: SlowGatheringConnection, description) {
      this.iceGatheringState = 'gathering';
      await described.promise;
      await FakeRTCPeerConnection.prototype.setLocalDescription.call(this, description);
    });
    const starting = h.publisher.startVideo();
    await settleUntil(() => FakeRTCPeerConnection.instances[0]?.offers.length === 1);
    const pc = FakeRTCPeerConnection.instances[0] as SlowGatheringConnection;

    h.publisher.destroy();
    described.resolve();
    await drain();
    expect(vi.getTimerCount()).toBe(0);
    expect(pc.gatheringListenerCount).toBe(0);
    expect(h.publishRequests).toEqual([]);
    expect(h.patches).toEqual([]);
    expect(await starting).toEqual(CLOSED);
  });

  it('applies no answer and emits no patch when the publish answer arrives after the close', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('answer-late').stream);
    const answer = deferred<MeetingPublishResponse>();
    h.signaling.publish.mockImplementationOnce(() => answer.promise);
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());
    pc.completeGathering();
    await settleUntil(() => h.signaling.publish.mock.calls.length === 1);
    expect(h.signaling.publish.mock.calls[0]?.[0]).toEqual({
      sdp: 'offer:mid-1', tracks: [{ mid: 'mid-1', source: 'camera' }],
    });
    const setRemote = vi.spyOn(pc, 'setRemoteDescription');

    h.publisher.destroy();
    answer.resolve({ sdp: 'answer:late', tracks: [{ mid: 'mid-1', trackId: 'trk-late' }] });
    expect(await result).toEqual(CLOSED);
    expect(setRemote).not.toHaveBeenCalled();
    expect(pc.remoteDescription).toBeNull();
    expect(h.patches).toEqual([]);
    expect(h.stateRequests).toEqual([]);
  });

  it('reports the closed failure when the close lands while the answer is applied', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('answer-applied').stream);
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());
    const applied = deferred<void>();
    const setRemote = vi.spyOn(pc, 'setRemoteDescription').mockImplementationOnce(() => applied.promise);
    pc.completeGathering();
    await settleUntil(() => setRemote.mock.calls.length === 1);

    h.publisher.destroy();
    applied.resolve();
    expect(await result).toEqual(CLOSED);
    expect(h.patches).toEqual([]);
    expect(h.stateRequests).toEqual([]);
  });
});

describe('an unpublish negotiation in flight when destroy() closes the session', () => {
  /** Publishes the camera through a completed gathering wait, so a later stop has something to unpublish. */
  async function publishedCamera(h: Harness, track: FakeMediaTrack): Promise<void> {
    h.media.queueVideo(new FakeMediaStream([track]));
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());
    pc.completeGathering();
    expect(await result).toEqual({ status: 'ok' });
  }

  it('leaves no ICE gathering timer behind', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    await publishedCamera(h, videoStream('unpublish-parked').track);
    const { result } = await parkInGathering(() => h.publisher.stopVideo());

    h.publisher.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(await result).toEqual(CLOSED);
  });

  it('applies no answer when the unpublish answer arrives after the close', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    await publishedCamera(h, videoStream('unpublish-answered').track);
    const answer = deferred<MeetingUnpublishResponse>();
    h.signaling.unpublish.mockImplementationOnce(() => answer.promise);
    const { pc, result } = await parkInGathering(() => h.publisher.stopVideo());
    const setRemote = vi.spyOn(pc, 'setRemoteDescription');
    pc.completeGathering();
    await settleUntil(() => h.signaling.unpublish.mock.calls.length === 1);

    h.publisher.destroy();
    answer.resolve({ sdp: 'unpublish-answer-late' });
    expect(await result).toEqual(CLOSED);
    expect(setRemote).not.toHaveBeenCalled();
    expect(h.patches).toEqual([{ cameraOff: false }, { cameraOff: true }]);
  });

  it('reports the closed failure when the close lands while the unpublish answer is applied', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    await publishedCamera(h, videoStream('unpublish-applying').track);
    const { pc, result } = await parkInGathering(() => h.publisher.stopVideo());
    const applied = deferred<void>();
    const setRemote = vi.spyOn(pc, 'setRemoteDescription').mockImplementationOnce(() => applied.promise);
    pc.completeGathering();
    await settleUntil(() => setRemote.mock.calls.length === 1);

    h.publisher.destroy();
    applied.resolve();
    expect(await result).toEqual(CLOSED);
    expect(h.patches).toEqual([{ cameraOff: false }, { cameraOff: true }]);
  });

  it('sends no unpublish afterwards and reports the closed failure', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    const camera = videoStream('unpublish-parked');
    await publishedCamera(h, camera.track);
    const { pc, result } = await parkInGathering(() => h.publisher.stopVideo());
    const setRemote = vi.spyOn(pc, 'setRemoteDescription');
    // The removal itself is reported before its negotiation.
    expect(camera.track.stopCount).toBe(1);
    const patches = [...h.patches];

    h.publisher.destroy();
    await passGatheringLimit();
    await result;
    expect(h.unpublishRequests).toEqual([]);
    expect(setRemote).not.toHaveBeenCalled();
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'answer:offer:mid-1' });
    expect(h.patches).toEqual(patches);
    expect(await result).toEqual(CLOSED);
  });
});

describe('ICE gathering before a publish', () => {
  it('publishes once the gathering event reports completion, and keeps no timer or listener', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('slow-camera').stream);
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());

    await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS - 1);
    expect(h.publishRequests).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    pc.completeGathering();
    expect(await result).toEqual({ status: 'ok' });
    expect(h.publishRequests).toEqual([{ sdp: 'offer:mid-1', tracks: [{ mid: 'mid-1', source: 'camera' }] }]);
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'answer:offer:mid-1' });
    expect(vi.getTimerCount()).toBe(0);
    expect(pc.gatheringListenerCount).toBe(0);
    expect(h.patches).toEqual([{ cameraOff: false }]);
  });

  it('publishes at the first candidate reachable from outside, while gathering goes on', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('quick-camera').stream);
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());

    pc.findCandidate('host');
    await drain();
    expect(h.publishRequests).toEqual([]);
    pc.findCandidate('relay');
    expect(await result).toEqual({ status: 'ok' });
    expect(pc.iceGatheringState).toBe('gathering');
    expect(h.publishRequests).toEqual([{ sdp: 'offer:mid-1', tracks: [{ mid: 'mid-1', source: 'camera' }] }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(pc.gatheringListenerCount).toBe(0);
  });

  it('publishes at the five-second limit when gathering never reports completion', async () => {
    vi.useFakeTimers();
    const h = harness({ connection: SlowGatheringConnection });
    h.media.queueVideo(videoStream('slower-camera').stream);
    const { pc, result } = await parkInGathering(() => h.publisher.startVideo());

    await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS - 1);
    expect(h.publishRequests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ status: 'ok' });
    expect(h.publishRequests).toEqual([{ sdp: 'offer:mid-1', tracks: [{ mid: 'mid-1', source: 'camera' }] }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(pc.gatheringListenerCount).toBe(0);
    // A late event reaches no listener and publishes nothing more.
    pc.completeGathering();
    expect(h.publishRequests).toHaveLength(1);
  });
});

describe('the local tracks an application can show', () => {
  it('lists what is published, each on a stream of its own, and tells when it changes', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const h = harness();
    expect(h.publisher.getLocalTracks()).toEqual([]);

    const camera = videoStream('cam-a');
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    const [local] = h.publisher.getLocalTracks();
    expect(local).toMatchObject({ source: 'camera', kind: 'video' });
    expect(local?.track).toBe(camera.track);
    expect(local?.stream.getTracks()).toEqual([camera.track]);
    expect(Object.isFrozen(h.publisher.getLocalTracks())).toBe(true);

    const screen = screenStream({ audio: 1 });
    h.media.queueScreen(screen.stream);
    await h.publisher.startScreenShare();
    const shared = h.publisher.getLocalTracks();
    expect(shared[0]).toBe(local);
    expect(shared.map(({ source, kind }) => [source, kind])).toEqual([['camera', 'video'], ['screen', 'video'], ['screenAudio', 'audio']]);
    expect(shared[1]?.stream.getTracks()).toEqual([screen.video]);

    const other = videoStream('cam-b');
    h.media.queueVideo(other.stream);
    await h.publisher.selectCamera('cam-2');
    await h.publisher.stopScreenShare();
    other.track.end();
    await waitFor(() => h.publisher.getLocalTracks().length === 0);
    expect(h.localCallbacks).toEqual([
      ['camera:cam-a'],
      ['camera:cam-a', 'screen:screen-video', 'screenAudio:screen-audio-0'],
      ['camera:cam-b', 'screen:screen-video', 'screenAudio:screen-audio-0'],
      ['camera:cam-b'],
      [],
    ]);
  });

  it('leaves out a camera that could not be published, and says nothing of it', async () => {
    const h = harness();
    h.signaling.publish.mockRejectedValueOnce(new Error('refused'));
    h.media.queueVideo(videoStream().stream);
    expect(await h.publisher.startVideo()).toMatchObject({ status: 'failed' });
    expect(h.publisher.getLocalTracks()).toEqual([]);
    expect(h.localCallbacks).toEqual([]);
  });

  it('keeps the list through a mute and a renewed connection, and empties it once at the close', async () => {
    const h = harness();
    h.media.queueAudio(audioStream('mic-a').stream);
    await h.publisher.setMicrophoneEnabled(true);
    const before = h.publisher.getLocalTracks();
    await h.publisher.setMicrophoneEnabled(false);
    await h.publisher.restore();
    expect(h.publisher.getLocalTracks()).toBe(before);
    h.publisher.onTerminal('left');
    h.publisher.destroy();
    expect(h.localCallbacks).toEqual([['mic:mic-a'], []]);
  });

  it('stops a camera whose switch completes after the close', async () => {
    const h = harness();
    h.media.queueVideo(videoStream('cam-a').stream);
    await h.publisher.startVideo();
    const swap = deferred<void>();
    const sender = FakeRTCPeerConnection.instances[0]!.transceivers[0]!.sender;
    const replace = vi.spyOn(sender, 'replaceTrack').mockReturnValue(swap.promise);
    const late = videoStream('cam-b');
    h.media.queueVideo(late.stream);
    const switching = h.publisher.selectCamera('cam-2');
    await waitFor(() => replace.mock.calls.length === 1);
    h.publisher.destroy();
    swap.resolve();
    expect(await switching).toMatchObject({ status: 'failed', reason: 'The meeting session is closed.' });
    expect(late.track.stopCount).toBe(1);
    expect(h.publisher.getLocalTracks()).toEqual([]);
  });
});

describe('listener failures during meeting media changes', () => {
  function reportedErrors(): unknown[] {
    const errors: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => errors.push(error));
    return errors;
  }

  it('finishes camera removal when the local track and patch listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalTracks: () => {
        if (throwing) throw trackError;
      },
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    const camera = videoStream('listener-camera');
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    const pc = FakeRTCPeerConnection.instances[0]!;

    throwing = true;
    await expect(h.publisher.stopVideo()).resolves.toEqual({ status: 'ok' });
    expect(h.unpublishRequests[0]?.mids).toEqual(['mid-1']);
    expect(pc.transceivers[0]).toMatchObject({ stopped: 0, direction: 'inactive' });
    expect(camera.track.stopCount).toBe(1);
    expect(h.patches.at(-1)).toEqual({ cameraOff: true });
    expect(h.publisher.getLocalTracks()).toEqual([]);
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
  });

  it('finishes screen removal when the local track and patch listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalTracks: () => {
        if (throwing) throw trackError;
      },
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    const screen = screenStream({ audio: 1 });
    h.media.queueScreen(screen.stream);
    await h.publisher.startScreenShare();
    const pc = FakeRTCPeerConnection.instances[0]!;

    throwing = true;
    await expect(h.publisher.stopScreenShare()).resolves.toEqual({ status: 'ok' });
    expect(h.unpublishRequests[0]?.mids).toEqual(['mid-1', 'mid-2']);
    expect(pc.transceivers.every((transceiver) => transceiver.stopped === 0 && transceiver.direction === 'inactive')).toBe(true);
    expect(h.patches.at(-1)).toEqual({ sharingScreen: false });
    expect(h.publisher.getLocalTracks()).toEqual([]);
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
  });

  it('finishes an ended track removal when the listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalTracks: () => {
        if (throwing) throw trackError;
      },
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    const camera = videoStream('ended-listener-camera');
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    const pc = FakeRTCPeerConnection.instances[0]!;

    throwing = true;
    camera.track.end();
    await waitFor(() => h.unpublishRequests.length === 1);
    expect(h.unpublishRequests[0]?.mids).toEqual(['mid-1']);
    expect(pc.transceivers[0]).toMatchObject({ stopped: 0, direction: 'inactive' });
    expect(h.patches.at(-1)).toEqual({ cameraOff: true });
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
  });

  it('finishes forced removal when the listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalTracks: () => {
        if (throwing) throw trackError;
      },
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    h.media.queueVideo(videoStream('forced-listener-camera').stream);
    h.media.queueScreen(screenStream({ audio: 1 }).stream);
    await h.publisher.startVideo();
    await h.publisher.startScreenShare();
    const pc = FakeRTCPeerConnection.instances[0]!;

    throwing = true;
    h.publisher.onMuted({ participantId: 'p1', camera: true, screen: true });
    await waitFor(() => h.unpublishRequests.length === 1);
    expect(h.unpublishRequests[0]?.mids).toEqual(expect.arrayContaining(['mid-1', 'mid-2', 'mid-3']));
    expect(pc.transceivers.every((transceiver) => transceiver.stopped === 0 && transceiver.direction === 'inactive')).toBe(true);
    expect(h.patches.at(-1)).toEqual({ cameraOff: true, sharingScreen: false });
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
  });

  it('keeps a successful camera start and its state report when listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    const h = harness({
      onLocalTracks: () => { throw trackError; },
      onLocalPatch: () => { throw patchError; },
    });
    h.media.queueVideo(videoStream('successful-listener-camera').stream);

    await expect(h.publisher.startVideo()).resolves.toEqual({ status: 'ok' });
    expect(h.patches).toContainEqual({ cameraOff: false });
    expect(h.stateRequests).toContainEqual({ cameraOff: false });
    expect(h.publisher.getLocalTracks().map((local) => local.source)).toEqual(['camera']);
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
  });

  it('keeps a successful microphone start and its state report when listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    const h = harness({
      onLocalTracks: () => { throw trackError; },
      onLocalPatch: () => { throw patchError; },
    });
    h.media.queueAudio(audioStream('successful-listener-mic').stream);

    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    expect(h.patches).toContainEqual({ micMuted: false });
    expect(h.stateRequests).toContainEqual({ micMuted: false });
    expect(h.publisher.getLocalTracks().map((local) => local.source)).toEqual(['mic']);
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
  });

  it('keeps mute and unmute state reports when the participants listener throws', async () => {
    const errors = reportedErrors();
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    h.media.queueAudio(audioStream('mute-listener-mic').stream);
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    const before = h.stateRequests.length;

    throwing = true;
    await expect(h.publisher.setMicrophoneEnabled(false)).resolves.toEqual({ status: 'ok' });
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    expect(h.stateRequests.slice(before)).toEqual([{ micMuted: true }, { micMuted: false }]);
    expect(errors).toContain(patchError);
  });

  it('still stops a disallowed capture when the participants listener throws', async () => {
    const errors = reportedErrors();
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    const pending = deferred<FakeMediaStream>();
    const camera = videoStream('audio-only-listener-camera');
    h.media.queueVideo(pending.promise);
    const running = h.publisher.startVideo();
    await waitFor(() => h.media.calls.length === 1);
    h.publisher.onMode('audio_only');
    throwing = true;
    pending.resolve(camera.stream);

    expect(await running).toMatchObject({ status: 'failed', reason: expect.stringContaining('audio-only') });
    expect(camera.track.stopCount).toBe(1);
    expect(errors).toContain(patchError);
  });

  it('finishes a microphone device switch when local track listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const audioError = new Error('localAudioTrack listener failed');
    let throwing = false;
    const h = harness({
      onLocalTracks: () => {
        if (throwing) throw trackError;
      },
      onLocalAudioTrack: () => {
        if (throwing) throw audioError;
      },
    });
    const oldMic = audioStream('switch-listener-old');
    h.media.queueAudio(oldMic.stream);
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    const replacement = audioStream('switch-listener-new');
    h.media.queueAudio(replacement.stream);

    throwing = true;
    await expect(h.publisher.selectMicrophone('mic-2')).resolves.toEqual({ status: 'ok' });
    expect(oldMic.track.stopCount).toBe(1);
    expect(h.publisher.getLocalAudioTrack()).toBe(replacement.track);
    expect(errors).toContain(trackError);
    expect(errors).toContain(audioError);

    // The replacement is still monitored after the listeners threw.
    replacement.track.end();
    await waitFor(() => h.unpublishRequests.length === 1);
    expect(h.unpublishRequests[0]?.mids).toEqual(['mid-1']);
    expect(h.publisher.getLocalTracks()).toEqual([]);
  });

  it('keeps closing a host-muted microphone when listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    let throwing = false;
    const h = harness({
      onLocalTracks: () => {
        if (throwing) throw trackError;
      },
      onLocalPatch: () => {
        if (throwing) throw patchError;
      },
    });
    const mic = audioStream('host-muted-listener-mic');
    h.media.queueAudio(mic.stream);
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    const pc = FakeRTCPeerConnection.instances[0]!;

    throwing = true;
    h.publisher.onMuted({ participantId: 'p1', mic: true });
    await waitFor(() => pc.transceivers[0]?.direction === 'inactive');
    expect(mic.track.enabled).toBe(false);
    expect(mic.track.stopCount).toBe(0);
    expect(errors).toContain(patchError);

    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    expect(mic.track.enabled).toBe(true);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: false });
  });

  it('closes the connection and stops captures on destroy when listeners throw', async () => {
    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const audioError = new Error('localAudioTrack listener failed');
    const h = harness({
      onLocalTracks: () => { throw trackError; },
      onLocalAudioTrack: () => { throw audioError; },
    });
    const mic = audioStream('destroy-listener-mic');
    h.media.queueAudio(mic.stream);
    await expect(h.publisher.setMicrophoneEnabled(true)).resolves.toEqual({ status: 'ok' });
    const pc = FakeRTCPeerConnection.instances[0]!;

    h.publisher.destroy();
    expect(pc.closeCalls).toBe(1);
    expect(mic.track.stopCount).toBe(1);
    expect(errors).toContain(trackError);
    expect(errors).toContain(audioError);
  });

  it('keeps an adopted preview and fallback capture when listeners throw', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    previewMedia.queueVideo(videoStream('preview-listener-camera').stream);
    const preview = createMeetingPreview();
    await preview.startCamera();

    const errors = reportedErrors();
    const trackError = new Error('localTracks listener failed');
    const patchError = new Error('participants listener failed');
    const h = harness({
      audio: true,
      video: true,
      onLocalTracks: () => { throw trackError; },
      onLocalPatch: () => { throw patchError; },
    });
    h.media.queueAudio(audioStream('fallback-listener-mic').stream);

    await expect(h.publisher.adopt(preview)).resolves.toEqual({ status: 'ok' });
    expect(h.patches).toContainEqual({ cameraOff: false });
    expect(h.patches).toContainEqual({ micMuted: false });
    expect(h.stateRequests).toContainEqual({ micMuted: false });
    expect(h.publisher.getLocalTracks().map((local) => local.source)).toEqual(['camera', 'mic']);
    expect(errors).toContain(trackError);
    expect(errors).toContain(patchError);
    preview.stop();
  });
});

describe('state reports for what is published', () => {
  it('reports micMuted and cameraOff when adopted preview tracks are published', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const microphone = audioStream('adopted-state-mic');
    const camera = videoStream('adopted-state-camera');
    previewMedia.queueAudio(microphone.stream).queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone();
    await preview.startCamera();
    const h = harness({ audio: true, video: true });
    await expect(h.publisher.adopt(preview)).resolves.toEqual({ status: 'ok' });
    expect(h.stateRequests).toEqual([{ micMuted: false, cameraOff: false }]);
    preview.stop();
  });

  it('reports cameraOff on stop, ended and forced camera removal, and micMuted on ended microphone', async () => {
    const h = harness();
    const camera = videoStream('state-camera');
    h.media.queueVideo(camera.stream);
    await h.publisher.startVideo();
    await h.publisher.stopVideo();
    expect(h.stateRequests.at(-1)).toEqual({ cameraOff: true });

    const ended = videoStream('state-ended-camera');
    h.media.queueVideo(ended.stream);
    await h.publisher.startVideo();
    ended.track.end();
    await waitFor(() => h.unpublishRequests.length === 2);
    expect(h.stateRequests.at(-1)).toEqual({ cameraOff: true });

    const forced = videoStream('state-forced-camera');
    h.media.queueVideo(forced.stream);
    await h.publisher.startVideo();
    h.publisher.onMuted({ participantId: 'p1', camera: true });
    await waitFor(() => h.unpublishRequests.length === 3);
    expect(h.stateRequests.at(-1)).toEqual({ cameraOff: true });

    const mic = audioStream('state-mic');
    h.media.queueAudio(mic.stream);
    await h.publisher.setMicrophoneEnabled(true);
    mic.track.end();
    await waitFor(() => h.unpublishRequests.length === 4);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: true });
  });
});

describe('a publish the service asks to retry', () => {
  const RETRY = new MeetingError('conflict', 'the signaling session changed; retry', 409);
  const RETRY_TOTAL_MS = PUBLISH_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0);

  /** A publisher that adopts a preview with a microphone and a camera; the next publishes are refused. */
  async function adopting(refusals: number): Promise<{
    h: Harness;
    mic: FakeMediaTrack;
    camera: FakeMediaTrack;
    result: Promise<MeetingActionResult>;
  }> {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const mic = audioStream('retry-mic');
    const camera = videoStream('retry-camera');
    previewMedia.queueAudio(mic.stream).queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startMicrophone();
    await preview.startCamera();
    const h = harness({ audio: true, video: true });
    for (let count = 0; count < refusals; count++) h.signaling.publish.mockRejectedValueOnce(RETRY);
    vi.useFakeTimers();
    const result = h.publisher.adopt(preview);
    await settleUntil(() => h.signaling.publish.mock.calls.length === 1);
    await drain();
    return { h, mic: mic.track, camera: camera.track, result };
  }

  it('publishes the kept preview tracks on a new connection after the wait', async () => {
    const { h, mic, camera, result } = await adopting(1);
    expect([mic.stopCount, camera.stopCount]).toEqual([0, 0]);
    expect(h.publisher.getLocalTracks()).toEqual([]);
    expect(FakeRTCPeerConnection.instances[0]!.closed).toBe(true);
    // The wait does not hold the queue: a mute in it applies to the track that is published.
    await expect(h.publisher.setMicrophoneEnabled(false)).resolves.toEqual({ status: 'ok' });

    await vi.advanceTimersByTimeAsync(PUBLISH_RETRY_DELAYS_MS[0]!);
    await expect(result).resolves.toEqual({ status: 'ok' });
    expect(h.publishRequests.map((request) => request.tracks)).toEqual([
      [{ mid: 'mid-1', source: 'mic' }, { mid: 'mid-2', source: 'camera' }],
    ]);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(h.publisher.getLocalTracks().map((local) => local.track)).toEqual([mic, camera]);
    expect(mic.enabled).toBe(false);
    expect([mic.stopCount, camera.stopCount]).toEqual([0, 0]);
    expect(h.media.calls).toEqual([]);
    expect(h.stateRequests.at(-1)).toEqual({ micMuted: true, cameraOff: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up after the last wait and stops the preview tracks', async () => {
    const attempts = PUBLISH_RETRY_DELAYS_MS.length + 1;
    const { h, mic, camera, result } = await adopting(attempts);
    await vi.advanceTimersByTimeAsync(RETRY_TOTAL_MS - 1);
    expect(h.signaling.publish).toHaveBeenCalledTimes(attempts - 1);
    expect([mic.stopCount, camera.stopCount]).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ status: 'failed', originalError: RETRY });
    expect(h.signaling.publish).toHaveBeenCalledTimes(attempts);
    expect([mic.stopCount, camera.stopCount]).toEqual([1, 1]);
    expect(h.media.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up a started camera after the last wait', async () => {
    vi.useFakeTimers();
    const h = harness();
    const { stream, track } = videoStream();
    h.media.queueVideo(stream);
    h.signaling.publish.mockRejectedValue(RETRY);
    const result = h.publisher.startVideo();
    await vi.advanceTimersByTimeAsync(RETRY_TOTAL_MS);
    await expect(result).resolves.toMatchObject({ status: 'failed', originalError: RETRY });
    expect(track.stopCount).toBe(1);
    expect(h.patches).toEqual([{ cameraOff: true }]);
  });

  it.each<[string, unknown]>([
    ['a conflict that does not ask to retry', new MeetingError('conflict', 'the room already has an active screen share', 409)],
    ['another status', new MeetingError('unavailable', 'retry later', 503)],
    ['an error of another kind', new Error('409 retry')],
  ])('does not retry %s', async (_name, error) => {
    vi.useFakeTimers();
    const h = harness();
    const { stream, video } = screenStream();
    h.media.queueScreen(stream);
    h.signaling.publish.mockRejectedValueOnce(error);
    await expect(h.publisher.startScreenShare()).resolves.toMatchObject({ status: 'failed', originalError: error });
    expect(h.signaling.publish).toHaveBeenCalledTimes(1);
    expect(video.stopCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, (h: Harness) => void]>([
    ['the user stops it', (h) => { void h.publisher.stopVideo(); }],
    ['a host removes it', (h) => h.publisher.onMuted({ participantId: 'p1', camera: true })],
    ['the meeting becomes audio-only', (h) => h.publisher.onMode('audio_only')],
  ])('drops the camera and publishes the microphone when %s during the wait', async (_name, stop) => {
    const { h, mic, camera, result } = await adopting(1);
    stop(h);
    // Without waiting for the delay to pass.
    await expect(result).resolves.toEqual({ status: 'ok' });
    expect(camera.stopCount).toBe(1);
    expect(mic.stopCount).toBe(0);
    expect(h.publishRequests.map((request) => request.tracks.map((track) => track.source))).toEqual([['mic']]);
    // The stopped camera is not captured again in place of the preview's.
    expect(h.media.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts the device chosen during the wait in place of the adopted camera', async () => {
    const { h, camera, result } = await adopting(1);
    const chosen = videoStream('chosen-camera');
    h.media.queueVideo(chosen.stream);
    await expect(h.publisher.selectCamera('cam-2')).resolves.toEqual({ status: 'ok' });
    await expect(result).resolves.toEqual({ status: 'ok' });
    expect(camera.stopCount).toBe(1);
    expect(h.media.calls).toHaveLength(1);
    expect(h.publisher.getLocalTracks().map((local) => local.source).sort()).toEqual(['camera', 'mic']);
    expect(h.publisher.getLocalTracks().find((local) => local.source === 'camera')?.track).toBe(chosen.track);
  });

  it('cancels a started camera that is stopped, and a share the browser ended, during the wait', async () => {
    vi.useFakeTimers();
    const h = harness();
    const camera = videoStream();
    const screen = screenStream();
    h.media.queueVideo(camera.stream).queueScreen(screen.stream);
    h.signaling.publish.mockRejectedValueOnce(RETRY).mockRejectedValueOnce(RETRY);

    const starting = h.publisher.startVideo();
    await settleUntil(() => vi.getTimerCount() === 1);
    await expect(h.publisher.stopVideo()).resolves.toEqual({ status: 'ok' });
    await expect(starting).resolves.toEqual({ status: 'failed', reason: 'The start was cancelled.' });
    expect(camera.track.stopCount).toBe(1);

    const sharing = h.publisher.startScreenShare();
    await settleUntil(() => vi.getTimerCount() === 1);
    screen.video.end();
    await vi.advanceTimersByTimeAsync(PUBLISH_RETRY_DELAYS_MS[0]!);
    await expect(sharing).resolves.toEqual({ status: 'failed', reason: 'The start was cancelled.' });
    expect(h.publishRequests).toEqual([]);
    expect(h.publisher.getLocalTracks()).toEqual([]);
  });

  it.each(Object.keys(CLOSERS) as Close[])('stops the captures at once and sends nothing more after %s', async (close) => {
    const { h, mic, camera, result } = await adopting(1);
    CLOSERS[close](h);
    await expect(result).resolves.toEqual(CLOSED);
    expect([mic.stopCount, camera.stopCount]).toEqual([1, 1]);
    expect(h.signaling.publish).toHaveBeenCalledTimes(1);
    expect(h.media.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves the tracks to restore() when the session is opened again during the wait', async () => {
    const { h, mic, camera, result } = await adopting(1);
    h.setState('reconnecting');
    h.publisher.onPolicy(policy());
    h.setState('connected');
    await expect(result).resolves.toEqual({ status: 'ok' });
    expect(h.signaling.publish).toHaveBeenCalledTimes(1);
    expect(h.patches.at(-1)).toEqual({ micMuted: false, cameraOff: false });

    await expect(h.publisher.restore()).resolves.toEqual({ status: 'ok' });
    expect(h.publishRequests.map((request) => request.tracks.map((track) => track.source))).toEqual([['mic', 'camera']]);
    expect([mic.stopCount, camera.stopCount]).toEqual([0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the camera size of an adopted preview', () => {
  const HD = policy({
    camera: {
      high: { rid: 'h', width: 1280, height: 720, frameRate: 30, maxBitrate: 1_700_000 },
      low: { rid: 'l', width: 320, height: 180, frameRate: 15, maxBitrate: 120_000 },
    },
  });
  const HD_CONSTRAINTS = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };

  /** Adopts a preview camera that answers the policy's constraints as given. */
  async function adoptCamera(reply: Promise<void>): Promise<{
    h: Harness;
    camera: FakeMediaTrack;
    result: Promise<MeetingActionResult>;
  }> {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const camera = videoStream('sized-camera');
    camera.track.constraintReply = reply;
    previewMedia.queueVideo(camera.stream);
    const preview = createMeetingPreview();
    await preview.startCamera('cam-1');
    const h = harness({ video: true, policy: HD });
    return { h, camera: camera.track, result: h.publisher.adopt(preview) };
  }

  it('is raised to the policy once', async () => {
    const { h, camera, result } = await adoptCamera(Promise.resolve());
    await expect(result).resolves.toEqual({ status: 'ok' });
    expect(camera.constraintCalls).toEqual([HD_CONSTRAINTS]);
    expect(h.publisher.getLocalTracks().map((local) => local.track)).toEqual([camera]);
    expect(h.media.calls).toEqual([]);
  });

  it('stays as it is when the camera refuses', async () => {
    const { h, camera, result } = await adoptCamera(Promise.reject(new Error('overconstrained')));
    await expect(result).resolves.toEqual({ status: 'ok' });
    expect(camera.constraintCalls).toHaveLength(1);
    expect(camera.stopCount).toBe(0);
    expect(h.publisher.getLocalTracks().map((local) => local.track)).toEqual([camera]);
  });

  it('does not hold the publish while the camera is slow, nor bring it back after a close', async () => {
    const slow = deferred<void>();
    const { h, camera, result } = await adoptCamera(slow.promise);
    expect(await settles(result)).toEqual({ settled: true, value: { status: 'ok' } });
    expect(h.publishRequests).toHaveLength(1);
    h.publisher.destroy();
    slow.resolve();
    await drain();
    expect(camera.stopCount).toBe(1);
    expect(h.publisher.getLocalTracks()).toEqual([]);
    expect(h.media.calls).toEqual([]);
  });

  it('is not asked for in audio-only mode, nor of a camera captured with the policy', async () => {
    const { h, camera, result } = await adoptCamera(Promise.resolve());
    await result;
    const switched = videoStream('switched-camera');
    h.media.queueVideo(switched.stream);
    await h.publisher.selectCamera('cam-2');
    expect(switched.track.constraintCalls).toEqual([]);
    expect(camera.constraintCalls).toHaveLength(1);

    const previewMedia = new FakeMediaDevices();
    vi.stubGlobal('navigator', { mediaDevices: previewMedia });
    const kept = videoStream('kept-camera');
    previewMedia.queueVideo(kept.stream);
    const preview = createMeetingPreview();
    await preview.startCamera();
    const audioOnly = harness({ video: true, policy: { ...HD, budgetMode: 'audio_only' } });
    await audioOnly.publisher.adopt(preview);
    expect(kept.track.constraintCalls).toEqual([]);
    preview.stop();
  });
});
