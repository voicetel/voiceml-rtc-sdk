import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

async function disconnected() {
  vi.useFakeTimers();
  const domain = 'client.vml.voice.tel';
  const registrar = new FakeRegistrar(domain);
  registrar.script.challengeInvite = false;
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    sip: {
      domain,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  cleanup = () => device.destroy();
  const call = await device.connect({ params: { To: 'client:bob' } });
  await waitForOpen(call);
  const pc = registrar.sdhs[0].fakePeerConnection;
  const invites = () => registrar.received.filter(m => !m.isResponse && m.method === 'INVITE').length;
  const before = invites();
  pc.setIceConnectionState('disconnected');
  expect(call.status()).toBe('reconnecting');
  return { call, pc, restarts: () => invites() - before };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
});

describe('ICE disconnected grace period', () => {
  it('restarts once after three seconds and ends a sustained outage at the restart deadline', async () => {
    const { call, restarts } = await disconnected();
    const error = vi.fn();
    call.on('error', error);
    await vi.advanceTimersByTimeAsync(2999);
    expect(restarts()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.status()).toBe('closed');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: ErrorCode.MediaConnectionFailed }));
  });

  it.each(['connected', 'completed'] as const)('cancels recovery on %s', async (state) => {
    const { call, pc, restarts } = await disconnected();
    pc.setIceConnectionState(state);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');
  });

  it('restarts immediately on failure without a second offer when grace expires', async () => {
    const { pc, restarts } = await disconnected();
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(restarts()).toBe(1);
  });

  it('does not offer again after hangup', async () => {
    const { call, restarts } = await disconnected();
    call.disconnect();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('closed');
  });
});
