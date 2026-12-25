import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaMonitor } from '../src/media/monitor.js';
import { meanOpinionScore, readStats } from '../src/media/stats.js';
import type { CallSample, WarningData } from '../src/types.js';

interface Second {
  received?: number;
  lost?: number;
  bytesIn?: number;
  bytesOut?: number;
  jitter?: number;
  rtt?: number | undefined;
}

const GOOD: Required<Second> = { received: 50, lost: 0, bytesIn: 8_000, bytesOut: 8_000, jitter: 0.005, rtt: 0.05 };

/** A peer connection whose totals grow by one Second at each reading. */
class FakeConnection {
  next: Second = GOOD;
  fails = false;
  readings = 0;
  private totals = { received: 0, lost: 0, bytesIn: 0, bytesOut: 0, sent: 0 };
  private stale: Record<string, unknown>[] = [];

  /** A renegotiation: the browser keeps the old entry, frozen, and counts on in a new one. */
  restart(): void {
    this.stale.push({
      id: `I-old-${this.readings}`, type: 'inbound-rtp', kind: 'audio', timestamp: this.readings,
      packetsLost: this.totals.lost, packetsReceived: this.totals.received, bytesReceived: this.totals.bytesIn, jitter: 0.005,
    });
    this.totals = { received: 0, lost: 0, bytesIn: 0, bytesOut: 0, sent: 0 };
  }

  async getStats(): Promise<Map<string, unknown>> {
    if (this.fails) {
      throw new Error('closed');
    }
    this.readings += 1;
    const now = { ...GOOD, ...this.next };
    this.totals.received += now.received;
    this.totals.lost += now.lost;
    this.totals.bytesIn += now.bytesIn;
    this.totals.bytesOut += now.bytesOut;
    this.totals.sent += 50;

    const entries: Record<string, unknown>[] = [
      ...this.stale,
      { id: 'C', type: 'codec', mimeType: 'audio/PCMU', timestamp: 1 },
      { id: 'V', type: 'inbound-rtp', kind: 'video', packetsReceived: 9_999, timestamp: 1 },
      {
        id: 'I', type: 'inbound-rtp', kind: 'audio', timestamp: this.readings, jitter: now.jitter,
        packetsLost: this.totals.lost, packetsReceived: this.totals.received, bytesReceived: this.totals.bytesIn,
      },
      {
        id: 'O', type: 'outbound-rtp', kind: 'audio', timestamp: this.readings, codecId: 'C',
        packetsSent: this.totals.sent, bytesSent: this.totals.bytesOut,
      },
      { id: 'T', type: 'transport', timestamp: this.readings, selectedCandidatePairId: 'P' },
      { id: 'P', type: 'candidate-pair', timestamp: this.readings, localCandidateId: 'LC', remoteCandidateId: 'RC' },
      { id: 'LC', type: 'local-candidate', timestamp: 1, address: '198.51.100.2' },
      { id: 'RC', type: 'remote-candidate', timestamp: 1, ip: '203.0.113.7' },
    ];
    if (now.rtt !== undefined) {
      entries.push({ id: 'R', type: 'remote-inbound-rtp', kind: 'audio', roundTripTime: now.rtt, timestamp: 1 });
    }

    return new Map(entries.map((entry) => [entry.id as string, entry]));
  }
}

const asConnection = (connection: FakeConnection): RTCPeerConnection => connection as unknown as RTCPeerConnection;

function makeRig(isMuted?: () => boolean, streams = false, isOnHold?: () => boolean) {
  const connection = new FakeConnection();
  const monitor = new MediaMonitor();
  const samples: CallSample[] = [];
  const events: string[] = [];
  const data: WarningData[] = [];
  const volumes: number[][] = [];
  const errors: unknown[] = [];
  monitor.on('sample', (sample) => samples.push(sample));
  monitor.on('warning', (name, given) => {
    events.push(`+${name}`);
    data.push(given);
  });
  monitor.on('warningCleared', (name) => events.push(`-${name}`));
  monitor.on('volume', (...pair) => volumes.push(pair));
  monitor.on('error', (error) => errors.push(error));
  const stream = {} as MediaStream;
  monitor.start({
    connection: asConnection(connection),
    ...(streams ? { local: stream, remote: stream } : {}),
    ...(isMuted ? { isMuted } : {}),
    ...(isOnHold ? { isOnHold } : {}),
  });
  monitors.push(monitor);

  const seconds = (count: number): Promise<unknown> => vi.advanceTimersByTimeAsync(count * 1_000);
  return { connection, monitor, samples, events, data, volumes, errors, seconds };
}

