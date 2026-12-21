import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device, type DeviceOptions } from '../src/device.js';
import { MediaRuntime } from '../src/media/runtime.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

class TestTrack {
  enabled = true;
  stopped = false;
  constructor(readonly kind: 'audio' | 'video', readonly id: string) {}
  stop(): void { this.stopped = true; }
}

class TestStream {
  static created = 0;
  readonly id = ++TestStream.created;
  constructor(private readonly tracks: MediaStreamTrack[] = []) {}
  getTracks(): MediaStreamTrack[] { return [...this.tracks]; }
  getAudioTracks(): MediaStreamTrack[] { return this.tracks.filter(({ kind }) => kind === 'audio'); }
  getVideoTracks(): MediaStreamTrack[] { return this.tracks.filter(({ kind }) => kind === 'video'); }
  getTrackById(id: string): MediaStreamTrack | undefined { return this.tracks.find((track) => track.id === id); }
  addTrack(track: MediaStreamTrack): void { if (!this.tracks.includes(track)) this.tracks.push(track); }
  removeTrack(track: MediaStreamTrack): void {
    const index = this.tracks.indexOf(track);
    if (index >= 0) this.tracks.splice(index, 1);
  }
  dispatchEvent(): boolean { return true; }
  clone(): TestStream { return new TestStream(this.tracks); }
}

interface Sender {
  track: MediaStreamTrack | null;
  replaceTrack(track: MediaStreamTrack | null): Promise<void>;
}

class TestPeerConnection {
  static instances: TestPeerConnection[] = [];
  readonly senders: Sender[] = [];
  readonly listeners = new Map<string, Set<() => void>>();
  signalingState: RTCSignalingState = 'stable';
  iceGatheringState: RTCIceGatheringState = 'complete';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  closed = false;

  constructor(readonly configuration?: RTCConfiguration) {
    TestPeerConnection.instances.push(this);
  }

  addEventListener(name: string, listener: () => void): void {
    const listeners = this.listeners.get(name) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }
  removeEventListener(name: string, listener: () => void): void { this.listeners.get(name)?.delete(listener); }
  getSenders(): Sender[] { return this.senders; }
  getReceivers(): [] { return []; }
  getTransceivers(): [] { return []; }
  addTrack(track: MediaStreamTrack): Sender {
    const sender: Sender = {
      track,
      replaceTrack: async (next) => { sender.track = next; },
    };
    this.senders.push(sender);
    return sender;
  }
  removeTrack(sender: Sender): void {
    const index = this.senders.indexOf(sender);
    if (index >= 0) this.senders.splice(index, 1);
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> { return { type: 'offer', sdp: SAMPLE_OFFER_SDP }; }
  async createAnswer(): Promise<RTCSessionDescriptionInit> { return { type: 'answer', sdp: SAMPLE_ANSWER_SDP }; }
  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (description.type === 'rollback') {
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = description as RTCSessionDescription;
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description as RTCSessionDescription;
    this.signalingState = 'stable';
  }
  close(): void { this.closed = true; }
}

class ForbiddenStream {
  static constructed = 0;
  constructor() {
    ForbiddenStream.constructed += 1;
    throw new Error('The global MediaStream must not be constructed.');
  }
}

class ForbiddenPeerConnection {
  static constructed = 0;
  constructor() {
    ForbiddenPeerConnection.constructed += 1;
    throw new Error('The global RTCPeerConnection must not be constructed.');
  }
}

const asStream = (stream: TestStream): MediaStream => stream as unknown as MediaStream;
const asTrack = (track: TestTrack): MediaStreamTrack => track as unknown as MediaStreamTrack;

function makeDevice(overrides: Pick<DeviceOptions, 'enumerateDevices' | 'getUserMedia' | 'MediaStream' | 'RTCPeerConnection'> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const captures: MediaStreamConstraints[] = [];
  const enumerateDevices = vi.fn(async () => [
    { kind: 'audioinput', deviceId: 'mic-1', label: 'Microphone', groupId: 'audio' },
    { kind: 'audiooutput', deviceId: 'speaker-1', label: 'Speaker', groupId: 'audio' },
    { kind: 'videoinput', deviceId: 'cam-1', label: 'Camera', groupId: 'video' },
  ] as MediaDeviceInfo[]);
  const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
    captures.push(constraints);
    const track = constraints.audio === false
      ? new TestTrack('video', `camera-${captures.length}`)
      : new TestTrack('audio', `microphone-${captures.length}`);
    return asStream(new TestStream([asTrack(track)]));
  });
  const device = new Device(TOKEN, {
    enumerateDevices,
    getUserMedia,
    MediaStream: TestStream as unknown as typeof MediaStream,
    RTCPeerConnection: TestPeerConnection as unknown as typeof RTCPeerConnection,
    ...overrides,
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      // Deliberately no sessionDescriptionHandlerFactory: exercise the SDK's
      // runtime-adapted browser handler against the real sip.js session stack.
    },
  });
  devices.push(device);
  return { device, registrar, captures, enumerateDevices, getUserMedia };
}

