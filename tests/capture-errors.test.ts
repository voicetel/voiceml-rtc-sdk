// A microphone that cannot be used, through a Device and the SIP transport:
// what the application hears of it, where, and in which order. A refused or
// missing microphone is the call's own failure in both directions, as the
// reference implementation has it: connect() resolves the call, which ends
// with `disconnect`, then the error. A media failure of any other kind
// rejects an outgoing connect() without a Call, and reports on an incoming
// call.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

async function failCall(
  direction: 'incoming' | 'outgoing',
  fault: unknown,
): Promise<{ heard: string[]; failure: unknown }> {
  const registrar = new FakeRegistrar(DOMAIN);
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), {
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  devices.push(device);
  await device.register();
  registrar.sdhOfferError = fault;

  const heard: string[] = [];
  const watch = (call: Call): void => {
    call.on('error', (error) => heard.push(`call.error ${error.code} ${call.status()} busy:${device.isBusy}`));
    call.on('disconnect', () => heard.push(`call.disconnect ${call.status()}`));
  };
  device.on('error', (error, call) => heard.push(`device.error ${error.code} ${call ? 'with' : 'without'} call`));

  let failure: unknown;
  if (direction === 'incoming') {
    device.on('incoming', (call) => {
      watch(call);
      call.accept();
    });
    registrar.sendIncomingInvite();
  } else {
    try {
      watch(await device.connect({ params: { To: 'bob' } }));
    } catch (error) {
      failure = error;
    }
  }
  await settled();
  await settled();
  expect(device.calls).toEqual([]);

  return { heard, failure };
}

describe.each(['incoming', 'outgoing'] as const)('an %s call', (direction) => {
  it.each([
    ['refused', 31401, new DOMException('Permission denied', 'NotAllowedError')],
    ['not found', 31402, new DOMException('Requested device not found', 'NotFoundError')],
  ])(`whose microphone is %s: connect() resolves the call, which disconnects, then reports %i on the call alone`, async (_, code, fault) => {
    const { heard, failure } = await failCall(direction, fault);

    expect(failure).toBeUndefined();
    expect(heard).toEqual([
      'call.disconnect closed',
      `call.error ${code} closed busy:false`,
    ]);
  });

  it(`whose media fails otherwise: ${direction === 'outgoing' ? 'connect() rejects without a Call event' : 'disconnects, then reports it on the call alone'}`, async () => {
    const { heard, failure } = await failCall(direction, new DOMException('no such codec', 'InvalidAccessError'));

    if (direction === 'outgoing') {
      expect(failure).toMatchObject({ code: 53000 });
      expect(heard).toEqual([]);
    } else {
      expect(failure).toBeUndefined();
      expect(heard).toEqual(['call.disconnect closed', 'call.error 53405 closed busy:false']);
    }
  });
});

// The same failures through the real acquisition: the sip.js browser media
// handler with the browser's own APIs stubbed, so a microphone failure
// travels through the documented mapping — the transport's initial
// acquisition, which knows that the failure came from getUserMedia itself
// and maps it whatever its name: a permission denial to 31401, everything
// else to 31402, with the browser's error kept as the originalError.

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
  private readonly sender = { track: null as Track | null, replaceTrack: () => Promise.resolve() };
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

type Request = Deferred<MediaStream> & { constraints: MediaStreamConstraints };
let requests: Request[];

function stubBrowser(): void {
  requests = [];
  vi.stubGlobal('MediaStream', Stream);
  vi.stubGlobal('MediaStreamTrackEvent', TrackEvent);
  vi.stubGlobal('RTCPeerConnection', PeerConnection);
  vi.stubGlobal('navigator', {
    userAgent: '',
    mediaDevices: {
      enumerateDevices: async () => [],
      getUserMedia: (constraints: MediaStreamConstraints) => {
        const request = deferred<MediaStream>();
        requests.push(Object.assign(request, { constraints }));
        return request.promise;
      },
    },
  });
}

function makeRealRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
  devices.push(device);
  return { device, registrar };
}

