// Audio diagnostics: microphone permission and recovery guidance, input
// level and output tone self-tests, and a device inventory that carries
// labels but never device identifiers. Each check is capability-detected:
// what the browser cannot do is reported as unsupported, not emulated.

import { ErrorCode, InvalidArgumentError, asCaptureError, isVoiceMLError, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import type { AudioCapabilities, SupportState } from './capabilities.js';
import { LevelMeter } from './volume.js';
import { wavUrl } from './tones.js';

/** The outcome of a diagnostic check or self-test. */
export type AudioTestStatus = 'completed' | 'failed' | 'unsupported';

/** A microphone or speaker as diagnostics describe it: a human label, never a device identifier. */
export interface AudioDeviceLabel {
  kind: 'audioinput' | 'audiooutput';
  label: string;
  labelAvailable: boolean;
  isDefault: boolean;
}

/** The devices the SDK can see, without their identifiers or group identifiers. */
export interface AudioDeviceInventory {
  microphones: AudioDeviceLabel[];
  speakers: AudioDeviceLabel[];
  selectedInput: AudioDeviceLabel | null;
  selectedSpeakers: AudioDeviceLabel[];
  labelsAvailable: boolean;
}

/** Why microphone access needs attention. */
export type MicrophoneRecoveryReason =
  | 'none'
  | 'permission-prompt'
  | 'permission-denied'
  | 'acquisition-failed'
  | 'permission-query-unsupported'
  | 'unsupported'
  | 'unknown';

/** What an application should tell the user, or do, to restore microphone access. */
export interface MicrophoneRecovery {
  required: boolean;
  canRequest: boolean;
  reason: MicrophoneRecoveryReason;
  message: string;
  steps: string[];
}

/** What a browser reports, or does not report, about microphone permission. */
export type MicrophonePermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

/** The microphone permission state, read without prompting. */
export interface MicrophonePermissionReport {
  /** Whether the browser supports querying permission state. */
  status: SupportState;
  state: MicrophonePermissionState;
  recovery: MicrophoneRecovery;
}

/** The result of asking for microphone access. */
export interface MicrophonePermissionResult {
  status: 'granted' | 'denied' | 'failed' | 'unsupported';
  permission: MicrophonePermissionReport;
  recovery: MicrophoneRecovery;
  error?: VoiceMLError;
}

/** What a microphone self-test measures. */
export interface MicrophoneTestOptions {
  /** How long to measure the level, in milliseconds. Default 1000. */
  durationMs?: number;
  /** A microphone to test instead of the selected or default one. */
  deviceId?: string;
}

/** The measured microphone level, on the same 0.0 to 1.0 scale as `inputVolume`. */
export interface MicrophoneLevels {
  average: number;
  peak: number;
  samples: number;
}

/** The result of a microphone self-test. */
export interface MicrophoneTestResult {
  status: AudioTestStatus;
  supported: boolean;
  permission: MicrophonePermissionReport;
  levels: MicrophoneLevels;
  /** Whether the level rose above the silence threshold during the test. */
  detected: boolean;
  recovery: MicrophoneRecovery;
  error?: VoiceMLError;
}

/** What an output self-test plays. */
export interface OutputTestOptions {
  /** A speaker to test instead of the selected or default one. */
  deviceId?: string;
  /** A sound URL of the application's to play instead of the built-in tone. */
  soundUrl?: string;
}

/** The result of an output self-test. */
export interface OutputTestResult {
  status: AudioTestStatus;
  supported: boolean;
  /** Whether the tone played on the default output or a selected/specified speaker. */
  device: 'default' | 'selected';
  outputSelection: SupportState;
  error?: VoiceMLError;
}

/** The options of `device.audio.runDiagnostics()`. */
export interface AudioDiagnosticsOptions {
  /** Run the microphone level test. This may prompt for microphone permission. */
  testInput?: boolean;
  /** Play a test tone through the selected output. */
  testOutput?: boolean;
  durationMs?: number;
  deviceId?: string;
  outputDeviceId?: string;
  soundUrl?: string;
}

/** A complete audio diagnostics report, safe to show or log: it carries no device identifiers. */
export interface AudioDiagnosticsReport {
  timestamp: number;
  capabilities: AudioCapabilities;
  permission: MicrophonePermissionReport;
  devices: AudioDeviceInventory;
  muted: boolean;
  inputTest?: MicrophoneTestResult;
  outputTest?: OutputTestResult;
}

const DENIED_STEPS = [
  'Allow microphone access for this site in the browser settings.',
  'In an embedded WebView or app shell, grant microphone permission to the application.',
  'Serve the page over HTTPS, or from localhost.',
  'Call requestMicrophonePermission() or retry the microphone selection from a click or key press.',
];

const ACQUISITION_STEPS = [
  'Check that the microphone is connected and chosen.',
  'Close other applications or tabs that may be holding the microphone.',
  'Relax or clear the audio constraints, then try again.',
];

const ZERO_LEVELS: MicrophoneLevels = { average: 0, peak: 0, samples: 0 };
const DETECTED_LEVEL = 0.02;
const SAMPLE_INTERVAL_MS = 50;
const DEFAULT_DURATION_MS = 1000;

function unsupportedRecovery(message: string): MicrophoneRecovery {
  return { required: false, canRequest: false, reason: 'unsupported', message, steps: [] };
}

/** The recovery guidance for a permission state. */
export function recoveryForPermission(state: MicrophonePermissionState): MicrophoneRecovery {
  if (state === 'granted') {
    return { required: false, canRequest: false, reason: 'none', message: 'Microphone access is granted.', steps: [] };
  }
  if (state === 'prompt') {
    return {
      required: true,
      canRequest: true,
      reason: 'permission-prompt',
      message: 'The browser will ask for microphone access.',
      steps: ['Call requestMicrophonePermission() from a click or key press.', 'Choose Allow when the browser asks.'],
    };
  }
  if (state === 'denied') {
    return {
      required: true,
      canRequest: false,
      reason: 'permission-denied',
      message: 'Microphone access is blocked for this page.',
      steps: [...DENIED_STEPS],
    };
  }
  return {
    required: false,
    canRequest: true,
    reason: 'permission-query-unsupported',
    message: 'This browser does not report microphone permission state.',
    steps: ['Call requestMicrophonePermission() from a click or key press.'],
  };
}

/** The recovery guidance for a microphone failure, mapped with 31401/31402. */
export function microphoneRecovery(error: unknown): MicrophoneRecovery {
  const failure = isVoiceMLError(error) ? error : asCaptureError(error);
  if (failure.code === ErrorCode.MicrophonePermissionDenied) {
    return {
      required: true,
      canRequest: false,
      reason: 'permission-denied',
      message: 'Microphone access is blocked for this page.',
      steps: [...DENIED_STEPS],
    };
  }
  return {
    required: true,
    canRequest: true,
    reason: 'acquisition-failed',
    message: 'The microphone could not be opened.',
    steps: [...ACQUISITION_STEPS],
  };
}

function permissionState(value: PermissionState | undefined): MicrophonePermissionState {
  return value === 'granted' || value === 'denied' || value === 'prompt' ? value : 'unknown';
}

/** Reads microphone permission state without prompting, where the browser allows it. */
export async function queryMicrophonePermission(): Promise<MicrophonePermissionReport> {
  const permissions = typeof navigator === 'undefined' ? undefined : navigator.permissions;
  if (typeof permissions?.query !== 'function') {
    return { status: 'unsupported', state: 'unknown', recovery: recoveryForPermission('unknown') };
  }
  try {
    const status = await permissions.query({ name: 'microphone' as PermissionName });
    const state = permissionState(status?.state);
    return { status: 'supported', state, recovery: recoveryForPermission(state) };
  } catch {
    return { status: 'unsupported', state: 'unknown', recovery: recoveryForPermission('unknown') };
  }
}

/** Asks for microphone access once and releases the temporary stream at once. */
export async function requestMicrophonePermission(media?: MediaDevices): Promise<MicrophonePermissionResult> {
  const permission = await queryMicrophonePermission();
  if (typeof media?.getUserMedia !== 'function') {
    return {
      status: 'unsupported',
      permission,
      recovery: unsupportedRecovery('This browser does not support microphone capture.'),
    };
  }
  if (permission.state === 'denied') {
    const error = voiceMLError(ErrorCode.MicrophonePermissionDenied);
    const recovery = microphoneRecovery(error);
    return {
      status: 'denied',
      permission: { status: permission.status, state: 'denied', recovery },
      recovery,
      error,
    };
  }
  try {
    const stream = await media.getUserMedia({ audio: true });
    stopStream(stream);
    const recovery = recoveryForPermission('granted');
    return {
      status: 'granted',
      permission: { status: permission.status, state: 'granted', recovery },
      recovery,
    };
  } catch (cause) {
    const error = asCaptureError(cause);
    const recovery = microphoneRecovery(error);
    const denied = error.code === ErrorCode.MicrophonePermissionDenied;
    return {
      status: denied ? 'denied' : 'failed',
      permission: { status: permission.status, state: denied ? 'denied' : permission.state, recovery },
      recovery,
      error,
    };
  }
}

/** The stream and constraints a microphone test captures with. */
export interface MicrophoneTestSource {
  /** A held stream to measure without opening another; not stopped by the test. */
  stream: MediaStream | null;
  /** What a temporary capture asks for, when there is no held stream. */
  constraints: MediaTrackConstraints | true;
}

/** Validates and returns a test duration. */
export function testDuration(durationMs: number | undefined): number {
  const duration = durationMs ?? DEFAULT_DURATION_MS;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
    throw new InvalidArgumentError('durationMs must be a positive number.');
  }
  return duration;
}

