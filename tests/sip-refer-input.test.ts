// The microphone of the dialog a far-end transfer opens, with the real media
// handler of sip.js over a fake peer connection.

import { afterEach, beforeEach, expect, describe, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';

class Track {
  readonly kind = 'audio';
  enabled = true;
  stopped = false;
  constructor(readonly source: string) {}
  stop(): void {
    this.stopped = true;
  }
}

class Stream {
  private tracks: Track[];
  constructor(...tracks: Track[]) {
    this.tracks = tracks;
  }
  addTrack(track: Track): void {
    this.tracks.push(track);
  }
  removeTrack(track: Track): void {
    this.tracks = this.tracks.filter((each) => each !== track);
  }
  getTracks(): Track[] {
    return [...this.tracks];
  }
  getAudioTracks(): Track[] {
    return this.tracks.filter(({ kind }) => kind === 'audio');
  }
  getVideoTracks(): Track[] {
    return [];
  }
  getTrackById(): undefined {
    return undefined;
  }
  dispatchEvent(): boolean {
    return true;
  }
  // As a browser's stream: a clone carries new tracks of its own, which are
  // stopped without stopping the ones cloned from.
  clone(): Stream {
    return new Stream(...this.tracks.map(({ source }) => new Track(`${source}-c`)));
  }
}

class TrackEvent {
  readonly track: Track;
  constructor(readonly type: string, init: { track: Track }) {
    this.track = init.track;
  }
}

class PeerConnection {
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  signalingState = 'stable';
  iceGatheringState = 'complete';
  private readonly sender = {
    track: null as Track | null,
    replaceTrack: (track: Track | null): Promise<void> => {
      this.sender.track = track;
      return Promise.resolve();
    },
  };
  private readonly transceiver = { direction: 'sendrecv' };

  addTrack(track: Track): void {
    this.sender.track = track;
  }
  getSenders(): Array<{ track: Track | null }> {
    return [this.sender];
  }
  getReceivers(): unknown[] {
    return [];
  }
  getTransceivers(): unknown[] {
    return [this.transceiver];
  }
  createOffer(): Promise<RTCSessionDescriptionInit> {
    return Promise.resolve({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
  }
  createAnswer(): Promise<RTCSessionDescriptionInit> {
    return Promise.resolve({ type: 'answer', sdp: SAMPLE_ANSWER_SDP });
  }
  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    return Promise.resolve();
  }
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
    return Promise.resolve();
  }
  close(): void {
    this.signalingState = 'closed';
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

const devices: Device[] = [];
let requests: MediaStreamConstraints[];
let connections: PeerConnection[];

beforeEach(() => {
  requests = [];
  connections = [];
  vi.stubGlobal('MediaStream', Stream);
  vi.stubGlobal('MediaStreamTrackEvent', TrackEvent);
  vi.stubGlobal('RTCPeerConnection', class extends PeerConnection {
    constructor() {
      super();
      connections.push(this);
    }
  });
  vi.stubGlobal('navigator', {
    userAgent: '',
    mediaDevices: {
      enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'headset', label: 'Headset' }],
      getUserMedia: async (constraints: MediaStreamConstraints) => {
        requests.push(constraints);
        const { deviceId } = (typeof constraints.audio === 'object' ? constraints.audio : {}) as { deviceId?: { exact: string } };
        return new Stream(new Track(deviceId?.exact ?? 'default'));
      },
    },
  });
});

afterEach(async () => {
  devices.splice(0).forEach((device) => device.destroy());
  await flushMicrotasks();
  vi.unstubAllGlobals();
});

const sent = (index: number): Track | null | undefined => connections[index]?.getSenders()[0]?.track;

async function openCall(rtcConstraints?: MediaStreamConstraints) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
  devices.push(device);
  await vi.waitFor(() => expect(device.audio!.availableInputDevices.size).toBeGreaterThan(0));
  const call = await device.connect({ params: { To: 'client:bob' }, ...(rtcConstraints ? { rtcConstraints } : {}) });
  await waitForOpen(call);
  return { call, device, registrar, transport };
}

describe('the microphone of a call after a far-end transfer (#376)', () => {
  it.each([true, false])('is the device chosen during the call, muted as it was (muted=%s)', async (muted) => {
    const { call, device, registrar } = await openCall();
    expect(sent(0)?.source).toBe('default');
    await device.audio!.setInputDevice('headset');
    expect(sent(0)?.source).toBe('headset-c');
    call.mute(muted);

    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());

    expect(connections).toHaveLength(2);
    expect(sent(1)).toMatchObject({ source: 'headset-c', stopped: false, enabled: !muted });
  });

  it('is not the one the call was placed with once another was chosen', async () => {
    const { call, registrar, transport } = await openCall({ audio: { deviceId: { exact: 'first' } } });
    expect(sent(0)?.source).toBe('first');
    await transport.useInput({ deviceId: { exact: 'headset' } });
    expect(sent(0)?.source).toBe('headset');

    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    expect(sent(1)).toMatchObject({ source: 'headset', stopped: false });
  });

  it('is not opened again in the previous dialog when the target refuses', async () => {
    const { call, device, registrar } = await openCall();
    await device.audio!.setInputDevice('headset');
    const track = sent(0);
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    call.on('error', () => undefined);
    registrar.script.inviteBehavior = { mode: 'reject', status: 486, reason: 'Busy Here' };
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());

    registrar.script.inviteBehavior = { mode: 'answer' };
    const before = requests.length;
    await call.hold();
    await call.hold(false);
    expect(requests).toHaveLength(before);
    expect(sent(0)).toBe(track);
    expect(track?.stopped).toBe(false);
  });
});
