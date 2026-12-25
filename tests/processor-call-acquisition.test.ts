// When a local audio processor acquires the microphone: adding one with
// nothing chosen and no call opens nothing, the next call opens the default
// microphone through it, that microphone is released when the device has no
// call left, and unsetInputDevice() does not open it again.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { AudioProcessor } from '../src/media/audio-helper.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';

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
  const before = requests.length;
  const connecting = device.connect({ params: { To: 'client:bob' } });
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(before));
  return { connecting };
}

// Places a call and supplies the microphone it asks for.
async function outgoing(device: Device): Promise<Call> {
  const { connecting } = await pendingOutgoing(device);
  supply(requests.at(-1)!, 'default');
  return connecting;
}

async function incoming(device: Device, registrar: FakeRegistrar): Promise<Call> {
  const before = requests.length;
  await device.register();
  let arrived: Call | undefined;
  device.on('incoming', (call) => (arrived = call));
  registrar.sendIncomingInvite();
  await vi.waitFor(() => expect(arrived).toBeDefined());
  arrived!.accept();
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(before));
  return arrived!;
}

async function flush(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
  await flushMicrotasks();
}

interface Processor extends AudioProcessor {
  /** What the processor was given, and what it made of each, in order. */
  given: Stream[];
  made: Stream[];
  destroyed: Stream[];
}

function processor(name = 'processed'): Processor {
  const given: Stream[] = [];
  const made: Stream[] = [];
  const destroyed: Stream[] = [];
  return {
    given,
    made,
    destroyed,
    createProcessedStream: async (input: MediaStream) => {
      given.push(input as unknown as Stream);
      const out = new Stream(new Track(`${name}-${made.length}`));
      made.push(out);
      return out as unknown as MediaStream;
    },
    destroyProcessedStream: async (stream: MediaStream) => {
      destroyed.push(stream as unknown as Stream);
    },
  };
}

const sent = (index: number): string | undefined => connections[index]?.getSenders()[0]?.track?.source;
const tracksOf = (stream: Stream | MediaStream): Track[] => (stream as unknown as Stream).getTracks();
const isLive = (stream: Stream | MediaStream): boolean => tracksOf(stream).some((track) => !track.stopped);

async function ready(device: Device): Promise<void> {
  // The first reading of the devices runs from the constructor.
  await vi.waitFor(() => expect(device.audio!.availableInputDevices.size).toBeGreaterThan(0));
  await flush();
}

// Adds the processor, and checks before awaiting it that it opened nothing:
// an addProcessor that acquires would wait for a microphone never supplied.
async function add(device: Device, p: Processor): Promise<void> {
  const before = requests.length;
  const adding = device.audio!.addProcessor(p);
  await flush();
  expect(requests, 'addProcessor opened a microphone').toHaveLength(before);
  await adding;
}

async function hangUp(call: Call): Promise<void> {
  call.disconnect();
  await vi.waitFor(() => expect(call.status()).toBe('closed'));
  await flush();
}

describe('a local processor added with nothing chosen and no call', () => {
  it('opens no microphone at addProcessor', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();

    await add(device, p);

    expect(requests).toHaveLength(0);
    expect(p.given).toHaveLength(0);
    expect(device.audio!.inputDevice).toBeNull();
    expect(device.audio!.inputStream).toBeNull();
    expect(device.audio!.localProcessedStream).toBeNull();
  });

  it('processes the microphone of the next outgoing call, opened once at connect', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);

    const call = await outgoing(device);
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();

    expect(requests).toHaveLength(1);
    expect(p.given).toHaveLength(1);
    expect(tracksOf(p.given[0])[0].source).toBe('default');
    // The call sends the processed audio, not the raw microphone.
    expect(sent(0)).toBe('processed-0-c');
    expect(device.audio!.localProcessedStream).toBe(p.made[0]);
    expect(device.audio!.inputStream).toBe(p.made[0]);
    // The microphone opened for the call is not a selection.
    expect(device.audio!.inputDevice).toBeNull();
  });

  it('processes the microphone of an incoming call it accepts', async () => {
    const { device, registrar } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);

    const call = await incoming(device, registrar);
    expect(requests).toHaveLength(1);
    supply(requests[0], 'default');
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();

    expect(requests).toHaveLength(1);
    expect(p.given).toHaveLength(1);
    expect(sent(0)).toBe('processed-0-c');
    expect(device.audio!.localProcessedStream).toBe(p.made[0]);
  });

  it('releases what the call opened when the call ends, and the next call opens it again through the processor', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);
    const first = await outgoing(device);
    await vi.waitFor(() => expect(first.status()).toBe('open'));
    await flush();
    const raw = p.given[0];

    await hangUp(first);

    expect(isLive(raw)).toBe(false);
    expect(p.destroyed).toEqual([p.made[0]]);
    expect(device.audio!.localProcessedStream).toBeNull();
    expect(device.audio!.inputStream).toBeNull();

    const second = await outgoing(device);
    await vi.waitFor(() => expect(second.status()).toBe('open'));
    await flush();

    expect(requests).toHaveLength(2);
    expect(p.given).toHaveLength(2);
    expect(sent(1)).toBe('processed-1-c');
    expect(device.audio!.localProcessedStream).toBe(p.made[1]);
  });
});

