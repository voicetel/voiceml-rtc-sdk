import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { InvalidArgumentError, InvalidStateError, NotSupportedError } from '../src/errors.js';
import { AudioHelper } from '../src/media/audio-helper.js';
import type { AudioProcessor, AudioSink } from '../src/media/audio-helper.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const device = (kind: MediaDeviceKind, deviceId: string, label = deviceId): MediaDeviceInfo =>
  ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo;

const MIC = device('audioinput', 'mic');
const HEADSET = device('audioinput', 'headset');
const SPEAKER = device('audiooutput', 'speaker');
const DESK = device('audiooutput', 'desk');
const CAMERA = device('videoinput', 'camera');
const DEFAULT = device('audioinput', 'default');
const DEFAULT_SPEAKER = device('audiooutput', 'default');

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

class HeldTrack {
  stopped = false;
  enabled = true;
  constructor(readonly source: string) {}
  stop(): void {
    this.stopped = true;
  }
}

interface HeldStream {
  getTracks(): HeldTrack[];
  getAudioTracks(): HeldTrack[];
  clone(): HeldStream;
}

// As a browser's stream: a clone carries new tracks of its own, which are
// stopped without stopping the ones cloned from.
function heldStream(source: string, trackCount = 1): HeldStream {
  const tracks = Array.from({ length: trackCount }, (_, index) => new HeldTrack(index === 0 ? source : `${source}-${index}`));
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
    clone: () => heldStream(`${source}-c`, trackCount),
  };
}

