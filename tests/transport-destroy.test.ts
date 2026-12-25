// destroy() of a SipTransport used without a Device: it ends the calls
// itself, and lets go of what they hold.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportCall } from '../src/sip/sip-call.js';
import type { TransportCall } from '../src/transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

let registrar: FakeRegistrar;
let transport: SipTransport;
let elements: Array<{ srcObject: unknown; pause(): void }>;

beforeEach(() => {
  elements = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const element = { srcObject: undefined as unknown, play: async () => undefined, pause: vi.fn() };
      elements.push(element);
      return element;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  registrar = new FakeRegistrar('client.vml.voice.tel');
  transport = new SipTransport({
    domain: 'client.vml.voice.tel',
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  transport.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'));
});

afterEach(() => {
  transport.destroy();
  vi.unstubAllGlobals();
});

async function place(event: 'open' | 'ringing'): Promise<SipTransportCall> {
  const call = await transport.connect({ To: 'client:bob' });
  const reached = vi.fn();
  call.on(event, reached);
  await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { interval: 1 });
  return call;
}

async function receive(): Promise<TransportCall> {
  await transport.register();
  const arrived = new Promise<TransportCall>((resolve) => transport.once('incoming', resolve));
  registrar.sendIncomingInvite();
  return arrived;
}

const sent = (method: string): number => registrar.received.filter((message) => message.method === method).length;
const answered = (status: number): number => registrar.received.filter((message) => message.statusCode === status).length;

describe('destroy() with a call up', () => {
  it('sends the BYE of an outgoing one, and closes its media', async () => {
    const call = await place('open');
    const heard = vi.fn();
    call.on('closed', heard);

    transport.destroy();

    expect(sent('BYE')).toBe(1);
    expect(registrar.sdhs[0].closed).toBe(true);
    expect(elements).toHaveLength(1);
    expect(elements[0].srcObject).toBeNull();
    expect(elements[0].pause).toHaveBeenCalled();
    expect(call.listenerCount('closed')).toBe(0);
    expect(heard).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(registrar.activeTransport!.isConnected()).toBe(false), { interval: 1 });
  });

  it('sends the BYE of an incoming one', async () => {
    const call = await receive();
    await call.accept();

    transport.destroy();

    expect(sent('BYE')).toBe(1);
    expect(registrar.sdhs[0].closed).toBe(true);
  });

  it('cancels one that rings at the far side, and closes its microphone', async () => {
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    await place('ringing');

    transport.destroy();

    expect(sent('CANCEL')).toBe(1);
    expect(registrar.sdhs[0].closed).toBe(true);
  });

  it('declines one that rings here', async () => {
    await receive();

    transport.destroy();

    expect(answered(600)).toBe(1);
  });

  it('says nothing to one that was ignored', async () => {
    const call = await receive();
    call.ignore();

    transport.destroy();

    expect(registrar.received.some((message) => (message.statusCode ?? 0) >= 300)).toBe(false);
  });

  it('closes the media when there is no socket to send anything on', async () => {
    await place('open');
    registrar.dropConnection();

    transport.destroy();

    expect(registrar.sdhs[0].closed).toBe(true);
    expect(sent('BYE')).toBe(0);
  });
});

describe('an unregister() that is not answered', () => {
  const token = (identity: string): string => tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, identity);
  const silence = (): void => {
    registrar.script.registerGate = new Promise<void>(() => undefined);
  };
  /** How many REGISTERs were sent with credentials, the un-REGISTERs among them. */
  const authenticated = (): number => registrar.received.filter((message) =>
    message.method === 'REGISTER' && headerOf(message, 'authorization') !== undefined).length;
  const sentOneMore = async (before: number): Promise<void> => {
    await vi.waitFor(() => expect(authenticated()).toBe(before + 1), { interval: 1 });
  };

  it('resolves with destroy()', async () => {
    await transport.register();
    const before = authenticated();
    silence();
    const unregistering = transport.unregister();
    await sentOneMore(before);

    transport.destroy();

    await expect(unregistering).resolves.toBeUndefined();
  });

  it('resolves with the destroy() of a Device, which raises no error', async () => {
    const device = new Device(token('alice'), {
      logLevel: 'silent',
      sip: {
        domain: 'client.vml.voice.tel',
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    const events: string[] = [];
    device.on('unregistered', () => events.push('unregistered'));
    device.on('destroyed', () => events.push('destroyed'));
    device.on('error', () => events.push('error'));
    await device.register();
    const before = authenticated();
    silence();
    const unregistering = device.unregister();
    await sentOneMore(before);

    device.destroy();

    await expect(unregistering).resolves.toBeUndefined();
    expect(events).toEqual(['unregistered', 'destroyed']);
    expect(device.state).toBe('destroyed');
  });

  it('resolves with destroy() while it waits for a refresh', async () => {
    await transport.register();
    const before = authenticated();
    silence();
    // The refresh of sip.js, which nothing in the transport awaits.
    void (transport as unknown as { registerer: { register(): Promise<unknown> } }).registerer.register();
    await sentOneMore(before);
    const unregistering = transport.unregister();
    // Lets it reach the wait for that refresh.
    await new Promise((resolve) => setTimeout(resolve));

    transport.destroy();

    await expect(unregistering).resolves.toBeUndefined();
  });

  it('resolves with a token for another identity', async () => {
    await transport.register();
    const before = authenticated();
    silence();
    const unregistering = transport.unregister();
    await sentOneMore(before);

    transport.updateToken(token('bob'));

    await expect(unregistering).resolves.toBeUndefined();
  });
});