describe('unsetInputDevice with a local processor', () => {
  it('releases the chosen microphone and opens nothing until the next call, which opens the default through the processor', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);
    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    supply(requests[0], 'headset');
    await selection;
    await flush();
    expect(device.audio!.localProcessedStream).toBe(p.made[0]);

    const unsetting = device.audio!.unsetInputDevice();
    await flush();
    expect(requests, 'unsetInputDevice opened a microphone').toHaveLength(1);
    await unsetting;

    expect(isLive(p.given[0])).toBe(false);
    expect(p.destroyed).toEqual([p.made[0]]);
    expect(device.audio!.inputDevice).toBeNull();
    expect(device.audio!.inputStream).toBeNull();
    expect(device.audio!.localProcessedStream).toBeNull();

    const connecting = device.connect({ params: { To: 'client:bob' } });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].constraints).toEqual({ audio: true });
    supply(requests[1], 'default');
    const call = await connecting;
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();

    expect(requests).toHaveLength(2);
    expect(p.given).toHaveLength(2);
    expect(sent(0)).toBe('processed-1-c');
  });
});

describe('the call-time microphone and the other inputs', () => {
  it('a fileInputStream is sent as it is: no microphone is opened and the processor is not used', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
    const file = new Stream(new Track('file'));
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), {
      transport,
      fileInputStream: file as unknown as MediaStream,
    });
    devices.push(device);
    await ready(device);
    const p = processor();
    await add(device, p);

    const call = await device.connect({ params: { To: 'client:bob' } });
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();

    expect(requests).toHaveLength(0);
    expect(p.given).toHaveLength(0);
    expect(sent(0)).toBe('file-c');
  });

  it('a second call while the first holds it takes a clone, and it is released only when both have ended', async () => {
    const { device, registrar } = makeRig({ allowIncomingWhileBusy: true });
    await ready(device);
    const p = processor();
    await add(device, p);
    const first = await outgoing(device);
    await vi.waitFor(() => expect(first.status()).toBe('open'));
    await device.register();
    let second: Call | undefined;
    device.on('incoming', (call) => (second = call));
    registrar.sendIncomingInvite();
    await vi.waitFor(() => expect(second).toBeDefined());
    second!.accept();
    await vi.waitFor(() => expect(second!.status()).toBe('open'));
    await flush();

    expect(requests).toHaveLength(1);
    expect(sent(1)).toBe('processed-0-c');

    await hangUp(first);
    expect(isLive(p.given[0])).toBe(true);
    expect(p.destroyed).toEqual([]);

    await hangUp(second!);
    expect(isLive(p.given[0])).toBe(false);
    expect(p.destroyed).toEqual([p.made[0]]);
  });
});