async function makeRig(outputSelection = true, holds = false, initial?: MediaDeviceInfo[]) {
  class Element {}
  if (outputSelection) {
    Object.assign(Element.prototype, { setSinkId: () => undefined });
  }
  vi.stubGlobal('HTMLAudioElement', Element);

  let devices = initial ?? [MIC, HEADSET, SPEAKER, CAMERA];
  const listeners = new Set<() => void>();
  const streams: HeldStream[] = [];
  const getUserMedia = vi.fn(async (): Promise<HeldStream> => {
    const stream = heldStream(`stream-${streams.length}`);
    streams.push(stream);
    return stream;
  });
  const media = {
    enumerateDevices: vi.fn(async () => devices),
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    ...(holds ? { getUserMedia } : {}),
  };
  const useInput = vi.fn<(constraints: MediaTrackConstraints) => Promise<void>>(async () => undefined);
  const useOutput = vi.fn<(deviceIds: readonly string[]) => Promise<void>>(async () => undefined);
  // As the SIP transport does it: the acquisition is awaited, and its
  // failure is the failure of the change.
  const heldInputs: MediaStream[] = [];
  const useInputStream = vi.fn(async (acquisition: Promise<MediaStream>, _constraints: MediaTrackConstraints) => {
    heldInputs.push(await acquisition);
  });
  const clearInput = vi.fn(async (_constraints: MediaTrackConstraints) => undefined);
  const rerouteRemote = vi.fn<() => Promise<void>>(async () => undefined);
  let busy = false;
  const sink: AudioSink = holds
    ? { useInput, useOutput, useInputStream, clearInput, busy: () => busy, rerouteRemote }
    : { useInput, useOutput, rerouteRemote };
  const warnings: string[] = [];
  const helper = new AudioHelper(media as unknown as MediaDevices, sink, (message) => warnings.push(message));
  const changes: string[][] = [];
  await settled();
  helper.on('deviceChange', (lost) => changes.push(lost.map((each) => each.deviceId)));

  const plug = async (next: MediaDeviceInfo[]): Promise<void> => {
    devices = next;
    listeners.forEach((listener) => listener());
    await settled();
  };
  const setBusy = (value: boolean): void => {
    busy = value;
  };
  return {
    helper, media, listeners, useInput, useOutput, changes, plug,
    getUserMedia, useInputStream, clearInput, streams, setBusy,
    heldInputs, rerouteRemote, warnings,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AudioHelper', () => {
  it('lists the microphones and the speakers, and nothing else', async () => {
    const { helper } = await makeRig();

    expect([...helper.availableInputDevices.keys()]).toEqual(['mic', 'headset']);
    expect([...helper.availableOutputDevices.keys()]).toEqual(['speaker']);
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputConstraints).toEqual({});
  });

  it('leaves out the devices a browser does not name before it has permission', async () => {
    const { helper, plug } = await makeRig();
    await plug([device('audioinput', '')]);

    expect(helper.availableInputDevices.size).toBe(0);
  });

  it('ignores a device ID among the constraints, with nothing chosen too', async () => {
    const { helper, useInput } = await makeRig();
    const given = { echoCancellation: false, deviceId: 'headset' };
    await helper.setAudioConstraints(given);

    expect(helper.audioConstraints).toEqual({ echoCancellation: false });
    expect(useInput).toHaveBeenLastCalledWith({ echoCancellation: false });
    expect(given.deviceId).toBe('headset');
  });

  it('changes the microphone of the calls in progress, and of later ones', async () => {
    const { helper, useInput } = await makeRig();
    await helper.setAudioConstraints({ echoCancellation: false, deviceId: 'ignored' });
    await helper.setInputDevice('headset');

    expect(useInput).toHaveBeenLastCalledWith({ echoCancellation: false, deviceId: { exact: 'headset' } });
    expect(helper.inputDevice).toBe(HEADSET);
    expect(helper.inputConstraints).toEqual({ echoCancellation: false, deviceId: { exact: 'headset' } });

    await helper.unsetInputDevice();
    await helper.unsetAudioConstraints();
    expect(helper.inputConstraints).toEqual({});
    expect(helper.audioConstraints).toBeNull();
  });

  it('keeps the microphone it had when the new one cannot be opened', async () => {
    const { helper, useInput } = await makeRig();
    await helper.setInputDevice('mic');
    useInput.mockRejectedValueOnce(new Error('in use'));

    await expect(helper.setInputDevice('headset')).rejects.toThrow('in use');
    expect(helper.inputDevice).toBe(MIC);
  });

  it('finds a device that was plugged in since it last looked, and refuses one that is not there', async () => {
    const { helper, media } = await makeRig();
    media.enumerateDevices.mockResolvedValue([MIC, device('audioinput', 'new')]);

    await helper.setInputDevice('new');
    expect(helper.inputDevice?.deviceId).toBe('new');
    await expect(helper.setInputDevice('gone')).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(helper.setInputDevice('')).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('makes changes in the order they were asked for', async () => {
    const { helper, useInput } = await makeRig();
    let finish = (): void => undefined;
    useInput.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    const first = helper.setInputDevice('mic');
    const second = helper.setInputDevice('headset');
    await settled();
    expect(useInput).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, second]);

    expect(helper.inputDevice).toBe(HEADSET);
  });

  it('takes the first speaker there is on the first reading, and the chosen one after', async () => {
    const { helper, useOutput } = await makeRig();

    // With nothing chosen yet, the collection takes the default device or
    // the first one there is — the ringtone one too.
    expect([...helper.speakerDevices.get()]).toEqual([SPEAKER]);
    expect([...helper.ringtoneDevices.get()]).toEqual([SPEAKER]);
    expect(helper.outputDevice).toBe(SPEAKER);
    expect(useOutput).toHaveBeenCalledWith(['speaker']);
    expect(useOutput).toHaveBeenCalledTimes(1);

    await helper.speakerDevices.set('speaker');
    expect(useOutput).toHaveBeenCalledTimes(2);
    await expect(helper.speakerDevices.set([])).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(helper.speakerDevices.set([])).rejects.toThrow('Must specify at least one device to set');
    await expect(helper.speakerDevices.set('nowhere')).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(helper.speakerDevices.set('nowhere')).rejects.toThrow('Devices not found: nowhere');
    expect([...helper.speakerDevices.get()]).toEqual([SPEAKER]);
  });

  it('prefers the device called default when a collection is empty', async () => {
    const { helper, useOutput } = await makeRig(true, false, [MIC, DEFAULT_SPEAKER, SPEAKER, CAMERA]);

    expect([...helper.speakerDevices.get()]).toEqual([DEFAULT_SPEAKER]);
    expect([...helper.ringtoneDevices.get()]).toEqual([DEFAULT_SPEAKER]);
    expect(useOutput).toHaveBeenCalledWith(['default']);
  });

  it('says so where the browser gives no choice of speaker', async () => {
    const { helper, useOutput } = await makeRig(false);

    expect(helper.isOutputSelectionSupported).toBe(false);
    expect(helper.speakerDevices.get().size).toBe(0);
    await expect(helper.speakerDevices.set('speaker')).rejects.toBeInstanceOf(NotSupportedError);
    await expect(helper.speakerDevices.test()).rejects.toBeInstanceOf(NotSupportedError);
    expect(useOutput).not.toHaveBeenCalled();
  });

  it('keeps the speakers in force when the change fails, and takes several at once when it does not', async () => {
    const { helper, useOutput, plug } = await makeRig();
    await plug([MIC, HEADSET, SPEAKER, DESK, CAMERA]);
    await helper.speakerDevices.set('desk');
    expect([...helper.speakerDevices.get()]).toEqual([DESK]);

    // The change comes first and the set follows it only once it succeeds:
    // a failure leaves the set in force alone.
    useOutput.mockRejectedValueOnce(new Error('gone'));
    await expect(helper.speakerDevices.set('speaker')).rejects.toBeDefined();
    expect([...helper.speakerDevices.get()]).toEqual([DESK]);
    expect(helper.outputDevice).toBe(DESK);

    await helper.speakerDevices.set(['speaker', 'desk']);
    expect(useOutput).toHaveBeenLastCalledWith(['speaker', 'desk']);
    expect([...helper.speakerDevices.get()]).toEqual([SPEAKER, DESK]);
    expect(helper.outputDevice).toBe(SPEAKER);
  });

  it('takes a speaker out of the collection, and the default in when none is left', async () => {
    const { helper, useOutput } = await makeRig(true, false, [MIC, DEFAULT_SPEAKER, SPEAKER, CAMERA]);
    await helper.speakerDevices.set(['speaker', 'default']);

    expect(helper.speakerDevices.delete(SPEAKER)).toBe(true);
    expect([...helper.speakerDevices.get()]).toEqual([DEFAULT_SPEAKER]);
    expect(helper.speakerDevices.delete(SPEAKER)).toBe(false);
    expect(helper.speakerDevices.delete(HEADSET)).toBe(false);

    expect(helper.speakerDevices.delete(DEFAULT_SPEAKER)).toBe(true);
    // None left: the default device takes the place of the one taken out.
    expect([...helper.speakerDevices.get()]).toEqual([DEFAULT_SPEAKER]);
    await settled();
    expect(useOutput).toHaveBeenLastCalledWith(['default']);
  });

  it('routes the set that committed, not the stale fallback a delete queued', async () => {
    const { helper, useOutput } = await makeRig(true, false, [MIC, DEFAULT_SPEAKER, SPEAKER, DESK, CAMERA]);
    await helper.speakerDevices.set(['speaker']);

    // The routing of the next set is slow — a setSinkId in a call can be —
    // and while it is in flight the speaker in use is taken out of the set.
    let release!: () => void;
    useOutput.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    const setting = helper.speakerDevices.set(['desk']);
    await settled();

    // The loss empties the set, the fallback takes the place of the device
    // taken out, and its routing is queued behind the set still in flight.
    expect(helper.speakerDevices.delete(SPEAKER)).toBe(true);
    expect([...helper.speakerDevices.get()]).toEqual([DEFAULT_SPEAKER]);

    release();
    await setting;
    await settled();

    // The set committed, so what it routed is in force: the fallback's
    // snapshot was taken against the set from before the commit, and
    // routing it after would leave the collection saying 'desk' while the
    // transport plays 'default'. It is dropped instead.
    expect([...helper.speakerDevices.get()]).toEqual([DESK]);
    expect(helper.outputDevice).toBe(DESK);
    const inForce = [...helper.speakerDevices.get()].map((each) => each.deviceId);
    expect(useOutput).toHaveBeenLastCalledWith(inForce);
    // The startup fill, the first set and the second: no fourth, stale route.
    expect(useOutput).toHaveBeenCalledTimes(3);
  });

  it('does not route the loss fallback over the set in flight when the speaker goes out', async () => {
    const { helper, useOutput, plug } = await makeRig(true, false, [MIC, DEFAULT_SPEAKER, SPEAKER, DESK, CAMERA]);
    await helper.speakerDevices.set(['speaker']);

    let release!: () => void;
    useOutput.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    const setting = helper.speakerDevices.set(['desk']);
    await settled();

    // The devicechange face of the same interleaving: the speaker in use is
    // unplugged while the set is still routing, and the refresh drops it
    // from the collection.
    await plug([MIC, DEFAULT_SPEAKER, DESK, CAMERA]);
    expect([...helper.speakerDevices.get()]).toEqual([DEFAULT_SPEAKER]);

    release();
    await setting;
    await settled();

    expect([...helper.speakerDevices.get()]).toEqual([DESK]);
    const inForce = [...helper.speakerDevices.get()].map((each) => each.deviceId);
    expect(useOutput).toHaveBeenLastCalledWith(inForce);
    expect(useOutput).toHaveBeenCalledTimes(3);
  });

  it('takes a repeated speaker id once, to the transport and in the set', async () => {
    const { helper, useOutput, plug } = await makeRig();
    await plug([MIC, HEADSET, SPEAKER, DESK, CAMERA]);

    await helper.speakerDevices.set(['desk', 'desk']);

    expect(useOutput).toHaveBeenLastCalledWith(['desk']);
    expect([...helper.speakerDevices.get()]).toEqual([DESK]);
  });

  it('takes a speaker out by its id after a refresh handed back fresh objects', async () => {
    const { helper, useOutput, plug } = await makeRig();
    await plug([MIC, HEADSET, SPEAKER, DESK, CAMERA]);
    await helper.speakerDevices.set(['speaker', 'desk']);

    // A refresh replaces the MediaDeviceInfo objects with fresh ones carrying
    // the same ids; the object an application holds is no longer the one the
    // collection was given.
    await plug([MIC, HEADSET, device('audiooutput', 'speaker'), device('audiooutput', 'desk'), CAMERA]);
    const freshDesk = helper.availableOutputDevices.get('desk')!;
    expect(freshDesk).not.toBe(DESK);

    expect(helper.speakerDevices.delete(freshDesk)).toBe(true);
    expect([...helper.speakerDevices.get()].map((each) => each.deviceId)).toEqual(['speaker']);
    await settled();
    expect(useOutput).toHaveBeenLastCalledWith(['speaker']);
  });

  it('keeps the ringtone collection to itself: nothing of the SDK plays on it', async () => {
    const { helper, useOutput, plug } = await makeRig();
    await plug([MIC, HEADSET, SPEAKER, DESK, CAMERA]);
    await helper.ringtoneDevices.set('desk');

    expect([...helper.ringtoneDevices.get()]).toEqual([DESK]);
    expect([...helper.speakerDevices.get()]).toEqual([SPEAKER]);
    expect(useOutput).not.toHaveBeenCalledWith(['desk']);
    expect(helper.ringtoneDevices.delete(DESK)).toBe(true);
    expect(useOutput).not.toHaveBeenCalledWith(['desk']);
  });

  it('plays a tone on every speaker in use, to tell them apart', async () => {
    const played: Array<{ src: string; sink: string | undefined }> = [];
    class StubAudio {
      oncanplay: (() => void) | null = null;
      sink: string | undefined;
      constructor(readonly src: string) {
        played.push(this);
        queueMicrotask(() => this.oncanplay?.());
      }
      async setSinkId(id: string): Promise<void> {
        this.sink = id;
      }
      async play(): Promise<void> {}
    }
    vi.stubGlobal('Audio', StubAudio);

    const { helper, plug } = await makeRig();
    await plug([MIC, HEADSET, SPEAKER, DESK, CAMERA]);
    await helper.speakerDevices.set(['speaker', 'desk']);

    await helper.speakerDevices.test();
    expect(played).toHaveLength(2);
    expect(played.map((each) => each.sink)).toEqual(['speaker', 'desk']);
    // No network for a test tone: the default is one built in, as a data URL.
    expect(played[0].src.startsWith('data:audio/wav;base64,')).toBe(true);

    await helper.speakerDevices.test('https://example.com/tone.mp3');
    expect(played).toHaveLength(4);
    expect(played[2].src).toBe('https://example.com/tone.mp3');
  });

  it('fails the test when the sound never becomes playable, instead of hanging', async () => {
    class DeadAudio {
      oncanplay: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly src: string) {
        queueMicrotask(() => this.onerror?.());
      }
      async setSinkId(_id: string): Promise<void> {}
      async play(): Promise<void> {}
    }
    vi.stubGlobal('Audio', DeadAudio);

    const { helper, plug } = await makeRig();
    await plug([MIC, SPEAKER]);
    await helper.speakerDevices.set('speaker');

    // A dead application-given URL rejects the test; it does not leave it pending.
    await expect(helper.speakerDevices.test('https://example.com/dead.mp3')).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.speakerDevices.test('https://example.com/dead.mp3')).rejects.toThrow('The test sound could not be loaded');
  });

  it('refuses to test an empty collection', async () => {
    const { helper, plug } = await makeRig();
    await plug([MIC]);

    await expect(helper.speakerDevices.test()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.speakerDevices.test()).rejects.toThrow('No active output devices to test');
  });

  it('replaces a microphone taken out with the first one there is, a speaker with the default, and says which', async () => {
    const { helper, useInput, useOutput, changes, plug } = await makeRig();
    await helper.setInputDevice('headset');
    await helper.speakerDevices.set('speaker');

    await plug([MIC]);

    expect(changes).toEqual([['headset', 'speaker']]);
    expect(helper.outputDevice).toBeNull();
    expect(helper.speakerDevices.get().size).toBe(0);
    // No speaker is left to fall back to: the calls go back to the
    // browser's default, an empty list.
    expect(useOutput).toHaveBeenLastCalledWith([]);
    // The lost microphone is replaced by the default device or the first
    // one there is — the documented fallback — chosen as an application
    // would choose it, not left to the browser.
    expect(helper.inputDevice).toBe(MIC);
    expect(useInput).toHaveBeenLastCalledWith({ deviceId: { exact: 'mic' } });
  });

  it('takes the default speaker when the chosen one is taken out', async () => {
    const { helper, useOutput, changes, plug } = await makeRig(true, false, [MIC, DEFAULT_SPEAKER, SPEAKER, CAMERA]);
    await helper.speakerDevices.set('speaker');
    expect(useOutput).toHaveBeenLastCalledWith(['speaker']);

    await plug([MIC, DEFAULT_SPEAKER, CAMERA]);

    expect(changes).toEqual([['speaker']]);
    expect([...helper.speakerDevices.get()]).toEqual([DEFAULT_SPEAKER]);
    expect(useOutput).toHaveBeenLastCalledWith(['default']);
    expect(helper.outputDevice).toBe(DEFAULT_SPEAKER);
  });

  it('raises deviceChange for devices that were added, and not when nothing changed', async () => {
    const { changes, plug } = await makeRig();
    await plug([MIC, HEADSET, SPEAKER]);
    expect(changes).toEqual([]);
    await plug([MIC, HEADSET, SPEAKER, device('audioinput', 'third')]);

    expect(changes).toEqual([[]]);
  });

  it('stops listening to the browser once destroyed', async () => {
    const { helper, listeners } = await makeRig();
    helper.destroy();

    expect(listeners.size).toBe(0);
  });
});

