import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaMonitor } from '../src/media/monitor.js';
import { readStats } from '../src/media/stats.js';
import type { CallSample } from '../src/types.js';

type Entry = Record<string, unknown> & { id: string };

const connectionWith = (entries: Entry[]): RTCPeerConnection =>
  ({ getStats: async () => new Map(entries.map((entry) => [entry.id, entry])) }) as unknown as RTCPeerConnection;

const read = (entries: Entry[]) => readStats(connectionWith(entries));

afterEach(() => {
  vi.useRealTimers();
});

describe('remote-inbound RTP round-trip selection', () => {
  it('uses the current entry when renegotiation leaves the stale one first', async () => {
    const stats = await read([
      { id: 'R-stale', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 100, roundTripTime: 0.8 },
      { id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 200, roundTripTime: 0.04 },
    ]);

    expect(stats.rtt).toBe(40);
  });

  it('prefers the active outbound SSRC to a later timestamp on a stale stream', async () => {
    const stats = await read([
      { id: 'O-stale', type: 'outbound-rtp', kind: 'audio', ssrc: 101, timestamp: 10 },
      { id: 'O-current', type: 'outbound-rtp', kind: 'audio', ssrc: 202, timestamp: 20 },
      { id: 'R-stale', type: 'remote-inbound-rtp', kind: 'audio', ssrc: 101, timestamp: 30, roundTripTime: 0.8 },
      { id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', ssrc: 202, timestamp: 20, roundTripTime: 0.04 },
    ]);

    expect(stats.rtt).toBe(40);
  });

  it('uses the outbound RTP associations when SSRCs are not reported', async () => {
    const stats = await read([
      {
        id: 'O-current', type: 'outbound-rtp', kind: 'audio', timestamp: 20, remoteId: 'R-current',
      },
      {
        id: 'R-stale', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 30, localId: 'O-stale', roundTripTime: 0.8,
      },
      {
        id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 20, localId: 'O-current', roundTripTime: 0.04,
      },
    ]);

    expect(stats.rtt).toBe(40);
  });

  it('uses the selected candidate pair when the current entry has no RTT', async () => {
    const stats = await read([
      { id: 'O-current', type: 'outbound-rtp', kind: 'audio', ssrc: 202, timestamp: 20 },
      { id: 'R-stale', type: 'remote-inbound-rtp', kind: 'audio', ssrc: 101, timestamp: 10, roundTripTime: 0.8 },
      { id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', ssrc: 202, timestamp: 20 },
      { id: 'T', type: 'transport', timestamp: 20, selectedCandidatePairId: 'P-selected' },
      { id: 'P-other', type: 'candidate-pair', timestamp: 20, currentRoundTripTime: 0.8 },
      { id: 'P-selected', type: 'candidate-pair', timestamp: 20, currentRoundTripTime: 0.03 },
    ]);

    expect(stats.rtt).toBe(30);
  });

  it('reads the fallback pair from the newest transport entry when two are reported', async () => {
    const stats = await read([
      { id: 'O-current', type: 'outbound-rtp', kind: 'audio', ssrc: 202, timestamp: 20 },
      { id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', ssrc: 202, timestamp: 20 },
      { id: 'T-old', type: 'transport', timestamp: 10, selectedCandidatePairId: 'P-old' },
      { id: 'T-new', type: 'transport', timestamp: 30, selectedCandidatePairId: 'P-new' },
      { id: 'P-old', type: 'candidate-pair', timestamp: 10, nominated: true, state: 'succeeded', currentRoundTripTime: 0.8 },
      { id: 'P-new', type: 'candidate-pair', timestamp: 30, currentRoundTripTime: 0.03 },
    ]);

    expect(stats.rtt).toBe(30);
  });

  it('samples the current RTT and carries it forward while the current entry omits RTT', async () => {
    vi.useFakeTimers();
    const reports = [
      [
        { id: 'R-stale', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 100, roundTripTime: 0.8 },
        { id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 200, roundTripTime: 0.04 },
      ],
      [
        { id: 'R-stale', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 100, roundTripTime: 0.8 },
        { id: 'R-current', type: 'remote-inbound-rtp', kind: 'audio', timestamp: 300 },
      ],
    ];
    const connection = {
      getStats: async () => new Map(reports.shift()!.map((entry) => [entry.id, entry])),
    } as unknown as RTCPeerConnection;
    const monitor = new MediaMonitor();
    const samples: CallSample[] = [];
    monitor.on('sample', (sample) => samples.push(sample));
    monitor.start({ connection });

    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(samples.map((sample) => sample.rtt)).toEqual([40, 40]);
    } finally {
      monitor.stop();
    }
  });
});
