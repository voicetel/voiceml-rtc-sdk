// Call quality and audio devices through a Device and the SIP transport:
// what the monitor measures is raised on the call, and what the application
// chooses in device.audio reaches the calls.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory } from 'sip.js';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import type { FakeSessionDescriptionHandler } from './helpers/fake-registrar.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

interface Track {
  id: string;
  enabled: boolean;
  stopped: boolean;
  stop(): void;
}

interface Stream {
  getTracks(): Track[];
  getAudioTracks(): Track[];
  clone(): Stream;
}

const makeTrack = (id: string): Track => {
  const track: Track = { id, enabled: true, stopped: false, stop: () => (track.stopped = true) };
  return track;
};

// As a browser's stream: a clone carries new tracks of its own, which are
// stopped without stopping the ones cloned from.
const makeStream = (track: Track): Stream => ({
  getTracks: () => [track],
  getAudioTracks: () => [track],
  clone: () => makeStream(makeTrack(`${track.id}-c`)),
});

let opened: Array<{ constraints: MediaStreamConstraints; track: Track }> = [];
let refuseMicrophone: unknown;
let listedDevices: MediaDeviceInfo[];
let deviceChangeListeners: Set<() => void>;

const mediaDevice = (kind: MediaDeviceKind, deviceId: string): MediaDeviceInfo =>
  ({ kind, deviceId, label: deviceId, groupId: '' }) as MediaDeviceInfo;

beforeEach(() => {
  vi.useFakeTimers();
  opened = [];
  refuseMicrophone = undefined;
  listedDevices = [
    mediaDevice('audioinput', 'headset'),
    mediaDevice('audiooutput', 'speaker'),
    mediaDevice('audiooutput', 'speaker2'),
  ];
  deviceChangeListeners = new Set();
  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: vi.fn(async () => listedDevices),
      addEventListener: (_: string, listener: () => void) => deviceChangeListeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => deviceChangeListeners.delete(listener),
      getUserMedia: async (constraints: MediaStreamConstraints) => {
        if (refuseMicrophone !== undefined) {
          throw refuseMicrophone;
        }
        const track = makeTrack(`track-${opened.length}`);
        opened.push({ constraints, track });
        return makeStream(track);
      },
    },
  });
  vi.stubGlobal('HTMLAudioElement', class {
    setSinkId(): void {}
  });
});

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function flush(turns = 80): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
}

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const base = registrar.sdhFactory();
  const offered: unknown[] = [];
  const used: unknown[] = [];
  const getStats = vi.fn(async () => new Map<string, unknown>([
    ['O', { id: 'O', type: 'outbound-rtp', kind: 'audio', codecId: 'C', timestamp: 1, packetsSent: 50 }],
    ['C', { id: 'C', type: 'codec', mimeType: 'audio/PCMU', timestamp: 1 }],
  ]));
  const factory: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = base(session, options) as FakeSessionDescriptionHandler;
    Object.assign(sdh.peerConnection, { getStats });
    Object.assign(sdh, { setLocalMediaStream: async (stream: unknown) => void used.push(stream) });
    const getDescription = sdh.getDescription.bind(sdh);
    sdh.getDescription = (given, modifiers) => {
      offered.push((given as { constraints?: unknown } | undefined)?.constraints);
      return getDescription(given, modifiers);
    };
    return sdh;
  };
  const plug = async (next: MediaDeviceInfo[]): Promise<void> => {
    listedDevices = next;
    for (const listener of deviceChangeListeners) listener();
    await flush();
  };
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), {
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: factory,
    },
  });
  devices.push(device);
  return { registrar, device, offered, used, getStats, plug };
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+15550001111' } });
  await flush();
  expect(call.status()).toBe('open');
  return call;
}

