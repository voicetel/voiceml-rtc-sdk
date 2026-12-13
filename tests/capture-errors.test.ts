// A microphone that cannot be used, through a Device and the SIP transport:
// what the application hears of it, where, and in which order.

import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];

afterEach(() => {
  devices.splice(0).forEach((device) => device.destroy());
});

async function failCall(direction: 'incoming' | 'outgoing', fault: unknown): Promise<string[]> {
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
  registrar.sdhOfferError = fault;

  const heard: string[] = [];
  const watch = (call: Call): void => {
    call.on('error', (error) => heard.push(`call.error ${error.code} ${call.status()} busy:${device.isBusy}`));
    call.on('disconnect', () => heard.push(`call.disconnect ${call.status()}`));
  };
  device.on('error', (error, call) => heard.push(`device.error ${error.code} ${call ? 'with' : 'without'} call`));

  if (direction === 'incoming') {
    device.on('incoming', (call) => {
      watch(call);
      call.accept();
    });
    registrar.sendIncomingInvite();
  } else {
    watch(await device.connect({ params: { To: 'bob' } }));
  }
  await settled();
  await settled();
  expect(device.calls).toEqual([]);

  return heard;
}

describe.each(['incoming', 'outgoing'] as const)('an %s call', (direction) => {
  it.each([
    ['refused', 31401, new DOMException('Permission denied', 'NotAllowedError')],
    ['not found', 31402, new DOMException('Requested device not found', 'NotFoundError')],
  ])('whose microphone is %s disconnects, and then says why (%i), on the call alone', async (_, code, fault) => {
    expect(await failCall(direction, fault)).toEqual([
      'call.disconnect closed',
      `call.error ${code} closed busy:false`,
    ]);
  });

  it('whose media fails otherwise says why on the device and the call, and then disconnects', async () => {
    const heard = await failCall(direction, new DOMException('no such codec', 'InvalidAccessError'));

    expect(heard).toHaveLength(3);
    expect(heard[0]).toMatch(/^device\.error 53\d{3} with call/);
    expect(heard[1]).toMatch(/^call\.error 53\d{3} connecting/);
    expect(heard[2]).toBe('call.disconnect closed');
  });
});