const monitors: MediaMonitor[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  monitors.splice(0).forEach((monitor) => monitor.stop());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a sample', () => {
  it('is raised once a second, with what changed since the last and the totals', async () => {
    const { connection, samples, seconds } = makeRig();
    await seconds(1);
    connection.next = { received: 45, lost: 5, bytesIn: 7_000, jitter: 0.01, rtt: 0.1 };
    await seconds(1);

    expect(samples).toHaveLength(2);
    expect(samples[1]).toMatchObject({
      timestamp: 2, packetsReceived: 45, packetsLost: 5, packetsLostFraction: 10, packetsSent: 50,
      bytesReceived: 7_000, bytesSent: 8_000, jitter: 10, rtt: 100, codecName: 'pcmu',
      totals: { packetsReceived: 95, packetsLost: 5, packetsLostFraction: 5, packetsSent: 100, bytesReceived: 15_000, bytesSent: 16_000 },
    });
  });

  it('reports the total loss as 100 before anything has arrived', async () => {
    const { connection, samples, seconds } = makeRig();
    connection.next = { received: 0, lost: 0 };
    await seconds(1);

    expect(samples[0].packetsLostFraction).toBe(0);
    expect(samples[0].totals.packetsLostFraction).toBe(100);
  });

  it('clamps a negative total packet loss to zero', async () => {
    const { connection, samples, seconds } = makeRig();
    connection.next = { received: 10, lost: -1 };
    await seconds(1);

    expect(samples[0].packetsLost).toBe(0);
    expect(samples[0].packetsLostFraction).toBe(0);
    expect(samples[0].totals.packetsLost).toBe(0);
    expect(samples[0].totals.packetsLostFraction).toBe(0);
  });

  it('carries the addresses of the pair of ICE in use', async () => {
    const { samples, seconds } = makeRig();
    await seconds(1);

    expect(samples[0]).toMatchObject({ localAddress: '198.51.100.2', remoteAddress: '203.0.113.7' });
  });

  it('reports nothing, never a loss, for the second a renegotiation switches the entry', async () => {
    const { connection, samples, seconds } = makeRig();
    await seconds(2);
    connection.restart();
    await seconds(1);
    connection.next = { received: 45, lost: 5, bytesIn: 7_000, jitter: 0.01, rtt: 0.1 };
    await seconds(1);

    expect(samples).toHaveLength(4);
    // The fresh entry's totals are below the old one's: the switch second
    // reports no change rather than a negative one.
    expect(samples[2]).toMatchObject({ packetsReceived: 0, packetsLost: 0, packetsSent: 0, bytesReceived: 0, bytesSent: 0 });
    // The second after measures the new entry against itself again.
    expect(samples[3]).toMatchObject({ packetsReceived: 45, packetsLost: 5, bytesReceived: 7_000 });
    for (const sample of samples) {
      expect(Math.min(sample.packetsReceived, sample.packetsLost, sample.packetsSent, sample.bytesReceived, sample.bytesSent)).toBeGreaterThanOrEqual(0);
    }
  });

  it('has no score until there is a second to compare with, and one after', async () => {
    const { samples, seconds } = makeRig();
    await seconds(2);

    expect(samples[0].mos).toBeNull();
    expect(samples[1].mos).toBeCloseTo(4.4, 1);
  });

  it('keeps the last round trip while the browser gives none', async () => {
    const { connection, samples, seconds } = makeRig();
    connection.next = { rtt: undefined };
    await seconds(1);
    connection.next = { rtt: 0.2 };
    await seconds(1);
    connection.next = { rtt: undefined };
    await seconds(1);

    expect(samples.map((sample) => sample.rtt)).toEqual([undefined, 200, 200]);
  });

  it('stops with the monitor, even one the browser is still gathering', async () => {
    const { monitor, samples, seconds } = makeRig();
    vi.advanceTimersByTime(1_000);
    monitor.stop();
    await seconds(5);

    expect(samples).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps measuring when the connection refuses its statistics, and says so once', async () => {
    const { connection, samples, errors, seconds } = makeRig();
    connection.fails = true;
    await seconds(3);

    expect(samples).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    connection.fails = false;
    await seconds(2);
    expect(samples).toHaveLength(2);
    expect(errors).toHaveLength(1);

    connection.fails = true;
    await seconds(2);
    expect(errors).toHaveLength(2);
  });
});

