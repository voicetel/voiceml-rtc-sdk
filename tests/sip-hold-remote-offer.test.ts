// The far side's own offers while a call is held here, with the real media
// handler of sip.js over a fake peer connection that answers as its
// transceiver says.

import { afterEach, beforeEach, expect, describe, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, SAMPLE_OFFER_SDP, headerOf } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';

const directed = (sdp: string, direction: string): string => sdp.replace('a=sendrecv', `a=${direction}`);
const directionOf = (sdp: string): string | undefined => /^a=(sendonly|recvonly|sendrecv|inactive)\r?$/m.exec(sdp)?.[1];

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
  readonly transceiver = { direction: 'sendrecv', sender: this.sender };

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
    return Promise.resolve({ type: 'offer', sdp: directed(SAMPLE_OFFER_SDP, this.transceiver.direction) });
  }
  createAnswer(): Promise<RTCSessionDescriptionInit> {
    return Promise.resolve({ type: 'answer', sdp: directed(SAMPLE_ANSWER_SDP, this.transceiver.direction) });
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

beforeEach(() => {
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
      enumerateDevices: async () => [],
      getUserMedia: async () => new Stream(new Track('default')),
    },
  });
});

afterEach(async () => {
  devices.splice(0).forEach((device) => device.destroy());
  await flushMicrotasks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openCall(): Promise<{ call: Call; registrar: FakeRegistrar }> {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({ domain: DOMAIN, transportConstructor: registrar.transportConstructor() });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
  devices.push(device);
  const call = await device.connect({ params: { To: 'client:bob' } });
  await waitForOpen(call);
  return { call, registrar };
}

/** Offers a direction from the far side, and gives the one it is answered with. */
async function offered(registrar: FakeRegistrar, direction: string): Promise<string | undefined> {
  const answers = () => registrar.received.filter((message) =>
    message.isResponse && message.statusCode === 200 && (headerOf(message, 'cseq') ?? '').includes('INVITE'));
  const before = answers().length;
  registrar.sendRemoteReInvite(directed(SAMPLE_OFFER_SDP, direction));
  await vi.waitFor(() => expect(answers()).toHaveLength(before + 1));
  registrar.acknowledgeReInvite();
  await flushMicrotasks();
  return directionOf(answers().at(-1)!.body);
}

const lastOffer = (registrar: FakeRegistrar): string | undefined =>
  directionOf(registrar.received.filter((message) => message.method === 'INVITE').at(-1)!.body);

describe('an offer of the far side while the call is held here (#393)', () => {
  it('does not lift the hold, and resuming does', async () => {
    const { call, registrar } = await openCall();
    expect(await offered(registrar, 'sendrecv')).toBe('sendrecv');

    await call.hold();
    expect(lastOffer(registrar)).toBe('sendonly');
    expect(await offered(registrar, 'sendrecv')).toBe('sendonly');
    expect(await offered(registrar, 'sendonly')).toBe('inactive');
    expect(call.isOnHold()).toBe(true);

    await call.hold(false);
    expect(lastOffer(registrar)).toBe('sendrecv');
    // What the browser does follows the transceiver, not the text alone.
    expect(connections[0].transceiver.direction).toBe('sendrecv');
    expect(await offered(registrar, 'sendrecv')).toBe('sendrecv');
  });

  it('is answered as usual after a hold the platform refused', async () => {
    const { call, registrar } = await openCall();
    registrar.script.inviteBehavior = { mode: 'reject', status: 488, reason: 'Not Acceptable Here' };
    await expect(call.hold()).rejects.toBeDefined();
    expect(await offered(registrar, 'sendrecv')).toBe('sendrecv');
  });
});

describe('a hold that meets an offer of the far side (#437)', () => {
  const invites = (registrar: FakeRegistrar): number =>
    registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length;

  /** An offer of the far side's that waits for its ACK. */
  async function unacknowledged(registrar: FakeRegistrar): Promise<void> {
    const before = registrar.received.length;
    registrar.sendRemoteReInvite(SAMPLE_OFFER_SDP);
    await vi.waitFor(() => expect(registrar.received.slice(before).some(({ statusCode }) => statusCode === 200)).toBe(true));
  }

  it.each([true, false])('waits for the ACK of that offer, then goes out (hold %s)', async (onHold) => {
    const { call, registrar } = await openCall();
    if (!onHold) {
      await call.hold();
    }
    await unacknowledged(registrar);
    const before = invites(registrar);

    const change = call.hold(onHold);
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(invites(registrar)).toBe(before);
    expect(connections[0].signalingState).toBe('stable');

    registrar.acknowledgeReInvite();
    await change;
    expect(call.isOnHold()).toBe(onHold);
    expect(lastOffer(registrar)).toBe(onHold ? 'sendonly' : 'sendrecv');
  });

  it('is refused when that offer never ends, and leaves the call as it was', async () => {
    const { call, registrar } = await openCall();
    await unacknowledged(registrar);
    const before = invites(registrar);

    await expect(call.hold()).rejects.toThrow('A re-INVITE is already in flight; try again.');
    expect(invites(registrar)).toBe(before);
    expect(call.isOnHold()).toBe(false);
    expect(call.status()).toBe('open');
  });

  it('is refused when the call ends while it waits', async () => {
    const { call, registrar } = await openCall();
    await unacknowledged(registrar);
    const outcome = expect(call.hold()).rejects.toThrow(/ended|over/);
    call.disconnect();
    await outcome;
    expect(call.isOnHold()).toBe(false);
  });

  it('is offered again after a 491', async () => {
    const { call, registrar } = await openCall();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const usual = registrar.script.inviteBehavior;
    registrar.script.inviteBehavior = { mode: 'reject', status: 491, reason: 'Request Pending' };
    const change = call.hold();
    // The registrar challenges the offer first, then refuses it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(connections[0].signalingState).toBe('stable');
    registrar.script.inviteBehavior = usual;

    await change;
    expect(call.isOnHold()).toBe(true);
    expect(lastOffer(registrar)).toBe('sendonly');
  });

  it('gives up after three 491s', async () => {
    const { call, registrar } = await openCall();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    registrar.script.inviteBehavior = { mode: 'reject', status: 491, reason: 'Request Pending' };

    await expect(call.hold()).rejects.toThrow('The hold offer kept meeting another re-INVITE; try again.');
    expect(call.isOnHold()).toBe(false);
    expect(call.status()).toBe('open');
  }, 10_000);

  it('takes back an offer the platform refused, so the next one can be made', async () => {
    const { call, registrar } = await openCall();
    const usual = registrar.script.inviteBehavior;
    registrar.script.inviteBehavior = { mode: 'reject', status: 488, reason: 'Not Acceptable Here' };
    await expect(call.hold()).rejects.toBeDefined();
    expect(connections[0].signalingState).toBe('stable');

    registrar.script.inviteBehavior = usual;
    await call.hold();
    expect(call.isOnHold()).toBe(true);
  });
});
