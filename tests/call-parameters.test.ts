// What an application reads of a call: its parameters, as the platform names
// them on the wire and as the SDK names them to the application.

import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { InvalidStateError } from '../src/errors.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const CALL_SID = 'CA22222222222222222222222222222222';
const devices: Device[] = [];

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

function makeRig() {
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
  return { registrar, device };
}

async function arriving(options: Parameters<FakeRegistrar['sendIncomingInvite']>[0]): Promise<Call> {
  const { registrar, device } = makeRig();
  await device.register();
  const incoming = new Promise<Call>((resolve) => device.on('incoming', resolve));
  registrar.sendIncomingInvite(options);
  return incoming;
}

async function placed(callSid?: string): Promise<Call> {
  const { registrar, device } = makeRig();
  registrar.script.inviteBehavior = { mode: 'answer', ...(callSid ? { callSid, accountSid: 'AC1' } : {}) };
  const call = await device.connect({ params: { To: '+15550001111' } });
  await settled();
  await settled();
  expect(call.status()).toBe('open');
  return call;
}

describe('the parameters of a call in', () => {
  it('are those of the platform\'s INVITE, with the client named as one', async () => {
    const call = await arriving({ from: '+12125550123', to: 'alice', accountSid: 'AC1', callerVerified: true });

    expect(call.parameters).toEqual({
      From: '+12125550123',
      To: 'client:alice',
      CallSid: CALL_SID,
      AccountSid: 'AC1',
      StirStatus: 'TN-Validation-Passed-A',
    });
  });

  it.each([
    ['bob', 'client:bob'],
    ['agent_7', 'client:agent_7'],
    ['+15550001111', '+15550001111'],
    ['2125551234', '2125551234'],
    ['anonymous', 'anonymous'],
  ])('name the caller %s as %s', async (from, party) => {
    expect((await arriving({ from })).parameters.From).toBe(party);
  });

  it.each([
    ['7501', 'client:7501'],
    ['anonymous', 'client:Agent_7'],
  ])('prefer the public client caller over the SIP user %s', async (from, publicFrom) => {
    const call = await arriving({ from, publicFrom });
    expect(call.parameters.From).toBe(publicFrom);
    expect(call.callerInfo).toBeNull();
  });

  it.each(['client:', 'client:bad@domain', '7501'])('ignore an invalid client header %s', async (publicFrom) => {
    const call = await arriving({ from: '+15550001111', publicFrom });
    expect(call.parameters.From).toBe('+15550001111');
  });

  it('name this client as one when its identity is all digits', async () => {
    expect((await arriving({ to: '7501' })).parameters.To).toBe('client:7501');
  });
});

describe('the verification of a caller', () => {
  it.each([
    [true, { isVerified: true }],
    // Attested C: signed by a carrier that does not know the caller.
    [false, { isVerified: false }],
    [undefined, null],
  ])('with full attestation %s is %j', async (callerVerified, info) => {
    const call = await arriving(callerVerified === undefined ? {} : { callerVerified });

    expect(call.callerInfo).toEqual(info);
  });
});

describe('the parameters of a call out', () => {
  it('are what the platform answers with, and not who was called, which the application said', async () => {
    const call = await placed(CALL_SID);

    expect(call.parameters).toEqual({ CallSid: CALL_SID, AccountSid: 'AC1' });
    expect(call.customParameters.get('To')).toBe('+15550001111');
  });

  it('have no CallSid when the platform names none: the SIP Call-ID is not one', async () => {
    const call = await placed();

    expect(call.parameters.CallSid).toBeUndefined();
    expect(() =>
      call.sendMessage({ content: {}, contentType: 'application/json', messageType: 'user-defined-message' }),
    ).toThrow(InvalidStateError);
  });
});