describe('a fileInputStream and what is no selection of a microphone', () => {
  const headset = { kind: 'audioinput', deviceId: 'headset', label: 'Headset' };
  const fallback = { kind: 'audioinput', deviceId: 'default', label: 'Default' };
  let listed: object[];
  let listeners: Array<() => void>;

  beforeEach(() => {
    listed = [fallback, headset];
    listeners = [];
    Object.assign(navigator.mediaDevices, {
      enumerateDevices: async () => listed,
      addEventListener: (_: string, listener: () => void) => listeners.push(listener),
    });
  });

  async function fileRig() {
    const registrar = new FakeRegistrar(DOMAIN);
    const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
    const fileInputStream = new Stream(new Track('file')) as unknown as MediaStream;
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport, fileInputStream });
    devices.push(device);
    await ready(device);
    const place = async (): Promise<Call> => {
      const call = await device.connect({ params: { To: 'client:bob' } });
      await vi.waitFor(() => expect(call.status()).toBe('open'));
      await flush();
      return call;
    };
    return { device, place, audio: device.audio! };
  }

  async function plug(...devicesListed: object[]): Promise<void> {
    listed = devicesListed;
    listeners.forEach((listener) => listener());
    await flush();
    await flush();
  }

  // Not awaited: one that opens a microphone waits for it, and none is supplied.
  it.each<[string, (audio: NonNullable<Device['audio']>) => unknown]>([
    ['setAudioConstraints()', (audio) => audio.setAudioConstraints({ echoCancellation: false })],
    ['unsetAudioConstraints()', (audio) => audio.unsetAudioConstraints()],
    ['a devicechange', () => plug(fallback)],
    ['addProcessor()', (audio) => audio.addProcessor(processor())],
  ])('%s leaves the call and the next one on the file', async (_, change) => {
    const { device, place, audio } = await fileRig();
    const call = await place();

    void change(audio);
    await flush();
    expect(requests).toHaveLength(0);
    expect(sent(0)).toBe('file-c');
    expect(audio.inputDevice).toBeNull();

    await hangUp(call);
    await place();
    expect(requests).toHaveLength(0);
    expect(sent(1)).toBe('file-c');
    expect(device.calls).toHaveLength(1);
  });

  it('setAudioConstraints() with no call leaves the next one on the file, and holds for a microphone chosen later', async () => {
    const { place, audio } = await fileRig();
    await audio.setAudioConstraints({ echoCancellation: false });
    await place();
    expect(requests).toHaveLength(0);
    expect(sent(0)).toBe('file-c');

    const choosing = audio.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].constraints).toEqual({ audio: { echoCancellation: false, deviceId: { exact: 'headset' } } });
    supply(requests[0], 'headset');
    await choosing;
    await flush();
    expect(sent(0)).toBe('headset-c');

    // The microphone is the input now: constraints reacquire it again.
    void audio.unsetAudioConstraints();
    await flush();
    expect(requests).toHaveLength(2);
  });

  it('a file given over a chosen microphone stays when that one is unplugged, and gives way when it is chosen again', async () => {
    const { device } = makeRig();
    await ready(device);
    const audio = device.audio!;
    const choosing = audio.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    supply(requests[0], 'headset');
    await choosing;
    const call = await device.connect({ params: { To: 'client:bob' } });
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    const file = new Stream(new Track('file')) as unknown as MediaStream;
    device.updateOptions({ fileInputStream: file });
    await flush();
    expect(sent(0)).toBe('file-c');

    void audio.setAudioConstraints({ echoCancellation: false });
    await flush();
    expect(requests).toHaveLength(1);

    void audio.setInputDevice('headset');
    await flush();
    expect(requests).toHaveLength(2);
    supply(requests[1], 'headset-again');
    await flush();
    expect(sent(0)).toBe('headset-again-c');

    device.updateOptions({ fileInputStream: file });
    await flush();
    await plug(fallback);
    expect(audio.inputDevice).toBeNull();
    expect(requests).toHaveLength(2);
    expect(sent(0)).toBe('file-c');
  });

  it('a file given during a call that captures through a processor stays for the next call', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);
    const call = await outgoing(device);
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();
    device.updateOptions({ fileInputStream: new Stream(new Track('file')) as unknown as MediaStream });
    await flush();
    void device.audio!.removeProcessor(p);
    await flush();
    expect(p.destroyed).toEqual(p.made);

    await hangUp(call);
    expect(isLive(p.given[0])).toBe(false);
    await device.connect({ params: { To: 'client:bob' } });
    await flush();
    expect(requests).toHaveLength(1);
    expect(sent(1)).toBe('file-c');
  });
});

describe('the call-time microphone and a selection in flight', () => {
  it('a call placed while a selection opens waits for it, and sends the chosen microphone through the processor', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);

    const selection = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const connecting = device.connect({ params: { To: 'client:bob' } });
    await flush();
    supply(requests[0], 'headset');
    await selection;
    // A microphone the call asked for meanwhile is released, not sent.
    await flush();
    for (const request of requests.slice(1)) supply(request, 'default');
    const call = await connecting;
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();

    expect(device.audio!.inputDevice?.deviceId).toBe('headset');
    expect(sent(0)).toBe('processed-0-c');
    expect(device.audio!.localProcessedStream).toBe(p.made[0]);
    for (const extra of p.given.slice(1)) expect(isLive(extra)).toBe(false);
  });

  it('a selection made while the call-time microphone opens takes over from it', async () => {
    const { device } = makeRig();
    await ready(device);
    const p = processor();
    await add(device, p);

    const { connecting } = await pendingOutgoing(device);
    const selection = device.audio!.setInputDevice('headset');
    await flush();
    supply(requests[0], 'default');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    supply(requests[1], 'headset');
    await selection;
    const call = await connecting;
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    await flush();

    expect(device.audio!.inputDevice?.deviceId).toBe('headset');
    expect(isLive(p.given[0])).toBe(false);
    expect(sent(0)).toBe('processed-1-c');

    await hangUp(call);
    // A selection outlives its calls.
    expect(isLive(p.given[1])).toBe(true);
  });
});
