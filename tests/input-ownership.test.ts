// Initial microphone ownership through the real sip.js browser media handler:
// delayed acquisition, replacement, closure and a pending replaceTrack.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandler } from 'sip.js';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { InitialInput } from '../src/sip/initial-input.js';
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

async function pendingOutgoing(device: Device): Promise<{ connecting: Promise<Call> }> {
  const connecting = device.connect({ params: { To: 'client:bob' } });
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
  return { connecting };
}

async function outgoing(device: Device): Promise<Call> {
  const { connecting } = await pendingOutgoing(device);
  supply(requests[0], 'default');
  return connecting;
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
  it('stops a delayed outgoing result when early setup is destroyed, without exposing a call', async () => {
    const { device } = makeRig();
    const { connecting } = await pendingOutgoing(device);
    const events: string[] = [];
    device.on('error', () => events.push('error'));
    device.on('destroyed', () => events.push('destroyed'));
    device.destroy();
    events.length = 0;

    const late = supply(requests[0], 'default');
    const failure = await connecting.catch((error: unknown) => error);
    await flush();

    expect(late.stopped).toBe(true);
    expect(failure).toBeDefined();
    expect(device.calls).toEqual([]);
    expect(events).toEqual([]);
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
    const call = direction === 'incoming' ? await incoming(device, registrar) : undefined;
    const pending = call ? undefined : await pendingOutgoing(device);
    const errors: unknown[] = [];
    call?.on('error', (error) => errors.push(error));
    device.on('error', (error) => errors.push(error));
    if (call) call.disconnect();
    else device.destroy();

    requests[0].reject(new DOMException('too late', 'InvalidStateError'));
    if (pending) await expect(pending.connecting).rejects.toBeDefined();
    await flush();

    expect(errors).toEqual([]);
    if (call) expect(call.status()).toBe('closed');
    else expect(device.calls).toEqual([]);
  });

  it.each(['outgoing', 'incoming'])('stops the initial %s result when an input selection supersedes it', async (direction) => {
    const { device, registrar } = makeRig();
    const earlyCall = direction === 'incoming' ? await incoming(device, registrar) : undefined;
    const pending = earlyCall ? undefined : await pendingOutgoing(device);

    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const selected = supply(requests[1], 'headset');
    await selection;
    const initial = supply(requests[0], 'default');
    const call = earlyCall ?? await pending!.connecting;
    await flush();

    expect(initial.stopped).toBe(true);
    expect(selected.stopped).toBe(false);
    // The call sends a clone of the stream the selection holds: the held
    // track itself stays live for the calls that come later.
    expect(connections[0].getSenders()[0].track!.source).toBe('headset-c');
    expect(requests[1].constraints).toEqual({ audio: HEADSET });
    expect(call.status()).toBe('open');
  });

  it.each(['connect', 'accept'])('makes %s wait for a pending selection and start from the stream it holds', async (method) => {
    const { device, registrar, transport } = makeRig({ allowIncomingWhileBusy: true });
    const first = await outgoing(device);
    await vi.waitFor(() => expect(first.status()).toBe('open'));
    await device.register();

    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    let incomingMedia: Call | undefined;
    if (method === 'connect') {
      const opened = vi.fn();
      const connecting = transport.connect({ To: 'client:bob' }).then((media) => {
        media.on('open', opened);
        return media;
      });
      await flush();
      // The new call does not open a microphone of its own while the
      // selection is in flight: it waits, and starts from what it holds.
      expect(requests).toHaveLength(2);
      supply(requests[1], 'headset');
      await selection;
      const media = await connecting;
      await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
      expect(requests).toHaveLength(2);
      expect(connections[1].getSenders()[0].track!.source).toBe('headset-c');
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
      await vi.waitFor(() => expect(incomingMedia!.status()).toBe('open'));
      expect(requests).toHaveLength(2);
      expect(connections[1].getSenders()[0].track!.source).toBe('headset-c');
    }
  });

  it("closes the call's own tracks when it ends during replaceTrack, keeping the selection, and raises nothing later", async () => {
    const { device } = makeRig();
    const call = await outgoing(device);
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    const initial = connections[0].getSenders()[0].track!;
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

    // What the call closes is the call's own: the first track, which the
    // clone replaced, and the clone itself. The stream the selection holds
    // outlives the call, as 's does.
    expect(initial.stopped).toBe(true);
    expect(connections[0].getSenders()[0].track!.stopped).toBe(true);
    expect(selected.stopped).toBe(false);
    expect(device.audio!.inputDevice?.deviceId).toBe('headset');
    expect(events).toEqual([]);
  });
});

// The hand-off gap is driven through InitialInput directly: with a held
// selection the initial acquisition clones without a getUserMedia a test
// could hold, so between the ticketed result and sip.js's setLocalMediaStream
// continuation there is no test-visible suspension — no device-level
// interleaving reaches the gap deterministically.
describe('a failed superseding selection inside the hand-off gap', () => {
  it('reopens the held selection, not a fresh acquisition', async () => {
    const acquisitions: string[] = [];
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: async () => {
          acquisitions.push('fresh');
          return new Stream(new Track('fresh')) as unknown as MediaStream;
        },
      },
    });

    // What the guarded wrapper's refresh awaits: the selection that
    // superseded the ticketed result, and failed.
    const failed = Promise.reject(new DOMException('denied', 'NotAllowedError'));
    failed.catch(() => undefined);

    const applied: MediaStream[] = [];
    const guarded = {
      setLocalMediaStream: async (stream: MediaStream): Promise<void> => {
        applied.push(stream);
      },
    };
    const handler = guarded as unknown as SessionDescriptionHandler;

    const input = new InitialInput({
      ended: () => false,
      constraints: () => ({ audio: true }),
      pendingSelection: () => failed,
    });
    const held = new Stream(new Track('held'));
    input.guard(handler);

    const acquired = await input.acquire({ audio: true }, handler, () => held as unknown as MediaStream);
    expect(applied).toEqual([]);

    // The selection supersedes the ticketed result and fails before sip.js's
    // continuation hands it over: the refresh stops it and reopens what the
    // application holds.
    input.supersede();
    await guarded.setLocalMediaStream(acquired);

    // The stale result is stopped, the held stream itself is not, and the
    // hand-off got a clone of the held one: nothing was acquired afresh.
    expect((acquired.getTracks()[0] as unknown as Track).stopped).toBe(true);
    expect(held.getTracks()[0].stopped).toBe(false);
    expect(acquisitions).toEqual([]);
    expect(applied).toHaveLength(1);
    expect((applied[0].getTracks()[0] as unknown as Track).source).toBe('held-c');
  });
});
