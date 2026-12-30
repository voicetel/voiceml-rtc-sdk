// Meeting media: the capability report, browser-side camera selection,
// unsupported video/screen-share/handoff controls, audio fallback when a
// control is refused, and complete cleanup of every capture track.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { InvalidArgumentError, InvalidStateError } from '../src/errors.js';
import { MeetingMedia } from '../src/media/meeting.js';
import type { DeviceEvents } from '../src/device.js';
import { FakeTransport, flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');

class Track {
  enabled = true;
  stopped = false;
  constructor(readonly kind: 'audio' | 'video', readonly source: string) {}
  stop(): void {
    this.stopped = true;
  }
}

class Stream {
  constructor(private readonly tracks: Track[]) {}
  getTracks(): Track[] {
    return [...this.tracks];
  }
  getVideoTracks(): Track[] {
    return this.tracks.filter(({ kind }) => kind === 'video');
  }
  getAudioTracks(): Track[] {
    return this.tracks.filter(({ kind }) => kind === 'audio');
  }
  addTrack(track: Track): void {
    if (!this.tracks.includes(track)) {
      this.tracks.push(track);
    }
  }
  removeTrack(track: Track): void {
    const index = this.tracks.indexOf(track);
    if (index >= 0) {
      this.tracks.splice(index, 1);
    }
  }
  clone(): Stream {
    return new Stream(this.tracks.map(({ kind, source }) => new Track(kind, `${source}-clone`)));
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

interface DeviceInfo {
  deviceId: string;
  kind: MediaDeviceKind;
  label: string;
  groupId: string;
}

function mediaInfo(deviceId: string, kind: MediaDeviceKind = 'videoinput', label = deviceId): DeviceInfo {
  return { deviceId, kind, label, groupId: `group-${deviceId}` };
}

interface CameraRig {
  media: MediaDevices;
  listeners: Map<string, Set<() => void>>;
  devices: DeviceInfo[];
  enumerateError: unknown;
  getUserMedia: ReturnType<typeof vi.fn>;
  getDisplayMedia: ReturnType<typeof vi.fn>;
  fireDeviceChange(): void;
}

function cameraRig(options: { withGetDisplayMedia?: boolean } = {}): CameraRig {
  const listeners = new Map<string, Set<() => void>>();
  const rig: CameraRig = {
    devices: [mediaInfo('cam-1', 'videoinput', 'Front'), mediaInfo('cam-2', 'videoinput', 'Back'), mediaInfo('mic-1', 'audioinput', 'Mic')],
    listeners,
    enumerateError: undefined,
    getUserMedia: vi.fn(),
    getDisplayMedia: vi.fn(),
    media: undefined as unknown as MediaDevices,
    fireDeviceChange(): void {
      for (const listener of [...(listeners.get('devicechange') ?? [])]) {
        listener();
      }
    },
  };

  const media = {
    enumerateDevices: vi.fn(async () => {
      if (rig.enumerateError !== undefined) {
        throw rig.enumerateError;
      }
      return rig.devices;
    }),
    getUserMedia: rig.getUserMedia,
    addEventListener: (name: string, listener: () => void): void => {
      let set = listeners.get(name);
      if (!set) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(listener);
    },
    removeEventListener: (name: string, listener: () => void): void => {
      listeners.get(name)?.delete(listener);
    },
  } as unknown as MediaDevices;

  if (options.withGetDisplayMedia !== false) {
    (media as unknown as { getDisplayMedia: unknown }).getDisplayMedia = rig.getDisplayMedia;
  }

  rig.media = media;
  return rig;
}

function streamOf(...tracks: Track[]): MediaStream {
  return new Stream(tracks) as unknown as MediaStream;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

const cameras: MeetingMedia[] = [];
const devices: Device[] = [];

function meetingFor(media: MediaDevices | undefined, transportVideo = false): MeetingMedia {
  const meeting = new MeetingMedia(media, transportVideo);
  cameras.push(meeting);
  return meeting;
}

function deviceWith(transport: FakeTransport, media: MediaDevices | undefined): Device {
  if (media !== undefined) {
    vi.stubGlobal('navigator', { userAgent: '', mediaDevices: media });
  }
  const device = new Device(TOKEN, { transport });
  devices.push(device);
  return device;
}

function videoTransport(): FakeTransport {
  return Object.assign(new FakeTransport(), { capabilities: { video: true } });
}

beforeEach(() => {
  vi.stubGlobal('RTCPeerConnection', class {});
});

afterEach(() => {
  cameras.splice(0).forEach((meeting) => meeting.destroy());
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('capability report', () => {
  it('reports every control unsupported in an environment without browser media APIs', () => {
    const meeting = meetingFor(undefined);
    const report = meeting.capabilities();

    expect(report.cameraSelection.status).toBe('unsupported');
    expect(report.cameraSelection.reason).toContain('camera device selection');
    expect(report.video.status).toBe('unsupported');
    expect(report.video.reason).toContain('browser');
    expect(report.screenShare.status).toBe('unsupported');
    expect(report.screenShare.reason).toContain('screen capture');
    expect(report.meetingHandoff.status).toBe('unsupported');
    expect(report.meetingHandoff.reason).toContain('meeting service');
  });

  it('reports camera selection supported in a browser with media devices, and call media unsupported by the transport', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    const report = meeting.capabilities();

    expect(report.cameraSelection).toEqual({ status: 'supported' });
    expect(report.video).toEqual({
      status: 'unsupported',
      reason: expect.stringContaining('does not support camera video'),
    });
    expect(report.screenShare).toEqual({
      status: 'unsupported',
      reason: expect.stringContaining('not supported'),
    });
    expect(report.meetingHandoff).toEqual({
      status: 'unsupported',
      reason: expect.stringContaining('meeting service'),
    });
    expect([...meeting.availableCameras.keys()]).toEqual(['cam-1', 'cam-2']);
    expect(meeting.camera).toBeNull();
  });

  it('reports camera video supported when both browser capture and the transport allow it', () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media, true);

    expect(meeting.capabilities().video).toEqual({ status: 'supported' });
  });

  it('names the browser reason for screen share when getDisplayMedia is absent', () => {
    const rig = cameraRig({ withGetDisplayMedia: false });
    const meeting = meetingFor(rig.media);

    expect(meeting.capabilities().screenShare).toEqual({
      status: 'unsupported',
      reason: expect.stringContaining('getDisplayMedia'),
    });
  });

  it('returns a fresh report each time, so a caller cannot change what the next read says', () => {
    const meeting = meetingFor(undefined);
    const first = meeting.capabilities();
    first.video.status = 'supported';
    first.video.reason = 'changed';

    expect(meeting.capabilities().video.status).toBe('unsupported');
    expect(meeting.capabilities().video.reason).not.toBe('changed');
  });
});

describe('camera list', () => {
  it('reads video inputs only, ignores enumeration failures, and follows device changes', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    const events: MediaDeviceInfo[][] = [];
    meeting.on('deviceChange', (lost) => events.push(lost));
    await flush();

    expect([...meeting.availableCameras.values()].map(({ label }) => label)).toEqual(['Front', 'Back']);

    rig.devices = [mediaInfo('cam-1', 'videoinput', 'Front'), mediaInfo('cam-3', 'videoinput', 'Side')];
    rig.fireDeviceChange();
    await flush();

    expect([...meeting.availableCameras.keys()]).toEqual(['cam-1', 'cam-3']);
    expect(events).toEqual([[]]);

    // An unchanged reading raises no event.
    await meeting.refreshCameras();
    expect(events).toEqual([[]]);

    // An enumeration that fails leaves the list as it was.
    rig.enumerateError = new Error('enumeration unavailable');
    await meeting.refreshCameras();
    expect([...meeting.availableCameras.keys()]).toEqual(['cam-1', 'cam-3']);
  });

  it('clears a selected camera that was taken out and reports it with deviceChange', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    rig.getUserMedia.mockResolvedValueOnce(streamOf(new Track('video', 'probe')));
    await meeting.selectCamera('cam-2');
    expect(meeting.camera?.deviceId).toBe('cam-2');

    const events: MediaDeviceInfo[][] = [];
    meeting.on('deviceChange', (lost) => events.push(lost));
    rig.devices = [mediaInfo('cam-1', 'videoinput', 'Front')];
    await meeting.refreshCameras();

    expect(meeting.camera).toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0].map(({ deviceId }) => deviceId)).toEqual(['cam-2']);
  });

  it('does nothing after destroy, including for an enumeration that lands late', async () => {
    const rig = cameraRig();
    const pending = deferred<DeviceInfo[]>();
    (rig.media.enumerateDevices as ReturnType<typeof vi.fn>).mockImplementationOnce(() => pending.promise);
    const meeting = meetingFor(rig.media);
    meeting.destroy();

    pending.resolve([mediaInfo('cam-9')]);
    await flush();

    expect(meeting.availableCameras.size).toBe(0);
    expect(rig.listeners.get('devicechange')?.size ?? 0).toBe(0);
  });
});

