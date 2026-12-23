// A call that rings another client without the application: the address names
// the client, a header asks for it, and anything else is refused beforehand.

import { afterEach, describe, expect, it } from 'vitest';
import { Device, type ConnectOptions } from '../src/device.js';
import { InvalidArgumentError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf, parseSipMessage } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

function makeDevice() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: 'wss://edge.example.com/ws',
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport });
  devices.push(device);
  return { device, registrar };
}

async function inviteOf(options: ConnectOptions) {
  const { device, registrar } = makeDevice();
  registrar.script.inviteBehavior = { mode: 'answer' };
  const call = await device.connect(options);
  await waitForOpen(call);
  const invite = registrar.received.map((each) => (typeof each === 'string' ? parseSipMessage(each) : each)).filter(({ method }) => method === 'INVITE').at(-1);
  return { invite: invite!, call };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
});

describe('a direct call', () => {
  it.each(['client:bob', 'bob', 'Client:bob'])('to %s names the client in its address and asks for it', async (To) => {
    const { invite } = await inviteOf({ params: { To, topic: 'demo' }, direct: true });
    expect(invite.requestUri).toBe(`sip:bob@${DOMAIN}`);
    expect(headerOf(invite, 'X-VoiceML-Direct')).toBe('true');
    expect(headerOf(invite, 'X-VoiceML-Params')).toContain('"topic":"demo"');
  });

  it('is asked for only when the application does', async () => {
    const { invite } = await inviteOf({ params: { To: 'client:bob' } });
    expect(headerOf(invite, 'X-VoiceML-Direct')).toBeUndefined();
  });

  it.each([undefined, '', '+12025550123', 'sip:bob@example.com', 'client:', 'client:a b'])('to %s is refused before anything is sent', async (To) => {
    const { device } = makeDevice();
    await expect(device.connect({ params: To === undefined ? {} : { To }, direct: true })).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('carries a sanitized Calling Name in From without changing the extension identity', async () => {
    const { invite } = await inviteOf({ params: { To: 'client:bob', CallingName: '  Front \t Desk  ' }, direct: true });
    expect(headerOf(invite, 'from')).toMatch(/^"Front Desk" <sip:alice@client\.vml\.voice\.tel>/);
    expect(invite.requestUri).toBe(`sip:bob@${DOMAIN}`);
  });

  it.each([
    ['blank', '', undefined],
    ['one character', 'x', undefined],
    ['hostile and overlong', `  "Front\\ Desk" \r\nInjected: yes ${'é'.repeat(70)}`, `"Front Desk Injected: yes ${'é'.repeat(39)}"`],
  ])('uses the extension fallback or bounded display name for a %s Calling Name', async (_label, CallingName, expectedPrefix) => {
    const { invite } = await inviteOf({ params: { To: 'client:bob', CallingName }, direct: true });
    const from = headerOf(invite, 'from')!;
    if (expectedPrefix === undefined) expect(from).toMatch(/^<sip:alice@client\.vml\.voice\.tel>/);
    else {
      expect(from).toBe(`${expectedPrefix} <sip:alice@${DOMAIN}>;tag=${from.split(';tag=')[1]}`);
      expect(from).toContain('Injected: yes');
      expect([...expectedPrefix.slice(1, -1)]).toHaveLength(64);
    }
    expect(headerOf(invite, 'injected')).toBeUndefined();
    expect(from).toMatch(/sip:alice@client\.vml\.voice\.tel/);
  });

  it('leaves an application call\'s From display name to the application', async () => {
    const { invite } = await inviteOf({ params: { To: 'client:bob', CallingName: 'Front Desk' } });
    expect(headerOf(invite, 'X-VoiceML-Direct')).toBeUndefined();
    expect(headerOf(invite, 'from')).not.toContain('Front Desk');
    expect(headerOf(invite, 'from')).toMatch(/^<sip:alice@client\.vml\.voice\.tel>/);
  });

  it('cannot take over another call', async () => {
    const { device } = makeDevice();
    await expect(device.connect({ params: { To: 'client:bob' }, connectToken: 'x', direct: true })).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});
