// Meeting media: camera selection, opt-in camera video, and the capability
// report for screen sharing and meeting handoff. It is what `device.meeting` is.
//
// Calls start audio-only. Starting video acquires one camera track, gives it
// to the call transport for a SIP re-INVITE, and keeps the audio stream
// untouched. A capture or negotiation failure stops every acquired track and
// leaves the audio call alone. Stopping video, ending the call, or destroying
// the device releases every camera track this object owns.
//
// Camera device selection is browser-side and does not need the transport. It
// enumerates the video inputs, verifies the chosen camera with a short capture
// whose tracks are stopped at once, and keeps no camera open between calls.

import { callTransport } from '../call.js';
import type { Call } from '../call.js';
import { PublicEmitter, detached } from '../emitter.js';
import { InvalidArgumentError, InvalidStateError } from '../errors.js';
import type { TransportCall } from '../transport.js';
import type { MediaRuntime } from './runtime.js';

/** Whether a meeting media control can be used on this device and browser. */
export type MeetingMediaStatus = 'supported' | 'unsupported';

/**
 * The capability report for one control: `supported`, or `unsupported` with
 * the reason the control cannot be used.
 */
export interface MeetingCapability {
  status: MeetingMediaStatus;
  reason?: string;
}

/**
 * What the device and browser support for meeting media. Camera video needs
 * both browser capture and a transport that can renegotiate a call; camera
 * selection is browser-side. Screen sharing and meeting handoff have no
 * transport interface.
 */
export interface MeetingCapabilities {
  /** Selecting a camera for a local capture; does not send video in a call. */
  cameraSelection: MeetingCapability;
  /** Sending camera video in a call. */
  video: MeetingCapability;
  /** Sending a screen share in a call. */
  screenShare: MeetingCapability;
  /** Handing a call off to a meeting service. */
  meetingHandoff: MeetingCapability;
}

/** The result of a meeting media control. */
export type MeetingResultStatus = MeetingMediaStatus | 'denied' | 'failed';

/**
 * What a meeting media control did. `supported` means the control completed.
 * `unsupported` means it did nothing because the platform or browser cannot
 * do it, with the reason; `denied` and `failed` are a supported control that
 * the user, browser or device refused or could not complete.
 */
export interface MeetingResult {
  status: MeetingResultStatus;
  reason?: string;
  /** The browser's error, for a capture that was denied or failed. */
  originalError?: unknown;
}

/** The events `device.meeting` raises. */
export interface MeetingMediaEvents {
  /** The camera list changed, given the selected camera if it was taken out. */
  deviceChange: (lostActiveCameras: MediaDeviceInfo[]) => void;
}

const VIDEO_TRANSPORT_REASON = 'This call transport does not support camera video in calls.';
const VIDEO_NOT_OPEN_REASON = 'Camera video can only be started on an open call.';
const VIDEO_ADD_FAILED_REASON = 'Camera video could not be added to the call; the audio call is unchanged.';
const VIDEO_EMPTY_REASON = 'The camera returned no video track.';
const SCREEN_SHARE_REASON = 'Screen sharing is not supported in calls. Use a reviewed meeting or media service for screen sharing.';
const HANDOFF_REASON = 'Meeting handoff is not supported: the SDK has no meeting service interface for handing a call off. Use a reviewed meeting or media service.';
const BROWSER_VIDEO_REASON = 'This browser does not provide camera capture and WebRTC peer connection support.';
const BROWSER_SCREEN_SHARE_REASON = 'This browser does not provide screen capture (getDisplayMedia).';
const BROWSER_CAMERA_SELECTION_REASON = 'This browser does not provide camera device selection.';

const PERMISSION_DENIED = ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'];
const DEVICE_NOT_FOUND = ['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'];

function supported(): MeetingCapability {
  return { status: 'supported' };
}

function unsupported(reason: string): MeetingCapability {
  return { status: 'unsupported', reason };
}

function stopStream(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: unknown }).name) : '';
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
}

function captureFailure(error: unknown): MeetingResult {
  const name = errorName(error);
  if (PERMISSION_DENIED.includes(name) || errorCode(error) === 31208) {
    return {
      status: 'denied',
      reason: 'Camera permission was denied by the user or the browser.',
      originalError: error,
    };
  }

  if (DEVICE_NOT_FOUND.includes(name)) {
    return {
      status: 'failed',
      reason: 'The selected camera is not available.',
      originalError: error,
    };
  }

  return {
    status: 'failed',
    reason: 'The selected camera could not be opened.',
    originalError: error,
  };
}

interface VideoTransportCall extends TransportCall {
  startVideo(track: MediaStreamTrack): Promise<void>;
  stopVideo(track: MediaStreamTrack): Promise<void>;
}