describe('camera selection', () => {
  it('reports unsupported and never prompts when the browser cannot select cameras', async () => {
    const rig = cameraRig();
    delete (rig.media as unknown as { getUserMedia?: unknown }).getUserMedia;
    const meeting = meetingFor(rig.media);

    const result = await meeting.selectCamera('cam-1');
    expect(result.status).toBe('unsupported');
    expect(result.reason).toContain('camera device selection');
    expect(meeting.camera).toBeNull();
  });

  it('verifies the chosen camera, stops every probe track before resolving, and keeps it selected', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    const video = new Track('video', 'cam-2');
    const audio = new Track('audio', 'cam-2-mic');
    const stream = streamOf(video, audio);
    rig.getUserMedia.mockResolvedValueOnce(stream);

    const result = await meeting.selectCamera('cam-2');

    expect(result).toEqual({ status: 'supported' });
    expect(meeting.camera?.deviceId).toBe('cam-2');
    expect(rig.getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: { deviceId: { exact: 'cam-2' } },
    });
    expect(video.stopped).toBe(true);
    expect(audio.stopped).toBe(true);
  });

  it('refreshes the list when the chosen camera was plugged in since the last reading', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    rig.devices = [...rig.devices, mediaInfo('cam-3', 'videoinput', 'Side')];
    rig.getUserMedia.mockResolvedValueOnce(streamOf(new Track('video', 'probe')));

    await expect(meeting.selectCamera('cam-3')).resolves.toEqual({ status: 'supported' });
    expect(meeting.camera?.deviceId).toBe('cam-3');
  });

  it.each(['', 'missing', 42 as unknown as string])('rejects an invalid or unknown camera ID: %j', async (deviceId) => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();

    if (deviceId === '') {
      await expect(meeting.selectCamera(deviceId)).rejects.toThrow(InvalidArgumentError);
    } else if (typeof deviceId === 'string') {
      await expect(meeting.selectCamera(deviceId)).rejects.toThrow(`Camera not found: ${deviceId}`);
    } else {
      await expect(meeting.selectCamera(deviceId)).rejects.toThrow(InvalidArgumentError);
    }
    expect(rig.getUserMedia).not.toHaveBeenCalled();
  });

  it.each([
    ['NotAllowedError', 'denied'],
    ['PermissionDeniedError', 'denied'],
    ['SecurityError', 'denied'],
    ['NotFoundError', 'failed'],
    ['DevicesNotFoundError', 'failed'],
    ['NotReadableError', 'failed'],
  ])('maps a %s capture failure to %s and keeps the previous camera', async (name, status) => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    rig.getUserMedia.mockResolvedValueOnce(streamOf(new Track('video', 'first')));
    await meeting.selectCamera('cam-1');
    const failure = Object.assign(new Error('capture failed'), { name });
    rig.getUserMedia.mockRejectedValueOnce(failure);

    const result = await meeting.selectCamera('cam-2');

    expect(result.status).toBe(status);
    expect(result.reason?.toLowerCase()).toContain('camera');
    expect(result.originalError).toBe(failure);
    expect(meeting.camera?.deviceId).toBe('cam-1');
  });

  it('maps the legacy permission code 31208 to denied', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    const failure = Object.assign(new Error('denied'), { name: 'NotSupportedError', code: 31208 });
    rig.getUserMedia.mockRejectedValueOnce(failure);

    const result = await meeting.selectCamera('cam-1');
    expect(result.status).toBe('denied');
    expect(result.originalError).toBe(failure);
  });

  it('stops a probe stream that lands after the device is destroyed, and rejects', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    const pending = deferred<MediaStream>();
    rig.getUserMedia.mockReturnValueOnce(pending.promise);
    const selection = meeting.selectCamera('cam-1');
    await flush();

    meeting.destroy();
    const track = new Track('video', 'late');
    pending.resolve(streamOf(track));

    await expect(selection).rejects.toThrow(InvalidStateError);
    expect(track.stopped).toBe(true);
    expect(meeting.camera).toBeNull();
  });

  it('rejects a selection when the device is already destroyed', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    meeting.destroy();
    await expect(meeting.selectCamera('cam-1')).rejects.toThrow(InvalidStateError);
    await expect(meeting.unsetCamera()).rejects.toThrow(InvalidStateError);
  });

  it('clears the selected camera with unsetCamera without opening or stopping anything else', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    rig.getUserMedia.mockResolvedValueOnce(streamOf(new Track('video', 'probe')));
    await meeting.selectCamera('cam-1');
    const calls = rig.getUserMedia.mock.calls.length;

    await meeting.unsetCamera();
    expect(meeting.camera).toBeNull();
    expect(rig.getUserMedia.mock.calls.length).toBe(calls);
  });

  it('serializes selections so the last choice stays, stopping every probe', async () => {
    const rig = cameraRig();
    const meeting = meetingFor(rig.media);
    await flush();
    const firstPending = deferred<MediaStream>();
    const secondPending = deferred<MediaStream>();
    rig.getUserMedia.mockReturnValueOnce(firstPending.promise).mockReturnValueOnce(secondPending.promise);

    const first = meeting.selectCamera('cam-1');
    const second = meeting.selectCamera('cam-2');
    await flush();
    const firstTrack = new Track('video', 'first');
    firstPending.resolve(streamOf(firstTrack));
    await expect(first).resolves.toEqual({ status: 'supported' });
    const secondTrack = new Track('video', 'second');
    secondPending.resolve(streamOf(secondTrack));

    await expect(second).resolves.toEqual({ status: 'supported' });
    expect(firstTrack.stopped).toBe(true);
    expect(secondTrack.stopped).toBe(true);
    expect(meeting.camera?.deviceId).toBe('cam-2');
  });
});

