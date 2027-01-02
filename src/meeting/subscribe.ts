// The receiving implementation of a meeting session: subscribes to announced
// tracks, answers the server's offers, chooses simulcast layers within the
// policy, reports the local speaking transitions and periodic received bytes,
// and drops video subscriptions cleanly when the room becomes audio-only.

import { reportUncaught } from '../emitter.js';
import { waitForIceGathering } from './gathering.js';
import { MediaLink } from './media-link.js';
import { SpeakingDetector } from './speaking.js';
import {
  MeetingError,
  type MeetingActionResult,
  type MeetingAnswerRequest,
  type MeetingBudgetMode,
  type MeetingErrorCode,
  type MeetingIceServer,
  type MeetingLayer,
  type MeetingLayersRequest,
  type MeetingLocalSnapshot,
  type MeetingMediaDiagnostics,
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

/** The delay before the first reconcile retry. */
export const SUBSCRIBE_RETRY_BASE_DELAY_MS = 500;
/** The longest delay between reconcile retries. */
export const SUBSCRIBE_RETRY_MAX_DELAY_MS = 10_000;
/** How long a new active speaker must stay before layers are re-evaluated. */
export const SPEAKER_LAYER_DELAY_MS = 250;
/** The minimum time between speaking-state reports for one participant. */
export const SPEAKING_REPORT_INTERVAL_MS = 1_000;
const REPORT_AFTER_FAILURES = 2;
/** How often a video track may be refused alone, for a reason the service hides, before it is given up. */
export const VIDEO_REFUSAL_LIMIT = 5;
const TERMINAL_CODES: ReadonlySet<MeetingErrorCode> = new Set([
  'removed',
  'ended',
  'unauthorized',
  'room_full',
  'locked',
  'budget_blocked',
  'not_allowed',
  'not_configured',
]);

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
  /** Called once per persistent reconcile failure with the service's error. */
  onError?(error: MeetingError): void;
  /** The receive connection is up. */
  onMediaConnected?(): void;
  /** The receive connection failed or did not come up, and has to be replaced. */
  onMediaLost?(diagnostics: Promise<MeetingMediaDiagnostics>): void;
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
  onSpeaker(speakerId: string | null): void;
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

class AnswerEnded extends Error {}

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

function isVideoSource(source: MeetingSource): boolean {
  return source === 'camera' || source === 'screen';
}

/**
 * Whether the service refused the answer itself. `final` names the description
 * as the reason (HTTP 400 or 406 without a contract code); `unclear` is a
 * service that hides the reason behind 503. Neither depends on the message.
 */
function answerRefusal(error: unknown): 'final' | 'unclear' | undefined {
  if (!(error instanceof MeetingError) || error.code !== 'unavailable') return undefined;
  if (error.status === 400 || error.status === 406) return 'final';
  return error.status === 503 ? 'unclear' : undefined;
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
  /**
   * Video tracks that were part of a refused answer, with how often each was
   * refused alone. They are subscribed one at a time, and given up at
   * VIDEO_REFUSAL_LIMIT until they are published again.
   */
  private readonly refusedVideo = new Map<string, number>();
  private readonly subscribed = new Map<string, SubscribedTrack>();
  private readonly mids = new Map<string, string>();
  private readonly received = new Map<string, ReceivedMeetingTrack>();
  private readonly layers = new Map<string, MeetingLayer>();
  private readonly overrides = new Map<string, MeetingLayer>();
  private readonly overrideOrder = new Map<string, number>();
  private overrideSeq = 0;
  private pc: RTCPeerConnection | undefined;
  private link: MediaLink | undefined;
  private destroyed = false;
  private generation = 0;
  private chain: Promise<void> = Promise.resolve();
  private abortController = new AbortController();
  private readonly pendingUnsubscribe = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private speakerTimer: ReturnType<typeof setTimeout> | undefined;
  private knownSpeaker: string | null | undefined;
  private failureCount = 0;
  private errorReported = false;
  private speakingTrack: MediaStreamTrack | undefined;
  private speaking: SpeakingDetector | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: boolean | undefined;
  private usage: UsageReporter | undefined;
  /** Ends the ICE gathering wait of the answer negotiation in flight, as a close does. */
  private cancelGathering: (() => void) | undefined;

  constructor(context: MeetingSubscribeContext) {
    this.context = context;
    this.policy = context.policy;
    this.mode = context.policy.budgetMode;
    this.knownSpeaker = context.getView().activeSpeakerId;
  }

  private run(operation: (signal: AbortSignal) => Promise<MeetingActionResult>): Promise<MeetingActionResult> {
    const generation = this.generation;
    const signal = this.abortController.signal;
    const guarded = async (): Promise<MeetingActionResult> => {
      if (this.isUnavailable()) return failed('The meeting session is closed.');
      if (generation !== this.generation) {
        return failed('The meeting session changed while reconciling subscriptions.');
      }
      return operation(signal);
    };
    const next = this.chain.then(guarded, guarded);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  private triggerReconcile(): void {
    const generation = this.generation;
    void this.run((signal) => this.reconcileWhenReady(signal)).then((result) => {
      this.afterReconcile(result, generation);
    });
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearSpeakerTimer(): void {
    if (this.speakerTimer !== undefined) {
      clearTimeout(this.speakerTimer);
      this.speakerTimer = undefined;
    }
  }

  private hasScreenShare(): boolean {
    for (const track of this.announced.values()) {
      if (track.source === 'screen') return true;
    }
    return false;
  }

  onSpeaker(speakerId: string | null): void {
    if (this.destroyed || speakerId === this.knownSpeaker) return;
    this.knownSpeaker = speakerId;
    this.clearSpeakerTimer();
    if (this.isUnavailable() || this.mode !== 'normal' || this.hasScreenShare()) return;
    const generation = this.generation;
    this.speakerTimer = setTimeout(() => {
      this.speakerTimer = undefined;
      if (this.isUnavailable() || generation !== this.generation) return;
      if (this.mode !== 'normal' || this.hasScreenShare()) return;
      void this.run((signal) => this.applyDesiredLayers(signal)).then((result) => {
        if (result.status !== 'ok' && generation === this.generation && !this.isUnavailable()) {
          this.triggerReconcile();
        }
      });
    }, SPEAKER_LAYER_DELAY_MS);
  }

  private afterReconcile(result: MeetingActionResult, generation: number): void {
    if (result.status === 'ok') {
      if (generation === this.generation) {
        this.failureCount = 0;
        this.errorReported = false;
        this.clearRetryTimer();
      }
      return;
    }
    if (this.isUnavailable() || generation !== this.generation) return;
    const error = this.asMeetingError(result);
    if (TERMINAL_CODES.has(error.code)) {
      if (!this.errorReported) {
        this.errorReported = true;
        this.reportError(error);
      }
      return;
    }
    this.failureCount += 1;
    if (this.failureCount >= REPORT_AFTER_FAILURES && !this.errorReported) {
      this.errorReported = true;
      this.reportError(error);
    }
    this.scheduleRetry(generation);
  }

  private asMeetingError(result: MeetingActionResult): MeetingError {
    if (result.originalError instanceof MeetingError) return result.originalError;
    const message = result.reason !== undefined && result.reason !== ''
      ? result.reason
      : 'The meeting subscription failed.';
    if (result.originalError !== undefined) {
      return new MeetingError('unavailable', message, undefined, { cause: result.originalError });
    }
    return new MeetingError('unavailable', message);
  }

  private reportError(error: MeetingError): void {
    if (this.context.onError === undefined) return;
    try {
      this.context.onError(error);
    } catch (thrown) {
      reportUncaught(thrown);
    }
  }

  private scheduleRetry(generation: number): void {
    if (this.isUnavailable() || generation !== this.generation) return;
    this.clearRetryTimer();
    const delay = Math.min(
      SUBSCRIBE_RETRY_MAX_DELAY_MS,
      SUBSCRIBE_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, this.failureCount - 1),
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.isUnavailable() || generation !== this.generation) return;
      this.triggerReconcile();
    }, delay);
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
    await this.link?.ready();
    if (generation !== this.generation) return failed('The meeting session changed while changing layers.');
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
    this.knownSpeaker = view.activeSpeakerId;
    this.clearSpeakerTimer();
    this.announced.clear();
    for (const track of Object.values(view.byTrack)) {
      if (track.participantId !== this.context.participantId) {
        this.announced.set(track.id, track);
      }
    }
    for (const trackId of [...this.refusedVideo.keys()]) {
      if (!this.announced.has(trackId)) this.refusedVideo.delete(trackId);
    }
    this.triggerReconcile();
  }

  onTrackPublished(track: MeetingTrack): void {
    if (this.destroyed || track.participantId === this.context.participantId) return;
    this.refusedVideo.delete(track.id);
    this.announced.set(track.id, track);
    this.triggerReconcile();
  }

  onTrackUnpublished(track: MeetingTrack): void {
    if (this.destroyed) return;
    this.refusedVideo.delete(track.id);
    this.announced.delete(track.id);
    this.triggerReconcile();
  }

  onPolicy(policy: MeetingPolicy): void {
    if (this.destroyed) return;
    this.policy = policy;
    this.mode = policy.budgetMode;
    this.clearSpeakerTimer();
    this.triggerReconcile();
  }

  onMode(mode: MeetingBudgetMode): void {
    if (this.destroyed) return;
    this.mode = mode;
    this.clearSpeakerTimer();
    this.triggerReconcile();
  }

  onLocalAudioTrack(track: MediaStreamTrack | undefined): void {
    if (track === this.speakingTrack) return;
    this.stopSpeaking();
    this.speakingTrack = track;
    if (track === undefined || this.destroyed) return;
    this.speaking = new SpeakingDetector(track, (speaking) => this.speak(speaking));
    this.speaking.start();
  }

  /** Sends at most one speaking report per second, retaining the latest value. */
  private speak(speaking: boolean): void {
    if (this.destroyed || this.context.isClosed()) return;
    if (this.timer !== undefined) {
      this.pending = speaking;
      return;
    }
    this.timer = setTimeout(() => {
      const pending = this.pending;
      this.timer = this.pending = undefined;
      if (pending !== undefined) this.speak(pending);
    }, SPEAKING_REPORT_INTERVAL_MS);
    void this.context.signaling.state({ speaking }, this.abortController.signal).catch(() => undefined);
  }

  /** Clears a pending report and its cooldown during shutdown. */
  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = this.pending = undefined;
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
    this.link = new MediaLink(this.pc, {
      onConnected: () => this.context.onMediaConnected?.(),
      onLost: (diagnostics) => this.context.onMediaLost?.(diagnostics),
    });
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

  /** Waits for ICE gathering; a reset or close ends the wait at once. */
  private async gather(pc: RTCPeerConnection): Promise<void> {
    const wait = waitForIceGathering(pc);
    this.cancelGathering = wait.cancel;
    try {
      await wait.promise;
    } finally {
      if (this.cancelGathering === wait.cancel) this.cancelGathering = undefined;
    }
  }

  private answerEnded(generation: number, pc: RTCPeerConnection): boolean {
    return generation !== this.generation || this.pc !== pc || this.isUnavailable();
  }

  private async answerStep<T>(
    generation: number,
    pc: RTCPeerConnection,
    step: () => Promise<T>,
  ): Promise<T> {
    const value = await step();
    if (this.answerEnded(generation, pc)) throw new AnswerEnded();
    return value;
  }

  private async answerServerOffer(sdp: string, signal: AbortSignal): Promise<MeetingActionResult> {
    const pc = this.ensurePeerConnection();
    if (pc === undefined) return failed('This browser does not provide WebRTC peer connections.');
    const link = this.link;
    if (this.isUnavailable()) return failed('The meeting session is closed.');
    const generation = this.generation;
    try {
      await this.answerStep(generation, pc, () => pc.setRemoteDescription({ type: 'offer', sdp }));
      const answer = await this.answerStep(generation, pc, () => pc.createAnswer());
      await this.answerStep(generation, pc, () => pc.setLocalDescription(answer));
      await this.answerStep(generation, pc, () => this.gather(pc));
      const answerSdp = pc.localDescription?.sdp ?? answer.sdp ?? '';
      if (answerSdp === '') return failed('The meeting answer has no session description.');
      await this.context.signaling.answer({ sdp: answerSdp }, signal);
      link?.expect();
      return ok();
    } catch (error) {
      if (error instanceof AnswerEnded) return failed('The meeting session changed while answering.');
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
  ): { pending: SubscribedTrack[]; missing: MeetingTrack[] } {
    const pending: SubscribedTrack[] = [];
    const missing: MeetingTrack[] = [];
    for (const track of tracks) {
      const assigned = response.tracks.find((item) => item.trackId === track.id);
      if (assigned === undefined || assigned.mid === '') {
        missing.push(track);
        continue;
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
    return { pending, missing };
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
    const { pending, missing } = this.stageSubscriptions(tracks, request, response);
    if (pending.length === 0) {
      return failed('The meeting service did not return a media identifier for a subscribed track.');
    }
    const answered = await this.answerServerOffer(response.sdp, signal);
    if (answered.status !== 'ok') {
      return this.answerFailed(tracks, pending, answered, signal, generation);
    }
    // Staging an offer is not proof that a refused track is receivable again;
    // reset its budget only after the answer succeeds.
    for (const subscribed of pending) this.refusedVideo.delete(subscribed.track.id);
    if (missing.length > 0) {
      return failed('The meeting service did not return a media identifier for a subscribed track.');
    }
    return ok();
  }

  private async answerFailed(
    tracks: MeetingTrack[],
    pending: SubscribedTrack[],
    answered: MeetingActionResult,
    signal: AbortSignal,
    generation: number,
  ): Promise<MeetingActionResult> {
    if (this.isUnavailable() || generation !== this.generation) return answered;
    this.rollbackSubscription(pending);
    const refusal = answerRefusal(answered.originalError);
    const videos = tracks.filter((track) => isVideoSource(track.source));
    if (refusal === undefined || videos.length === 0) return answered;
    if (videos.length === 1 && (refusal === 'final' || tracks.length === 1)) {
      if (!this.refuseVideo(videos[0]!, refusal, answered.originalError)) return answered;
    } else {
      // The refusal does not say which video it is about: each is tried alone.
      for (const track of videos) this.refusedVideo.set(track.id, 0);
    }
    return this.subscribeAfterRefusal(tracks.filter((track) => !isVideoSource(track.source)), signal);
  }

  /** Counts a refusal of one video track; true once the track is given up and reported. */
  private refuseVideo(track: MeetingTrack, refusal: 'final' | 'unclear', cause: unknown): boolean {
    const count = refusal === 'final' ? VIDEO_REFUSAL_LIMIT : (this.refusedVideo.get(track.id) ?? 0) + 1;
    this.refusedVideo.set(track.id, count);
    if (count < VIDEO_REFUSAL_LIMIT) return false;
    const reason = refusal === 'final'
      ? 'because this browser does not support its codec'
      : 'because the meeting service refused it; this browser may not support its codec';
    this.reportError(new MeetingError(
      'unavailable',
      `The ${track.source} video track could not be received ${reason}.`,
      refusal === 'final' ? 400 : 503,
      { cause },
    ));
    return true;
  }

  /** Releases the refused subscriptions, then subscribes the given tracks without them. */
  private async subscribeAfterRefusal(tracks: MeetingTrack[], signal: AbortSignal): Promise<MeetingActionResult> {
    if (tracks.length === 0) return ok();
    const generation = this.generation;
    const flushed = await this.flushPendingUnsubscribes(signal);
    if (flushed.status !== 'ok') return flushed;
    if (generation !== this.generation) return failed('The meeting session changed while subscribing.');
    return this.subscribeTracks(tracks, signal);
  }

  private wantedTracks(): MeetingTrack[] {
    return [...this.announced.values()].filter((track) =>
      this.eligible(track) && !this.subscribed.has(track.id) &&
      (this.refusedVideo.get(track.id) ?? 0) < VIDEO_REFUSAL_LIMIT);
  }

  /** Subscribes what is missing: everything together, then each video of a refused answer alone. */
  private async subscribeWanted(signal: AbortSignal): Promise<MeetingActionResult> {
    const together = this.wantedTracks().filter((track) => !this.refusedVideo.has(track.id));
    if (together.length > 0) {
      const subscribed = await this.subscribeTracks(together, signal);
      if (subscribed.status !== 'ok') return subscribed;
    }
    let result = ok();
    for (const track of this.wantedTracks().filter((wanted) => this.refusedVideo.has(wanted.id))) {
      if (!this.announced.has(track.id)) continue;
      const subscribed = await this.subscribeAfterRefusal([track], signal);
      if (subscribed.status === 'ok') continue;
      if (answerRefusal(subscribed.originalError) === undefined) return subscribed;
      result = subscribed;
    }
    if (result.status !== 'ok') return result;
    return this.flushPendingUnsubscribes(signal);
  }

  private rollbackSubscription(subscriptions: SubscribedTrack[]): void {
    for (const subscribed of subscriptions) {
      if (subscribed.mid !== '') this.pendingUnsubscribe.add(subscribed.mid);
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
    for (const subscribed of subscriptions) {
      if (subscribed.mid !== '') this.pendingUnsubscribe.add(subscribed.mid);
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
    return this.flushPendingUnsubscribes(signal);
  }

  private async flushPendingUnsubscribes(signal: AbortSignal): Promise<MeetingActionResult> {
    if (this.pendingUnsubscribe.size === 0) return ok();
    const mids = [...this.pendingUnsubscribe];
    const generation = this.generation;
    let response: MeetingUnsubscribeResponse;
    try {
      response = await this.context.signaling.unsubscribe({ mids }, signal);
    } catch (error) {
      return failed('The meeting tracks could not be unsubscribed.', error);
    }
    if (this.isUnavailable()) return failed('The meeting session is closed.');
    if (generation !== this.generation) return failed('The meeting session changed while unsubscribing.');
    if (typeof response.sdp === 'string' && response.sdp !== '') {
      const answered = await this.answerServerOffer(response.sdp, signal);
      if (answered.status !== 'ok') return answered;
    }
    for (const mid of mids) this.pendingUnsubscribe.delete(mid);
    return ok();
  }

  /** The service holds a change of the session back until its connection is up. */
  private async reconcileWhenReady(signal: AbortSignal): Promise<MeetingActionResult> {
    await this.link?.ready();
    if (signal.aborted) return failed('The meeting session changed while its media connected.');
    return this.reconcile(signal);
  }

  private async reconcile(signal: AbortSignal): Promise<MeetingActionResult> {
    if (this.isUnavailable()) return ok();
    const generation = this.generation;
    const removals = [...this.subscribed.values()].filter((subscribed) =>
      !this.announced.has(subscribed.track.id) || !this.eligible(subscribed.track));
    if (removals.length > 0) {
      const removed = await this.unsubscribeSubscribed(removals, signal);
      if (removed.status !== 'ok') return removed;
    } else if (this.pendingUnsubscribe.size > 0) {
      const flushed = await this.flushPendingUnsubscribes(signal);
      if (flushed.status !== 'ok') return flushed;
    }
    if (generation !== this.generation) return failed('The meeting session changed while reconciling subscriptions.');
    const subscribed = await this.subscribeWanted(signal);
    if (subscribed.status !== 'ok') return subscribed;
    if (generation !== this.generation) return failed('The meeting session changed while reconciling subscriptions.');
    return this.applyDesiredLayers(signal);
  }

  reset(): void {
    if (this.destroyed) return;
    this.cancelGathering?.();
    this.generation += 1;
    this.clearRetryTimer();
    this.clearSpeakerTimer();
    this.failureCount = 0;
    this.errorReported = false;
    this.pendingUnsubscribe.clear();
    this.abortController.abort();
    this.abortController = new AbortController();
    this.chain = Promise.resolve();
    // Keep the timer as the cooldown across reset; only discard its pending value.
    this.pending = undefined;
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
    this.refusedVideo.clear();
    this.layers.clear();
    this.link?.stop();
    this.link = undefined;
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
    this.cancelGathering?.();
    this.generation += 1;
    this.clearRetryTimer();
    this.clearSpeakerTimer();
    this.failureCount = 0;
    this.errorReported = false;
    this.pendingUnsubscribe.clear();
    this.abortController.abort();
    this.chain = Promise.resolve();
    this.stopSpeaking();
    this.cancel();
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
    this.refusedVideo.clear();
    this.layers.clear();
    this.overrides.clear();
    this.overrideOrder.clear();
    this.link?.stop();
    this.link = undefined;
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