function stopStream(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}

function levelsOf(meter: LevelMeter, durationMs: number): Promise<MicrophoneLevels | undefined> {
  return new Promise((resolve) => {
    let total = 0;
    let peak = 0;
    let samples = 0;
    const sample = (): void => {
      // A suspended context reads silence whatever the microphone says: do
      // not turn that into a diagnosis.
      if (!meter.running) {
        return;
      }
      const value = meter.read();
      total += value;
      peak = Math.max(peak, value);
      samples += 1;
    };
    sample();
    const interval = setInterval(sample, SAMPLE_INTERVAL_MS);
    setTimeout(() => {
      clearInterval(interval);
      resolve(samples > 0 ? { average: total / samples, peak, samples } : undefined);
    }, durationMs);
  });
}

/** A microphone test the browser cannot run, with nothing emulated. */
function unsupportedMicrophone(permission: MicrophonePermissionReport, message: string): MicrophoneTestResult {
  return {
    status: 'unsupported',
    supported: false,
    permission,
    levels: { ...ZERO_LEVELS },
    detected: false,
    recovery: unsupportedRecovery(message),
  };
}

/** A failed capture or permission check, with 31401/31402 and recovery guidance. */
function failedMicrophone(
  permission: MicrophonePermissionReport,
  error: VoiceMLError,
  state: MicrophonePermissionState,
): MicrophoneTestResult {
  const recovery = microphoneRecovery(error);
  return {
    status: 'failed',
    supported: true,
    permission: { status: permission.status, state, recovery },
    levels: { ...ZERO_LEVELS },
    detected: false,
    recovery,
    error,
  };
}

