// A listener of the application that throws. As in 's SDK the exception
// goes to whoever raised the event: to the application, for what one of its
// own calls raised, and otherwise to nobody, which makes it an uncaught one.
// Each test drives the real transport and asks for the state there would have
// been without the throw.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const TARGET = { params: { To: 'client:bob' } };
const devices: Device[] = [];
const reported = vi.fn<(error: unknown) => void>();

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    domain: DOMAIN,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(TOKEN, { transport, logLevel: 'silent' });
  devices.push(device);

  return { registrar, transport, device };
}

function thrower(name: string): () => never {
  return () => {
    throw new Error(`${name} listener failed`);
  };
}

const failures = (): string[] => reported.mock.calls.map(([error]) => (error as Error).message);

beforeEach(() => {
  reported.mockReset();
  vi.stubGlobal('reportError', reported);
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.removeAllListeners();
    device.destroy();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a listener that throws', () => {
  it('on registered: register() and unregister() settle', async () => {
    const { device } = makeRig();
    device.on('registered', thrower('registered'));

    await device.register();
    expect(device.state).toBe('registered');

    await device.unregister();
    expect(device.state).toBe('unregistered');
    expect(failures()).toEqual(['registered listener failed']);
  });

  it('on registering: the device registers, and register() rejects with the exception', async () => {
    const { device } = makeRig();
    device.on('registering', thrower('registering'));

    await expect(device.register()).rejects.toThrow('registering listener failed');

    expect(device.state).toBe('registered');
    expect(failures()).toEqual([]);
  });

  it('on registering, with a refusal: register() rejects with the refusal', async () => {
    const { device, registrar } = makeRig();
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    device.on('registering', thrower('registering'));
    device.on('error', () => undefined);

    await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });

    expect(device.state).toBe('unregistered');
    expect(failures()).toEqual(['registering listener failed']);
  });

  it('on the disconnect of the call an accepted one replaces: the accepted one opens', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const pending: Call[] = [];
    device.on('incoming', (arrived) => pending.push(arrived));
    registrar.sendIncomingInvite();
    registrar.sendIncomingInvite();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const [first, second] = pending;
    first.accept();
    await vi.waitFor(() => expect(first.status()).toBe('open'));
    first.on('disconnect', thrower('disconnect'));

    expect(() => second.accept()).toThrow('disconnect listener failed');

    expect(first.status()).toBe('closed');
    await vi.waitFor(() => expect(second.status()).toBe('open'));
    expect(device.calls).toEqual([second]);
    expect(failures()).toEqual([]);
  });

  it('on unregistered and error: the device still reconnects', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig();
    device.on('unregistered', thrower('unregistered'));
    device.on('error', thrower('error'));
    await device.register();

    registrar.script.connectError = new Error('network unreachable');
    registrar.dropConnection();
    // The first retry fails, with two error events of its own.
    await vi.advanceTimersByTimeAsync(100);
    expect(device.state).toBe('unregistered');
    expect(failures()).toEqual([
      'error listener failed', 'unregistered listener failed', 'error listener failed', 'error listener failed',
    ]);

    registrar.script.connectError = undefined;
    await vi.advanceTimersByTimeAsync(200);
    expect(device.state).toBe('registered');
  });

  it('on the error of a declined call: the call closes and the device is free', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'reject', status: 486, reason: 'Busy Here' };
    const call = await device.connect(TARGET);
    const disconnected = vi.fn();
    call.on('error', thrower('error'));
    call.on('disconnect', disconnected);

    await vi.waitFor(() => expect(call.status()).toBe('closed'));

    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(device.isBusy).toBe(false);
    expect(failures()).toEqual(['error listener failed']);
    await expect(device.connect(TARGET)).resolves.toBeDefined();
  });

  it('on accept and disconnect: the call opens, and destroy() ends everything', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const call = await device.connect(TARGET);
    call.on('accept', thrower('accept'));
    call.on('disconnect', thrower('disconnect'));
    const destroyed = vi.fn();
    device.on('destroyed', destroyed);

    await vi.waitFor(() => expect(call.status()).toBe('open'));
    expect(() => device.destroy()).toThrow('disconnect listener failed');

    expect(device.state).toBe('destroyed');
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(failures()).toEqual(['accept listener failed']);
    await vi.waitFor(() => expect(registrar.received.some((message) => message.method === 'BYE')).toBe(true));
    await vi.waitFor(() => expect(registrar.activeTransport!.isConnected()).toBe(false));
  });

  it('on incoming: the call can still be accepted', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    let call: Call | undefined;
    device.on('incoming', (arrived) => {
      call = arrived;
      throw new Error('incoming listener failed');
    });

    registrar.sendIncomingInvite();
    await vi.waitFor(() => expect(call).toBeDefined());
    call!.accept();
    await vi.waitFor(() => expect(call!.status()).toBe('open'));

    expect(failures()).toEqual(['incoming listener failed']);
  });

  it('keeps the error of a refused registration the only one the application is given', async () => {
    const { device, registrar } = makeRig();
    registrar.script.registerReject = { status: 503, reason: 'Service Unavailable' };
    const codes: number[] = [];
    device.on('unregistered', thrower('unregistered'));
    device.on('error', (error) => codes.push(error.code));

    await expect(device.register()).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });

    expect(device.state).toBe('unregistered');
    expect(codes).toHaveLength(1);
    expect(codes[0]).not.toBe(ErrorCode.UnknownError);
  });
});
