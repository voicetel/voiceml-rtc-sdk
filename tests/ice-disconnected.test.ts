import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode } from '../src/errors.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

// A statistics report the monitor can read. With `flat` the byte counters
// never move, which is 's evidence that the media has stopped: its
// monitor raises the low-bytes warnings, and they are what turns its
// disconnected ICE connectivity into a restart.
function statsReporter(flat: boolean) {
  let readings = 0;
  let bytes = 0;
  return async (): Promise<Map<string, unknown>> => {
    readings += 1;
    if (!flat) {
      bytes += 5_000;
    }
    const entries: Record<string, unknown>[] = [
      { id: 'C', type: 'codec', mimeType: 'audio/PCMU', timestamp: 1 },
      {
        id: 'I', type: 'inbound-rtp', kind: 'audio', timestamp: readings,
        packetsLost: 0, packetsReceived: readings * 50, bytesReceived: bytes, jitter: 0.005,
      },
      {
        id: 'O', type: 'outbound-rtp', kind: 'audio', timestamp: readings, codecId: 'C',
        packetsSent: readings * 50, bytesSent: bytes,
      },
    ];
    return new Map(entries.map((entry) => [entry.id as string, entry]));
  };
}

const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0';
const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function open(flatStats: boolean) {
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
  const pc = registrar.sdhs[0].fakePeerConnection;
  // The monitor only starts on a connection that has getStats, so the fake
  // must have it before the call opens.
  Object.assign(pc, { getStats: statsReporter(flatStats) });
  await waitForOpen(call);
  const invites = () => registrar.received.filter(m => !m.isResponse && m.method === 'INVITE').length;
  const before = invites();
  const warnings: string[] = [];
  const cleared: string[] = [];
  call.on('warning', (name: string) => warnings.push(name));
  call.on('warning-cleared', (name: string) => cleared.push(name));
  return { call, pc, warnings, cleared, restarts: () => invites() - before };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ICE disconnected, and the evidence that restarts it', () => {
  it('warns and waits without evidence: the media may still be flowing, as  waits', async () => {
    const { call, pc, warnings, cleared, restarts } = await open(false);
    // Past the monitor's warm-up, with the byte counters moving.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(warnings).not.toContain('network-quality-low-bytes-received');

    pc.setIceConnectionState('disconnected');
    //  emits `reconnecting` only when a restart actually begins:
    // without the low-bytes evidence the call stays open.
    expect(call.status()).toBe('open');
    expect(warnings).toContain('ice-connectivity-lost');

    // The old grace period is gone: without the low-bytes evidence there is
    // no restart, however long the disconnection lasts.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');

    pc.setIceConnectionState('connected');
    expect(call.status()).toBe('open');
    expect(cleared).toContain('ice-connectivity-lost');
  });

  it('restarts at once when a low-bytes warning is already in force, as  restarts', async () => {
    const { call, pc, warnings, restarts } = await open(true);
    // The flat byte counters raise the warning once the warm-up has passed.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(warnings).toContain('network-quality-low-bytes-received');

    pc.setIceConnectionState('disconnected');
    expect(call.status()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(restarts()).toBe(1);
  });

  it('restarts when the evidence arrives during the disconnection, as  restarts on LowBytes', async () => {
    const { call, pc, restarts } = await open(true);
    pc.setIceConnectionState('disconnected');
    // No evidence yet: the call stays open, as 's stays.
    expect(call.status()).toBe('open');

    // Not yet: the warm-up has not passed and no sample has been judged.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');

    // The low-bytes warning arrives, and with it the restart — and only
    // now the reconnecting state, which  enters when the restart
    // actually begins.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(restarts()).toBe(1);
    expect(call.status()).toBe('reconnecting');
  });

  it('ends a sustained outage when the retry budget runs out, with ’s code 31003', async () => {
    const { call, pc, restarts } = await open(true);
    const error = vi.fn();
    call.on('error', error);
    pc.setIceConnectionState('disconnected');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(restarts()).toBe(1);

    // The restart is answered but the media never returns: the attempt
    // deadline retries with backoff until the 30 seconds' budget, counted
    // from the first `reconnecting`, runs out.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(call.status()).not.toBe('closed');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(call.status()).toBe('closed');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: ErrorCode.ConnectionTimeout }));
    expect(restarts()).toBeGreaterThan(1);
  });

  it.each(['connected', 'completed'] as const)('cancels recovery on %s', async (state) => {
    const { call, pc, restarts } = await open(false);
    pc.setIceConnectionState('disconnected');
    pc.setIceConnectionState(state);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('open');
  });

  it('restarts immediately on failure without a second offer when the retry is not due', async () => {
    const { pc, restarts } = await open(false);
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(restarts()).toBe(1);
  });

  it('treats a failure as final in a browser that cannot show a restart finish, as  does', async () => {
    vi.stubGlobal('navigator', { userAgent: FIREFOX_UA });
    const { call, pc, restarts } = await open(false);
    const error = vi.fn();
    call.on('error', error);
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('closed');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: ErrorCode.ConnectionTimeout }));
  });

  it('retries a failure in a browser that can show a restart finish, as  retries in Chrome', async () => {
    vi.stubGlobal('navigator', { userAgent: CHROME_UA });
    const { pc, restarts } = await open(false);
    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(1);
  });

  it('does not offer again after hangup', async () => {
    const { call, pc, restarts } = await open(true);
    pc.setIceConnectionState('disconnected');
    call.disconnect();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(restarts()).toBe(0);
    expect(call.status()).toBe('closed');
  });

  it('takes the browser’s two inputs through one path, as  does', async () => {
    const { call, pc, restarts } = await open(false);
    const events: string[] = [];
    call.on('reconnecting', () => events.push('reconnecting'));

    //  feeds connectionState and iceConnectionState through one
    // deduplicated path: connectionState alone drives it, and the other
    // input repeating the same state changes nothing.
    pc.setConnectionState('failed');
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(1);
    expect(events).toEqual(['reconnecting']);

    pc.setIceConnectionState('failed');
    await vi.advanceTimersByTimeAsync(1);
    expect(restarts()).toBe(1);
    expect(events).toEqual(['reconnecting']);
    expect(call.status()).toBe('reconnecting');

    pc.setConnectionState('connected');
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['reconnecting']);
    expect(call.status()).toBe('open');
  });
});
