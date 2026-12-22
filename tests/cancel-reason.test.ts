// A call that rings on several devices is taken back from the ones that did
// not answer. The platform says why in the CANCEL: the caller gave up, or
// another device answered. The application is told, so that a call somebody
// took is not shown as missed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import type { CallCancel } from '../src/index.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];
let logged: string[];

beforeEach(() => {
  vi.useFakeTimers();
  logged = [];
  for (const method of ['debug', 'info', 'log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: string) => {
      logged.push(line);
    });
  }
});

afterEach(() => {
  for (const device of devices.splice(0)) {
    device.destroy();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** A call rings on a registered device; answers the call and what its cancel said. */
async function ring(logLevel: 'silent' | 'info' = 'silent') {
  const registrar = new FakeRegistrar(DOMAIN);
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
    logLevel,
    sip: {
      domain: DOMAIN,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  devices.push(device);
  await device.register();
  const arrived = new Promise<Call>((resolve) => device.once('incoming', resolve));
  registrar.sendIncomingInvite();
  const call = await arrived;
  const cancels: CallCancel[] = [];
  call.on('cancel', (cancel) => cancels.push(cancel));
  return { registrar, call, cancels };
}

describe('a call that is taken back while it rings', () => {
  it('was given up by the caller when the CANCEL names no reason', async () => {
    const { registrar, call, cancels } = await ring();

    registrar.sendIncomingCancel();
    await tick();

    expect(cancels).toEqual([{ answeredElsewhere: false }]);
    expect(call.status()).toBe('closed');
  });

  it.each([
    ['as the platform writes it', ['SIP ;cause=200 ;text="Call completed elsewhere"']],
    ['as RFC 3326 writes it', ['SIP;cause=200;text="Call completed elsewhere"']],
    ['without a text', ['SIP;cause=200']],
    ['in lower case', ['sip;cause=200;text="Call completed elsewhere"']],
    ['after another reason of the same header', ['Q.850;cause=16;text="Terminated", SIP;cause=200;text="Call completed elsewhere"']],
    ['in a second header', ['Q.850;cause=16', 'SIP;cause=200']],
    ['after another parameter', ['SIP;text="Call completed elsewhere";cause=200']],
  ])('was answered on another device when the reason says so, %s', async (_how, reasons) => {
    const { registrar, cancels } = await ring();

    registrar.sendIncomingCancel(reasons);
    await tick();

    expect(cancels).toEqual([{ answeredElsewhere: true }]);
  });

  it.each([
    ['a decline everywhere', ['SIP;cause=600;text="Busy Everywhere"']],
    ['the same number of another protocol', ['Q.850;cause=200']],
    ['a longer number', ['SIP;cause=2000']],
    ['a cause inside the text', ['SIP;cause=487;text="cause=200"']],
  ])('was given up by the caller for %s', async (_what, reasons) => {
    const { registrar, cancels } = await ring();

    registrar.sendIncomingCancel(reasons);
    await tick();

    expect(cancels).toEqual([{ answeredElsewhere: false }]);
  });

  it('is logged for what it was', async () => {
    const first = await ring('info');
    first.registrar.sendIncomingCancel(['SIP;cause=200;text="Call completed elsewhere"']);
    await tick();
    const second = await ring('info');
    second.registrar.sendIncomingCancel();
    await tick();

    expect(logged.filter((line) => /incoming call/.test(line)).map((line) => line.replace(/^.*incoming call \S+: /, ''))).toEqual(
      expect.arrayContaining(['answered on another device', 'cancelled by the caller']),
    );
  });

  it('still reaches a listener that takes no argument', async () => {
    const { registrar, call } = await ring();
    const cancelled = vi.fn(() => undefined);
    call.on('cancel', cancelled);

    registrar.sendIncomingCancel(['SIP;cause=200']);
    await tick();

    expect(cancelled).toHaveBeenCalledTimes(1);
  });
});
