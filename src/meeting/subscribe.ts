// The receiving implementation of a meeting session: subscribes to announced
// tracks, answers the server's offers, chooses simulcast layers within the
// policy, reports the local speaking transitions and periodic received bytes,
// and drops video subscriptions cleanly when the room becomes audio-only.

import { SpeakingDetector } from './speaking.js';
import {
  type MeetingActionResult,
  type MeetingAnswerRequest,
  type MeetingBudgetMode,
  type MeetingIceServer,
  type MeetingLayer,
  type MeetingLayersRequest,
  type MeetingLocalSnapshot,
  type MeetingParticipantsView,
  type MeetingPolicy,
  type MeetingSource,
  type MeetingStateRequest,
  type MeetingSubscribeRequest,
  type MeetingSubscribeResponse,
  type MeetingTrack,
  type MeetingUnsubscribeRequest,
  type MeetingUnsubscribeResponse,
  type MeetingUsageRequest,
} from './types.js';
import { UsageReporter } from './usage.js';

export interface MeetingSubscribeSignaling {
  subscribe(request: MeetingSubscribeRequest, signal?: AbortSignal): Promise<MeetingSubscribeResponse>;
  answer(request: MeetingAnswerRequest, signal?: AbortSignal): Promise<void>;
  layers(request: MeetingLayersRequest, signal?: AbortSignal): Promise<void>;
  unsubscribe(request: MeetingUnsubscribeRequest, signal?: AbortSignal): Promise<MeetingUnsubscribeResponse>;
  usage(request: MeetingUsageRequest, signal?: AbortSignal): Promise<void>;
  state(request: MeetingStateRequest, signal?: AbortSignal): Promise<void>;
}

export interface MeetingSubscribeContext {
  signaling: MeetingSubscribeSignaling;
  policy: MeetingPolicy;
  readonly iceServers: readonly MeetingIceServer[];
  participantId: string;
  isClosed(): boolean;
  getLocal(): MeetingLocalSnapshot;
  getView(): MeetingParticipantsView;
  getLocalAudioTrack(): MediaStreamTrack | undefined;
  /** Called once when a remote track arrives. */
  onTrackReceived?(track: ReceivedMeetingTrack): void;
  /** Called once when a received remote track leaves (unsubscribe, end, mode change, reset, terminal or destroy). */
  onTrackRemoved?(track: ReceivedMeetingTrack): void;
}

/** One remote media track received and mapped to its participant and source. */
export interface ReceivedMeetingTrack {
  trackId: string;
  mid: string;
  participantId: string;
  source: MeetingSource;
  track: MediaStreamTrack;
  stream: MediaStream;
  layer?: MeetingLayer;
}

export interface MeetingSubscriber {
  setLayer(trackId: string, layer: MeetingLayer): Promise<MeetingActionResult>;
  reset(): void;
  onLocalAudioTrack(track: MediaStreamTrack | undefined): void;
  onPolicy(policy: MeetingPolicy): void;
  onMode(mode: MeetingBudgetMode): void;
  onTrackPublished(track: MeetingTrack): void;
  onTrackUnpublished(track: MeetingTrack): void;
  onSnapshot(view: MeetingParticipantsView): void;
  onTerminal(): void;
  destroy(): void;
  getReceivedTracks(): readonly ReceivedMeetingTrack[];
  getReceivedTrack(trackId: string): ReceivedMeetingTrack | undefined;
}

interface SubscribedTrack {
  track: MeetingTrack;
  mid: string;
  layer?: MeetingLayer;
}

function ok(): MeetingActionResult {
  return { status: 'ok' };
}

function failed(reason: string, originalError?: unknown): MeetingActionResult {
  const result: MeetingActionResult = { status: 'failed', reason };
  if (originalError !== undefined) result.originalError = originalError;
  return result;
}

function browserGlobal<T>(name: string): T | undefined {
  return (globalThis as Record<string, unknown>)[name] as T | undefined;
}

