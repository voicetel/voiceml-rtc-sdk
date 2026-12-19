// Input changes asked for one after another while the first is still being
// made: the last one asked for is the one that stays, for the calls in
// progress and for later ones, and a rollback goes back to what the change
// before it left.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory } from 'sip.js';
import { ErrorCode } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import type { FakeSessionDescriptionHandler } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const HEADSET: MediaTrackConstraints = { deviceId: { exact: 'headset' } };

class Track {
  readonly kind = 'audio';
  enabled = true;
  stopped = false;
  constructor(readonly source: string) {}
  stop(): void {
    this.stopped = true;
  }
}

/** A held stream: each call takes a clone, whose track names it. */
function held(name: string): MediaStream {
  const track = new Track(name);
  return {
    getTracks: () => [track],
    getAudioTracks: () => [track],
    clone: () => {
      const copy = new Track(name);
      return { getTracks: () => [copy], getAudioTracks: () => [copy] };
    },
  } as unknown as MediaStream;
}

/** What each call sends, and a refusal of the next change it is told to make. */
class Microphone {
  track = new Track('first');
  refusal: unknown;
  async replace(track: Track): Promise<void> {
    await Promise.resolve();
    if (this.refusal !== undefined) {
      const refusal = this.refusal;
      this.refusal = undefined;
      throw refusal;
    }
    this.track.stop();
    this.track = track;
  }
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}

let transport: SipTransport;
let microphones: Microphone[];
let microphoneGate: Promise<void> | undefined;

beforeEach(() => {
  microphones = [];
  microphoneGate = undefined;
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async ({ audio }: { audio: MediaTrackConstraints | true }) => {
        await microphoneGate;
        const source = audio === true ? 'default' : (audio.deviceId as { exact: string }).exact;
        const track = new Track(source);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  });
  vi.stubGlobal('document', {
    createElement: () => ({ play: async () => undefined, pause: () => undefined, setSinkId: async () => undefined }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });

  const registrar = new FakeRegistrar('client.vml.voice.tel');
  const base = registrar.sdhFactory();
  const factory: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = base(session, options) as FakeSessionDescriptionHandler;
    const microphone = new Microphone();
    microphones.push(microphone);
    return Object.assign(sdh, {
      localMediaStream: { getTracks: () => [microphone.track], getAudioTracks: () => [microphone.track] },
      setLocalMediaStream: (stream: { getAudioTracks(): Track[] }) => microphone.replace(stream.getAudioTracks()[0]),
    });
  };
  transport = new SipTransport({
    domain: 'client.vml.voice.tel',
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: factory,
  });
  transport.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'));
});

afterEach(() => {
  transport.destroy();
  vi.unstubAllGlobals();
});

async function openCall(): Promise<void> {
  const call = await transport.connect({ To: 'client:bob' });
  let open = false;
  call.on('open', () => (open = true));
  await vi.waitFor(() => expect(open).toBe(true), { interval: 1 });
}

const sources = (): string[] => microphones.map(({ track }) => track.source);
const internals = () => transport as unknown as {
  selectedInput: MediaStream | undefined;
  inputConstraints: MediaTrackConstraints;
};

describe('two input changes that overlap', () => {
  it('keep a file stream asked for after a microphone whose acquisition is slower', async () => {
    await openCall();
    const microphone = deferred<MediaStream>();
    const file = held('file');

    const first = transport.useInputStream(microphone.promise.then(() => held('headset')), HEADSET);
    const second = transport.useInputStream(Promise.resolve(file));
    await flushMicrotasks();
    microphone.resolve(held('unused'));
    await Promise.all([first, second]);

    expect(sources()).toEqual(['file']);
    expect(internals().selectedInput).toBe(file);
  });

  it('keep a microphone asked for after a held stream whose acquisition is slower', async () => {
    await openCall();
    const acquisition = deferred<MediaStream>();

    const first = transport.useInputStream(acquisition.promise);
    const second = transport.useInput(HEADSET);
    await flushMicrotasks();
    acquisition.resolve(held('file'));
    await Promise.all([first, second]);

    expect(sources()).toEqual(['headset']);
    expect(internals().selectedInput).toBeUndefined();
  });

  it('keep the later of two microphones when the earlier opens more slowly', async () => {
    await openCall();
    let open = (): void => undefined;
    microphoneGate = new Promise((resolve) => (open = resolve));

    const first = transport.useInput(HEADSET);
    await flushMicrotasks();
    microphoneGate = undefined;
    const file = held('file');
    const second = transport.useInputStream(Promise.resolve(file));
    await flushMicrotasks();
    open();
    await Promise.all([first, second]);

    expect(sources()).toEqual(['file']);
    expect(internals().selectedInput).toBe(file);
  });

  it('roll back to the stream the change before left, not to a microphone', async () => {
    await openCall();
    const acquisition = deferred<MediaStream>();
    const a = held('a');

    const first = transport.useInputStream(acquisition.promise);
    const second = transport.useInputStream(Promise.resolve(held('b')));
    await flushMicrotasks();
    // A commits; B cannot be taken by the call, which goes back to A.
    acquisition.resolve(a);
    await first;
    microphones[0].refusal = new DOMException('closed', 'InvalidStateError');
    await expect(second).rejects.toMatchObject({ code: ErrorCode.MediaConnectionFailed });

    expect(sources()).toEqual(['a']);
    expect(internals().selectedInput).toBe(a);
  });

  it('report a failed acquisition in its own turn, and leave the earlier change in place', async () => {
    await openCall();
    const acquisition = deferred<MediaStream>();
    const a = held('a');

    const first = transport.useInputStream(acquisition.promise);
    const second = transport.useInputStream(Promise.reject(new DOMException('denied', 'NotAllowedError')));
    await flushMicrotasks();
    acquisition.resolve(a);
    await first;
    await expect(second).rejects.toBeDefined();

    expect(sources()).toEqual(['a']);
    expect(internals().selectedInput).toBe(a);
  });
});

describe('a held stream given with no constraints', () => {
  it('keeps the constraints in force for a microphone opened later', async () => {
    await transport.useInput(HEADSET);
    await transport.useInputStream(Promise.resolve(held('file')));
    expect(internals().inputConstraints).toEqual(HEADSET);

    await transport.clearInput({});
    expect(internals().inputConstraints).toEqual({});
  });

  it('still takes the constraints given with it', async () => {
    await transport.useInputStream(Promise.resolve(held('headset')), HEADSET);
    expect(internals().inputConstraints).toEqual(HEADSET);
  });
});
