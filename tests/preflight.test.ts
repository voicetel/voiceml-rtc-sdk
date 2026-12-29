// The preflight test's contract: what Device.runPreflight() is, of the
// live-captured mechanics - a normal outgoing call to the token's
// application that is measured, where a declined call completes the test
// with an empty report rather than failing it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Device } from '../src/device';
import { PreflightTest } from '../src/preflight';
import { ErrorCode, voiceMLError } from '../src/errors';
import type { VoiceMLError } from '../src/errors';
import type { PreflightReport } from '../src/preflight';
import type { Device as DeviceLike, DeviceOptions } from '../src/device';
import { FakeTransport, FakeTransportCall, tokenExpiringAt } from './helpers/fake-transport';
import type { CallSample } from '../src/types';

// The fake device the tests drive: a real Device on a FakeTransport, built
// by the preflight's own factory option.
function fakeDeviceFactory(transport = new FakeTransport()): { factory: (token: string, options: DeviceOptions) => DeviceLike; transport: FakeTransport; token: string } {
  const token = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600);
  return { transport, token, factory: (value, options) => new Device(value, { ...options, transport }) };
}

/** A transport that remembers the stream it was asked to hold. */
function hearing(): { transport: FakeTransport; held: MediaStream[] } {
  const transport = new FakeTransport();
  const held: MediaStream[] = [];
  Object.assign(transport, { useInputStream: async (acquisition: Promise<MediaStream>) => { held.push(await acquisition); } });
  return { transport, held };
}

interface FakeContext {
  state: string;
  resumes: number;
  createBuffer(channels: number, length: number, rate: number): { copyToChannel(samples: Float32Array): void };
  createBufferSource(): { connect(): void; start(): void; stop(): void };
  createMediaStreamDestination(): { stream: MediaStream };
  resume(): Promise<void>;
  close(): Promise<void>;
}

// The AudioContext a fake microphone is made with, as a browser would have
// it: what it was asked to make, and whether what it made was stopped and
// closed.
function stubAudioContext(): {
  contexts: FakeContext[];
  sources: Array<{ stopped: boolean }>;
  streams: MediaStream[];
  buffers: Array<{ channels: number; length: number; rate: number }>;
} {
  const contexts: FakeContext[] = [];
  const sources: Array<{ stopped: boolean }> = [];
  const streams: MediaStream[] = [];
  const buffers: Array<{ channels: number; length: number; rate: number }> = [];
  vi.stubGlobal('AudioContext', function AudioContext() {
    const context: FakeContext = {
      state: 'suspended',
      resumes: 0,
      createBuffer: (channels: number, length: number, rate: number) => {
        buffers.push({ channels, length, rate });
        return { copyToChannel: () => undefined };
      },
      createBufferSource: () => {
        const source = { stopped: false, connect: () => undefined, start: () => undefined, stop: () => { source.stopped = true; } };
        sources.push(source);
        return source;
      },
      createMediaStreamDestination: () => {
        const stream = { getTracks: () => [{ stop: () => undefined }] } as unknown as MediaStream;
        streams.push(stream);
        return { stream };
      },
      resume: async () => { context.resumes += 1; context.state = 'running'; },
      close: async () => { context.state = 'closed'; },
    };
    contexts.push(context);
    return context;
  });
  return { contexts, sources, streams, buffers };
}

/** Counts what the page would fetch: a fake microphone made here fetches nothing. */
function stubFetch(): { fetched: number } {
  const counter = { fetched: 0 };
  vi.stubGlobal('fetch', () => {
    counter.fetched += 1;
    return Promise.resolve(new Response());
  });
  return counter;
}

const sample = (over: Partial<CallSample>): CallSample => ({
  timestamp: Date.now(),
  audioInputLevel: 0,
  audioOutputLevel: 0,
  bytesReceived: 0,
  bytesSent: 0,
  packetsLost: 0,
  packetsLostFraction: 0,
  packetsReceived: 0,
  packetsSent: 0,
  codecName: 'opus',
  jitter: 0,
  mos: null,
  rtt: undefined,
  totals: { bytesReceived: 0, bytesSent: 0, packetsLost: 0, packetsLostFraction: 0, packetsReceived: 0, packetsSent: 0 },
  ...over,
});

// The ICE statistics of a call: two candidates with the pair chosen between
// them, and the two candidates alone, before a pair is chosen.
const pairReport = (): Map<string, object> =>
  new Map([
    ['t1', { id: 't1', type: 'transport', timestamp: 1, selectedCandidatePairId: 'p1' }],
    ['p1', { id: 'p1', type: 'candidate-pair', timestamp: 1, localCandidateId: 'c1', remoteCandidateId: 'c2', selected: true }],
    ['c1', { id: 'c1', type: 'local-candidate', timestamp: 1, address: '192.0.2.10', port: 5000, candidateType: 'host', protocol: 'udp' }],
    ['c2', { id: 'c2', type: 'remote-candidate', timestamp: 1, address: '192.0.2.20', port: 6000, candidateType: 'relay', protocol: 'udp' }],
  ]);
const candidatesOnly = (): Map<string, object> => new Map([...pairReport()].filter(([id]) => id.startsWith('c')));

// A peer connection as Chromium and Firefox run it, with the events the SDK
// listens for: none for `new`, which is where it begins.
function runningConnection(): EventTarget & {
  connectionState: string;
  iceConnectionState: string;
  getStats: () => Promise<Map<string, object>>;
} {
  return Object.assign(new EventTarget(), {
    connectionState: 'new',
    iceConnectionState: 'new',
    getStats: async () => pairReport(),
  });
}

