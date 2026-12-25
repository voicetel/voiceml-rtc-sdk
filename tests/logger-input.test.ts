import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { Logger, redact } from '../src/logger.js';
import { redactPushToken } from '../src/push/contact-params.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];
let lines: string[] = [];

beforeEach(() => {
  Logger.setLevel('error');
  lines = [];
  for (const method of ['debug', 'log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: string) => {
      lines.push(`${method} ${line}`);
    });
  }
});

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
  Logger.setLevel('error');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('logger input', () => {
  it('logs an Error value on one line without throwing', () => {
    expect(() => Logger.error(new Error('x'))).not.toThrow();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('x');
    expect(lines[0]).not.toContain('\n');
  });

  it('coerces non-string values and redacts their text', () => {
    expect(redact(42)).toBe('42');
    expect(redactPushToken(42)).toBe('42');
    expect(redact(new Error('secret'))).toContain('secret');
    expect(() => redact(Object.create(null) as object)).not.toThrow();
    Logger.error('value', 42, new Error('detail'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('value 42');
    expect(lines[0]).toContain('detail');
  });

  it.each(['\r\n', '\r', '\n'])('writes a message with %j as one line', (eol) => {
    Logger.error(`first${eol}second${eol}third`);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
    expect(lines[0]).toContain('first');
    expect(lines[0]).toContain('second');
    expect(lines[0]).toContain('third');
  });

  it('refuses a folded CallSid header instead of putting it in parameters', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
      sip: {
        domain: DOMAIN,
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    devices.push(device);
    await device.register();
    const incoming = new Promise<Call>((resolve) => device.on('incoming', resolve));
    registrar.sendIncomingInvite({
      callSid: 'CA11111111111111111111111111111111\r\n [SipTransport] FORGED-1 forged by the far end',
      accountSid: 'AC11111111111111111111111111111111\r\n X-Injected: yes',
    });
    const call = await incoming;

    expect(call.parameters.CallSid).toBeUndefined();
    expect(call.parameters.AccountSid).toBeUndefined();
  });

  it('refuses CallSid and AccountSid headers of the wrong shape', async () => {
    const registrar = new FakeRegistrar(DOMAIN);
    const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), {
      sip: {
        domain: DOMAIN,
        transportConstructor: registrar.transportConstructor(),
        sessionDescriptionHandlerFactory: registrar.sdhFactory(),
      },
    });
    devices.push(device);
    await device.register();
    const incoming = new Promise<Call>((resolve) => device.on('incoming', resolve));
    registrar.sendIncomingInvite({ callSid: 'not-a-call-sid', accountSid: 'not-an-account-sid' });
    const call = await incoming;

    expect(call.parameters.CallSid).toBeUndefined();
    expect(call.parameters.AccountSid).toBeUndefined();
  });
});
