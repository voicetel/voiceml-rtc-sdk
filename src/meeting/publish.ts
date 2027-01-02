// The publishing implementation of a meeting session: microphone, simulcast
// camera and screen share (with optional screen audio) captured on a user
// action and published through the session's publish connection, within the
// policy the server supplies.
//
// One queue serializes every step that changes the publish connection or the
// local state, so there is one negotiation at a time and tracks are applied in
// order. A capture waits on the user (a permission prompt or a screen picker
// has no time limit), so it runs outside the queue: only the step that applies
// its result is queued, and that step re-checks the session, the mode, the
// source and whether the start was superseded meanwhile. Mute, a forced
// removal and recovery therefore never wait for a prompt, and a late capture
// is either published once or stopped, never both.
//
// The close of a session does not go through that queue, so it can land while
// a negotiation waits for ICE gathering, the one wait inside a negotiation.
// The close ends that wait at once, and after every awaited step a negotiation
// checks that the session is still open on the connection it started on: a
// closed session is sent nothing, has nothing applied to its connection and is
// told nothing more about the local state.
//
// The service refuses a publish with "retry" when the session was opened again
// while the publish ran. The capture is kept then: it is applied again after a
// short wait outside the queue, with the same re-checks as a late capture, or,
// while the session is being reconnected, staged for restore() to publish.

import { detached, reportUncaught } from '../emitter.js';
import {
  applyCameraPolicy,
  cameraConstraints,
  classifyCaptureResult,
  meetingMediaDevices,
  microphoneConstraints,
  screenConstraints,
  unsupportedCaptureResult,
} from './devices.js';
import { MediaLink } from './media-link.js';
import { adoptPreviewTrack } from './preview.js';
import {
  MeetingError,
  MeetingState,
  type MeetingActionResult,
  type MeetingBudgetMode,
  type MeetingIceServer,
  type MeetingLocalPatch,
  type MeetingLocalSnapshot,
  type MeetingLocalTrack,
  type MeetingMediaDiagnostics,
  type MeetingMutedEvent,
  type MeetingParticipantsView,
  type MeetingPolicy,
  type MeetingPreview,
  type MeetingPublishRequest,
  type MeetingPublishResponse,
  type MeetingSource,
  type MeetingStateRequest,
  type MeetingUnpublishRequest,
  type MeetingUnpublishResponse,
  type MeetingVideoEncoding,
} from './types.js';

/** The waits before a publish the service asked to retry is sent again, in milliseconds. */
export const PUBLISH_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000];

export interface MeetingPublishSignaling {
  publish(request: MeetingPublishRequest): Promise<MeetingPublishResponse>;
  unpublish(request: MeetingUnpublishRequest): Promise<MeetingUnpublishResponse>;
  state(request: MeetingStateRequest): Promise<void>;
}

export interface MeetingPublishContext {
  signaling: MeetingPublishSignaling;
  policy: MeetingPolicy;
  readonly iceServers: readonly MeetingIceServer[];
  audio: boolean;
  video: boolean;
  participantId: string;
  getState(): MeetingState;
  getLocal(): MeetingLocalSnapshot;
  getView(): MeetingParticipantsView;
  onLocalPatch(patch: MeetingLocalPatch): void;
  onLocalAudioTrack(track: MediaStreamTrack | undefined): void;
  /** What is published changed. Not told of a renewed connection, which keeps the tracks. */
  onLocalTracks(tracks: readonly MeetingLocalTrack[]): void;
  /** The publish connection is up. */
  onMediaConnected?(): void;
  /** The publish connection failed or did not come up, and has to be replaced. */
  onMediaLost?(diagnostics: Promise<MeetingMediaDiagnostics>): void;
}

export interface MeetingPublisher {
  setMicrophoneEnabled(enabled: boolean): Promise<MeetingActionResult>;
  startVideo(): Promise<MeetingActionResult>;
  stopVideo(): Promise<MeetingActionResult>;
  startScreenShare(): Promise<MeetingActionResult>;
  stopScreenShare(): Promise<MeetingActionResult>;
  selectCamera(deviceId: string): Promise<MeetingActionResult>;
  selectMicrophone(deviceId: string): Promise<MeetingActionResult>;
  getLocalAudioTrack(): MediaStreamTrack | undefined;
  getLocalTracks(): readonly MeetingLocalTrack[];
  adopt(preview: MeetingPreview): Promise<MeetingActionResult>;
  restore(): Promise<MeetingActionResult>;
  onPolicy(policy: MeetingPolicy): void;
  onMode(mode: MeetingBudgetMode): void;
  onMuted(event: MeetingMutedEvent): void;
  onTerminal(reason: 'left' | 'removed' | 'ended' | 'destroyed'): void;
  destroy(): void;
}

interface ManagedTrack {
  source: MeetingSource;
  track: MediaStreamTrack;
  stream: MediaStream;
  transceiver?: RTCRtpTransceiver | undefined;
  sender?: RTCRtpSender | undefined;
  mid: string;
  trackId?: string;
  /** The service closed this publication: the capture is kept, and has to be published again to be received. */
  closed?: boolean;
  /** Turned off while a queued step ran: its capture has ended, and the next step removes it. */
  stopped?: boolean;
  onEnded?: (() => void) | undefined;
}

interface TrackEntry {
  source: MeetingSource;
  track: MediaStreamTrack;
  stream: MediaStream;
  init: RTCRtpTransceiverInit;
}

interface CaptureOutcome {
  ok: boolean;
  stream?: MediaStream;
  track?: MediaStreamTrack;
  result?: MeetingActionResult;
}

/** A source a start captures: screen audio always follows its screen video. */
type StartSource = 'mic' | 'camera' | 'screen';

/** A source whose active track a device selection replaces. */
type ReplaceSource = 'mic' | 'camera';

/** What a start has to know between its capture and the queued step that applies it. */
interface StartFlight {
  /** A stop or a forced removal made this start obsolete: its late stream is stopped. */
  superseded: boolean;
  /** A device choice made while the capture waited: it replaces the start, which reports its result. */
  successor: Promise<MeetingActionResult> | undefined;
  /** For an unmute: how many mutes were asked for before it. A later mute wins. */
  mutes?: number;
}

/** What applying a start settles with: a result, or the start that replaced it. */
interface AppliedStart {
  result: MeetingActionResult | Promise<MeetingActionResult>;
}

/** A wait for ICE gathering; `cancel` ends it before the event or the limit does. */
interface GatheringWait {
  promise: Promise<void>;
  cancel(): void;
}

function ok(): MeetingActionResult {
  return { status: 'ok' };
}

function failed(reason: string, originalError?: unknown): MeetingActionResult {
  const result: MeetingActionResult = { status: 'failed', reason };
  if (originalError !== undefined) {
    result.originalError = originalError;
  }
  return result;
}

function closedFailure(): MeetingActionResult {
  return failed('The meeting session is closed.');
}

/**
 * Whether the service refused a publish because the session changed meanwhile.
 * Only the message tells that conflict from a final one, such as a screen
 * share somebody else already has.
 */
