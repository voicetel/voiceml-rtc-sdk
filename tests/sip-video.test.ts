import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory, SessionDescriptionHandlerModifier } from 'sip.js';
import { callTransport, type Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import {
  FakePeerConnection,
  FakeRtpSender,
  FakeSessionDescriptionHandler,
  FakeRegistrar,
} from './helpers/fake-registrar.js';
import type { FakeMediaTrack } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

// Camera video through the real sip.js invite state machine and the in-memory
// registrar. The browser SDH shim models only the add/remove operations used
// by SipTransportCall; SIP signalling, authentication and responses are real.

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';

class TestTrack {
  enabled = true;
  stopped = false;

  constructor(readonly kind: 'audio' | 'video', readonly id: string) {}

  get readyState(): MediaStreamTrackState {
    return this.stopped ? 'ended' : 'live';
  }

  stop(): void {
    this.stopped = true;
  }
}

class TestStream {
  constructor(private readonly tracks: MediaStreamTrack[] = []) {}

  getTracks(): MediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): MediaStreamTrack[] {
    return this.tracks.filter(({ kind }) => kind === 'audio');
  }

  getVideoTracks(): MediaStreamTrack[] {
    return this.tracks.filter(({ kind }) => kind === 'video');
  }

  addTrack(track: MediaStreamTrack): void {
    if (!this.tracks.includes(track)) {
      this.tracks.push(track);
    }
  }

  removeTrack(track: MediaStreamTrack): void {
    const index = this.tracks.indexOf(track);
    if (index >= 0) {
      this.tracks.splice(index, 1);
    }
  }

  dispatchEvent(): boolean {
    return true;
  }
}

const asTrack = (track: TestTrack): MediaStreamTrack => track as unknown as MediaStreamTrack;
const asStream = (stream: TestStream): MediaStream => stream as unknown as MediaStream;

interface VideoSdh extends FakeSessionDescriptionHandler {
  setLocalMediaStream(stream: MediaStream): Promise<void>;
}

interface VideoPeerConnection extends FakePeerConnection {
  addTrack(track: MediaStreamTrack, stream: MediaStream): FakeRtpSender;
  removeTrack(sender: FakeRtpSender): void;
  getTransceivers(): VideoTransceiver[];
}

/** A media section as a browser keeps it: once made it stays, sending or not. */
interface VideoTransceiver {
  sender: FakeRtpSender & { replaceTrack(track: MediaStreamTrack): Promise<void> };
  receiver: { track: { kind: 'video' } };
  direction: 'sendrecv' | 'recvonly';
}

/** Adds the browser SDH's one-video-track upgrade behaviour to the fake. */
function installVideo(sdh: FakeSessionDescriptionHandler): VideoSdh {
  const mediaSdh = sdh as VideoSdh;
  const pc = sdh.fakePeerConnection as VideoPeerConnection;
  const senders = pc.getSenders();
  const transceivers: VideoTransceiver[] = [];
  const localTracks: MediaStreamTrack[] = [sdh.audioTrack as unknown as MediaStreamTrack];

  Object.assign(pc, {
    addTrack: (track: MediaStreamTrack, _stream: MediaStream): FakeRtpSender => {
      const sender = Object.assign(new FakeRtpSender(track as unknown as FakeMediaTrack), {
        replaceTrack: async (next: MediaStreamTrack): Promise<void> => {
          Object.assign(sender, { track: next });
        },
      });
      senders.push(sender);
      transceivers.push({ sender, receiver: { track: { kind: 'video' } }, direction: 'sendrecv' });
      return sender;
    },
    removeTrack: (sender: FakeRtpSender): void => {
      Object.assign(sender, { track: null });
      transceivers.filter((each) => each.sender === sender).forEach((each) => (each.direction = 'recvonly'));
    },
    getTransceivers: () => transceivers,
  });
  Object.assign(sdh.localMediaStream, {
    getTracks: () => [...localTracks],
    getAudioTracks: () => localTracks.filter(({ kind }) => kind === 'audio'),
    getVideoTracks: () => localTracks.filter(({ kind }) => kind === 'video'),
    addTrack: (track: MediaStreamTrack) => {
      if (!localTracks.includes(track)) localTracks.push(track);
    },
    removeTrack: (track: MediaStreamTrack) => {
      const index = localTracks.indexOf(track);
      if (index >= 0) localTracks.splice(index, 1);
    },
    dispatchEvent: () => true,
  });

  mediaSdh.setLocalMediaStream = async (stream: MediaStream): Promise<void> => {
    const track = stream.getVideoTracks()[0];
    if (!track) {
      return;
    }
    if (senders.some((sender) => sender.track?.kind === 'video')) {
      throw new Error('A video sender is already present.');
    }
    pc.addTrack(track, sdh.localMediaStream);
    if (!localTracks.includes(track)) {
      localTracks.push(track);
    }
  };

  const getDescription = sdh.getDescription.bind(sdh);
  sdh.getDescription = (options, modifiers: SessionDescriptionHandlerModifier[] = []) => {
    const addVideo: SessionDescriptionHandlerModifier = (description) => {
      if (description.type !== 'offer') {
        return Promise.resolve(description);
      }
      const sections = transceivers.map(({ direction }) =>
        `m=video 49174 RTP/SAVPF 96\r\nc=IN IP4 127.0.0.1\r\na=rtpmap:96 VP8/90000\r\na=${direction}\r\n`);
      return Promise.resolve({ ...description, sdp: `${description.sdp ?? ''}${sections.join('')}` });
    };
    return getDescription(options, [addVideo, ...modifiers]);
  };

  return mediaSdh;
}

