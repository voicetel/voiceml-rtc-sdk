// A standalone meeting session on the voiceml-meeting/v1 contract: opens the
// HTTP session and the event WebSocket, keeps an immutable room model and
// exposes chat, reactions, raised hands, state and the media seams.

import { detached, PublicEmitter, reportUncaught } from '../emitter.js';
import { InvalidArgumentError, InvalidStateError } from '../errors.js';
import { listMeetingDevices } from './devices.js';
import { MeetingModel } from './model.js';
import { MeetingPlayback } from './playback.js';
import { createMeetingPreview } from './preview.js';
import { createPublisher } from './publish.js';
import type { MeetingPublisher } from './publish.js';
import { createRecorder } from './recorder.js';
import { createRecovery } from './recovery.js';
import type { MeetingMediaSide, MeetingRecovery } from './recovery.js';
import {
  MEETING_REQUEST_TIMEOUT_MESSAGE,
  MeetingEventConnection,
  MeetingSignaling,
  normalizeMeetingUrl,
  resolveMeetingEventsUrl,
} from './signaling.js';
import { createSubscriber } from './subscribe.js';
import type { MeetingSubscriber, ReceivedMeetingTrack } from './subscribe.js';
import {
  MeetingError,
  MeetingState,
  type MeetingActionResult,
  type MeetingBudgetMode,
  type MeetingChatMessage,
  type MeetingConnectOptions,
  type MeetingDeviceInfo,
  type MeetingErrorCode,
  type MeetingFeatureCapability,
  type MeetingIceServer,
  type MeetingHand,
  type MeetingLayer,
  type MeetingLobbyEntry,
  type MeetingLocalPatch,
  type MeetingLocalSnapshot,
  type MeetingLocalTrack,
  type MeetingMediaDiagnostics,
  type MeetingMutedEvent,
  type MeetingNotice,
  type MeetingParticipantsView,
  type MeetingPolicy,
  type MeetingPreview,
  type MeetingReaction,
  type MeetingRecorder,
  type MeetingRecordingState,
  type MeetingRemoteTrack,
  type MeetingServerEvent,
  type MeetingSessionCapabilities,
  type MeetingSessionEvents,
  type MeetingSessionResponse,
  type MeetingSnapshot,
  type MeetingTrack,
} from './types.js';

const MODE_VALUES: readonly MeetingBudgetMode[] = ['normal', 'audio_only', 'blocked'];
const SOURCE_VALUES = ['mic', 'camera', 'screen', 'screenAudio'];

function feature(supported: boolean, reason: string): MeetingFeatureCapability {
  return supported ? { supported: true } : { supported: false, reason };
}

function browserGlobal<T>(name: string): T | undefined {
  return (globalThis as Record<string, unknown>)[name] as T | undefined;
}

/** Reports what this browser can do for a meeting. */
export function detectMeetingCapabilities(): MeetingSessionCapabilities {
  const nav = browserGlobal<{ mediaDevices?: Partial<MediaDevices> }>('navigator');
  const media = nav?.mediaDevices;
  const rtc = typeof browserGlobal<unknown>('RTCPeerConnection') === 'function';
  const capture = typeof media?.getUserMedia === 'function';
  const audio = rtc && capture;
  const video = audio;
  const screenShare = video && typeof media?.getDisplayMedia === 'function';
  const recorder = rtc && typeof browserGlobal<unknown>('MediaRecorder') === 'function';
  return {
    audio: feature(audio, 'This browser does not provide microphone capture and WebRTC peer connections.'),
    video: feature(video, 'This browser does not provide camera capture and WebRTC peer connections.'),
    screenShare: feature(screenShare, 'This browser does not provide screen capture (getDisplayMedia).'),
    recorder: feature(recorder, 'This browser does not provide MediaRecorder and WebRTC peer connections.'),
  };
}

function captureCapabilities(capabilities: MeetingSessionCapabilities): {
  audio: boolean;
  video: boolean;
  screenShare: boolean;
  recorder: boolean;
} {
  return {
    audio: capabilities.audio.supported,
    video: capabilities.video.supported,
    screenShare: capabilities.screenShare.supported,
    recorder: capabilities.recorder.supported,
  };
}

function freezeEncoding(encoding: MeetingPolicy['screen']): MeetingPolicy['screen'] {
  return Object.freeze({ ...encoding });
}

function cloneIceServers(servers: readonly MeetingIceServer[]): readonly MeetingIceServer[] {
  return Object.freeze(servers.map((server) => {
    const copy: MeetingIceServer = { urls: Array.isArray(server.urls) ? [...server.urls] : server.urls };
    if (server.username !== undefined) copy.username = server.username;
    if (server.credential !== undefined) copy.credential = server.credential;
    return Object.freeze(copy);
  }));
}

