import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cameraConstraints,
  microphoneConstraints,
  previewCameraConstraints,
} from '../../src/meeting/devices.js';
import {
  adoptPreviewTrack,
  createMeetingPreview,
  PREVIEW_LEVEL_INTERVAL_MS,
} from '../../src/meeting/preview.js';
import type { MeetingDeviceInfo, MeetingPolicy, MeetingPreview } from '../../src/meeting/types.js';
import { FakeMediaDevices, FakeMediaStream, FakeMediaTrack } from '../helpers/fake-meeting-media.js';

function namedError(name: string, message = name): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

function rig(): { media: FakeMediaDevices; preview: MeetingPreview } {
  const media = new FakeMediaDevices();
  vi.stubGlobal('navigator', { mediaDevices: media });
  vi.stubGlobal('MediaStream', FakeMediaStream);
  return { media, preview: createMeetingPreview() };
}

function audioReply(id = 'mic'): { stream: FakeMediaStream; track: FakeMediaTrack } {
  const track = new FakeMediaTrack('audio', id);
  return { stream: new FakeMediaStream([track]), track };
}

function videoReply(id = 'camera'): { stream: FakeMediaStream; track: FakeMediaTrack } {
  const track = new FakeMediaTrack('video', id);
  return { stream: new FakeMediaStream([track]), track };
}