describe('AudioHelper with a sink that holds streams', () => {
  it('acquires the microphone chosen at once, with no call at all, and holds its stream', async () => {
    const { helper, getUserMedia, useInputStream, useInput, streams } = await makeRig(true, true);
    await helper.setInputDevice('headset');

    expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'headset' } } });
    expect(useInput).not.toHaveBeenCalled();
    expect(useInputStream).toHaveBeenCalledTimes(1);
    await expect(useInputStream.mock.calls[0][0]).resolves.toBe(streams[0]);
    expect(useInputStream.mock.calls[0][1]).toEqual({ deviceId: { exact: 'headset' } });
    expect(helper.inputDevice).toBe(HEADSET);
    expect(helper.inputStream).toBe(streams[0]);
    expect(helper.inputConstraints).toEqual({ deviceId: { exact: 'headset' } });
  });

  it('acquires once when the same device is chosen twice, and again when it is chosen after another', async () => {
    const { helper, getUserMedia } = await makeRig(true, true);
    await helper.setInputDevice('headset');
    await helper.setInputDevice('headset');
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await helper.setInputDevice('mic');
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(helper.inputDevice).toBe(MIC);
  });

  it('keeps the microphone it had when the chosen one cannot be opened', async () => {
    const { helper, getUserMedia, streams } = await makeRig(true, true);
    await helper.setInputDevice('mic');
    getUserMedia.mockRejectedValueOnce(new Error('in use'));

    await expect(helper.setInputDevice('headset')).rejects.toThrow('in use');
    expect(helper.inputDevice).toBe(MIC);
    expect(helper.inputStream).toBe(streams[0]);
    expect(streams).toHaveLength(1);
    expect(streams[0].getTracks()[0].stopped).toBe(false);
  });

  it('lets the held stream go on unsetInputDevice while the device is idle', async () => {
    const { helper, clearInput, useInput, streams } = await makeRig(true, true);
    await helper.setInputDevice('headset');
    await helper.unsetInputDevice();

    expect(clearInput).toHaveBeenCalledWith({});
    expect(useInput).not.toHaveBeenCalled();
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
    expect(streams[0].getTracks()[0].stopped).toBe(true);
  });

  it('refuses unsetInputDevice while a call is in progress', async () => {
    const { helper, setBusy, streams } = await makeRig(true, true);
    await helper.setInputDevice('headset');
    setBusy(true);

    await expect(helper.unsetInputDevice()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.unsetInputDevice()).rejects.toThrow('Cannot unset input device while a call is in progress.');
    expect(helper.inputDevice).toBe(HEADSET);
    expect(streams[0].getTracks()[0].stopped).toBe(false);
  });

  it('does nothing on unsetInputDevice when nothing is chosen', async () => {
    const { helper, clearInput, useInput } = await makeRig(true, true);
    await helper.unsetInputDevice();

    expect(clearInput).not.toHaveBeenCalled();
    expect(useInput).not.toHaveBeenCalled();
  });

  it('replaces a microphone taken out with the default one, and stops what it held', async () => {
    const { helper, getUserMedia, clearInput, streams, changes, plug } = await makeRig(true, true);
    await helper.setInputDevice('headset');

    await plug([MIC, DEFAULT, SPEAKER, CAMERA]);

    await vi.waitFor(() => expect(helper.inputDevice).toBe(DEFAULT));
    expect(changes).toEqual([['headset']]);
    expect(clearInput).toHaveBeenCalledWith({});
    expect(streams[0].getTracks()[0].stopped).toBe(true);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'default' } } });
    expect(helper.inputStream).toBe(streams[1]);
  });

  it('does not clobber the lost-input fallback with a stale default reacquisition', async () => {
    const { helper, getUserMedia, useInput, useInputStream, clearInput, streams, plug, setBusy } =
      await makeRig(true, true, [MIC, HEADSET, DEFAULT, SPEAKER, CAMERA]);
    await helper.setInputDevice('headset');
    setBusy(true);

    // The fallback acquisition of the lost input is slow, as a real
    // getUserMedia is; the reacquisition macrotask of the busy implicit
    // default fires while it is still in flight and queues behind it.
    let release!: (stream: HeldStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<HeldStream>((resolve) => (release = resolve)));

    await plug([MIC, DEFAULT, SPEAKER, CAMERA]);

    const fallback = heldStream('stream-fallback');
    release(fallback);
    await vi.waitFor(() => expect(helper.inputDevice).toBe(DEFAULT));
    await settled();

    // The fallback's supplier survives: no fresh capture is issued over it
    // afterwards, and what the helper holds is the fallback's stream.
    expect(useInput).not.toHaveBeenCalled();
    expect(clearInput).toHaveBeenCalledTimes(1);
    expect(useInputStream).toHaveBeenCalledTimes(2);
    expect(helper.inputStream).toBe(fallback);
    expect(streams[0].getTracks()[0].stopped).toBe(true);
    expect(fallback.getTracks()[0].stopped).toBe(false);
  });

  it('keeps a selection that committed while the chosen microphone was lost', async () => {
    const { helper, getUserMedia, useInput, useInputStream, clearInput, plug } =
      await makeRig(true, true, [MIC, HEADSET, SPEAKER, CAMERA]);
    await helper.setInputDevice('headset');

    // A selection to another microphone is in flight — its acquisition slow,
    // as a real one is — when the chosen microphone is taken out.
    let release!: (stream: HeldStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<HeldStream>((resolve) => (release = resolve)));
    const selecting = helper.setInputDevice('mic');
    await settled();

    await plug([MIC, SPEAKER, CAMERA]);

    const micStream = heldStream('stream-mic');
    release(micStream);
    await selecting;
    await settled();

    // The application's selection resolved, so it stands: nothing clears its
    // supplier afterwards, and no fallback selects over it.
    expect(helper.inputDevice).toBe(MIC);
    expect(helper.inputStream).toBe(micStream);
    expect(clearInput).not.toHaveBeenCalled();
    expect(useInput).not.toHaveBeenCalled();
    expect(useInputStream).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(micStream.getTracks()[0].stopped).toBe(false);
  });

  it('does not override a committed selection with the default fallback', async () => {
    const { helper, getUserMedia, useInputStream, plug } =
      await makeRig(true, true, [MIC, HEADSET, DEFAULT, SPEAKER, CAMERA]);
    await helper.setInputDevice('headset');

    let release!: (stream: HeldStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<HeldStream>((resolve) => (release = resolve)));
    const selecting = helper.setInputDevice('mic');
    await settled();

    await plug([MIC, DEFAULT, SPEAKER, CAMERA]);

    const micStream = heldStream('stream-mic');
    release(micStream);
    await selecting;
    await settled();

    // The default fallback was justified only against the state from before
    // the selection committed: the app's resolved choice is what stays.
    expect(helper.inputDevice).toBe(MIC);
    expect(helper.inputStream).toBe(micStream);
    expect(micStream.getTracks()[0].stopped).toBe(false);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(useInputStream).toHaveBeenCalledTimes(2);
  });

  it('reacquires the chosen default on a device change, so its tracks are never stale', async () => {
    const { helper, getUserMedia, useInputStream, streams, plug } = await makeRig(true, true);
    await plug([MIC, HEADSET, DEFAULT, SPEAKER, CAMERA]);
    await helper.setInputDevice('default');
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // A device plugged in anywhere is enough: the device behind `default`
    // may have changed, and a track can take seconds to report itself ended.
    await plug([MIC, HEADSET, DEFAULT, SPEAKER, CAMERA, device('audioinput', 'usb')]);

    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'default' } } });
    expect(useInputStream).toHaveBeenCalledTimes(2);
    expect(helper.inputStream).toBe(streams[1]);
    expect(helper.inputDevice).toBe(DEFAULT);
    expect(streams[0].getTracks()[0].stopped).toBe(true);
  });

  it('falls off a default taken out, and does not grab it back when it returns', async () => {
    const { helper, getUserMedia, changes, plug } = await makeRig(true, true);
    await plug([MIC, DEFAULT, SPEAKER, CAMERA]);
    await helper.setInputDevice('default');

    await plug([MIC, SPEAKER, CAMERA]);
    await vi.waitFor(() => expect(helper.inputDevice).toBe(MIC));
    expect(changes.at(-1)).toEqual(['default']);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'mic' } } });

    // The fallback selection is a selection like any other: the default
    // coming back does not take it over again.
    await plug([MIC, DEFAULT, SPEAKER, CAMERA]);
    await settled();
    expect(helper.inputDevice).toBe(MIC);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('reacquires the default a busy call captures while nothing is chosen, and not while idle', async () => {
    const { helper, useInput, setBusy, plug } = await makeRig(true, true);
    setBusy(true);
    await plug([MIC, DEFAULT, SPEAKER, CAMERA]);

    await vi.waitFor(() => expect(useInput).toHaveBeenCalledWith({}));

    useInput.mockClear();
    setBusy(false);
    await plug([MIC, DEFAULT, SPEAKER, CAMERA, device('audioinput', 'usb')]);
    await settled();
    await settled();
    expect(useInput).not.toHaveBeenCalled();
    expect(helper.inputDevice).toBeNull();
  });

  it('reacquires the chosen microphone with new audio constraints, and keeps the old ones on a failure', async () => {
    const { helper, getUserMedia, streams } = await makeRig(true, true);
    await helper.setInputDevice('headset');
    await helper.setAudioConstraints({ echoCancellation: false });

    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: { deviceId: { exact: 'headset' }, echoCancellation: false },
    });
    expect(helper.inputStream).toBe(streams[1]);
    expect(helper.audioConstraints).toEqual({ echoCancellation: false });

    getUserMedia.mockRejectedValueOnce(new Error('in use'));
    await expect(helper.setAudioConstraints({ noiseSuppression: true })).rejects.toThrow('in use');
    expect(helper.audioConstraints).toEqual({ echoCancellation: false });

    await helper.unsetAudioConstraints();
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'headset' } } });
    expect(helper.audioConstraints).toBeNull();
  });

  it('lets the held stream go when destroyed', async () => {
    const { helper, streams } = await makeRig(true, true);
    await helper.setInputDevice('headset');
    helper.destroy();

    expect(streams[0].getTracks()[0].stopped).toBe(true);
  });

  it('rejects a selection made after repeated destroy without opening a microphone', async () => {
    const { helper, getUserMedia } = await makeRig(true, true);
    helper.destroy();
    helper.destroy();

    await expect(helper.setInputDevice('headset')).rejects.toBeInstanceOf(InvalidStateError);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
  });

  it('rejects an unset or a constraint made after a chosen microphone was destroyed', async () => {
    const { helper, useInput, useInputStream, clearInput } = await makeRig(true, true);
    await helper.setInputDevice('headset');
    helper.destroy();

    // The choice went with the stream it held: no stale device is reported
    // next to the null stream, a state the class otherwise never enters.
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();

    const reached = (): number => useInput.mock.calls.length + useInputStream.mock.calls.length + clearInput.mock.calls.length;
    const before = reached();
    await expect(helper.unsetInputDevice()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.setAudioConstraints({})).rejects.toBeInstanceOf(InvalidStateError);
    await expect(helper.unsetAudioConstraints()).rejects.toBeInstanceOf(InvalidStateError);
    // The destroyed transport heard nothing of it.
    expect(reached()).toBe(before);
  });
});