describe('a warning', () => {
  it.each([
    ['high-rtt', { rtt: 0.42 }],
    ['high-jitter', { jitter: 0.04 }],
    ['low-bytes-received', { bytesIn: 0 }],
    ['low-bytes-sent', { bytesOut: 0 }],
  ])('%s is raised by the third bad second, once, and cleared by good ones', async (name, bad) => {
    const { connection, events, seconds } = makeRig();
    await seconds(7);
    expect(events).toEqual([]);

    connection.next = bad;
    await seconds(2);
    expect(events).toEqual([]);
    await seconds(1);
    expect(events).toEqual([`+${name}`]);
    await seconds(3);
    expect(events).toEqual([`+${name}`]);

    connection.next = GOOD;
    await seconds(20);
    expect(events).toEqual([`+${name}`, `-${name}`]);
  });

  it('for loss is raised twice over: for the seconds, and for their average; and for the score they give', async () => {
    const { connection, events, seconds } = makeRig();
    await seconds(7);
    connection.next = { received: 25, lost: 25 };
    // The first sample has no score, and has to leave the ten looked at.
    await seconds(4);

    expect([...events].sort()).toEqual([
      '+high-packet-loss',
      '+high-packets-lost-fraction',
      '+low-mos',
    ]);
  });

  it('is not raised in the first five seconds', async () => {
    const { connection, events, seconds } = makeRig();
    connection.next = { rtt: 0.5 };
    await seconds(5);
    expect(events).toEqual([]);
    await seconds(1);
    expect(events).toEqual(['+high-rtt']);
  });

  it('is raised before the sample whose rule produced it', async () => {
    const { connection, monitor, seconds } = makeRig();
    const order: string[] = [];
    monitor.on('sample', () => order.push('sample'));
    monitor.on('warning', (name) => order.push(`warning:${name}`));
    await seconds(7);
    order.length = 0;
    connection.next = { bytesIn: 0 };
    await seconds(3);

    expect(order).toEqual(['sample', 'sample', 'warning:low-bytes-received', 'sample']);
  });

  it('warms up from the making of the monitor', async () => {
    const connection = new FakeConnection();
    connection.next = { rtt: 0.42 };
    const monitor = new MediaMonitor();
    monitors.push(monitor);
    const events: string[] = [];
    monitor.on('warning', (name) => events.push(`+${name}`));

    // The call rings for six seconds before its media opens: the warm-up is
    // over by the answer, and the third bad second warns at once.
    await vi.advanceTimersByTimeAsync(6_000);
    monitor.start({ connection: asConnection(connection) });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(events).toEqual(['+high-rtt']);
  });

  it('lasts five seconds at least', async () => {
    const { connection, events, seconds } = makeRig();
    await seconds(7);
    connection.next = { bytesIn: 0 };
    await seconds(3);
    connection.next = GOOD;
    await seconds(4);
    expect(events).toEqual(['+low-bytes-received']);
    await seconds(1);
    expect(events).toEqual(['+low-bytes-received', '-low-bytes-received']);
  });

  it('says which measure, which limit, and the samples it is about', async () => {
    const { connection, data, seconds } = makeRig();
    await seconds(7);
    connection.next = { rtt: 0.5 };
    await seconds(3);

    expect(data[0]).toMatchObject({ name: 'rtt', threshold: { name: 'max', value: 400 } });
    expect(data[0].values.slice(-3)).toEqual([500, 500, 500]);
    expect(data[0].samples).toHaveLength(data[0].values.length);
  });

  it('is not raised for a measure the browser does not give', async () => {
    const { connection, events, seconds } = makeRig();
    connection.next = { rtt: undefined };
    await seconds(20);

    expect(events).toEqual([]);
  });
});

