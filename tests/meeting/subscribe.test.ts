import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: ws has no bundled type declarations in this package.
import WebSocket from 'ws';
import { Meeting } from '../../src/meeting/session.js';
import {
  createSubscriber,
  SPEAKER_LAYER_DELAY_MS,
  SUBSCRIBE_RETRY_BASE_DELAY_MS,
  SUBSCRIBE_RETRY_MAX_DELAY_MS,
  VIDEO_REFUSAL_LIMIT,
} from '../../src/meeting/subscribe.js';
import type { MeetingSubscriber, MeetingSubscribeContext, ReceivedMeetingTrack } from '../../src/meeting/subscribe.js';
import { MeetingError } from '../../src/meeting/types.js';
import type {
  MeetingAnswerRequest,
  MeetingBudgetMode,
  MeetingIceServer,
  MeetingLayersRequest,
  MeetingParticipantsView,
  MeetingPolicy,
  MeetingStateRequest,
  MeetingSubscribeRequest,
  MeetingSubscribeResponse,
  MeetingTrack,
  MeetingUnsubscribeRequest,
  MeetingUnsubscribeResponse,
  MeetingUsageRequest,
} from '../../src/meeting/types.js';
import { FakeMeetingServer } from '../helpers/fake-meeting-server.js';
import {
  FakeMediaStream,
  FakeMediaTrack,
  SlowGatheringConnection,
} from '../helpers/fake-meeting-media.js';
import { FakeReceivePeerConnection } from '../helpers/fake-meeting-receive.js';

const wsCtor = WebSocket as unknown as typeof globalThis.WebSocket;

function asTrack(track: FakeMediaTrack): MediaStreamTrack {
  return track as unknown as MediaStreamTrack;
}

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
  { urls: ['turn:turn.example.invalid:3478'], username: 'u', credential: 'p' },
];

function track(id: string, participantId: string, source: MeetingTrack['source']): MeetingTrack {
  return { id, participantId, source, mid: `pub-${id}` };
}

function view(tracks: MeetingTrack[], options: { activeSpeakerId?: string | null; budgetMode?: MeetingBudgetMode } = {}): MeetingParticipantsView {
  const byTrack: Record<string, MeetingTrack> = {};
  const bySource: Record<string, Partial<Record<MeetingTrack['source'], MeetingTrack>>> = {};
  for (const item of tracks) {
    byTrack[item.id] = item;
    const sources = bySource[item.participantId] ?? {};
    sources[item.source] = item;
    bySource[item.participantId] = sources;
  }
  return {
    byId: {},
    byTrack,
    bySource,
    activeSpeakerId: options.activeSpeakerId ?? null,
    recording: false,
    budgetMode: options.budgetMode ?? 'normal',
    locked: false,
    chatDisabled: false,
  };
}

interface Harness {
  subscriber: MeetingSubscriber;
  signaling: {
    subscribe: ReturnType<typeof vi.fn>;
    answer: ReturnType<typeof vi.fn>;
    layers: ReturnType<typeof vi.fn>;
    unsubscribe: ReturnType<typeof vi.fn>;
    usage: ReturnType<typeof vi.fn>;
    state: ReturnType<typeof vi.fn>;
  };
  subscribeRequests: MeetingSubscribeRequest[];
  answerRequests: MeetingAnswerRequest[];
  layerRequests: MeetingLayersRequest[];
  unsubscribeRequests: MeetingUnsubscribeRequest[];
  usageRequests: MeetingUsageRequest[];
  stateRequests: MeetingStateRequest[];
  receivedTracks: ReceivedMeetingTrack[];
  removedTracks: ReceivedMeetingTrack[];
  errors: MeetingError[];
  setView(view: MeetingParticipantsView): void;
  setClosed(closed: boolean): void;
  setPolicy(policy: MeetingPolicy): void;
  setMode(mode: MeetingBudgetMode): void;
}

function makeSubscriber(options: {
  policy?: MeetingPolicy;
  withRtc?: boolean;
  connection?: typeof FakeReceivePeerConnection | typeof SlowGatheringConnection;
  subscribe?: (request: MeetingSubscribeRequest) => Promise<MeetingSubscribeResponse>;
  unsubscribe?: (request: MeetingUnsubscribeRequest) => Promise<MeetingUnsubscribeResponse>;
} = {}): Harness {
  vi.stubGlobal(
    'RTCPeerConnection',
    options.withRtc === false ? undefined : options.connection ?? FakeReceivePeerConnection,
  );
  const currentPolicy = options.policy ?? policy();
  let currentView = view([], { budgetMode: currentPolicy.budgetMode });
  let closed = false;
  let mode: MeetingBudgetMode = currentPolicy.budgetMode;
  let midCounter = 0;
  const subscribeRequests: MeetingSubscribeRequest[] = [];
  const answerRequests: MeetingAnswerRequest[] = [];
  const layerRequests: MeetingLayersRequest[] = [];
  const unsubscribeRequests: MeetingUnsubscribeRequest[] = [];
  const usageRequests: MeetingUsageRequest[] = [];
  const stateRequests: MeetingStateRequest[] = [];
  const receivedTracks: ReceivedMeetingTrack[] = [];
  const removedTracks: ReceivedMeetingTrack[] = [];
  const errors: MeetingError[] = [];
  const signaling = {
    subscribe: vi.fn(async (request: MeetingSubscribeRequest) => {
      subscribeRequests.push(request);
      if (options.subscribe !== undefined) return options.subscribe(request);
      return {
        sdp: `server-offer:${request.tracks.map((item) => item.trackId).join(',')}`,
        tracks: request.tracks.map((item) => {
          midCounter += 1;
          return { trackId: item.trackId, mid: `rmid-${midCounter}` };
        }),
      };
    }),
    answer: vi.fn(async (request: MeetingAnswerRequest) => { answerRequests.push(request); }),
    layers: vi.fn(async (request: MeetingLayersRequest) => { layerRequests.push(request); }),
    unsubscribe: vi.fn(async (request: MeetingUnsubscribeRequest) => {
      unsubscribeRequests.push(request);
      return options.unsubscribe !== undefined ? options.unsubscribe(request) : {};
    }),
    usage: vi.fn(async (request: MeetingUsageRequest) => { usageRequests.push(request); }),
    state: vi.fn(async (request: MeetingStateRequest) => { stateRequests.push(request); }),
  };
  const context: MeetingSubscribeContext = {
    signaling,
    policy: currentPolicy,
    iceServers: ICE,
    participantId: 'p1',
    isClosed: () => closed,
    getLocal: () => ({
      participantId: 'p1', role: 'member', displayName: 'Alice',
      micMuted: false, cameraOff: false, hand: false, sharingScreen: false,
    }),
    getView: () => currentView,
    getLocalAudioTrack: () => undefined,
    onTrackReceived: (received) => { receivedTracks.push(received); },
    onTrackRemoved: (received) => { removedTracks.push(received); },
    onError: (error) => { errors.push(error); },
  };
  const subscriber = createSubscriber(context);
  return {
    subscriber,
    signaling,
    subscribeRequests,
    answerRequests,
    layerRequests,
    unsubscribeRequests,
    usageRequests,
    stateRequests,
    receivedTracks,
    removedTracks,
    errors,
    setView: (next) => { currentView = next; },
    setClosed: (next) => { closed = next; },
    setPolicy: (next) => { context.policy = next; },
    setMode: (next) => { mode = next; context.policy = { ...context.policy, budgetMode: mode }; },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for subscriber condition');
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeReceivePeerConnection.reset();
  SlowGatheringConnection.reset();
});