function askedToRetry(result: MeetingActionResult | undefined): boolean {
  const error = result?.originalError;
  return error instanceof MeetingError && error.status === 409 && /\bretry\b/i.test(error.message);
}

function stopTrack(track: MediaStreamTrack | undefined): void {
  if (track !== undefined && typeof track.stop === 'function') {
    try {
      track.stop();
    } catch {
      // A track that is already stopped is fine.
    }
  }
}

function stopStream(stream: MediaStream | undefined): void {
  if (stream === undefined) {
    return;
  }
  const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
  for (const track of tracks) {
    stopTrack(track);
  }
}

function browserGlobal<T>(name: string): T | undefined {
  return (globalThis as Record<string, unknown>)[name] as T | undefined;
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

function stopEntries(entries: readonly TrackEntry[]): void {
  for (const entry of entries) stopStream(entry.stream);
}

function firstTrack(stream: MediaStream, kind: 'audio' | 'video'): MediaStreamTrack | undefined {
  const tracks = kind === 'audio' && typeof stream.getAudioTracks === 'function'
    ? stream.getAudioTracks()
    : kind === 'video' && typeof stream.getVideoTracks === 'function'
      ? stream.getVideoTracks()
      : stream.getTracks().filter((track) => track.kind === kind);
  return tracks[0];
}

function stopExtraTracks(stream: MediaStream, keep: MediaStreamTrack | undefined, kind: 'audio' | 'video'): void {
  for (const track of stream.getTracks()) {
    if (track !== keep && track.kind === kind) {
      stopTrack(track);
    }
  }
}

function cameraEncodings(policy: MeetingPolicy): RTCRtpEncodingParameters[] {
  const high = policy.camera.high;
  const low = policy.camera.low;
  const scale = Math.max(1, Math.max(high.width / low.width, high.height / low.height));
  return [
    { rid: high.rid, maxBitrate: high.maxBitrate, maxFramerate: high.frameRate, scaleResolutionDownBy: 1 },
    { rid: low.rid, maxBitrate: low.maxBitrate, maxFramerate: low.frameRate, scaleResolutionDownBy: scale },
  ];
}

function singleEncoding(encoding: MeetingVideoEncoding): RTCRtpEncodingParameters {
  return { maxBitrate: encoding.maxBitrate, maxFramerate: encoding.frameRate };
}

function transceiverInit(policy: MeetingPolicy, source: MeetingSource, stream: MediaStream): RTCRtpTransceiverInit {
  const init: RTCRtpTransceiverInit = { direction: 'sendonly', streams: [stream] };
  if (source === 'camera') {
    init.sendEncodings = cameraEncodings(policy);
  } else if (source === 'screen') {
    init.sendEncodings = [singleEncoding(policy.screen)];
  } else {
    init.sendEncodings = [{ maxBitrate: policy.microphone.maxBitrate }];
  }
  return init;
}

function isVp8(codec: RTCRtpCodec): boolean {
  return codec.mimeType.toLowerCase() === 'video/vp8';
}

/**
 * Orders the browser's video codecs with VP8 first, keeping any RTX entry
 * directly beside the codec it was listed after.
 */
function vp8PreferredVideoCodecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  const groups: RTCRtpCodec[][] = [];
  for (const codec of codecs) {
    if (codec.mimeType.toLowerCase() === 'video/rtx' && groups.length > 0) {
      groups[groups.length - 1]!.push(codec);
    } else {
      groups.push([codec]);
    }
  }
  const vp8 = groups.filter((group) => isVp8(group[0]!));
  if (vp8.length === 0) return [...codecs];
  return [...vp8, ...groups.filter((group) => !isVp8(group[0]!))].flat();
}

/**
 * Prefers VP8 for camera and screen tracks where the browser lets the codec
 * order be chosen. Without that API, or without VP8 among the browser's
 * codecs, the browser's default order is kept.
 */
function preferVp8(transceiver: RTCRtpTransceiver): void {
  if (typeof transceiver.setCodecPreferences !== 'function') return;
  const Sender = browserGlobal<{ getCapabilities?: (kind: string) => RTCRtpCapabilities | null }>('RTCRtpSender');
  const getCapabilities = Sender?.getCapabilities;
  if (typeof getCapabilities !== 'function') return;
  let codecs: RTCRtpCodec[] | undefined;
  try {
    codecs = getCapabilities.call(Sender, 'video')?.codecs;
  } catch {
    return;
  }
  if (!Array.isArray(codecs) || !codecs.some(isVp8)) return;
  try {
    transceiver.setCodecPreferences(vp8PreferredVideoCodecs(codecs));
  } catch {
    // Keep the browser's default order where the preference is unavailable or refused.
  }
}

function waitForIceGathering(pc: RTCPeerConnection): GatheringWait {
  const wait: GatheringWait = { promise: Promise.resolve(), cancel: () => undefined };
  if (pc.iceGatheringState === 'complete' || typeof pc.addEventListener !== 'function') {
    return wait;
  }
  wait.promise = new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      pc.removeEventListener?.('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = (): void => {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    };
    pc.addEventListener('icegatheringstatechange', check);
    const timer = setTimeout(finish, 5000);
    wait.cancel = finish;
    check();
  });
  return wait;
}

/** The description a negotiation sends: the one gathering completed, else the offer as it was created. */
function negotiatedSdp(pc: RTCPeerConnection, offer: RTCSessionDescriptionInit): string {
  return pc.localDescription?.sdp ?? offer.sdp ?? '';
}

/** What the application gets of a published track: a stream of its own, so that a screen's audio is not in it. */
function localTrackOf({ source, track, stream }: Pick<ManagedTrack, 'source' | 'track' | 'stream'>): MeetingLocalTrack {
  const Stream = browserGlobal<typeof MediaStream>('MediaStream');
  return Object.freeze({
    source,
    kind: source === 'camera' || source === 'screen' ? 'video' : 'audio',
    track,
    stream: typeof Stream === 'function' ? new Stream([track]) : stream,
  });
}

function captureFailure(error: unknown, source: MeetingSource): MeetingActionResult {
  return classifyCaptureResult(error, source);
}

class BrowserMeetingPublisher implements MeetingPublisher {
  private readonly context: MeetingPublishContext;
  private policy: MeetingPolicy;
  private mode: MeetingBudgetMode;
  private readonly managed = new Map<MeetingSource, ManagedTrack>();
  /** The managed tracks whose publication succeeded, as the application sees them. */
  private locals: readonly MeetingLocalTrack[] = Object.freeze([]);
  private pc: RTCPeerConnection | undefined;
  private link: MediaLink | undefined;
  private destroyed = false;
  private micMuted = false;
  /** Counts a host's microphone mutes, so an unmute can tell one that arrived while it published. */
  private forcedMicrophoneMutes = 0;
  /** Counts the mutes asked for here, so an unmute still waiting cannot undo a later one. */
  private muteRequests = 0;
  private selectedCameraId: string | undefined;
  private selectedMicrophoneId: string | undefined;
  private adoptRequested = false;
  private chain: Promise<void> = Promise.resolve();
  /** The starts whose capture or application has not settled, by source. */
  private readonly starts = new Map<StartSource, Set<StartFlight>>();
  /** The generation of the newest device selection, by source with an active track. */
  private readonly selectionGeneration = new Map<ReplaceSource, number>();
  /** Ends the ICE gathering wait of the negotiation in flight, as a close does. */
  private cancelGathering: (() => void) | undefined;
  /** Ends the waits of the publications to retry, so that each re-checks at once whether it is still wanted. */
  private readonly retryWaits = new Set<() => void>();
  /** The session was opened again and restore() has not run yet: it publishes every managed track. */
  private reopened = false;

