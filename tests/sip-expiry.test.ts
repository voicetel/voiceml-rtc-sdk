import { afterEach, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

afterEach(() => {
  vi.useRealTimers();
});

async function setup() {
  vi.useFakeTimers();
  const registrar = new FakeRegistrar('client.example.org');
  const token = (seconds: number) => tokenExpiringAt(Math.floor(Date.now() / 1000) + seconds, 'alice');
  const device = new Device(token(60), {
    sip: {
      server: 'wss://client.example.org',
      domain: 'client.example.org',
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  const errors: number[] = [];
  device.on('error', (error) => errors.push(error.code));
  await device.register();
  registrar.dropConnection('offline');
  const attempts = () => registrar.received.filter(m => m.method === 'REGISTER' && headerOf(m, 'authorization')).length;
  return { device, registrar, errors, attempts, token };
}

it('can refresh from the expiry error handler while the socket is offline', async () => {
  const { device, attempts, token } = await setup();
  device.on('error', (error) => {
    if (error.code === ErrorCode.AccessTokenExpiredVoice) device.updateToken(token(600));
  });
  vi.setSystemTime(Date.now() + 90_000);
  await vi.advanceTimersByTimeAsync(2000);
  expect(device.state).toBe('registered');
  expect(attempts()).toBe(2);
  device.destroy();
});

it('pauses registration after sleep until a replacement token arrives', async () => {
  const { device, errors, attempts, token } = await setup();
  vi.setSystemTime(Date.now() + 90_000);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(attempts()).toBe(1);
  expect(errors.filter(code => code === ErrorCode.AccessTokenExpiredVoice)).toHaveLength(1);
  device.updateToken(token(600));
  await vi.advanceTimersByTimeAsync(1);
  expect(device.state).toBe('registered');
  expect(attempts()).toBe(2);
  device.destroy();
});

it.each([undefined, 32202])('bounds 403 responses (marker %s) and resumes with a fresh token', async (errorCode) => {
  const { device, registrar, errors, attempts, token } = await setup();
  registrar.script.registerReject = { status: 403, reason: 'Forbidden', ...(errorCode ? { errorCode } : {}) };
  await vi.advanceTimersByTimeAsync(45_000);
  expect(errors.filter(code => code === ErrorCode.Authorization)).toHaveLength(3);
  expect(attempts()).toBe(4);
  registrar.script.registerReject = undefined;
  device.updateToken(token(600));
  await vi.advanceTimersByTimeAsync(1);
  expect(device.state).toBe('registered');
  device.destroy();
});