function policy(): MeetingPolicy {
  return {
    camera: {
      high: { rid: 'h', width: 640, height: 360, frameRate: 24, maxBitrate: 400_000 },
      low: { rid: 'l', width: 320, height: 180, frameRate: 15, maxBitrate: 120_000 },
    },
    screen: { rid: 'h', width: 1280, height: 720, frameRate: 5, maxBitrate: 500_000 },
    microphone: { codec: 'opus', maxBitrate: 32_000, dtx: true },
    maxHighLayers: { camera: 1, screen: 1 },
    budgetMode: 'normal',
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('meeting preview capture', () => {
  it('captures microphone and camera with publisher constraints, exposes live tracks and stops them', async () => {
    const { media, preview } = rig();
    const extraAudio = new FakeMediaTrack('audio', 'extra-audio');
    const microphone = audioReply();
    media.queueAudio(new FakeMediaStream([microphone.track, extraAudio]));
    expect(preview.microphone).toBeNull();
    expect(preview.camera).toBeNull();
    expect(preview.stream.getTracks()).toEqual([]);

    await expect(preview.startMicrophone('mic-2')).resolves.toEqual({ status: 'ok' });
    expect(media.calls[0]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: microphoneConstraints('mic-2'), video: false },
    });
    expect(preview.microphone).toBe(microphone.track);
    expect(preview.stream.getTracks()).toEqual([microphone.track]);
    expect(extraAudio.stopCount).toBe(1);
    await expect(preview.startMicrophone('mic-2')).resolves.toEqual({ status: 'ok' });
    expect(media.calls).toHaveLength(1);

    const camera = videoReply();
    media.queueVideo(camera.stream);
    await expect(preview.startCamera('cam-1')).resolves.toEqual({ status: 'ok' });
    expect(media.calls[1]).toEqual({
      method: 'getUserMedia',
      constraints: { audio: false, video: previewCameraConstraints('cam-1') },
    });
    expect(previewCameraConstraints('cam-1')).toEqual(cameraConstraints(policy(), 'cam-1'));
    expect(preview.camera).toBe(camera.track);
    expect(preview.stream.getTracks()).toEqual([microphone.track, camera.track]);
    await expect(preview.startCamera()).resolves.toEqual({ status: 'ok' });
    expect(media.calls).toHaveLength(2);

    preview.stopMicrophone();
    expect(microphone.track.stopCount).toBe(1);
    expect(preview.microphone).toBeNull();
    expect(preview.stream.getTracks()).toEqual([camera.track]);
    preview.stopCamera();
    expect(camera.track.stopCount).toBe(1);
    expect(preview.camera).toBeNull();
    expect(preview.stream.getTracks()).toEqual([]);
    preview.stop();
  });

  it('distinguishes denied, unsupported and failed captures and stops tracks on failure paths', async () => {
    const { media, preview } = rig();
    media.queueAudio(namedError('NotAllowedError'));
    await expect(preview.startMicrophone()).resolves.toMatchObject({ status: 'denied' });
    media.queueAudio(namedError('TypeError'));
    await expect(preview.startMicrophone()).resolves.toMatchObject({ status: 'unsupported' });
    media.queueAudio(namedError('SomeError'));
    await expect(preview.startMicrophone()).resolves.toMatchObject({ status: 'failed' });

    const extras = [new FakeMediaTrack('audio', 'a'), new FakeMediaTrack('audio', 'b')];
    media.queueAudio(new FakeMediaStream([]));
    await expect(preview.startMicrophone()).resolves.toMatchObject({ status: 'failed', reason: 'The microphone returned no audio track.' });

    media.queueVideo(namedError('NotAllowedError'));
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'denied' });
    media.queueVideo(namedError('NotSupportedError'));
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'unsupported' });
    media.queueVideo(namedError('OtherError'));
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'failed' });
    media.queueVideo(new FakeMediaStream([]));
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'failed', reason: 'The camera returned no video track.' });
    expect(extras.every((track) => track.stopCount === 0)).toBe(true);

    vi.stubGlobal('navigator', { mediaDevices: {} });
    const unsupported = createMeetingPreview();
    await expect(unsupported.startMicrophone()).resolves.toMatchObject({ status: 'unsupported' });
    await expect(unsupported.startCamera()).resolves.toMatchObject({ status: 'unsupported' });
    unsupported.stop();

    vi.stubGlobal('navigator', { mediaDevices: media });
    const throwingStream = {
      getTracks: () => [],
      getAudioTracks: () => { throw new Error('bad stream'); },
    } as unknown as MediaStream;
    media.queueAudio(throwingStream as unknown as FakeMediaStream);
    await expect(preview.startMicrophone()).resolves.toMatchObject({ status: 'failed' });
    const throwingVideo = {
      getTracks: () => [],
      getVideoTracks: () => { throw new Error('bad stream'); },
    } as unknown as MediaStream;
    media.queueVideo(throwingVideo as unknown as FakeMediaStream);
    await expect(preview.startCamera()).resolves.toMatchObject({ status: 'failed' });
    preview.stop();
  });

  describe.each(['microphone', 'camera'] as const)('changing the %s that is on', (source) => {
    const kind = source === 'microphone' ? 'audio' : 'video';
    function bench() {
      const { media, preview } = rig();
      return {
        media,
        preview,
        start: (id?: string) => (source === 'microphone' ? preview.startMicrophone(id) : preview.startCamera(id)),
        live: () => preview[source] as unknown as FakeMediaTrack | null,
        adopt: () => adoptPreviewTrack(preview, source === 'microphone' ? 'mic' : 'camera'),
        queue: (reply: FakeMediaStream | Error | Promise<FakeMediaStream>) => {
          if (kind === 'audio') media.queueAudio(reply as FakeMediaStream);
          else media.queueVideo(reply as FakeMediaStream);
        },
        asked: () => media.calls.map((call) => {
          const constraints = call.constraints as Record<string, { deviceId?: { exact: string } }>;
          return constraints[kind]?.deviceId?.exact;
        }),
      };
    }
    const reply = (id: string) => {
      const track = new FakeMediaTrack(kind, id);
      return { track, stream: new FakeMediaStream([track]) };
    };

    it('captures the new one, stops the old one and hands the new one over', async () => {
      const env = bench();
      const [first, second, fallback] = [reply('d1'), reply('d2'), reply('d0')];
      env.queue(first.stream);
      env.queue(second.stream);
      await env.start('d1');
      await expect(env.start('d2')).resolves.toEqual({ status: 'ok' });
      expect(env.asked()).toEqual(['d1', 'd2']);
      expect(first.track.stopCount).toBe(1);
      expect(env.live()).toBe(second.track);
      expect(env.preview.stream.getTracks()).toEqual([second.track]);
      // No id leaves it as it is, and an empty one is the system default.
      await env.start();
      await env.start('d2');
      expect(env.asked()).toHaveLength(2);
      env.queue(fallback.stream);
      await env.start('');
      await env.start('');
      expect(env.asked()).toEqual(['d1', 'd2', undefined]);
      expect(second.track.stopCount).toBe(1);
      expect(env.adopt()).not.toHaveProperty('deviceId');

      env.queue(reply('d1').stream);
      env.queue(reply('d2').stream);
      await env.start('d1');
      await env.start('d2');
      expect(env.adopt()?.deviceId).toBe('d2');
      env.preview.stop();
    });

    it('keeps the old one when the new one does not open', async () => {
      const env = bench();
      const first = reply('d1');
      env.queue(first.stream);
      await env.start('d1');
      env.queue(namedError('OverconstrainedError'));
      await expect(env.start('gone')).resolves.toMatchObject({ status: 'failed' });
      env.queue(new FakeMediaStream([]));
      await expect(env.start('empty')).resolves.toMatchObject({ status: 'failed' });
      expect(first.track.stopCount).toBe(0);
      expect(env.live()).toBe(first.track);
      expect(env.adopt()?.deviceId).toBe('d1');
      env.preview.stop();
    });

    it('ends on the last choice, whichever device opens last', async () => {
      const env = bench();
      const [first, slow, last] = [reply('d1'), reply('d2'), reply('d3')];
      env.queue(first.stream);
      await env.start('d1');
      const opening = deferred<FakeMediaStream>();
      env.queue(opening.promise);
      env.queue(last.stream);
      const overtaken = env.start('d2');
      await expect(env.start('d3')).resolves.toEqual({ status: 'ok' });
      opening.resolve(slow.stream);
      await expect(overtaken).resolves.toMatchObject({ status: 'failed' });
      expect(slow.track.stopCount).toBe(1);
      expect(env.live()).toBe(last.track);

      // Back to the one that is on while another opens.
      const again = reply('d4');
      const other = deferred<FakeMediaStream>();
      env.queue(other.promise);
      const unwanted = env.start('d4');
      await expect(env.start('d3')).resolves.toEqual({ status: 'ok' });
      other.resolve(again.stream);
      await unwanted;
      expect(again.track.stopCount).toBe(1);
      expect(env.live()).toBe(last.track);
      expect(last.track.stopCount).toBe(0);
      env.preview.stop();
    });

    it('does not open another once the session has taken the one that is on', async () => {
      const env = bench();
      const [first, late] = [reply('d1'), reply('d2')];
      env.queue(first.stream);
      await env.start('d1');
      const opening = deferred<FakeMediaStream>();
      env.queue(opening.promise);
      const changing = env.start('d2');
      expect(env.adopt()?.track).toBe(first.track);
      opening.resolve(late.stream);
      await expect(changing).resolves.toMatchObject({ status: 'failed' });
      expect(late.track.stopCount).toBe(1);
      expect(first.track.stopCount).toBe(0);
      expect(env.live()).toBeNull();
      env.preview.stop();
    });
  });

  it('starts microphone and camera together without cancelling either source', async () => {
    for (const order of ['audio-first', 'video-first'] as const) {
      const { media, preview } = rig();
      const pendingAudio = deferred<FakeMediaStream>();
      const pendingVideo = deferred<FakeMediaStream>();
      media.queueAudio(pendingAudio.promise as unknown as FakeMediaStream);
      media.queueVideo(pendingVideo.promise as unknown as FakeMediaStream);
      const microphone = audioReply('joint-mic');
      const camera = videoReply('joint-camera');

      const startingMicrophone = preview.startMicrophone('mic-joint');
      const startingCamera = preview.startCamera('cam-joint');
      if (order === 'audio-first') {
        pendingAudio.resolve(microphone.stream);
        pendingVideo.resolve(camera.stream);
      } else {
        pendingVideo.resolve(camera.stream);
        pendingAudio.resolve(microphone.stream);
      }

      await expect(Promise.all([startingMicrophone, startingCamera])).resolves.toEqual([
        { status: 'ok' },
        { status: 'ok' },
      ]);
      expect(media.calls).toHaveLength(2);
      expect(preview.microphone).toBe(microphone.track);
      expect(preview.camera).toBe(camera.track);
      expect(preview.stream.getTracks()).toEqual([microphone.track, camera.track]);
      preview.stop();
    }
  });

  it('cancels only the source being stopped when its capture is still pending', async () => {
    const microphoneRig = rig();
    const pendingAudio = deferred<FakeMediaStream>();
    microphoneRig.media.queueAudio(pendingAudio.promise as unknown as FakeMediaStream);
    const camera = videoReply('still-live-camera');
    microphoneRig.media.queueVideo(camera.stream);
    const startingMicrophone = microphoneRig.preview.startMicrophone();
    await expect(microphoneRig.preview.startCamera()).resolves.toEqual({ status: 'ok' });
    microphoneRig.preview.stopMicrophone();
    const lateMicrophone = audioReply('late-mic');
    pendingAudio.resolve(lateMicrophone.stream);
    await expect(startingMicrophone).resolves.toMatchObject({
      status: 'failed',
      reason: 'The meeting preview was stopped.',
    });
    expect(lateMicrophone.track.stopCount).toBe(1);
    expect(microphoneRig.preview.microphone).toBeNull();
    expect(microphoneRig.preview.camera).toBe(camera.track);
    microphoneRig.preview.stop();

    const cameraRig = rig();
    const pendingVideo = deferred<FakeMediaStream>();
    cameraRig.media.queueVideo(pendingVideo.promise as unknown as FakeMediaStream);
    const microphone = audioReply('still-live-mic');
    cameraRig.media.queueAudio(microphone.stream);
    const startingCamera = cameraRig.preview.startCamera();
    await expect(cameraRig.preview.startMicrophone()).resolves.toEqual({ status: 'ok' });
    cameraRig.preview.stopCamera();
    const lateCamera = videoReply('late-camera');
    pendingVideo.resolve(lateCamera.stream);
    await expect(startingCamera).resolves.toMatchObject({
      status: 'failed',
      reason: 'The meeting preview was stopped.',
    });
    expect(lateCamera.track.stopCount).toBe(1);
    expect(cameraRig.preview.camera).toBeNull();
    expect(cameraRig.preview.microphone).toBe(microphone.track);
    cameraRig.preview.stop();
  });

  it('stops a late capture when the preview is stopped while the request is pending', async () => {
    const { media, preview } = rig();
    const pendingAudio = deferred<FakeMediaStream>();
    media.queueAudio(pendingAudio.promise as unknown as FakeMediaStream);
    const microphone = audioReply('late-mic');
    const starting = preview.startMicrophone();
    preview.stop();
    pendingAudio.resolve(microphone.stream);
    await expect(starting).resolves.toMatchObject({ status: 'failed', reason: 'The meeting preview was stopped.' });
    expect(microphone.track.stopCount).toBe(1);
    expect(preview.microphone).toBeNull();

    const pendingVideo = deferred<FakeMediaStream>();
    media.queueVideo(pendingVideo.promise as unknown as FakeMediaStream);
    const camera = videoReply('late-camera');
    const startingCamera = preview.startCamera();
    preview.stop();
    pendingVideo.resolve(camera.stream);
    await expect(startingCamera).resolves.toMatchObject({ status: 'failed', reason: 'The meeting preview was stopped.' });
    expect(camera.track.stopCount).toBe(1);
    expect(preview.camera).toBeNull();
  });
});

