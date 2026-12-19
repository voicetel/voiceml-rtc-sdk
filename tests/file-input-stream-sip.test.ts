// updateOptions({ fileInputStream }) through the built-in SipTransport and the
// real sip.js browser media handler: the calls in progress change over to a
// clone of the new stream, later calls start from one, and no microphone is
// opened for either.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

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
  // As a browser's stream: a clone carries new tracks of its own.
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
  replaceFailure: Error | undefined;
  private readonly sender = {
    track: null as Track | null,
    replaceTrack: (track: Track | null): Promise<void> => {
      if (this.replaceFailure) return Promise.reject(this.replaceFailure);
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
let connections: PeerConnection[];
let microphones: number;

beforeEach(() => {
  connections = [];
  microphones = 0;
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
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'headset', label: 'Headset' },
        { kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' },
      ],
      getUserMedia: async () => {
        microphones += 1;
        return new Stream(new Track('microphone')) as unknown as MediaStream;
      },
    },
  });
});

afterEach(async () => {
  devices.splice(0).forEach((device) => device.destroy());
  await flushMicrotasks();
  vi.unstubAllGlobals();
});

function streamOf(source: string): { stream: MediaStream; track: Track } {
  const track = new Track(source);
  return { stream: new Stream(track) as unknown as MediaStream, track };
}

function makeDevice(fileInputStream: MediaStream): Device {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport, fileInputStream });
  devices.push(device);
  return device;
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: 'client:bob' } });
  await vi.waitFor(() => expect(call.status()).toBe('open'));
  return call;
}

const sent = (index: number): Track => connections[index].getSenders()[0].track!;

describe('updateOptions({ fileInputStream }) on the SIP transport', () => {
  it('changes a call in progress over to a clone of the new stream, and starts later calls from one', async () => {
    const first = streamOf('first');
    const second = streamOf('second');
    const device = makeDevice(first.stream);
    const call = await openCall(device);
    expect(sent(0).source).toBe('first-c');

    device.updateOptions({ fileInputStream: second.stream });
    await vi.waitFor(() => expect(sent(0).source).toBe('second-c'));

    // The streams are the application's: neither is stopped by the change.
    expect(first.track.stopped).toBe(false);
    expect(second.track.stopped).toBe(false);

    call.disconnect();
    await openCall(device);
    expect(sent(1).source).toBe('second-c');
    expect(second.track.stopped).toBe(false);
    expect(microphones).toBe(0);
  });

  it('keeps the input it had and raises the device error when a call in progress cannot change over', async () => {
    const first = streamOf('first');
    const device = makeDevice(first.stream);
    const call = await openCall(device);
    const errors: unknown[] = [];
    device.on('error', (error) => errors.push(error));
    connections[0].replaceFailure = new Error('replaceTrack failed');

    device.updateOptions({ fileInputStream: streamOf('second').stream });
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(errors[0]).toMatchObject({ code: 53405 });
    expect(sent(0).source).toBe('first-c');
    expect(call.status()).toBe('open');

    // Later calls keep the stream the device had as well.
    connections[0].replaceFailure = undefined;
    call.disconnect();
    await openCall(device);
    expect(sent(1).source).toBe('first-c');
    expect(microphones).toBe(0);
  });
});
