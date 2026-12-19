import { afterEach, describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
import { voiceMLError } from '../src/errors.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';

const devices: Device[] = [];

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
});

describe('registration operation ordering', () => {
  it('does not let an old unregister completion overwrite a newer registration', async () => {
    const transport = new FakeTransport();
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
    devices.push(device);
    await device.register();

    const events: string[] = [];
    let reregister: Promise<void> | undefined;
    device.on('registering', () => events.push('registering'));
    device.on('registered', () => events.push('registered'));
    device.on('unregistered', () => {
      events.push('unregistered');
      if (!reregister) reregister = device.register();
    });

    await device.unregister();
    await reregister;

    expect(events).toEqual(['unregistered', 'registering', 'registered']);
    expect(device.state).toBe('registered');
    expect(transport.registered).toBe(true);
  });

  it('does not unregister a newer registration that is still being set up', async () => {
    const transport = new FakeTransport();
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
    devices.push(device);
    await device.register();

    const events: string[] = [];
    let release = (): void => undefined;
    let reregister: Promise<void> | undefined;
    device.on('registering', () => events.push('registering'));
    device.on('registered', () => events.push('registered'));
    device.on('unregistered', () => {
      events.push('unregistered');
      if (!reregister) {
        release = transport.holdRegistration();
        reregister = device.register();
      }
    });

    await device.unregister();
    expect(device.state).toBe('registering');
    expect(events).toEqual(['unregistered', 'registering']);

    release();
    await reregister;
    expect(device.state).toBe('registered');
    expect(events).toEqual(['unregistered', 'registering', 'registered']);
  });

  it('does not let an old register completion report a newer registration that is still in flight', async () => {
    const transport = new FakeTransport();
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
    devices.push(device);

    const events: string[] = [];
    let release = (): void => undefined;
    let leaving: Promise<void> | undefined;
    let reregister: Promise<void> | undefined;
    device.on('registering', () => events.push('registering'));
    device.on('registered', () => {
      events.push('registered');
      if (!leaving) leaving = device.unregister();
    });
    device.on('unregistered', () => {
      events.push('unregistered');
      if (!reregister) {
        release = transport.holdRegistration();
        reregister = device.register();
      }
    });

    await device.register();
    await leaving;
    await Promise.resolve();

    expect(device.state).toBe('registering');
    expect(transport.registered).toBe(false);
    expect(events).toEqual(['registering', 'registered', 'unregistered', 'registering']);

    release();
    await reregister;
    expect(device.state).toBe('registered');
    expect(events).toEqual(['registering', 'registered', 'unregistered', 'registering', 'registered']);
  });

  it('does not let an old register failure end or report a newer registration', async () => {
    class OrderedTransport extends FakeTransport {
      readonly pending: { resolve: () => void; reject: (error: unknown) => void }[] = [];

      override register(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
          this.pending.push({
            resolve: () => {
              this.registered = true;
              this.emit('registered');
              resolve();
            },
            reject,
          });
        });
      }
    }

    const transport = new OrderedTransport();
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), { transport });
    devices.push(device);
    const errors: unknown[] = [];
    const states: string[] = [];
    device.on('error', (error) => errors.push(error));
    device.on('registering', () => states.push('registering'));
    device.on('registered', () => states.push('registered'));
    device.on('unregistered', () => states.push('unregistered'));

    const first = device.register();
    // The connection drops while the first REGISTER is out, and the
    // application registers again.
    transport.goOffline();
    const second = device.register();
    expect(device.state).toBe('registering');

    const refusal = voiceMLError(53000, 'late refusal');
    transport.pending[0]!.reject(refusal);
    await expect(first).rejects.toBe(refusal);
    await Promise.resolve();

    expect(device.state).toBe('registering');
    expect(errors).toEqual([]);

    transport.pending[1]!.resolve();
    await second;
    expect(device.state).toBe('registered');
    expect(errors).toEqual([]);
    expect(states).toEqual(['registering', 'unregistered', 'registering', 'registered']);
  });
});