const activeDevices: Device[] = [];
const cameras: TestTrack[] = [];

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const baseFactory = registrar.sdhFactory();
  const captureConstraints: MediaStreamConstraints[] = [];
  const offerConstraints: unknown[] = [];
  const factory: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = installVideo(baseFactory(session, options) as FakeSessionDescriptionHandler);
    const getDescription = sdh.getDescription.bind(sdh);
    sdh.getDescription = (given, modifiers) => {
      offerConstraints.push((given as { constraints?: unknown } | undefined)?.constraints);
      return getDescription(given, modifiers);
    };
    return sdh;
  };

  vi.stubGlobal('navigator', {
    userAgent: '',
    mediaDevices: {
      enumerateDevices: vi.fn(async () => [
        { kind: 'videoinput', deviceId: 'camera-1', label: 'Camera', groupId: 'camera' },
      ]),
      getUserMedia: vi.fn(async (constraints: MediaStreamConstraints) => {
        captureConstraints.push(constraints);
        const track = new TestTrack('video', `camera-${cameras.length + 1}`);
        cameras.push(track);
        return asStream(new TestStream([asTrack(track)]));
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });

  const device = new Device(TOKEN, {
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: factory,
    },
  });
  activeDevices.push(device);
  return { device, registrar, captureConstraints, offerConstraints };
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+18005550123' } });
  await flushMicrotasks();
  expect(call.status()).toBe('open');
  return call;
}

const videoInvites = (registrar: FakeRegistrar, from: number) =>
  registrar.received.slice(from).filter((message) => !message.isResponse && message.method === 'INVITE');

beforeEach(() => {
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('MediaStream', TestStream);
  vi.stubGlobal('MediaStreamTrackEvent', class {
    constructor(readonly type: string, readonly options: { track: MediaStreamTrack }) {}
  });
});

afterEach(() => {
  activeDevices.splice(0).forEach((device) => device.destroy());
  cameras.splice(0);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SIP camera video', () => {
  it('declares video without disabling the existing SIP call controls', () => {
    const transport = new SipTransport({ server: 'wss://edge.example.com/ws', domain: DOMAIN });

    expect(transport.capabilities).toMatchObject({
      video: true,
      hold: true,
      multiCall: true,
      mediaHandoff: true,
      deviceHandoff: true,
    });
    transport.destroy();
  });

  it('upgrades an audio call with a video re-INVITE, then removes video without replacing audio', async () => {
    const { device, registrar, captureConstraints, offerConstraints } = makeRig();
    const call = await openCall(device);
    const sdh = registrar.sdhs[0];
    const audioSender = sdh.fakePeerConnection.getSenders()[0];
    const baseline = registrar.received.length;
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([]);
    expect(device.meeting.capabilities().video).toEqual({ status: 'supported' });

    const started = await device.meeting.startVideo(call);

    expect(started).toEqual({ status: 'supported' });
    expect(captureConstraints).toEqual([{ audio: false, video: true }]);
    expect(videoInvites(registrar, baseline)).toHaveLength(2); // auth challenge, then authenticated offer
    const offer = videoInvites(registrar, baseline)[1].body;
    expect(offer).toContain('m=audio ');
    expect(offer).toContain('m=video ');
    expect(offer).toContain('a=rtpmap:96 VP8/90000');
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([asTrack(cameras[0])]);
    expect(sdh.fakePeerConnection.getSenders()).toContain(audioSender);
    expect(cameras[0].stopped).toBe(false);
    // The video upgrade does not ask sip.js to acquire a second microphone.
    expect(offerConstraints.every((constraints) => (constraints as MediaStreamConstraints).video === false)).toBe(true);

    await device.meeting.stopVideo(call);

    expect(videoInvites(registrar, baseline)).toHaveLength(4);
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([]);
    expect(sdh.fakePeerConnection.getSenders().filter(({ track }) => track)).toEqual([audioSender]);
    expect(cameras[0].stopped).toBe(true);
    expect(call.status()).toBe('open');
    expect(call.isOnHold()).toBe(false);
  });

  it('keeps to one video section however often the camera is started (#394)', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const baseline = registrar.received.length;
    const videoSections = (): string[] =>
      [...videoInvites(registrar, baseline).at(-1)!.body.matchAll(/m=video[^]*?a=(sendrecv|recvonly)/g)].map(([, direction]) => direction);

    for (let camera = 0; camera < 3; camera += 1) {
      expect(await device.meeting.startVideo(call)).toEqual({ status: 'supported' });
      expect(videoSections()).toEqual(['sendrecv']);
      const sending = registrar.sdhs[0].fakePeerConnection.getSenders().map(({ track }) => track).filter((track) => track?.kind === 'video');
      expect(sending).toEqual([cameras[camera]]);
      expect(call.getLocalStream()?.getVideoTracks()).toEqual([asTrack(cameras[camera])]);

      await device.meeting.stopVideo(call);
      expect(videoSections()).toEqual(['recvonly']);
      expect(cameras[camera].stopped).toBe(true);
    }
  });

  it('rolls back a rejected video offer and leaves the established audio call open', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const sdh = registrar.sdhs[0];
    const audioSender = sdh.fakePeerConnection.getSenders()[0];
    const baseline = registrar.received.length;
    const errors: unknown[] = [];
    const disconnected: unknown[] = [];
    call.on('error', (error) => errors.push(error));
    call.on('disconnect', (ended) => disconnected.push(ended));
    registrar.script.inviteBehavior = { mode: 'reject', status: 488, reason: 'Not Acceptable Here' };

    const result = await device.meeting.startVideo(call);

    expect(result).toMatchObject({ status: 'failed' });
    expect(result.originalError).toMatchObject({ message: expect.stringContaining('SIP 488') });
    expect(videoInvites(registrar, baseline)).toHaveLength(2);
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([]);
    expect(sdh.fakePeerConnection.getSenders().filter(({ track }) => track)).toEqual([audioSender]);
    expect(cameras[0].stopped).toBe(true);
    expect(call.status()).toBe('open');
    expect(errors).toEqual([]);
    expect(disconnected).toEqual([]);
  });

  it('does not turn a local video-offer failure into a media disconnect', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const sdh = registrar.sdhs[0];
    const audioSender = sdh.fakePeerConnection.getSenders()[0];
    registrar.sdhOfferError = new Error('browser could not create the video offer');

    const result = await device.meeting.startVideo(call);

    expect(result).toMatchObject({ status: 'failed' });
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([]);
    expect(sdh.fakePeerConnection.getSenders().filter(({ track }) => track)).toEqual([audioSender]);
    expect(cameras[0].stopped).toBe(true);
    expect(call.status()).toBe('open');
  });

  it('retains the same camera through hold and resume offers', async () => {
    const { device, registrar, captureConstraints } = makeRig();
    const call = await openCall(device);
    await device.meeting.startVideo(call);
    const camera = cameras[0];
    const baseline = registrar.received.length;

    await call.hold();
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([asTrack(camera)]);
    expect(camera.stopped).toBe(false);
    await call.hold(false);

    const offers = videoInvites(registrar, baseline).filter((_, index) => index % 2 === 1);
    expect(offers).toHaveLength(2);
    expect(offers[0].body).toContain('m=video ');
    expect(offers[0].body).toContain('a=sendonly');
    expect(offers[1].body).toContain('m=video ');
    expect(offers[1].body).toContain('a=sendrecv');
    expect(call.getLocalStream()?.getVideoTracks()).toEqual([asTrack(camera)]);
    expect(captureConstraints).toHaveLength(1);
    expect(camera.stopped).toBe(false);
    expect(call.status()).toBe('open');
  });

  it('sends no picture to a held call, and restores the camera on resume (#407)', async () => {
    const { device } = makeRig();
    const call = await openCall(device);
    await device.meeting.startVideo(call);
    const [camera] = cameras;
    call.mute(true);
    expect(camera.enabled).toBe(true);

    await call.hold();
    expect(camera.enabled).toBe(false);
    expect(camera.stopped).toBe(false);
    call.mute(false);
    expect(camera.enabled).toBe(false);
    await call.hold(false);
    expect(camera.enabled).toBe(true);

    camera.enabled = false;
    await call.hold();
    await call.hold(false);
    expect(camera.enabled).toBe(false);
  });

  it('sends no picture from a camera that is started on a held call until it is resumed (#407)', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    await call.hold();
    const pc = registrar.sdhs[0].fakePeerConnection as VideoPeerConnection;
    const addTrack = pc.addTrack.bind(pc);
    const enabledWhenAttached: boolean[] = [];
    pc.addTrack = (track, stream) => {
      enabledWhenAttached.push(track.enabled);
      return addTrack(track, stream);
    };

    expect(await device.meeting.startVideo(call)).toEqual({ status: 'supported' });
    expect(enabledWhenAttached).toEqual([false]);
    expect(cameras[0].enabled).toBe(false);
    await call.hold(false);
    expect(cameras[0].enabled).toBe(true);
  });

  it('sends no picture from a call that a handoff has silenced (#407)', async () => {
    const { device } = makeRig();
    const call = await openCall(device);
    await device.meeting.startVideo(call);
    const media = callTransport(call) as unknown as { isolateAudio(isolated: boolean): void };

    media.isolateAudio(true);
    expect(cameras[0].enabled).toBe(false);
    await call.hold();
    media.isolateAudio(false);
    expect(cameras[0].enabled).toBe(false);
    await call.hold(false);
    expect(cameras[0].enabled).toBe(true);
  });

  it('starts the camera again after the far end has transferred the call (#408)', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    await device.meeting.startVideo(call);
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    expect(cameras[0].stopped).toBe(true);
    expect(device.meeting.getVideoTracks(call)).toEqual([]);

    expect(await device.meeting.startVideo(call)).toEqual({ status: 'supported' });
    expect(cameras).toHaveLength(2);
    expect(device.meeting.getVideoTracks(call)).toEqual([asTrack(cameras[1])]);
    expect(await device.meeting.startVideo(call)).toEqual({ status: 'supported' });
    expect(cameras).toHaveLength(2);

    await device.meeting.stopVideo(call);
    expect(cameras[1].stopped).toBe(true);
    expect(device.meeting.getVideoTracks(call)).toEqual([]);
  });

  it('serializes camera renegotiation with hold and keeps the held direction', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    await call.hold();
    const baseline = registrar.received.length;

    const starting = device.meeting.startVideo(call);
    const stopping = device.meeting.stopVideo(call);
    await starting;
    await stopping;

    // The stop operation follows the start in one media-change chain. Every
    // new offer made while held keeps all sections sendonly.
    const offers = videoInvites(registrar, baseline).filter((_, index) => index % 2 === 1);
    expect(offers).toHaveLength(2);
    for (const offer of offers) {
      expect(offer.body).toContain('a=sendonly');
      expect(offer.body).not.toContain('a=sendrecv');
    }
    expect(call.status()).toBe('open');
    expect(call.isOnHold()).toBe(true);
  });
});