type CameraCapture =
  | { readonly stream: MediaStream; readonly failure?: undefined }
  | { readonly stream: null; readonly failure: MeetingResult };

interface ActiveVideo {
  readonly track: MediaStreamTrack;
  readonly onDisconnect: () => void;
}

export class MeetingMedia extends PublicEmitter<MeetingMediaEvents> {
  /** The cameras the browser lists, by device ID. */
  readonly availableCameras = new Map<string, MediaDeviceInfo>();

  private readonly media: MediaDevices | undefined;
  private readonly transportVideo: boolean;
  private readonly runtime: MediaRuntime | undefined;
  private readonly videos = new Map<Call, ActiveVideo>();
  private cameraValue: MediaDeviceInfo | null = null;
  private destroyed = false;
  private readCameras = false;
  private last: Promise<unknown> = Promise.resolve();
  private readonly onDeviceChange = (): void => {
    detached(() => {
      void this.refreshCameras();
    });
  };

  /** Made by the Device, with the browser's media devices when there are any. */
  constructor(media: MediaDevices | undefined, transportVideo = false, runtime?: MediaRuntime) {
    super();
    this.media = media;
    this.transportVideo = transportVideo;
    this.runtime = runtime;
    if (typeof media?.addEventListener === 'function' && this.cameraSelectionCapability().status === 'supported') {
      media.addEventListener('devicechange', this.onDeviceChange);
    }
    detached(() => {
      void this.refreshCameras();
    });
  }

  /** The camera that was chosen, or null: the browser's default. */
  get camera(): MediaDeviceInfo | null {
    return this.cameraValue;
  }

  /**
   * What this device and browser support for meeting media. The report is
   * read fresh each time. Camera video needs a capable transport as well as
   * browser capture; camera selection is a browser-side control.
   */
  capabilities(): MeetingCapabilities {
    return {
      cameraSelection: this.cameraSelectionCapability(),
      video: this.videoCapability(),
      screenShare: this.screenShareCapability(),
      meetingHandoff: unsupported(HANDOFF_REASON),
    };
  }

  private cameraSelectionCapability(): MeetingCapability {
    if (typeof this.media?.enumerateDevices !== 'function' || typeof this.media.getUserMedia !== 'function') {
      return unsupported(BROWSER_CAMERA_SELECTION_REASON);
    }

    return supported();
  }

  private videoCapability(): MeetingCapability {
    if (typeof this.media?.getUserMedia !== 'function' || !this.peerConnectionSupported()) {
      return unsupported(BROWSER_VIDEO_REASON);
    }
    if (!this.transportVideo) {
      return unsupported(VIDEO_TRANSPORT_REASON);
    }

    return supported();
  }

  private peerConnectionSupported(): boolean {
    return this.runtime?.peerConnectionSupported ?? typeof RTCPeerConnection === 'function';
  }

  private screenShareCapability(): MeetingCapability {
    if (typeof (this.media as Partial<MediaDevices> | undefined)?.getDisplayMedia !== 'function') {
      return unsupported(BROWSER_SCREEN_SHARE_REASON);
    }

    return unsupported(SCREEN_SHARE_REASON);
  }

  /**
   * Reads the video inputs the browser lists again. A selected camera that
   * was taken out is cleared, and `deviceChange` carries it. Does nothing
   * where the browser cannot select cameras, or after the device is
   * destroyed.
   */
  async refreshCameras(): Promise<void> {
    if (this.destroyed || this.cameraSelectionCapability().status === 'unsupported' || !this.media) {
      return;
    }

    let devices: MediaDeviceInfo[];
    try {
      devices = await this.media.enumerateDevices();
    } catch {
      return;
    }

    if (this.destroyed) {
      return;
    }

    this.applyCameras(devices);
  }

  private applyCameras(devices: MediaDeviceInfo[]): void {
    const found = devices.filter((device) => device.kind === 'videoinput' && device.deviceId !== '');
    const selected = this.cameraValue;
    const lost = selected && !found.some((device) => device.deviceId === selected.deviceId) ? [selected] : [];
    const changed = this.readCameras && (lost.length > 0 || this.camerasChanged(found));

    this.availableCameras.clear();
    for (const device of found) {
      this.availableCameras.set(device.deviceId, device);
    }

    this.readCameras = true;
    if (lost.length > 0) {
      this.cameraValue = null;
    }

    if (changed) {
      detached(() => this.emit('deviceChange', lost));
    }
  }

  private camerasChanged(found: MediaDeviceInfo[]): boolean {
    return (
      found.length !== this.availableCameras.size ||
      found.some((device) => this.availableCameras.get(device.deviceId)?.label !== device.label)
    );
  }

