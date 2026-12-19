import { afterEach, describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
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
});
