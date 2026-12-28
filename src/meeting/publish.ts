// The publishing implementation of a meeting session: microphone, simulcast
// camera and screen share (with optional screen audio) captured on a user
// action and published through the session's publish connection, within the
// policy the server supplies.

import {
  cameraConstraints,
  classifyCaptureResult,
  meetingMediaDevices,
  microphoneConstraints,
  screenConstraints,
  unsupportedCaptureResult,
} from './devices.js';
import { adoptPreviewTrack } from './preview.js';
import {
  MeetingState,
  type MeetingActionResult,
  type MeetingBudgetMode,
  type MeetingIceServer,
  type MeetingLocalPatch,
  type MeetingLocalSnapshot,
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
  transceiver?: RTCRtpTransceiver;
  sender?: RTCRtpSender;
  mid: string;
  trackId?: string;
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

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete' || typeof pc.addEventListener !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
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
    check();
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
  private pc: RTCPeerConnection | undefined;
  private destroyed = false;
  private micMuted = false;
  private selectedCameraId: string | undefined;
  private selectedMicrophoneId: string | undefined;
  private adoptRequested = false;
  private chain: Promise<void> = Promise.resolve();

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

  private refreshMids(): boolean {
    let complete = true;
    for (const managed of this.managed.values()) {
      const mid = managed.transceiver?.mid ?? managed.mid;
      if (mid === undefined || mid === null || mid === '') {
        complete = false;
      } else {
        managed.mid = mid;
      }
    }
    return complete;
  }

  private async negotiatePublish(): Promise<MeetingActionResult> {
    const pc = this.pc;
    if (pc === undefined) {
      return failed('The publish connection is not available.');
    }
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (!this.refreshMids()) {
        return failed('The publish offer has no media identifier for one of its tracks.');
      }
      await waitForIceGathering(pc);
      const sdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
      const tracks = [...this.managed.values()].map((managed) => ({ mid: managed.mid, source: managed.source }));
      const response = await this.context.signaling.publish({ sdp, tracks });
      await pc.setRemoteDescription({ type: 'answer', sdp: response.sdp });
      this.applyPublishedTracks(response);
      return ok();
    } catch (error) {
      return failed('The meeting media could not be published.', error);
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
    const published = await this.negotiatePublish();
    if (published.status !== 'ok') {
      this.rollbackStaged(entries);
      return published;
    }
    for (const entry of entries) {
      if (entry.source === 'mic') this.context.onLocalAudioTrack(entry.track);
    }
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
      stopTrack(managed.track);
      if (managed.sender !== undefined) {
        try {
          this.pc?.removeTrack(managed.sender);
        } catch {
          // The sender may already be removed.
        }
      }
    }
    const removedSources = removed.map((managed) => managed.source);
    if (removedSources.includes('mic')) this.context.onLocalAudioTrack(undefined);
    this.patchForSources(removedSources);
    const mids = removed.map((managed) => managed.mid).filter((mid) => mid !== '');
    const result = await this.negotiateUnpublish(mids);
    for (const managed of removed) {
      this.stopTransceiver(managed);
    }
    return result;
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
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc);
      const response = await this.context.signaling.unpublish({
        sdp: pc.localDescription?.sdp ?? offer.sdp ?? '',
        mids,
      });
      if (typeof response.sdp === 'string' && response.sdp !== '') {
        await pc.setRemoteDescription({ type: 'answer', sdp: response.sdp });
      }
      return ok();
    } catch (error) {
      return failed('The meeting media could not be unpublished.', error);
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
      this.context.onLocalPatch(failurePatch);
      return outcome.result ?? failed('The capture returned no media.');
    }
    if (this.isClosed()) {
      stopStream(outcome.stream);
      return closedFailure();
    }
    const added = await this.addTracks(entries);
    if (added.status !== 'ok') {
      stopStream(outcome.stream);
      this.context.onLocalPatch(failurePatch);
      return added;
    }
    this.context.onLocalPatch(successPatch);
    if (state !== undefined) {
      await this.reportState(state);
    }
    return ok();
  }

  setMicrophoneEnabled(enabled: boolean): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      if (!enabled) return this.muteMicrophone();
      return this.startOrUnmuteMicrophone();
    });
  }

  private async muteMicrophone(): Promise<MeetingActionResult> {
    const managed = this.managed.get('mic');
    this.micMuted = true;
    if (managed !== undefined) {
      managed.track.enabled = false;
    }
    this.context.onLocalPatch({ micMuted: true });
    await this.reportState({ micMuted: true });
    return ok();
  }

  private async startOrUnmuteMicrophone(): Promise<MeetingActionResult> {
    const existing = this.managed.get('mic');
    if (existing !== undefined) {
      existing.track.enabled = true;
      this.micMuted = false;
      this.context.onLocalPatch({ micMuted: false });
      await this.reportState({ micMuted: false });
      return ok();
    }
    const outcome = await this.captureAudio(this.selectedMicrophoneId);
    const entries: TrackEntry[] = outcome.ok && outcome.stream !== undefined && outcome.track !== undefined
      ? [{ source: 'mic', track: outcome.track, stream: outcome.stream, init: transceiverInit(this.policy, 'mic', outcome.stream) }]
      : [];
    const result = await this.activateSource(outcome, entries, { micMuted: true }, { micMuted: false }, { micMuted: false });
    if (result.status === 'ok') {
      this.micMuted = false;
    }
    return result;
  }

  startVideo(): Promise<MeetingActionResult> {
    return this.run(() => this.startVideoUnlocked());
  }

  private async startVideoUnlocked(): Promise<MeetingActionResult> {
    if (this.isClosed()) return closedFailure();
    if (!this.videoAllowed()) {
      return failed('Video is unavailable while the meeting is in audio-only mode.');
    }
    if (this.managed.has('camera')) return ok();
    const outcome = await this.captureVideo(this.selectedCameraId);
    if (outcome.ok && outcome.stream !== undefined && !this.videoAllowed()) {
      stopStream(outcome.stream);
      this.context.onLocalPatch({ cameraOff: true });
      return failed('Video is unavailable while the meeting is in audio-only mode.');
    }
    const entries = outcome.ok && outcome.stream !== undefined && outcome.track !== undefined
      ? [{ source: 'camera' as const, track: outcome.track, stream: outcome.stream, init: transceiverInit(this.policy, 'camera', outcome.stream) }]
      : [];
    return this.activateSource(outcome, entries, { cameraOff: true }, { cameraOff: false }, { cameraOff: false });
  }

  stopVideo(): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      return this.removeSources(['camera']);
    });
  }

  startScreenShare(): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      if (!this.videoAllowed()) {
        return failed('Screen sharing is unavailable while the meeting is in audio-only mode.');
      }
      if (this.managed.has('screen')) return ok();
      const outcome = await this.captureScreen();
      if (outcome.ok && outcome.stream !== undefined && !this.videoAllowed()) {
        stopStream(outcome.stream);
        this.context.onLocalPatch({ sharingScreen: false });
        return failed('Screen sharing is unavailable while the meeting is in audio-only mode.');
      }
      return this.activateSource(outcome, this.screenEntries(outcome), { sharingScreen: false }, { sharingScreen: true });
    });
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
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      return this.removeSources(['screen', 'screenAudio']);
    });
  }

  private validateDeviceId(deviceId: string): MeetingActionResult | undefined {
    if (typeof deviceId !== 'string' || deviceId.trim() === '') {
      return failed('A device id is required.');
    }
    return undefined;
  }

  private async replaceTrack(
    source: 'camera' | 'mic',
    outcome: CaptureOutcome,
    deviceId: string,
  ): Promise<MeetingActionResult> {
    if (this.isClosed()) {
      stopStream(outcome.stream);
      return closedFailure();
    }
    const current = this.managed.get(source);
    if (current === undefined) {
      if (source === 'camera') this.selectedCameraId = deviceId;
      else this.selectedMicrophoneId = deviceId;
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
    if (this.isClosed()) {
      stopStream(outcome.stream);
      return closedFailure();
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
      this.context.onLocalAudioTrack(current.track);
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
  }

  selectCamera(deviceId: string): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      const invalid = this.validateDeviceId(deviceId);
      if (invalid !== undefined) return invalid;
      if (!this.managed.has('camera')) {
        this.selectedCameraId = deviceId;
        return ok();
      }
      const outcome = await this.captureVideo(deviceId);
      return this.replaceTrack('camera', outcome, deviceId);
    });
  }

  selectMicrophone(deviceId: string): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      const invalid = this.validateDeviceId(deviceId);
      if (invalid !== undefined) return invalid;
      if (!this.managed.has('mic')) {
        this.selectedMicrophoneId = deviceId;
        return ok();
      }
      const outcome = await this.captureAudio(deviceId);
      return this.replaceTrack('mic', outcome, deviceId);
    });
  }

  getLocalAudioTrack(): MediaStreamTrack | undefined {
    return this.managed.get('mic')?.track;
  }

  adopt(preview: MeetingPreview): Promise<MeetingActionResult> {
    // If createPublisher queued automatic capture in this same turn, adopt
    // takes its place rather than letting that capture race the preview.
    this.adoptRequested = true;
    return this.run(() => this.adoptUnlocked(preview));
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
        microphone.track.enabled = !this.micMuted;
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
        entries.push({
          source: 'camera', track: camera.track, stream: camera.stream,
          init: transceiverInit(this.policy, 'camera', camera.stream),
        });
      }
    }
    return entries;
  }

  private async publishAdopted(entries: TrackEntry[]): Promise<MeetingActionResult> {
    if (entries.length === 0) return ok();
    const added = await this.addTracks(entries);
    if (added.status !== 'ok') {
      for (const entry of entries) stopStream(entry.stream);
      return added;
    }
    const patch: MeetingLocalPatch = {};
    if (entries.some((entry) => entry.source === 'mic')) patch.micMuted = this.micMuted;
    if (entries.some((entry) => entry.source === 'camera')) patch.cameraOff = false;
    if (Object.keys(patch).length > 0) this.context.onLocalPatch(patch);
    return ok();
  }

  private async adoptUnlocked(preview: MeetingPreview): Promise<MeetingActionResult> {
    if (this.isClosed()) return closedFailure();
    const result = await this.publishAdopted(this.collectAdoptEntries(preview));
    if (result.status !== 'ok') return result;
    if (!this.managed.has('mic') && this.context.audio) {
      const microphone = await this.startOrUnmuteMicrophone();
      if (microphone.status !== 'ok') return microphone;
    }
    if (!this.managed.has('camera') && this.context.video && this.videoAllowed()) {
      const camera = await this.startVideoUnlocked();
      if (camera.status !== 'ok') return camera;
    }
    return result;
  }

  restore(): Promise<MeetingActionResult> {
    return this.run(async () => {
      if (this.isClosed()) return closedFailure();
      const active = [...this.managed.values()].map((managed) => ({
        source: managed.source, track: managed.track, stream: managed.stream,
      }));
      for (const managed of this.managed.values()) {
        this.detachEnded(managed);
        this.stopTransceiver(managed);
      }
      this.managed.clear();
      const oldPc = this.pc;
      this.pc = undefined;
      try {
        oldPc?.close();
      } catch {
        // A closed connection is fine.
      }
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
      return this.negotiatePublish();
    });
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

  onPolicy(policy: MeetingPolicy): void {
    this.policy = policy;
    this.onMode(policy.budgetMode);
  }

  onMode(mode: MeetingBudgetMode): void {
    this.mode = mode;
    if (mode === 'normal' || this.destroyed) {
      return;
    }
    void this.run(async () => {
      if (this.isClosed()) return ok();
      return this.removeSources(['camera', 'screen', 'screenAudio']);
    });
  }

  onMuted(event: MeetingMutedEvent): void {
    if (event.participantId !== this.context.participantId || this.destroyed) {
      return;
    }
    if (event.mic === true) {
      const mic = this.managed.get('mic');
      if (mic !== undefined) mic.track.enabled = false;
      this.micMuted = true;
      this.context.onLocalPatch({ micMuted: true });
    }
    if (event.camera === true || event.screen === true) {
      const sources: MeetingSource[] = [];
      if (event.camera === true) sources.push('camera');
      if (event.screen === true) sources.push('screen', 'screenAudio');
      void this.run(async () => {
        if (this.isClosed()) return ok();
        return this.removeSources(sources);
      });
    }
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
    const hadMic = this.managed.has('mic');
    for (const managed of [...this.managed.values()]) {
      this.detachEnded(managed);
      stopTrack(managed.track);
      this.stopTransceiver(managed);
    }
    this.managed.clear();
    if (hadMic) this.context.onLocalAudioTrack(undefined);
    try {
      this.pc?.close();
    } catch {
      // A closed connection is fine.
    }
    this.pc = undefined;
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