describe('call quality', () => {
  it('is raised on an open call once a second, and no more once the call is over', async () => {
    const { device } = makeRig();
    const call = await openCall(device);
    const samples: string[] = [];
    call.on('sample', (sample) => samples.push(sample.codecName));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(samples).toEqual(['pcmu', 'pcmu', 'pcmu']);
    expect(call.codec).toBe('pcmu');

    call.disconnect();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(samples).toHaveLength(3);
  });

  it.each(['the far side', 'this side'])('stops being measured when %s ends the call', async (side) => {
    const { device, registrar, getStats } = makeRig();
    const call = await openCall(device);
    if (side === 'this side') {
      call.disconnect();
    } else {
      registrar.sendRemoteBye('outgoing');
    }
    await flush();
    getStats.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(getStats).not.toHaveBeenCalled();
  });

  it('warns on the call', async () => {
    const { device } = makeRig();
    const call = await openCall(device);
    const warnings: string[] = [];
    call.on('warning', (name) => warnings.push(name));
    await vi.advanceTimersByTimeAsync(8_000);

    expect(warnings).toEqual(
      expect.arrayContaining(['low-bytes-received', 'low-bytes-sent']),
    );
  });

  it('keeps the codec that was negotiated while the browser names none', async () => {
    const { device, getStats } = makeRig();
    getStats.mockResolvedValue(new Map());
    const call = await openCall(device);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(call.codec).toBe('opus');
  });
});

describe('the warning of a lost ICE connectivity', () => {
  it('is raised on the loss, without data, and cleared on the recovery', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const warnings: unknown[][] = [];
    const cleared: string[] = [];
    call.on('warning', (...args: unknown[]) => warnings.push(args));
    call.on('warning-cleared', (name) => cleared.push(name));
    const pc = registrar.sdhs[0].fakePeerConnection;

    pc.setIceConnectionState('disconnected');
    // A single argument, as documented: no undefined second one. The
    // clearing below is single-argument for the same reason.
    expect(warnings).toEqual([['ice-connectivity-lost']]);
    // `reconnecting` is emitted only when a restart actually begins; a
    // disconnection without the low-bytes evidence leaves the call open.
    expect(call.status()).toBe('open');

    pc.setIceConnectionState('connected');
    expect(cleared).toEqual(['ice-connectivity-lost']);
    expect(call.status()).toBe('open');
  });

  it('is cleared after a failure that never raised it', async () => {
    const { device, registrar } = makeRig();
    const call = await openCall(device);
    const warnings: string[] = [];
    const cleared: string[] = [];
    call.on('warning', (name) => warnings.push(name));
    call.on('warning-cleared', (name) => cleared.push(name));
    const pc = registrar.sdhs[0].fakePeerConnection;

    pc.setIceConnectionState('failed');
    expect(warnings).toEqual([]);

    pc.setIceConnectionState('connected');
    expect(cleared).toEqual(['ice-connectivity-lost']);
  });
});