describe('selection destroyed while a call is in progress', () => {
  it.each(['outgoing', 'incoming'] as const)('stops and does not retain the late result of an %s call selection', async (direction) => {
    const domain = 'client.vml.voice.tel';
    const pending = deferred<HeldStream>();
    const getUserMedia = vi.fn(() => pending.promise);
    vi.stubGlobal('navigator', {
      userAgent: '',
      mediaDevices: {
        enumerateDevices: async () => [HEADSET, SPEAKER],
        getUserMedia,
      },
    });
    const registrar = new FakeRegistrar(domain);
    const transport = new SipTransport({
      domain,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    });
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
    const audio = device.audio!;
    let call: Call;
    if (direction === 'outgoing') {
      call = await device.connect({ params: { To: 'client:bob' } });
    } else {
      await device.register();
      let incoming: Call | undefined;
      device.on('incoming', (arrived) => (incoming = arrived));
      registrar.sendIncomingInvite();
      await vi.waitFor(() => expect(incoming).toBeDefined());
      incoming!.accept();
      call = incoming!;
    }
    await vi.waitFor(() => expect(call.status()).toBe('open'));

    const selection = audio.setInputDevice('headset');
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    device.destroy();
    device.destroy();
    const late = heldStream(`late-${direction}`, 2);
    pending.resolve(late);

    await expect(selection).rejects.toBeInstanceOf(InvalidStateError);
    expect(late.getTracks().map((track) => track.stopped)).toEqual([true, true]);
    expect(audio.inputDevice).toBeNull();
    expect(audio.inputStream).toBeNull();
    expect((transport as unknown as { selectedInput?: MediaStream }).selectedInput).toBeUndefined();
    expect(call.status()).toBe('closed');
  });
});

