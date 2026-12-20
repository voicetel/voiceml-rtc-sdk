// Meeting media: camera selection and the capability report for video, screen
// sharing and meeting handoff. It is what `device.meeting` is.
//
// The VoiceML call transport negotiates audio only: its offers and answers
// carry an audio section, it acquires no video, and there is no meeting
// handoff primitive. Every control here is capability-detected and reports
// `unsupported` with a reason instead of emulating media the transport cannot
// carry. A call keeps its audio when camera access is denied or a video or
// screen-share request is refused: those controls never touch the call's
// audio stream, and never prompt for a capture that cannot be sent.
//
// Camera device selection is browser-side and does not need the transport. It
// enumerates the video inputs, verifies the chosen camera with a short capture
// whose tracks are stopped at once, and keeps no camera open between calls.

import type { Call } from '../call.js';
import { PublicEmitter, detached } from '../emitter.js';
import { InvalidArgumentError, InvalidStateError } from '../errors.js';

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
 * What the device and browser support for meeting media. Video, screen
 * sharing and meeting handoff are unsupported by the VoiceML transport;
 * camera selection is browser-side.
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

const VIDEO_REASON = 'The VoiceML call transport negotiates audio only; video media is not supported in calls. Use a reviewed meeting or media service for video.';
const SCREEN_SHARE_REASON = 'The VoiceML call transport negotiates audio only; screen sharing is not supported in calls. Use a reviewed meeting or media service for screen sharing.';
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

export class MeetingMedia extends PublicEmitter<MeetingMediaEvents> {
  /** The cameras the browser lists, by device ID. */
  readonly availableCameras = new Map<string, MediaDeviceInfo>();

  private readonly media: MediaDevices | undefined;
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
  constructor(media: MediaDevices | undefined) {
    super();
    this.media = media;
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
   * read fresh each time: video, screen sharing and meeting handoff are
   * unsupported by the VoiceML call transport, while camera selection is a
   * browser-side control.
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
    if (typeof this.media?.getUserMedia !== 'function' || typeof RTCPeerConnection !== 'function') {
      return unsupported(BROWSER_VIDEO_REASON);
    }

    return unsupported(VIDEO_REASON);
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
   * Starts sending camera video in the call. The VoiceML call transport
   * cannot carry video: this reports `unsupported` and acquires no camera,
   * leaving the call's audio untouched. Pass a camera with `selectCamera()`
   * for a local capture or a reviewed meeting service.
   */
  async startVideo(call: Call): Promise<MeetingResult> {
    void call;
    return this.videoCapability();
  }

  /** Stops video this device owns for the call; there is none today, so it changes nothing. */
  async stopVideo(call?: Call): Promise<void> {
    void call;
  }

  /**
   * The video tracks this device sends on the call, as the call's local
   * stream carries them. Empty while the transport negotiates audio only.
   */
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
