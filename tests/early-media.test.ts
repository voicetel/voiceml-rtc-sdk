// The audio that comes before the answer: what a 183 carries is applied when
// it arrives, and the ringing events say so once.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { FakeRegistrar, SAMPLE_ANSWER_SDP, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

async function ring(ringWithSdp: boolean, descriptions: string[] = []) {
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.inviteBehavior = { mode: 'ring-only', ringCode: ringWithSdp ? 183 : 180, ringWithSdp };
  const factory = registrar.sdhFactory();
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    sip: {
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: (session, options) => {
        const sdh = factory(session, options);
        const apply = sdh.setDescription.bind(sdh);
        sdh.setDescription = async (...args) => {
          descriptions.push('setDescription:start');
          await apply(...args);
          descriptions.push('setDescription:end');
        };
        return sdh;
      },
    },
  });
  devices.push(device);
  const call = await device.connect({ params: { To: '+15555550100' } });
  const events: string[] = [];
  call.on('audio', () => events.push('audio'));
  call.on('ringing', (hasEarlyMedia) => events.push(`ringing:${hasEarlyMedia}`));
  call.on('accept', () => events.push('accept'));
  call.on('reconnecting', () => events.push('reconnecting'));
  call.on('error', (error) => events.push(`error:${error.code}`));
  await tick();

  /** Sends another response to the INVITE, in the dialog of the first. */
  const socket = registrar.activeTransport!;
  const invite = registrar.received.filter((message) => message.method === 'INVITE').at(-1)!;
  const { lastOutgoingDialog } = registrar as unknown as { lastOutgoingDialog: { toHeader: string } };
  const respond = (status: string, sdp: string): void =>
    socket.onMessage!(
      [
        `SIP/2.0 ${status}`,
        ...invite.headers.via.map((via) => `Via: ${via}`),
        `From: ${headerOf(invite, 'from')}`,
        `To: ${lastOutgoingDialog.toHeader}`,
        `Call-ID: ${headerOf(invite, 'call-id')}`,
        `CSeq: ${headerOf(invite, 'cseq')}`,
        `Contact: <sip:edge@${DOMAIN};transport=ws>`,
        ...(sdp ? ['Content-Type: application/sdp'] : []),
        `Content-Length: ${sdp.length}`,
        '',
        sdp,
      ].join('\r\n'),
    );

  return { registrar, device, call, events, respond };
}

