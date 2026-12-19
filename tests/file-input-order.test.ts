// A fileInputStream given while device.audio is still making a change of its
// own — finding the microphone chosen, or opening it — lands after that
// change: the last one asked for is the one that stays.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport';

const devices: Device[] = [];

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
});

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}

function stream(name: string): MediaStream {
  const track = { kind: 'audio', label: name, enabled: true, stop: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined };
  const value = {
    name,
    getTracks: () => [track],
    getAudioTracks: () => [track],
    clone: () => value,
  };
  return value as unknown as MediaStream;
}

const HEADSET = { kind: 'audioinput', deviceId: 'headset', groupId: 'g', label: 'Headset', toJSON: () => ({}) };

/** A device whose transport records each input it commits, in order. */
function rig(enumeration: Promise<unknown[]>, microphone: Promise<MediaStream>) {
  vi.stubGlobal('navigator', {
    userAgent: '',
    mediaDevices: {
      enumerateDevices: () => enumeration,
      getUserMedia: () => microphone,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  const committed: string[] = [];
  const transport = new FakeTransport();
  Object.assign(transport, {
    useInput: vi.fn(async () => undefined),
    useOutput: vi.fn(async () => undefined),
    useInputStream: vi.fn(async (acquisition: Promise<MediaStream>) => {
      committed.push((await acquisition as unknown as { name: string }).name);
    }),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
  devices.push(device);
  return { device, committed };
}

describe('a fileInputStream given while device.audio changes the input', () => {
  it('lands after a setInputDevice still finding its microphone', async () => {
    const enumeration = deferred<unknown[]>();
    const { device, committed } = rig(enumeration.promise, Promise.resolve(stream('headset')));

    const selection = device.audio!.setInputDevice('headset');
    device.updateOptions({ fileInputStream: stream('file') });
    enumeration.resolve([HEADSET]);
    await selection;
    await vi.waitFor(() => expect(committed).toHaveLength(2));

    expect(committed).toEqual(['headset', 'file']);
  });

  it('lands after a setInputDevice still opening its microphone', async () => {
    const microphone = deferred<MediaStream>();
    const { device, committed } = rig(Promise.resolve([HEADSET]), microphone.promise);
    await device.audio!.refresh();

    const selection = device.audio!.setInputDevice('headset');
    await Promise.resolve();
    device.updateOptions({ fileInputStream: stream('file') });
    microphone.resolve(stream('headset'));
    await selection;
    await vi.waitFor(() => expect(committed).toHaveLength(2));

    expect(committed).toEqual(['headset', 'file']);
  });

  it('is still raised as the device error when the transport refuses it', async () => {
    const { device } = rig(Promise.resolve([HEADSET]), Promise.resolve(stream('headset')));
    const errors: number[] = [];
    device.on('error', ({ code }: { code: number }) => errors.push(code));
    const transport = (device as unknown as { transport: { useInputStream: unknown } }).transport;
    transport.useInputStream = vi.fn(async () => {
      throw new Error('cannot change over');
    });

    device.updateOptions({ fileInputStream: stream('file') });
    await vi.waitFor(() => expect(errors).toEqual([53405]));
  });
});
