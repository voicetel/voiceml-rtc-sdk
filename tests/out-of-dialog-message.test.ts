// A text message for the extension arrives as a MESSAGE outside any call. The
// SDK does not carry those: it must not answer that one was delivered.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { CallMessage } from '../src/types.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf, parseSipMessage } from './helpers/fake-registrar.js';
import type { ParsedSipMessage } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

async function registered() {
  const registrar = new FakeRegistrar(DOMAIN);
  const sent: ParsedSipMessage[] = [];
  const handle = registrar.handleClientMessage.bind(registrar);
  vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
    sent.push(parseSipMessage(raw));
    handle(raw);
  });

  const transport = new SipTransport({
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    transport,
    logLevel: 'silent',
  });
  devices.push(device);
  await device.register();

  return { registrar, device, sent };
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.restoreAllMocks();
});

describe('a MESSAGE outside a call', () => {
  it('is refused, not confirmed and dropped', async () => {
    const { registrar, sent } = await registered();
    const register = sent.find((m) => m.method === 'REGISTER');
    const contact = /<([^>]+)>/.exec(headerOf(register!, 'contact') ?? '')?.[1];
    const text = 'hello';

    registrar.activeTransport?.onMessage?.(
      [
        `MESSAGE ${contact} SIP/2.0`,
        `Via: SIP/2.0/WSS ${DOMAIN};branch=z9hG4bKtext1`,
        'Max-Forwards: 70',
        `To: <sip:alice@${DOMAIN}>`,
        `From: <sip:bob@${DOMAIN}>;tag=text1`,
        'Call-ID: text-1',
        'CSeq: 1 MESSAGE',
        'Content-Type: text/plain',
        `Content-Length: ${text.length}`,
        '',
        text,
      ].join('\r\n'),
    );

    const answers = () => sent.filter((m) => m.isResponse && headerOf(m, 'call-id') === 'text-1');
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0].statusCode).toBe(480);
  });

  it('leaves messages inside a call accepted', async () => {
    const { registrar, device, sent } = await registered();
    const call = await device.connect({ params: { To: 'client:bob' } });
    await vi.waitFor(() => expect(call.status()).toBe('open'));
    const received: CallMessage[] = [];
    call.on('messageReceived', (message) => received.push(message));

    registrar.sendRemoteMessage({ content: { a: 1 }, contentType: 'application/json', messageType: 'user-defined-message' });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    const answer = sent.find((m) => m.isResponse && headerOf(m, 'cseq')?.endsWith(' MESSAGE'));
    expect(answer?.statusCode).toBe(200);
  });
});