// The test watches a call's peer connection from the moment the call is made,
// so a fake one has to be on it that early.
function withPeerConnection(transport: FakeTransport, connection: unknown): void {
  const connect = transport.connect.bind(transport);
  Object.assign(transport, {
    connect: (...args: Parameters<typeof connect>) => {
      const call = connect(...args);
      Object.assign(call, { getPeerConnection: () => connection });
      return call;
    },
  });
}

describe('Device.runPreflight', () => {
  it('exists and returns a test at once, in connecting state', () => {
    const { factory, token } = fakeDeviceFactory();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    expect(test).toBeInstanceOf(PreflightTest);
    expect(test.status).toBe('connecting');
    expect(test.startTime).toBeGreaterThan(0);
    expect([test.endTime, test.callSid, test.latestSample, test.report]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('carries the documented statics: Events, Status and CallQuality', () => {
    expect(PreflightTest.Events).toEqual({
      Connected: 'connected',
      Completed: 'completed',
      Failed: 'failed',
      Sample: 'sample',
      Warning: 'warning',
    });
    expect(PreflightTest.Status).toEqual({
      Connecting: 'connecting',
      Connected: 'connected',
      Completed: 'completed',
      Failed: 'failed',
    });
    expect(PreflightTest.CallQuality.Excellent).toBe('excellent');
  });
});

describe('a preflight test', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('completes with a report of the call it measured', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const events: string[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('connected', () => events.push('connected'));
    test.on('sample', () => events.push('sample'));
    test.on('completed', () => events.push('completed'));

    await vi.advanceTimersByTimeAsync(0);
    expect(transport.calls.length).toBe(1);
    const media = transport.calls[0];
    expect(media.parameters.CallSid).toBeUndefined();

    media.answer();
    media.emit('sample', sample({ jitter: 5, mos: 4.2, rtt: 20, packetsLost: 0 }));
    media.emit('sample', sample({ jitter: 7, mos: 4.3, rtt: 30, packetsLost: 0 }));
    media.emit('warning', 'high-jitter', {
      name: 'jitter',
      values: [7],
      samples: [],
      threshold: { name: 'max', value: 5 },
    });
    expect(test.status).toBe('connected');

    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toEqual(['connected', 'sample', 'sample', 'completed']);
    expect(test.status).toBe('completed');
  });

  it('measures what the report says: the Sid, the samples, the statistics, the timings and the warning', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));

    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    media.emit('sample', sample({ jitter: 5, mos: 4.2, rtt: 20, packetsLost: 0, packetsSent: 45 }));
    media.emit('sample', sample({ jitter: 7, mos: 4.3, rtt: 30, packetsLost: 1, totals: { bytesReceived: 0, bytesSent: 0, packetsLost: 1, packetsLostFraction: 0, packetsReceived: 0, packetsSent: 50 } }));
    await vi.advanceTimersByTimeAsync(1_000);
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    const report = reports[0];
    expect(report.callSid).toBe(media.parameters.CallSid);
    expect(report.samples.length).toBe(2);
    expect(report.stats?.jitter).toEqual({ average: 6, max: 7, min: 5 });
    expect(report.stats?.mos).toEqual({ average: 4.25, max: 4.3, min: 4.2 });
    expect(report.stats?.rtt).toEqual({ average: 25, max: 30, min: 20 });
    expect(report.totals?.packetsSent).toBe(50);
    expect(report.warnings.length).toBe(0);
    expect(report.testTiming.start).toBe(test.startTime);
    expect(report.testTiming.end).toBeGreaterThan(report.testTiming.start);
    expect(report.testTiming.duration).toBe(report.testTiming.end - report.testTiming.start);
    expect(report.networkTiming.signaling?.start).toBeGreaterThan(0);
    // What the test itself says once it is over.
    expect(test.report).toBe(report);
    expect(test.callSid).toBe(report.callSid);
    expect(test.latestSample).toBe(report.samples[1]);
    expect(test.endTime).toBe(report.testTiming.end);
    expect(report.callQuality).toBe('excellent');
  });

  it('grades by the documented ranges, its gap quirks included', async () => {
    // The boundaries of the documented branches: 4.05 and 3.65 match no
    // range, and read degraded.
    const cases: Array<[number, string]> = [
      [4.21, 'excellent'],
      [4.2, 'great'],
      [4.1, 'great'],
      [4.05, 'degraded'],
      [4, 'good'],
      [3.7, 'good'],
      [3.65, 'degraded'],
      [3.6, 'fair'],
      [3.1, 'fair'],
      [3, 'degraded'],
    ];
    for (const [mos, quality] of cases) {
      const { factory, transport, token } = fakeDeviceFactory();
      const reports: PreflightReport[] = [];
      const test = Device.runPreflight(token, { deviceFactory: factory });
      test.on('completed', report => reports.push(report));
      await vi.advanceTimersByTimeAsync(0);
      transport.calls[0].answer();
      transport.calls[0].emit('sample', sample({ mos }));
      transport.calls[0].hangUp();
      await vi.advanceTimersByTimeAsync(0);
      expect(reports[0]?.callQuality, `a mean opinion score of ${mos}`).toBe(quality);
    }
  });

  it('reports a warning as documented: its name, a description and what the call raised', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const test = Device.runPreflight(token, { deviceFactory: factory, edge: 'ashburn' });
    const raised = vi.fn();
    test.on('warning', raised);
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    const data = { name: 'jitter', values: [7], samples: [], threshold: { name: 'max' as const, value: 5 } };
    media.emit('warning', 'high-jitter', data);
    media.emit('warning', 'ice-connectivity-lost');
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    const description = 'Received an RTCWarning. See .rtcWarning for the RTCWarning';
    const warnings = [{ name: 'high-jitter', description, rtcWarning: data }, { name: 'ice-connectivity-lost', description }];
    expect(raised.mock.calls).toEqual(warnings.map((warning) => [warning]));
    expect(test.report?.warnings).toEqual(warnings);
    expect(test.report?.selectedEdge).toBe('ashburn');
  });

  it('counts the samples from the first with a score on, and averages to five digits', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    media.emit('sample', sample({ jitter: 900, mos: null }));
    media.emit('sample', sample({ jitter: 1, mos: 4, rtt: 10 }));
    media.emit('sample', sample({ jitter: 1, mos: 4.1, rtt: undefined }));
    media.emit('sample', sample({ jitter: 2, mos: 4.2, rtt: 20 }));
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    expect(test.report?.stats).toEqual({
      jitter: { average: 1.3333, max: 2, min: 1 },
      mos: { average: 4.1, max: 4.2, min: 4 },
      rtt: { average: 15, max: 20, min: 10 },
    });
    expect(test.report?.samples).toHaveLength(4);
  });

  it('times the signalling from the call being placed to its answer', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const connection = Object.assign(runningConnection(), { signalingState: 'have-local-offer' });
    withPeerConnection(transport, connection);
    const test = Device.runPreflight(token, { deviceFactory: factory });
    await vi.advanceTimersByTimeAsync(0);
    const placed = Date.now();

    await vi.advanceTimersByTimeAsync(300);
    connection.signalingState = 'stable';
    connection.dispatchEvent(new Event('signalingstatechange'));
    transport.calls[0].answer();
    await vi.advanceTimersByTimeAsync(700);
    // A later exchange, as of an ICE restart, is not the call's setup.
    connection.dispatchEvent(new Event('signalingstatechange'));
    transport.calls[0].hangUp();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(test.report?.networkTiming.signaling).toEqual({ start: placed, end: placed + 300, duration: 300 });
  });

  it('completes empty - and does not fail - when the application declines the call', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const events: string[] = [];
    const reports: PreflightReport[] = [];
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('connected', () => events.push('connected'));
    test.on('completed', report => {
      events.push('completed');
      reports.push(report);
    });
    test.on('failed', error => failures.push(error));

    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    // The decline: an error the call raises, and the call ending.
    media.fail(31002, 'Decline');
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toEqual(['completed']);
    expect(failures).toEqual([]);
    expect(test.status).toBe('completed');
    // The empty report: no Sid, no samples, no pair.
    expect(reports[0].callSid).toBeUndefined();
    expect(reports[0].samples).toEqual([]);
    expect(reports[0].totals).toBeUndefined();
    expect(reports[0].iceCandidateStats).toEqual([]);
    // The report leaves these out when there is nothing to say.
    for (const field of ['selectedIceCandidatePairStats', 'isTurnRequired', 'stats', 'callQuality']) {
      expect(reports[0], field).not.toHaveProperty(field);
    }
    expect(test.callSid).toBeUndefined();
  });

  it.each([
    ['microphone permission denied', ErrorCode.MicrophonePermissionDenied, 31401],
    ['microphone acquisition failed', ErrorCode.MicrophoneAcquisitionFailed, 31402],
  ])('fails with %s when connect resolves and the call ends with that error', async (_name, code, expected) => {
    const { factory, transport, token } = fakeDeviceFactory();
    const failures: VoiceMLError[] = [];
    const completed = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));
    test.on('completed', completed);

    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    // The built-in transport resolves connect() with the call, then ends it
    // with the microphone error: disconnect first, then error.
    media.hangUp(voiceMLError(code));
    await vi.advanceTimersByTimeAsync(6_000);

    expect(test.status).toBe('failed');
    expect(failures.map(error => error.code)).toEqual([expected]);
    expect(completed).not.toHaveBeenCalled();
    expect(transport.destroyed).toBe(true);
  });

  it('leaves the Sid out of the report of a call that never connected, though the platform had named it', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));

    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.parameters.CallSid = 'CA55555555555555555555555555555555';
    media.fail(31002, 'Decline');
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    expect(reports[0].callSid).toBeUndefined();
  });

  it('winds down even when a closed connection never answers its statistics', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));

    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0] as FakeTransportCall & { getPeerConnection?: () => unknown };
    // Firefox can leave getStats() of a closed connection pending forever;
    // the teardown must not wait for it.
    media.getPeerConnection = () => ({ getStats: () => new Promise(() => undefined) });
    media.answer();
    media.hangUp();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(reports.length).toBe(1);
    expect(reports[0].iceCandidateStats).toEqual([]);
  });

  it('fails with a connection error when the registration does not take in time', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const release = transport.holdRegistration();
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory, signalingTimeoutMs: 50 });
    test.on('failed', error => failures.push(error));

    await vi.advanceTimersByTimeAsync(60);
    release();

    expect(test.status).toBe('failed');
    expect(failures.length).toBe(1);
    expect(failures[0].code).toBe(53000);
    expect(failures[0].message).toContain('WebSocket Connection Timeout');
  });

  it('fails when the device errors, as a refused token does', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    transport.registerError = new Error('token refused');
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));

    await vi.advanceTimersByTimeAsync(0);

    expect(test.status).toBe('failed');
    expect(failures.length).toBe(1);

    // The device is down, so a later wake finds nothing to register or call.
    expect(transport.destroyed).toBe(true);
    transport.emit('registered');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.calls).toHaveLength(0);
  });

  it('is cancelled by stop() when its connection is lost during the call', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));
    await vi.advanceTimersByTimeAsync(0);
    transport.calls[0].answer();
    transport.emit('unregistered');

    test.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(failures.map(({ code }) => code)).toEqual([31008]);
    expect(transport.destroyed).toBe(true);
  });

  it('fails with what refused the call when it cannot be placed, as a microphone that is denied', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const denied = voiceMLError(ErrorCode.MicrophonePermissionDenied);
    vi.spyOn(transport, 'connect').mockRejectedValue(denied);
    const failures: VoiceMLError[] = [];
    const completed = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));
    test.on('completed', completed);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(test.status).toBe('failed');
    expect(failures).toEqual([denied]);
    expect(completed).not.toHaveBeenCalled();
    expect(transport.destroyed).toBe(true);
  });

  it('is cancelled, and not failed by the call, when it is stopped while the call is being placed', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    let refuse: (error: Error) => void = () => undefined;
    vi.spyOn(transport, 'connect').mockReturnValue(new Promise((_resolve, reject) => {
      refuse = reject;
    }));
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));
    await vi.advanceTimersByTimeAsync(0);

    test.stop();
    refuse(new Error('destroyed'));
    await vi.advanceTimersByTimeAsync(0);

    expect(failures.map(({ code }) => code)).toEqual([31008]);
  });

  it('goes on through a connection that is lost in good order and restored, and completes after its call', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const completed = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', completed);
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();

    transport.emit('unregistered');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.status).toBe('connected');
    expect(transport.destroyed).toBe(false);

    transport.emit('registered');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.calls).toHaveLength(1);

    media.hangUp();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(completed).toHaveBeenCalledOnce();
    expect(transport.destroyed).toBe(true);
  });

  it('completes once its call is over, when the connection is lost just then', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const completed = vi.fn();
    Device.runPreflight(token, { deviceFactory: factory }).on('completed', completed);
    await vi.advanceTimersByTimeAsync(0);
    transport.calls[0].answer();
    transport.emit('unregistered');
    transport.calls[0].hangUp();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(completed).toHaveBeenCalledOnce();
    expect(transport.destroyed).toBe(true);
  });

  it('fails a token that is not a string on a later tick instead of throwing', async () => {
    const { factory } = fakeDeviceFactory();
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(null as unknown as string, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));

    // Returned in connecting, so that the consumer can capture the event.
    expect(test.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(test.status).toBe('failed');
    expect(failures.length).toBe(1);
    expect(failures[0].name).toBe('InvalidArgumentError');
    expect(failures[0].code).toBeUndefined();
    expect(failures[0].message).toBe('Parameter "token" must be of type "string".');
  });

  it('ends when the device is destroyed from inside the handler of its own error and its registration never settles', async () => {
    // What a network that is down does: the socket fails, the test destroys
    // the device from the error’s handler, and nothing settles the registration.
    const { factory, transport, token } = fakeDeviceFactory();
    transport.holdRegistration();
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory, signalingTimeoutMs: 5_000 });
    test.on('failed', error => failures.push(error));

    await vi.advanceTimersByTimeAsync(10);
    expect(test.status).toBe('connecting');
    transport.refuse(31005, 'A connection error occurred during the call');
    await vi.advanceTimersByTimeAsync(10);

    expect(test.status).toBe('failed');
    expect(failures.length).toBe(1);
    expect(failures[0].code).toBe(31005);
    expect(failures[0].message).toBe('ConnectionError (31005): A connection error occurred during the call');
  });

  it('stops through the failed path with a CallCancelledError, before and after connected', async () => {
    const { factory, token } = fakeDeviceFactory();
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', error => failures.push(error));

    test.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures.length).toBe(1);
    expect(failures[0].code).toBe(31008);
    expect(failures[0].message).toBe('CallCancelledError (31008): Unable to answer because the call has ended.');
    expect(test.status).toBe('failed');

    // After connected, the same: a fresh device, so a fresh call.
    const again = fakeDeviceFactory();
    const second = Device.runPreflight(again.token, { deviceFactory: again.factory });
    const more: VoiceMLError[] = [];
    second.on('failed', error => more.push(error));
    await vi.advanceTimersByTimeAsync(0);
    again.transport.calls[0].answer();
    expect(second.status).toBe('connected');
    second.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(more.length).toBe(1);
    expect(more[0].code).toBe(31008);
  });

  it('ends itself after twenty seconds when the microphone is faked', async () => {
    const audio = stubAudioContext();
    const { factory, transport, token } = fakeDeviceFactory();
    Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    expect(media.disconnected).toBe(0);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(media.disconnected).toBeGreaterThan(0);
    expect(transport.destroyed).toBe(true);
    // However it ended, the fake microphone is let go of.
    expect(audio.contexts[0].state).toBe('closed');
    expect(audio.sources[0].stopped).toBe(true);
  });

  it('ends itself after twenty seconds even when the faked call is never answered', async () => {
    const audio = stubAudioContext();
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    test.on('completed', (report) => reports.push(report));
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    expect(test.status).toBe('connecting');
    expect(media.disconnected).toBe(0);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(test.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(test.status).toBe('completed');
    expect(reports).toHaveLength(1);
    expect(media.disconnected).toBeGreaterThan(0);
    expect(transport.destroyed).toBe(true);
    expect(audio.contexts[0].state).toBe('closed');
    expect(audio.sources[0].stopped).toBe(true);
  });

  it('fails after the deadline when placing the call never settles', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const failures: VoiceMLError[] = [];
    vi.spyOn(transport, 'connect').mockReturnValue(new Promise(() => undefined) as never);
    const test = Device.runPreflight(token, { deviceFactory: factory, signalingTimeoutMs: 50 });
    test.on('failed', (error) => failures.push(error));
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(60);

    expect(test.status).toBe('failed');
    expect(failures).toHaveLength(1);
    expect(transport.destroyed).toBe(true);
  });

  it('pauses the signaling deadline while the microphone prompt is pending', async () => {
    const base = new FakeTransport();
    const token = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600);
    let capture: DeviceOptions['getUserMedia'];
    let resolveMic: (stream: MediaStream) => void = () => undefined;
    const pending = new Promise<MediaStream>((resolve) => {
      resolveMic = resolve;
    });
    let placed: FakeTransportCall | undefined;
    vi.spyOn(base, 'connect').mockImplementation(async (params: Record<string, string>) => {
      await capture!({ audio: true });
      placed = new FakeTransportCall({}, params);
      base.calls.push(placed);
      return placed;
    });
    const factory = (value: string, options: DeviceOptions): DeviceLike => {
      capture = options.getUserMedia;
      return new Device(value, { ...options, transport: base });
    };
    const failures: VoiceMLError[] = [];
    const test = Device.runPreflight(token, {
      deviceFactory: factory,
      signalingTimeoutMs: 50,
      deviceOptions: { getUserMedia: () => pending },
    });
    test.on('failed', error => failures.push(error));

    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toBeDefined();
    const waiting = capture!({ audio: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(test.status).toBe('connecting');
    expect(failures).toEqual([]);

    resolveMic({} as MediaStream);
    await waiting;
    await vi.advanceTimersByTimeAsync(0);
    expect(placed).toBeDefined();
    placed!.answer();
    expect(test.status).toBe('connected');

    test.stop();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('makes the fake microphone itself, before the call, and fetches nothing', async () => {
    const audio = stubAudioContext();
    const page = stubFetch();
    const heard = hearing();
    const { factory, token } = fakeDeviceFactory(heard.transport);
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    await vi.advanceTimersByTimeAsync(0);

    // A tone of the SDK's own: mono, at the rate its sounds are made at, and
    // keyed rather than steady, so a noise suppressor keeps it.
    expect(audio.buffers).toEqual([{ channels: 1, length: 4_800, rate: 8_000 }]);
    // It is the input of the device before any call exists, so no call opens
    // a microphone to replace afterwards.
    expect(heard.held).toEqual(audio.streams);
    expect(page.fetched).toBe(0);

    test.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.contexts[0].state).toBe('closed');
  });

  it('makes no fake microphone unless asked', async () => {
    const audio = stubAudioContext();
    const heard = hearing();
    const { factory, token } = fakeDeviceFactory(heard.transport);
    const test = Device.runPreflight(token, { deviceFactory: factory });
    await vi.advanceTimersByTimeAsync(0);

    expect(audio.contexts).toHaveLength(0);
    expect(heard.held).toHaveLength(0);
    test.stop();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('lets the fake microphone go however the test ends: stopped, failed, or refused', async () => {
    // Stopped before it connected.
    const stopped = stubAudioContext();
    const first = fakeDeviceFactory();
    Device.runPreflight(first.token, { deviceFactory: first.factory, fakeMicInput: true }).stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped.contexts[0].state).toBe('closed');
    expect(stopped.sources[0].stopped).toBe(true);

    // Failed: the platform refused the token.
    const failed = stubAudioContext();
    const second = fakeDeviceFactory();
    second.transport.registerError = new Error('token refused');
    const failures: VoiceMLError[] = [];
    Device.runPreflight(second.token, { deviceFactory: second.factory, fakeMicInput: true }).on('failed', error => failures.push(error));
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toHaveLength(1);
    expect(failed.contexts[0].state).toBe('closed');

    // Refused: a browser without an AudioContext, on a later tick so that
    // the consumer can capture it.
    vi.stubGlobal('AudioContext', undefined);
    const third = fakeDeviceFactory();
    const refusals: VoiceMLError[] = [];
    const test = Device.runPreflight(third.token, { deviceFactory: third.factory, fakeMicInput: true });
    test.on('failed', error => refusals.push(error));
    expect(test.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(refusals).toHaveLength(1);
    expect(refusals[0].name).toBe('NotSupportedError');
    expect(refusals[0].message).toBe('Cannot fake input audio stream: AudioContext is not supported by this browser.');
  });

  it('runs the tone from the first touch of the page, and stops listening once the test ends', async () => {
    // As a browser keeps a context suspended on a page nobody has clicked.
    const page = new EventTarget();
    vi.stubGlobal('document', page);
    const audio = stubAudioContext();
    const { factory, token } = fakeDeviceFactory();
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.contexts[0].resumes).toBe(1);

    page.dispatchEvent(new Event('pointerdown'));
    expect(audio.contexts[0].resumes).toBe(2);
    page.dispatchEvent(new Event('keydown'));
    expect(audio.contexts[0].resumes).toBe(3);

    test.stop();
    await vi.advanceTimersByTimeAsync(0);
    page.dispatchEvent(new Event('pointerdown'));
    expect(audio.contexts[0].resumes).toBe(3);
  });

  it('switches off the sounds of the device while the fake microphone is in use', async () => {
    stubAudioContext();
    const disconnect = vi.fn();
    const outgoing = vi.fn();
    const quiet = Object.assign(new EventEmitter(), {
      state: 'unregistered',
      audio: { disconnect, outgoing },
      register: async () => undefined,
      connect: () => undefined,
      destroy(): void {
        quiet.state = 'destroyed';
        quiet.emit('unregistered');
      },
    });
    const test = Device.runPreflight(fakeDeviceFactory().token, { deviceFactory: () => quiet as unknown as DeviceLike, fakeMicInput: true });

    expect(disconnect).toHaveBeenCalledWith(false);
    expect(outgoing).toHaveBeenCalledWith(false);
    test.stop();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('reads the ICE statistics of the call’s peer connection', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));

    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0] as FakeTransportCall & { getPeerConnection?: () => unknown };
    const connection = {
      getStats: async () =>
        new Map([
          ['t1', { id: 't1', type: 'transport', timestamp: 1, selectedCandidatePairId: 'p1' }],
          ['p1', { id: 'p1', type: 'candidate-pair', timestamp: 1, localCandidateId: 'c1', remoteCandidateId: 'c2', selected: true }],
          ['c1', { id: 'c1', type: 'local-candidate', timestamp: 1, address: '192.0.2.10', port: 5000, candidateType: 'host', protocol: 'udp' }],
          ['c2', { id: 'c2', type: 'remote-candidate', timestamp: 1, address: '192.0.2.20', port: 6000, candidateType: 'relay', protocol: 'udp' }],
        ]),
    };
    media.getPeerConnection = () => connection;
    media.answer();
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    const report = reports[0];
    expect(report.iceCandidateStats.length).toBe(2);
    expect(report.iceCandidateStats[0]).toMatchObject({ type: 'local-candidate', address: '192.0.2.10', isRemote: false });
    expect(report.selectedIceCandidatePairStats).toMatchObject({
      localCandidate: { address: '192.0.2.10' },
      remoteCandidate: { address: '192.0.2.20' },
    });
    // A relay on either side counts.
    expect(report.isTurnRequired).toBe(true);
  });

  it('reads the ICE statistics at the first sample, and not at the answer', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0] as FakeTransportCall & { getPeerConnection?: () => unknown };
    const connection = { getStats: vi.fn(async () => pairReport()) };
    media.getPeerConnection = () => connection;
    media.answer();
    await vi.advanceTimersByTimeAsync(0);
    // At the answer the candidates are few and no pair is chosen: nothing is read.
    expect(connection.getStats).not.toHaveBeenCalled();

    media.emit('sample', sample({}));
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.getStats).toHaveBeenCalledTimes(1);
    // A pair has been seen, so a later sample does not ask again.
    media.emit('sample', sample({}));
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.getStats).toHaveBeenCalledTimes(1);
    test.stop();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('keeps what the open call said when the closed connection answers nothing', async () => {
    // As Chromium is once the call has ended on this side: no candidate, no pair.
    const audio = stubAudioContext();
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    test.on('completed', report => reports.push(report));
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0] as FakeTransportCall & { getPeerConnection?: () => unknown };
    let closed = false;
    const connection = { getStats: async () => (closed ? new Map() : pairReport()) };
    media.getPeerConnection = () => connection;
    media.answer();
    media.emit('sample', sample({}));
    await vi.advanceTimersByTimeAsync(0);
    closed = true;

    // The test ends itself, as one with a fake microphone does: the call is closed here.
    await vi.advanceTimersByTimeAsync(20_000);

    expect(reports).toHaveLength(1);
    expect(reports[0].iceCandidateStats).toHaveLength(2);
    expect(reports[0].selectedIceCandidatePairStats).toMatchObject({ localCandidate: { address: '192.0.2.10' } });
    expect(reports[0].isTurnRequired).toBe(true);
    expect(audio.contexts[0].state).toBe('closed');
  });

  it('takes a later reading that says more than the first', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0] as FakeTransportCall & { getPeerConnection?: () => unknown };
    let chosen = false;
    const connection = { getStats: async () => (chosen ? pairReport() : candidatesOnly()) };
    media.getPeerConnection = () => connection;
    media.answer();
    // The first sample: the candidates, before a pair is chosen.
    media.emit('sample', sample({}));
    await vi.advanceTimersByTimeAsync(0);
    chosen = true;
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    expect(reports).toHaveLength(1);
    expect(reports[0].iceCandidateStats).toHaveLength(2);
    expect(reports[0].selectedIceCandidatePairStats).toMatchObject({ remoteCandidate: { address: '192.0.2.20' } });
  });

  it('times the peer connection and the DTLS handshake of the call, as the browsers run them', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const connection = runningConnection();
    withPeerConnection(transport, connection);
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    await vi.advanceTimersByTimeAsync(0);
    const begun = Date.now();

    // Connecting, then checking; the ICE through at 60, the connection up at 80.
    connection.connectionState = 'connecting';
    connection.dispatchEvent(new Event('connectionstatechange'));
    await vi.advanceTimersByTimeAsync(10);
    connection.iceConnectionState = 'checking';
    connection.dispatchEvent(new Event('iceconnectionstatechange'));
    await vi.advanceTimersByTimeAsync(50);
    connection.iceConnectionState = 'connected';
    connection.dispatchEvent(new Event('iceconnectionstatechange'));
    await vi.advanceTimersByTimeAsync(20);
    connection.connectionState = 'connected';
    connection.dispatchEvent(new Event('connectionstatechange'));
    await vi.advanceTimersByTimeAsync(0);
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    const { peerConnection, ice, dtls } = reports[0].networkTiming;
    expect(peerConnection).toMatchObject({ start: begun, end: begun + 80, duration: 80 });
    expect(ice).toMatchObject({ start: begun + 10, end: begun + 60, duration: 50 });
    // The DTLS handshake: from the ICE being through to the connection being up.
    expect(dtls).toMatchObject({ start: begun + 60, end: begun + 80, duration: 20 });
  });

  it('measures the DTLS whichever of its two ends the browser reports first', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const connection = runningConnection();
    withPeerConnection(transport, connection);
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    await vi.advanceTimersByTimeAsync(0);
    const begun = Date.now();

    // The connection up at 10, before the ICE says it is through at 25.
    connection.connectionState = 'connecting';
    connection.dispatchEvent(new Event('connectionstatechange'));
    await vi.advanceTimersByTimeAsync(10);
    connection.connectionState = 'connected';
    connection.dispatchEvent(new Event('connectionstatechange'));
    await vi.advanceTimersByTimeAsync(15);
    connection.iceConnectionState = 'connected';
    connection.dispatchEvent(new Event('iceconnectionstatechange'));
    await vi.advanceTimersByTimeAsync(0);
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    expect(reports[0].networkTiming.dtls).toMatchObject({ start: begun + 10, end: begun + 25, duration: 15 });
  });

  it('leaves out a stage that was over before the test began to watch, rather than making one up', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const connection = runningConnection();
    connection.connectionState = 'connected';
    connection.iceConnectionState = 'connected';
    withPeerConnection(transport, connection);
    const reports: PreflightReport[] = [];
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('completed', report => reports.push(report));
    await vi.advanceTimersByTimeAsync(0);
    const media = transport.calls[0];
    media.answer();
    await vi.advanceTimersByTimeAsync(0);
    media.hangUp();
    await vi.advanceTimersByTimeAsync(0);

    const { peerConnection, ice, dtls } = reports[0].networkTiming;
    expect(peerConnection).toBeUndefined();
    expect(ice).toBeUndefined();
    expect(dtls).toBeUndefined();
  });

  it('times an ICE that was already checking from there, and no later restart', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    const connection = Object.assign(runningConnection(), { connectionState: 'connecting', iceConnectionState: 'checking' });
    withPeerConnection(transport, connection);
    const test = Device.runPreflight(token, { deviceFactory: factory });
    await vi.advanceTimersByTimeAsync(0);
    const begun = Date.now();
    transport.calls[0].answer();
    for (const state of ['connected', 'checking', 'connected']) {
      await vi.advanceTimersByTimeAsync(30);
      connection.iceConnectionState = state;
      connection.dispatchEvent(new Event('iceconnectionstatechange'));
    }
    transport.calls[0].hangUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.report?.networkTiming.ice).toEqual({ start: begun, end: begun + 30, duration: 30 });
  });

  it.each(['connecting', 'connected'])('takes no restart for an ICE that was over before, the connection %s', async (connectionState) => {
    const { factory, transport, token } = fakeDeviceFactory();
    const connection = Object.assign(runningConnection(), { connectionState, iceConnectionState: 'connected' });
    withPeerConnection(transport, connection);
    const test = Device.runPreflight(token, { deviceFactory: factory });
    await vi.advanceTimersByTimeAsync(0);
    transport.calls[0].answer();
    for (const state of ['checking', 'connected']) {
      await vi.advanceTimersByTimeAsync(30);
      connection.iceConnectionState = state;
      connection.dispatchEvent(new Event('iceconnectionstatechange'));
    }
    if (connectionState === 'connected') {
      for (const state of ['connecting', 'connected']) {
        await vi.advanceTimersByTimeAsync(30);
        connection.connectionState = state;
        connection.dispatchEvent(new Event('connectionstatechange'));
      }
    }
    transport.calls[0].hangUp();
    await vi.advanceTimersByTimeAsync(0);
    const { ice, dtls, peerConnection } = test.report!.networkTiming;
    expect([ice, dtls]).toEqual([undefined, undefined]);
    if (connectionState === 'connected') expect(peerConnection).toBeUndefined();
  });

  it('passes its options through: the codecs, the ICE servers and the log level', async () => {
    const { transport, token } = fakeDeviceFactory();
    const seen: DeviceOptions[] = [];
    const recording = (value: string, options: DeviceOptions): DeviceLike => {
      seen.push(options);
      return new Device(value, { ...options, transport });
    };
    const test = Device.runPreflight(token, {
      deviceFactory: recording,
      codecPreferences: ['opus'],
      iceServers: [{ urls: 'stun:stun.vml.voice.tel' }],
      logLevel: 'error',
      edge: 'ashburn',
    });
    void test;
    expect(seen.length).toBe(1);
    expect(seen[0].codecPreferences).toEqual(['opus']);
    expect(seen[0].logLevel).toBe('error');
    expect(seen[0].sip?.iceServers).toEqual([{ urls: 'stun:stun.vml.voice.tel' }]);
  });
});