describe('meeting preview level, devices and adoption', () => {
  it('reports microphone levels from the call volume meter and stops on stop or adoption', async () => {
    vi.useFakeTimers();
    let analyserLevel = 128;
    const contexts: Array<{ closed: boolean }> = [];
    class FakeAnalyser {
      frequencyBinCount = 4;
      getByteFrequencyData(buffer: Uint8Array): void { buffer.fill(analyserLevel); }
    }
    class FakeAudioContext {
      state = 'running';
      closed = false;
      constructor() { contexts.push(this); }
      createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      resume(): Promise<void> { return Promise.resolve(); }
      close(): Promise<void> { this.closed = true; return Promise.resolve(); }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AnalyserNode', FakeAnalyser);

    const { media, preview } = rig();
    const microphone = audioReply('metered-mic');
    media.queueAudio(microphone.stream);
    const levels: number[] = [];
    const listener = (level: number): void => { levels.push(level); };
    preview.on('level', listener);
    await preview.startMicrophone();
    expect(levels).toEqual([]);
    vi.advanceTimersByTime(PREVIEW_LEVEL_INTERVAL_MS);
    expect(levels).toHaveLength(1);
    expect(levels[0]!).toBeCloseTo(128 / 255, 5);
    analyserLevel = 255;
    vi.advanceTimersByTime(PREVIEW_LEVEL_INTERVAL_MS);
    expect(levels[1]).toBeCloseTo(1, 5);
    preview.off('level', listener);
    vi.advanceTimersByTime(PREVIEW_LEVEL_INTERVAL_MS);
    expect(levels).toHaveLength(2);

    preview.on('level', listener);
    preview.stopMicrophone();
    expect(contexts[0]!.closed).toBe(true);
    vi.advanceTimersByTime(PREVIEW_LEVEL_INTERVAL_MS * 2);
    expect(levels).toHaveLength(2);

    const adoptedMic = audioReply('adopted-level');
    media.queueAudio(adoptedMic.stream);
    await preview.startMicrophone();
    expect(adoptPreviewTrack(preview, 'mic')).toBeDefined();
    expect(contexts[1]!.closed).toBe(true);
    analyserLevel = 255;
    vi.advanceTimersByTime(PREVIEW_LEVEL_INTERVAL_MS * 2);
    expect(levels).toHaveLength(2);
    preview.stop();
  });

  it('emits device changes including audio outputs and detaches the listener on stop', async () => {
    const { media, preview } = rig();
    const emitted: Array<readonly MeetingDeviceInfo[]> = [];
    const listener = (devices: readonly MeetingDeviceInfo[]): void => { emitted.push(devices); };
    preview.on('devices', listener);
    expect(media.changeListenerCount).toBe(1);
    media.changeDevices();
    await Promise.resolve();
    await Promise.resolve();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.map((device) => device.kind)).toContain('audiooutput');

    preview.off('devices', listener);
    media.changeDevices();
    await Promise.resolve();
    await Promise.resolve();
    expect(emitted).toHaveLength(1);
    preview.off('devices', () => undefined);
    preview.stop();
    expect(media.changeListenerCount).toBe(0);
  });

  it('re-attaches the device listener when a stopped preview is started again', async () => {
    const { media, preview } = rig();
    preview.stop();
    expect(media.changeListenerCount).toBe(0);

    media.queueAudio(audioReply('restarted-mic').stream);
    await expect(preview.startMicrophone()).resolves.toEqual({ status: 'ok' });
    expect(media.changeListenerCount).toBe(1);

    const emitted: Array<readonly MeetingDeviceInfo[]> = [];
    preview.on('devices', (devices) => { emitted.push(devices); });
    media.changeDevices();
    await Promise.resolve();
    await Promise.resolve();
    expect(emitted).toHaveLength(1);
    preview.stop();
  });

  it('hands the chosen capture device id to the publisher on adoption and leaves it unset when unspecified', async () => {
    const { media, preview } = rig();
    media.queueAudio(audioReply('chosen-mic').stream);
    media.queueVideo(videoReply('chosen-camera').stream);
    await preview.startMicrophone('mic-2');
    await preview.startCamera('cam-2');
    expect(adoptPreviewTrack(preview, 'mic')?.deviceId).toBe('mic-2');
    expect(adoptPreviewTrack(preview, 'camera')?.deviceId).toBe('cam-2');

    const defaultPreview = rig();
    const defaultMicrophone = audioReply('default-mic');
    const defaultCamera = videoReply('default-camera');
    expect(defaultMicrophone.track.getSettings().deviceId).toBe('default-mic');
    defaultPreview.media.queueAudio(defaultMicrophone.stream);
    defaultPreview.media.queueVideo(defaultCamera.stream);
    await defaultPreview.preview.startMicrophone();
    await defaultPreview.preview.startCamera('');
    const adoptedDefaultMic = adoptPreviewTrack(defaultPreview.preview, 'mic');
    const adoptedDefaultCamera = adoptPreviewTrack(defaultPreview.preview, 'camera');
    expect(adoptedDefaultMic).not.toHaveProperty('deviceId');
    expect(adoptedDefaultCamera).not.toHaveProperty('deviceId');
  });

  it('reads the device id from track settings for a preview from another implementation', () => {
    const track = Object.assign(new FakeMediaTrack('audio', 'custom-device-track'), {
      getSettings: () => ({ deviceId: 'custom-mic' }),
    });
    const stream = new FakeMediaStream([track]);
    const custom = {
      microphone: track as unknown as MediaStreamTrack,
      camera: null,
      stream: stream as unknown as MediaStream,
      startMicrophone: async () => ({ status: 'ok' as const }),
      startCamera: async () => ({ status: 'ok' as const }),
      stopMicrophone: () => undefined,
      stopCamera: () => undefined,
      stop: () => undefined,
      on: function () { return this; },
      off: function () { return this; },
    } as unknown as MeetingPreview;
    expect(adoptPreviewTrack(custom, 'mic')?.deviceId).toBe('custom-mic');
  });

  it('hands adopted live tracks to the session and stops only unadopted tracks', async () => {
    const { media, preview } = rig();
    const microphone = audioReply('adopt-mic');
    const camera = videoReply('adopt-camera');
    media.queueAudio(microphone.stream);
    media.queueVideo(camera.stream);
    await preview.startMicrophone();
    await preview.startCamera();

    const adoptedMic = adoptPreviewTrack(preview, 'mic');
    expect(adoptedMic?.track).toBe(microphone.track);
    expect(adoptedMic?.stream.getTracks()).toEqual([microphone.track]);
    expect(preview.microphone).toBeNull();
    expect(preview.stream.getTracks()).toEqual([camera.track]);
    expect(adoptPreviewTrack(preview, 'mic')).toBeUndefined();

    preview.stop();
    expect(microphone.track.stopCount).toBe(0);
    expect(camera.track.stopCount).toBe(1);

    const second = rig();
    const secondCamera = videoReply('second-camera');
    second.media.queueVideo(secondCamera.stream);
    await second.preview.startCamera();
    const adoptedCamera = adoptPreviewTrack(second.preview, 'camera');
    expect(adoptedCamera?.track).toBe(secondCamera.track);
    second.preview.stop();
    expect(secondCamera.track.stopCount).toBe(0);

    second.media.queueVideo(videoReply().stream);
    await second.preview.startCamera();
    const endedTrack = second.preview.camera as unknown as FakeMediaTrack;
    endedTrack.end();
    expect(adoptPreviewTrack(second.preview, 'camera')).toBeUndefined();
    second.preview.stop();
  });

  it('adopts tracks of a non-factory preview and ignores ended ones', () => {
    const track = new FakeMediaTrack('audio', 'custom');
    const stream = new FakeMediaStream([track]);
    const custom = {
      microphone: track as unknown as MediaStreamTrack,
      camera: null,
      stream: stream as unknown as MediaStream,
      startMicrophone: async () => ({ status: 'ok' as const }),
      startCamera: async () => ({ status: 'ok' as const }),
      stopMicrophone: () => undefined,
      stopCamera: () => undefined,
      stop: () => undefined,
      on: function () { return this; },
      off: function () { return this; },
    } as unknown as MeetingPreview;
    const adopted = adoptPreviewTrack(custom, 'mic');
    expect(adopted?.track).toBe(track);
    expect(adopted?.stream.getTracks()).toEqual([track]);
    expect(adoptPreviewTrack(custom, 'camera')).toBeUndefined();
    track.end();
    expect(adoptPreviewTrack(custom, 'mic')).toBeUndefined();
  });
});