function streamForTrack(track: MediaStreamTrack, event: RTCTrackEvent): MediaStream {
  const supplied = event.streams?.[0];
  if (supplied !== undefined && typeof supplied.getTracks === 'function') {
    const tracks = supplied.getTracks();
    if (tracks.length === 1 && tracks[0] === track) return supplied;
  }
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

function browserRtc(): typeof RTCPeerConnection | undefined {
  const ctor = browserGlobal<typeof RTCPeerConnection>('RTCPeerConnection');
  return typeof ctor === 'function' ? ctor : undefined;
}

function copyIceServers(servers: readonly MeetingIceServer[]): RTCIceServer[] {
  return servers.map((server) => {
    const copy: RTCIceServer = { urls: server.urls };
    if (server.username !== undefined) copy.username = server.username;
    if (server.credential !== undefined) copy.credential = server.credential;
    return copy;
  });
}

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete' || typeof pc.addEventListener !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      pc.removeEventListener?.('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = (): void => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.addEventListener('icegatheringstatechange', check);
    const timer = setTimeout(finish, 5000);
    check();
  });
}

function isVideoSource(source: MeetingSource): boolean {
  return source === 'camera' || source === 'screen';
}

function defaultLayers(
  tracks: MeetingTrack[],
  activeSpeakerId: string | null,
  policy: MeetingPolicy,
): Map<string, MeetingLayer> {
  const layers = new Map<string, MeetingLayer>();
  const screens = tracks.filter((track) => track.source === 'screen');
  const cameras = tracks.filter((track) => track.source === 'camera');
  if (screens.length > 0) {
    const highScreens = screens.slice(0, Math.max(0, policy.maxHighLayers.screen));
    for (const track of tracks) layers.set(track.id, 'low');
    for (const track of highScreens) layers.set(track.id, 'high');
    return layers;
  }
  const ordered = [
    ...cameras.filter((track) => track.participantId === activeSpeakerId),
    ...cameras.filter((track) => track.participantId !== activeSpeakerId),
  ];
  const highCameras = ordered.slice(0, Math.max(0, policy.maxHighLayers.camera));
  for (const track of cameras) layers.set(track.id, 'low');
  for (const track of highCameras) layers.set(track.id, 'high');
  return layers;
}

function enforceLayerLimits(
  layers: Map<string, MeetingLayer>,
  tracks: MeetingTrack[],
  overrides: Map<string, MeetingLayer>,
  order: Map<string, number>,
  policy: MeetingPolicy,
): void {
  for (const source of ['screen', 'camera'] as const) {
    const category = tracks.filter((track) => track.source === source);
    const max = Math.max(0, policy.maxHighLayers[source]);
    const high = category.filter((track) => layers.get(track.id) === 'high');
    high.sort((left, right) => {
      const leftOrder = overrides.get(left.id) === 'high' ? (order.get(left.id) ?? 0) : -1;
      const rightOrder = overrides.get(right.id) === 'high' ? (order.get(right.id) ?? 0) : -1;
      return rightOrder - leftOrder;
    });
    for (const track of high.slice(max)) layers.set(track.id, 'low');
  }
}

class BrowserMeetingSubscriber implements MeetingSubscriber {
  private readonly context: MeetingSubscribeContext;
  private policy: MeetingPolicy;
  private mode: MeetingBudgetMode;
  private readonly announced = new Map<string, MeetingTrack>();
  private readonly subscribed = new Map<string, SubscribedTrack>();
  private readonly mids = new Map<string, string>();
  private readonly received = new Map<string, ReceivedMeetingTrack>();
  private readonly layers = new Map<string, MeetingLayer>();
  private readonly overrides = new Map<string, MeetingLayer>();
  private readonly overrideOrder = new Map<string, number>();
  private overrideSeq = 0;
  private pc: RTCPeerConnection | undefined;
  private destroyed = false;
  private generation = 0;
  private chain: Promise<void> = Promise.resolve();
  private abortController = new AbortController();
  private speakingTrack: MediaStreamTrack | undefined;
  private speaking: SpeakingDetector | undefined;
  private usage: UsageReporter | undefined;