describe('camera video', () => {
  async function openVideoCall(rig: CameraRig) {
    const transport = videoTransport();
    const device = deviceWith(transport, rig.media);
    const call = await device.connect({ params: { To: 'client:bob' } });
    const media = transport.calls[0];
    media.answer();
    const audio = new Track('audio', 'mic');
    media.localStream = streamOf(audio);
    return { transport, device, call, media, audio };
  }

  it('starts the selected camera with a video-only capture, preserves audio, and stops idempotently', async () => {
    const rig = cameraRig();
    const { device, call, media, audio } = await openVideoCall(rig);
    await flush();
    rig.getUserMedia.mockResolvedValueOnce(streamOf(new Track('video', 'probe')));
    await device.meeting.selectCamera('cam-2');
    const camera = new Track('video', 'camera');
    const unexpectedMic = new Track('audio', 'camera-mic');
    const extraCamera = new Track('video', 'extra-camera');
    rig.getUserMedia.mockResolvedValueOnce(streamOf(camera, unexpectedMic, extraCamera));

    const started = await device.meeting.startVideo(call);

    expect(started).toEqual({ status: 'supported' });
    expect(rig.getUserMedia).toHaveBeenNthCalledWith(2, {
      audio: false,
      video: { deviceId: { exact: 'cam-2' } },
    });
    expect(media.videoStarts).toEqual([camera]);
    expect(device.meeting.getVideoTracks(call)).toEqual([camera]);
    expect(unexpectedMic.stopped).toBe(true);
    expect(extraCamera.stopped).toBe(true);
    expect(camera.stopped).toBe(false);
    expect(audio.stopped).toBe(false);

    // Already-active video does not acquire or renegotiate again.
    await expect(device.meeting.startVideo(call)).resolves.toEqual({ status: 'supported' });
    expect(rig.getUserMedia).toHaveBeenCalledTimes(2);
    expect(media.videoStarts).toHaveLength(1);

    await device.meeting.stopVideo(call);
    await device.meeting.stopVideo(call);
    expect(media.videoStops).toEqual([camera]);
    expect(camera.stopped).toBe(true);
    expect(device.meeting.getVideoTracks(call)).toEqual([]);
    expect(call.status()).toBe('open');
    expect(audio.enabled).toBe(true);
    expect(audio.stopped).toBe(false);
  });

  it('uses the default camera when none was selected and can start again after stopping', async () => {
    const rig = cameraRig();
    const { device, call, media } = await openVideoCall(rig);
    const first = new Track('video', 'first');
    const second = new Track('video', 'second');
    rig.getUserMedia.mockResolvedValueOnce(streamOf(first)).mockResolvedValueOnce(streamOf(second));

    await expect(device.meeting.startVideo(call)).resolves.toEqual({ status: 'supported' });
    expect(rig.getUserMedia).toHaveBeenCalledWith({ audio: false, video: true });
    await device.meeting.stopVideo(call);
    await expect(device.meeting.startVideo(call)).resolves.toEqual({ status: 'supported' });

    expect(media.videoStarts).toEqual([first, second]);
    expect(first.stopped).toBe(true);
    expect(second.stopped).toBe(false);
  });

  it('replaces a camera that ended by itself while it was on the call', async () => {
    const rig = cameraRig();
    const { device, call, media } = await openVideoCall(rig);
    const unplugged = Object.assign(new Track('video', 'unplugged'), { readyState: 'live' });
    const next = new Track('video', 'next');
    rig.getUserMedia.mockResolvedValueOnce(streamOf(unplugged)).mockResolvedValueOnce(streamOf(next));
    await device.meeting.startVideo(call);
    await expect(device.meeting.startVideo(call)).resolves.toEqual({ status: 'supported' });
    expect(media.videoStarts).toEqual([unplugged]);

    unplugged.readyState = 'ended';
    await expect(device.meeting.startVideo(call)).resolves.toEqual({ status: 'supported' });
    expect(media.videoStops).toEqual([unplugged]);
    expect(media.videoStarts).toEqual([unplugged, next]);
    expect(device.meeting.getVideoTracks(call)).toEqual([next]);

    // The disconnect listener of the camera that ended is gone with it.
    call.disconnect();
    await flush();
    expect(next.stopped).toBe(true);
  });

  it('maps camera permission denial without touching the call or its audio', async () => {
    const rig = cameraRig();
    const { device, call, media, audio } = await openVideoCall(rig);
    const failure = new DOMException('Permission denied', 'NotAllowedError');
    rig.getUserMedia.mockRejectedValueOnce(failure);

    const result = await device.meeting.startVideo(call);

    expect(result).toEqual({
      status: 'denied',
      reason: expect.stringContaining('Camera permission was denied'),
      originalError: failure,
    });
    expect(media.videoStarts).toEqual([]);
    expect(call.status()).toBe('open');
    expect(audio.enabled).toBe(true);
    expect(audio.stopped).toBe(false);
  });

  it('rolls back and stops the camera when the transport refuses the video change', async () => {
    const rig = cameraRig();
    const { device, call, media, audio } = await openVideoCall(rig);
    const camera = new Track('video', 'camera');
    const failure = new Error('re-INVITE rejected');
    rig.getUserMedia.mockResolvedValueOnce(streamOf(camera));
    media.videoError = failure;

    const result = await device.meeting.startVideo(call);

    expect(result).toEqual({
      status: 'failed',
      reason: expect.stringContaining('audio call is unchanged'),
      originalError: failure,
    });
    expect(camera.stopped).toBe(true);
    expect(device.meeting.getVideoTracks(call)).toEqual([]);
    expect(call.status()).toBe('open');
    expect(audio.stopped).toBe(false);

    // A later stop has nothing left to change after the rollback.
    await device.meeting.stopVideo(call);
    expect(media.videoStops).toEqual([]);
  });

  it('does not prompt for a call that is not open', async () => {
    const rig = cameraRig();
    const { device, call, media } = await openVideoCall(rig);
    media.hangUp();
    expect(call.status()).toBe('closed');

    const result = await device.meeting.startVideo(call);

    expect(result).toEqual({ status: 'failed', reason: expect.stringContaining('open call') });
    expect(rig.getUserMedia).not.toHaveBeenCalled();
  });

  it('stops a capture that arrives after the call ends', async () => {
    const rig = cameraRig();
    const { device, call, media, audio } = await openVideoCall(rig);
    const pending = deferred<MediaStream>();
    rig.getUserMedia.mockReturnValueOnce(pending.promise);
    const starting = device.meeting.startVideo(call);
    await flush();

    media.hangUp();
    const late = new Track('video', 'late');
    pending.resolve(streamOf(late));

    await expect(starting).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining('open call') });
    expect(late.stopped).toBe(true);
    expect(media.videoStarts).toEqual([]);
    expect(audio.stopped).toBe(false);
  });

  it('stops active and late camera tracks when the device is destroyed', async () => {
    const rig = cameraRig();
    const first = await openVideoCall(rig);
    const active = new Track('video', 'active');
    rig.getUserMedia.mockResolvedValueOnce(streamOf(active));
    await first.device.meeting.startVideo(first.call);

    first.device.destroy();
    expect(active.stopped).toBe(true);

    const rig2 = cameraRig();
    const second = await openVideoCall(rig2);
    const pending = deferred<MediaStream>();
    rig2.getUserMedia.mockReturnValueOnce(pending.promise);
    const starting = second.device.meeting.startVideo(second.call);
    await flush();
    second.device.destroy();
    const late = new Track('video', 'late');
    pending.resolve(streamOf(late));

    await expect(starting).rejects.toThrow(InvalidStateError);
    expect(late.stopped).toBe(true);
  });
});

