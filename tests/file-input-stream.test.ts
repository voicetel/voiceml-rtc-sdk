// The Device option fileInputStream: a stream that is the input of every call
// in place of the microphone, as 's option is. What is the device's is
// handing the stream to its transport as the stream its calls hold; that a
// call then takes a clone of it and opens no microphone is the transport's,
// and is covered with the tests of input ownership.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device, type UpdateDeviceOptions } from '../src/device';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport';

const devices: Device[] = [];
const token = (): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600);

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

/** A transport that remembers what it was asked to hold, and how. */
function holding(): { transport: FakeTransport; held: MediaStream[]; constraints: Array<MediaTrackConstraints | undefined> } {
  const transport = new FakeTransport();
  const held: MediaStream[] = [];
  const constraints: Array<MediaTrackConstraints | undefined> = [];
  Object.assign(transport, {
    useInputStream: vi.fn(async (acquisition: Promise<MediaStream>, asked?: MediaTrackConstraints) => {
      constraints.push(asked);
      held.push(await acquisition);
    }),
  });
  return { transport, held, constraints };
}

/** An object with what a call uses of a MediaStream. */
function streamLike(): MediaStream {
  const stream = { getAudioTracks: () => [], clone: () => stream };
  return stream as unknown as MediaStream;
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await Promise.resolve();
  }
}

describe('the Device option fileInputStream', () => {
  it('is given to the transport at once, as the stream its calls hold', async () => {
    const stream = {} as MediaStream;
    const { transport, held, constraints } = holding();
    devices.push(new Device(token(), { transport, fileInputStream: stream }));
    await settled();

    expect(held).toEqual([stream]);
    // No constraints come with it: it is not a microphone to be chosen, and
    // the transport keeps those in force for one opened later.
    expect(constraints).toEqual([undefined]);
  });

  it('is not asked of the transport without the option', async () => {
    const { transport, held } = holding();
    devices.push(new Device(token(), { transport }));
    await settled();

    expect(held).toEqual([]);
  });

  it('leaves alone a transport that cannot hold an input', () => {
    expect(() => devices.push(new Device(token(), { transport: new FakeTransport(), fileInputStream: {} as MediaStream }))).not.toThrow();
  });
});

describe('updateOptions({ fileInputStream })', () => {
  it('hands the new stream to the transport at once, with no constraint', async () => {
    const first = streamLike();
    const second = streamLike();
    const { transport, held, constraints } = holding();
    const device = new Device(token(), { transport, fileInputStream: first });
    devices.push(device);
    await settled();

    device.updateOptions({ fileInputStream: second });
    await settled();

    expect(held).toEqual([first, second]);
    expect(constraints).toEqual([undefined, undefined]);
  });

  it('gives a device created without one its first stream', async () => {
    const stream = streamLike();
    const { transport, held } = holding();
    const device = new Device(token(), { transport });
    devices.push(device);

    device.updateOptions({ fileInputStream: stream });
    await settled();

    expect(held).toEqual([stream]);
  });

  it('asks nothing of the transport when the option is left out', async () => {
    const { transport, held } = holding();
    const device = new Device(token(), { transport });
    devices.push(device);

    device.updateOptions({ logLevel: 'silent' });
    // A plain JavaScript caller may spell an omitted option out.
    device.updateOptions({ fileInputStream: undefined } as unknown as UpdateDeviceOptions);
    await settled();

    expect(held).toEqual([]);
  });

  it('throws NotSupportedError for a transport that cannot hold an input, and changes nothing', () => {
    const transport = new FakeTransport();
    const update = vi.fn();
    Object.assign(transport, { updateOptions: update });
    const device = new Device(token(), { transport });
    devices.push(device);

    expect(() => device.updateOptions({ fileInputStream: streamLike(), dscp: false }))
      .toThrow(expect.objectContaining({ name: 'NotSupportedError' }));
    // The update is all or nothing: the other options were not passed on.
    expect(update).not.toHaveBeenCalled();
    device.updateOptions({ dscp: false });
    expect(update).toHaveBeenCalledOnce();
  });

  it('throws InvalidArgumentError for a value that is not a stream', () => {
    const { transport, held } = holding();
    const device = new Device(token(), { transport });
    devices.push(device);

    expect(() => device.updateOptions({ fileInputStream: null as unknown as MediaStream }))
      .toThrow(expect.objectContaining({ name: 'InvalidArgumentError' }));
    expect(() => device.updateOptions({ fileInputStream: 'tone' as unknown as MediaStream }))
      .toThrow(expect.objectContaining({ name: 'InvalidArgumentError' }));
    expect(held).toEqual([]);
  });

  it('raises a failure to change over as the device error', async () => {
    const transport = new FakeTransport();
    Object.assign(transport, {
      useInputStream: vi.fn(async () => {
        throw new Error('the call could not change over');
      }),
    });
    const device = new Device(token(), { transport });
    devices.push(device);
    const errors: unknown[] = [];
    device.on('error', (error) => errors.push(error));

    device.updateOptions({ fileInputStream: streamLike() });
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(errors[0]).toMatchObject({ code: 53405 });
  });

  it('raises nothing for a failure that settles after destroy', async () => {
    let fail = (_error: unknown): void => undefined;
    const transport = new FakeTransport();
    Object.assign(transport, {
      useInputStream: vi.fn(() => new Promise<void>((_resolve, reject) => {
        fail = reject;
      })),
    });
    const device = new Device(token(), { transport });
    const errors: unknown[] = [];
    device.on('error', (error) => errors.push(error));

    device.updateOptions({ fileInputStream: streamLike() });
    device.destroy();
    fail(new Error('too late'));
    await settled();

    expect(errors).toEqual([]);
  });

  it.each([
    ['an empty object', {}],
    ['null', null],
    ['false', false],
    ['zero', 0],
    ['an empty string', ''],
    ['an object with no clone', { getAudioTracks: () => [] }],
    ['an object with no getAudioTracks', { clone: () => ({}) }],
    ['an object whose methods are not functions', { getAudioTracks: [], clone: true }],
  ])('throws InvalidArgumentError for %s, and changes none of the other options', (_name, value) => {
    const { transport, held } = holding();
    const update = vi.fn();
    Object.assign(transport, { updateOptions: update });
    const device = new Device(token(), { transport });
    devices.push(device);

    expect(() => device.updateOptions({
      fileInputStream: value as unknown as MediaStream,
      dscp: false,
      allowIncomingWhileBusy: true,
      closeProtection: true,
    })).toThrow(expect.objectContaining({ name: 'InvalidArgumentError' }));

    expect(update).not.toHaveBeenCalled();
    expect(held).toEqual([]);
  });

  it('takes a stream-like object together with the other options', async () => {
    const { transport, held } = holding();
    const update = vi.fn();
    Object.assign(transport, { updateOptions: update });
    const device = new Device(token(), { transport });
    devices.push(device);
    const stream = streamLike();

    device.updateOptions({ fileInputStream: stream, dscp: false });
    await settled();

    expect(held).toEqual([stream]);
    expect(update).toHaveBeenCalledOnce();
  });

  it('takes an instance of MediaStream where there is one', async () => {
    class StubMediaStream {}
    vi.stubGlobal('MediaStream', StubMediaStream);
    try {
      const { transport, held } = holding();
      const device = new Device(token(), { transport });
      devices.push(device);
      const stream = new StubMediaStream() as MediaStream;

      device.updateOptions({ fileInputStream: stream });
      await settled();

      expect(held).toEqual([stream]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