function releaseWhenOwned(owned: boolean, stream: MediaStream): void {
  if (owned) {
    stopStream(stream);
  }
}

/** Runs the microphone self-test with the capabilities already detected. */
export async function runMicrophoneTest(
  media: MediaDevices,
  capabilities: AudioCapabilities,
  durationMs: number,
  source: MicrophoneTestSource,
): Promise<MicrophoneTestResult> {
  const permission = await queryMicrophonePermission();
  if (capabilities.getUserMedia === 'unsupported') {
    return unsupportedMicrophone(permission, 'This browser does not support microphone capture.');
  }
  if (capabilities.inputVolume === 'unsupported') {
    return unsupportedMicrophone(permission, 'This browser cannot measure microphone levels.');
  }
  if (permission.state === 'denied') {
    return failedMicrophone(permission, voiceMLError(ErrorCode.MicrophonePermissionDenied), 'denied');
  }

  const owned = source.stream === null;
  let stream = source.stream;
  if (stream === null) {
    try {
      stream = await media.getUserMedia({ audio: source.constraints });
    } catch (cause) {
      const error = asCaptureError(cause);
      const state = error.code === ErrorCode.MicrophonePermissionDenied ? 'denied' : permission.state;
      return failedMicrophone(permission, error, state);
    }
  }

  const meter = LevelMeter.create(stream);
  if (!meter) {
    releaseWhenOwned(owned, stream);
    return unsupportedMicrophone(permission, 'This browser could not open an audio meter.');
  }

  try {
    const levels = await levelsOf(meter, durationMs);
    if (!levels) {
      return unsupportedMicrophone(permission, 'The browser kept the audio meter suspended, so microphone levels could not be measured.');
    }
    const recovery = recoveryForPermission('granted');
    return {
      status: 'completed',
      supported: true,
      permission: { status: permission.status, state: 'granted', recovery },
      levels,
      detected: levels.peak >= DETECTED_LEVEL,
      recovery,
    };
  } finally {
    meter.close();
    releaseWhenOwned(owned, stream);
  }
}

let toneCache: string | undefined;

function testTone(): string {
  toneCache ??= wavUrl([{ frequencies: [440], seconds: 0.25 }]);
  return toneCache;
}

