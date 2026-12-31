// Capture devices for a meeting publisher: device listing, capture
// constraints derived from the server policy, and the distinction between a
// denied, unsupported and failed capture.

import type {
  MeetingActionResult,
  MeetingPolicy,
  MeetingSource,
} from './types.js';

export type MeetingDeviceKind = 'audioinput' | 'videoinput' | 'audiooutput';

export interface MeetingDeviceInfo {
  deviceId: string;
  kind: MeetingDeviceKind;
  label: string;
  groupId: string;
}

interface NavigatorWithMediaDevices {
  mediaDevices?: Partial<MediaDevices>;
}

/** The browser's mediaDevices, when it has one. */
export function meetingMediaDevices(): Partial<MediaDevices> | undefined {
  const nav = (globalThis as { navigator?: NavigatorWithMediaDevices }).navigator;
  return nav?.mediaDevices;
}

/** Lists microphones and cameras; returns an empty list where unsupported. */
export async function listMeetingDevices(kind?: MeetingDeviceKind): Promise<MeetingDeviceInfo[]> {
  const media = meetingMediaDevices();
  if (typeof media?.enumerateDevices !== 'function') {
    return [];
  }
  try {
    const devices = await media.enumerateDevices();
    return devices
      .filter((device) => device.kind === 'audioinput' || device.kind === 'videoinput' || device.kind === 'audiooutput')
      .filter((device) => kind === undefined || device.kind === kind)
      .map((device) => ({
        deviceId: device.deviceId,
        kind: device.kind as MeetingDeviceKind,
        label: device.label,
        groupId: device.groupId,
      }));
  } catch {
    return [];
  }
}

/** Constraints for the microphone, with the selected input when set. */
export function microphoneConstraints(deviceId?: string): MediaTrackConstraints {
  const base: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (deviceId !== undefined && deviceId !== '') {
    base.deviceId = { exact: deviceId };
  }
  return base;
}

function cameraTrackConstraints(
  encoding: { width: number; height: number; frameRate: number },
  deviceId?: string,
): MediaTrackConstraints {
  const constraints: MediaTrackConstraints = {
    width: { ideal: encoding.width },
    height: { ideal: encoding.height },
    frameRate: { ideal: encoding.frameRate },
  };
  if (deviceId !== undefined && deviceId !== '') {
    constraints.deviceId = { exact: deviceId };
  }
  return constraints;
}

/** Constraints for the camera, bounded by the policy's high camera encoding. */
export function cameraConstraints(policy: MeetingPolicy, deviceId?: string): MediaTrackConstraints {
  return cameraTrackConstraints(policy.camera.high, deviceId);
}

/** The publisher's default camera constraints, for a preview before a session policy is known. */
export function previewCameraConstraints(deviceId?: string): MediaTrackConstraints {
  return cameraTrackConstraints({ width: 640, height: 360, frameRate: 24 }, deviceId);
}

/**
 * Asks a camera captured before the policy was known for the policy's size and
 * rate. Nothing waits for it: the track goes on as it is until the camera has
 * changed, and stays so when it refuses.
 */
export async function applyCameraPolicy(track: MediaStreamTrack, policy: MeetingPolicy): Promise<void> {
  try {
    await track.applyConstraints(cameraConstraints(policy));
  } catch {
    // The camera keeps its present picture; a track stopped meanwhile needs none.
  }
}

/** Constraints for screen sharing, at the policy's screen size and rate. */
export function screenConstraints(policy: MeetingPolicy): DisplayMediaStreamOptions {
  const screen = policy.screen;
  return {
    video: {
      width: { ideal: screen.width },
      height: { ideal: screen.height },
      frameRate: { ideal: screen.frameRate },
    },
    audio: true,
  };
}

const DENIED_NAMES = ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'];

function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    return String((error as { name?: unknown }).name);
  }
  return '';
}

/**
 * Turns a capture failure into a distinct result: a refused permission is
 * `denied`, a missing capture API is `unsupported`, anything else is `failed`.
 */
export function classifyCaptureResult(error: unknown, source: MeetingSource): MeetingActionResult {
  const name = errorName(error);
  const what = source === 'mic' ? 'microphone' : source === 'screen' || source === 'screenAudio' ? 'screen share' : 'camera';
  if (DENIED_NAMES.includes(name)) {
    return {
      status: 'denied',
      reason: `Permission to use the ${what} was denied by the user or the browser.`,
      originalError: error,
    };
  }
  if (name === 'NotSupportedError' || name === 'TypeError') {
    return {
      status: 'unsupported',
      reason: `This browser or device cannot capture the ${what}.`,
      originalError: error,
    };
  }
  const reason = name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError'
    ? `The selected ${what} device is not available.`
    : `The ${what} could not be captured.`;
  return { status: 'failed', reason, originalError: error };
}

/** The result for a capture API this browser does not provide. */
export function unsupportedCaptureResult(source: MeetingSource): MeetingActionResult {
  const what = source === 'mic' ? 'microphone' : source === 'screen' || source === 'screenAudio' ? 'screen share' : 'camera';
  return {
    status: 'unsupported',
    reason: `This browser does not provide ${what} capture (${source === 'mic' ? 'getUserMedia' : source === 'screen' || source === 'screenAudio' ? 'getDisplayMedia' : 'getUserMedia'}).`,
  };
}