  constructor(context: MeetingPublishContext) {
    this.context = context;
    this.policy = context.policy;
    this.mode = context.policy.budgetMode;
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.chain.then(operation, operation);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  private isClosed(): boolean {
    return this.destroyed || this.context.getState() === MeetingState.Closed;
  }

  private isReconnecting(): boolean {
    return this.reopened || this.context.getState() === MeetingState.Reconnecting;
  }

  /** Queues a step that publishes a capture, and queues it again while the service asks to retry. */
  private async runPublish(step: () => Promise<MeetingActionResult>): Promise<MeetingActionResult> {
    let result = await this.run(step);
    for (const delay of PUBLISH_RETRY_DELAYS_MS) {
      if (!askedToRetry(result)) break;
      await this.waitToRetry(delay);
      result = await this.run(step);
    }
    return result;
  }

  private waitToRetry(delay: number): Promise<void> {
    if (this.isClosed()) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.retryWaits.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      this.retryWaits.add(finish);
    });
  }

  private endRetryWaits(): void {
    for (const finish of [...this.retryWaits]) finish();
  }

  private videoAllowed(): boolean {
    return this.mode === 'normal';
  }

  private async reportState(patch: MeetingStateRequest): Promise<void> {
    try {
      await this.context.signaling.state(patch);
    } catch {
      // A state report failure does not undo local capture or mute.
    }
  }

  private async captureAudio(deviceId: string | undefined): Promise<CaptureOutcome> {
    const media = meetingMediaDevices();
    if (typeof media?.getUserMedia !== 'function') {
      return { ok: false, result: unsupportedCaptureResult('mic') };
    }
    try {
      const stream = await media.getUserMedia({ audio: microphoneConstraints(deviceId), video: false });
      const track = firstTrack(stream, 'audio');
      if (track === undefined) {
        stopStream(stream);
        return { ok: false, result: failed('The microphone returned no audio track.') };
      }
      stopExtraTracks(stream, track, 'audio');
      return { ok: true, stream, track };
    } catch (error) {
      return { ok: false, result: captureFailure(error, 'mic') };
    }
  }

  private async captureVideo(deviceId: string | undefined): Promise<CaptureOutcome> {
    const media = meetingMediaDevices();
    if (typeof media?.getUserMedia !== 'function') {
      return { ok: false, result: unsupportedCaptureResult('camera') };
    }
    try {
      const stream = await media.getUserMedia({
        audio: false,
        video: cameraConstraints(this.policy, deviceId),
      });
      const track = firstTrack(stream, 'video');
      if (track === undefined) {
        stopStream(stream);
        return { ok: false, result: failed('The camera returned no video track.') };
      }
      stopExtraTracks(stream, track, 'video');
      return { ok: true, stream, track };
    } catch (error) {
      return { ok: false, result: captureFailure(error, 'camera') };
    }
  }

  private async captureScreen(): Promise<CaptureOutcome> {
    const media = meetingMediaDevices();
    if (typeof media?.getDisplayMedia !== 'function') {
      return { ok: false, result: unsupportedCaptureResult('screen') };
    }
    try {
      const stream = await media.getDisplayMedia(screenConstraints(this.policy));
      const track = firstTrack(stream, 'video');
      if (track === undefined) {
        stopStream(stream);
        return { ok: false, result: failed('Screen sharing returned no video track.') };
      }
      const audio = firstTrack(stream, 'audio');
      stopExtraTracks(stream, audio, 'audio');
      return { ok: true, stream, track };
    } catch (error) {
      return { ok: false, result: captureFailure(error, 'screen') };
    }
  }

  private ensurePeerConnection(): RTCPeerConnection | undefined {
    if (this.pc !== undefined) {
      return this.pc;
    }
    const Ctor = browserRtc();
    if (Ctor === undefined) {
      return undefined;
    }
    try {
      this.pc = new Ctor({ iceServers: copyIceServers(this.context.iceServers) });
      this.link = new MediaLink(this.pc, {
        onConnected: () => this.context.onMediaConnected?.(),
        // A reconnect under way replaces the connection in restore().
        onLost: (diagnostics) => {
          if (!this.reopened && !this.isReconnecting()) this.context.onMediaLost?.(diagnostics);
        },
      });
      return this.pc;
    } catch {
      return undefined;
    }
  }

  private detachEnded(managed: ManagedTrack): void {
    if (managed.onEnded !== undefined && typeof managed.track.removeEventListener === 'function') {
      managed.track.removeEventListener('ended', managed.onEnded);
    }
    managed.onEnded = undefined;
  }

  private attachEnded(managed: ManagedTrack): void {
    const listener = (): void => {
      void this.handleTrackEnded(managed.source);
    };
    managed.onEnded = listener;
    managed.track.addEventListener?.('ended', listener);
  }

  private async handleTrackEnded(source: MeetingSource): Promise<void> {
    await this.run(async () => {
      if (this.isClosed() || !this.managed.has(source)) {
        return;
      }
      const sources: MeetingSource[] = source === 'screen' ? ['screen', 'screenAudio'] : [source];
      await this.removeSources(sources);
    });
  }

  /** The tracks an offer carries: every managed one but those whose publication the service closed. */
  private offeredTracks(): ManagedTrack[] {
    return [...this.managed.values()].filter((managed) => managed.closed !== true);
  }

  private refreshMids(): boolean {
    let complete = true;
    for (const managed of this.offeredTracks()) {
      const mid = managed.transceiver?.mid ?? managed.mid;
      if (mid === undefined || mid === null || mid === '') {
        complete = false;
      } else {
        managed.mid = mid;
      }
    }
    return complete;
  }

  /**
   * Ends a negotiation step that found the session closed, or the connection
   * replaced, while the step was awaited: nothing more is sent or applied.
   */
  private requireLive(pc: RTCPeerConnection): void {
    if (this.isClosed() || this.pc !== pc) {
      throw new Error('The negotiation was ended.');
    }
  }

  /** Waits for ICE gathering; the close of the session ends the wait at once. */
  private async gather(pc: RTCPeerConnection): Promise<void> {
    const wait = waitForIceGathering(pc);
    this.cancelGathering = wait.cancel;
    await wait.promise;
    this.cancelGathering = undefined;
  }

  private async negotiatePublish(): Promise<MeetingActionResult> {
    const pc = this.pc;
    if (pc === undefined) {
      return failed('The publish connection is not available.');
    }
    try {
      const offer = await pc.createOffer();
      this.requireLive(pc);
      await pc.setLocalDescription(offer);
      this.requireLive(pc);
      if (!this.refreshMids()) {
        return failed('The publish offer has no media identifier for one of its tracks.');
      }
      await this.gather(pc);
      this.requireLive(pc);
      const sdp = negotiatedSdp(pc, offer);
      const tracks = this.offeredTracks().map((managed) => ({ mid: managed.mid, source: managed.source }));
      const response = await this.context.signaling.publish({ sdp, tracks });
      this.requireLive(pc);
      await pc.setRemoteDescription({ type: 'answer', sdp: response.sdp });
      this.requireLive(pc);
      this.link?.expect();
      this.applyPublishedTracks(response);
      return ok();
    } catch (error) {
      return this.isClosed() ? closedFailure() : failed('The meeting media could not be published.', error);
    }
  }

  private applyPublishedTracks(response: MeetingPublishResponse): void {
    for (const published of response.tracks) {
      for (const managed of this.managed.values()) {
        if (managed.mid === published.mid) {
          managed.trackId = published.trackId;
        }
      }
    }
  }

  private stageTrack(pc: RTCPeerConnection, entry: TrackEntry): ManagedTrack | undefined {
    let transceiver: RTCRtpTransceiver;
    try {
      transceiver = pc.addTransceiver(entry.track, entry.init);
    } catch {
      return undefined;
    }
    if (entry.source === 'camera' || entry.source === 'screen') {
      preferVp8(transceiver);
    }
    const managed: ManagedTrack = {
      source: entry.source,
      track: entry.track,
      stream: entry.stream,
      transceiver,
      sender: transceiver.sender,
      mid: transceiver.mid ?? '',
    };
    this.attachEnded(managed);
    this.managed.set(entry.source, managed);
    return managed;
  }

  private rollbackStaged(entries: TrackEntry[]): void {
    for (const entry of entries) {
      const managed = this.managed.get(entry.source);
      if (managed === undefined || managed.track !== entry.track) {
        continue;
      }
      this.detachEnded(managed);
      this.managed.delete(entry.source);
      // The publication never succeeded: there is no BUNDLE/ICE transport to
      // preserve, so fully stop and remove the staged transceiver instead of
      // deactivating it and leaving an inactive m-line behind.
      if (managed.sender !== undefined) {
        try {
          this.pc?.removeTrack(managed.sender);
        } catch {
          // The sender may already be removed.
        }
      }
      this.stopTransceiver(managed);
    }
  }

  private stopTransceiver(managed: ManagedTrack): void {
    try {
      managed.transceiver?.stop?.();
    } catch {
      // A stopped transceiver is fine.
    }
  }

  /** Leaves a transceiver in the BUNDLE group without stopping it, so the ICE transport survives. */
  private async deactivateTransceiver(managed: ManagedTrack): Promise<void> {
    if (managed.sender !== undefined && typeof managed.sender.replaceTrack === 'function') {
      try {
        await managed.sender.replaceTrack(null);
      } catch {
        // A sender on a closed connection is fine.
      }
    }
    try {
      if (managed.transceiver !== undefined) managed.transceiver.direction = 'inactive';
    } catch {
      // A transceiver on a closed connection is fine.
    }
  }

  /** Publishes what is staged. During a reconnect it stays staged: restore() publishes it on the new session. */
  private async publishStaged(): Promise<MeetingActionResult> {
    if (this.isReconnecting()) return ok();
    const published = await this.negotiatePublish();
    return askedToRetry(published) && this.isReconnecting() ? ok() : published;
  }

  private async addTracks(entries: TrackEntry[]): Promise<MeetingActionResult> {
    const pc = this.ensurePeerConnection();
    if (pc === undefined) {
      return unsupportedCaptureResult(entries[0]?.source ?? 'camera');
    }
    const staged: ManagedTrack[] = [];
    for (const entry of entries) {
      const managed = this.stageTrack(pc, entry);
      if (managed === undefined) {
        this.rollbackStaged(entries);
        return failed('The capture track could not be added to the publish connection.');
      }
      staged.push(managed);
    }
    const published = await this.publishStaged();
    if (published.status !== 'ok') {
      this.rollbackStaged(entries);
      // The refused offer is still pending: a retry starts on a new connection.
      if (askedToRetry(published) && this.managed.size === 0) this.closeConnection();
      return published;
    }
    // The publication is already applied. A listener failure is reported
    // without turning a successful publish into a rejected action.
    detached(() => {
      for (const entry of entries) {
        if (entry.source === 'mic') this.context.onLocalAudioTrack(entry.track);
      }
    });
    detached(() => this.updateLocals());
    return published;
  }

  private async removeSources(sources: MeetingSource[]): Promise<MeetingActionResult> {
    const removed: ManagedTrack[] = [];
    for (const source of sources) {
      const managed = this.managed.get(source);
      if (managed !== undefined) {
        removed.push(managed);
      }
    }
    if (removed.length === 0) {
      return ok();
    }
    for (const managed of removed) {
      this.detachEnded(managed);
      this.managed.delete(managed.source);
      await this.deactivateTransceiver(managed);
      if (managed.stopped !== true) stopTrack(managed.track);
    }
    const removedSources = removed.map((managed) => managed.source);
    // Finish every local notification before negotiating the removal. In
    // particular, a throwing participants or localTracks listener must not
    // leave the service publication and the transceiver behind.
    detached(() => {
      if (removedSources.includes('mic')) this.context.onLocalAudioTrack(undefined);
    });
    detached(() => this.updateLocals());
    detached(() => this.patchForSources(removedSources));
    await this.reportOff(removedSources);
    // restore() publishes on a new connection, without what was removed here.
    if (this.isReconnecting()) return ok();
    const mids = removed.map((managed) => managed.mid).filter((mid) => mid !== '');
    return this.negotiateUnpublish(mids);
  }

  /** Tells the service what is off. A restore waits behind this step, so the step does not wait for the old connection. */
  private async reportOff(sources: MeetingSource[]): Promise<void> {
    const state: MeetingStateRequest = {};
    if (sources.includes('mic')) state.micMuted = true;
    if (sources.includes('camera')) state.cameraOff = true;
    if (Object.keys(state).length === 0) return;
    const reported = this.reportState(state);
    if (!this.isReconnecting()) await reported;
  }

  /** Brings the application's list in line with the managed tracks, and tells it when that changed the list. */
  private updateLocals(): void {
    const next = [...this.managed.values()].filter((managed) => managed.stopped !== true).map((managed) => (
      this.locals.find((local) => local.source === managed.source && local.track === managed.track) ?? localTrackOf(managed)
    ));
    if (next.length === this.locals.length && next.every((local) => this.locals.includes(local))) {
      return;
    }
    this.locals = Object.freeze(next);
    this.context.onLocalTracks(this.locals);
  }

  private patchForSources(sources: MeetingSource[]): void {
    const patch: MeetingLocalPatch = {};
    if (sources.includes('mic')) patch.micMuted = true;
    if (sources.includes('camera')) patch.cameraOff = true;
    if (sources.includes('screen') || sources.includes('screenAudio')) patch.sharingScreen = false;
    if (Object.keys(patch).length > 0) {
      this.context.onLocalPatch(patch);
    }
  }

  private async negotiateUnpublish(mids: string[]): Promise<MeetingActionResult> {
    const pc = this.pc;
    if (pc === undefined || mids.length === 0 || this.isClosed()) {
      return ok();
    }
    try {
      const offer = await pc.createOffer();
      this.requireLive(pc);
      await pc.setLocalDescription(offer);
      this.requireLive(pc);
      await this.gather(pc);
      this.requireLive(pc);
      const response = await this.context.signaling.unpublish({ sdp: negotiatedSdp(pc, offer), mids });
      this.requireLive(pc);
      if (typeof response.sdp === 'string' && response.sdp !== '') {
        await pc.setRemoteDescription({ type: 'answer', sdp: response.sdp });
        this.requireLive(pc);
      }
      return ok();
    } catch (error) {
      return this.isClosed() ? closedFailure() : failed('The meeting media could not be unpublished.', error);
    }
  }

  private async activateSource(
    outcome: CaptureOutcome,
    entries: TrackEntry[],
    failurePatch: MeetingLocalPatch,
    successPatch: MeetingLocalPatch,
    state?: MeetingStateRequest,
  ): Promise<MeetingActionResult> {
    if (!outcome.ok || outcome.stream === undefined || outcome.track === undefined) {
      detached(() => this.context.onLocalPatch(failurePatch));
      return outcome.result ?? failed('The capture returned no media.');
    }
    const added = await this.addTracks(entries);
    if (added.status !== 'ok') {
      if (askedToRetry(added)) return added;
      stopStream(outcome.stream);
      // A closed session has no participants left to tell.
      if (!this.isClosed()) detached(() => this.context.onLocalPatch(failurePatch));
      return added;
    }
    detached(() => this.context.onLocalPatch(successPatch));
    if (state !== undefined) {
      await this.reportState(state);
    }
    return ok();
  }

  private selectedDevice(source: StartSource): string | undefined {
    if (source === 'camera') return this.selectedCameraId;
    if (source === 'mic') return this.selectedMicrophoneId;
    return undefined;
  }

  private capture(source: StartSource, deviceId: string | undefined = this.selectedDevice(source)): Promise<CaptureOutcome> {
    if (source === 'mic') return this.captureAudio(deviceId);
    if (source === 'camera') return this.captureVideo(deviceId);
    return this.captureScreen();
  }

  /** Starts a source: the capture waits outside the queue, and only the step that applies it is queued. */
  private startSource(source: StartSource, unmute = false): Promise<MeetingActionResult> {
    const flight: StartFlight = { superseded: false, successor: undefined, mutes: this.muteRequests };
    return this.beginStart(source, flight, unmute);
  }

  private async beginStart(source: StartSource, flight: StartFlight, unmute: boolean): Promise<MeetingActionResult> {
    const settled = await this.run(() => this.prepareStart(source, flight, unmute));
    if (settled !== undefined) return settled;
    try {
      const outcome = await this.capture(source);
      let applied: AppliedStart['result'] = closedFailure();
      const result = await this.runPublish(async () => {
        // Ended by the browser before it was published, as its own "stop sharing" does.
        if (outcome.track?.readyState === 'ended') flight.superseded = true;
        ({ result: applied } = await this.applyStart(source, outcome, flight));
        return applied instanceof Promise ? ok() : applied;
      });
      if (!askedToRetry(result)) return applied;
      stopStream(outcome.stream);
      detached(() => this.patchForSources([source]));
      return result;
    } finally {
      this.releaseStart(source, flight);
    }
  }

  private releaseStart(source: StartSource, flight: StartFlight): void {
    this.starts.get(source)?.delete(flight);
  }

  /** On the queue: the result at once when the start needs no capture, otherwise nothing. */
  private async prepareStart(source: StartSource, flight: StartFlight, unmute: boolean): Promise<MeetingActionResult | undefined> {
    if (this.isClosed()) return closedFailure();
    if (source !== 'mic' && !this.videoAllowed()) return this.modeFailure(source);
    const active = this.managed.get(source);
    if (active !== undefined) return unmute ? this.unmuteMicrophone(active, flight) : ok();
    // The intent to be live is recorded in call order, so a mute that arrives
    // while the microphone is captured is the later word and the track is muted.
    if (unmute && flight.mutes === this.muteRequests) this.micMuted = false;
    this.trackStart(source, flight);
    return undefined;
  }

  private trackStart(source: StartSource, flight: StartFlight = { superseded: false, successor: undefined }): StartFlight {
    const flights = this.starts.get(source) ?? new Set<StartFlight>();
    flights.add(flight);
    this.starts.set(source, flights);
    return flight;
  }

  /** On the queue: re-checks what the wait may have changed, then publishes or stops the late stream. */
  private async applyStart(source: StartSource, outcome: CaptureOutcome, flight: StartFlight): Promise<AppliedStart> {
    if (this.isClosed()) return { result: this.discard(outcome, closedFailure()) };
    if (flight.successor !== undefined) return { result: this.discard(outcome, flight.successor) };
    if (flight.superseded && outcome.ok) return { result: this.discard(outcome, failed('The start was cancelled.')) };
    if (source === 'mic') return { result: await this.applyMicrophone(outcome) };
    if (this.managed.has(source)) return { result: this.discard(outcome, ok()) };
    if (this.videoDisallowed(outcome)) {
      detached(() => this.context.onLocalPatch(source === 'camera' ? { cameraOff: true } : { sharingScreen: false }));
      return { result: this.discard(outcome, this.modeFailure(source)) };
    }
    return { result: await this.publishVideo(source, outcome) };
  }

  private videoDisallowed(outcome: CaptureOutcome): boolean {
    return outcome.ok && outcome.stream !== undefined && !this.videoAllowed();
  }

  private discard(outcome: CaptureOutcome, result: MeetingActionResult | Promise<MeetingActionResult>): MeetingActionResult | Promise<MeetingActionResult> {
    stopStream(outcome.stream);
    return result;
  }

  private modeFailure(source: 'camera' | 'screen'): MeetingActionResult {
    return failed(source === 'camera'
      ? 'Video is unavailable while the meeting is in audio-only mode.'
      : 'Screen sharing is unavailable while the meeting is in audio-only mode.');
  }

  private publishVideo(source: 'camera' | 'screen', outcome: CaptureOutcome): Promise<MeetingActionResult> {
    if (source === 'screen') {
      return this.activateSource(outcome, this.screenEntries(outcome), { sharingScreen: false }, { sharingScreen: true });
    }
    const entries = outcome.ok && outcome.stream !== undefined && outcome.track !== undefined
      ? [{ source: 'camera' as const, track: outcome.track, stream: outcome.stream, init: transceiverInit(this.policy, 'camera', outcome.stream) }]
      : [];
    return this.activateSource(outcome, entries, { cameraOff: true }, { cameraOff: false }, { cameraOff: false });
  }

  private async applyMicrophone(outcome: CaptureOutcome): Promise<MeetingActionResult> {
    if (this.managed.has('mic')) return this.discard(outcome, ok());
    const entries = outcome.ok && outcome.stream !== undefined && outcome.track !== undefined
      ? [{ source: 'mic' as const, track: outcome.track, stream: outcome.stream, init: transceiverInit(this.policy, 'mic', outcome.stream) }]
      : [];
    // A mute that arrived while the microphone was captured applies to the new track.
    const muted = this.micMuted;
    if (outcome.track !== undefined) outcome.track.enabled = !muted;
    return this.activateSource(outcome, entries, { micMuted: true }, { micMuted: muted }, { micMuted: muted });
  }

  /** A stop or a forced removal: a start still waiting on the user must not bring the source back. */
  private supersede(source: StartSource): void {
    for (const flight of this.starts.get(source) ?? []) flight.superseded = true;
    this.endRetryWaits();
  }

  setMicrophoneEnabled(enabled: boolean): Promise<MeetingActionResult> {
    if (!enabled) {
      this.muteAtOnce();
      return this.run(async () => {
        if (this.isClosed()) return closedFailure();
        return this.muteMicrophone();
      });
    }
    return this.startSource('mic', true);
  }

  /** Nothing more is recorded from here on, whatever step the queue is on. The queued step tells the service. */
  private muteAtOnce(): void {
    if (this.isClosed()) return;
    this.muteRequests++;
    this.micMuted = true;
    const mic = this.managed.get('mic');
    if (mic !== undefined) mic.track.enabled = false;
  }

  /**
   * Ends the capture of these sources at once, whatever step the queue is on,
   * and keeps a restore from publishing them. Returns whether there was one:
   * a restore may have dropped it by the time the queued step looks for it.
   */
  private stopAtOnce(sources: MeetingSource[]): boolean {
    let found = false;
    for (const source of sources) {
      const managed = this.managed.get(source);
      if (managed === undefined || managed.stopped === true) continue;
      found = true;
      managed.stopped = true;
      this.detachEnded(managed);
      stopTrack(managed.track);
    }
    if (found) detached(() => this.updateLocals());
    return found;
  }

  private async muteMicrophone(): Promise<MeetingActionResult> {
    const managed = this.managed.get('mic');
    this.micMuted = true;
    if (managed !== undefined) {
      managed.track.enabled = false;
    }
    detached(() => this.context.onLocalPatch({ micMuted: true }));
    await this.reportOff(['mic']);
    return ok();
  }

  private async unmuteMicrophone(managed: ManagedTrack, flight: StartFlight): Promise<MeetingActionResult> {
    if (managed.closed === true) {
      const published = await this.republishMicrophone(managed);
      if (published.status !== 'ok') return published;
    }
    if (flight.mutes !== this.muteRequests) return ok();
    managed.track.enabled = true;
    this.micMuted = false;
    detached(() => this.context.onLocalPatch({ micMuted: false }));
    await this.reportState({ micMuted: false });
    return ok();
  }

  /** On the queue: publishes a kept microphone the service had closed. It stays muted when that fails. */
  private async republishMicrophone(kept: ManagedTrack): Promise<MeetingActionResult> {
    this.detachEnded(kept);
    const mutes = this.forcedMicrophoneMutes;
    const published = await this.addTracks([{
      source: 'mic', track: kept.track, stream: kept.stream,
      init: transceiverInit(this.policy, 'mic', kept.stream),
    }]);
    if (published.status !== 'ok') {
      if (!this.isClosed()) {
        this.attachEnded(kept);
        this.managed.set('mic', kept);
      }
      return published;
    }
    if (mutes !== this.forcedMicrophoneMutes) return failed('The microphone was muted by a host.');
    return published;
  }

  /**
   * On the queue: a host's mute closed the microphone's publication. The capture
   * is kept, muted, so an unmute asks for no permission again. Only the
   * publication the mute was about is given up, not one made since.
   */
  private async closeMicrophonePublication(mic: ManagedTrack): Promise<void> {
    if (this.isClosed() || this.managed.get('mic') !== mic) return;
    await this.deactivateTransceiver(mic);
    mic.closed = true;
    mic.transceiver = undefined;
    mic.sender = undefined;
    mic.mid = '';
    // An unmute that was already waiting on the queue ran before this step.
    mic.track.enabled = false;
    this.micMuted = true;
    detached(() => this.context.onLocalPatch({ micMuted: true }));
  }

  startVideo(): Promise<MeetingActionResult> {
    return this.startSource('camera');
  }

  stopVideo(): Promise<MeetingActionResult> {
    return this.stopSource('camera', ['camera']);
  }

  private stopSource(source: 'camera' | 'screen', sources: MeetingSource[]): Promise<MeetingActionResult> {
    this.supersede(source);
    const stopped = !this.isClosed() && this.stopAtOnce(sources);
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      this.supersede(source);
      if (stopped && !this.managed.has(source)) {
        // A restore that ran meanwhile has already left it out.
        detached(() => this.patchForSources(sources));
        await this.reportOff([source]);
      }
      return this.removeSources(sources);
    });
  }

  startScreenShare(): Promise<MeetingActionResult> {
    return this.startSource('screen');
  }

  private screenEntries(outcome: CaptureOutcome): TrackEntry[] {
    if (!outcome.ok || outcome.stream === undefined || outcome.track === undefined) {
      return [];
    }
    const entries: TrackEntry[] = [{
      source: 'screen', track: outcome.track, stream: outcome.stream,
      init: transceiverInit(this.policy, 'screen', outcome.stream),
    }];
    const audio = firstTrack(outcome.stream, 'audio');
    if (audio !== undefined) {
      entries.push({
        source: 'screenAudio', track: audio, stream: outcome.stream,
        init: transceiverInit(this.policy, 'screenAudio', outcome.stream),
      });
    }
    return entries;
  }

  stopScreenShare(): Promise<MeetingActionResult> {
    return this.stopSource('screen', ['screen', 'screenAudio']);
  }

  private validateDeviceId(deviceId: string): MeetingActionResult | undefined {
    if (typeof deviceId !== 'string' || deviceId.trim() === '') {
      return failed('A device id is required.');
    }
    return undefined;
  }

  private rememberDevice(source: ReplaceSource, deviceId: string): void {
    if (source === 'camera') this.selectedCameraId = deviceId;
    else this.selectedMicrophoneId = deviceId;
  }

  /** On the queue: applies a device capture taken while the queue kept serving other steps. */
  private async replaceTrack(
    source: ReplaceSource,
    outcome: CaptureOutcome,
    deviceId: string,
    generation: number,
  ): Promise<MeetingActionResult> {
    if (this.isClosed()) {
      stopStream(outcome.stream);
      return closedFailure();
    }
    const current = this.managed.get(source);
    if (current === undefined || current.stopped === true) {
      // The source was removed while the device was captured: keep the choice for its next start.
      this.rememberDevice(source, deviceId);
      stopStream(outcome.stream);
      return ok();
    }
    if (generation !== this.selectionGeneration.get(source)) {
      // A newer selection was requested while this capture was pending; its result is the one that counts.
      stopStream(outcome.stream);
      return ok();
    }
    return this.applyReplacement(current, source, outcome, deviceId);
  }

  private async applyReplacement(
    current: ManagedTrack,
    source: 'camera' | 'mic',
    outcome: CaptureOutcome,
    deviceId: string,
  ): Promise<MeetingActionResult> {
    if (!outcome.ok || outcome.stream === undefined || outcome.track === undefined) {
      return outcome.result ?? failed('The selected device returned no track.');
    }
    if (current.closed === true) {
      // Nothing is sent until the microphone is published again: the kept capture is replaced.
      this.commitReplacement(current, outcome, deviceId);
      return ok();
    }
    const sender = current.sender;
    if (sender === undefined || typeof sender.replaceTrack !== 'function') {
      stopStream(outcome.stream);
      return unsupportedCaptureResult(source);
    }
    try {
      await sender.replaceTrack(outcome.track);
    } catch (error) {
      stopStream(outcome.stream);
      return failed('The selected device could not replace the active track.', error);
    }
    return this.finishReplacement(current, source, outcome, deviceId);
  }

  /** The close or a stop may have ended the track it knew meanwhile: this one came too late for it. */
  private finishReplacement(
    current: ManagedTrack,
    source: ReplaceSource,
    outcome: CaptureOutcome,
    deviceId: string,
  ): MeetingActionResult {
    if (this.isClosed() || current.stopped === true) {
      this.rememberDevice(source, deviceId);
      stopStream(outcome.stream);
      return this.isClosed() ? closedFailure() : ok();
    }
    this.commitReplacement(current, outcome, deviceId);
    return ok();
  }

  private commitReplacement(current: ManagedTrack, outcome: CaptureOutcome, deviceId: string): void {
    const oldTrack = current.track;
    const oldStream = current.stream;
    this.detachEnded(current);
    current.track = outcome.track ?? oldTrack;
    current.stream = outcome.stream ?? oldStream;
    if (current.source === 'mic') {
      current.track.enabled = !this.micMuted;
      this.selectedMicrophoneId = deviceId;
      detached(() => this.context.onLocalAudioTrack(current.track));
    } else {
      this.selectedCameraId = deviceId;
    }
    this.attachEnded(current);
    stopTrack(oldTrack);
    if (oldStream !== current.stream) {
      for (const track of oldStream.getTracks()) {
        if (track !== oldTrack) stopTrack(track);
      }
    }
    detached(() => this.updateLocals());
  }

  selectCamera(deviceId: string): Promise<MeetingActionResult> {
    return this.selectSource('camera', deviceId);
  }

  selectMicrophone(deviceId: string): Promise<MeetingActionResult> {
    return this.selectSource('mic', deviceId);
  }

  /** Remembers the choice, replaces the active track or starts a source that is not active. */
  private async selectSource(source: ReplaceSource, deviceId: string, startIfNeeded = false): Promise<MeetingActionResult> {
    const { plan } = await this.run(async () => ({ plan: this.prepareSelection(source, deviceId, startIfNeeded) }));
    if (typeof plan !== 'number') return plan;
    const outcome = await this.capture(source, deviceId);
    return this.run(() => this.replaceTrack(source, outcome, deviceId, plan));
  }

  /** On the queue: a generation to capture and replace with, or the selection's result at once. */
  private prepareSelection(
    source: ReplaceSource,
    deviceId: string,
    startIfNeeded: boolean,
  ): number | MeetingActionResult | Promise<MeetingActionResult> {
    if (this.isClosed()) return closedFailure();
    const invalid = this.validateDeviceId(deviceId);
    if (invalid !== undefined) return invalid;
    if (this.managed.has(source)) {
      const generation = (this.selectionGeneration.get(source) ?? 0) + 1;
      this.selectionGeneration.set(source, generation);
      return generation;
    }
    this.rememberDevice(source, deviceId);
    const waiting = [...(this.starts.get(source) ?? [])].filter((flight) => !flight.superseded);
    if (waiting.length > 0) {
      // The start was capturing the previous choice: its late stream is stopped
      // and the chosen device is started instead, and the start reports that result.
      const restart = this.selectSource(source, deviceId, true);
      for (const flight of waiting) {
        flight.superseded = true;
        flight.successor = restart;
      }
      this.endRetryWaits();
      return restart;
    }
    return startIfNeeded ? this.startSource(source) : ok();
  }

  getLocalAudioTrack(): MediaStreamTrack | undefined {
    return this.managed.get('mic')?.track;
  }

  getLocalTracks(): readonly MeetingLocalTrack[] {
    return this.locals;
  }

  adopt(preview: MeetingPreview): Promise<MeetingActionResult> {
    // If createPublisher queued automatic capture in this same turn, adopt
    // takes its place rather than letting that capture race the preview.
    this.adoptRequested = true;
    return this.adoptPreview(preview);
  }

  /** createPublisher's automatic-capture microtask yields to an adopt() from the same turn. */
  consumeAdoptRequest(): boolean {
    const requested = this.adoptRequested;
    this.adoptRequested = false;
    return requested;
  }

  private collectAdoptEntries(preview: MeetingPreview): TrackEntry[] {
    const entries: TrackEntry[] = [];
    if (!this.managed.has('mic')) {
      const microphone = adoptPreviewTrack(preview, 'mic');
      if (microphone !== undefined) {
        if (microphone.deviceId !== undefined) this.selectedMicrophoneId = microphone.deviceId;
        entries.push({
          source: 'mic', track: microphone.track, stream: microphone.stream,
          init: transceiverInit(this.policy, 'mic', microphone.stream),
        });
      }
    }
    if (this.videoAllowed() && !this.managed.has('camera')) {
      const camera = adoptPreviewTrack(preview, 'camera');
      if (camera !== undefined) {
        if (camera.deviceId !== undefined) this.selectedCameraId = camera.deviceId;
        void applyCameraPolicy(camera.track, this.policy);
        entries.push({
          source: 'camera', track: camera.track, stream: camera.stream,
          init: transceiverInit(this.policy, 'camera', camera.stream),
        });
      }
    }
    return entries;
  }

  /** Whether a source of an adoption is still to be started, after a wait that may have changed that. */
  private adoptionStands(source: MeetingSource, flights: ReadonlyMap<MeetingSource, StartFlight>): boolean {
    return !this.isClosed() && flights.get(source)?.superseded !== true && !this.managed.has(source) &&
      (source === 'mic' || this.videoAllowed());
  }

  private async publishAdopted(
    collected: TrackEntry[],
    flights: ReadonlyMap<MeetingSource, StartFlight>,
  ): Promise<MeetingActionResult> {
    const entries = collected.filter((entry) => {
      const stands = this.adoptionStands(entry.source, flights) && entry.track.readyState !== 'ended';
      if (!stands) stopStream(entry.stream);
      else if (entry.source === 'mic') entry.track.enabled = !this.micMuted;
      return stands;
    });
    if (this.isClosed()) return closedFailure();
    if (entries.length === 0) return ok();
    const added = await this.addTracks(entries);
    if (added.status !== 'ok') {
      if (!askedToRetry(added)) stopEntries(entries);
      return added;
    }
    const patch: MeetingLocalPatch = {};
    if (entries.some((entry) => entry.source === 'mic')) patch.micMuted = this.micMuted;
    if (entries.some((entry) => entry.source === 'camera')) patch.cameraOff = false;
    if (Object.keys(patch).length > 0) {
      detached(() => this.context.onLocalPatch(patch));
      const state: MeetingStateRequest = {};
      if (patch.micMuted !== undefined) state.micMuted = patch.micMuted;
      if (patch.cameraOff !== undefined) state.cameraOff = patch.cameraOff;
      await this.reportState(state);
    }
    return ok();
  }

  private async adoptPreview(preview: MeetingPreview): Promise<MeetingActionResult> {
    let entries: TrackEntry[] | undefined;
    // A stop or a device choice made while the publish waits to be retried
    // finds the adopted tracks as starts that have not settled.
    const flights = new Map<StartSource, StartFlight>();
    const adopted = await this.runPublish(async () => {
      if (entries === undefined) {
        if (this.isClosed()) return closedFailure();
        entries = this.collectAdoptEntries(preview);
        for (const { source } of entries) flights.set(source as StartSource, this.trackStart(source as StartSource));
      }
      return this.publishAdopted(entries, flights);
    });
    for (const [source, flight] of flights) this.releaseStart(source, flight);
    if (askedToRetry(adopted)) stopEntries(entries ?? []);
    if (adopted.status !== 'ok') return adopted;
    // A source the preview did not carry is started like any other: its capture
    // waits outside the queue, so nothing else waits on the user with it. These
    // fallback captures are automatic, so their results are not adoption errors;
    // only a failure to publish the preview's own tracks is returned above.
    // A source stopped while its adoption waited stays stopped.
    if (this.context.audio && this.adoptionStands('mic', flights)) {
      await this.startSource('mic').catch(reportUncaught);
    }
    if (this.context.video && this.adoptionStands('camera', flights)) {
      await this.startSource('camera').catch(reportUncaught);
    }
    return adopted;
  }

  restore(): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      this.reopened = false;
      const active = [...this.managed.values()].filter((managed) => managed.stopped !== true).map((managed) => ({
        source: managed.source, track: managed.track, stream: managed.stream,
      }));
      for (const managed of this.managed.values()) {
        this.detachEnded(managed);
        this.stopTransceiver(managed);
      }
      this.managed.clear();
      this.closeConnection();
      if (active.length === 0) return ok();
      const pc = this.ensurePeerConnection();
      if (pc === undefined) {
        this.keepTracksOnly(active);
        return unsupportedCaptureResult(active[0]!.source);
      }
      const entries: TrackEntry[] = active.map((item) => ({
        source: item.source, track: item.track, stream: item.stream,
        init: transceiverInit(this.policy, item.source, item.stream),
      }));
      const staged = entries.every((entry) => this.stageTrack(pc, entry) !== undefined);
      if (!staged) {
        this.clearManagedTracks();
        this.keepTracksOnly(active);
        return failed('The active tracks could not be added to the new publish connection.');
      }
      const restored = await this.negotiatePublish();
      // The new session's snapshot was taken before the share was published again.
      if (restored.status === 'ok' && this.managed.has('screen')) {
        detached(() => this.context.onLocalPatch({ sharingScreen: true }));
      }
      return restored;
    });
  }

  private closeConnection(): void {
    this.link?.stop();
    this.link = undefined;
    const pc = this.pc;
    this.pc = undefined;
    try {
      pc?.close();
    } catch {
      // A closed connection is fine.
    }
  }

  private keepTracksOnly(active: Array<{ source: MeetingSource; track: MediaStreamTrack; stream: MediaStream }>): void {
    for (const item of active) {
      this.managed.set(item.source, {
        source: item.source, track: item.track, stream: item.stream, mid: '',
      });
    }
  }

  private clearManagedTracks(): void {
    for (const managed of this.managed.values()) {
      this.detachEnded(managed);
      this.stopTransceiver(managed);
    }
    this.managed.clear();
  }

  /** The session was opened again: restore() follows, and a publish that waits to be retried is staged for it. */
  onPolicy(policy: MeetingPolicy): void {
    this.policy = policy;
    this.reopened = true;
    this.onMode(policy.budgetMode);
    this.endRetryWaits();
  }

  onMode(mode: MeetingBudgetMode): void {
    this.mode = mode;
    if (mode === 'normal' || this.destroyed) {
      return;
    }
    void this.run(async () => {
      if (this.isClosed()) return ok();
      this.endRetryWaits();
      return this.removeSources(['camera', 'screen', 'screenAudio']);
    });
  }

  onMuted(event: MeetingMutedEvent): void {
    if (event.participantId !== this.context.participantId || this.destroyed) {
      return;
    }
    if (event.mic === true) {
      const mic = this.managed.get('mic');
      this.forcedMicrophoneMutes++;
      this.micMuted = true;
      detached(() => this.context.onLocalPatch({ micMuted: true }));
      if (mic !== undefined) {
        mic.track.enabled = false;
        void this.run(async () => this.closeMicrophonePublication(mic));
      }
    }
    if (event.camera === true || event.screen === true) {
      this.forceRemoveVideo(event.camera === true, event.screen === true);
    }
  }

  /** Removes the forced sources; a start still waiting on the user must not bring them back. */
  private forceRemoveVideo(camera: boolean, screen: boolean): void {
    const sources: MeetingSource[] = [];
    if (camera) sources.push('camera');
    if (screen) sources.push('screen', 'screenAudio');
    void this.run(async () => {
      if (this.isClosed()) return ok();
      if (camera) this.supersede('camera');
      if (screen) this.supersede('screen');
      return this.removeSources(sources);
    });
  }

  onTerminal(reason: 'left' | 'removed' | 'ended' | 'destroyed'): void {
    void reason;
    this.shutdown();
  }

  destroy(): void {
    this.shutdown();
  }

  private shutdown(): void {
    this.destroyed = true;
    // A closed connection never reports gathering complete: end its wait now, not at the limit.
    this.cancelGathering?.();
    const hadMic = this.managed.has('mic');
    for (const managed of [...this.managed.values()]) {
      this.detachEnded(managed);
      stopTrack(managed.track);
      this.stopTransceiver(managed);
    }
    this.managed.clear();
    if (hadMic) detached(() => this.context.onLocalAudioTrack(undefined));
    this.closeConnection();
    this.endRetryWaits();
    // Last: what a listener throws must not keep the connection open.
    detached(() => this.updateLocals());
  }
}

/** Builds the publisher used by a meeting session. */
export function createPublisher(context: MeetingPublishContext): MeetingPublisher {
  const publisher = new BrowserMeetingPublisher(context);
  if (context.audio || context.video) {
    queueMicrotask(() => {
      if (publisher.consumeAdoptRequest()) return;
      if (context.audio) void publisher.setMicrophoneEnabled(true);
      if (context.video) void publisher.startVideo();
    });
  }
  return publisher;
}