describe('the input volume', () => {
  class FakeSource {
    disconnects = 0;
    connect(): void {}
    disconnect(): void {
      this.disconnects += 1;
    }
  }

  class FakeAnalyser {
    fftSize = 0;
    smoothingTimeConstant = 0;
    frequencyBinCount = 4;
    level = 128;
    getByteFrequencyData(buffer: Uint8Array): void {
      buffer.fill(this.level);
    }
  }

  const contexts: Array<{ state: string; analyser: FakeAnalyser; sources: FakeSource[]; closed: boolean; resumed: boolean }> = [];

  class FakeAudioContext {
    static initialState = 'running';
    static resumeState: string | null = 'running';
    state = FakeAudioContext.initialState;
    readonly analyser = new FakeAnalyser();
    readonly sources: FakeSource[] = [];
    closed = false;
    resumed = false;
    constructor() {
      contexts.push(this);
    }
    createAnalyser(): FakeAnalyser {
      return this.analyser;
    }
    createMediaStreamSource(): FakeSource {
      const source = new FakeSource();
      this.sources.push(source);
      return source;
    }
    async resume(): Promise<void> {
      this.resumed = true;
      if (FakeAudioContext.resumeState) {
        this.state = FakeAudioContext.resumeState;
      }
    }
    async close(): Promise<void> {
      this.closed = true;
      this.state = 'closed';
    }
  }

  let scheduled: Array<() => void> = [];

  beforeEach(() => {
    contexts.length = 0;
    scheduled = [];
    FakeAudioContext.initialState = 'running';
    FakeAudioContext.resumeState = 'running';
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('requestAnimationFrame', (callback: () => void): number => scheduled.push(callback));
  });

  // Runs the frames asked for since the last run, and lets the events out.
  const runFrame = async (): Promise<void> => {
    const queue = scheduled;
    scheduled = [];
    queue.forEach((callback) => callback());
    await settled();
  };

  it('says whether the browser can measure, and measures nothing where it cannot', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const { helper } = await makeRig(true, true);
    expect(helper.isVolumeSupported).toBe(false);
    helper.on('inputVolume', () => undefined);
    await helper.setInputDevice('headset');

    expect(scheduled).toEqual([]);
  });

  it('measures the held stream while there is a listener, frame by frame', async () => {
    const { helper } = await makeRig(true, true);
    expect(helper.isVolumeSupported).toBe(true);
    const volumes: number[] = [];
    helper.on('inputVolume', (volume) => volumes.push(volume));

    // No stream held yet: there is nothing to measure and no frame is asked for.
    expect(scheduled).toEqual([]);
    expect(contexts).toEqual([]);

    await helper.setInputDevice('headset');
    contexts[0].analyser.level = 64;
    await runFrame();
    expect(volumes).toEqual([64 / 255]);
    await runFrame();
    expect(volumes).toEqual([64 / 255, 64 / 255]);
    // The measurement is made on the stream held, through a source of its own.
    expect(contexts[0].sources).toHaveLength(1);
  });

  it('keeps polling when an inputVolume listener throws', async () => {
    const errors: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => errors.push(error));
    const { helper } = await makeRig(true, true);
    const volumes: number[] = [];
    const listenerError = new Error('inputVolume listener failed');
    const listener = (volume: number): void => {
      volumes.push(volume);
      throw listenerError;
    };
    helper.on('inputVolume', listener);

    await helper.setInputDevice('headset');
    contexts[0].analyser.level = 64;
    await runFrame();
    expect(volumes).toEqual([64 / 255]);
    expect(scheduled).toHaveLength(1);

    await runFrame();
    expect(volumes).toEqual([64 / 255, 64 / 255]);
    expect(scheduled).toHaveLength(1);
    expect(errors).toContain(listenerError);

    helper.off('inputVolume', listener);
    await runFrame();
    expect(scheduled).toEqual([]);
  });

  it('measures nothing while there is no listener', async () => {
    const { helper } = await makeRig(true, true);
    await helper.setInputDevice('headset');

    expect(scheduled).toEqual([]);
    expect(contexts).toEqual([]);
  });

  it('resumes a suspended measurement context and emits only while it runs', async () => {
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.resumeState = null;
    const { helper } = await makeRig(true, true);
    const volumes: number[] = [];
    helper.on('inputVolume', (volume) => volumes.push(volume));
    await helper.setInputDevice('headset');
    expect(contexts[0].resumed).toBe(true);

    contexts[0].analyser.level = 64;
    await runFrame();
    expect(volumes).toEqual([]);
    expect(scheduled).toHaveLength(1);

    contexts[0].state = 'running';
    await runFrame();
    expect(volumes).toEqual([64 / 255]);
  });

  it('stops measuring when the last listener goes', async () => {
    const { helper } = await makeRig(true, true);
    const volumes: number[] = [];
    const listener = (volume: number): void => {
      volumes.push(volume);
    };
    helper.on('inputVolume', listener);
    await helper.setInputDevice('headset');
    await runFrame();
    expect(volumes).toHaveLength(1);

    helper.off('inputVolume', listener);
    // The frame in flight finds the polling stopped and asks for no more.
    await runFrame();
    expect(volumes).toHaveLength(1);
    expect(scheduled).toEqual([]);
    expect(contexts[0].sources[0].disconnects).toBe(1);
  });

  it('measures once a frame however often the listener is swapped within one', async () => {
    const { helper } = await makeRig(true, true);
    const volumes: number[] = [];
    let current = (volume: number): void => {
      volumes.push(volume);
    };
    helper.on('inputVolume', current);
    await helper.setInputDevice('headset');
    await runFrame();
    expect(volumes).toHaveLength(1);

    // The framework re-render pattern: the last listener taken off and a
    // fresh one put back, synchronously, while a frame is pending — repeated,
    // so every swap would add a loop of its own if a stale frame could
    // resurrect itself.
    for (let i = 0; i < 3; i += 1) {
      const previous = current;
      current = (volume: number): void => {
        volumes.push(volume);
      };
      helper.off('inputVolume', previous);
      helper.on('inputVolume', current);
    }

    // Exactly one emission per frame, and exactly one frame asked for: the
    // loops the swaps left behind are aged out, not run alongside.
    await runFrame();
    expect(volumes).toHaveLength(2);
    expect(scheduled).toHaveLength(1);
    await runFrame();
    expect(volumes).toHaveLength(3);
    expect(scheduled).toHaveLength(1);
  });

  it('stops after a once-listener has fired', async () => {
    const { helper } = await makeRig(true, true);
    const volumes: number[] = [];
    helper.once('inputVolume', (volume) => volumes.push(volume));
    await helper.setInputDevice('headset');

    await runFrame();
    expect(volumes).toHaveLength(1);
    await runFrame();
    expect(volumes).toHaveLength(1);
    expect(scheduled).toEqual([]);
  });

  it('follows the stream held: a new selection is measured, an unset stops it', async () => {
    const { helper } = await makeRig(true, true);
    helper.on('inputVolume', () => undefined);
    await helper.setInputDevice('headset');
    expect(contexts[0].sources).toHaveLength(1);

    await helper.setInputDevice('mic');
    expect(contexts[0].sources).toHaveLength(2);
    expect(contexts[0].sources[0].disconnects).toBe(1);

    await helper.unsetInputDevice();
    expect(contexts[0].sources[1].disconnects).toBe(1);
    await runFrame();
    expect(scheduled).toEqual([]);
  });

  it('lets go of the measurement when destroyed', async () => {
    const { helper } = await makeRig(true, true);
    helper.on('inputVolume', () => undefined);
    await helper.setInputDevice('headset');

    helper.destroy();
    expect(contexts[0].closed).toBe(true);
    await runFrame();
    expect(scheduled).toEqual([]);
  });

  it('stops every late track, retains no selection generation and starts no polling after destroy', async () => {
    const { helper, getUserMedia, useInputStream } = await makeRig(true, true);
    const pending = deferred<HeldStream>();
    getUserMedia.mockReturnValueOnce(pending.promise);
    const retained: MediaStream[] = [];
    useInputStream.mockImplementation(async (acquisition) => {
      retained.push(await acquisition);
    });
    helper.on('inputVolume', () => undefined);

    const first = helper.setInputDevice('headset');
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    const second = helper.setInputDevice('mic');
    helper.destroy();
    helper.destroy();
    const late = heldStream('late', 2);
    pending.resolve(late);

    await expect(first).rejects.toBeInstanceOf(InvalidStateError);
    await expect(second).rejects.toBeInstanceOf(InvalidStateError);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(late.getTracks().map((track) => track.stopped)).toEqual([true, true]);
    expect(retained).toEqual([]);
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
    expect(contexts).toEqual([]);
    expect(scheduled).toEqual([]);
  });
});

