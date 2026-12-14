// destroy() of a SipTransport used without a Device: it ends the calls
// itself, and lets go of what they hold.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportCall } from '../src/sip/sip-call.js';
import type { TransportCall } from '../src/transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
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
  const call = transport.connect({ To: 'client:bob' }) as SipTransportCall;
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

    expect(answered(486)).toBe(1);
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