describe('the volumes', () => {
  let level = 0;
  let contexts: { state: string; closed: boolean }[] = [];

  beforeEach(() => {
    level = 0;
    contexts = [];
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      closed = false;
      constructor() {
        contexts.push(this);
      }
      createMediaStreamSource(): object {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      async close(): Promise<void> {
        this.closed = true;
      }
    });
    vi.stubGlobal('AnalyserNode', class {
      frequencyBinCount = 16;
      getByteFrequencyData(bins: Uint8Array): void {
        bins.fill(level);
      }
    });
  });

  it('are raised twenty times a second, from 0 to 1, and averaged into the sample', async () => {
    const { volumes, samples, seconds } = makeRig(undefined, true);
    level = 255;
    await seconds(1);

    expect(volumes.length).toBeGreaterThanOrEqual(19);
    expect(volumes[0]).toEqual([1, 1]);
    expect(samples[0].audioInputLevel).toBe(32_767);
    expect(samples[0].audioOutputLevel).toBe(32_767);
  });

  it('warns of an input level that holds still for ten seconds, until it moves; the output level is never warned about', async () => {
    const { events, data, seconds } = makeRig(undefined, true);
    await seconds(9);
    expect(events).toEqual([]);
    await seconds(2);
    expect(events).toEqual(['+constant-audio-input-level']);
    expect(data[0]).toMatchObject({ name: 'audioInputLevel', value: 0, threshold: { name: 'minStandardDeviation' } });

    level = 120;
    await seconds(6);
    expect(events).toEqual(['+constant-audio-input-level', '-constant-audio-input-level']);
  });

  it('do not warn of a microphone that is muted', async () => {
    const { events, seconds } = makeRig(() => true, true);
    await seconds(30);

    expect(events).toEqual([]);
  });

  it('does not warn of the byte counts while a call is on hold', async () => {
    const { connection, events, seconds } = makeRig(undefined, true, () => true);
    await seconds(7);
    connection.next = { bytesIn: 0, bytesOut: 0 };
    await seconds(5);

    // The other warnings may be raised, but never the byte counts.
    expect(events).not.toContain('+low-bytes-received');
    expect(events).not.toContain('+low-bytes-sent');
  });

  it('are not taken from a context the browser holds suspended, which hears nothing', async () => {
    const { volumes, events, seconds } = makeRig(undefined, true);
    contexts[0].state = 'suspended';
    await seconds(20);

    expect(volumes).toEqual([]);
    expect(events).toEqual([]);
  });

  it('let the audio context go when the monitor stops', () => {
    const { monitor } = makeRig(undefined, true);
    monitor.stop();

    expect(contexts[0].closed).toBe(true);
  });

  it('are measured from when the remote media arrives, before the samples start', async () => {
    const monitor = new MediaMonitor();
    monitors.push(monitor);
    const volumes: number[][] = [];
    const samples: CallSample[] = [];
    monitor.on('volume', (...pair) => volumes.push(pair));
    monitor.on('sample', (sample) => samples.push(sample));
    const stream = {} as MediaStream;

    // The early media of a call that still rings.
    monitor.startVolumes(stream, stream);
    await vi.advanceTimersByTimeAsync(200);
    expect(volumes.length).toBeGreaterThanOrEqual(3);
    expect(samples).toEqual([]);

    // The answer starts the samples, and keeps the one volume polling.
    monitor.start({ connection: asConnection(new FakeConnection()), local: stream, remote: stream });
    const before = volumes.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(samples).toHaveLength(1);
    expect(volumes.length - before).toBeGreaterThanOrEqual(15);
    expect(volumes.length - before).toBeLessThanOrEqual(25);

    monitor.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('are done without where the browser refuses a context', async () => {
    vi.stubGlobal('AudioContext', class {
      constructor() {
        throw new Error('too many contexts');
      }
    });
    const { volumes, samples, seconds } = makeRig(undefined, true);
    await seconds(2);

    expect(volumes).toEqual([]);
    expect(samples).toHaveLength(2);
  });


  it('raises the constant output level for the publisher alone, and never as a warning', async () => {
    const { monitor, events, seconds } = makeRig(undefined, true);
    const outputs: WarningData[] = [];
    const cleared: WarningData[] = [];
    monitor.on('constantOutput', (_name, given) => outputs.push(given));
    monitor.on('constantOutputCleared', (_name, given) => cleared.push(given));
    await seconds(11);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ name: 'audioOutputLevel', value: 0, threshold: { name: 'minStandardDeviation' } });
    expect(events).toEqual(['+constant-audio-input-level']);

    level = 120;
    await seconds(6);
    expect(cleared).toHaveLength(1);
    expect(events).toEqual(['+constant-audio-input-level', '-constant-audio-input-level']);
  });

  it('carries the data on warningCleared, for the publisher', async () => {
    const { monitor, seconds } = makeRig(undefined, true);
    const cleared: WarningData[] = [];
    monitor.on('warningCleared', (_name, given) => cleared.push(given));
    await seconds(11);

    level = 120;
    await seconds(6);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ name: 'audioInputLevel', threshold: { name: 'minStandardDeviation' } });
  });

});