describe('early media', () => {
  it('applies and plays the 183 before the 200, with ringing before accept', async () => {
    const descriptions: string[] = [];
    const audio = {
      autoplay: false,
      srcObject: null as MediaStream | null,
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
    };
    vi.stubGlobal('document', {
      createElement: vi.fn((tag: string) => (tag === 'audio' ? audio : {})),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const { registrar, call, events, respond } = await ring(true, descriptions);

    // No final response is needed for the answer, its audio or the ring event.
    expect(descriptions).toEqual(['setDescription:start', 'setDescription:end']);
    // The codec modifier runs on the answer too: the default order puts PCMU
    // first where the fixture offers Opus first.
    expect(registrar.sdhs[0].remoteDescriptions).toEqual([
      SAMPLE_ANSWER_SDP.replace('m=audio 49172 RTP/SAVPF 111 0 126', 'm=audio 49172 RTP/SAVPF 0 111 126'),
    ]);
    expect(events).toEqual(['ringing:true', 'audio']);
    expect(audio.srcObject).toBe(registrar.sdhs[0].remoteMediaStream);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(call.status()).toBe('ringing');

    respond('200 OK', SAMPLE_ANSWER_SDP);
    await tick();

    expect(events).toEqual(['ringing:true', 'audio', 'accept']);
    expect(descriptions).toEqual(['setDescription:start', 'setDescription:end']);
    expect(audio.play).toHaveBeenCalledOnce();
  });

  it('is set up by the 183 that carries it, and the answer changes nothing of it', async () => {
    const { registrar, call, events, respond } = await ring(true);

    expect(call.status()).toBe('ringing');
    expect(events).toEqual(['ringing:true']);
    expect(registrar.sdhs[0].remoteDescriptions).toHaveLength(1);

    respond('200 OK', SAMPLE_ANSWER_SDP);
    await tick();

    expect(call.status()).toBe('open');
    expect(call.codec).toBe('opus');
    expect(events).toEqual(['ringing:true', 'accept']);
    expect(registrar.sdhs[0].remoteDescriptions).toHaveLength(1);
  });

  it('is not there in a 180 without a description, and is set up by the answer', async () => {
    const { registrar, call, events, respond } = await ring(false);
    expect(events).toEqual(['ringing:false']);
    expect(registrar.sdhs[0].remoteDescriptions).toEqual([]);

    respond('200 OK', SAMPLE_ANSWER_SDP);
    await tick();

    expect(call.status()).toBe('open');
    expect(registrar.sdhs[0].remoteDescriptions).toHaveLength(1);
  });

  it('announces every ring, including early media beginning after a first ring', async () => {
    const { events, respond } = await ring(false);

    respond('180 Ringing', '');
    await tick();
    respond('183 Session Progress', SAMPLE_ANSWER_SDP);
    await tick();
    respond('180 Ringing', '');
    await tick();

    expect(events).toEqual(['ringing:false', 'ringing:false', 'ringing:true', 'ringing:false']);
  });

  it('that loses its connection is restarted once the call is answered', async () => {
    const { registrar, call, events, respond } = await ring(true);
    const ice = registrar.sdhs[0].fakePeerConnection;
    ice.setIceConnectionState('failed');
    await tick();
    expect(events).toEqual(['ringing:true']);

    respond('200 OK', SAMPLE_ANSWER_SDP);
    await tick();
    expect(events).toEqual(['ringing:true', 'accept', 'reconnecting']);

    ice.setIceConnectionState('connected');
    expect(call.status()).toBe('open');
  });

  it('measures the volumes of the early media, before the call opens, as  measures them', async () => {
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      createMediaStreamSource(): object {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      async close(): Promise<void> {}
    });
    vi.stubGlobal('AnalyserNode', class {
      frequencyBinCount = 16;
      getByteFrequencyData(bins: Uint8Array): void {
        bins.fill(128);
      }
    });

    const { call, respond } = await ring(true);
    const volumes: number[][] = [];
    call.on('volume', (...pair) => volumes.push(pair));

    await tick(200);
    expect(call.status()).toBe('ringing');
    expect(volumes.length).toBeGreaterThanOrEqual(3);

    // The answer keeps the one volume polling, it does not add a second.
    const before = volumes.length;
    respond('200 OK', SAMPLE_ANSWER_SDP);
    await tick();
    expect(call.status()).toBe('open');
    await tick(1_000);
    expect(volumes.length - before).toBeGreaterThanOrEqual(15);
    expect(volumes.length - before).toBeLessThanOrEqual(25);
  });

  it('has its warnings ready at the answer of a call that rang long, as  has', async () => {
    const { registrar, call, respond } = await ring(false);
    let readings = 0;
    const getStats = async (): Promise<Map<string, unknown>> => {
      readings += 1;
      return new Map<string, unknown>([
        ['O', { id: 'O', type: 'outbound-rtp', kind: 'audio', codecId: 'C', timestamp: readings, packetsSent: readings * 50, bytesSent: readings * 8_000 }],
        ['I', { id: 'I', type: 'inbound-rtp', kind: 'audio', timestamp: readings, packetsReceived: readings * 50, packetsLost: 0, bytesReceived: readings * 8_000, jitter: 0.005 }],
        ['R', { id: 'R', type: 'remote-inbound-rtp', kind: 'audio', roundTripTime: 0.42, timestamp: readings }],
        ['C', { id: 'C', type: 'codec', mimeType: 'audio/PCMU', timestamp: 1 }],
      ]);
    };
    Object.assign(registrar.sdhs[0].peerConnection, { getStats });

    // The far side lets it ring for six seconds: the warm-up, which 
    // counts from the making of the Call, is over by the answer.
    await tick(6_000);
    respond('200 OK', SAMPLE_ANSWER_SDP);
    await tick();
    expect(call.status()).toBe('open');

    const warnings: string[] = [];
    call.on('warning', (name) => warnings.push(name));
    await tick(3_000);
    expect(warnings).toEqual(['high-rtt']);
  });
});