function waitForCanPlay(element: HTMLAudioElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (): void => {
      element.oncanplay = null;
      element.onerror = null;
    };
    element.oncanplay = () => {
      finish();
      resolve();
    };
    element.onerror = () => {
      finish();
      reject(new Error('The test sound could not be loaded.'));
    };
  });
}

function releaseElement(element: HTMLAudioElement): void {
  try {
    element.pause?.();
    element.currentTime = 0;
  } catch {
    // The element may already be gone.
  }
}

const TEST_TONE_MAX_MS = 2000;

/** Plays the tone on the target speaker and lets it finish, or reports that the browser cannot route it. */
async function playTestTone(element: HTMLAudioElement, target: string | null): Promise<SupportState> {
  if (target !== null) {
    if (typeof element.setSinkId !== 'function') {
      return 'unsupported';
    }
    await waitForCanPlay(element);
    await element.setSinkId(target);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const finished = new Promise<void>((resolve) => {
      element.onended = () => resolve();
      timer = setTimeout(resolve, TEST_TONE_MAX_MS);
    });
    await element.play();
    await finished;
    return 'supported';
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    element.onended = null;
  }
}

function failedOutput(cause: unknown, device: OutputTestResult['device'], outputSelection: SupportState): OutputTestResult {
  return {
    status: 'failed',
    supported: true,
    device,
    outputSelection,
    error: voiceMLError(ErrorCode.MediaConnectionFailed, 'The test tone could not be played.', cause),
  };
}

/** Plays a test tone through the selected or default output. */
export async function runOutputTest(
  capabilities: AudioCapabilities,
  options: { selectedDeviceId: string | null; deviceId?: string; soundUrl?: string },
): Promise<OutputTestResult> {
  const target = options.deviceId !== undefined ? options.deviceId : options.selectedDeviceId;
  const device = target === null ? 'default' : 'selected';
  const outputSelection = capabilities.outputSelection;
  if (capabilities.outputPlayback === 'unsupported' || (device === 'selected' && outputSelection === 'unsupported')) {
    return { status: 'unsupported', supported: false, device, outputSelection };
  }

  let element: HTMLAudioElement;
  try {
    element = new Audio(options.soundUrl ?? testTone());
  } catch (cause) {
    return failedOutput(cause, device, outputSelection);
  }

  try {
    const played = await playTestTone(element, target);
    if (played === 'unsupported') {
      return { status: 'unsupported', supported: false, device, outputSelection };
    }
    return { status: 'completed', supported: true, device, outputSelection };
  } catch (cause) {
    return failedOutput(cause, device, outputSelection);
  } finally {
    releaseElement(element);
  }
}

function summarizeDevice(device: MediaDeviceInfo, label: string): AudioDeviceLabel {
  const visible = typeof device.label === 'string' ? device.label.trim() : '';
  return {
    kind: device.kind === 'audiooutput' ? 'audiooutput' : 'audioinput',
    label: visible === '' ? label : visible,
    labelAvailable: visible !== '',
    isDefault: device.deviceId === 'default',
  };
}

/** Builds the identifier-free device inventory from the helper's maps. */
export function buildInventory(
  inputs: Map<string, MediaDeviceInfo>,
  outputs: Map<string, MediaDeviceInfo>,
  selectedInput: MediaDeviceInfo | null,
  selectedSpeakers: Iterable<MediaDeviceInfo>,
): AudioDeviceInventory {
  const inputList = [...inputs.values()];
  const outputList = [...outputs.values()];
  const microphones = inputList.map((device, index) => summarizeDevice(device, `Microphone ${index + 1}`));
  const speakers = outputList.map((device, index) => summarizeDevice(device, `Speaker ${index + 1}`));
  const describe = (device: MediaDeviceInfo | null, kind: 'audioinput' | 'audiooutput'): AudioDeviceLabel | null => {
    if (device === null) {
      return null;
    }
    const list = kind === 'audioinput' ? inputList : outputList;
    const index = list.findIndex((each) => each.deviceId === device.deviceId);
    return summarizeDevice(device, `${kind === 'audioinput' ? 'Microphone' : 'Speaker'} ${index >= 0 ? index + 1 : 1}`);
  };
  const describeSpeakers = [...selectedSpeakers]
    .map((device) => describe(device, 'audiooutput'))
    .filter((each): each is AudioDeviceLabel => each !== null);

  return {
    microphones,
    speakers,
    selectedInput: describe(selectedInput, 'audioinput'),
    selectedSpeakers: describeSpeakers,
    labelsAvailable: microphones.some((each) => each.labelAvailable) || speakers.some((each) => each.labelAvailable),
  };
}
