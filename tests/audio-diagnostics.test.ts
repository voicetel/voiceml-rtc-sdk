import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode, InvalidArgumentError, InvalidStateError, voiceMLError } from '../src/errors.js';
import type {
  AudioCapabilities,
  AudioDeviceInventory,
  AudioDiagnosticsReport,
  HardwareControlRegistration,
  SupportState,
} from '../src/index.js';
import { AudioHelper } from '../src/media/audio-helper.js';
import type { AudioSink } from '../src/media/audio-helper.js';
import { audioCapabilities, hardwareCapabilities } from '../src/media/capabilities.js';
import { buildInventory, microphoneRecovery, recoveryForPermission, testDuration } from '../src/media/diagnostics.js';
import { HardwareControls } from '../src/media/hardware.js';
import type { HardwareControlHandlers } from '../src/media/hardware.js';
import { LevelMeter } from '../src/media/volume.js';
import { FakeTransport, settled, tokenExpiringAt } from './helpers/fake-transport.js';

const mediaDevice = (kind: MediaDeviceKind, deviceId: string, label = ''): MediaDeviceInfo =>
  ({ kind, deviceId, label, groupId: `group-${deviceId}` }) as MediaDeviceInfo;

const MIC = mediaDevice('audioinput', 'mic-secret', 'Built-in Microphone');
const HEADSET = mediaDevice('audioinput', 'headset-secret', 'Headset Microphone');
const SPEAKER = mediaDevice('audiooutput', 'speaker-secret', 'Desk Speaker');
const DESK = mediaDevice('audiooutput', 'desk-secret', 'Desk Speaker 2');
const DEFAULT = mediaDevice('audioinput', 'default', 'Default Microphone');
const DEFAULT_SPEAKER = mediaDevice('audiooutput', 'default', 'Default Speaker');

interface FakeTrack {
  id: string;
  enabled: boolean;
  stopped: boolean;
  stop(): void;
}

interface FakeStream {
  getTracks(): FakeTrack[];
  getAudioTracks(): FakeTrack[];
  clone(): FakeStream;
}

function fakeStream(id = 'stream'): { stream: FakeStream; track: FakeTrack } {
  const tracks: FakeTrack[] = [
    {
      id,
      enabled: true,
      stopped: false,
      stop(): void {
        this.stopped = true;
      },
    },
  ];
  const stream: FakeStream = {
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
    clone: () => fakeStream(`${id}-clone`).stream,
  };
  return { stream, track: tracks[0] };
}

interface RigOptions {
  devices?: MediaDeviceInfo[];
  outputSelection?: boolean;
  holds?: boolean;
  omitGetUserMedia?: boolean;
}

async function makeRig(options: RigOptions = {}) {
  class Element {}
  if (options.outputSelection !== false) {
    Object.assign(Element.prototype, { setSinkId: () => undefined });
  }
  vi.stubGlobal('HTMLAudioElement', Element);

  let devices = options.devices ?? [MIC, HEADSET, SPEAKER, DESK, DEFAULT, DEFAULT_SPEAKER];
  const streams: FakeStream[] = [];
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => {
    const made = fakeStream(`stream-${streams.length}`);
    streams.push(made.stream);
    return made.stream;
  });
  const listeners = new Set<() => void>();
  const media: Record<string, unknown> = {
    enumerateDevices: vi.fn(async () => devices),
    addEventListener: vi.fn((_: string, listener: () => void) => listeners.add(listener)),
    removeEventListener: vi.fn((_: string, listener: () => void) => listeners.delete(listener)),
  };
  if (!options.omitGetUserMedia) {
    media.getUserMedia = getUserMedia;
  }
  const useInput = vi.fn<(constraints: MediaTrackConstraints) => Promise<void>>(async () => undefined);
  const useOutput = vi.fn<(deviceIds: readonly string[]) => Promise<void>>(async () => undefined);
  const useInputStream = vi.fn(async (acquisition: Promise<MediaStream>) => {
    await acquisition;
  });
  const clearInput = vi.fn(async () => undefined);
  const sink: AudioSink = options.holds
    ? { useInput, useOutput, useInputStream, clearInput }
    : { useInput, useOutput };
  const helper = new AudioHelper(media as unknown as MediaDevices, sink);
  await settled();
  return {
    helper,
    media,
    getUserMedia,
    useInput,
    useOutput,
    useInputStream,
    clearInput,
    streams,
    tracks: () => streams.map((stream) => stream.getTracks()[0]),
    devices: () => devices,
    setDevices: (next: MediaDeviceInfo[]): void => {
      devices = next;
    },
    plug: async (next: MediaDeviceInfo[]): Promise<void> => {
      devices = next;
      listeners.forEach((listener) => listener());
      await settled();
    },
  };
}

interface FakeContext {
  state: string;
  closed: boolean;
  sources: number;
  createMediaStreamSource(): { connect(): void; disconnect(): void };
  resume(): Promise<void>;
  close(): Promise<void>;
}

let analyserLevel = 128;