describe('video, screen share and meeting handoff', () => {
  it('report unsupported, never prompt, and leave an audio call open through a reconnect', async () => {
    const rig = cameraRig();
    const transport = new FakeTransport();
    const device = deviceWith(transport, rig.media);
    await device.register();
    const call = await device.connect({ params: { To: 'client:bob' } });
    const media = transport.calls[0];
    media.answer();
    const audio = new Track('audio', 'mic');
    media.localStream = streamOf(audio) as unknown as MediaStream;

    const events: string[] = [];
    call.on('reconnecting', () => events.push('reconnecting'));
    call.on('reconnected', () => events.push('reconnected'));
    call.on('disconnect', () => events.push('disconnect'));

    const video = await device.meeting.startVideo(call);
    const share = await device.meeting.startScreenShare(call);
    const handoff = await device.meeting.handoff(call);
    await device.meeting.stopVideo(call);
    await device.meeting.stopScreenShare(call);

    expect(video.status).toBe('unsupported');
    expect(share.status).toBe('unsupported');
    expect(handoff.status).toBe('unsupported');
    expect(rig.getUserMedia).not.toHaveBeenCalled();
    expect(rig.getDisplayMedia).not.toHaveBeenCalled();
    expect(call.status()).toBe('open');
    expect(audio.enabled).toBe(true);
    expect(audio.stopped).toBe(false);
    expect(events).toEqual([]);

    media.reconnect();
    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(call.status()).toBe('open');
    expect(audio.stopped).toBe(false);
  });

  it('reports video tracks from the call local stream and no screen-share tracks', async () => {
    const rig = cameraRig();
    const transport = new FakeTransport();
    const device = deviceWith(transport, rig.media);
    const call = await device.connect({ params: { To: 'client:bob' } });
    const media = transport.calls[0];
    media.answer();

    expect(device.meeting.getVideoTracks(call)).toEqual([]);
    expect(device.meeting.getScreenShareTracks(call)).toEqual([]);

    const audio = new Track('audio', 'mic');
    const video = new Track('video', 'camera');
    media.localStream = streamOf(audio, video) as unknown as MediaStream;

    expect(device.meeting.getVideoTracks(call)).toContain(video);
    expect(device.meeting.getVideoTracks(call)).not.toContain(audio);
    expect(device.meeting.getScreenShareTracks(call)).toEqual([]);

    const remoteVideo = new Track('video', 'remote-camera');
    media.remoteStream = streamOf(new Track('audio', 'remote-mic'), remoteVideo);
    expect(call.getRemoteStream()?.getVideoTracks()).toEqual([remoteVideo]);
    expect(call.getRemoteStream()?.getAudioTracks()).toHaveLength(1);
  });

  it('keeps the call audio when camera permission is denied', async () => {
    const rig = cameraRig();
    const transport = new FakeTransport();
    const device = deviceWith(transport, rig.media);
    await device.register();
    const call = await device.connect({ params: { To: 'client:bob' } });
    const media = transport.calls[0];
    media.answer();
    const audio = new Track('audio', 'mic');
    media.localStream = streamOf(audio) as unknown as MediaStream;
    await flush();
    rig.getUserMedia.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));

    const result = await device.meeting.selectCamera('cam-1');

    expect(result.status).toBe('denied');
    expect(result.reason).toContain('Camera permission was denied');
    expect(call.status()).toBe('open');
    expect(audio.enabled).toBe(true);
    expect(audio.stopped).toBe(false);
    expect(device.meeting.camera).toBeNull();
  });
});

