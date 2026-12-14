// What a call is addressed to: the `To` parameter as the Request-URI the
// platform receives, whatever characters it has.

import { afterEach, describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

/** Places a call to a target, and answers with the INVITE the registrar had. */
async function dial(to: string) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(TOKEN, { transport });
  devices.push(device);

  const call = await device.connect({ params: { To: to } });
  await waitForOpen(call);
  const invite = registrar.received.find((message) => message.method === 'INVITE');

  return { call, invite };
}

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
});

describe('the target of a call', () => {
  it.each([
    ['+15550001111', '+15550001111'],
    ['client:bob', 'client:bob'],
    ['*98', '*98'],
    ['#123', '%23123'],
    ['bob smith', 'bob%20smith'],
    ['sales@acme', 'sales%40acme'],
    ['a;b', 'a%3Bb'],
    ['100%', '100%25'],
    ['a%40b', 'a%2540b'],
    ['café', 'caf%C3%A9'],
    ['<x>"\r\nEvil: 1', '%3Cx%3E%22%0D%0AEvil:%201'],
    // sip.js writes a question mark as it is, which the grammar of the user
    // part allows (RFC 3261, user-unreserved).
    ['a?b', 'a?b'],
  ])('%j is dialled as %s, with the original in the parameters', async (to, user) => {
    const { call, invite } = await dial(to);

    expect(invite?.requestUri).toBe(`sip:${user}@${DOMAIN}`);
    expect(headerOf(invite!, 'to')).toBe(`<sip:${user}@${DOMAIN}>`);
    expect(headerOf(invite!, 'evil')).toBeUndefined();
    expect((JSON.parse(headerOf(invite!, 'x-voiceml-params')!) as { To: string }).To).toBe(to);
    expect(call.status()).toBe('open');
  });

  // The edge takes an address outside the platform's zone for a scanner's.
  it.each([
    ['sip:bob@other.example.com', 'sip:bob%40other.example.com'],
    ['sip:@@', 'sip:%40%40'],
    // Two colons have no place in an address.
    ['sips:bob@192.0.2.1:5061', 'client'],
    ['a:b:c', 'client'],
  ])(
    'stays at the domain of the client for %s, which the application reads from the parameters',
    async (to, user) => {
      const { call, invite } = await dial(to);

      expect(invite?.requestUri).toBe(`sip:${user}@${DOMAIN}`);
      expect((JSON.parse(headerOf(invite!, 'x-voiceml-params')!) as { To: string }).To).toBe(to);
      expect(call.status()).toBe('open');
    },
  );
});