// The preflight test is a Node EventEmitter: a listener that throws stops the
// ones after it, and the exception goes to whoever raised the event. stop()
// is a caller; the network and the test's timers are not, and what is thrown
// there is reported as uncaught, as `completed` is from a timer.
describe('a preflight test whose listener throws', () => {
  const reported = vi.fn();
  const uncaught = (): string[] => reported.mock.calls.map(([error]) => (error as Error).message);
  const thrower = (message: string) => () => {
    throw new Error(message);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    reported.mockReset();
    vi.stubGlobal('reportError', reported);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stops the later listeners of `completed` and reports the exception, when the network ends the call', async () => {
    const audio = stubAudioContext();
    const { factory, transport, token } = fakeDeviceFactory();
    const second = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    test.on('completed', thrower('first completed listener'));
    test.on('completed', second);
    await vi.advanceTimersByTimeAsync(0);
    transport.calls[0].answer();

    transport.calls[0].hangUp();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(second).not.toHaveBeenCalled();
    expect(uncaught()).toEqual(['first completed listener']);
    // The test finished its own change before it raised the event.
    expect(test.status).toBe('completed');
    expect(test.report).toBeDefined();
    expect(test.endTime).toBeDefined();
    expect(transport.destroyed).toBe(true);
    expect(audio.contexts[0].state).toBe('closed');
    expect(audio.sources[0].stopped).toBe(true);

    // Nothing is left to raise another verdict.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(uncaught()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops the later listeners of `failed` and reports the exception, when the network refuses the device', async () => {
    const audio = stubAudioContext();
    const { factory, transport, token } = fakeDeviceFactory();
    transport.registerError = new Error('token refused');
    const second = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    test.on('failed', thrower('first failed listener'));
    test.on('failed', second);

    await vi.advanceTimersByTimeAsync(0);

    expect(second).not.toHaveBeenCalled();
    expect(uncaught()).toEqual(['first failed listener']);
    expect(test.status).toBe('failed');
    expect(transport.destroyed).toBe(true);
    expect(audio.contexts[0].state).toBe('closed');

    // The signalling timer was cleared: no second verdict, nothing left running.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(uncaught()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops the later listeners of `failed` and reports the exception, when the registration times out', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    transport.holdRegistration();
    const second = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory, signalingTimeoutMs: 50 });
    test.on('failed', thrower('first failed listener'));
    test.on('failed', second);

    await vi.advanceTimersByTimeAsync(60);

    expect(second).not.toHaveBeenCalled();
    expect(uncaught()).toEqual(['first failed listener']);
    expect(test.status).toBe('failed');
    expect(transport.destroyed).toBe(true);
  });

  it('stops the later listeners of `failed` and reports the exception, when the call cannot be placed', async () => {
    const { factory, transport, token } = fakeDeviceFactory();
    vi.spyOn(transport, 'connect').mockRejectedValue(voiceMLError(ErrorCode.MicrophonePermissionDenied));
    const second = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory });
    test.on('failed', thrower('first failed listener'));
    test.on('failed', second);

    await vi.advanceTimersByTimeAsync(0);

    expect(second).not.toHaveBeenCalled();
    expect(uncaught()).toEqual(['first failed listener']);
    expect(test.status).toBe('failed');
    expect(transport.destroyed).toBe(true);
  });

  it('throws from stop() what the first `failed` listener threw, and runs no later one, before and after connected', async () => {
    for (const answered of [false, true]) {
      const audio = stubAudioContext();
      const { factory, transport, token } = fakeDeviceFactory();
      const second = vi.fn();
      const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
      test.on('failed', thrower('first failed listener'));
      test.on('failed', second);
      await vi.advanceTimersByTimeAsync(0);
      if (answered) {
        transport.calls[0].answer();
        expect(test.status).toBe('connected');
      }

      expect(() => test.stop()).toThrow('first failed listener');

      expect(second).not.toHaveBeenCalled();
      expect(uncaught()).toEqual([]);
      expect(test.status).toBe('failed');
      expect(transport.destroyed).toBe(true);
      expect(audio.contexts[0].state).toBe('closed');
      expect(audio.sources[0].stopped).toBe(true);

      // One verdict: a second stop() and the timers raise nothing more.
      test.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(second).not.toHaveBeenCalled();
      expect(uncaught()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('throws from stop() before the device exists, as when the token was refused', () => {
    const second = vi.fn();
    const test = Device.runPreflight(null as unknown as string, { deviceFactory: fakeDeviceFactory().factory });
    test.on('failed', thrower('first failed listener'));
    test.on('failed', second);

    expect(() => test.stop()).toThrow('first failed listener');
    expect(second).not.toHaveBeenCalled();
    expect(test.status).toBe('failed');
  });

  it('reports what a `failed` listener throws on the later tick of a refused token', async () => {
    const second = vi.fn();
    const test = Device.runPreflight(null as unknown as string, { deviceFactory: fakeDeviceFactory().factory });
    test.on('failed', thrower('first failed listener'));
    test.on('failed', second);

    await vi.advanceTimersByTimeAsync(0);

    expect(second).not.toHaveBeenCalled();
    expect(uncaught()).toEqual(['first failed listener']);
    expect(test.status).toBe('failed');
  });

  it('still ends itself with a fake microphone when a `connected` listener throws', async () => {
    const audio = stubAudioContext();
    const { factory, transport, token } = fakeDeviceFactory();
    const completed = vi.fn();
    const test = Device.runPreflight(token, { deviceFactory: factory, fakeMicInput: true });
    test.on('connected', thrower('connected listener'));
    test.on('completed', completed);
    await vi.advanceTimersByTimeAsync(0);

    transport.calls[0].answer();
    await vi.advanceTimersByTimeAsync(22_000);

    expect(test.status).toBe('completed');
    expect(completed).toHaveBeenCalledOnce();
    expect(transport.destroyed).toBe(true);
    expect(audio.contexts[0].state).toBe('closed');
  });
});