beforeEach(() => {
  TestPeerConnection.instances.length = 0;
  vi.stubGlobal('MediaStream', ForbiddenStream);
  vi.stubGlobal('RTCPeerConnection', ForbiddenPeerConnection);
  vi.stubGlobal('navigator', {
    userAgent: '',
    mediaDevices: {
      enumerateDevices: vi.fn(async () => { throw new Error('Native enumeration must not be used.'); }),
      getUserMedia: vi.fn(async () => { throw new Error('Native capture must not be used.'); }),
    },
  });
});

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('per-Device media runtime injection', () => {
  it('uses every override through audio setup, camera selection and video renegotiation', async () => {
    const { device, captures } = makeDevice();
    expect(device.meeting.capabilities().video).toEqual({ status: 'supported' });

    await device.meeting.refreshCameras();
    await device.meeting.selectCamera('cam-1');
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('open');

    const peer = TestPeerConnection.instances[0];
    expect(peer).toBeDefined();
    expect(peer.configuration?.iceServers).toBeDefined();
    expect(call.getLocalStream()).toBeInstanceOf(TestStream);
    expect(peer.senders.map(({ track }) => track?.kind)).toEqual(['audio']);

    const started = await device.meeting.startVideo(call);
    expect(started).toEqual({ status: 'supported' });
    expect(peer.senders.map(({ track }) => track?.kind)).toEqual(['audio', 'video']);
    expect(call.getLocalStream()).toBeInstanceOf(TestStream);

    await device.meeting.stopVideo(call);
    expect(peer.senders.map(({ track }) => track?.kind)).toEqual(['audio']);
    expect(call.status()).toBe('open');

    expect(captures).toEqual([
      { audio: false, video: { deviceId: { exact: 'cam-1' } } },
      { audio: true, video: false },
      { audio: false, video: { deviceId: { exact: 'cam-1' } } },
    ]);
    expect(ForbiddenStream.constructed).toBe(0);
    expect(ForbiddenPeerConnection.constructed).toBe(0);
  });

  it('does not share constructor or capture overrides between Devices', async () => {
    class StreamA extends TestStream {}
    class StreamB extends TestStream {}
    class PeerA extends TestPeerConnection {}
    class PeerB extends TestPeerConnection {}
    const firstCapture = vi.fn(async () => asStream(new StreamA([asTrack(new TestTrack('audio', 'a'))])));
    const secondCapture = vi.fn(async () => asStream(new StreamB([asTrack(new TestTrack('audio', 'b'))])));
    const first = makeDevice({
      getUserMedia: firstCapture,
      MediaStream: StreamA as unknown as typeof MediaStream,
      RTCPeerConnection: PeerA as unknown as typeof RTCPeerConnection,
    });
    const second = makeDevice({
      getUserMedia: secondCapture,
      MediaStream: StreamB as unknown as typeof MediaStream,
      RTCPeerConnection: PeerB as unknown as typeof RTCPeerConnection,
    });

    const firstCall = await first.device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    const firstPeer = TestPeerConnection.instances.at(-1);
    const secondCall = await second.device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    const secondPeer = TestPeerConnection.instances.at(-1);

    expect(firstCall.getLocalStream()).toBeInstanceOf(StreamA);
    expect(secondCall.getLocalStream()).toBeInstanceOf(StreamB);
    expect(firstPeer).toBeInstanceOf(PeerA);
    expect(secondPeer).toBeInstanceOf(PeerB);
    expect(firstCapture).toHaveBeenCalledTimes(1);
    expect(secondCapture).toHaveBeenCalledTimes(1);
    expect(ForbiddenStream.constructed).toBe(0);
    expect(ForbiddenPeerConnection.constructed).toBe(0);
  });

  it('keeps constructor and capture overrides isolated between runtime instances', async () => {
    class StreamA extends TestStream {}
    class StreamB extends TestStream {}
    class PeerA extends TestPeerConnection {}
    class PeerB extends TestPeerConnection {}
    const firstCapture = vi.fn(async () => asStream(new StreamA()));
    const secondCapture = vi.fn(async () => asStream(new StreamB()));
    const first = new MediaRuntime({
      getUserMedia: firstCapture,
      MediaStream: StreamA as unknown as typeof MediaStream,
      RTCPeerConnection: PeerA as unknown as typeof RTCPeerConnection,
    });
    const second = new MediaRuntime({
      getUserMedia: secondCapture,
      MediaStream: StreamB as unknown as typeof MediaStream,
      RTCPeerConnection: PeerB as unknown as typeof RTCPeerConnection,
    });

    expect(await first.getUserMedia({ audio: true })).toBeInstanceOf(StreamA);
    expect(await second.getUserMedia({ audio: true })).toBeInstanceOf(StreamB);
    expect(first.createStream()).toBeInstanceOf(StreamA);
    expect(second.createStream()).toBeInstanceOf(StreamB);
    expect(first.createPeerConnection()).toBeInstanceOf(PeerA);
    expect(second.createPeerConnection()).toBeInstanceOf(PeerB);
    expect(firstCapture).toHaveBeenCalledTimes(1);
    expect(secondCapture).toHaveBeenCalledTimes(1);
    expect(ForbiddenStream.constructed).toBe(0);
    expect(ForbiddenPeerConnection.constructed).toBe(0);
  });
});