function installAudioContext(options: { level?: number; refusing?: boolean; sourceThrows?: boolean; suspended?: boolean; staySuspended?: boolean } = {}) {
  analyserLevel = options.level ?? 128;
  const contexts: FakeContext[] = [];
  const closedOnFailure: number[] = [];
  class FakeAnalyser {
    frequencyBinCount = 4;
    getByteFrequencyData(buffer: Uint8Array): void {
      buffer.fill(analyserLevel);
    }
  }
  class FakeAudioContext implements FakeContext {
    state = options.suspended ? 'suspended' : 'running';
    closed = false;
    sources = 0;
    constructor() {
      if (options.refusing) {
        throw new Error('no audio context');
      }
      contexts.push(this);
    }
    createMediaStreamSource(): { connect(): void; disconnect(): void } {
      if (options.sourceThrows) {
        closedOnFailure.push(1);
        throw new Error('no source');
      }
      this.sources += 1;
      return { connect: () => undefined, disconnect: () => undefined };
    }
    async resume(): Promise<void> {
      if (!options.staySuspended) {
        this.state = 'running';
      }
    }
    async close(): Promise<void> {
      this.closed = true;
      this.state = 'closed';
    }
  }
  vi.stubGlobal('AudioContext', options.refusing ? class {
    constructor() {
      throw new Error('no audio context');
    }
  } : FakeAudioContext);
  vi.stubGlobal('AnalyserNode', FakeAnalyser);
  return { contexts, closedOnFailure };
}

interface FakeAudioInstance {
  src: string;
  oncanplay: (() => void) | null;
  onerror: (() => void) | null;
  onended: (() => void) | null;
  paused: boolean;
  currentTime: number;
  sinkId: string;
  play(): Promise<void>;
  pause(): void;
  setSinkId?(id: string): Promise<void>;
}

function installAudio(options: { sink?: boolean; mode?: 'ok' | 'error' | 'play-reject' | 'throw' } = {}) {
  const mode = options.mode ?? 'ok';
  const instances: FakeAudioInstance[] = [];
  const sinkCalls: string[] = [];
  class FakeAudio {
    src: string;
    oncanplay: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onended: (() => void) | null = null;
    paused = true;
    currentTime = 0;
    sinkId = '';
    constructor(src: string) {
      if (mode === 'throw') {
        throw new Error('no audio element');
      }
      this.src = src;
      instances.push(this as unknown as FakeAudioInstance);
      queueMicrotask(() => {
        if (mode === 'error') {
          this.onerror?.();
        } else {
          this.oncanplay?.();
        }
      });
    }
    async play(): Promise<void> {
      if (mode === 'play-reject') {
        throw new DOMException('blocked', 'NotAllowedError');
      }
      this.paused = false;
      queueMicrotask(() => this.onended?.());
    }
    pause(): void {
      this.paused = true;
    }
  }
  if (options.sink !== false) {
    Object.assign(FakeAudio.prototype, {
      setSinkId: async function setSinkId(this: { sinkId: string }, id: string): Promise<void> {
        sinkCalls.push(id);
        this.sinkId = id;
      },
    });
  }
  vi.stubGlobal('Audio', FakeAudio);
  return { instances, sinkCalls };
}

