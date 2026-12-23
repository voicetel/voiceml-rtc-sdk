// The default call-quality event publishing, through a Device and the SIP
// transport: the per-second samples in batches, the quality warnings and
// their clearings, and the lost ICE connectivity — each posted to the
// platform's EndpointEvents in the documented shape.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDescriptionHandlerFactory } from 'sip.js';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import type { FakeSessionDescriptionHandler } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const ENDPOINT = 'https://events.voiceml.voicetel.com/v4/EndpointEvents';
const devices: Device[] = [];

interface Posted {
  group: string;
  level: string;
  name: string;
  payload: Record<string, unknown>;
}

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.inviteBehavior = {
    ...registrar.script.inviteBehavior,
    endpointEvents: ENDPOINT,
  } as { mode: 'answer'; callSid?: string; accountSid?: string; endpointEvents?: string };
  const base = registrar.sdhFactory();
  // The bytes of both directions, per reading: nothing flows until the test
  // turns `flowing` on.
  let readings = 0;
  let flowing = false;
  const getStats = vi.fn(async () => {
    readings += 1;
    const bytes = flowing ? 8_000 * readings : 0;
    return new Map<string, unknown>([
      {
        id: 'I', type: 'inbound-rtp', kind: 'audio', timestamp: readings,
        bytesReceived: bytes, packetsReceived: flowing ? 50 : 0,
      },
      {
        id: 'O', type: 'outbound-rtp', kind: 'audio', codecId: 'C', timestamp: readings,
        bytesSent: bytes, packetsSent: flowing ? 50 : 0,
      },
      { id: 'C', type: 'codec', mimeType: 'audio/PCMU', timestamp: 1 },
    ].map((entry) => [entry.id, entry]) as [string, unknown][]);
  });
  const factory: SessionDescriptionHandlerFactory = (session, options) => {
    const sdh = base(session, options) as FakeSessionDescriptionHandler;
    Object.assign(sdh.peerConnection, { getStats });
    return sdh;
  };
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), {
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: factory,
    },
  });
  devices.push(device);
  return { registrar, device, getStats, flow: () => (flowing = true) };
}

async function flush(turns = 80): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+15550001111' } });
  await flush();
  expect(call.status()).toBe('open');
  return call;
}

function posts(fetch: ReturnType<typeof vi.fn>): Posted[] {
  return fetch.mock.calls.map(([_, options]) => {
    const event = JSON.parse(String((options as RequestInit).body));
    return { group: event.group, level: event.level, name: event.name, payload: event.payload };
  });
}

const fetch202 = (): ReturnType<typeof vi.fn> => vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));

