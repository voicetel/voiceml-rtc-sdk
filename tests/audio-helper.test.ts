import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvalidArgumentError, NotSupportedError } from '../src/errors.js';
import { AudioHelper } from '../src/media/audio-helper.js';
import { settled } from './helpers/fake-transport.js';

const device = (kind: MediaDeviceKind, deviceId: string, label = deviceId): MediaDeviceInfo =>
  ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo;

const MIC = device('audioinput', 'mic');
const HEADSET = device('audioinput', 'headset');
const SPEAKER = device('audiooutput', 'speaker');
const CAMERA = device('videoinput', 'camera');

async function makeRig(outputSelection = true) {
  class Element {}
  if (outputSelection) {
    Object.assign(Element.prototype, { setSinkId: () => undefined });
  }
  vi.stubGlobal('HTMLAudioElement', Element);

  let devices = [MIC, HEADSET, SPEAKER, CAMERA];
  const listeners = new Set<() => void>();
  const media = {
    enumerateDevices: vi.fn(async () => devices),
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  };
  const useInput = vi.fn<(constraints: MediaTrackConstraints) => Promise<void>>(async () => undefined);
  const useOutput = vi.fn<(deviceId: string) => Promise<void>>(async () => undefined);
  const helper = new AudioHelper(media as unknown as MediaDevices, { useInput, useOutput });
  const changes: string[][] = [];
  await settled();
  helper.on('deviceChange', (lost) => changes.push(lost.map((each) => each.deviceId)));

  const plug = async (next: MediaDeviceInfo[]): Promise<void> => {
    devices = next;
    listeners.forEach((listener) => listener());
    await settled();
  };
  return { helper, media, listeners, useInput, useOutput, changes, plug };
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

  it('goes back to the default devices when those in use are taken out, and says which', async () => {
    const { helper, useInput, useOutput, changes, plug } = await makeRig();
    await helper.setInputDevice('headset');
    await helper.speakerDevices.set('speaker');

    await plug([MIC]);

    expect(changes).toEqual([['headset', 'speaker']]);
    expect(helper.inputDevice).toBeNull();
    expect(helper.outputDevice).toBeNull();
    expect(useInput).toHaveBeenLastCalledWith({});
    expect(useOutput).toHaveBeenLastCalledWith('');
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