  /**
   * Chooses a camera by device ID. The choice is verified with the browser
   * at once: the camera is opened briefly with `getUserMedia`, every track
   * of that stream is stopped before this resolves, and the camera is not
   * kept open between calls. A browser that cannot select cameras reports
   * `unsupported`; a denied permission reports `denied`, with the browser's
   * error in `originalError`; a camera that is missing or cannot be opened
   * reports `failed`. An unknown device ID throws `InvalidArgumentError`.
   */
  async selectCamera(deviceId: string): Promise<MeetingResult> {
    return this.inTurn(() => this.selectCameraNow(deviceId));
  }

  private async selectCameraNow(deviceId: string): Promise<MeetingResult> {
    this.assertNotDestroyed();
    const capability = this.cameraSelectionCapability();
    if (capability.status === 'unsupported') {
      return capability;
    }

    if (typeof deviceId !== 'string' || deviceId === '') {
      throw new InvalidArgumentError('Must specify the camera to set');
    }

    const device = await this.findCamera(deviceId);
    this.assertNotDestroyed();

    let stream: MediaStream;
    try {
      stream = await this.media!.getUserMedia({
        audio: false,
        video: { deviceId: { exact: device.deviceId } },
      });
    } catch (error) {
      this.assertNotDestroyed();
      return captureFailure(error);
    }

    // The verify capture is probe-only: every track is stopped whether the
    // device is still alive, was destroyed meanwhile, or the choice commits.
    stopStream(stream);
    this.assertNotDestroyed();
    this.cameraValue = device;
    return supported();
  }

  /** Clears the chosen camera. It was never held open, so no track is left running. */
  async unsetCamera(): Promise<void> {
    return this.inTurn(async () => {
      this.assertNotDestroyed();
      this.cameraValue = null;
    });
  }

  /**
   * Starts sending camera video on an open call. The selected camera is
   * used, or the browser's default when none is selected. The camera is
   * acquired only after the browser, transport and call state allow it. A
   * successful result means the transport accepted the video re-INVITE.
   * Permission denial, capture failure and negotiation failure leave audio
   * untouched. A second start while this device already sends video on the
   * call is an idempotent success; a camera that ended by itself, unplugged for
   * example, is replaced.
   */
  async startVideo(call: Call): Promise<MeetingResult> {
    return this.inTurn(() => this.startVideoNow(call));
  }

  private async startVideoNow(call: Call): Promise<MeetingResult> {
    this.assertNotDestroyed();
    const capability = this.videoCapability();
    if (capability.status === 'unsupported') {
      return capability;
    }
    if (this.sendsVideo(call)) {
      return supported();
    }
    if (call.status() !== 'open') {
      return { status: 'failed', reason: VIDEO_NOT_OPEN_REASON };
    }
    await this.clearEndedVideo(call);

    const transport = callTransport(call);
    if (typeof transport?.startVideo !== 'function' || typeof transport.stopVideo !== 'function') {
      return unsupported(VIDEO_TRANSPORT_REASON);
    }

    const capture = await this.openCamera();
    if (capture.stream === null) {
      return capture.failure;
    }
    const track = this.keepOneVideoTrack(capture.stream);
    if (!track) {
      return { status: 'failed', reason: VIDEO_EMPTY_REASON };
    }
    if (this.videoStartInvalidated(call, transport)) {
      stopStream(capture.stream);
      this.assertNotDestroyed();
      return { status: 'failed', reason: VIDEO_NOT_OPEN_REASON };
    }

    return this.negotiateVideo(call, transport as VideoTransportCall, track);
  }

  private sendsVideo(call: Call): boolean {
    const active = this.videos.get(call);
    return active !== undefined && active.track.readyState !== 'ended';
  }

  /**
   * Lets go of a camera that ended by itself, so that another can start. One
   * that was unplugged is still on the call and comes off it first. A transfer
   * by the far end has already ended its camera with the old peer.
   */
  private async clearEndedVideo(call: Call): Promise<void> {
    const track = this.videos.get(call)?.track;
    if (track && this.getVideoTracks(call).includes(track)) {
      await this.stopVideoNow(call);
      this.assertNotDestroyed();
      return;
    }
    this.releaseVideo(call);
  }

  private async openCamera(): Promise<CameraCapture> {
    try {
      const stream = await this.media!.getUserMedia({
        audio: false,
        video: this.cameraValue ? { deviceId: { exact: this.cameraValue.deviceId } } : true,
      });
      return { stream };
    } catch (error) {
      this.assertNotDestroyed();
      return { stream: null, failure: captureFailure(error) };
    }
  }

