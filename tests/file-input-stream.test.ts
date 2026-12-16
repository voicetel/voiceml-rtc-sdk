// The Device option fileInputStream: a stream that is the input of every call
// in place of the microphone, as 's option is. What is the device's is
// handing the stream to its transport as the stream its calls hold; that a
// call then takes a clone of it and opens no microphone is the transport's,
// and is covered with the tests of input ownership.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport';

const devices: Device[] = [];
const token = (): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600);

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

/** A transport that remembers what it was asked to hold, and how. */
function holding(): { transport: FakeTransport; held: MediaStream[]; constraints: MediaTrackConstraints[] } {
  const transport = new FakeTransport();
  const held: MediaStream[] = [];
  const constraints: MediaTrackConstraints[] = [];
  Object.assign(transport, {
    useInputStream: vi.fn(async (acquisition: Promise<MediaStream>, asked: MediaTrackConstraints) => {
      constraints.push(asked);
      held.push(await acquisition);
    }),
  });
  return { transport, held, constraints };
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
    // No constraint is asked of it: it is not a microphone to be chosen.
    expect(constraints).toEqual([{}]);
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
