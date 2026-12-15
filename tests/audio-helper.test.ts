import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvalidArgumentError, InvalidStateError, NotSupportedError } from '../src/errors.js';
import { AudioHelper } from '../src/media/audio-helper.js';
import type { AudioSink } from '../src/media/audio-helper.js';
import { settled } from './helpers/fake-transport.js';

const device = (kind: MediaDeviceKind, deviceId: string, label = deviceId): MediaDeviceInfo =>
  ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo;

const MIC = device('audioinput', 'mic');
const HEADSET = device('audioinput', 'headset');
const SPEAKER = device('audiooutput', 'speaker');
const CAMERA = device('videoinput', 'camera');
const DEFAULT = device('audioinput', 'default');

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
function heldStream(source: string): HeldStream {
  const track = new HeldTrack(source);
  return {
    getTracks: () => [track],
    getAudioTracks: () => [track],
    clone: () => heldStream(`${source}-c`),
  };
}

async function makeRig(outputSelection = true, holds = false) {
  class Element {}
  if (outputSelection) {
    Object.assign(Element.prototype, { setSinkId: () => undefined });
  }
  vi.stubGlobal('HTMLAudioElement', Element);

  let devices = [MIC, HEADSET, SPEAKER, CAMERA];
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
  const useOutput = vi.fn<(deviceId: string) => Promise<void>>(async () => undefined);
  // As the SIP transport does it: the acquisition is awaited, and its
  // failure is the failure of the change.
  const useInputStream = vi.fn(async (acquisition: Promise<MediaStream>, _constraints: MediaTrackConstraints) => {
    await acquisition;
  });
  const clearInput = vi.fn(async (_constraints: MediaTrackConstraints) => undefined);
  let busy = false;
  const sink: AudioSink = holds
    ? { useInput, useOutput, useInputStream, clearInput, busy: () => busy }
    : { useInput, useOutput };
  const helper = new AudioHelper(media as unknown as MediaDevices, sink);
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

  it('plays on the speaker chosen', async () => {
    const { helper, useOutput } = await makeRig();
    expect(helper.speakerDevices.get().size).toBe(0);
    await helper.speakerDevices.set(['speaker']);

    expect(useOutput).toHaveBeenCalledWith('speaker');
    expect([...helper.speakerDevices.get()]).toEqual([SPEAKER]);
    await expect(helper.speakerDevices.set([])).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(helper.speakerDevices.set('nowhere')).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('says so where the browser gives no choice of speaker', async () => {
    const { helper, useOutput } = await makeRig(false);

    expect(helper.isOutputSelectionSupported).toBe(false);
    await expect(helper.speakerDevices.set('speaker')).rejects.toBeInstanceOf(NotSupportedError);
    expect(useOutput).not.toHaveBeenCalled();
  });

  it('replaces a microphone taken out with the first one there is, a speaker with the default, and says which', async () => {
    const { helper, useInput, useOutput, changes, plug } = await makeRig();
    await helper.setInputDevice('headset');
    await helper.speakerDevices.set('speaker');

    await plug([MIC]);

    expect(changes).toEqual([['headset', 'speaker']]);
    expect(helper.outputDevice).toBeNull();
    expect(useOutput).toHaveBeenLastCalledWith('');
    // The lost microphone is replaced by the default device or the first
    // one there is — the fallback  makes — chosen as an application
    // would choose it, not left to the browser.
    expect(helper.inputDevice).toBe(MIC);
    expect(useInput).toHaveBeenLastCalledWith({ deviceId: { exact: 'mic' } });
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

  it('refuses unsetInputDevice while a call is in progress, as  does', async () => {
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
});