describe('device.audio', () => {
  it('is null where there are no media devices, or the transport cannot change them', () => {
    const custom = new Device('t', { transport: new FakeTransport() });
    devices.push(custom);
    expect(custom.audio).toBeNull();

    vi.stubGlobal('navigator', {});
    expect(makeRig().device.audio).toBeNull();
  });

  it('has a call that starts later capture from the microphone chosen', async () => {
    const { device, offered } = makeRig();
    await openCall(device).then((call) => call.disconnect());
    expect(offered).toEqual([{ audio: true, video: false }]);

    // The selection is acquired at once: it does not wait for a call to
    // need it.
    await device.audio!.setInputDevice('headset');
    expect(opened).toHaveLength(1);
    expect(opened[0].constraints).toEqual({ audio: { deviceId: { exact: 'headset' } } });
    await openCall(device);
    expect(offered.at(-1)).toEqual({ audio: { deviceId: { exact: 'headset' } }, video: false });
  });

  it('has a ringing call answered with the microphone chosen while it rang', async () => {
    const { device, registrar, offered } = makeRig();
    await device.register();
    let incoming: Call | undefined;
    device.on('incoming', (call) => (incoming = call));
    registrar.sendIncomingInvite();
    await flush();
    await device.audio!.setInputDevice('headset');
    incoming!.accept();
    await flush();

    expect(incoming!.status()).toBe('open');
    expect(offered).toEqual([{ audio: { deviceId: { exact: 'headset' } }, video: false }]);
  });

  it('changes the microphone of a call in progress, and keeps it muted', async () => {
    const { device, used } = makeRig();
    const call = await openCall(device);
    call.mute();
    await device.audio!.setInputDevice('headset');

    expect(opened[0].constraints).toEqual({ audio: { deviceId: { exact: 'headset' } } });
    expect(used).toHaveLength(1);
    // The call is given a clone of the stream the selection holds: the
    // clone is muted as the track it replaces was, and the selection's own
    // track is left alone.
    const sent = (used[0] as Stream).getAudioTracks();
    expect(sent[0].enabled).toBe(false);
    expect(sent[0].id).not.toBe(opened[0].track.id);
    expect(opened[0].track.enabled).toBe(true);
    expect(call.status()).toBe('open');
  });

  it('keeps one registration and the same call when the selected microphone is lost', async () => {
    listedDevices = [
      mediaDevice('audioinput', 'headset'),
      mediaDevice('audioinput', 'mic'),
      mediaDevice('audiooutput', 'speaker'),
      mediaDevice('audiooutput', 'speaker2'),
    ];
    const { device, registrar, used, plug } = makeRig();
    await device.audio!.setInputDevice('headset');
    await device.register();
    const call = await openCall(device);
    const connections = registrar.connectCount;
    const registrationCount = () => registrar.received.filter((message) => !message.isResponse && message.method === 'REGISTER').length;
    const registrations = registrationCount();
    const streamsBefore = used.length;

    await plug([
      mediaDevice('audioinput', 'mic'),
      mediaDevice('audiooutput', 'speaker'),
      mediaDevice('audiooutput', 'speaker2'),
    ]);

    expect(device.audio!.inputDevice?.deviceId).toBe('mic');
    expect(used.length).toBeGreaterThan(streamsBefore);
    expect(registrar.connectCount).toBe(connections);
    expect(registrationCount()).toBe(registrations);
    expect(device.state).toBe('registered');
    expect(device.calls).toEqual([call]);
    expect(call.status()).toBe('open');
  });

  it('leaves a call alone when the microphone cannot be opened', async () => {
    const { device, used } = makeRig();
    const call = await openCall(device);
    refuseMicrophone = new DOMException('denied', 'NotAllowedError');

    await expect(device.audio!.setInputDevice('headset')).rejects.toMatchObject({
      code: ErrorCode.MicrophonePermissionDenied,
    });
    expect(used).toEqual([]);
    expect(device.audio!.inputDevice).toBeNull();
    expect(call.status()).toBe('open');
  });

  it('keeps the microphone a selection holds when a call ends meanwhile', async () => {
    const { device } = makeRig();
    const call = await openCall(device);
    const change = device.audio!.setInputDevice('headset');
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    call.disconnect();
    await change;

    // The stream belongs to the selection, not to the call: it outlives the
    // call, and only the call's own clone is stopped as the call ends.
    expect(opened[0].track.stopped).toBe(false);
    expect(device.audio!.inputDevice?.deviceId).toBe('headset');
    expect(device.audio!.inputStream).not.toBeNull();
  });

  it('refuses to unset the microphone while a call is in progress, and releases it after', async () => {
    const { device } = makeRig();
    await device.audio!.setInputDevice('headset');
    const call = await openCall(device);

    // A live unset is rejected: the calls in progress are not left without
    // a microphone.
    await expect(device.audio!.unsetInputDevice()).rejects.toMatchObject({
      name: 'InvalidStateError',
      message: 'Cannot unset input device while a call is in progress.',
    });
    expect(opened[0].track.stopped).toBe(false);
    expect(device.audio!.inputDevice?.deviceId).toBe('headset');

    call.disconnect();
    await flush();
    await device.audio!.unsetInputDevice();
    expect(opened[0].track.stopped).toBe(true);
    expect(device.audio!.inputDevice).toBeNull();
    expect(device.audio!.inputStream).toBeNull();
  });

  it('plays a call on the speaker chosen, before it and during it', async () => {
    const sinks: string[] = [];
    vi.stubGlobal('document', {
      createElement: () => ({ play: async () => undefined, pause: () => undefined, setSinkId: async (id: string) => void sinks.push(id) }),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { device } = makeRig();
    await flush();

    // The collection took the first speaker there is on the first reading:
    // every call, from its start, plays on it.
    expect([...device.audio!.speakerDevices.get()].map((each) => each.deviceId)).toEqual(['speaker']);
    const first = await openCall(device);
    expect(sinks).toEqual(['speaker']);

    // An unchanged device is left alone: setting what is in force again
    // routes nothing.
    await device.audio!.speakerDevices.set('speaker');
    expect(sinks).toEqual(['speaker']);

    await device.audio!.speakerDevices.set('speaker2');
    expect(sinks).toEqual(['speaker', 'speaker2']);

    first.disconnect();
    await openCall(device);
    expect(sinks).toEqual(['speaker', 'speaker2', 'speaker2']);
  });

  it('plays a call on every speaker in the collection at once, and closes them as it ends', async () => {
    interface Element {
      paused: boolean;
      srcObject: unknown;
      play: () => Promise<void>;
      pause: () => void;
      setSinkId: (id: string) => Promise<void>;
    }
    const sinks: string[] = [];
    const elements: Element[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const el: Element = {
          paused: false,
          srcObject: null,
          play: async () => undefined,
          pause: () => {
            el.paused = true;
          },
          setSinkId: async (id: string) => void sinks.push(id),
        };
        elements.push(el);
        return el;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { device } = makeRig();
    await flush();
    const call = await openCall(device);
    expect(sinks).toEqual(['speaker']);
    expect(elements).toHaveLength(1);

    // A second speaker joins: the call's own element stays where it is, and
    // the new device gets an element of its own playing the same media.
    await device.audio!.speakerDevices.set(['speaker', 'speaker2']);
    expect(sinks).toEqual(['speaker', 'speaker2']);
    expect(elements).toHaveLength(2);
    expect(elements[1].srcObject).not.toBeNull();

    call.disconnect();
    await flush();
    expect(elements.map((each) => each.paused)).toEqual([true, true]);
    expect(elements.map((each) => each.srcObject)).toEqual([null, null]);
  });

  it('keeps playback, extra outputs and volume monitoring when an audio listener throws', async () => {
    const errors: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => errors.push(error));
    interface Element {
      paused: boolean;
      srcObject: unknown;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      setSinkId: ReturnType<typeof vi.fn>;
    }
    const elements: Element[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const el = {
          paused: false,
          srcObject: null as unknown,
          play: vi.fn(async () => undefined),
          pause: vi.fn(() => { el.paused = true; }),
          setSinkId: vi.fn(async () => undefined),
        };
        elements.push(el);
        return el;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const { device } = makeRig();
    await flush();
    await device.audio!.speakerDevices.set(['speaker', 'speaker2']);

    const call = await device.connect({ params: { To: '+15550001111' } });
    const audioError = new Error('audio listener failed');
    let audioEvents = 0;
    call.on('audio', () => {
      audioEvents += 1;
      throw audioError;
    });
    await flush();

    expect(call.status()).toBe('open');
    expect(audioEvents).toBeGreaterThanOrEqual(1);
    expect(elements).toHaveLength(2);
    expect(elements.every((el) => el.srcObject !== null)).toBe(true);
    expect(elements.every((el) => el.play.mock.calls.length >= 1)).toBe(true);
    expect(errors).toContain(audioError);
    expect(setIntervalSpy.mock.calls.some(([, delay]) => delay === 50)).toBe(true);

    setIntervalSpy.mockRestore();
    call.disconnect();
    await flush();
  });

  it('plays the caller through a remote processor, and back to the raw stream on remove', async () => {
    interface Element {
      paused: boolean;
      srcObject: unknown;
      play: () => Promise<void>;
      pause: () => void;
      setSinkId: (id: string) => Promise<void>;
    }
    const sinks: string[] = [];
    const elements: Element[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const el: Element = {
          paused: false,
          srcObject: null,
          play: async () => undefined,
          pause: () => {
            el.paused = true;
          },
          setSinkId: async (id: string) => void sinks.push(id),
        };
        elements.push(el);
        return el;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { device } = makeRig();
    await flush();
    const call = await openCall(device);
    const raw = elements[0].srcObject;
    expect(raw).not.toBeNull();

    const processed = makeStream(makeTrack('processed')) as unknown as MediaStream;
    const processor = {
      createProcessedStream: vi.fn(async () => processed),
      destroyProcessedStream: vi.fn(async () => undefined),
    };
    await device.audio!.addProcessor(processor, true);
    await flush();
    expect(processor.createProcessedStream).toHaveBeenCalledWith(raw);
    expect(elements[0].srcObject).toBe(processed);

    await device.audio!.removeProcessor(processor, true);
    await flush();
    expect(elements[0].srcObject).toBe(raw);
    expect(processor.destroyProcessedStream).toHaveBeenCalledWith(processed);

    call.disconnect();
  });

  it('plays the raw stream, never the destroyed one, when a replacement remote processor fails', async () => {
    const elements: Array<{ srcObject: unknown }> = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const el = {
          paused: false,
          srcObject: null as unknown,
          play: async () => undefined,
          pause: () => undefined,
          setSinkId: async () => undefined,
        };
        elements.push(el);
        return el;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { device } = makeRig();
    await flush();
    await device.audio!.speakerDevices.set(['speaker', 'speaker2']);
    const firstTrack = makeTrack('processed-1');
    const first = {
      createProcessedStream: vi.fn(async () => makeStream(firstTrack) as unknown as MediaStream),
      destroyProcessedStream: vi.fn(async () => undefined),
    };
    await device.audio!.addProcessor(first, true);
    const call = await openCall(device);
    await flush();
    expect(elements).toHaveLength(2);
    const raw = call.getRemoteStream();
    expect(raw).toBeDefined();
    expect(elements.every((each) => (each.srcObject as Stream).getTracks()[0] === firstTrack)).toBe(true);

    const failing = {
      createProcessedStream: vi.fn(async (): Promise<MediaStream> => {
        throw new Error('no model');
      }),
      destroyProcessedStream: vi.fn(async () => undefined),
    };
    // Back to back, as an application swapping processors does.
    void device.audio!.removeProcessor(first, true);
    void device.audio!.addProcessor(failing, true);
    await flush();

    expect(firstTrack.stopped).toBe(true);
    expect(failing.createProcessedStream).toHaveBeenCalledTimes(1);
    expect(elements.map((each) => each.srcObject)).toEqual([raw, raw]);

    call.disconnect();
  });

  it('releases each ended call\'s processed remote stream, and keeps the live one', async () => {
    interface Element {
      paused: boolean;
      srcObject: unknown;
      play: () => Promise<void>;
      pause: () => void;
      setSinkId: (id: string) => Promise<void>;
    }
    vi.stubGlobal('document', {
      createElement: () => ({
        paused: false,
        srcObject: null,
        play: async () => undefined,
        pause: () => undefined,
        setSinkId: async () => undefined,
      } as Element),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { device } = makeRig();
    await flush();
    const destroyed: MediaStream[] = [];
    const processed = [makeStream(makeTrack('processed-1')), makeStream(makeTrack('processed-2'))];
    const processor = {
      createProcessedStream: vi.fn(async () => processed.shift()! as unknown as MediaStream),
      destroyProcessedStream: vi.fn(async (stream: MediaStream) => void destroyed.push(stream)),
    };
    await device.audio!.addProcessor(processor, true);

    const first = await openCall(device);
    await flush();
    expect(processor.createProcessedStream).toHaveBeenCalledTimes(1);
    expect(processor.destroyProcessedStream).not.toHaveBeenCalled();

    first.disconnect();
    await flush();
    // The ended call's processed stream is released with the call itself.
    expect(processor.destroyProcessedStream).toHaveBeenCalledTimes(1);

    const second = await openCall(device);
    await flush();
    expect(processor.createProcessedStream).toHaveBeenCalledTimes(2);
    // The live call's processed stream is kept: only the first was released.
    expect(processor.destroyProcessedStream).toHaveBeenCalledTimes(1);

    second.disconnect();
    await flush();
    expect(processor.destroyProcessedStream).toHaveBeenCalledTimes(2);
    expect(destroyed).toHaveLength(2);
  });

  it('destroys an ended call\'s late result without touching the live call\'s processed stream', async () => {
    const elements: Array<{ srcObject: unknown }> = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const element = {
          paused: false,
          srcObject: null as unknown,
          play: async () => undefined,
          pause: () => undefined,
          setSinkId: async () => undefined,
        };
        elements.push(element);
        return element;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { device, registrar } = makeRig();
    await flush();
    const pending: Array<{ source: MediaStream; resolve: (stream: MediaStream) => void }> = [];
    const destroyed: MediaStream[] = [];
    const processor = {
      createProcessedStream: vi.fn((source: MediaStream) => new Promise<MediaStream>((resolve) => {
        pending.push({ source, resolve });
      })),
      destroyProcessedStream: vi.fn(async (stream: MediaStream) => void destroyed.push(stream)),
    };
    await device.audio!.addProcessor(processor, true);

    const first = await openCall(device);
    await flush();
    const firstRaw = first.getRemoteStream();
    // This is the key Device.forget passes to retainRemoteStreams, and the
    // key SipTransportCall uses when it asks the helper to process the call.
    expect(firstRaw).toBe(registrar.sdhs[0].remoteMediaStream);
    expect(pending).toHaveLength(1);
    expect(pending[0].source).toBe(firstRaw);

    // End the first call before its processor answers, then let a second
    // call's processing overlap the first call's late completion.
    first.disconnect();
    await flush();
    const second = await openCall(device);
    await flush();
    const secondRaw = second.getRemoteStream();
    expect(secondRaw).toBe(registrar.sdhs[1].remoteMediaStream);
    expect(secondRaw).not.toBe(firstRaw);
    expect(pending).toHaveLength(2);
    expect(pending[1].source).toBe(secondRaw);

    const live = makeStream(makeTrack('live')) as unknown as MediaStream;
    pending[1].resolve(live);
    await flush();
    expect(elements[1].srcObject).toBe(live);
    expect(destroyed).toEqual([]);

    const late = makeStream(makeTrack('late')) as unknown as MediaStream;
    pending[0].resolve(late);
    await flush();
    expect(destroyed).toEqual([late]);
    expect((late as unknown as Stream).getTracks()[0].stopped).toBe(true);
    expect(elements[1].srcObject).toBe(live);
    expect((live as unknown as Stream).getTracks()[0].stopped).toBe(false);

    const owned = (device.audio as unknown as { processedRemote: Map<MediaStream, unknown> }).processedRemote;
    expect([...owned.keys()]).toEqual([secondRaw]);

    second.disconnect();
    await flush();
    expect(destroyed).toEqual([late, live]);
  });

  it('reads the devices again once a call is accepted: only then does a browser name them', async () => {
    const { device } = makeRig();
    const read = vi.mocked(navigator.mediaDevices.enumerateDevices);
    await flush();
    read.mockClear();
    await openCall(device);

    expect(read).toHaveBeenCalledTimes(1);
  });
});