describe('device lifecycle', () => {
  it('exposes device.meeting and destroys it with the device', async () => {
    const rig = cameraRig();
    const transport = new FakeTransport();
    const device = deviceWith(transport, rig.media);
    const seen: string[] = [];
    device.on('destroyed', (() => seen.push('destroyed')) as DeviceEvents['destroyed']);
    await flush();
    rig.getUserMedia.mockResolvedValueOnce(streamOf(new Track('video', 'probe')));
    await device.meeting.selectCamera('cam-1');
    expect(device.meeting.camera?.deviceId).toBe('cam-1');

    device.destroy();

    expect(seen).toEqual(['destroyed']);
    expect(device.meeting.camera).toBeNull();
    expect(device.meeting.availableCameras.size).toBe(0);
    expect(rig.listeners.get('devicechange')?.size ?? 0).toBe(0);
    await expect(device.meeting.selectCamera('cam-1')).rejects.toThrow(InvalidStateError);
  });

  it('cleans up a pending camera probe when the device is destroyed', async () => {
    const rig = cameraRig();
    const transport = new FakeTransport();
    const device = deviceWith(transport, rig.media);
    await flush();
    const pending = deferred<MediaStream>();
    rig.getUserMedia.mockReturnValueOnce(pending.promise);
    const selection = device.meeting.selectCamera('cam-1');
    await flush();

    device.destroy();
    const track = new Track('video', 'late');
    pending.resolve(streamOf(track));

    await expect(selection).rejects.toThrow(InvalidStateError);
    expect(track.stopped).toBe(true);
  });

  it('leaves no camera open and exposes meeting capabilities even without browser media APIs', async () => {
    const transport = new FakeTransport();
    const device = deviceWith(transport, undefined);
    await flushMicrotasks();

    expect(device.meeting.capabilities().video.status).toBe('unsupported');
    expect(device.meeting.getScreenShareTracks(await device.connect({ params: { To: 'client:bob' } }))).toEqual([]);
  });
});
