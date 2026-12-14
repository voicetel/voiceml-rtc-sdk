import { describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');

async function serverFor(domain: string, server?: string): Promise<string | undefined> {
  const registrar = new FakeRegistrar(domain);
  const Transport = registrar.transportConstructor()!;
  let used: string | undefined;
  const recording = class extends Transport {
    constructor(...args: ConstructorParameters<typeof Transport>) {
      super(...args);
      used = (args[1] as { server?: string }).server;
    }
  };
  const transport = new SipTransport({ domain, server, transportConstructor: recording });
  const device = new Device(TOKEN, { transport });
  await device.register();
  device.destroy();
  return used;
}

describe('the edge a device connects to', () => {
  it('is found from a domain of the platform', async () => {
    expect(await serverFor('example.vml.voice.tel')).toBe('wss://example.vml.voice.tel:8443');
  });

  it('is the one given, when one is', async () => {
    expect(await serverFor('example.vml.voice.tel', 'wss://edge.test/ws')).toBe('wss://edge.test/ws');
  });

  it.each(['sip.example.com', 'vml.voice.tel', 'a.b.vml.voice.tel', 'example.vml.voice.tel.evil.test', 'x/.vml.voice.tel'])(
    'has to be given for %s',
    (domain) => {
      expect(() => new Device(TOKEN, { sip: { domain } })).toThrow('requires a non-empty `server`');
    },
  );

  it('is not guessed from an empty server', () => {
    expect(() => new Device(TOKEN, { sip: { domain: 'example.vml.voice.tel', server: '' } })).toThrow('requires a non-empty `server`');
  });

  it('needs a domain', () => {
    expect(() => new Device(TOKEN, { sip: { domain: ' ' } })).toThrow('requires a non-empty `domain`');
  });
});