function stubNavigator(options: {
  permission?: string | Error;
  noPermissions?: boolean;
  mediaSession?: Partial<MediaSession> | null;
  noNavigator?: boolean;
} = {}) {
  if (options.noNavigator) {
    vi.stubGlobal('navigator', undefined);
    return;
  }
  const nav: Record<string, unknown> = {};
  if (!options.noPermissions) {
    const result = options.permission ?? 'granted';
    nav.permissions = {
      query: vi.fn(async () => {
        if (result instanceof Error) {
          throw result;
        }
        return { state: result };
      }),
    };
  }
  if (options.mediaSession !== null) {
    nav.mediaSession = options.mediaSession ?? {};
  }
  vi.stubGlobal('navigator', nav);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('audio capabilities', () => {
  it('reports every supported feature explicitly, and Bluetooth headset control as unsupported', async () => {
    installAudioContext();
    installAudio();
    vi.stubGlobal('navigator', {
      permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
      mediaSession: { setActionHandler: vi.fn(), setMicrophoneActive: vi.fn(async () => undefined) },
    });
    const { helper, media } = await makeRig();
    Object.assign(media, { getDisplayMedia: vi.fn() });

    expect(helper.capabilities).toEqual({
      getUserMedia: 'supported',
      getDisplayMedia: 'supported',
      enumerateDevices: 'supported',
      deviceChange: 'supported',
      outputSelection: 'supported',
      outputPlayback: 'supported',
      audioContext: 'supported',
      inputVolume: 'supported',
      permissionQuery: 'supported',
      mediaSession: 'supported',
      microphoneActivity: 'supported',
      bluetoothHeadsetControl: 'unsupported',
    });
    expect(hardwareCapabilities()).toEqual({
      mediaSession: 'supported',
      microphoneActivity: 'supported',
      bluetoothHeadsetControl: 'unsupported',
    });
    const state: SupportState = helper.capabilities.outputSelection;
    const capabilities: AudioCapabilities = helper.capabilities;
    const inventory: AudioDeviceInventory = helper.listDevices();
    expect(state).toBe('supported');
    expect(capabilities.getUserMedia).toBe('supported');
    expect(inventory.microphones.length).toBeGreaterThan(0);
  });

  it('reports unsupported when the browser lacks the feature, instead of emulating it', async () => {
    vi.stubGlobal('HTMLAudioElement', undefined);
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('Audio', undefined);
    stubNavigator({ noPermissions: true, mediaSession: null });
    const { helper } = await makeRig({ omitGetUserMedia: true, outputSelection: false });

    expect(helper.capabilities).toMatchObject({
      getUserMedia: 'unsupported',
      getDisplayMedia: 'unsupported',
      enumerateDevices: 'supported',
      outputSelection: 'unsupported',
      outputPlayback: 'unsupported',
      audioContext: 'unsupported',
      inputVolume: 'unsupported',
      permissionQuery: 'unsupported',
      mediaSession: 'unsupported',
      microphoneActivity: 'unsupported',
      bluetoothHeadsetControl: 'unsupported',
    });
  });

  it('detects capabilities without a navigator, and keeps the helper overrides', async () => {
    vi.stubGlobal('HTMLAudioElement', undefined);
    stubNavigator({ noNavigator: true });
    expect(audioCapabilities(undefined)).toMatchObject({
      getUserMedia: 'unsupported',
      enumerateDevices: 'unsupported',
      permissionQuery: 'unsupported',
      mediaSession: 'unsupported',
    });
    const { helper } = await makeRig({ outputSelection: false });
    expect(helper.capabilities.outputSelection).toBe('unsupported');
    expect(helper.capabilities.deviceChange).toBe('supported');
  });
});

describe('microphone permission and recovery', () => {
  it('reads granted, prompt, denied and unknown states without prompting', async () => {
    stubNavigator({ permission: 'granted' });
    expect(await (await makeRig()).helper.checkMicrophonePermission()).toMatchObject({
      status: 'supported',
      state: 'granted',
      recovery: { required: false, canRequest: false, reason: 'none' },
    });

    stubNavigator({ permission: 'prompt' });
    expect((await (await makeRig()).helper.checkMicrophonePermission()).recovery).toMatchObject({
      required: true,
      canRequest: true,
      reason: 'permission-prompt',
    });

    stubNavigator({ permission: 'denied' });
    const denied = await (await makeRig()).helper.checkMicrophonePermission();
    expect(denied).toMatchObject({ status: 'supported', state: 'denied', recovery: { reason: 'permission-denied' } });
    expect(denied.recovery.steps.join(' ')).toContain('Allow microphone access');

    stubNavigator({ permission: 'unexpected' });
    expect((await (await makeRig()).helper.checkMicrophonePermission()).state).toBe('unknown');
  });

  it('reports permission queries the browser lacks or refuses as unsupported', async () => {
    stubNavigator({ noPermissions: true });
    const missing = await (await makeRig()).helper.checkMicrophonePermission();
    expect(missing).toMatchObject({
      status: 'unsupported',
      state: 'unknown',
      recovery: { reason: 'permission-query-unsupported', canRequest: true },
    });

    stubNavigator({ permission: new Error('refused') });
    expect((await (await makeRig()).helper.checkMicrophonePermission()).status).toBe('unsupported');
  });

  it('requests access once, releases the temporary stream, and reports unsupported without getUserMedia', async () => {
    stubNavigator({ permission: 'prompt' });
    const { helper, getUserMedia, tracks } = await makeRig();
    const granted = await helper.requestMicrophonePermission();
    expect(granted).toMatchObject({
      status: 'granted',
      permission: { state: 'granted' },
      recovery: { required: false, reason: 'none' },
    });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(tracks().every((track) => track.stopped)).toBe(true);

    stubNavigator({ permission: 'prompt' });
    const unsupported = await (await makeRig({ omitGetUserMedia: true })).helper.requestMicrophonePermission();
    expect(unsupported).toMatchObject({
      status: 'unsupported',
      recovery: { reason: 'unsupported', required: false },
    });
    expect('error' in unsupported).toBe(false);
  });

  it('maps a denied permission to 31401 with recovery steps, and does not try to open the microphone again', async () => {
    stubNavigator({ permission: 'denied' });
    const { helper, getUserMedia } = await makeRig();
    const denied = await helper.requestMicrophonePermission();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(denied.status).toBe('denied');
    expect(denied.error?.code).toBe(ErrorCode.MicrophonePermissionDenied);
    expect(denied.recovery.reason).toBe('permission-denied');
    expect(denied.recovery.canRequest).toBe(false);
    expect(denied.recovery.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(denied)).not.toContain('mic-secret');
  });

  it('maps browser refusals to 31401 or 31402 without device identifiers', async () => {
    stubNavigator({ permission: 'prompt' });
    const { helper, getUserMedia } = await makeRig();
    getUserMedia.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
    const blocked = await helper.requestMicrophonePermission();
    expect(blocked).toMatchObject({
      status: 'denied',
      error: { code: ErrorCode.MicrophonePermissionDenied },
      recovery: { reason: 'permission-denied' },
    });

    getUserMedia.mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'));
    const missing = await helper.requestMicrophonePermission();
    expect(missing).toMatchObject({
      status: 'failed',
      error: { code: ErrorCode.MicrophoneAcquisitionFailed },
      recovery: { reason: 'acquisition-failed', canRequest: true },
    });
    expect(JSON.stringify(missing)).not.toContain('headset-secret');

    expect(recoveryForPermission('granted').required).toBe(false);
    expect(microphoneRecovery(new Error('generic')).reason).toBe('acquisition-failed');
    expect(microphoneRecovery(voiceMLError(ErrorCode.MicrophonePermissionDenied)).reason).toBe('permission-denied');
  });
});

describe('microphone self-test', () => {
  it('measures a held microphone without stopping it, using the existing volume meter', async () => {
    installAudioContext({ level: 128 });
    stubNavigator({ permission: 'granted' });
    const rig = await makeRig({ holds: true });
    await rig.helper.setInputDevice('mic-secret');
    expect(rig.helper.inputDevice?.deviceId).toBe('mic-secret');
    const held = rig.helper.inputStream;
    expect(held).not.toBeNull();

    const result = await rig.helper.testMicrophone({ durationMs: 20 });

    expect(result.status).toBe('completed');
    expect(result.supported).toBe(true);
    expect(result.detected).toBe(true);
    expect(result.levels.peak).toBeCloseTo(128 / 255, 5);
    expect(result.levels.average).toBeCloseTo(128 / 255, 5);
    expect(result.levels.samples).toBeGreaterThan(0);
    expect(result.permission.state).toBe('granted');
    expect(rig.helper.inputStream).toBe(held);
    expect(rig.streams[0].getTracks()[0].stopped).toBe(false);
    expect(rig.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('opens and closes a temporary microphone, and reports silence as not detected', async () => {
    installAudioContext({ level: 0 });
    stubNavigator({ permission: 'prompt' });
    const rig = await makeRig();

    const result = await rig.helper.testMicrophone({ durationMs: 20 });

    expect(result.status).toBe('completed');
    expect(result.detected).toBe(false);
    expect(result.levels).toEqual({ average: 0, peak: 0, samples: result.levels.samples });
    expect(rig.getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(rig.streams[0].getTracks()[0].stopped).toBe(true);
  });

  it('does not diagnose a suspended audio meter as a silent microphone', async () => {
    installAudioContext({ suspended: true, staySuspended: true });
    stubNavigator({ permission: 'granted' });
    const rig = await makeRig();

    const result = await rig.helper.testMicrophone({ durationMs: 20 });

    expect(result.status).toBe('unsupported');
    expect(result.detected).toBe(false);
    expect(rig.streams[0].getTracks()[0].stopped).toBe(true);
  });

  it('uses the selected input constraints or a requested device without holding a stream', async () => {
    installAudioContext();
    stubNavigator({ permission: 'granted' });
    const rig = await makeRig();
    await rig.helper.setInputDevice('headset-secret');
    const selected = await rig.helper.testMicrophone({ durationMs: 20 });
    expect(selected.status).toBe('completed');
    expect(rig.getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'headset-secret' } } });

    await rig.helper.setAudioConstraints({ echoCancellation: false });
    await rig.helper.testMicrophone({ durationMs: 20, deviceId: 'headset-secret' });
    expect(rig.getUserMedia).toHaveBeenLastCalledWith({
      audio: { echoCancellation: false, deviceId: { exact: 'headset-secret' } },
    });
  });

  it('reports unsupported capabilities and refused audio meters without emulating them', async () => {
    stubNavigator({ permission: 'granted' });
    const unsupported = await makeRig({ omitGetUserMedia: true, outputSelection: false });
    expect(await unsupported.helper.testMicrophone({ durationMs: 20 })).toMatchObject({
      status: 'unsupported',
      supported: false,
      recovery: { reason: 'unsupported' },
    });
    expect(unsupported.getUserMedia).not.toHaveBeenCalled();

    vi.stubGlobal('AudioContext', undefined);
    const noMeter = await makeRig();
    expect(await noMeter.helper.testMicrophone({ durationMs: 20 })).toMatchObject({
      status: 'unsupported',
      supported: false,
    });
    expect(noMeter.getUserMedia).not.toHaveBeenCalled();

    installAudioContext({ sourceThrows: true });
    const failingMeter = await makeRig();
    const failedMeter = await failingMeter.helper.testMicrophone({ durationMs: 20 });
    expect(failedMeter.status).toBe('unsupported');
    expect(failingMeter.streams[0].getTracks()[0].stopped).toBe(true);
  });

  it('returns 31401 for a denied permission without calling getUserMedia, and maps capture failures', async () => {
    installAudioContext();
    stubNavigator({ permission: 'denied' });
    const deniedRig = await makeRig();
    const denied = await deniedRig.helper.testMicrophone({ durationMs: 20 });
    expect(denied).toMatchObject({
      status: 'failed',
      error: { code: ErrorCode.MicrophonePermissionDenied },
      recovery: { reason: 'permission-denied' },
    });
    expect(deniedRig.getUserMedia).not.toHaveBeenCalled();

    stubNavigator({ permission: 'prompt' });
    const rig = await makeRig();
    rig.getUserMedia.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
    const blocked = await rig.helper.testMicrophone({ durationMs: 20 });
    expect(blocked).toMatchObject({
      status: 'failed',
      permission: { state: 'denied' },
      error: { code: ErrorCode.MicrophonePermissionDenied },
    });

    rig.getUserMedia.mockRejectedValueOnce(new DOMException('busy', 'NotReadableError'));
    const busy = await rig.helper.testMicrophone({ durationMs: 20 });
    expect(busy).toMatchObject({
      status: 'failed',
      error: { code: ErrorCode.MicrophoneAcquisitionFailed },
      recovery: { reason: 'acquisition-failed' },
    });
  });

  it('validates its options and refuses to run after destroy', async () => {
    stubNavigator({ permission: 'granted' });
    const { helper } = await makeRig();

    await expect(helper.testMicrophone({ durationMs: 0 })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(helper.testMicrophone({ durationMs: Number.NaN })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(helper.testMicrophone({ durationMs: 20, deviceId: '' })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(testDuration(undefined)).toBe(1000);

    helper.destroy();
    await expect(helper.testMicrophone()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.requestMicrophonePermission()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.testOutput()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.runDiagnostics()).rejects.toBeInstanceOf(InvalidStateError);
  });
});

describe('output self-test', () => {
  it('plays the built-in tone on the default output when no speaker can be selected', async () => {
    stubNavigator();
    const audio = installAudio({ sink: false });
    const rig = await makeRig({ outputSelection: false, devices: [MIC, SPEAKER] });

    const result = await rig.helper.testOutput();

    expect(result).toEqual({
      status: 'completed',
      supported: true,
      device: 'default',
      outputSelection: 'unsupported',
    });
    expect(audio.instances).toHaveLength(1);
    expect(audio.instances[0].src.startsWith('data:audio/wav;base64,')).toBe(true);
    expect(audio.instances[0].paused).toBe(true);
    expect(audio.instances[0].currentTime).toBe(0);
  });

  it('plays through the selected speaker and an explicitly requested one', async () => {
    stubNavigator();
    const audio = installAudio();
    const rig = await makeRig();

    const selected = await rig.helper.testOutput();
    expect(selected).toEqual({
      status: 'completed',
      supported: true,
      device: 'selected',
      outputSelection: 'supported',
    });
    const selectedSpeaker = rig.helper.speakerDevices.get().values().next().value as MediaDeviceInfo;
    expect(audio.sinkCalls).toEqual([selectedSpeaker.deviceId]);
    expect(audio.instances[0].src.startsWith('data:audio/wav;base64,')).toBe(true);

    const explicit = await rig.helper.testOutput({ deviceId: 'desk-secret', soundUrl: 'https://example.test/tone.wav' });
    expect(explicit.status).toBe('completed');
    expect(audio.sinkCalls.at(-1)).toBe('desk-secret');
    expect(audio.instances.at(-1)?.src).toBe('https://example.test/tone.wav');
  });

  it('reports unsupported without playing when the browser cannot route or play a tone', async () => {
    stubNavigator();
    installAudio();
    const noSelection = await makeRig({ outputSelection: false, devices: [MIC, SPEAKER] });
    expect(await noSelection.helper.testOutput({ deviceId: 'speaker-secret' })).toEqual({
      status: 'unsupported',
      supported: false,
      device: 'selected',
      outputSelection: 'unsupported',
    });

    vi.stubGlobal('Audio', undefined);
    const noPlayback = await makeRig({ outputSelection: false, devices: [MIC] });
    expect(await noPlayback.helper.testOutput()).toEqual({
      status: 'unsupported',
      supported: false,
      device: 'default',
      outputSelection: 'unsupported',
    });
  });

  it('reports unsupported when the audio element cannot choose a sink, and failed tones with a generic error', async () => {
    stubNavigator();
    installAudio({ sink: false });
    const rig = await makeRig();
    expect(await rig.helper.testOutput({ deviceId: 'speaker-secret' })).toMatchObject({
      status: 'unsupported',
      supported: false,
      device: 'selected',
    });

    const errorAudio = installAudio({ mode: 'error' });
    const errorRig = await makeRig();
    const loadFailed = await errorRig.helper.testOutput({ deviceId: 'speaker-secret' });
    expect(loadFailed.status).toBe('failed');
    expect(loadFailed.error?.code).toBe(ErrorCode.MediaConnectionFailed);
    expect(loadFailed.error?.message).toContain('The test tone could not be played.');
    expect(loadFailed.error?.message).not.toContain('speaker-secret');
    expect(errorAudio.instances[0].paused).toBe(true);

    installAudio({ mode: 'play-reject' });
    const blockedRig = await makeRig();
    expect((await blockedRig.helper.testOutput()).status).toBe('failed');

    installAudio({ mode: 'throw' });
    const throwRig = await makeRig();
    expect((await throwRig.helper.testOutput()).status).toBe('failed');
  });

  it('validates its options', async () => {
    stubNavigator();
    const rig = await makeRig();
    await expect(rig.helper.testOutput({ deviceId: '' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(rig.helper.testOutput({ soundUrl: 42 as unknown as string })).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});

describe('device labels and diagnostics reports', () => {
  it('lists device labels without identifiers and labels unlabeled devices by position', async () => {
    stubNavigator({ permission: 'granted' });
    const labeled = await makeRig({ devices: [DEFAULT, MIC, DEFAULT_SPEAKER, SPEAKER] });
    const inventory = labeled.helper.listDevices();

    expect(inventory.microphones).toEqual([
      { kind: 'audioinput', label: 'Default Microphone', labelAvailable: true, isDefault: true },
      { kind: 'audioinput', label: 'Built-in Microphone', labelAvailable: true, isDefault: false },
    ]);
    expect(inventory.speakers).toEqual([
      { kind: 'audiooutput', label: 'Default Speaker', labelAvailable: true, isDefault: true },
      { kind: 'audiooutput', label: 'Desk Speaker', labelAvailable: true, isDefault: false },
    ]);
    expect(inventory.selectedInput).toBeNull();
    expect(inventory.selectedSpeakers).toHaveLength(1);
    expect(inventory.selectedSpeakers[0].label).toBe('Default Speaker');
    expect(inventory.labelsAvailable).toBe(true);
    expect(JSON.stringify(inventory)).not.toContain('mic-secret');
    expect(JSON.stringify(inventory)).not.toContain('speaker-secret');
    expect(JSON.stringify(inventory)).not.toContain('group-');
  });

  it('uses positional labels when the browser hides them, and describes selected devices without identifiers', async () => {
    stubNavigator({ permission: 'granted' });
    const hidden = await makeRig({ devices: [mediaDevice('audioinput', 'mic-secret'), mediaDevice('audiooutput', 'speaker-secret')] });
    const inventory = hidden.helper.listDevices();
    expect(inventory.microphones).toEqual([
      { kind: 'audioinput', label: 'Microphone 1', labelAvailable: false, isDefault: false },
    ]);
    expect(inventory.speakers[0]).toMatchObject({ label: 'Speaker 1', labelAvailable: false });
    expect(inventory.labelsAvailable).toBe(false);

    const selected = buildInventory(
      new Map([['mic-secret', mediaDevice('audioinput', 'mic-secret')]]),
      new Map(),
      {
        kind: 'audioinput',
        deviceId: 'gone-secret',
        label: '',
        groupId: 'group-gone',
        toJSON: () => ({}),
      } as MediaDeviceInfo,
      [{ kind: 'audiooutput', deviceId: 'also-gone', label: 'Gone Speaker', groupId: '' } as MediaDeviceInfo],
    );
    expect(selected.selectedInput).toMatchObject({ label: 'Microphone 1' });
    expect(selected.selectedSpeakers[0]).toMatchObject({ label: 'Gone Speaker', kind: 'audiooutput' });
  });

  it('collects a report without running tests, and keeps device identifiers out of it', async () => {
    installAudioContext();
    stubNavigator({ permission: 'granted' });
    const rig = await makeRig();
    const report: AudioDiagnosticsReport = await rig.helper.runDiagnostics();

    expect(report.capabilities.getUserMedia).toBe('supported');
    expect(report.permission.state).toBe('granted');
    expect(report.devices.microphones.map((each) => each.label)).toEqual(['Built-in Microphone', 'Headset Microphone', 'Default Microphone']);
    expect(report.muted).toBe(false);
    expect(report.timestamp).toBeGreaterThan(0);
    expect('inputTest' in report).toBe(false);
    expect('outputTest' in report).toBe(false);
    const text = JSON.stringify(report);
    expect(text).not.toContain('mic-secret');
    expect(text).not.toContain('headset-secret');
    expect(text).not.toContain('speaker-secret');
    expect(text).not.toContain('group-');
  });

  it('runs the requested self-tests and refreshes the permission and device inventory afterwards', async () => {
    installAudioContext({ level: 128 });
    installAudio({ sink: false });
    stubNavigator({ permission: 'prompt' });
    const rig = await makeRig({ outputSelection: false, devices: [MIC, SPEAKER] });

    const report = await rig.helper.runDiagnostics({ testInput: true, testOutput: true, durationMs: 20 });

    expect(report.inputTest).toMatchObject({ status: 'completed', detected: true, permission: { state: 'granted' } });
    expect(report.outputTest).toMatchObject({ status: 'completed', device: 'default' });
    expect(report.permission.state).toBe('granted');
    expect(rig.getUserMedia).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(report)).not.toContain('mic-secret');
    expect(JSON.stringify(report)).not.toContain('speaker-secret');

    await expect(rig.helper.runDiagnostics({ testInput: true, durationMs: -1 })).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('falls back when the selected microphone and speaker disappear, and reports the fallback without identifiers', async () => {
    installAudioContext();
    stubNavigator({ permission: 'granted' });
    const rig = await makeRig({ holds: true, devices: [DEFAULT, HEADSET, MIC, DEFAULT_SPEAKER, SPEAKER, DESK] });
    const lost: MediaDeviceInfo[][] = [];
    rig.helper.on('deviceChange', (devices) => lost.push(devices));
    await rig.helper.setInputDevice('headset-secret');
    await rig.helper.speakerDevices.set('speaker-secret');

    await rig.plug([DEFAULT, MIC, DEFAULT_SPEAKER, DESK]);
    await vi.waitFor(() => expect(rig.helper.inputDevice?.deviceId).toBe('default'));
    await settled();

    expect(lost[0].map((each) => each.deviceId)).toEqual(['headset-secret', 'speaker-secret']);
    expect([...rig.helper.speakerDevices.get()].map((each) => each.deviceId)).toEqual(['default']);
    const report = await rig.helper.runDiagnostics();
    expect(report.devices.selectedInput).toEqual({
      kind: 'audioinput',
      label: 'Default Microphone',
      labelAvailable: true,
      isDefault: true,
    });
    expect(report.devices.selectedSpeakers).toEqual([
      { kind: 'audiooutput', label: 'Default Speaker', labelAvailable: true, isDefault: true },
    ]);
    expect(JSON.stringify(report)).not.toContain('headset-secret');
    expect(JSON.stringify(report)).not.toContain('speaker-secret');
  });

  it('keeps mute state in sync and reports it', async () => {
    stubNavigator({ permission: 'granted' });
    const rig = await makeRig();
    expect(rig.helper.muted).toBe(false);
    rig.helper.syncCallMute(true);
    expect(rig.helper.muted).toBe(true);
    expect((await rig.helper.runDiagnostics()).muted).toBe(true);
    rig.helper.syncCallMute(false);
    expect(rig.helper.muted).toBe(false);
    rig.helper.destroy();
    rig.helper.syncCallMute(true);
    expect(rig.helper.muted).toBe(false);
  });
});

describe('hardware controls', () => {
  function fakeMediaSession() {
    const handlers = new Map<string, ((details: MediaSessionActionDetails) => void) | null>();
    const microphoneActivity: boolean[] = [];
    const session = {
      setActionHandler: vi.fn((action: string, handler: ((details: MediaSessionActionDetails) => void) | null) => {
        handlers.set(action, handler);
      }),
      setMicrophoneActive: vi.fn(async (active: boolean) => {
        microphoneActivity.push(active);
      }),
    };
    return { session, handlers, microphoneActivity };
  }

  it('registers the hardware controls the browser accepts and ignores the rest', () => {
    const { session, handlers } = fakeMediaSession();
    session.setActionHandler.mockImplementation((action: string, handler: ((details: MediaSessionActionDetails) => void) | null) => {
      if (action === 'hangup') {
        throw new TypeError('unsupported action');
      }
      handlers.set(action, handler);
    });
    vi.stubGlobal('navigator', { mediaSession: session });
    const controls = new HardwareControls();
    const toggles: boolean[] = [];
    let hungUp = 0;
    const registration: HardwareControlRegistration = controls.setHandlers({
      onToggleMute: (muted) => toggles.push(muted),
      onHangUp: () => {
        hungUp += 1;
      },
    });

    expect(registration).toEqual({
      status: 'supported',
      mediaSession: 'supported',
      actions: ['togglemicrophone'],
      unsupported: ['hangup'],
    });
    handlers.get('togglemicrophone')?.({ action: 'togglemicrophone' as MediaSessionAction });
    expect(toggles).toEqual([true]);
    expect(hungUp).toBe(0);

    controls.setMuted(true);
    expect(controls.isMuted).toBe(true);
    handlers.get('togglemicrophone')?.({ action: 'togglemicrophone' as MediaSessionAction });
    expect(toggles).toEqual([true, false]);

    controls.clear();
    expect(handlers.get('togglemicrophone')).toBeNull();
    expect(controls.isMuted).toBe(true);
  });

  it('reports unsupported without Media Session, and refuses to fake a control', () => {
    stubNavigator({ noPermissions: true, mediaSession: null });
    const controls = new HardwareControls();
    const handlers: HardwareControlHandlers = { onToggleMute: () => undefined, onHangUp: () => undefined };
    expect(controls.setHandlers(handlers)).toEqual({
      status: 'unsupported',
      mediaSession: 'unsupported',
      actions: [],
      unsupported: ['togglemicrophone', 'hangup'],
    });
    controls.setMuted(true);
    expect(controls.isMuted).toBe(true);
    expect(controls.capabilities).toEqual({
      mediaSession: 'unsupported',
      microphoneActivity: 'unsupported',
      bluetoothHeadsetControl: 'unsupported',
    });
  });

  it('registers hang-up-only handlers and reports when both requested actions are refused', () => {
    const { session, handlers } = fakeMediaSession();
    vi.stubGlobal('navigator', { mediaSession: session });
    const controls = new HardwareControls();
    const registration = controls.setHandlers({ onHangUp: () => undefined });
    expect(registration.actions).toEqual(['hangup']);
    expect(registration.status).toBe('supported');
    expect(typeof handlers.get('hangup')).toBe('function');
    expect(controls.setHandlers({})).toEqual({
      status: 'unsupported',
      mediaSession: 'supported',
      actions: [],
      unsupported: [],
    });

    session.setActionHandler.mockImplementation(() => {
      throw new TypeError('refused');
    });
    expect(controls.setHandlers({ onToggleMute: () => undefined })).toEqual({
      status: 'unsupported',
      mediaSession: 'supported',
      actions: [],
      unsupported: ['togglemicrophone'],
    });
  });

  it('syncs the system microphone indicator and survives a rejected or throwing call', async () => {
    const { session, microphoneActivity } = fakeMediaSession();
    vi.stubGlobal('navigator', { mediaSession: session });
    const controls = new HardwareControls();
    controls.setMuted(true);
    expect(microphoneActivity).toEqual([false]);
    controls.setMuted(false);
    expect(microphoneActivity).toEqual([false, true]);

    session.setMicrophoneActive.mockRejectedValueOnce(new Error('refused'));
    controls.setMuted(true);
    await Promise.resolve();

    vi.stubGlobal('navigator', {
      mediaSession: {
        setActionHandler: vi.fn(),
        setMicrophoneActive: () => {
          throw new Error('gesture required');
        },
      },
    });
    expect(() => controls.setMuted(false)).not.toThrow();

    const withoutActivitySession = { setActionHandler: vi.fn() };
    vi.stubGlobal('navigator', { mediaSession: withoutActivitySession });
    expect(controls.capabilities.microphoneActivity).toBe('unsupported');
    controls.setMuted(true);
  });

  it('survives a media session that throws while clearing handlers', () => {
    const session = {
      setActionHandler: vi.fn((action: string) => {
        if (action === 'togglemicrophone') {
          // First registration works; clearing throws.
          if (session.setActionHandler.mock.calls.length > 1) {
            throw new Error('gone');
          }
          return;
        }
      }),
      setMicrophoneActive: vi.fn(async () => undefined),
    };
    vi.stubGlobal('navigator', { mediaSession: session });
    const controls = new HardwareControls();
    controls.setHandlers({ onToggleMute: () => undefined });
    expect(() => controls.clear()).not.toThrow();
  });

  it('keeps the LevelMeter utility honest about its context state', () => {
    installAudioContext({ suspended: true });
    const meter = LevelMeter.create(fakeStream().stream as unknown as MediaStream);
    expect(meter).toBeDefined();
    expect(meter?.running).toBe(true);
    meter?.close();

    installAudioContext({ refusing: true });
    expect(LevelMeter.create(fakeStream().stream as unknown as MediaStream)).toBeUndefined();

    installAudioContext({ sourceThrows: true });
    expect(LevelMeter.create(fakeStream().stream as unknown as MediaStream)).toBeUndefined();
  });
});

describe('mute synchronization with calls', () => {
  it('keeps audio.muted and the system microphone indicator in sync through hardware controls and call.mute()', async () => {
    class Element {
      setSinkId(): void {}
    }
    vi.stubGlobal('HTMLAudioElement', Element);
    const activity: boolean[] = [];
    const handlers = new Map<string, ((details: MediaSessionActionDetails) => void) | null>();
    const mediaSession = {
      setActionHandler: vi.fn((action: string, handler: ((details: MediaSessionActionDetails) => void) | null) => {
        handlers.set(action, handler);
      }),
      setMicrophoneActive: vi.fn(async (active: boolean) => {
        activity.push(active);
      }),
    };
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [MIC, SPEAKER]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      mediaSession,
    });

    class AudioTransport extends FakeTransport {
      async useInput(): Promise<void> {}
      async useOutput(): Promise<void> {}
    }
    const transport = new AudioTransport();
    const device = new Device(
      tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600),
      { transport },
    );
    try {
      const audio = device.audio!;
      await settled();
      const call = await device.connect({ params: { To: 'client:bob' } });
      transport.calls[0].answer();
      expect(call.status()).toBe('open');
      expect(audio.muted).toBe(false);

      const registration = audio.hardwareControls.setHandlers({
        onToggleMute: (muted) => call.mute(muted),
        onHangUp: () => call.disconnect(),
      });
      expect(registration).toEqual({
        status: 'supported',
        mediaSession: 'supported',
        actions: ['togglemicrophone', 'hangup'],
        unsupported: [],
      });

      handlers.get('togglemicrophone')?.({ action: 'togglemicrophone' as MediaSessionAction });
      expect(call.isMuted()).toBe(true);
      expect(audio.muted).toBe(true);
      expect(activity).toEqual([false]);

      handlers.get('togglemicrophone')?.({ action: 'togglemicrophone' as MediaSessionAction });
      expect(call.isMuted()).toBe(false);
      expect(audio.muted).toBe(false);
      expect(activity).toEqual([false, true]);

      call.mute(true);
      call.mute(true);
      expect(audio.muted).toBe(true);
      expect(activity).toEqual([false, true, false]);

      call.disconnect();
      expect(audio.muted).toBe(false);
      expect(activity).toEqual([false, true, false, true]);
      audio.hardwareControls.clear();
    } finally {
      device.destroy();
    }
  });
});