  constructor(context: MeetingSubscribeContext) {
    this.context = context;
    this.policy = context.policy;
    this.mode = context.policy.budgetMode;
  }

  private run(operation: (signal: AbortSignal) => Promise<MeetingActionResult>): Promise<MeetingActionResult> {
    const generation = this.generation;
    const signal = this.abortController.signal;
    const guarded = async (): Promise<MeetingActionResult> => {
      if (this.destroyed || generation !== this.generation) {
        return failed('The meeting session changed while reconciling subscriptions.');
      }
      return operation(signal);
    };
    const next = this.chain.then(guarded, guarded);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  private isUnavailable(): boolean {
    return this.destroyed || this.context.isClosed();
  }

  private eligible(track: MeetingTrack): boolean {
    if (!isVideoSource(track.source)) return true;
    return this.mode === 'normal';
  }

  setLayer(trackId: string, layer: MeetingLayer): Promise<MeetingActionResult> {
    return this.run(async (signal) => {
      if (this.isUnavailable()) return failed('The meeting session is closed.');
      if (layer !== 'high' && layer !== 'low') return failed('A meeting layer must be "high" or "low".');
      const subscribed = this.subscribed.get(trackId);
      if (subscribed === undefined) return failed('That track is not subscribed.');
      const refusal = this.layerRefusal(subscribed.track, layer);
      if (refusal !== undefined) return failed(refusal);
      this.overrides.set(trackId, layer);
      this.overrideOrder.set(trackId, ++this.overrideSeq);
      return this.applyDesiredLayers(signal);
    });
  }

  private layerRefusal(track: MeetingTrack, layer: MeetingLayer): string | undefined {
    if (!isVideoSource(track.source)) return 'Audio tracks have no simulcast layer.';
    if (this.mode !== 'normal') return 'Video layers are unavailable while the meeting is in audio-only mode.';
    if (track.source === 'screen' && layer !== 'high') return 'A shared screen can only be received at high.';
    const max = track.source === 'screen' ? this.policy.maxHighLayers.screen : this.policy.maxHighLayers.camera;
    if (layer === 'high' && max < 1) return 'The meeting policy does not allow a high video layer.';
    return undefined;
  }

  private desiredLayers(): Map<string, MeetingLayer> {
    const tracks = [...this.announced.values()].filter((track) => isVideoSource(track.source));
    const activeSpeaker = this.context.getView().activeSpeakerId;
    const layers = defaultLayers(tracks, activeSpeaker, this.policy);
    for (const [trackId, layer] of this.overrides) {
      const track = this.announced.get(trackId);
      if (track === undefined || !isVideoSource(track.source)) continue;
      if (this.layerRefusal(track, layer) !== undefined) continue;
      layers.set(trackId, layer);
    }
    enforceLayerLimits(layers, tracks, this.overrides, this.overrideOrder, this.policy);
    return layers;
  }

  private pendingLayerChanges(desired: Map<string, MeetingLayer>): Array<{ mid: string; layer: MeetingLayer }> {
    const changes: Array<{ mid: string; layer: MeetingLayer }> = [];
    for (const [trackId, subscribed] of this.subscribed) {
      if (!isVideoSource(subscribed.track.source) || subscribed.mid === '') continue;
      const want = desired.get(trackId) ?? 'low';
      if (subscribed.layer !== want) changes.push({ mid: subscribed.mid, layer: want });
    }
    return changes;
  }

  private commitLayerChanges(changes: Array<{ mid: string; layer: MeetingLayer }>): void {
    for (const change of changes) {
      for (const [trackId, subscribed] of this.subscribed) {
        if (subscribed.mid === change.mid) {
          subscribed.layer = change.layer;
          this.layers.set(trackId, change.layer);
        }
      }
    }
  }

  private async applyDesiredLayers(signal: AbortSignal): Promise<MeetingActionResult> {
    if (this.isUnavailable()) return failed('The meeting session is closed.');
    if (this.mode !== 'normal') return ok();
    const changes = this.pendingLayerChanges(this.desiredLayers());
    if (changes.length === 0) return ok();
    const generation = this.generation;
    try {
      await this.context.signaling.layers({ tracks: changes }, signal);
      if (generation !== this.generation) return failed('The meeting session changed while changing layers.');
      this.commitLayerChanges(changes);
      return ok();
    } catch (error) {
      return failed('The meeting layers could not be changed.', error);
    }
  }

  onSnapshot(view: MeetingParticipantsView): void {
    if (this.destroyed) return;
    this.mode = view.budgetMode;
    this.announced.clear();
    for (const track of Object.values(view.byTrack)) {
      if (track.participantId !== this.context.participantId) {
        this.announced.set(track.id, track);
      }
    }
    void this.run((signal) => this.reconcile(signal));
  }

  onTrackPublished(track: MeetingTrack): void {
    if (this.destroyed || track.participantId === this.context.participantId) return;
    this.announced.set(track.id, track);
    void this.run((signal) => this.reconcile(signal));
  }

  onTrackUnpublished(track: MeetingTrack): void {
    if (this.destroyed) return;
    this.announced.delete(track.id);
    void this.run((signal) => this.reconcile(signal));
  }

  onPolicy(policy: MeetingPolicy): void {
    if (this.destroyed) return;
    this.policy = policy;
    this.mode = policy.budgetMode;
    void this.run((signal) => this.reconcile(signal));
  }

  onMode(mode: MeetingBudgetMode): void {
    if (this.destroyed) return;
    this.mode = mode;
    void this.run((signal) => this.reconcile(signal));
  }

  onLocalAudioTrack(track: MediaStreamTrack | undefined): void {
    if (track === this.speakingTrack) return;
    this.stopSpeaking();
    this.speakingTrack = track;
    if (track === undefined || this.destroyed) return;
    this.speaking = new SpeakingDetector(track, (speaking) => {
      if (this.destroyed || this.context.isClosed()) return;
      void this.context.signaling.state({ speaking }, this.abortController.signal).catch(() => undefined);
    });
    this.speaking.start();
  }

  private stopSpeaking(): void {
    this.speaking?.stop();
    this.speaking = undefined;
    this.speakingTrack = undefined;
  }

  private ensurePeerConnection(): RTCPeerConnection | undefined {
    if (this.pc !== undefined) return this.pc;
    const Ctor = browserRtc();
    if (Ctor === undefined) return undefined;
    try {
      this.pc = new Ctor({ iceServers: copyIceServers(this.context.iceServers) });
    } catch {
      return undefined;
    }
    this.pc.addEventListener('track', (event) => this.handleRemoteTrack(event as RTCTrackEvent));
    if (typeof this.pc.getStats === 'function') {
      const signal = this.abortController.signal;
      this.usage = new UsageReporter({
        getStats: () => this.pc!.getStats(),
        report: (usage) => this.context.signaling.usage(usage, signal),
        onError: () => undefined,
      });
      this.usage.start();
    }
    return this.pc;
  }

  private removeReceived(trackId: string): ReceivedMeetingTrack | undefined {
    const received = this.received.get(trackId);
    if (received === undefined) return undefined;
    this.received.delete(trackId);
    this.context.onTrackRemoved?.(received);
    return received;
  }

  private handleRemoteTrack(event: RTCTrackEvent): void {
    const mid = event.transceiver?.mid;
    if (mid === undefined || mid === null) return;
    const trackId = this.mids.get(mid);
    if (trackId === undefined) return;
    const subscribed = this.subscribed.get(trackId);
    if (subscribed === undefined) return;
    if (this.received.has(trackId)) this.removeReceived(trackId);
    const received: ReceivedMeetingTrack = {
      trackId,
      mid,
      participantId: subscribed.track.participantId,
      source: subscribed.track.source,
      track: event.track,
      stream: streamForTrack(event.track, event),
    };
    if (subscribed.layer !== undefined) received.layer = subscribed.layer;
    Object.freeze(received);
    this.received.set(trackId, received);
    event.track.addEventListener?.('ended', () => {
      if (this.received.get(trackId)?.track === event.track) this.removeReceived(trackId);
    });
    this.context.onTrackReceived?.(received);
  }

  private async answerServerOffer(sdp: string, signal: AbortSignal): Promise<MeetingActionResult> {
    const pc = this.ensurePeerConnection();
    if (pc === undefined) return failed('This browser does not provide WebRTC peer connections.');
    if (this.isUnavailable()) return failed('The meeting session is closed.');
    const generation = this.generation;
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);
      const answerSdp = pc.localDescription?.sdp ?? answer.sdp ?? '';
      if (answerSdp === '') return failed('The meeting answer has no session description.');
      if (generation !== this.generation || this.isUnavailable()) {
        return failed('The meeting session changed while answering.');
      }
      await this.context.signaling.answer({ sdp: answerSdp }, signal);
      return ok();
    } catch (error) {
      return failed('The meeting media answer could not be sent.', error);
    }
  }

  private buildSubscribeRequest(tracks: MeetingTrack[]): MeetingSubscribeRequest {
    const desired = this.desiredLayers();
    return {
      tracks: tracks.map((track) => {
        if (!isVideoSource(track.source)) return { trackId: track.id };
        const fallback: MeetingLayer = track.source === 'screen' ? 'high' : 'low';
        return { trackId: track.id, layer: desired.get(track.id) ?? fallback };
      }),
    };
  }

  private stageSubscriptions(
    tracks: MeetingTrack[],
    request: MeetingSubscribeRequest,
    response: MeetingSubscribeResponse,
  ): SubscribedTrack[] | undefined {
    const pending: SubscribedTrack[] = [];
    for (const track of tracks) {
      const assigned = response.tracks.find((item) => item.trackId === track.id);
      if (assigned === undefined || assigned.mid === '') {
        this.rollbackSubscription(pending);
        return undefined;
      }
      const subscribed: SubscribedTrack = { track, mid: assigned.mid };
      if (isVideoSource(track.source)) {
        const layer = request.tracks.find((item) => item.trackId === track.id)?.layer ?? 'low';
        subscribed.layer = layer;
        this.layers.set(track.id, layer);
      }
      pending.push(subscribed);
      this.subscribed.set(track.id, subscribed);
      this.mids.set(assigned.mid, track.id);
    }
    return pending;
  }

  private async subscribeTracks(tracks: MeetingTrack[], signal: AbortSignal): Promise<MeetingActionResult> {
    const request = this.buildSubscribeRequest(tracks);
    const generation = this.generation;
    let response: MeetingSubscribeResponse;
    try {
      response = await this.context.signaling.subscribe(request, signal);
    } catch (error) {
      return failed('The meeting tracks could not be subscribed.', error);
    }
    if (this.isUnavailable()) return failed('The meeting session is closed.');
    if (generation !== this.generation) return failed('The meeting session changed while subscribing.');
    const pending = this.stageSubscriptions(tracks, request, response);
    if (pending === undefined) {
      return failed('The meeting service did not return a media identifier for a subscribed track.');
    }
    const answered = await this.answerServerOffer(response.sdp, signal);
    if (answered.status !== 'ok') {
      this.rollbackSubscription(pending);
      return answered;
    }
    return ok();
  }

  private rollbackSubscription(subscriptions: SubscribedTrack[]): void {
    for (const subscribed of subscriptions) {
      this.subscribed.delete(subscribed.track.id);
      this.mids.delete(subscribed.mid);
      this.layers.delete(subscribed.track.id);
      const received = this.removeReceived(subscribed.track.id);
      if (received !== undefined) {
        try {
          received.track.stop();
        } catch {
          // A remote track that already ended is fine.
        }
      }
    }
  }

  private async unsubscribeSubscribed(subscriptions: SubscribedTrack[], signal: AbortSignal): Promise<MeetingActionResult> {
    const mids: string[] = [];
    for (const subscribed of subscriptions) {
      mids.push(subscribed.mid);
      this.subscribed.delete(subscribed.track.id);
      this.mids.delete(subscribed.mid);
      this.layers.delete(subscribed.track.id);
      this.overrides.delete(subscribed.track.id);
      this.overrideOrder.delete(subscribed.track.id);
      const received = this.removeReceived(subscribed.track.id);
      if (received !== undefined) {
        try {
          received.track.stop();
        } catch {
          // A remote track that already ended is fine.
        }
      }
    }
    const presentMids = mids.filter((mid) => mid !== '');
    if (presentMids.length === 0) return ok();
    const generation = this.generation;
    let response: MeetingUnsubscribeResponse;
    try {
      response = await this.context.signaling.unsubscribe({ mids: presentMids }, signal);
    } catch (error) {
      return failed('The meeting tracks could not be unsubscribed.', error);
    }
    if (generation !== this.generation) return failed('The meeting session changed while unsubscribing.');
    if (typeof response.sdp === 'string' && response.sdp !== '') {
      return this.answerServerOffer(response.sdp, signal);
    }
    return ok();
  }

  private async reconcile(signal: AbortSignal): Promise<MeetingActionResult> {
    if (this.isUnavailable()) return ok();
    const generation = this.generation;
    const removals = [...this.subscribed.values()].filter((subscribed) =>
      !this.announced.has(subscribed.track.id) || !this.eligible(subscribed.track));
    if (removals.length > 0) {
      const removed = await this.unsubscribeSubscribed(removals, signal);
      if (removed.status !== 'ok') return removed;
    }
    if (generation !== this.generation) return failed('The meeting session changed while reconciling subscriptions.');
    const additions = [...this.announced.values()].filter((track) =>
      this.eligible(track) && !this.subscribed.has(track.id));
    if (additions.length > 0) {
      const subscribed = await this.subscribeTracks(additions, signal);
      if (subscribed.status !== 'ok') return subscribed;
    }
    if (generation !== this.generation) return failed('The meeting session changed while reconciling subscriptions.');
    return this.applyDesiredLayers(signal);
  }

  reset(): void {
    if (this.destroyed) return;
    this.generation += 1;
    this.abortController.abort();
    this.abortController = new AbortController();
    this.chain = Promise.resolve();
    this.usage?.stop();
    this.usage = undefined;
    for (const received of [...this.received.values()]) {
      this.removeReceived(received.trackId);
      try {
        received.track.stop();
      } catch {
        // A remote track that already ended is fine.
      }
    }
    this.received.clear();
    this.subscribed.clear();
    this.mids.clear();
    this.announced.clear();
    this.layers.clear();
    try {
      this.pc?.close();
    } catch {
      // A closed connection is fine.
    }
    this.pc = undefined;
  }

  onTerminal(): void {
    this.shutdown();
  }

  destroy(): void {
    this.shutdown();
  }

  private shutdown(): void {
    this.destroyed = true;
    this.generation += 1;
    this.abortController.abort();
    this.chain = Promise.resolve();
    this.stopSpeaking();
    this.usage?.stop();
    this.usage = undefined;
    for (const received of [...this.received.values()]) {
      this.removeReceived(received.trackId);
      try {
        received.track.stop();
      } catch {
        // A remote track that already ended is fine.
      }
    }
    this.received.clear();
    this.subscribed.clear();
    this.mids.clear();
    this.announced.clear();
    this.layers.clear();
    this.overrides.clear();
    this.overrideOrder.clear();
    try {
      this.pc?.close();
    } catch {
      // A closed connection is fine.
    }
    this.pc = undefined;
  }

  getReceivedTracks(): readonly ReceivedMeetingTrack[] {
    return [...this.received.values()];
  }

  getReceivedTrack(trackId: string): ReceivedMeetingTrack | undefined {
    return this.received.get(trackId);
  }
}

/** Builds the subscriber used by a meeting session. */
export function createSubscriber(context: MeetingSubscribeContext): MeetingSubscriber {
  return new BrowserMeetingSubscriber(context);
}

