// Changing the microphone or the speaker under several calls at once, where
// one of them cannot change: all of them do, or none.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory } from 'sip.js';
import { ErrorCode } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportCall } from '../src/sip/sip-call.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import type { FakeSessionDescriptionHandler } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt } from './helpers/fake-transport.js';

const HEADSET: MediaTrackConstraints = { deviceId: { exact: 'headset' } };

class Track {
  readonly kind = 'audio';
  enabled = true;
  stopped = false;
  constructor(readonly source: unknown) {}
  stop(): void {
    this.stopped = true;
  }
}

/** What each call sends, and what happens when it is told to send another. */
class Microphone {
  track = new Track('first');
  refusal: unknown;
  gate: Promise<void> | undefined;

  // As sip.js does it: the old track is stopped once the new one is in place.
  async replace(track: Track): Promise<void> {
    await this.gate;
    if (this.refusal !== undefined) {
      const refusal = this.refusal;
      this.refusal = undefined;
      throw refusal;
    }
    this.track.stop();
    this.track = track;
  }
}

interface Speaker {
  device: string;
  refuse: string | undefined;
  paused: boolean;
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((yes) => (resolve = yes));
  return { promise, resolve };
}

let transport: SipTransport;
let microphones: Microphone[];
let speakers: Speaker[];
let opened: Track[];
let refuseOpening: string | undefined;
let sinkGates: Map<string, Deferred>;

