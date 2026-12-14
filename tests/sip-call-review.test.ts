import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { extractCustomParameters } from '../src/sip/sip-call.js';
import { FakeRegistrar, SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const activeDevices: Device[] = [];

async function flushMicrotasks(turns = 32): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
});

describe('incoming call negotiation', () => {
  it('reports the answered codec instead of the first offered codec when accept fires', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const transport = new SipTransport({
      server: 'wss://edge.voiceml.voicetel.com:8089/ws',
      domain: DOMAIN,
      codecPreferences: ['pcmu', 'opus'],
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    });
    const device = new Device(TOKEN, { transport });
    activeDevices.push(device);
    await device.register();

    let incoming: Call | undefined;
    device.on('incoming', (call) => {
      incoming = call;
    });
    registrar.sendIncomingInvite({ sdp: SAMPLE_OFFER_SDP });
    await flushMicrotasks();

    expect(incoming).toBeDefined();
    expect(incoming!.codec).toBe('opus');
    let codecOnAccept: string | undefined;
    incoming!.on('accept', () => {
      codecOnAccept = incoming!.codec;
    });
    incoming!.accept();
    await flushMicrotasks();

    expect(registrar.sdhs[0].localDescriptions[0]).toContain('m=audio 49172 RTP/SAVPF 0 111');
    expect(codecOnAccept).toBe('pcmu');
    expect(incoming!.codec).toBe('pcmu');
  });
});

describe('per-parameter header compatibility', () => {
  it('keeps JSON keys exact and documents normalized fallback keys as lossy', () => {
    const params = extractCustomParameters({
      'X-Voiceml-Param-Customer-Id': [{ raw: 'fallback' }],
      'X-Voiceml-Params': [{ raw: '{"customer_id":"json"}' }],
    });

    expect(params.get('Customer-Id')).toBe('fallback');
    expect(params.get('customer_id')).toBe('json');
  });
});