describe('AudioProcessor', () => {
  const processor = (): {
    createProcessedStream: Mock<(stream: MediaStream) => Promise<MediaStream>>;
    destroyProcessedStream: Mock<(stream: MediaStream) => Promise<void>>;
  } => ({
    createProcessedStream: vi.fn<(stream: MediaStream) => Promise<MediaStream>>(
      async () => heldStream('processed') as unknown as MediaStream,
    ),
    destroyProcessedStream: vi.fn<(stream: MediaStream) => Promise<void>>(async () => undefined),
  });

  it('refuses a second local processor with the documented error', async () => {
    const { helper } = await makeRig(true, true);
    const first = processor();
    await helper.addProcessor(first);

    expect(() => helper.addProcessor(processor())).toThrow('Can only have one Local AudioProcessor at a time.');
  });

  it('refuses a second remote processor with the documented error', async () => {
    const { helper } = await makeRig();
    await helper.addProcessor(processor(), true);

    expect(() => helper.addProcessor(processor(), true)).toThrow('Can only have one Remote AudioProcessor at a time.');
  });

  it('checks the matching slot before the argument', async () => {
    const { helper } = await makeRig();
    await helper.addProcessor(processor());

    expect(() => helper.addProcessor(null as unknown as AudioProcessor)).toThrow(NotSupportedError);
    expect(() => helper.addProcessor(null as unknown as AudioProcessor))
      .toThrow('Can only have one Local AudioProcessor at a time.');
  });

  it('refuses a missing argument with the documented error', async () => {
    const { helper } = await makeRig();

    expect(() => helper.addProcessor(null as unknown as AudioProcessor))
      .toThrow('Missing AudioProcessor argument.');
    expect(() => helper.removeProcessor(null as unknown as AudioProcessor))
      .toThrow('Missing AudioProcessor argument.');
  });

  it('refuses a processor without its methods', async () => {
    const { helper } = await makeRig();
    const bare = {} as unknown as AudioProcessor;
    const onlyCreate = { createProcessedStream: async () => heldStream('processed') } as unknown as AudioProcessor;

    expect(() => helper.addProcessor(bare)).toThrow('Missing createProcessedStream() method.');
    expect(() => helper.addProcessor(onlyCreate)).toThrow('Missing destroyProcessedStream() method.');
  });

  it('takes off only the very processor that was added', async () => {
    const { helper } = await makeRig();
    const added = processor();
    const other = processor();
    await helper.addProcessor(added);

    expect(() => helper.removeProcessor(other)).toThrow('Cannot remove a Local AudioProcessor that has not been previously added.');
    await helper.addProcessor(other, true);
    expect(() => helper.removeProcessor(added, true)).toThrow('Cannot remove a Remote AudioProcessor that has not been previously added.');
  });

  it('acquires nothing when added with nothing chosen and no call', async () => {
    const { helper, getUserMedia, useInputStream } = await makeRig(true, true, [DEFAULT, MIC, HEADSET, SPEAKER, CAMERA]);
    const p = processor();

    await helper.addProcessor(p);

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(useInputStream).not.toHaveBeenCalled();
    expect(p.createProcessedStream).not.toHaveBeenCalled();
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
    expect(helper.localProcessedStream).toBeNull();
  });

  it('added during a call with nothing chosen, the default is acquired through it and becomes selected', async () => {
    const { helper, getUserMedia, setBusy } = await makeRig(true, true, [DEFAULT, MIC, HEADSET, SPEAKER, CAMERA]);
    setBusy(true);

    await helper.addProcessor(processor());

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(helper.inputDevice).toBe(DEFAULT);
  });

  it('sends the calls the processed stream and holds the raw one', async () => {
    const { helper, heldInputs, streams, setBusy } = await makeRig(true, true);
    const p = processor();
    setBusy(true);

    await helper.addProcessor(p);

    expect(p.createProcessedStream).toHaveBeenCalledOnce();
    expect(p.createProcessedStream).toHaveBeenCalledWith(streams[0]);
    expect(heldInputs[0]).not.toBe(streams[0]);
    expect(helper.inputStream).toBe(heldInputs[0]);
    expect(helper.localProcessedStream).toBe(heldInputs[0]);
    expect(helper.remoteProcessedStream).toBeNull();
  });

  it('reacquires the chosen microphone through the processor', async () => {
    const { helper, heldInputs, streams } = await makeRig(true, true);
    const p = processor();
    await helper.setInputDevice('mic');
    expect(helper.inputStream).toBe(streams[0]);

    await helper.addProcessor(p);

    expect(p.createProcessedStream).toHaveBeenCalledOnce();
    expect(p.createProcessedStream).toHaveBeenCalledWith(streams[1]);
    expect(helper.inputStream).toBe(heldInputs[1]);
    expect(helper.inputDevice).toBe(MIC);
  });

  it('replaces the processed stream when the microphone is reacquired, tearing the old one down', async () => {
    const { helper } = await makeRig(true, true);
    const p = processor();
    await helper.setInputDevice('mic');
    await helper.addProcessor(p);
    const firstProcessed = helper.localProcessedStream as unknown as HeldStream;

    await helper.setInputDevice('headset');

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(firstProcessed);
    expect(firstProcessed.getTracks().map((track) => track.stopped)).toEqual([true]);
    expect(helper.localProcessedStream).not.toBe(firstProcessed);
    expect(helper.inputDevice).toBe(HEADSET);
  });

  it('returns the calls to the raw microphone on remove', async () => {
    const { helper, heldInputs, streams } = await makeRig(true, true);
    const p = processor();
    await helper.setInputDevice('mic');
    await helper.addProcessor(p);
    const processed = helper.localProcessedStream as unknown as HeldStream;

    await helper.removeProcessor(p);

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
    expect(processed.getTracks().map((track) => track.stopped)).toEqual([true]);
    expect(helper.localProcessedStream).toBeNull();
    expect(helper.inputStream).toBe(streams[2]);
    expect(heldInputs.at(-1)).toBe(streams[2]);
  });

  it('unsetInputDevice tears the processed stream down and acquires nothing', async () => {
    const { helper, getUserMedia, useInputStream, clearInput } = await makeRig(true, true, [DEFAULT, MIC, HEADSET, SPEAKER, CAMERA]);
    const p = processor();
    await helper.setInputDevice('mic');
    await helper.addProcessor(p);
    const processed = helper.localProcessedStream as unknown as HeldStream;
    const acquired = getUserMedia.mock.calls.length;
    const handed = useInputStream.mock.calls.length;

    await helper.unsetInputDevice();

    expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
    expect(processed.getTracks().map((track) => track.stopped)).toEqual([true]);
    // The next call opens the default microphone through the processor.
    expect(getUserMedia).toHaveBeenCalledTimes(acquired);
    expect(useInputStream).toHaveBeenCalledTimes(handed);
    expect(clearInput).toHaveBeenCalledOnce();
    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
    expect(helper.localProcessedStream).toBeNull();
  });

  describe('the microphone a call opens with nothing chosen, the default input', () => {
    it('is handed to the sink at once and resolves to the processed stream', async () => {
      const { helper, useInputStream, heldInputs, streams } = await makeRig(true, true);
      const p = processor();
      await helper.addProcessor(p);

      helper.openCallInput();
      // In the call's own turn, before any await: the call waits for it.
      expect(useInputStream).toHaveBeenCalledOnce();
      await settled();

      expect(p.createProcessedStream).toHaveBeenCalledWith(streams[0]);
      expect(heldInputs).toEqual([helper.localProcessedStream]);
      expect(helper.inputStream).toBe(heldInputs[0]);
      expect(helper.inputDevice).toBeNull();
    });

    it('opens nothing without a processor, with a selection, or while one is open', async () => {
      const { helper, useInputStream, getUserMedia } = await makeRig(true, true);
      helper.openCallInput();
      expect(useInputStream).not.toHaveBeenCalled();

      await helper.addProcessor(processor());
      helper.openCallInput();
      await settled();
      helper.openCallInput();
      await settled();
      expect(getUserMedia).toHaveBeenCalledOnce();

      await helper.setInputDevice('mic');
      const calls = useInputStream.mock.calls.length;
      helper.openCallInput();
      expect(useInputStream).toHaveBeenCalledTimes(calls);
    });

    it('removed while it opens: the processor is not used, and the call is handed the raw microphone', async () => {
      const { helper, useInputStream, streams } = await makeRig(true, true);
      const p = processor();
      await helper.addProcessor(p);

      helper.openCallInput();
      const handed = useInputStream.mock.calls[0]![0];
      await helper.removeProcessor(p);

      await expect(handed).resolves.toBe(streams[0]);
      expect(p.createProcessedStream).not.toHaveBeenCalled();
      expect(helper.localProcessedStream).toBeNull();
    });

    it('a release asked for while it opens lets it go once it lands', async () => {
      const { helper, streams, clearInput } = await makeRig(true, true);
      await helper.addProcessor(processor());

      helper.openCallInput();
      helper.releaseCallInput(() => true);
      await settled();

      expect(streams[0].getTracks()[0].stopped).toBe(true);
      expect(clearInput).toHaveBeenCalledOnce();
      expect(helper.inputStream).toBeNull();
    });

    it('a selection that commits while it opens takes over, and what it opened goes', async () => {
      const { helper, streams } = await makeRig(true, true);
      const p = processor();
      await helper.addProcessor(p);

      const selecting = helper.setInputDevice('mic');
      helper.openCallInput();
      await selecting;
      await settled();

      expect(helper.inputDevice).toBe(MIC);
      const opened = streams.find((each) => each.getTracks()[0].stopped);
      expect(opened).toBeDefined();
      expect(streams.filter((each) => !each.getTracks()[0].stopped)).toHaveLength(1);
      expect(p.destroyProcessedStream).toHaveBeenCalledTimes(1);
    });

    it('is released once the device is idle, and kept while it is not', async () => {
      const { helper, streams, clearInput } = await makeRig(true, true);
      const p = processor();
      await helper.addProcessor(p);
      helper.openCallInput();
      await settled();
      const processed = helper.localProcessedStream as unknown as HeldStream;

      helper.releaseCallInput(() => false);
      await settled();
      expect(clearInput).not.toHaveBeenCalled();
      expect(streams[0].getTracks()[0].stopped).toBe(false);

      helper.releaseCallInput(() => true);
      await settled();
      expect(clearInput).toHaveBeenCalledOnce();
      expect(streams[0].getTracks()[0].stopped).toBe(true);
      expect(p.destroyProcessedStream).toHaveBeenCalledWith(processed);
      expect(helper.localProcessedStream).toBeNull();
      expect(helper.inputStream).toBeNull();
    });

    it('a selection takes over from it and releases it', async () => {
      const { helper, streams } = await makeRig(true, true);
      await helper.addProcessor(processor());
      helper.openCallInput();
      await settled();

      await helper.setInputDevice('mic');

      expect(streams[0].getTracks()[0].stopped).toBe(true);
      expect(helper.inputDevice).toBe(MIC);
    });

    it('removing the processor while it is open makes the default the selection', async () => {
      const { helper, streams } = await makeRig(true, true, [DEFAULT, MIC, SPEAKER]);
      const p = processor();
      await helper.addProcessor(p);
      helper.openCallInput();
      await settled();

      await helper.removeProcessor(p);

      expect(helper.inputDevice).toBe(DEFAULT);
      expect(helper.localProcessedStream).toBeNull();
      expect(streams[0].getTracks()[0].stopped).toBe(true);
      expect(helper.inputStream).toBe(streams[1]);
    });

    it('is closed by destroy()', async () => {
      const { helper, streams } = await makeRig(true, true);
      await helper.addProcessor(processor());
      helper.openCallInput();
      await settled();

      helper.destroy();

      expect(streams[0].getTracks()[0].stopped).toBe(true);
    });
  });

  it('unsetInputDevice without a processor releases the microphone', async () => {
    const { helper } = await makeRig(true, true);
    await helper.setInputDevice('mic');
    expect(helper.inputStream).not.toBeNull();

    await helper.unsetInputDevice();

    expect(helper.inputDevice).toBeNull();
    expect(helper.inputStream).toBeNull();
  });

  it('destroys both processed streams on destroy()', async () => {
    const { helper } = await makeRig(true, true);
    const local = processor();
    const remote = processor();
    await helper.setInputDevice('mic');
    await helper.addProcessor(local);
    const localProcessed = helper.localProcessedStream as unknown as HeldStream;
    await helper.addProcessor(remote, true);
    const remoteStream = heldStream('remote');
    const remoteProcessed = (await helper.processRemoteStream(remoteStream as unknown as MediaStream)) as unknown as HeldStream;

    helper.destroy();

    expect(local.destroyProcessedStream).toHaveBeenCalledWith(localProcessed);
    expect(remote.destroyProcessedStream).toHaveBeenCalledWith(remoteProcessed);
    expect(localProcessed.getTracks().map((track) => track.stopped)).toEqual([true]);
    expect(remoteProcessed.getTracks().map((track) => track.stopped)).toEqual([true]);
  });

  it('warns on the deprecated processedStream getter', async () => {
    const { helper, warnings } = await makeRig(true, true);

    // The deprecated getter warns on every access, with or without a stream.
    const seen = helper.processedStream;
    expect(seen).toBeNull();
    expect(warnings).toEqual(['AudioHelper#processedStream is deprecated. Please use AudioHelper#localProcessedStream instead.']);
  });

  it('a remote processor reroutes the calls and processes their remote streams', async () => {
    const { helper, rerouteRemote } = await makeRig();
    const p = processor();
    await helper.addProcessor(p, true);
    expect(rerouteRemote).toHaveBeenCalledTimes(1);

    const remote = heldStream('remote');
    const out = await helper.processRemoteStream(remote as unknown as MediaStream);

    expect(p.createProcessedStream).toHaveBeenCalledWith(remote);
    expect(out).toBe(helper.remoteProcessedStream);
    expect(helper.remoteProcessedStream).not.toBe(remote);

    await helper.removeProcessor(p, true);
    expect(rerouteRemote).toHaveBeenCalledTimes(2);
    // Without a remote processor the stream comes back as it is.
    expect(await helper.processRemoteStream(remote as unknown as MediaStream)).toBe(remote);
  });
});