describe('readStats()', () => {
  const read = (entries: Record<string, unknown>[]) =>
    readStats({ getStats: async () => new Map(entries.map((entry) => [entry.id, entry])) } as unknown as RTCPeerConnection);

  it('reads nothing as zero, before the media flows', async () => {
    expect(await read([{ id: 'T', type: 'transport', timestamp: 7 }])).toEqual({
      timestamp: 7, bytesReceived: 0, bytesSent: 0, packetsReceived: 0, packetsSent: 0, packetsLost: 0,
      jitter: 0, rtt: undefined, codecName: '',
    });
  });

  it('takes the round trip of the addresses in use when the far side reported none', async () => {
    const stats = await read([
      { id: 'T', type: 'transport', timestamp: 7, selectedCandidatePairId: 'P2' },
      { id: 'P1', type: 'candidate-pair', currentRoundTripTime: 9 },
      { id: 'P2', type: 'candidate-pair', currentRoundTripTime: 0.03 },
    ]);

    expect(stats.rtt).toBe(30);
  });

  it('reads the newest entry of a kind, after a renegotiation left an old one behind', async () => {
    const stats = await read([
      { id: 'O', type: 'outbound-rtp', kind: 'audio', timestamp: 9, packetsSent: 50, bytesSent: 100 },
      { id: 'I-old', type: 'inbound-rtp', kind: 'audio', timestamp: 1, packetsReceived: 9_999, packetsLost: 1, bytesReceived: 2, jitter: 0.5 },
      { id: 'I-new', type: 'inbound-rtp', kind: 'audio', timestamp: 9, packetsReceived: 5, packetsLost: 0, bytesReceived: 3, jitter: 0.01 },
    ]);

    expect(stats).toMatchObject({
      packetsReceived: 5,
      packetsLost: 0,
      bytesReceived: 3,
      jitter: 10,
      packetsSent: 50,
    });
  });

  it('reads the later of two entries one sweep stamped with the same time', async () => {
    const stats = await read([
      { id: 'I-first', type: 'inbound-rtp', kind: 'audio', timestamp: 9, packetsReceived: 1, packetsLost: 0, bytesReceived: 1, jitter: 0.5 },
      { id: 'I-second', type: 'inbound-rtp', kind: 'audio', timestamp: 9, packetsReceived: 5, packetsLost: 0, bytesReceived: 3, jitter: 0.01 },
    ]);

    expect(stats).toMatchObject({ packetsReceived: 5, bytesReceived: 3, jitter: 10 });
  });

  it('reads the addresses of the pair the transport in use has selected, with the old spelling of the remote one', async () => {
    const stats = await read([
      { id: 'T', type: 'transport', timestamp: 7, selectedCandidatePairId: 'P' },
      { id: 'P', type: 'candidate-pair', timestamp: 7, localCandidateId: 'LC', remoteCandidateId: 'RC' },
      { id: 'LC', type: 'local-candidate', timestamp: 7, address: '198.51.100.2' },
      { id: 'RC', type: 'remote-candidate', timestamp: 7, ip: '203.0.113.7' },
    ]);

    expect(stats.localAddress).toBe('198.51.100.2');
    expect(stats.remoteAddress).toBe('203.0.113.7');
  });

  it('reads no addresses while the transport last reported has selected no pair', async () => {
    const stats = await read([
      { id: 'T', type: 'transport', timestamp: 7, selectedCandidatePairId: 'P' },
      { id: 'P', type: 'candidate-pair', timestamp: 7, localCandidateId: 'LC', remoteCandidateId: 'RC' },
      { id: 'T2', type: 'transport', timestamp: 8 },
    ]);

    expect(stats.localAddress).toBeUndefined();
    expect(stats.remoteAddress).toBeUndefined();
  });
});

describe('meanOpinionScore()', () => {
  it.each([
    [50, 5, 0, 4.4],
    [400, 30, 0, 3.09],
    [50, 5, 10, 3.6],
    [2_000, 0, 0, 1],
    [50, 5, 90, 1],
  ])('grades rtt %i ms, jitter %i ms, loss %i%% at about %f', (rtt, jitter, loss, score) => {
    expect(Math.abs(meanOpinionScore(rtt, jitter, loss)! - score)).toBeLessThan(0.15);
  });

  it.each([[undefined, 1, 1], [1, Number.NaN, 1], [1, 1, -1]])('is null for %s, %s, %s', (rtt, jitter, loss) => {
    expect(meanOpinionScore(rtt, jitter, loss)).toBeNull();
  });
});