describe.each(['incoming', 'outgoing'] as const)('an %s call whose microphone fails in the real acquisition', (direction) => {
  beforeEach(() => stubBrowser());
  afterEach(() => vi.unstubAllGlobals());

  async function failReal(fault: unknown): Promise<{ heard: string[]; lastError: unknown }> {
    const { device, registrar } = makeRealRig();
    const heard: string[] = [];
    let lastError: unknown;
    device.on('error', (error, call) => heard.push(`device.error ${error.code} ${call ? 'with' : 'without'} call`));

    if (direction === 'incoming') {
      await device.register();
      let arrived: Call | undefined;
      device.on('incoming', (call) => {
        arrived = call;
        call.on('error', (error) => {
          lastError = error;
          heard.push(`call.error ${error.code} ${call.status()} busy:${device.isBusy}`);
        });
        call.on('disconnect', () => heard.push(`call.disconnect ${call.status()}`));
      });
      registrar.sendIncomingInvite();
      await vi.waitFor(() => expect(arrived).toBeDefined());
      arrived!.accept();
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
      requests[0].reject(fault);
    } else {
      // The acquisition keeps connect() pending until it settles: do not
      // await it before the microphone answers.
      const placed = device.connect({ params: { To: 'client:bob' } });
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
      requests[0].reject(fault);
      const call = await placed;
      call.on('error', (error) => {
        lastError = error;
        heard.push(`call.error ${error.code} ${call.status()} busy:${device.isBusy}`);
      });
      call.on('disconnect', () => heard.push(`call.disconnect ${call.status()}`));
    }
    await settled();
    await settled();
    expect(device.calls).toEqual([]);
    return { heard, lastError };
  }

  it.each([
    ['refused', 31401, new DOMException('Permission denied', 'NotAllowedError')],
    ['refused with the legacy code', 31401, Object.assign(new Error('denied'), { code: 31208 })],
    ['busy under a name the SDK does not know', 31402, new DOMException('The microphone is busy', 'InUseError')],
    ['not a DOMException at all', 31402, new Error('The microphone is on fire')],
  ])(
    'whose microphone is %s: connect() resolves the call, which disconnects, then reports %i on the call alone',
    async (_, code, fault) => {
      const { heard, lastError } = await failReal(fault);

      expect((lastError as { originalError?: unknown }).originalError).toBe(fault);
      expect(heard).toEqual(['call.disconnect closed', `call.error ${code} closed busy:false`]);
    },
  );

  it(`${direction === 'outgoing' ? 'ignores a failure that arrives after the device is destroyed' : 'ignores a failure that arrives after the call has closed'}`, async () => {
    const { device, registrar } = makeRealRig();
    const heard: string[] = [];
    device.on('error', (error) => heard.push(`device.error ${error.code}`));

    if (direction === 'incoming') {
      await device.register();
      let arrived: Call | undefined;
      device.on('incoming', (call) => {
        arrived = call;
        call.on('error', (error) => heard.push(`call.error ${error.code}`));
        call.on('disconnect', () => heard.push('call.disconnect'));
        call.accept();
      });
      registrar.sendIncomingInvite();
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
      // The far side gives up while the microphone is still being acquired.
      registrar.sendIncomingCancel();
      await settled();
      expect(arrived!.status()).toBe('closed');
      requests[0].reject(new Error('too late'));
    } else {
      const placed = device.connect({ params: { To: 'client:bob' } });
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
      device.destroy();
      requests[0].reject(new Error('too late'));
      const outcome = await placed.catch((error: unknown) => error);
      if (!(outcome instanceof Error) && outcome !== undefined) {
        (outcome as Call).on('error', (error) => heard.push(`call.error ${error.code}`));
        (outcome as Call).on('disconnect', () => heard.push('call.disconnect'));
      }
    }

    await settled();
    await settled();
    // A getUserMedia failure is ignored for a call that has closed: no
    // microphone error reaches the application.
    expect(heard.filter((line) => line.includes('31401') || line.includes('31402'))).toEqual([]);
    expect(device.calls).toEqual([]);
  });
});