describe('call-quality event publishing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('publishes the quality samples in batches of ten, and flushes the rest at the end', async () => {
    const fetch = fetch202();
    vi.stubGlobal('fetch', fetch);
    const { device, flow } = makeRig();
    // The bytes flow, so no low-bytes warning joins the samples.
    flow();
    const call = await openCall(device);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    const first = posts(fetch)[0];
    expect(first).toMatchObject({ group: 'quality-metrics-samples', level: 'INFO', name: 'metrics-sample' });
    expect(first.payload).toHaveLength(10);

    call.disconnect();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    const last = posts(fetch)[1];
    expect(last.payload).toHaveLength(2);
    expect((last.payload as unknown as { call_sid: string }[])[0].call_sid).toBe(call.parameters.CallSid);
  });

  it('stops publishing samples once the platform refuses them, and keeps the warnings', async () => {
    const fetch = vi.fn((_url: string, options: RequestInit) => {
      const group = JSON.parse(String(options.body)).group as string;
      return Promise.resolve(new Response(null, { status: group === 'quality-metrics-samples' ? 400 : 202 }));
    });
    vi.stubGlobal('fetch', fetch);
    const { device } = makeRig();
    const call = await openCall(device);
    // Thirty seconds with the platforms' data not flowing: the samples are
    // offered once, refused, and not offered again, while the warnings go on.
    await vi.advanceTimersByTimeAsync(30_000);
    call.disconnect();
    await flush();
    const groups = fetch.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)).group as string);
    expect(groups.filter((group) => group === 'quality-metrics-samples')).toHaveLength(1);
    expect(groups).toContain('network-quality-warning-raised');
  });

  it('publishes a quality warning and its clearing, as documented', async () => {
    const fetch = fetch202();
    vi.stubGlobal('fetch', fetch);
    const { device, flow } = makeRig();
    const call = await openCall(device);
    // The counters stand still: both low-bytes warnings raise once the
    // warm-up has passed.
    await vi.advanceTimersByTimeAsync(8_000);
    const raised = posts(fetch).filter((post) => post.group === 'network-quality-warning-raised');
    expect(raised).toHaveLength(2);
    expect(raised[0]).toMatchObject({ level: 'WARN', name: 'low-bytes-received' });
    expect(raised[0].payload).toMatchObject({
      call_sid: call.parameters.CallSid,
      direction: 'OUTGOING',
      data: { threshold: 1, values: [0, 0, 0] },
    });

    // The bytes flow again, and the warning lasts its five seconds at least.
    flow();
    await vi.advanceTimersByTimeAsync(6_000);
    const cleared = posts(fetch).filter((post) => post.group === 'network-quality-warning-cleared');
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toMatchObject({ level: 'INFO', name: 'low-bytes-received' });
    // The first flowing reading carries the whole jump, the rest a second each.
    expect(cleared[0].payload).toMatchObject({ data: { threshold: 1, values: [72_000, 8_000, 8_000] } });
  });

  it('publishes the lost ICE connectivity and its recovery, with the documented message shape', async () => {
    const fetch = fetch202();
    vi.stubGlobal('fetch', fetch);
    const { device, registrar, flow } = makeRig();
    flow();
    const call = await openCall(device);
    const pc = registrar.sdhs[0].fakePeerConnection;

    pc.setIceConnectionState('disconnected');
    await flush();
    const raised = posts(fetch).filter((post) => post.group === 'network-quality-warning-raised');
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ level: 'WARN', name: 'ice-connectivity-lost' });
    expect(raised[0].payload).toMatchObject({
      message: 'ICE liveliness check failed. May be having trouble connecting to the platform',
    });

    pc.setIceConnectionState('connected');
    await flush();
    const cleared = posts(fetch).filter((post) => post.group === 'network-quality-warning-cleared');
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ level: 'INFO', name: 'ice-connectivity-lost' });
    expect(cleared[0].payload).toMatchObject({
      message: 'ICE liveliness check succeeded. Connection with the platform restored',
    });
    expect(call.status()).toBe('open');
  });

  it('publishes the constant audio levels, and not the muted input', async () => {
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      closed = false;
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
        bins.fill(0);
      }
    });
    const fetch = fetch202();
    vi.stubGlobal('fetch', fetch);
    const { device } = makeRig();
    const call = await openCall(device);
    call.mute();

    // Ten constant seconds: the muted input publishes nothing, and the
    // output level stays at INFO, kept out of the public events.
    await vi.advanceTimersByTimeAsync(12_000);
    const duringMute = posts(fetch).filter((post) => post.group === 'audio-level-warning-raised');
    expect(duringMute).toHaveLength(1);
    expect(duringMute[0]).toMatchObject({ level: 'INFO', name: 'constant-audio-output-level' });
    expect(duringMute[0].payload).toMatchObject({ data: { threshold: 327.67 } });

    // Unmuted, the constant input publishes at WARN after its ten seconds.
    call.mute(false);
    await vi.advanceTimersByTimeAsync(11_000);
    const raised = posts(fetch).filter(
      (post) => post.group === 'audio-level-warning-raised' && post.name === 'constant-audio-input-level',
    );
    expect(raised).toHaveLength(1);
    expect(raised[0].level).toBe('WARN');
  });
});
