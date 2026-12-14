// Initial microphone ownership through the real sip.js browser media handler:
// delayed acquisition, replacement, closure and a pending replaceTrack.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const HEADSET = { deviceId: { exact: 'headset' } };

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
  replaceGate: Promise<void> | undefined;
  replaceCalls = 0;
  private readonly sender = {
    track: null as Track | null,
    replaceTrack: (track: Track | null): Promise<void> => {
      this.replaceCalls += 1;
      const change = () => {
        this.sender.track = track;
      };
      if (this.replaceGate) return this.replaceGate.then(change);
      change();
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

interface Request extends Deferred<MediaStream> {
  constraints: MediaStreamConstraints;
}

const devices: Device[] = [];
let requests: Request[];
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
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'headset', label: 'Headset' },
        { kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' },
      ],
      getUserMedia: (constraints: MediaStreamConstraints) => {
        const request = deferred<MediaStream>();
        requests.push(Object.assign(request, { constraints }));
        return request.promise;
      },
    },
  });
});

afterEach(async () => {
  devices.splice(0).forEach((device) => device.destroy());
  await flushMicrotasks();
  vi.unstubAllGlobals();
});

function makeRig(options: { allowIncomingWhileBusy?: boolean } = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport, ...options });
  devices.push(device);
  return { device, registrar, transport };
}

function supply(request: Request, source: string): Track {
  const track = new Track(source);
  request.resolve(new Stream(track) as unknown as MediaStream);
  return track;
}

async function outgoing(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: 'client:bob' } });
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
  return call;
}

async function incoming(device: Device, registrar: FakeRegistrar): Promise<Call> {
  await device.register();
  let arrived: Call | undefined;
  device.on('incoming', (call) => (arrived = call));
  registrar.sendIncomingInvite();
  await vi.waitFor(() => expect(arrived).toBeDefined());
  arrived!.accept();
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
  return arrived!;
}

async function flush(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
  await flushMicrotasks();
}

describe('initial input ownership', () => {
  it('stops an outgoing result that arrives after disconnect, with no late events', async () => {
    const { device } = makeRig();
    const call = await outgoing(device);
    const events: string[] = [];
    call.on('error', () => events.push('error'));
    call.on('disconnect', () => events.push('disconnect'));
    call.disconnect();
    events.length = 0;

    const late = supply(requests[0], 'default');
    await flush();

    expect(late.stopped).toBe(true);
    expect(events).toEqual([]);
    expect(call.status()).toBe('closed');
  });

  it('stops an incoming result that arrives after destroy, with no late events', async () => {
    const { device, registrar } = makeRig();
    const call = await incoming(device, registrar);
    const events: string[] = [];
    call.on('error', () => events.push('error'));
    call.on('disconnect', () => events.push('disconnect'));
    device.destroy();
    events.length = 0;

    const late = supply(requests[0], 'default');
    await flush();

    expect(late.stopped).toBe(true);
    expect(events).toEqual([]);
    expect(call.status()).toBe('closed');
  });

  it.each(['outgoing', 'incoming'])('suppresses a late %s acquisition failure after closure', async (direction) => {
    const { device, registrar } = makeRig();
    const call = direction === 'outgoing' ? await outgoing(device) : await incoming(device, registrar);
    const errors: unknown[] = [];
    call.on('error', (error) => errors.push(error));
    call.disconnect();

    requests[0].reject(new DOMException('too late', 'InvalidStateError'));
    await flush();

    expect(errors).toEqual([]);
    expect(call.status()).toBe('closed');
  });

  it.each(['outgoing', 'incoming'])('stops the initial %s result when an input selection supersedes it', async (direction) => {
    const { device, registrar } = makeRig();
    const call = direction === 'outgoing' ? await outgoing(device) : await incoming(device, registrar);

    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const selected = supply(requests[1], 'headset');
    await selection;
    const initial = supply(requests[0], 'default');
    await flush();

    expect(initial.stopped).toBe(true);
    expect(selected.stopped).toBe(false);
    expect(connections[0].getSenders()[0].track).toBe(selected);
    expect(requests[1].constraints).toEqual({ audio: HEADSET });
    expect(call.status()).toBe('open');
  });

  it.each(['connect', 'accept'])('makes %s wait for a pending selection instead of taking its old constraints', async (method) => {
    const { device, registrar, transport } = makeRig({ allowIncomingWhileBusy: true });
    const first = await outgoing(device);
    supply(requests[0], 'default');
    await vi.waitFor(() => expect(first.status()).toBe('open'));
    await device.register();

    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    let incomingMedia: Call | undefined;
    if (method === 'connect') {
      const media = transport.connect({ To: 'client:bob' });
      const opened = vi.fn();
      media.on('open', opened);
      await flush();
      expect(requests).toHaveLength(2);
      supply(requests[1], 'headset');
      await selection;
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      expect(requests[2].constraints).toEqual({ audio: HEADSET, video: false });
      supply(requests[2], 'headset-later');
      await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
      media.disconnect();
    } else {
      device.on('incoming', (call) => (incomingMedia = call));
      registrar.sendIncomingInvite();
      await vi.waitFor(() => expect(incomingMedia).toBeDefined());
      incomingMedia!.accept();
      await flush();
      expect(requests).toHaveLength(2);
      supply(requests[1], 'headset');
      await selection;
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      expect(requests[2].constraints).toEqual({ audio: HEADSET, video: false });
      supply(requests[2], 'headset-later');
      await vi.waitFor(() => expect(incomingMedia!.status()).toBe('open'));
    }
  });

  it('closes both tracks when the call ends during replaceTrack and raises nothing later', async () => {
    const { device } = makeRig();
    const call = await outgoing(device);
    const initial = supply(requests[0], 'default');
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    const gate = deferred<void>();
    connections[0].replaceGate = gate.promise;

    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const selected = supply(requests[1], 'headset');
    await vi.waitFor(() => expect(connections[0].replaceCalls).toBe(1));
    expect(connections[0].getSenders()[0].track).toBe(initial);
    const events: string[] = [];
    call.on('error', () => events.push('error'));
    call.on('disconnect', () => events.push('disconnect'));
    call.disconnect();
    events.length = 0;
    gate.resolve();
    await selection;
    await flush();

    expect(initial.stopped).toBe(true);
    expect(selected.stopped).toBe(true);
    expect(events).toEqual([]);
  });
});