beforeEach(() => {
  microphones = [];
  speakers = [];
  opened = [];
  refuseOpening = undefined;
  sinkGates = new Map();
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async ({ audio }: { audio: MediaTrackConstraints | true }) => {
        const source = audio === true ? 'default' : (audio.deviceId as { exact: string }).exact;
        if (source === refuseOpening) {
          throw new DOMException('in use', 'NotReadableError');
        }
        const track = new Track(source);
        opened.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  });
  vi.stubGlobal('document', {
    createElement: () => {
      const speaker: Speaker = { device: '', refuse: undefined, paused: false };
      speakers.push(speaker);
      return {
        play: async () => undefined,
        pause: () => {
          speaker.paused = true;
        },
        setSinkId: async (id: string) => {
          const gate = sinkGates.get(id);
          if (gate) {
            // One shot: only the first element choosing this id is held, so a
            // later element wired on the same device is not delayed by it.
            sinkGates.delete(id);
            await gate.promise;
          }
          if (speaker.refuse === id) {
            throw new DOMException('gone', 'NotFoundError');
          }
          speaker.device = id;
        },
      };
    },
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

async function openCalls(count: number): Promise<SipTransportCall[]> {
  const calls = await Promise.all(Array.from({ length: count }, () => transport.connect({ To: 'client:bob' })));
  let open = 0;
  calls.forEach((call) => call.on('open', () => (open += 1)));
  await vi.waitFor(() => expect(open).toBe(count), { interval: 1 });
  return calls;
}

const sources = (): unknown[] => microphones.map(({ track }) => track.source);
const openTracks = (): unknown[] => opened.filter((track) => !track.stopped).map((track) => track.source);

describe('changing the microphone', () => {
  it('changes every call, and closes the ones they had', async () => {
    await openCalls(2);
    const before = microphones.map(({ track }) => track);

    await transport.useInput(HEADSET);

    expect(sources()).toEqual(['headset', 'headset']);
    expect(before.every((track) => track.stopped)).toBe(true);
    await openCalls(1);
  });

  it('closes the new one when the call cannot take it, and keeps the choice there was', async () => {
    await openCalls(1);
    microphones[0].refusal = new DOMException('closed', 'InvalidStateError');

    await expect(transport.useInput(HEADSET)).rejects.toMatchObject({ code: ErrorCode.MediaConnectionFailed });

    expect(sources()).toEqual(['first']);
    expect(microphones[0].track.stopped).toBe(false);
    expect(openTracks()).toEqual([]);
    const { constraints } = (transport as unknown as { sdhOptions(): { constraints: unknown } }).sdhOptions();
    expect(constraints).toEqual({ audio: true, video: false });
  });

  it('takes the calls that had changed back when another cannot', async () => {
    await openCalls(3);
    microphones[1].refusal = new DOMException('closed', 'InvalidStateError');

    await expect(transport.useInput(HEADSET)).rejects.toMatchObject({ code: ErrorCode.MediaConnectionFailed });

    expect(sources()).toEqual(['default', 'first', 'default']);
    expect(openTracks()).toEqual(['default', 'default']);
  });

  it('leaves a call on the new one when the old one cannot be opened again', async () => {
    await openCalls(2);
    microphones[1].refusal = new DOMException('closed', 'InvalidStateError');
    refuseOpening = 'default';

    await expect(transport.useInput(HEADSET)).rejects.toMatchObject({ code: ErrorCode.MediaConnectionFailed });

    expect(sources()).toEqual(['headset', 'first']);
    expect(openTracks()).toEqual(['headset']);
  });

  it.each(['takes it', 'refuses it'])('closes the new one of a call that ends while it %s', async (how) => {
    const [call] = await openCalls(1);
    let proceed = (): void => undefined;
    microphones[0].gate = new Promise((resolve) => (proceed = resolve));
    microphones[0].refusal = how === 'refuses it' ? new DOMException('closed', 'InvalidStateError') : undefined;

    const change = transport.useInput(HEADSET);
    await flushMicrotasks();
    call.disconnect();
    proceed();
    await expect(change).resolves.toBeUndefined();

    expect(opened).toHaveLength(1);
    expect(openTracks()).toEqual([]);
  });
});

describe('changing the speaker', () => {
  it('takes the calls that had changed back when another cannot, and later calls stay there', async () => {
    await openCalls(2);
    await transport.useOutput('desk');
    speakers[1].refuse = 'headphones';

    await expect(transport.useOutput('headphones')).rejects.toMatchObject({
      code: ErrorCode.MediaConnectionFailed,
      name: 'PlaybackError',
      originalError: { name: 'NotFoundError' },
    });

    expect(speakers.map(({ device }) => device)).toEqual(['desk', 'desk']);
    await openCalls(1);
    expect(speakers[2].device).toBe('desk');
  });

  it('is not held up by a call that ends meanwhile', async () => {
    const [call] = await openCalls(1);
    speakers[0].refuse = 'headphones';

    const change = transport.useOutput('headphones');
    call.disconnect();

    await expect(change).resolves.toBeUndefined();
  });

  it('plays every call on several devices at once, and later calls the same', async () => {
    await openCalls(2);

    await transport.useOutputs(['desk', 'shelf']);

    // Each call plays the first device on the element it has, and the
    // second on an element of its own.
    expect(speakers.map(({ device }) => device)).toEqual(['desk', 'desk', 'shelf', 'shelf']);

    await openCalls(1);
    await flushMicrotasks();
    expect(speakers.slice(4).map(({ device }) => device)).toEqual(['desk', 'shelf']);
  });

  it('takes every call back when one cannot take the set', async () => {
    await openCalls(2);
    await transport.useOutput('desk');
    speakers[1].refuse = 'shelf';

    await expect(transport.useOutputs(['shelf', 'desk'])).rejects.toMatchObject({
      code: ErrorCode.MediaConnectionFailed,
      name: 'PlaybackError',
      originalError: { name: 'NotFoundError' },
    });

    // The call that could change went back to the device in force, and the
    // element it had made for the second one is closed.
    expect(speakers.map(({ device }) => device)).toEqual(['desk', 'desk', 'desk']);
    expect(speakers.map(({ paused }) => paused)).toEqual([false, false, true]);

    await openCalls(1);
    await flushMicrotasks();
    expect(speakers[3].device).toBe('desk');
  });

  it("closes a call's extra elements as it ends", async () => {
    const [call] = await openCalls(1);
    await transport.useOutputs(['desk', 'shelf']);
    expect(speakers.map(({ device }) => device)).toEqual(['desk', 'shelf']);

    call.disconnect();
    await vi.waitFor(() => expect(speakers.map(({ paused }) => paused)).toEqual([true, true]));
  });

  it('does not resurrect an extra speaker removed while its sink was being chosen', async () => {
    await openCalls(1);
    const gate = deferred();
    sinkGates.set('shelf', gate);

    // The shelf element's setSinkId is held; before it can resolve, the set
    // is taken back to the one device.
    const add = transport.useOutputs(['desk', 'shelf']);
    await flushMicrotasks();
    const remove = transport.useOutputs(['desk']);
    await flushMicrotasks();

    gate.resolve();
    await expect(add).resolves.toBeUndefined();
    await expect(remove).resolves.toBeUndefined();
    await flushMicrotasks();

    // Only the primary element and the one abandoned shelf element were made:
    // the shelf element never joined the call, and was closed.
    expect(speakers).toHaveLength(2);
    expect(speakers.map(({ device }) => device)).toEqual(['desk', 'shelf']);
    expect(speakers.map(({ paused }) => paused)).toEqual([false, true]);
  });

  it('keeps a newer pending addition of the same id visible when an older one finishes', async () => {
    const [call] = await openCalls(1);
    const audios: unknown[] = [];
    call.on('audio', (element: unknown) => audios.push(element));

    const first = deferred();
    sinkGates.set('shelf', first);

    // The first shelf element's setSinkId is held; before it resolves the set
    // is taken back, which abandons it, and a second addition of the same id
    // starts and is held in its turn.
    const add1 = transport.useOutputs(['desk', 'shelf']);
    await flushMicrotasks();
    const remove1 = transport.useOutputs(['desk']);
    await flushMicrotasks();

    const second = deferred();
    sinkGates.set('shelf', second);
    const add2 = transport.useOutputs(['desk', 'shelf']);
    await flushMicrotasks();

    // The abandoned first addition finishes: it may lift only its own pending
    // record, not the second addition's.
    first.resolve();
    await expect(remove1).resolves.toBeUndefined();
    await expect(add1).resolves.toBeUndefined();
    await flushMicrotasks();

    // With the second addition still choosing its sink, the set is taken back
    // again: the switch must see the pending addition and remove it.
    const remove2 = transport.useOutputs(['desk']);
    await expect(remove2).resolves.toBeUndefined();
    await flushMicrotasks();

    second.resolve();
    await expect(add2).resolves.toBeUndefined();
    await flushMicrotasks();

    // The second shelf element never joined the call either: it was abandoned
    // and closed, and no element was reported for it.
    expect(speakers).toHaveLength(3);
    expect(speakers.map(({ device }) => device)).toEqual(['desk', 'shelf', 'shelf']);
    expect(speakers.map(({ paused }) => paused)).toEqual([false, true, true]);
    expect(audios).toHaveLength(0);
  });

  it('does not let a stale failure of an addition invalidate the newer one of the same device', async () => {
    await transport.useOutputs(['desk', 'shelf']);

    // The call is wired on the published selection: the shelf element of the
    // wiring is held choosing its sink.
    const first = deferred();
    sinkGates.set('shelf', first);
    const [call] = await openCalls(1);
    const errors: unknown[] = [];
    call.on('error', (error: unknown) => errors.push(error));
    await flushMicrotasks();

    // The application asks for the same set: the wiring's addition is still
    // pending, so a second addition of the shelf starts, held in its turn.
    const second = deferred();
    sinkGates.set('shelf', second);
    const change = transport.useOutputs(['desk', 'shelf']);
    await flushMicrotasks();

    // The held first addition fails while the second is in flight. Its
    // failure is stale: it must not surface, and must not invalidate the
    // newer, healthy addition of the same device.
    speakers[1].refuse = 'shelf';
    first.resolve();
    await flushMicrotasks();

    second.resolve();
    await expect(change).resolves.toBeUndefined();
    await flushMicrotasks();

    // The newer addition plays and is tracked; the stale one was abandoned
    // silently, and its element closed.
    expect(errors).toHaveLength(0);
    expect(speakers).toHaveLength(3);
    expect(speakers.map(({ device }) => device)).toEqual(['desk', '', 'shelf']);
    expect(speakers.map(({ paused }) => paused)).toEqual([false, true, false]);

    // The tracked element is closed as the call ends.
    call.disconnect();
    await vi.waitFor(() => expect(speakers.map(({ paused }) => paused)).toEqual([true, true, true]));
  });

  it('wires a call accepted during a speaker change on the new device', async () => {
    await openCalls(1);
    const gate = deferred();
    sinkGates.set('headset', gate);

    // The first call's setSinkId is held; before it resolves, a second call is
    // accepted and wired. It must start on the new device, not the old one.
    const change = transport.useOutputs(['headset']);
    await flushMicrotasks();

    await openCalls(1);
    await flushMicrotasks();

    gate.resolve();
    await expect(change).resolves.toBeUndefined();
    await flushMicrotasks();

    expect(speakers.map(({ device }) => device)).toEqual(['headset', 'headset']);
  });

  it('takes back a call wired during a speaker change that fails', async () => {
    await openCalls(1);
    await transport.useOutput('desk');
    const gate = deferred();
    sinkGates.set('shelf', gate);

    // The first call's shelf element is held choosing its sink; before it
    // resolves, a second call is accepted and wired on the published —
    // refused-to-be — selection: its own shelf element is not held, because
    // the gate is one-shot.
    const change = transport.useOutputs(['desk', 'shelf']);
    await flushMicrotasks();

    const [second] = await openCalls(1);
    await flushMicrotasks();
    expect(speakers.map(({ device }) => device)).toEqual(['desk', '', 'desk', 'shelf']);

    // The rollback must be the last the wired call sees of the change: no
    // element is reported for a device taken back, and no error of its own.
    const late: string[] = [];
    second.on('audio', () => late.push('audio'));
    second.on('error', () => late.push('error'));

    // The held element fails: the change is refused, and the rollback must
    // reach the second call too, not only those the change started with.
    speakers[1].refuse = 'shelf';
    gate.resolve();
    await expect(change).rejects.toMatchObject({
      code: ErrorCode.MediaConnectionFailed,
      name: 'PlaybackError',
      originalError: { name: 'NotFoundError' },
    });
    await flushMicrotasks();

    // Both calls play on the previous selection: the second call's shelf
    // element is closed, and no element plays on a device of the refused set.
    expect(speakers.map(({ device }) => device)).toEqual(['desk', '', 'desk', 'shelf']);
    expect(speakers.map(({ paused }) => paused)).toEqual([false, true, false, true]);
    expect(late).toEqual([]);

    // And a later call is wired on the previous selection again.
    await openCalls(1);
    await flushMicrotasks();
    expect(speakers[4].device).toBe('desk');
  });
});