function clonePolicy(policy: MeetingPolicy): MeetingPolicy {
  return Object.freeze({
    camera: Object.freeze({
      high: freezeEncoding(policy.camera.high),
      low: freezeEncoding(policy.camera.low),
    }),
    screen: freezeEncoding(policy.screen),
    microphone: Object.freeze({ ...policy.microphone }),
    maxHighLayers: Object.freeze({ ...policy.maxHighLayers }),
    budgetMode: policy.budgetMode,
  });
}

function cloneCapabilities(capabilities: MeetingSessionCapabilities): MeetingSessionCapabilities {
  const copy = (item: MeetingFeatureCapability): MeetingFeatureCapability =>
    item.supported ? { supported: true } : { supported: false, reason: item.reason ?? '' };
  return {
    audio: copy(capabilities.audio),
    video: copy(capabilities.video),
    screenShare: copy(capabilities.screenShare),
    recorder: copy(capabilities.recorder),
  };
}

let chatCounter = 0;

function newChatId(): string {
  const randomUUID = browserGlobal<{ randomUUID?: () => string }>('crypto')?.randomUUID;
  if (typeof randomUUID === 'function') {
    try {
      return randomUUID.call(browserGlobal('crypto'));
    } catch {
      // Fall through to the deterministic fallback for hosts without randomUUID.
    }
  }
  chatCounter += 1;
  return `chat-${Date.now().toString(36)}-${chatCounter.toString(36)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTrack(value: unknown): value is MeetingTrack {
  return isRecord(value) && typeof value.id === 'string' && value.id !== '' &&
    typeof value.participantId === 'string' && value.participantId !== '' &&
    typeof value.source === 'string' && SOURCE_VALUES.includes(value.source);
}

function reasonOf(data: unknown): string | undefined {
  return isRecord(data) && typeof data.reason === 'string' && data.reason !== '' ? data.reason : undefined;
}

interface NormalizedOptions {
  url: string;
  token: string;
  audio: boolean;
  video: boolean;
  playAudio: boolean;
  preview: MeetingPreview | undefined;
  fetch: typeof fetch | undefined;
  webSocket: typeof WebSocket | undefined;
}

function normalizeOptions(options: MeetingConnectOptions): NormalizedOptions {
  if (!isRecord(options)) {
    throw new InvalidArgumentError('Meeting.connect() needs an options object.');
  }
  if (typeof options.url !== 'string' || options.url.trim() === '') {
    throw new InvalidArgumentError('Meeting URL must not be empty.');
  }
  if (typeof options.token !== 'string' || options.token.trim() === '') {
    throw new InvalidArgumentError('Meeting token must not be empty.');
  }
  return {
    url: normalizeMeetingUrl(options.url),
    token: options.token.trim(),
    audio: options.audio === true,
    video: options.video === true,
    playAudio: options.playAudio !== false,
    preview: options.preview,
    fetch: options.fetch,
    webSocket: options.webSocket,
  };
}

/** How long a `beforeunload` holds reconnect attempts back before allowing them again. */
export const PAGE_LEAVE_HOLD_MS = 1_000;

export class MeetingSession extends PublicEmitter<MeetingSessionEvents> {
  private readonly options: NormalizedOptions;
  private readonly capabilitiesValue: MeetingSessionCapabilities;
  private readonly signaling: MeetingSignaling;
  private readonly closeListeners = new Set<() => void>();
  private model = new MeetingModel('', 'member');
  private events: MeetingEventConnection | undefined;
  private publisher: MeetingPublisher | undefined;
  private subscriber: MeetingSubscriber | undefined;
  private playback: MeetingPlayback | undefined;
  private readonly remoteTracksMap = new Map<string, MeetingRemoteTrack>();
  private readonly pendingRemoteRemovals = new Set<string>();
  private recovery: MeetingRecovery | undefined;
  private stateValue: MeetingState = MeetingState.Idle;
  private participantId = '';
  private policyValue: MeetingPolicy;
  /** What became of the preview, told once connect() has resolved. */
  private adoption: Promise<MeetingActionResult> | undefined;
  private iceServersValue: readonly MeetingIceServer[] = [];
  private eventsUrl = '';
  private heartbeatSeconds = 0;
  private lastSeq = -1;
  private closing = false;
  /** The side whose media connection was lost before the session was open. */
  private lostEarly: { side: MeetingMediaSide; diagnostics: Promise<MeetingMediaDiagnostics> | undefined } | undefined;
  private pageHold: ReturnType<typeof setTimeout> | undefined;
  private readonly onPageLeave = (): void => {
    this.destroy();
  };

  private readonly onBeforeUnload = (): void => {
    // The page may yet stay: beforeunload fires before the browser knows. Hold
    // reconnect attempts back instead of ending the session, and allow them
    // again shortly; a page that really goes raises pagehide, which ends it.
    // A hold outliving the session does nothing: recovery is closed by then.
    this.recovery?.suspend();
    clearTimeout(this.pageHold);
    this.pageHold = setTimeout(() => {
      this.pageHold = undefined;
      this.recovery?.resume();
    }, PAGE_LEAVE_HOLD_MS);
  };

  private constructor(options: NormalizedOptions, capabilities: MeetingSessionCapabilities) {
    super();
    this.options = options;
    this.capabilitiesValue = capabilities;
    this.policyValue = MeetingSession.defaultPolicy();
    this.signaling = new MeetingSignaling({
      url: options.url,
      token: options.token,
      fetch: options.fetch,
      webSocket: options.webSocket,
      capabilities: captureCapabilities(capabilities),
    });
    this.watchPage();
  }

  private watchPage(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    window.addEventListener('pagehide', this.onPageLeave);
    window.addEventListener('beforeunload', this.onBeforeUnload);
  }

  private unwatchPage(): void {
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') {
      return;
    }
    window.removeEventListener('pagehide', this.onPageLeave);
    window.removeEventListener('beforeunload', this.onBeforeUnload);
  }

  /** Opens a meeting session and connects its event stream. */
  static async open(options: MeetingConnectOptions): Promise<MeetingSession> {
    const normalized = normalizeOptions(options);
    const capabilities = detectMeetingCapabilities();
    const session = new MeetingSession(normalized, capabilities);
    await session.start();
    return session;
  }

  /** The session's current state. */
  get state(): MeetingState {
    return this.stateValue;
  }

  /** A frozen snapshot of the server's policy and current budget mode. */
  get policy(): MeetingPolicy {
    return clonePolicy(this.policyValue);
  }

  /** The local participant's current snapshot. */
  get local(): MeetingLocalSnapshot {
    return this.model.localView();
  }

  /** A frozen view of participants, tracks and room metadata. */
  get participants(): MeetingParticipantsView {
    return this.model.view();
  }

  /**
   * The tracks this participant publishes, frozen; empty after close. Show a
   * camera or a shared screen to its own user with `srcObject = track.stream`.
   */
  get localTracks(): readonly MeetingLocalTrack[] {
    return this.publisher?.getLocalTracks() ?? Object.freeze([]);
  }

  /** The currently received remote tracks, frozen; empty after close. */
  get remoteTracks(): readonly MeetingRemoteTrack[] {
    return Object.freeze([...this.remoteTracksMap.values()]);
  }

  /** What this browser can do for a meeting. */
  capabilities(): MeetingSessionCapabilities {
    return cloneCapabilities(this.capabilitiesValue);
  }

  /** Turns the local microphone on or off. Off acts at once, also while the session reconnects. */
  async setMicrophoneEnabled(enabled: boolean): Promise<MeetingActionResult> {
    if (enabled) this.requireConnected();
    else this.requireJoined();
    return this.publisher!.setMicrophoneEnabled(enabled);
  }

  async startVideo(): Promise<MeetingActionResult> {
    this.requireConnected();
    return this.publisher!.startVideo();
  }

  /** Turns the camera off at once, also while the session reconnects. */
  async stopVideo(): Promise<MeetingActionResult> {
    this.requireJoined();
    return this.publisher!.stopVideo();
  }

  async startScreenShare(): Promise<MeetingActionResult> {
    this.requireConnected();
    return this.publisher!.startScreenShare();
  }

  /** Ends the screen share at once, also while the session reconnects. */
  async stopScreenShare(): Promise<MeetingActionResult> {
    this.requireJoined();
    return this.publisher!.stopScreenShare();
  }

  async selectCamera(deviceId: string): Promise<MeetingActionResult> {
    this.requireConnected();
    return this.publisher!.selectCamera(deviceId);
  }

  async selectMicrophone(deviceId: string): Promise<MeetingActionResult> {
    this.requireConnected();
    return this.publisher!.selectMicrophone(deviceId);
  }

  async setOutputDevice(deviceId: string): Promise<MeetingActionResult> {
    this.requireConnected();
    if (this.playback === undefined) {
      return { status: 'unsupported', reason: 'Remote audio playback is disabled.' };
    }
    return this.playback.setOutputDevice(deviceId);
  }

  async setLayer(trackId: string, layer: MeetingLayer): Promise<MeetingActionResult> {
    this.requireConnected();
    if (layer !== 'high' && layer !== 'low') {
      throw new InvalidArgumentError('Meeting layer must be "high" or "low".');
    }
    return this.subscriber!.setLayer(trackId, layer);
  }

  /** Raises or lowers the local participant's hand. */
  async setHand(raised: boolean): Promise<void> {
    this.requireConnected();
    if (typeof raised !== 'boolean') {
      throw new InvalidArgumentError('setHand() needs true or false.');
    }
    await this.signaling.state({ hand: raised });
    this.applyLocalHand(raised);
  }

  /** Sends a text chat message (1 to 2000 characters). */
  async sendChat(text: string, id?: string): Promise<void> {
    this.requireConnected();
    if (typeof text !== 'string' || text.length === 0 || text.length > 2000) {
      throw new InvalidArgumentError('Meeting chat text must be between 1 and 2000 characters.');
    }
    const chatId = id === undefined ? newChatId() : id;
    if (typeof chatId !== 'string' || chatId === '') {
      throw new InvalidArgumentError('Meeting chat id must not be empty.');
    }
    await this.signaling.chat({ id: chatId, text });
  }

  /** Sends one reaction emoji. */
  async sendReaction(emoji: string): Promise<void> {
    this.requireConnected();
    if (typeof emoji !== 'string' || emoji.trim() === '') {
      throw new InvalidArgumentError('Meeting reaction must not be empty.');
    }
    await this.signaling.reaction({ emoji });
  }

  /** Creates the in-browser recorder for this session. */
  createRecorder(): MeetingRecorder {
    if (this.stateValue === MeetingState.Closed) {
      throw new InvalidStateError('Cannot create a recorder for a closed meeting session.');
    }
    return createRecorder({
      participantId: this.participantId,
      isClosed: () => this.stateValue === MeetingState.Closed,
      getLocal: () => this.model.localView(),
      getView: () => this.model.view(),
      publisher: this.publisher!,
      subscriber: this.subscriber!,
      onClose: (listener) => this.onClose(listener),
    });
  }

  /** Leaves the room on the server and closes the session. */
  async leave(): Promise<void> {
    if (this.stateValue === MeetingState.Closed) {
      return;
    }
    const send = this.stateValue === MeetingState.Connected || this.stateValue === MeetingState.Reconnecting;
    this.closing = true;
    try {
      if (send) {
        try {
          await this.signaling.leave();
        } catch (error) {
          if (!(error instanceof MeetingError && error.message === MEETING_REQUEST_TIMEOUT_MESSAGE)) {
            throw error;
          }
        }
      }
    } finally {
      this.finish('left');
    }
  }

  /** Stops every local resource and closes the session without waiting on the server. */
  destroy(): void {
    if (this.stateValue === MeetingState.Closed) {
      return;
    }
    this.closing = true;
    this.finish('destroyed');
  }

  private async start(): Promise<void> {
    this.setState(MeetingState.Connecting);
    try {
      const response = await this.signaling.createSession();
      this.applySessionResponse(response, true);
      await this.connectEvents();
      this.setState(MeetingState.Connected);
      this.reportAdoption();
      this.reportEarlyLoss();
    } catch (error) {
      this.finish('destroyed');
      throw error;
    }
  }

  /**
   * Raises `error` for a preview that could not be published. In a task of its
   * own: connect() resolves first, so the application has its listeners on.
   */
  private reportAdoption(): void {
    void this.adoption?.then((result) => {
      if (result.status === 'ok') return;
      setTimeout(() => {
        if (this.isEnding()) return;
        const cause = result.originalError;
        const reason = `The meeting preview could not be published: ${result.reason ?? result.status}`;
        this.emitError(cause instanceof MeetingError
          ? new MeetingError(cause.code, reason, cause.status, { cause })
          : new MeetingError('unavailable', reason, undefined, { cause }));
      }, 0);
    });
  }

  private applySessionResponse(response: MeetingSessionResponse, initial: boolean): void {
    const localIntent = initial ? undefined : this.model.localView();
    this.participantId = response.participantId;
    this.policyValue = clonePolicy(response.policy);
    this.iceServersValue = cloneIceServers(response.iceServers);
    this.heartbeatSeconds = response.heartbeatSeconds;
    this.eventsUrl = resolveMeetingEventsUrl(this.options.url, response.eventsUrl);
    this.model = new MeetingModel(response.participantId, response.role);
    this.model.applySnapshot(response.snapshot);
    if (localIntent !== undefined) {
      this.model.setLocalPatch({
        micMuted: localIntent.micMuted,
        cameraOff: localIntent.cameraOff,
      });
    }
    this.lastSeq = typeof response.snapshot.seq === 'number' ? response.snapshot.seq : -1;
    if (initial) {
      this.publisher = createPublisher({
        signaling: {
          publish: (request) => this.signaling.publish(request),
          unpublish: (request) => this.signaling.unpublish(request),
          state: (request) => this.signaling.state(request),
        },
        policy: this.policyValue,
        iceServers: this.iceServersValue,
        audio: this.options.audio,
        video: this.options.video,
        participantId: response.participantId,
        getState: () => this.stateValue,
        getLocal: () => this.model.localView(),
        getView: () => this.model.view(),
        onLocalPatch: (patch) => this.applyLocalPatch(patch),
        onLocalAudioTrack: (track) => this.subscriber?.onLocalAudioTrack(track),
        onLocalTracks: (tracks) => this.emitSafe('localTracks', tracks),
        onMediaConnected: () => this.recovery?.onMediaConnected('publish'),
        onMediaLost: (diagnostics) => this.mediaLost('publish', diagnostics),
      });
      if (this.options.preview !== undefined) {
        this.adoption = this.publisher.adopt(this.options.preview);
      }
      this.playback = this.options.playAudio ? new MeetingPlayback() : undefined;
      this.subscriber = createSubscriber({
        signaling: {
          subscribe: (request, signal) => this.signaling.subscribe(request, signal),
          answer: (request, signal) => this.signaling.answer(request, signal),
          layers: (request, signal) => this.signaling.layers(request, signal),
          unsubscribe: (request, signal) => this.signaling.unsubscribe(request, signal),
          usage: (request, signal) => this.signaling.usage(request, signal),
          state: (request, signal) => this.signaling.state(request, signal),
        },
        policy: this.policyValue,
        iceServers: this.iceServersValue,
        participantId: response.participantId,
        isClosed: () => this.stateValue === MeetingState.Closed,
        getLocal: () => this.model.localView(),
        getView: () => this.model.view(),
        getLocalAudioTrack: () => this.publisher?.getLocalAudioTrack(),
        onTrackReceived: (received) => this.trackReceived(received),
        onTrackRemoved: (received) => this.trackRemoved(received),
        onError: (error) => this.emitError(error),
        onMediaConnected: () => this.recovery?.onMediaConnected('receive'),
        onMediaLost: (diagnostics) => this.mediaLost('receive', diagnostics),
      });
      this.subscriber.onSnapshot(this.model.view());
      this.recovery = createRecovery({
        reconnect: () => this.reconnect(),
        end: (error) => this.endWithError(error),
        renew: () => this.renewMedia(),
        report: (error) => this.emitError(error),
        publisher: this.publisher,
        subscriber: this.subscriber,
        getState: () => this.stateValue,
        getPolicy: () => clonePolicy(this.policyValue),
        getView: () => this.model.view(),
      });
    } else {
      this.publisher?.onPolicy(this.policyValue);
      this.subscriber?.onPolicy(this.policyValue);
      this.subscriber?.onSnapshot(this.model.view());
    }
  }

  private async connectEvents(): Promise<void> {
    const connection = new MeetingEventConnection({
      url: this.eventsUrl,
      token: this.options.token,
      heartbeatSeconds: this.heartbeatSeconds,
      webSocket: this.options.webSocket,
      onEvent: (event) => this.handleEvent(event),
      onProtocolError: (error) => this.emitError(error),
      onClose: (info) => this.handleSocketClosed(info),
    });
    this.events = connection;
    await connection.open();
  }

  private async reconnect(): Promise<void> {
    const response = await this.signaling.createSession();
    // A leave() or destroy() may have closed the session while it waited:
    // never reopen the events or leave the Closed state then.
    if (this.isEnding()) {
      return;
    }
    this.applySessionResponse(response, false);
    try {
      await this.connectEvents();
    } catch (error) {
      if (this.isEnding()) {
        return;
      }
      throw error;
    }
    if (this.isEnding()) {
      const events = this.events;
      this.events = undefined;
      events?.close();
      return;
    }
    this.setState(MeetingState.Connected);
    this.recovery?.onConnected();
    this.emitParticipants();
    this.flushPendingRemoteRemovals();
    const local = this.model.localView();
    try {
      await this.signaling.state({ micMuted: local.micMuted, cameraOff: local.cameraOff });
    } catch {
      // A state report failure does not undo the reconnected session.
    }
  }

  private isEnding(): boolean {
    return this.closing || this.stateValue === MeetingState.Closed;
  }

  private endWithError(error: MeetingError): void {
    this.closing = true;
    this.emitError(error);
    this.finish('ended');
  }

  private mediaLost(side: MeetingMediaSide, diagnostics?: Promise<MeetingMediaDiagnostics>): void {
    if (this.stateValue === MeetingState.Connecting) this.lostEarly = { side, diagnostics };
    else this.recovery?.onMediaLost(side, diagnostics);
  }

  /** In a task of its own, as in reportAdoption(). */
  private reportEarlyLoss(): void {
    const early = this.lostEarly;
    if (early === undefined) return;
    setTimeout(() => {
      if (!this.isEnding()) this.recovery?.onMediaLost(early.side, early.diagnostics);
    }, 0);
  }

  /** Replaces the media connections by opening the session again. A reconnect under way does it already. */
  private renewMedia(): void {
    if (this.isEnding() || this.stateValue !== MeetingState.Connected) return;
    const events = this.events;
    this.events = undefined;
    events?.close();
    this.setState(MeetingState.Reconnecting);
    this.recovery?.onDisconnected({ code: 0, reason: '' });
  }

  private handleSocketClosed(info: { code: number; reason: string }): void {
    if (this.closing || this.stateValue === MeetingState.Closed) {
      return;
    }
    this.events = undefined;
    if (this.stateValue !== MeetingState.Connected && this.stateValue !== MeetingState.Reconnecting) {
      return;
    }
    if (this.stateValue !== MeetingState.Reconnecting) {
      this.setState(MeetingState.Reconnecting);
    }
    const error = new MeetingError('unavailable', info.reason === '' ? 'The meeting event connection closed.' : info.reason);
    this.emitError(error);
    this.recovery?.onDisconnected(info);
  }

  private handleEvent(event: MeetingServerEvent): void {
    if (this.closing || event.seq <= this.lastSeq) {
      return;
    }
    this.lastSeq = event.seq;
    switch (event.type) {
      case 'snapshot':
        this.handleSnapshot(event.data);
        return;
      case 'participant.joined':
      case 'participant.updated':
        this.handleParticipant(event.data);
        return;
      case 'participant.left':
        this.handleParticipantLeft(event.data);
        return;
      case 'track.published':
      case 'track.unpublished':
        this.handleTrackEvent(event.data, event.type === 'track.published' ? 'published' : 'unpublished');
        return;
      default:
        this.handleOtherEvent(event);
    }
  }

  private handleSnapshot(snapshot: MeetingSnapshot): void {
    if (!isRecord(snapshot) || !Array.isArray(snapshot.participants) || !Array.isArray(snapshot.tracks)) {
      return;
    }
    this.model.applySnapshot(snapshot);
    const view = this.model.view();
    const modeChanged = view.budgetMode !== this.policyValue.budgetMode;
    this.policyValue = clonePolicy({ ...this.policyValue, budgetMode: view.budgetMode });
    if (modeChanged) {
      this.publisher?.onMode(view.budgetMode);
    }
    // The subscriber takes the mode from the view itself.
    this.subscriber?.onSnapshot(view);
    this.emitParticipants();
  }

  private handleParticipant(update: unknown): void {
    if (!isRecord(update) || typeof update.id !== 'string' || update.id === '') {
      return;
    }
    if (this.model.upsertParticipant(update as { id: string })) {
      this.emitParticipants();
    }
  }

  private handleParticipantLeft(data: unknown): void {
    if (!isRecord(data) || typeof data.id !== 'string') {
      return;
    }
    if (this.model.removeParticipant(data.id)) {
      this.emitParticipants();
    }
  }

  private handleTrackEvent(track: unknown, action: 'published' | 'unpublished'): void {
    if (!isTrack(track)) {
      return;
    }
    if (action === 'published') {
      if (this.model.upsertTrack(track)) {
        this.emitParticipants();
      }
      this.subscriber?.onTrackPublished(track);
      this.emitSafe('track', { action, track: Object.freeze({ ...track }) });
      return;
    }
    const removed = this.model.removeTrack(track.id);
    if (removed !== undefined) {
      this.emitParticipants();
    }
    this.subscriber?.onTrackUnpublished(removed ?? track);
    this.emitSafe('track', { action, track: Object.freeze({ ...(removed ?? track) }) });
  }

  private handleOtherEvent(event: MeetingServerEvent): void {
    switch (event.type) {
      case 'speaker':
        this.handleSpeaker(event.data);
        return;
      case 'chat':
        this.handleChat(event.data);
        return;
      case 'reaction':
        this.handleReaction(event.data);
        return;
      case 'hand':
        this.handleHand(event.data);
        return;
      default:
        this.handleSessionEvent(event);
    }
  }

  private handleSpeaker(data: unknown): void {
    if (!isRecord(data)) {
      return;
    }
    const id = typeof data.participantId === 'string' && data.participantId !== '' ? data.participantId : null;
    if (this.model.setSpeaker(id)) {
      this.emitParticipants();
    }
    this.subscriber?.onSpeaker(id);
    this.emitSafe('speaker', id);
  }

  private handleChat(data: unknown): void {
    if (!isRecord(data) || typeof data.id !== 'string' || typeof data.participantId !== 'string' ||
        typeof data.text !== 'string') {
      return;
    }
    const message: MeetingChatMessage = { id: data.id, participantId: data.participantId, text: data.text };
    this.emitSafe('chat', Object.freeze(message));
  }

  private handleReaction(data: unknown): void {
    if (!isRecord(data) || typeof data.participantId !== 'string' || typeof data.emoji !== 'string') {
      return;
    }
    const reaction: MeetingReaction = { participantId: data.participantId, emoji: data.emoji };
    this.emitSafe('reaction', Object.freeze(reaction));
  }

  private handleHand(data: unknown): void {
    if (!isRecord(data) || typeof data.participantId !== 'string' || typeof data.raised !== 'boolean') {
      return;
    }
    if (this.model.setHand(data.participantId, data.raised)) {
      this.emitParticipants();
      const hand: MeetingHand = { participantId: data.participantId, raised: data.raised };
      this.emitSafe('hand', Object.freeze(hand));
    }
  }

  private handleSessionEvent(event: MeetingServerEvent): void {
    switch (event.type) {
      case 'recording':
        this.handleRecording(event.data);
        return;
      case 'mode':
        this.handleMode(event.data);
        return;
      case 'muted':
        this.handleMuted(event.data);
        return;
      case 'removed':
      case 'ended':
        this.handleTerminal(event.type, event.data);
        return;
      case 'lobby':
        this.handleLobby(event.data);
        return;
      case 'notice':
        this.handleNotice(event.data);
        return;
      default:
        return;
    }
  }

  private handleRecording(data: unknown): void {
    if (!isRecord(data) || typeof data.active !== 'boolean') {
      return;
    }
    const recording: MeetingRecordingState = { active: data.active };
    if (typeof data.recordingId === 'string') recording.recordingId = data.recordingId;
    if (typeof data.participantId === 'string') recording.participantId = data.participantId;
    if (this.model.setRecording(recording)) {
      this.emitParticipants();
    }
    this.emitSafe('recording', Object.freeze(recording));
  }

  private handleMode(data: unknown): void {
    if (!isRecord(data) || typeof data.mode !== 'string' || !MODE_VALUES.includes(data.mode as MeetingBudgetMode)) {
      return;
    }
    const mode = data.mode as MeetingBudgetMode;
    this.policyValue = clonePolicy({ ...this.policyValue, budgetMode: mode });
    const changed = this.model.setBudgetMode(mode);
    this.publisher?.onMode(mode);
    this.subscriber?.onMode(mode);
    if (changed) {
      this.emitParticipants();
    }
    this.emitSafe('mode', mode);
  }

  private handleMuted(data: unknown): void {
    if (!isRecord(data) || typeof data.participantId !== 'string') {
      return;
    }
    const muted: MeetingMutedEvent = { participantId: data.participantId };
    if (typeof data.mic === 'boolean') muted.mic = data.mic;
    if (typeof data.camera === 'boolean') muted.camera = data.camera;
    if (typeof data.screen === 'boolean') muted.screen = data.screen;
    if (this.model.applyMuted(muted)) {
      this.emitParticipants();
    }
    if (muted.participantId === this.participantId) {
      this.publisher?.onMuted(muted);
    }
    this.emitSafe('muted', Object.freeze(muted));
  }

  private trackReceived(received: ReceivedMeetingTrack): void {
    const existing = this.remoteTracksMap.get(received.trackId);
    const kind: 'audio' | 'video' = received.track.kind === 'video' ? 'video' : 'audio';
    const track = Object.freeze({
      trackId: received.trackId,
      participantId: received.participantId,
      source: received.source,
      kind,
      track: received.track,
      stream: received.stream,
      ...(received.layer !== undefined ? { layer: received.layer } : {}),
    }) as MeetingRemoteTrack;
    this.remoteTracksMap.set(track.trackId, track);
    this.pendingRemoteRemovals.delete(track.trackId);
    if (track.kind === 'audio') this.playback?.add(track);
    if (existing !== undefined) this.emitSafe('trackUnsubscribed', existing);
    this.emitSafe('trackSubscribed', track);
  }

  private trackRemoved(received: ReceivedMeetingTrack): void {
    const track = this.remoteTracksMap.get(received.trackId);
    if (track === undefined) return;
    if (this.stateValue === MeetingState.Reconnecting && !this.closing) {
      // Keep the list continuous while recovery replaces the subscriber;
      // playback is rebuilt when the replacement track arrives.
      this.playback?.remove(received.trackId);
      this.pendingRemoteRemovals.add(received.trackId);

      return;
    }
    this.removeRemoteTrack(track);
  }

  private removeRemoteTrack(track: MeetingRemoteTrack): void {
    if (this.remoteTracksMap.get(track.trackId) !== track) return;
    this.remoteTracksMap.delete(track.trackId);
    this.pendingRemoteRemovals.delete(track.trackId);
    this.playback?.remove(track.trackId);
    this.emitSafe('trackUnsubscribed', track);
  }

  private flushPendingRemoteRemovals(): void {
    for (const trackId of [...this.pendingRemoteRemovals]) {
      this.pendingRemoteRemovals.delete(trackId);
      const track = this.remoteTracksMap.get(trackId);
      if (track !== undefined) this.removeRemoteTrack(track);
    }
  }

  private handleLobby(data: unknown): void {
    if (!isRecord(data) || !Array.isArray(data.waiting)) return;
    const waiting: MeetingLobbyEntry[] = [];
    for (const raw of data.waiting) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.displayName !== 'string' ||
          (raw.kind !== 'guest' && raw.kind !== 'phone')) {
        return;
      }
      waiting.push(Object.freeze({ id: raw.id, displayName: raw.displayName, kind: raw.kind }));
    }
    this.emitSafe('lobby', Object.freeze(waiting));
  }

  private handleNotice(data: unknown): void {
    if (!isRecord(data) || typeof data.code !== 'string' || typeof data.message !== 'string') return;
    const notice: MeetingNotice = Object.freeze({ code: data.code, message: data.message });
    this.emitSafe('notice', notice);
  }

  private handleTerminal(type: 'removed' | 'ended', data: unknown): void {
    const reason = reasonOf(data);
    this.closing = true;
    if (type === 'removed') {
      this.emitSafe('removed', reason);
      this.finish('removed');
      return;
    }
    this.emitSafe('ended', reason);
    this.finish('ended');
  }

  private applyLocalHand(raised: boolean): void {
    if (this.model.localView().hand === raised) {
      return;
    }
    if (this.model.setLocalPatch({ hand: raised })) {
      this.emitParticipants();
      this.emitSafe('hand', Object.freeze({ participantId: this.participantId, raised }));
    }
  }

  private applyLocalPatch(patch: MeetingLocalPatch): void {
    if (this.model.setLocalPatch(patch)) {
      this.emitParticipants();
    }
  }

  /** Turning something off is never refused to somebody who is in the meeting. */
  private requireJoined(): void {
    if (this.stateValue !== MeetingState.Reconnecting) this.requireConnected();
  }

  private requireConnected(): void {
    if (this.stateValue !== MeetingState.Connected) {
      throw new InvalidStateError(`Meeting session is ${this.stateValue}; the operation needs a connected session.`);
    }
  }

  /**
   * Raises a meeting event without letting a listener stop the state change or
   * cleanup in progress. A listener exception is reported as uncaught; direct
   * calls to the public emit() keep PublicEmitter's synchronous semantics.
   */
  private emitSafe<K extends keyof MeetingSessionEvents>(event: K, ...args: Parameters<MeetingSessionEvents[K]>): void {
    detached(() => {
      this.emit(event, ...args);
    });
  }

  private emitError(error: MeetingError): void {
    this.emitSafe('error', error);
  }

  private emitParticipants(): void {
    this.emitSafe('participants', this.model.view());
  }

  private onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  private setState(next: MeetingState): void {
    if (this.stateValue === next) {
      return;
    }
    const previous = this.stateValue;
    this.stateValue = next;
    this.emitSafe('state', next, previous);
  }

  private finish(reason: 'left' | 'removed' | 'ended' | 'destroyed'): void {
    this.closing = true;
    const errors: unknown[] = [];
    const attempt = (run: () => void): void => {
      try {
        run();
      } catch (error) {
        errors.push(error);
      }
    };
    const events = this.events;
    this.events = undefined;
    attempt(() => this.unwatchPage());
    attempt(() => this.signaling.cancelPending());
    attempt(() => events?.close());
    attempt(() => this.publisher?.onTerminal(reason));
    attempt(() => this.publisher?.destroy());
    attempt(() => this.subscriber?.onTerminal());
    attempt(() => this.subscriber?.destroy());
    attempt(() => this.playback?.destroy());
    this.playback = undefined;
    // Tracks removed while reconnecting were held back for possible
    // replacement. Closing now must still announce each one before the list vanishes.
    for (const track of [...this.remoteTracksMap.values()]) {
      attempt(() => this.removeRemoteTrack(track));
    }
    this.remoteTracksMap.clear();
    this.pendingRemoteRemovals.clear();
    attempt(() => this.recovery?.destroy());
    for (const listener of [...this.closeListeners]) {
      attempt(listener);
    }
    this.closeListeners.clear();
    this.setState(MeetingState.Closed);
    if (errors.length > 0) {
      errors.slice(1).forEach(reportUncaught);
      throw errors[0];
    }
  }

  private static defaultPolicy(): MeetingPolicy {
    const high = { rid: 'h', width: 640, height: 360, frameRate: 24, maxBitrate: 400_000 };
    const low = { rid: 'l', width: 320, height: 180, frameRate: 15, maxBitrate: 120_000 };
    const screen = { rid: 'h', width: 1280, height: 720, frameRate: 5, maxBitrate: 500_000 };
    return clonePolicy({
      camera: { high, low },
      screen,
      microphone: { codec: 'opus', maxBitrate: 32_000, dtx: true },
      maxHighLayers: { camera: 1, screen: 1 },
      budgetMode: 'normal',
    });
  }
}

/** The entry point of meetings: `Meeting.connect()` returns a MeetingSession. */
export class Meeting {
  static readonly State = MeetingState;

  private constructor() {}

  static async connect(options: MeetingConnectOptions): Promise<MeetingSession> {
    return MeetingSession.open(options);
  }

  /** Creates a pre-join microphone/camera preview captured through the SDK. */
  static createPreview(): MeetingPreview {
    return createMeetingPreview();
  }

  /** Lists the browser's meeting audio/video input and audio output devices. */
  static listDevices(kind?: MeetingDeviceInfo['kind']): Promise<MeetingDeviceInfo[]> {
    return listMeetingDevices(kind);
  }
}

export { MeetingError };
export type { MeetingErrorCode };
