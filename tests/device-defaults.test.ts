import { describe, expect, it } from 'vitest';
import { Device } from '../src/device.js';
import { InvalidArgumentError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { clientAliasDomain } from '../src/token.js';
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
  const transport = new SipTransport({
    domain, server, transportConstructor: recording,
    transportOptions: { server: 'ws://ignored.invalid' },
  });
  const device = new Device(TOKEN, { transport });
  await device.register();
  device.destroy();
  return used;
}

describe('the edge a device connects to', () => {
  it.each(['ws://localhost', 'http://edge.test', 'https://edge.test', 'edge.test', 'wss://'])(
    'rejects an insecure or incomplete server %s before registration',
    (server) => {
      expect(() => new SipTransport({ domain: 'sip.test', server })).toThrow(InvalidArgumentError);
    },
  );

  it('accepts the secure scheme case-insensitively', async () => {
    expect(await serverFor('sip.test', 'WSS://edge.test/ws')).toBe('WSS://edge.test/ws');
  });

  it('is found from a domain of the platform', async () => {
    expect(await serverFor('example.vml.voice.tel')).toBe('wss://example.vml.voice.tel:8443');
  });

  it('is the one given, when one is', async () => {
    expect(await serverFor('example.vml.voice.tel', 'wss://edge.test/ws')).toBe('wss://edge.test/ws');
  });

  it.each(['sip.example.com', 'vml.voice.tel', 'a.b.vml.voice.tel', 'example.vml.voice.tel.evil.test'])(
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

async function flush(turns = 64): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('the codecPreferences Device option', () => {
  function rig(preferences: readonly string[] | undefined, sipPreferences: readonly string[] | undefined) {
    const registrar = new FakeRegistrar('client.vml.voice.tel');
    const device = new Device(TOKEN, {
      ...(preferences !== undefined ? { codecPreferences: preferences } : {}),
      sip: {
        domain: 'client.vml.voice.tel',
        server: 'wss://edge.voiceml.voicetel.com:8089/ws',
        ...(sipPreferences !== undefined ? { codecPreferences: sipPreferences } : {}),
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    return { device, registrar };
  }

  it('is passed to the SipTransport the device builds', async () => {
    const { device, registrar } = rig(['pcmu', 'opus'], undefined);
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flush();

    expect(registrar.sdhs[0].localDescriptions[0]).toContain('m=audio 49170 RTP/SAVPF 0 111');
    call.disconnect();
    device.destroy();
  });

  it('is overridden by sip.codecPreferences', async () => {
    const { device, registrar } = rig(['g729', 'pcmu'], ['pcmu', 'opus']);
    const call = await device.connect({ params: { To: '+18005550123' } });
    await flush();

    expect(registrar.sdhs[0].localDescriptions[0]).toContain('m=audio 49170 RTP/SAVPF 0 111');
    call.disconnect();
    device.destroy();
  });
});

describe('the client domain the token names', () => {
  // The account of the shared test token: AC plus 32 hex digits. The alias
  // is its lower-case spelling under the managed suffix (platform task 502).
  const ALIAS = 'ac11111111111111111111111111111111.vml.voice.tel';

  it('is the account SID of the token, lower case, under the suffix', () => {
    expect(clientAliasDomain(TOKEN)).toBe(ALIAS);
    expect(clientAliasDomain('not-a-token')).toBeNull();
  });

  async function registeredWithoutDomain(domain: string | undefined): Promise<{ used: string | undefined; device: Device }> {
    const registrar = new FakeRegistrar(domain ?? ALIAS);
    const Transport = registrar.transportConstructor()!;
    let used: string | undefined;
    const recording = class extends Transport {
      constructor(...args: ConstructorParameters<typeof Transport>) {
        super(...args);
        used = (args[1] as { server?: string }).server;
      }
    };
    const device = new Device(TOKEN, {
      sip: {
        ...(domain === undefined ? {} : { domain }),
        transportConstructor: recording,
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    await device.register();
    return { used, device };
  }

  it('registers at the edge of the alias when no domain is given', async () => {
    const { used, device } = await registeredWithoutDomain(undefined);
    expect(used).toBe(`wss://${ALIAS}:8443`);
    expect(device.state).toBe('registered');
    device.destroy();
  });

  it('keeps a domain that is given over the alias', async () => {
    const { used, device } = await registeredWithoutDomain('client.vml.voice.tel');
    expect(used).toBe('wss://client.vml.voice.tel:8443');
    device.destroy();
  });

  it('builds from the token alone, opening no socket', () => {
    const device = new Device(TOKEN);
    expect(device.state).toBe('unregistered');
    device.destroy();
    expect(device.state).toBe('destroyed');
  });
});