  private keepOneVideoTrack(stream: MediaStream): MediaStreamTrack | undefined {
    // Only one camera track belongs on the call. A browser that returned
    // anything else has it released immediately, before negotiation begins.
    const track = stream.getVideoTracks()[0];
    for (const acquired of stream.getTracks()) {
      if (acquired !== track) {
        acquired.stop();
      }
    }
    return track;
  }

  private videoStartInvalidated(call: Call, transport: TransportCall): boolean {
    return this.destroyed || call.status() !== 'open' || callTransport(call) !== transport;
  }

  private async negotiateVideo(call: Call, transport: VideoTransportCall, track: MediaStreamTrack): Promise<MeetingResult> {
    // Register ownership before giving the track away: a call that ends or a
    // device that is destroyed while the re-INVITE is out still releases it.
    const onDisconnect = (): void => {
      this.releaseVideo(call);
    };
    this.videos.set(call, { track, onDisconnect });
    call.once('disconnect', onDisconnect);

    try {
      await transport.startVideo(track);
    } catch (error) {
      this.releaseVideo(call);
      return { status: 'failed', reason: VIDEO_ADD_FAILED_REASON, originalError: error };
    }

    if (this.videoStartInvalidated(call, transport)) {
      this.releaseVideo(call);
      if (!this.destroyed) {
        await transport.stopVideo(track).catch(() => undefined);
      }
      this.assertNotDestroyed();
      return { status: 'failed', reason: VIDEO_NOT_OPEN_REASON };
    }

    return supported();
  }

  /**
   * Stops camera video this device owns on the call, or on every call when
   * none is given. The acquired tracks are stopped even if renegotiation
   * fails; audio and any video supplied by the application are untouched.
   */
  async stopVideo(call?: Call): Promise<void> {
    return this.inTurn(async () => {
      for (const current of call ? [call] : [...this.videos.keys()]) {
        await this.stopVideoNow(current);
      }
    });
  }

  private async stopVideoNow(call: Call): Promise<void> {
    const active = this.videos.get(call);
    if (!active) {
      return;
    }

    const transport = callTransport(call);
    this.releaseVideo(call);
    try {
      if (call.status() !== 'closed') {
        await transport?.stopVideo?.(active.track);
      }
    } catch {
      // The ended sender track already stops local video. A later recovery
      // offer can reconcile the SDP without risking the call's audio.
    }
  }

  private releaseVideo(call: Call): void {
    const active = this.videos.get(call);
    if (!active) {
      return;
    }
    this.videos.delete(call);
    call.off('disconnect', active.onDisconnect);
    active.track.stop();
  }

  /** The camera video tracks this device sends on the call. */
  getVideoTracks(call: Call): MediaStreamTrack[] {
    return call.getLocalStream()?.getVideoTracks?.() ?? [];
  }

  /**
   * Starts sharing a screen in the call. The VoiceML call transport cannot
   * carry screen media: this reports `unsupported` and never calls
   * `getDisplayMedia`, so the user is not asked for a share that could not
   * be sent. The call's audio is left untouched.
   */
  async startScreenShare(call: Call): Promise<MeetingResult> {
    void call;
    return this.screenShareCapability();
  }

  /** Stops the screen share this device owns for the call; there is none today, so it changes nothing. */
  async stopScreenShare(call?: Call): Promise<void> {
    void call;
  }

  /** The screen-share tracks this device sends on the call. Empty while screen sharing is unsupported. */
  getScreenShareTracks(call: Call): MediaStreamTrack[] {
    void call;
    return [];
  }

  /**
   * Hands the call off to a reviewed meeting service. The SDK has no
   * meeting service interface to hand it to: this reports `unsupported` and
   * leaves the call as it is.
   */
  async handoff(call: Call): Promise<MeetingResult> {
    void call;
    return unsupported(HANDOFF_REASON);
  }

  /** Lets go of the browser's events. The Device does this as it is destroyed. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;
    this.media?.removeEventListener?.('devicechange', this.onDeviceChange);
    for (const call of [...this.videos.keys()]) {
      this.releaseVideo(call);
    }
    this.availableCameras.clear();
    this.cameraValue = null;
    this.removeAllListeners();
  }

  private assertNotDestroyed(): void {
    if (this.destroyed) {
      throw new InvalidStateError('Cannot change the camera after the Device has been destroyed.');
    }
  }

  private async findCamera(deviceId: string): Promise<MediaDeviceInfo> {
    if (!this.availableCameras.has(deviceId)) {
      await this.refreshCameras();
    }

    const device = this.availableCameras.get(deviceId);
    if (!device) {
      throw new InvalidArgumentError(`Camera not found: ${deviceId}`);
    }

    return device;
  }

  // Changes are made one after another, in the order they were asked for:
  // the last selection or clearing stays.
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const turn = this.last.then(change);
    this.last = turn.catch(() => undefined);
    return turn;
  }
}
