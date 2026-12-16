// Chromium changes `iceConnectionState` and raises its event before it
// changes `connectionState` and raises that one. Each event is about its own
// state: the other can still be the one from before.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';

async function openCall() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.test/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport });
  const call = await device.connect({ params: { To: 'client:bob' } });
  await vi.waitFor(() => expect(call.status()).toBe('open'));
  const connection = registrar.sdhs[0].fakePeerConnection;
  connection.setIceConnectionState('connected');
  connection.setConnectionState('connected');
  const events: string[] = [];
  call.on('warning', (name) => events.push(`warning ${name}`));
  call.on('warning-cleared', (name) => events.push(`cleared ${name}`));
  call.on('reconnecting', () => events.push('reconnecting'));
  call.on('reconnected', () => events.push('reconnected'));
  const invites = () => registrar.received.filter((message) => !message.isResponse && message.method === 'INVITE').length;
  return { device, connection, events, invites };
}

describe('the two states of a peer connection, changed one after the other', () => {
  let opened: Awaited<ReturnType<typeof openCall>>;

  beforeEach(async () => {
    opened = await openCall();
  });

  afterEach(() => {
    opened.device.destroy();
  });

  it('warn once of a disconnection and clear it once', () => {
    const { connection, events } = opened;
    connection.setIceConnectionState('disconnected');
    connection.setConnectionState('disconnected');
    expect(events).toEqual(['warning ice-connectivity-lost']);

    connection.setIceConnectionState('connected');
    connection.setConnectionState('connected');
    expect(events).toEqual(['warning ice-connectivity-lost', 'cleared ice-connectivity-lost']);
  });

  it('end a failure with one recovery, and start no second restart', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/160.0.0.0 Safari/537.36' });
    vi.stubGlobal('chrome', {});
    const { connection, events, invites } = opened;
    const before = invites();
    connection.setIceConnectionState('failed');
    connection.setConnectionState('failed');
    await vi.waitFor(() => expect(invites()).toBeGreaterThan(before));
    const restarted = invites();

    connection.setIceConnectionState('connected');
    connection.setConnectionState('connected');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.filter((event) => event.startsWith('reconnect'))).toEqual(['reconnecting', 'reconnected']);
    expect(invites()).toBe(restarted);
    vi.unstubAllGlobals();
  });
});
