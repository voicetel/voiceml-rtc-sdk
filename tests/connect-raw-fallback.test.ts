// connect()'s fallback mapping. Every failure the outgoing call maps itself
// keeps its own code — the microphone refusals 31401/31402 resolve the call,
// and a media or signalling failure inside placeOutgoingCall's inner wrapper
// arrives as 53000. A raw error that never reached any of those mappers —
// here the sip.js Inviter constructor itself — must still reject connect()
// with the signalling failure 53000, never the unknown error 31000.

import { afterEach, describe, expect, it, vi } from 'vitest';

// Only the Inviter is replaced: the real sip.js still parses the URI and
// runs the transport, so the failure surfaces exactly where the Inviter is
// constructed, before the call's own mapping has seen anything.
vi.mock('sip.js', async (importOriginal) => {
  const sip = await importOriginal<typeof import('sip.js')>();
  return {
    ...sip,
    Inviter: class {
      constructor() {
        throw new Error('the INVITE could not be built');
      }
    },
  };
});

import { Device } from '../src/device.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

describe('a raw failure outside the call', () => {
  it('rejects connect() with the signalling failure, keeping the raw error', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600), {
      sip: {
        server: 'wss://edge.example.com/ws',
        domain: DOMAIN,
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    devices.push(device);
    await device.register();

    const failure = await device.connect({ params: { To: 'bob' } }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 53000 });
    expect((failure as { originalError?: Error }).originalError?.message).toBe('the INVITE could not be built');
    expect(device.calls).toEqual([]);
  });
});