describe('subscribing and receiving tracks', () => {
  it('subscribes snapshot tracks with automatic layers, answers offers and maps received tracks', async () => {
    const h = makeSubscriber();
    const tracks = [
      track('c1', 'p2', 'camera'),
      track('c2', 'p3', 'camera'),
      track('m1', 'p4', 'mic'),
    ];
    h.setView(view(tracks, { activeSpeakerId: 'p2' }));
    h.subscriber.onSnapshot(view(tracks, { activeSpeakerId: 'p2' }));
    await waitFor(() => h.answerRequests.length === 1);

    expect(h.subscribeRequests).toHaveLength(1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([
      { trackId: 'c1', layer: 'high' },
      { trackId: 'c2', layer: 'low' },
      { trackId: 'm1' },
    ]);
    expect(h.answerRequests).toEqual([{ sdp: 'answer:server-offer:c1,c2,m1' }]);
    const pc = FakeReceivePeerConnection.instances[0]!;
    expect(pc.config?.iceServers).toEqual([
      { urls: 'stun:stun.example.invalid:3478' },
      { urls: ['turn:turn.example.invalid:3478'], username: 'u', credential: 'p' },
    ]);
    expect(pc.remoteDescription).toEqual({ type: 'offer', sdp: 'server-offer:c1,c2,m1' });
    expect(pc.localDescription).toEqual({ type: 'answer', sdp: 'answer:server-offer:c1,c2,m1' });

    const remoteCamera = new FakeMediaTrack('video', 'remote-camera');
    const stream = new FakeMediaStream([remoteCamera]);
    pc.emitTrack('rmid-1', remoteCamera, stream);
    expect(h.subscriber.getReceivedTracks()).toHaveLength(1);
    expect(h.subscriber.getReceivedTrack('c1')).toEqual({
      trackId: 'c1', mid: 'rmid-1', participantId: 'p2', source: 'camera',
      track: remoteCamera, stream, layer: 'high',
    });
    expect(h.subscriber.getReceivedTrack('missing')).toBeUndefined();
    expect(Object.isFrozen(h.subscriber.getReceivedTrack('c1'))).toBe(true);

    const remoteMic = new FakeMediaTrack('audio', 'remote-mic');
    pc.emitTrack('rmid-3', remoteMic);
    expect(h.subscriber.getReceivedTrack('m1')).toMatchObject({
      participantId: 'p4', source: 'mic', track: remoteMic,
    });
    expect(h.subscriber.getReceivedTrack('m1')).not.toHaveProperty('layer');
    pc.emitTrack('unknown-mid', new FakeMediaTrack('audio', 'ignored'));
    pc.emitTrack('rmid-99', remoteMic);
    remoteMic.end();
    expect(h.subscriber.getReceivedTrack('m1')).toBeUndefined();
  });

  it('prefers a shared screen at high and keeps all cameras low', async () => {
    const h = makeSubscriber();
    const tracks = [
      track('s1', 'p2', 'screen'),
      track('c1', 'p2', 'camera'),
      track('a1', 'p3', 'screenAudio'),
    ];
    h.subscriber.onSnapshot(view(tracks, { activeSpeakerId: 'p2' }));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([
      { trackId: 's1', layer: 'high' },
      { trackId: 'c1', layer: 'low' },
      { trackId: 'a1' },
    ]);

    // New camera arrives: it is subscribed low while the screen stays high.
    const pc = FakeReceivePeerConnection.instances[0]!;
    h.subscriber.onTrackPublished(track('c2', 'p4', 'camera'));
    await waitFor(() => h.subscribeRequests.length === 2);
    expect(h.subscribeRequests[1]?.tracks).toEqual([{ trackId: 'c2', layer: 'low' }]);
    expect(pc).toBe(FakeReceivePeerConnection.instances[0]);
  });

  it('handles published and unpublished tracks, duplicates, local tracks and unsubscribe offers', async () => {
    const h = makeSubscriber({
      unsubscribe: async (request) => (request.mids.includes('rmid-1') ? { sdp: 'unsubscribe-offer' } : {}),
    });
    h.subscriber.onSnapshot(view([]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.subscribeRequests).toEqual([]);

    h.subscriber.onTrackPublished(track('local', 'p1', 'camera'));
    h.subscriber.onTrackPublished(track('c1', 'p2', 'camera'));
    h.subscriber.onTrackPublished(track('c1', 'p2', 'camera'));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests).toHaveLength(1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([{ trackId: 'c1', layer: 'high' }]);

    h.subscriber.onTrackPublished(track('m1', 'p3', 'mic'));
    await waitFor(() => h.answerRequests.length === 2);
    expect(h.subscribeRequests[1]?.tracks).toEqual([{ trackId: 'm1' }]);

    const pc = FakeReceivePeerConnection.instances[0]!;
    const remote = new FakeMediaTrack('video', 'remote-c1');
    pc.emitTrack('rmid-1', remote);
    h.subscriber.onTrackUnpublished(track('c1', 'p2', 'camera'));
    await waitFor(() => h.unsubscribeRequests.length === 1 && h.answerRequests.length === 3);
    expect(h.unsubscribeRequests[0]).toEqual({ mids: ['rmid-1'] });
    expect(h.answerRequests.at(-1)).toEqual({ sdp: 'answer:unsubscribe-offer' });
    expect(remote.stopCount).toBe(1);
    expect(h.subscriber.getReceivedTrack('c1')).toBeUndefined();
    await expect(h.subscriber.setLayer('c1', 'high')).resolves.toMatchObject({ status: 'failed' });

    h.subscriber.onTrackUnpublished(track('m1', 'p3', 'mic'));
    await waitFor(() => h.unsubscribeRequests.length === 2);
    expect(h.unsubscribeRequests[1]).toEqual({ mids: ['rmid-2'] });
    expect(h.answerRequests).toHaveLength(3);

    h.subscriber.onTrackUnpublished(track('missing', 'p3', 'mic'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.unsubscribeRequests).toHaveLength(2);

    h.subscriber.onTrackPublished(track('c3', 'p4', 'camera'));
    await waitFor(() => h.answerRequests.length === 4);
    h.subscriber.onSnapshot(view([]));
    await waitFor(() => h.unsubscribeRequests.length === 3);
    expect(h.unsubscribeRequests[2]).toEqual({ mids: ['rmid-3'] });
  });

  it('reports unsupported and failed subscribe negotiation paths without keeping subscriptions', async () => {
    const noRtc = makeSubscriber({ withRtc: false });
    noRtc.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => noRtc.subscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(noRtc.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    noRtc.subscriber.destroy();

    const missingMid = makeSubscriber({
      subscribe: async () => ({ sdp: 'offer', tracks: [] }),
    });
    missingMid.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => missingMid.subscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(missingMid.subscriber.setLayer('c1', 'high')).resolves.toMatchObject({ status: 'failed' });
    missingMid.subscriber.destroy();

    const answerFails = makeSubscriber();
    const remoteSpy = vi.spyOn(FakeReceivePeerConnection.prototype, 'setRemoteDescription')
      .mockRejectedValueOnce(new Error('remote refused'));
    answerFails.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => answerFails.subscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(answerFails.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    remoteSpy.mockRestore();
    answerFails.subscriber.destroy();
  });

  it('rejects malformed subscribe responses and subscribe errors gracefully', async () => {
    const failedSubscribe = makeSubscriber({
      subscribe: async () => { throw new Error('network down'); },
    });
    failedSubscribe.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => failedSubscribe.subscribeRequests.length === 1);
    await expect(failedSubscribe.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    failedSubscribe.subscriber.destroy();

    const missingTracks = makeSubscriber({
      subscribe: async () => ({ sdp: 'offer', tracks: [{ trackId: 'c1', mid: '' }] }),
    });
    missingTracks.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => missingTracks.subscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(missingTracks.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    missingTracks.subscriber.destroy();

    const wrongTrack = makeSubscriber({
      subscribe: async () => ({ sdp: 'offer', tracks: [{ trackId: 'other', mid: 'rmid-1' }] }),
    });
    wrongTrack.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => wrongTrack.subscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(wrongTrack.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    wrongTrack.subscriber.destroy();
  });
});

describe('modes, layers and policy', () => {
  it('drops video subscriptions in audio-only mode, keeps audio and resubscribes on normal', async () => {
    const h = makeSubscriber();
    h.subscriber.onSnapshot(view([
      track('c1', 'p2', 'camera'),
      track('m1', 'p3', 'mic'),
    ]));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([
      { trackId: 'c1', layer: 'high' },
      { trackId: 'm1' },
    ]);
    const pc = FakeReceivePeerConnection.instances[0]!;
    const remoteCamera = new FakeMediaTrack('video', 'remote-camera');
    pc.emitTrack('rmid-1', remoteCamera);

    h.subscriber.onMode('audio_only');
    await waitFor(() => h.unsubscribeRequests.length === 1);
    expect(h.unsubscribeRequests[0]).toEqual({ mids: ['rmid-1'] });
    expect(remoteCamera.stopCount).toBe(1);
    expect(h.subscriber.getReceivedTrack('c1')).toBeUndefined();

    h.subscriber.onTrackPublished(track('c2', 'p4', 'camera'));
    h.subscriber.onTrackPublished(track('m2', 'p4', 'mic'));
    await waitFor(() => h.answerRequests.length === 2);
    expect(h.subscribeRequests[1]?.tracks).toEqual([{ trackId: 'm2' }]);

    h.subscriber.onMode('normal');
    await waitFor(() => h.answerRequests.length === 3);
    expect(h.subscribeRequests[2]?.tracks).toEqual([
      { trackId: 'c1', layer: 'high' },
      { trackId: 'c2', layer: 'low' },
    ]);
  });

  it('applies policy budget changes on reconnect policy updates', async () => {
    const h = makeSubscriber();
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p2', 'mic')]));
    await waitFor(() => h.answerRequests.length === 1);
    const nextPolicy = policy({ budgetMode: 'blocked' });
    h.setPolicy(nextPolicy);
    h.subscriber.onPolicy(nextPolicy);
    await waitFor(() => h.unsubscribeRequests.length === 1);
    expect(h.unsubscribeRequests[0]).toEqual({ mids: ['rmid-1'] });
    h.setMode('normal');
    const normal = policy();
    h.setPolicy(normal);
    h.subscriber.onPolicy(normal);
    await waitFor(() => h.answerRequests.length === 2);
  });

  it('changes layers within policy and overrides the automatic defaults', async () => {
    const h = makeSubscriber();
    h.subscriber.onSnapshot(view([
      track('c1', 'p2', 'camera'),
      track('c2', 'p3', 'camera'),
    ], { activeSpeakerId: 'p2' }));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([
      { trackId: 'c1', layer: 'high' },
      { trackId: 'c2', layer: 'low' },
    ]);

    expect(await h.subscriber.setLayer('c2', 'high')).toEqual({ status: 'ok' });
    expect(h.layerRequests).toHaveLength(1);
    expect(h.layerRequests[0]?.tracks).toEqual(expect.arrayContaining([
      { mid: 'rmid-1', layer: 'low' },
      { mid: 'rmid-2', layer: 'high' },
    ]));
    expect(h.layerRequests[0]?.tracks).toHaveLength(2);

    expect(await h.subscriber.setLayer('c2', 'high')).toEqual({ status: 'ok' });
    expect(h.layerRequests).toHaveLength(1);
    expect(await h.subscriber.setLayer('c1', 'high')).toEqual({ status: 'ok' });
    expect(h.layerRequests).toHaveLength(2);
    expect(h.layerRequests[1]?.tracks).toEqual(expect.arrayContaining([
      { mid: 'rmid-1', layer: 'high' },
      { mid: 'rmid-2', layer: 'low' },
    ]));

    h.signaling.layers.mockRejectedValueOnce(new Error('layers refused'));
    const failed = await h.subscriber.setLayer('c2', 'high');
    expect(failed).toMatchObject({ status: 'failed', reason: 'The meeting layers could not be changed.' });
    expect(failed.originalError).toBeInstanceOf(Error);
  });

  it('refuses invalid layers, audio layers, screen low layers and policy limits', async () => {
    const h = makeSubscriber({ policy: policy({ maxHighLayers: { camera: 0, screen: 1 } }) });
    h.subscriber.onSnapshot(view([
      track('c1', 'p2', 'camera'),
      track('s1', 'p3', 'screen'),
      track('m1', 'p4', 'mic'),
    ]));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([
      { trackId: 'c1', layer: 'low' },
      { trackId: 's1', layer: 'high' },
      { trackId: 'm1' },
    ]);
    await expect(h.subscriber.setLayer('c1', 'high')).resolves.toMatchObject({ status: 'failed' });
    await expect(h.subscriber.setLayer('c1', 'low')).resolves.toEqual({ status: 'ok' });
    await expect(h.subscriber.setLayer('c1', 'medium' as unknown as 'high')).resolves.toMatchObject({ status: 'failed' });
    await expect(h.subscriber.setLayer('s1', 'low')).resolves.toMatchObject({ status: 'failed' });
    await expect(h.subscriber.setLayer('s1', 'high')).resolves.toEqual({ status: 'ok' });
    await expect(h.subscriber.setLayer('m1', 'high')).resolves.toMatchObject({ status: 'failed' });
    await expect(h.subscriber.setLayer('missing', 'high')).resolves.toMatchObject({ status: 'failed' });
    expect(h.layerRequests).toEqual([]);
  });

  it('moves the default high camera layer to a new active speaker after a short delay', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    const tracks = [track('c1', 'p2', 'camera'), track('c2', 'p3', 'camera')];
    const initial = view(tracks, { activeSpeakerId: 'p2' });
    h.setView(initial);
    h.subscriber.onSnapshot(initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribeRequests[0]?.tracks).toEqual([
      { trackId: 'c1', layer: 'high' },
      { trackId: 'c2', layer: 'low' },
    ]);
    expect(h.layerRequests).toEqual([]);

    const changed = view(tracks, { activeSpeakerId: 'p3' });
    h.setView(changed);
    h.subscriber.onSpeaker('p3');
    await vi.advanceTimersByTimeAsync(SPEAKER_LAYER_DELAY_MS - 1);
    expect(h.layerRequests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.layerRequests).toHaveLength(1);
    expect(h.layerRequests[0]?.tracks).toEqual(expect.arrayContaining([
      { mid: 'rmid-1', layer: 'low' },
      { mid: 'rmid-2', layer: 'high' },
    ]));
    expect(h.layerRequests[0]?.tracks).toHaveLength(2);

    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('rmid-1', new FakeMediaTrack('video', 'remote-c1'));
    pc.emitTrack('rmid-2', new FakeMediaTrack('video', 'remote-c2'));
    expect(h.subscriber.getReceivedTrack('c1')?.layer).toBe('low');
    expect(h.subscriber.getReceivedTrack('c2')?.layer).toBe('high');
    h.subscriber.onSpeaker('p3');
    await vi.advanceTimersByTimeAsync(SPEAKER_LAYER_DELAY_MS);
    expect(h.layerRequests).toHaveLength(1);
    h.subscriber.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('debounces rapid speaker alternation into one layer request', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    const tracks = [track('c1', 'p2', 'camera'), track('c2', 'p3', 'camera')];
    const initial = view(tracks, { activeSpeakerId: 'p2' });
    h.setView(initial);
    h.subscriber.onSnapshot(initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribeRequests).toHaveLength(1);

    for (const speaker of ['p3', 'p2', 'p3', 'p2', 'p3']) {
      h.setView(view(tracks, { activeSpeakerId: speaker }));
      h.subscriber.onSpeaker(speaker);
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(SPEAKER_LAYER_DELAY_MS);
    expect(h.layerRequests).toHaveLength(1);
    expect(h.layerRequests[0]?.tracks).toEqual(expect.arrayContaining([
      { mid: 'rmid-1', layer: 'low' },
      { mid: 'rmid-2', layer: 'high' },
    ]));
    h.subscriber.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a setLayer override across speaker changes', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    const tracks = [
      track('c1', 'p2', 'camera'),
      track('c2', 'p3', 'camera'),
      track('c3', 'p4', 'camera'),
    ];
    const initial = view(tracks, { activeSpeakerId: 'p2' });
    h.setView(initial);
    h.subscriber.onSnapshot(initial);
    await vi.advanceTimersByTimeAsync(0);
    await expect(h.subscriber.setLayer('c2', 'high')).resolves.toEqual({ status: 'ok' });
    expect(h.layerRequests).toHaveLength(1);

    h.setView(view(tracks, { activeSpeakerId: 'p4' }));
    h.subscriber.onSpeaker('p4');
    await vi.advanceTimersByTimeAsync(SPEAKER_LAYER_DELAY_MS);
    expect(h.layerRequests).toHaveLength(1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('rmid-1', new FakeMediaTrack('video', 'remote-c1'));
    pc.emitTrack('rmid-2', new FakeMediaTrack('video', 'remote-c2'));
    pc.emitTrack('rmid-3', new FakeMediaTrack('video', 'remote-c3'));
    expect(h.subscriber.getReceivedTrack('c1')?.layer).toBe('low');
    expect(h.subscriber.getReceivedTrack('c2')?.layer).toBe('high');
    expect(h.subscriber.getReceivedTrack('c3')?.layer).toBe('low');
    h.subscriber.destroy();
  });

  it('does not send layer changes from speaker events in audio-only mode or while a screen is shared', async () => {
    vi.useFakeTimers();
    const audioOnly = makeSubscriber();
    const audioTracks = [track('c1', 'p2', 'camera'), track('m1', 'p3', 'mic')];
    audioOnly.setView(view(audioTracks, { activeSpeakerId: 'p2' }));
    audioOnly.subscriber.onSnapshot(view(audioTracks, { activeSpeakerId: 'p2' }));
    await vi.advanceTimersByTimeAsync(0);
    audioOnly.subscriber.onMode('audio_only');
    await vi.advanceTimersByTimeAsync(0);
    audioOnly.setView(view(audioTracks, { activeSpeakerId: 'p3', budgetMode: 'audio_only' }));
    audioOnly.subscriber.onSpeaker('p3');
    await vi.advanceTimersByTimeAsync(SPEAKER_LAYER_DELAY_MS);
    expect(audioOnly.layerRequests).toEqual([]);
    audioOnly.subscriber.destroy();

    const screen = makeSubscriber();
    const screenTracks = [
      track('s1', 'p2', 'screen'),
      track('c1', 'p2', 'camera'),
      track('c2', 'p3', 'camera'),
    ];
    screen.setView(view(screenTracks, { activeSpeakerId: 'p2' }));
    screen.subscriber.onSnapshot(view(screenTracks, { activeSpeakerId: 'p2' }));
    await vi.advanceTimersByTimeAsync(0);
    screen.setView(view(screenTracks, { activeSpeakerId: 'p3' }));
    screen.subscriber.onSpeaker('p3');
    await vi.advanceTimersByTimeAsync(SPEAKER_LAYER_DELAY_MS);
    expect(screen.layerRequests).toEqual([]);
    screen.subscriber.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles screen with zero high screen slots and active speaker fallback', async () => {
    const h = makeSubscriber({ policy: policy({ maxHighLayers: { camera: 0, screen: 0 } }) });
    h.subscriber.onSnapshot(view([track('s1', 'p2', 'screen')], { activeSpeakerId: 'nobody' }));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests[0]?.tracks).toEqual([{ trackId: 's1', layer: 'low' }]);
    // A policy with zero screen slots gives no high screen layer and refuses setLayer high.
    await expect(h.subscriber.setLayer('s1', 'high')).resolves.toMatchObject({ status: 'failed' });
  });
});

describe('received track callbacks and streams', () => {
  it('reports each received track once with a single-track stream and removes it on unsubscribe, end, mode, reset, terminal and destroy', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const h = makeSubscriber();
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p3', 'mic')]));
    await waitFor(() => h.answerRequests.length === 1);
    const pc = FakeReceivePeerConnection.instances[0]!;

    const camera = new FakeMediaTrack('video', 'remote-camera');
    const mixed = new FakeMediaStream([camera, new FakeMediaTrack('audio', 'extra')]);
    pc.emitTrack('rmid-1', camera, mixed);
    expect(h.receivedTracks).toHaveLength(1);
    expect(h.receivedTracks[0]?.stream).not.toBe(mixed);
    expect(h.receivedTracks[0]?.stream.getTracks()).toEqual([camera]);

    const microphone = new FakeMediaTrack('audio', 'remote-mic');
    pc.emitTrack('rmid-2', microphone);
    expect(h.receivedTracks).toHaveLength(2);
    expect(h.receivedTracks[1]?.stream.getTracks()).toEqual([microphone]);

    microphone.end();
    expect(h.removedTracks.map((item) => item.trackId)).toEqual(['m1']);
    expect(h.removedTracks[0]).toBe(h.receivedTracks[1]);

    h.subscriber.onTrackUnpublished(track('c1', 'p2', 'camera'));
    await waitFor(() => h.unsubscribeRequests.length === 1);
    expect(h.removedTracks.map((item) => item.trackId)).toEqual(['m1', 'c1']);

    h.subscriber.onTrackPublished(track('m2', 'p3', 'mic'));
    await waitFor(() => h.answerRequests.length === 2);
    const mic2 = new FakeMediaTrack('audio', 'remote-mic-2');
    pc.emitTrack('rmid-3', mic2);
    expect(h.receivedTracks).toHaveLength(3);
    h.subscriber.reset();
    expect(h.removedTracks.map((item) => item.trackId)).toEqual(['m1', 'c1', 'm2']);
    expect(h.subscriber.getReceivedTracks()).toEqual([]);
    h.subscriber.reset();
    expect(h.removedTracks).toHaveLength(3);

    // A reconnect (reset + fresh subscribe) reports the new received track once.
    h.subscriber.onTrackPublished(track('m3', 'p3', 'mic'));
    await waitFor(() => h.answerRequests.length === 3);
    const reconnectedPc = FakeReceivePeerConnection.instances.at(-1)!;
    const mic3 = new FakeMediaTrack('audio', 'remote-mic-3');
    reconnectedPc.emitTrack('rmid-4', mic3);
    expect(h.receivedTracks).toHaveLength(4);
    expect(h.removedTracks).toHaveLength(3);
    h.subscriber.reset();
    expect(h.removedTracks.map((item) => item.trackId)).toEqual(['m1', 'c1', 'm2', 'm3']);

    const second = makeSubscriber();
    second.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => second.answerRequests.length === 1);
    const secondPc = FakeReceivePeerConnection.instances.at(-1)!;
    const secondCamera = new FakeMediaTrack('video', 'second-camera');
    secondPc.emitTrack('rmid-1', secondCamera);
    second.subscriber.onMode('audio_only');
    await waitFor(() => second.unsubscribeRequests.length === 1);
    expect(second.removedTracks.map((item) => item.trackId)).toEqual(['c1']);

    second.subscriber.onTrackPublished(track('m1', 'p3', 'mic'));
    await waitFor(() => second.answerRequests.length === 2);
    const secondMic = new FakeMediaTrack('audio', 'second-mic');
    secondPc.emitTrack('rmid-2', secondMic);
    second.subscriber.onTerminal();
    expect(second.removedTracks.map((item) => item.trackId)).toEqual(['c1', 'm1']);
    second.subscriber.onTerminal();
    expect(second.removedTracks).toHaveLength(2);

    const third = makeSubscriber();
    third.subscriber.onSnapshot(view([track('m1', 'p3', 'mic')]));
    await waitFor(() => third.answerRequests.length === 1);
    const thirdPc = FakeReceivePeerConnection.instances.at(-1)!;
    thirdPc.emitTrack('rmid-1', new FakeMediaTrack('audio', 'third-mic'));
    third.subscriber.destroy();
    expect(third.removedTracks.map((item) => item.trackId)).toEqual(['m1']);
  });

  it('uses a single-track supplied stream and replaces a duplicate receive in order', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    const h = makeSubscriber();
    h.subscriber.onSnapshot(view([track('m1', 'p3', 'mic')]));
    await waitFor(() => h.answerRequests.length === 1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    const first = new FakeMediaTrack('audio', 'first');
    const firstStream = new FakeMediaStream([first]);
    pc.emitTrack('rmid-1', first, firstStream);
    expect(h.receivedTracks[0]?.stream).toBe(firstStream);

    const duplicate = new FakeMediaTrack('audio', 'duplicate');
    pc.emitTrack('rmid-1', duplicate);
    expect(h.removedTracks.map((item) => item.trackId)).toEqual(['m1']);
    expect(h.receivedTracks).toHaveLength(2);
    expect(h.receivedTracks[1]?.track).toBe(duplicate);
  });
});

describe('local speaking, usage, output devices and cleanup', () => {
  function stubSpeakingAudio() {
    class Analyser {
      fftSize = 256;
      level = 0;
      getByteTimeDomainData(data: Uint8Array): void {
        const amplitude = Math.round(Math.min(1, Math.max(0, this.level)) * 127);
        data.fill(128 + amplitude);
      }
    }
    class AudioContextFake {
      static instances: AudioContextFake[] = [];
      readonly analyser = new Analyser();
      constructor() { AudioContextFake.instances.push(this); }
      createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      createAnalyser(): Analyser { return this.analyser; }
      async close(): Promise<void> { return undefined; }
    }
    vi.stubGlobal('AudioContext', AudioContextFake);
    vi.stubGlobal('MediaStream', FakeMediaStream);
    return AudioContextFake;
  }

  it('reports local speaking transitions from the local microphone track', async () => {
    vi.useFakeTimers();
    const AudioContextFake = stubSpeakingAudio();
    const h = makeSubscriber();
    const localTrack = asTrack(new FakeMediaTrack('audio', 'local-mic'));
    h.subscriber.onLocalAudioTrack(localTrack);
    h.subscriber.onLocalAudioTrack(localTrack);
    const analyser = AudioContextFake.instances[0]!.analyser;
    analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.stateRequests).toEqual([{ speaking: true }]);
    analyser.level = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.stateRequests).toEqual([{ speaking: true }]);
    await vi.advanceTimersByTimeAsync(800);
    expect(h.stateRequests).toEqual([{ speaking: true }, { speaking: false }]);
    analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(800);
    expect(h.stateRequests.at(-1)).toEqual({ speaking: true });

    const replacement = asTrack(new FakeMediaTrack('audio', 'replacement'));
    h.subscriber.onLocalAudioTrack(replacement);
    expect(h.stateRequests.at(-1)).toEqual({ speaking: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.stateRequests.at(-1)).toEqual({ speaking: false });
    h.subscriber.onLocalAudioTrack(undefined);
    h.subscriber.onLocalAudioTrack(replacement);
    AudioContextFake.instances.at(-1)!.analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(800);
    expect(h.stateRequests.at(-1)).toEqual({ speaking: true });
    const beforeDestroy = h.stateRequests.length;
    h.subscriber.destroy();
    expect(h.stateRequests).toHaveLength(beforeDestroy);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.stateRequests).toHaveLength(beforeDestroy);
  });

  it('bounds speaking reports and cancels trailing reports on reset and destroy', async () => {
    vi.useFakeTimers();
    const AudioContextFake = stubSpeakingAudio();
    const h = makeSubscriber();
    h.subscriber.onLocalAudioTrack(asTrack(new FakeMediaTrack('audio', 'local-mic')));
    const analyser = AudioContextFake.instances[0]!.analyser;

    analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.stateRequests).toEqual([{ speaking: true }]);
    analyser.level = 0;
    await vi.advanceTimersByTimeAsync(200);
    analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    analyser.level = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.stateRequests).toEqual([{ speaking: true }]);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.stateRequests).toEqual([{ speaking: true }, { speaking: false }]);

    analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.stateRequests).toHaveLength(2);
    h.subscriber.reset();
    analyser.level = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(h.stateRequests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(h.stateRequests.at(-1)).toEqual({ speaking: false });

    analyser.level = 0.8;
    await vi.advanceTimersByTimeAsync(200);
    const beforeDestroy = h.stateRequests.length;
    expect(beforeDestroy).toBe(3);
    h.subscriber.destroy();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.stateRequests).toHaveLength(beforeDestroy);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports received bytes periodically and stops on terminal or destroy', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.subscribeRequests).toHaveLength(1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    expect(pc.statsCalls).toBe(0);
    pc.statsBytes = 1000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.usageRequests).toEqual([{ bytesReceived: 1000, seconds: 10 }]);
    pc.statsBytes = 1750;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.usageRequests.at(-1)).toEqual({ bytesReceived: 750, seconds: 10 });
    h.subscriber.onTerminal();
    const calls = h.usageRequests.length;
    expect(pc.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.usageRequests).toHaveLength(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up pending and failed asynchronous work', async () => {
    // Destroy before an in-flight subscribe settles: late results are discarded and the PC is closed.
    let resolveSubscribe!: (value: MeetingSubscribeResponse) => void;
    const pending = makeSubscriber({
      subscribe: () => new Promise<MeetingSubscribeResponse>((resolve) => { resolveSubscribe = resolve; }),
    });
    pending.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => pending.subscribeRequests.length === 1);
    pending.subscriber.destroy();
    pending.subscriber.destroy();
    pending.subscriber.onTrackPublished(track('m1', 'p2', 'mic'));
    pending.subscriber.onTrackUnpublished(track('c1', 'p2', 'camera'));
    pending.subscriber.onSnapshot(view([track('m2', 'p2', 'mic')]));
    pending.subscriber.onPolicy(policy());
    pending.subscriber.onMode('normal');
    pending.subscriber.onLocalAudioTrack(asTrack(new FakeMediaTrack('audio', 'local')));
    resolveSubscribe({ sdp: 'offer', tracks: [{ trackId: 'c1', mid: 'rmid-1' }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(pending.subscriber.setLayer('c1', 'high')).resolves.toMatchObject({ status: 'failed' });

    // Unsubscribe failure still frees the local subscription.
    const unsubFail = makeSubscriber({
      unsubscribe: async () => { throw new Error('unsubscribe failed'); },
    });
    unsubFail.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => unsubFail.answerRequests.length === 1);
    unsubFail.subscriber.onTrackUnpublished(track('c1', 'p2', 'camera'));
    await waitFor(() => unsubFail.unsubscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(unsubFail.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    unsubFail.subscriber.destroy();

    // Constructor failure is reported as unsupported/unavailable, and closed session refuses setLayer.
    FakeReceivePeerConnection.createdFailure = new Error('pc unavailable');
    const pcFail = makeSubscriber();
    pcFail.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => pcFail.subscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(pcFail.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
    FakeReceivePeerConnection.createdFailure = undefined;
    pcFail.setClosed(true);
    await expect(pcFail.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({
      status: 'failed', reason: 'The meeting session is closed.',
    });
    pcFail.subscriber.destroy();
  });

  it('resets the receive connection, keeps layer overrides and restarts usage on the new connection', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    const tracks = [track('c1', 'p2', 'camera')];
    h.setView(view(tracks, { activeSpeakerId: 'p2' }));
    h.subscriber.onSnapshot(view(tracks, { activeSpeakerId: 'p2' }));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.answerRequests).toHaveLength(1);
    const firstPc = FakeReceivePeerConnection.instances[0]!;
    const remote = new FakeMediaTrack('video', 'remote-c1');
    firstPc.emitTrack('rmid-1', remote);
    await expect(h.subscriber.setLayer('c1', 'low')).resolves.toEqual({ status: 'ok' });
    firstPc.statsBytes = 100;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.usageRequests.at(-1)).toEqual({ bytesReceived: 100, seconds: 10 });

    h.subscriber.reset();
    h.subscriber.reset();
    expect(firstPc.closed).toBe(true);
    expect(remote.stopCount).toBe(1);
    expect(h.subscriber.getReceivedTracks()).toEqual([]);
    expect(h.unsubscribeRequests).toEqual([]);
    await expect(h.subscriber.setLayer('c1', 'high')).resolves.toMatchObject({ status: 'failed' });

    h.setView(view(tracks, { activeSpeakerId: 'p2' }));
    h.subscriber.onSnapshot(view(tracks, { activeSpeakerId: 'p2' }));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.answerRequests).toHaveLength(2);
    // The application's low override survives the reset; the default would have been high.
    expect(h.subscribeRequests[1]?.tracks).toEqual([{ trackId: 'c1', layer: 'low' }]);
    const secondPc = FakeReceivePeerConnection.instances[1]!;
    expect(secondPc).not.toBe(firstPc);
    const replacement = new FakeMediaTrack('video', 'remote-replacement');
    secondPc.emitTrack('rmid-2', replacement);
    expect(h.subscriber.getReceivedTrack('c1')).toMatchObject({
      trackId: 'c1', mid: 'rmid-2', source: 'camera', layer: 'low', track: replacement,
    });
    secondPc.statsBytes = 250;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.usageRequests.at(-1)).toEqual({ bytesReceived: 250, seconds: 10 });

    h.subscriber.destroy();
    h.subscriber.reset();
    expect(secondPc.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('subscribes fresh tracks after reset even while an earlier subscribe never settles', async () => {
    let calls = 0;
    const h = makeSubscriber({
      subscribe: (request) => {
        calls += 1;
        if (calls === 1) return new Promise<MeetingSubscribeResponse>(() => undefined);
        return Promise.resolve({
          sdp: 'second-offer',
          tracks: request.tracks.map((item) => ({ trackId: item.trackId, mid: 'rmid-new' })),
        });
      },
    });
    const tracks = [track('c1', 'p2', 'camera')];
    h.setView(view(tracks, { activeSpeakerId: 'p2' }));
    h.subscriber.onSnapshot(view(tracks, { activeSpeakerId: 'p2' }));
    await waitFor(() => h.subscribeRequests.length === 1);

    h.subscriber.reset();
    h.subscriber.onSnapshot(view(tracks, { activeSpeakerId: 'p2' }));
    await waitFor(() => h.answerRequests.length === 1);
    expect(h.subscribeRequests).toHaveLength(2);
    expect(h.subscribeRequests[1]?.tracks).toEqual([{ trackId: 'c1', layer: 'high' }]);
    expect(FakeReceivePeerConnection.instances).toHaveLength(1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('rmid-new', new FakeMediaTrack('video', 'remote-c1'));
    await expect(h.subscriber.setLayer('c1', 'low')).resolves.toEqual({ status: 'ok' });
    expect(h.layerRequests).toEqual([{ tracks: [{ mid: 'rmid-new', layer: 'low' }] }]);
    h.subscriber.destroy();
  });

  it('drops a stale subscribe response that settles after reset', async () => {
    let resolveSubscribe!: (value: MeetingSubscribeResponse) => void;
    const h = makeSubscriber({
      subscribe: () => new Promise<MeetingSubscribeResponse>((resolve) => { resolveSubscribe = resolve; }),
    });
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => h.subscribeRequests.length === 1);
    h.subscriber.reset();
    resolveSubscribe({ sdp: 'stale-offer', tracks: [{ trackId: 'c1', mid: 'stale-mid' }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.answerRequests).toEqual([]);
    expect(FakeReceivePeerConnection.instances).toEqual([]);
    await expect(h.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });
  });

  it('ignores stale answer, layer and unsubscribe results after reset', async () => {
    let resolveAnswer!: () => void;
    const h = makeSubscriber();
    h.signaling.answer.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveAnswer = resolve; }));
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => FakeReceivePeerConnection.instances.length === 1);
    const firstPc = FakeReceivePeerConnection.instances[0]!;
    h.subscriber.reset();
    resolveAnswer();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(firstPc.closed).toBe(true);
    await expect(h.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });

    let resolveLayers!: () => void;
    const layered = makeSubscriber();
    layered.signaling.layers.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLayers = resolve; }));
    layered.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => layered.answerRequests.length === 1);
    const setting = layered.subscriber.setLayer('c1', 'low');
    await waitFor(() => layered.signaling.layers.mock.calls.length === 1);
    layered.subscriber.reset();
    resolveLayers();
    await expect(setting).resolves.toMatchObject({ status: 'failed' });

    let resolveUnsubscribe!: (value: MeetingUnsubscribeResponse) => void;
    const unsub = makeSubscriber({
      unsubscribe: () => new Promise<MeetingUnsubscribeResponse>((resolve) => { resolveUnsubscribe = resolve; }),
    });
    unsub.subscriber.onSnapshot(view([track('c1', 'p2', 'camera')]));
    await waitFor(() => unsub.answerRequests.length === 1);
    unsub.subscriber.onTrackUnpublished(track('c1', 'p2', 'camera'));
    await waitFor(() => unsub.unsubscribeRequests.length === 1);
    unsub.subscriber.reset();
    resolveUnsubscribe({ sdp: 'stale-unsubscribe-offer' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unsub.answerRequests).toHaveLength(1);
  });

  describe('ICE gathering before an answer', () => {
    const GATHER_LIMIT_MS = 5000;

    async function parkAnswer(h: Harness): Promise<SlowGatheringConnection> {
      h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
      await vi.advanceTimersByTimeAsync(0);
      const pc = SlowGatheringConnection.instances[0] as SlowGatheringConnection;
      expect(pc.iceGatheringState).toBe('gathering');
      expect(h.subscribeRequests).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      return pc;
    }

    it('leaves no gathering timer or answer behind when destroy closes the session', async () => {
      vi.useFakeTimers();
      const h = makeSubscriber({ connection: SlowGatheringConnection });
      const pc = await parkAnswer(h);

      h.subscriber.destroy();
      expect(vi.getTimerCount()).toBe(0);
      expect(pc.closed).toBe(true);
      expect(pc.gatheringListenerCount).toBe(0);
      await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS);
      expect(h.answerRequests).toEqual([]);
      expect(h.subscriber.getReceivedTracks()).toEqual([]);
      expect(h.errors).toEqual([]);
    });

    it('leaves no gathering timer or stale unsubscribe behind when reset closes the connection', async () => {
      vi.useFakeTimers();
      const h = makeSubscriber({ connection: SlowGatheringConnection });
      const pc = await parkAnswer(h);

      h.subscriber.reset();
      expect(vi.getTimerCount()).toBe(0);
      expect(pc.closed).toBe(true);
      expect(pc.gatheringListenerCount).toBe(0);
      await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS);
      expect(h.answerRequests).toEqual([]);

      // A fresh negotiation on the new connection is unaffected by the abandoned answer.
      h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
      await vi.advanceTimersByTimeAsync(0);
      const nextPc = SlowGatheringConnection.instances[1] as SlowGatheringConnection;
      expect(nextPc).not.toBe(pc);
      nextPc.completeGathering();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.answerRequests).toEqual([{ sdp: 'answer:server-offer:m1' }]);
      expect(h.unsubscribeRequests).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      h.subscriber.destroy();
    });

    it('answers at the first candidate reachable from outside, while gathering goes on', async () => {
      vi.useFakeTimers();
      const h = makeSubscriber({ connection: SlowGatheringConnection });
      const pc = await parkAnswer(h);

      pc.findCandidate('host');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.answerRequests).toEqual([]);
      pc.findCandidate('srflx');
      await vi.advanceTimersByTimeAsync(0);
      expect(pc.iceGatheringState).toBe('gathering');
      expect(h.answerRequests).toEqual([{ sdp: 'answer:server-offer:m1' }]);
      expect(pc.gatheringListenerCount).toBe(0);
      h.subscriber.destroy();
    });

    it('answers once the gathering event reports completion, and keeps no timer or listener', async () => {
      vi.useFakeTimers();
      const h = makeSubscriber({ connection: SlowGatheringConnection });
      const pc = await parkAnswer(h);

      await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS - 1);
      expect(h.answerRequests).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);
      pc.completeGathering();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.answerRequests).toEqual([{ sdp: 'answer:server-offer:m1' }]);
      expect(vi.getTimerCount()).toBe(0);
      expect(pc.gatheringListenerCount).toBe(0);
      h.subscriber.destroy();
    });

    it('answers at the five-second limit when gathering never reports completion', async () => {
      vi.useFakeTimers();
      const h = makeSubscriber({ connection: SlowGatheringConnection });
      const pc = await parkAnswer(h);

      await vi.advanceTimersByTimeAsync(GATHER_LIMIT_MS - 1);
      expect(h.answerRequests).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.answerRequests).toEqual([{ sdp: 'answer:server-offer:m1' }]);
      expect(vi.getTimerCount()).toBe(0);
      expect(pc.gatheringListenerCount).toBe(0);
      pc.completeGathering();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.answerRequests).toHaveLength(1);
      h.subscriber.destroy();
    });
  });

  it('retries a rate-limited subscribe after the backoff and receives the track', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const h = makeSubscriber({
      subscribe: (request) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new MeetingError('rate_limited', 'Slow down.', 429));
        return Promise.resolve({
          sdp: 'offer-after-retry',
          tracks: request.tracks.map((item) => ({ trackId: item.trackId, mid: 'rmid-retry' })),
        });
      },
    });
    h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribeRequests).toHaveLength(1);
    expect(h.answerRequests).toEqual([]);
    expect(h.errors).toEqual([]);

    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS - 1);
    expect(h.subscribeRequests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.subscribeRequests).toHaveLength(2);
    expect(h.answerRequests).toEqual([{ sdp: 'answer:offer-after-retry' }]);
    expect(h.errors).toEqual([]);
    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('rmid-retry', new FakeMediaTrack('audio', 'remote-mic'));
    expect(h.subscriber.getReceivedTrack('m1')).toMatchObject({ trackId: 'm1', source: 'mic' });
    h.subscriber.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('emits one error after repeated subscribe failures and clears its retry timer on reset and destroy', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber({
      subscribe: () => Promise.reject(new MeetingError('rate_limited', 'Slow down.', 429)),
    });
    h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(h.subscribeRequests).toHaveLength(2);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatchObject({ code: 'rate_limited', status: 429 });
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS * 2);
    expect(h.subscribeRequests).toHaveLength(3);
    expect(h.errors).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    h.subscriber.reset();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MAX_DELAY_MS * 2);
    expect(h.subscribeRequests).toHaveLength(3);
    h.subscriber.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unsubscribes staged media before retrying after an answer failure', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    h.signaling.answer.mockImplementationOnce(() => Promise.reject(new MeetingError('unavailable', 'answer failed')));
    h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribeRequests).toHaveLength(1);
    expect(h.unsubscribeRequests).toEqual([]);
    expect(h.subscriber.getReceivedTracks()).toEqual([]);

    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(h.unsubscribeRequests).toEqual([{ mids: ['rmid-1'] }]);
    expect(h.subscribeRequests).toHaveLength(2);
    expect(h.answerRequests).toHaveLength(1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('rmid-2', new FakeMediaTrack('audio', 'remote-mic'));
    expect(h.subscriber.getReceivedTrack('m1')).toMatchObject({ trackId: 'm1', mid: 'rmid-2' });
    h.subscriber.destroy();
  });

  it('keeps audio when the service refuses a video codec this browser cannot decode', async () => {
    const h = makeSubscriber();
    const tracks = [track('c1', 'p2', 'camera'), track('m1', 'p3', 'mic')];
    h.signaling.answer.mockImplementationOnce(async (request: MeetingAnswerRequest) => {
      h.answerRequests.push(request);
      throw new MeetingError('unavailable', "The subscriber's SDP is missing the published track's codec.", 400);
    });
    h.subscriber.onSnapshot(view(tracks));
    await waitFor(() => h.answerRequests.length === 2);

    expect(h.subscribeRequests).toEqual([
      { tracks: [{ trackId: 'c1', layer: 'high' }, { trackId: 'm1' }] },
      { tracks: [{ trackId: 'm1' }] },
    ]);
    expect(h.unsubscribeRequests).toEqual([{ mids: ['rmid-1', 'rmid-2'] }]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatchObject({
      code: 'unavailable',
      status: 400,
      message: expect.stringMatching(/camera.*codec/i),
    });
    expect(h.subscriber.getReceivedTrack('c1')).toBeUndefined();

    const pc = FakeReceivePeerConnection.instances[0]!;
    const remoteMic = new FakeMediaTrack('audio', 'remote-mic');
    pc.emitTrack('rmid-3', remoteMic);
    expect(h.subscriber.getReceivedTrack('m1')).toMatchObject({
      trackId: 'm1', mid: 'rmid-3', source: 'mic', track: remoteMic,
    });
    await expect(h.subscriber.setLayer('c1', 'low')).resolves.toMatchObject({ status: 'failed' });

    // A later snapshot does not retry the refused video track or report it again.
    h.subscriber.onSnapshot(view(tracks));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.subscribeRequests).toHaveLength(2);
    expect(h.errors).toHaveLength(1);
    h.subscriber.destroy();
  });

  it('drops and reports video-only tracks refused for codec without retrying forever', async () => {
    const h = makeSubscriber();
    const camera = track('c1', 'p2', 'camera');
    h.signaling.answer.mockImplementationOnce(async (request: MeetingAnswerRequest) => {
      h.answerRequests.push(request);
      throw new MeetingError('unavailable', "The subscriber's SDP is missing the published track's codec.", 400);
    });
    h.subscriber.onSnapshot(view([camera]));
    await waitFor(() => h.errors.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(h.subscribeRequests).toEqual([{ tracks: [{ trackId: 'c1', layer: 'high' }] }]);
    expect(h.answerRequests).toHaveLength(1);
    expect(h.subscriber.getReceivedTracks()).toEqual([]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatchObject({ code: 'unavailable', status: 400 });

    h.subscriber.onSnapshot(view([camera]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.subscribeRequests).toHaveLength(1);
    h.subscriber.destroy();
  });

  /** Refuses every answer to an offer that carries one of the given tracks. */
  function refuseAnswersWith(h: Harness, trackIds: string[], refusal: () => MeetingError): void {
    h.signaling.answer.mockImplementation(async (request: MeetingAnswerRequest) => {
      h.answerRequests.push(request);
      const asked = h.subscribeRequests.at(-1)!.tracks.map((item) => item.trackId);
      if (asked.some((id) => trackIds.includes(id))) throw refusal();
    });
  }
  const asked = (h: Harness): string[][] => h.subscribeRequests.map((request) => request.tracks.map((item) => item.trackId));

  it.each([400, 406])('keeps audio when a refusal with HTTP %i does not mention the codec', async (status) => {
    const h = makeSubscriber();
    refuseAnswersWith(h, ['c1'], () => new MeetingError('unavailable', 'The request was refused.', status));
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p2', 'mic')]));
    await waitFor(() => h.answerRequests.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(asked(h)).toEqual([['c1', 'm1'], ['m1']]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]!.message).toMatch(/camera.*codec/i);
    FakeReceivePeerConnection.instances[0]!.emitTrack('rmid-3', new FakeMediaTrack('audio', 'remote-mic'));
    expect(h.subscriber.getReceivedTrack('m1')).toMatchObject({ mid: 'rmid-3' });
    h.subscriber.destroy();
  });

  it('gives up only the refused video when several were answered together', async () => {
    const h = makeSubscriber();
    refuseAnswersWith(h, ['c1'], () => new MeetingError('unavailable', 'The request was refused.', 400));
    h.subscriber.onSnapshot(view([
      track('c1', 'p2', 'camera'), track('c2', 'p3', 'camera'), track('m1', 'p2', 'mic'),
    ]));
    await waitFor(() => h.answerRequests.length === 4);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(asked(h)).toEqual([['c1', 'c2', 'm1'], ['m1'], ['c1'], ['c2']]);
    expect(h.errors).toHaveLength(1);
    FakeReceivePeerConnection.instances[0]!.emitTrack('rmid-6', new FakeMediaTrack('video', 'remote-camera'));
    expect(h.subscriber.getReceivedTrack('c2')).toMatchObject({ mid: 'rmid-6' });
    h.subscriber.destroy();
  });

  it('keeps audio and gives up video after repeated refusals when the service hides the reason', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    refuseAnswersWith(h, ['c1'], () => new MeetingError('unavailable', 'the answer was not accepted', 503));
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h)).toEqual([['c1', 'm1'], ['m1'], ['c1']]);
    FakeReceivePeerConnection.instances[0]!.emitTrack('rmid-3', new FakeMediaTrack('audio', 'remote-mic'));
    expect(h.subscriber.getReceivedTrack('m1')).toBeDefined();

    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MAX_DELAY_MS * 10);
    expect(asked(h).slice(2)).toEqual(Array.from({ length: VIDEO_REFUSAL_LIMIT }, () => ['c1']));
    expect(h.errors.at(-1)).toMatchObject({ code: 'unavailable', status: 503 });
    expect(h.errors.filter((error) => /camera.*codec/i.test(error.message))).toHaveLength(1);
    expect(h.subscriber.getReceivedTrack('m1')).toBeDefined();

    // Published again, it is asked for again together with everything else.
    h.signaling.answer.mockImplementation(async () => undefined);
    h.subscriber.onTrackPublished(track('c1', 'p2', 'camera'));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h)).toHaveLength(3 + VIDEO_REFUSAL_LIMIT);
    h.subscriber.destroy();
  });

  it('receives the video again when a refusal without a reason was temporary', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    let refusals = 0;
    h.signaling.answer.mockImplementation(async () => {
      const ids = h.subscribeRequests.at(-1)!.tracks.map((item) => item.trackId);
      if (ids.includes('c1') && refusals++ < 2) throw new MeetingError('unavailable', 'try later', 503);
    });
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(asked(h)).toEqual([['c1', 'm1'], ['m1'], ['c1'], ['c1']]);
    expect(h.errors).toEqual([]);
    FakeReceivePeerConnection.instances[0]!.emitTrack('rmid-5', new FakeMediaTrack('video', 'remote-camera'));
    expect(h.subscriber.getReceivedTrack('c1')).toMatchObject({ mid: 'rmid-5' });
    h.subscriber.destroy();
  });

  it('batches a recovered video with other wanted tracks after a mode toggle', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    let refused = false;
    h.signaling.answer.mockImplementation(async (request: MeetingAnswerRequest) => {
      h.answerRequests.push(request);
      const ids = h.subscribeRequests.at(-1)!.tracks.map((item) => item.trackId);
      if (!refused && ids.includes('c1')) {
        refused = true;
        throw new MeetingError('unavailable', 'try later', 503);
      }
    });
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p3', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h)).toEqual([['c1', 'm1'], ['m1'], ['c1']]);

    h.subscriber.onTrackPublished(track('c2', 'p4', 'camera'));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h).at(-1)).toEqual(['c2']);

    h.subscriber.onMode('audio_only');
    await vi.advanceTimersByTimeAsync(0);
    const beforeNormal = h.subscribeRequests.length;
    h.subscriber.onMode('normal');
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h).slice(beforeNormal)).toEqual([['c1', 'c2']]);
    h.subscriber.destroy();
  });

  it('starts a fresh refusal budget after a recovered subscription', async () => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    let initialAloneRefusals = 0;
    let fresh = false;
    h.signaling.answer.mockImplementation(async (request: MeetingAnswerRequest) => {
      h.answerRequests.push(request);
      const ids = h.subscribeRequests.at(-1)!.tracks.map((item) => item.trackId);
      if (!ids.includes('c1')) return;
      if (fresh || ids.length > 1 || initialAloneRefusals < 2) {
        if (ids.length === 1 && !fresh) initialAloneRefusals += 1;
        throw new MeetingError('unavailable', 'try later', 503);
      }
    });
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p3', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MAX_DELAY_MS * 3);
    expect(asked(h)).toEqual([
      ['c1', 'm1'], ['m1'], ['c1'], ['c1'], ['c1'],
    ]);

    // Recover the camera once more, then make every later camera answer fail.
    h.subscriber.onMode('audio_only');
    await vi.advanceTimersByTimeAsync(0);
    h.subscriber.onMode('normal');
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h).at(-1)).toEqual(['c1']);
    h.subscriber.onMode('audio_only');
    await vi.advanceTimersByTimeAsync(0);
    fresh = true;
    const freshStart = h.subscribeRequests.length;
    h.subscriber.onMode('normal');
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MAX_DELAY_MS * 10);
    expect(asked(h).slice(freshStart)).toEqual(
      Array.from({ length: VIDEO_REFUSAL_LIMIT }, () => ['c1']),
    );
    expect(h.errors.at(-1)).toMatchObject({ code: 'unavailable', status: 503 });
    h.subscriber.destroy();
  });

  it.each([
    ['a contract code', new MeetingError('conflict', 'the codec session changed', 400)],
    ['a rate limit', new MeetingError('rate_limited', 'slow down', 429)],
    ['a lost connection', new MeetingError('unavailable', 'codec')],
  ])('retries audio and video together after %s', async (_name, error) => {
    vi.useFakeTimers();
    const h = makeSubscriber();
    h.signaling.answer.mockImplementationOnce(() => Promise.reject(error));
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(asked(h)).toEqual([['c1', 'm1'], ['c1', 'm1']]);
    expect(h.errors).toEqual([]);
    h.subscriber.destroy();
  });

  it('stops trying refused videos when a release, a subscribe or the session fails', async () => {
    vi.useFakeTimers();
    let releases = 0;
    const h = makeSubscriber({
      unsubscribe: () => {
        releases += 1;
        if (releases === 1) return Promise.reject(new MeetingError('unavailable', 'unsubscribe failed'));
        return Promise.resolve({});
      },
    });
    const videos = [track('c1', 'p2', 'camera'), track('c2', 'p3', 'camera')];
    h.signaling.answer.mockImplementationOnce(() => Promise.reject(new MeetingError('unavailable', 'no', 503)));
    h.subscriber.onSnapshot(view(videos));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(h)).toEqual([['c1', 'c2']]);

    // A subscribe that fails without an answer ends the pass.
    h.signaling.subscribe.mockImplementationOnce(() => Promise.reject(new MeetingError('unavailable', 'offline')));
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(asked(h)).toEqual([['c1', 'c2']]);

    // A video that was unpublished during the pass is not asked for.
    h.signaling.answer.mockImplementationOnce(async () => { h.subscriber.onTrackUnpublished(videos[1]!); });
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS * 2);
    expect(asked(h)).toEqual([['c1', 'c2'], ['c1']]);
    h.subscriber.destroy();
  });

  it('leaves a pass when the session is reset while refused media is released', async () => {
    const h = makeSubscriber({
      unsubscribe: async () => { h.subscriber.reset(); return {}; },
    });
    refuseAnswersWith(h, ['c1'], () => new MeetingError('unavailable', 'refused', 400));
    h.subscriber.onSnapshot(view([track('c1', 'p2', 'camera'), track('m1', 'p2', 'mic')]));
    await waitFor(() => h.unsubscribeRequests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked(h)).toEqual([['c1', 'm1']]);
    h.subscriber.destroy();
  });

  it('sends an unsubscribe that failed again on the next reconcile', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const h = makeSubscriber({
      unsubscribe: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new MeetingError('unavailable', 'unsubscribe failed'));
        return Promise.resolve({});
      },
    });
    h.subscriber.onSnapshot(view([track('m1', 'p2', 'mic')]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.answerRequests).toHaveLength(1);

    h.subscriber.onTrackUnpublished(track('m1', 'p2', 'mic'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.unsubscribeRequests).toEqual([{ mids: ['rmid-1'] }]);
    expect(h.subscriber.getReceivedTracks()).toEqual([]);

    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(h.unsubscribeRequests).toEqual([{ mids: ['rmid-1'] }, { mids: ['rmid-1'] }]);
    expect(h.subscribeRequests).toHaveLength(1);
    h.subscriber.destroy();
  });

  it('keeps valid subscriptions and retries only the track missing a mid', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const h = makeSubscriber({
      subscribe: (request) => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve({
            sdp: 'first-offer',
            tracks: [{ trackId: request.tracks[0]!.trackId, mid: 'rmid-1' }],
          });
        }
        return Promise.resolve({
          sdp: 'second-offer',
          tracks: request.tracks.map((item) => ({ trackId: item.trackId, mid: 'rmid-2' })),
        });
      },
    });
    const tracks = [track('c1', 'p2', 'camera'), track('m1', 'p3', 'mic')];
    h.subscriber.onSnapshot(view(tracks));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribeRequests).toHaveLength(1);
    expect(h.answerRequests).toHaveLength(1);
    const pc = FakeReceivePeerConnection.instances[0]!;
    pc.emitTrack('rmid-1', new FakeMediaTrack('video', 'remote-track-1'));
    expect(h.subscriber.getReceivedTrack('c1')).toMatchObject({ trackId: 'c1', mid: 'rmid-1' });

    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_BASE_DELAY_MS);
    expect(h.subscribeRequests).toHaveLength(2);
    expect(h.subscribeRequests[1]?.tracks).toEqual([{ trackId: 'm1' }]);
    expect(h.answerRequests).toHaveLength(2);
    pc.emitTrack('rmid-2', new FakeMediaTrack('audio', 'remote-track-2'));
    expect(h.subscriber.getReceivedTrack('m1')).toMatchObject({ trackId: 'm1', mid: 'rmid-2' });
    h.subscriber.destroy();
  });

  it('emits one session error after repeated subscription failures and then receives', async () => {
    vi.useRealTimers();
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const server = new FakeMeetingServer({
      snapshot: {
        roomId: 'room-1',
        participants: [
          { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        ],
        tracks: [{ id: 'r1', participantId: 'p2', source: 'mic' }],
      },
    });
    server.failNext('subscribe', 429, 'rate_limited', 'Slow down.');
    server.failNext('subscribe', 429, 'rate_limited', 'Slow down.');
    await server.start();
    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor });
    const errors: MeetingError[] = [];
    session.on('error', (error) => errors.push(error));
    try {
      await waitFor(() => errors.length === 1 && server.requestsFor('answer').length === 1, 5000);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: 'rate_limited', status: 429 });
      expect(server.requestsFor('subscribe')).toHaveLength(3);
      const pc = FakeReceivePeerConnection.instances[0]!;
      pc.emitTrack('mid-1', new FakeMediaTrack('audio', 'remote-mic'));
      expect(session.remoteTracks).toHaveLength(1);
    } finally {
      session.destroy();
      await server.stop();
    }
  });

  it('re-evaluates layers when a session speaker event names a new active speaker', async () => {
    vi.useRealTimers();
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const server = new FakeMeetingServer({
      snapshot: {
        roomId: 'room-1',
        participants: [
          { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p3', displayName: 'Carol', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        ],
        tracks: [
          { id: 'c1', participantId: 'p2', source: 'camera' },
          { id: 'c2', participantId: 'p3', source: 'camera' },
        ],
      },
    });
    await server.start();
    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor });
    try {
      await waitFor(() => server.requestsFor('answer').length === 1, 3000);
      server.sendEvent('speaker', { participantId: 'p3' });
      await waitFor(() => server.requestsFor('layers').length === 1, 3000);
      expect(server.lastRequest('layers')?.body).toEqual({
        tracks: expect.arrayContaining([
          { mid: 'mid-1', layer: 'low' },
          { mid: 'mid-2', layer: 'high' },
        ]),
      });
    } finally {
      session.destroy();
      await server.stop();
    }
  });

  it('works through a session and the fake meeting server', async () => {
    const server = new FakeMeetingServer({
      snapshot: {
        roomId: 'room-1',
        participants: [
          { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        ],
        tracks: [
          { id: 'r1', participantId: 'p2', source: 'mic' },
        ],
      },
    });
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    await server.start();
    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor });
    await waitFor(() => server.requestsFor('subscribe').length === 1 && server.requestsFor('answer').length === 1);
    expect(server.lastRequest('subscribe')?.body).toEqual({ tracks: [{ trackId: 'r1' }] });
    expect(server.lastRequest('answer')?.body).toEqual({ sdp: 'answer:subscribe-offer' });
    const pc = FakeReceivePeerConnection.instances[0]!;
    expect(pc.closed).toBe(false);
    session.destroy();
    expect(pc.closed).toBe(true);
    await server.stop();
  });

  it('keeps receiving audio through a session when the service refuses the video codec', async () => {
    vi.useRealTimers();
    vi.stubGlobal('RTCPeerConnection', FakeReceivePeerConnection);
    const server = new FakeMeetingServer({
      snapshot: {
        roomId: 'room-1',
        participants: [
          { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
          { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        ],
        tracks: [
          { id: 'c1', participantId: 'p2', source: 'camera' },
          { id: 'm1', participantId: 'p2', source: 'mic' },
        ],
      },
    });
    server.enqueue('answer', {
      status: 400,
      body: {
        error: {
          code: 'invalid_session_description',
          message: "The subscriber's SDP is missing the published track's codec.",
        },
      },
    });
    await server.start();
    const session = await Meeting.connect({ url: server.url, token: server.token, webSocket: wsCtor });
    const errors: MeetingError[] = [];
    session.on('error', (error) => errors.push(error));
    try {
      await waitFor(() => errors.length === 1 && server.requestsFor('answer').length === 2, 5000);
      expect(server.requestsFor('subscribe')).toHaveLength(2);
      expect(server.lastRequest('subscribe')?.body).toEqual({ tracks: [{ trackId: 'm1' }] });
      expect(server.lastRequest('unsubscribe')?.body).toEqual({ mids: ['mid-1', 'mid-2'] });
      expect(errors[0]).toMatchObject({
        code: 'unavailable',
        status: 400,
        message: expect.stringMatching(/camera.*codec/i),
      });
      const pc = FakeReceivePeerConnection.instances[0]!;
      const remoteMic = new FakeMediaTrack('audio', 'remote-mic');
      pc.emitTrack('mid-1', remoteMic);
      expect(session.remoteTracks).toHaveLength(1);
      expect(session.remoteTracks[0]).toMatchObject({ trackId: 'm1', source: 'mic', track: remoteMic });
    } finally {
      session.destroy();
      await server.stop();
    }
  });
});
