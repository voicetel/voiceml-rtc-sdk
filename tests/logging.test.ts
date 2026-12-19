import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { encodeConnectToken } from '../src/connect-token.js';
import { Device } from '../src/device.js';
import type { DeviceOptions } from '../src/device.js';
import { Logger, redact } from '../src/logger.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { settled, tokenExpiringAt } from './helpers/fake-transport.js';

const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const devices: Device[] = [];
let lines: string[] = [];

function makeRig(logLevel?: DeviceOptions['logLevel']) {
  const registrar = new FakeRegistrar(DOMAIN);
  const device = new Device(TOKEN, {
    ...(logLevel === undefined ? {} : { logLevel }),
    sip: {
      server: 'wss://edge.example.com/ws',
      domain: DOMAIN,
      reconnectMinMs: 20,
      reconnectJitter: false,
      transportConstructor: registrar.transportConstructor(),
      sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    },
  });
  devices.push(device);
  return { registrar, device };
}

const logged = (...patterns: RegExp[]): void => {
  for (const pattern of patterns) {
    expect(lines.some((line) => pattern.test(line)), `${String(pattern)} in\n${lines.join('\n')}`).toBe(true);
  }
};

beforeEach(() => {
  // Every test starts from the documented default shared level, whatever an
  // earlier test left behind.
  Logger.setLevel('error');
  lines = [];
  for (const method of ['debug', 'log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: string) => {
      lines.push(`${method} ${line}`);
    });
  }
});

afterEach(async () => {
  for (const device of devices.splice(0)) {
    // A device given its own trace/debug level keeps it after the test, and
    // a sip.js non-INVITE transaction's teardown log fires later, from its
    // own timer, whenever the next test is running. Silencing the device
    // first reaches the sip.js logger through the shared threshold, so the
    // late lines never reach a later test's console capture. A device the
    // test itself destroyed is left alone: its state no longer allows it.
    if (device.state !== 'destroyed') device.updateOptions({ logLevel: 'silent' });
    device.destroy();
  }
  Logger.setLevel('error');
  await settled();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Logger', () => {
  it('writes trace only at trace, and follows a change of level in the logs made from it', () => {
    const log = new Logger('Device', 'debug');
    const other = log.named('SipTransport');
    other.trace('one');
    other.debug('two');
    log.setLevel('trace');
    other.trace('three');
    log.setLevel('silent');
    other.error('four');

    expect(lines).toEqual(['debug [SipTransport] two', 'debug [SipTransport] three']);
  });
});

describe('the shared Logger of the package root', () => {
  it('logs through the console at the level it is given, by name or by number', () => {
    Logger.setLevel('debug');
    expect(Logger.getLevel()).toBe(1);
    Logger.trace('hidden');
    Logger.debug('shown');
    Logger.info('noted');
    expect(lines).toEqual(['debug [VoiceML] shown', 'log [VoiceML] noted']);

    Logger.setLevel(4);
    expect(Logger.getLevel()).toBe(4);
    Logger.warn('quiet');
    Logger.error('loud');
    expect(lines).toEqual(['debug [VoiceML] shown', 'log [VoiceML] noted', 'error [VoiceML] loud']);
  });

  it('redacts what it logs', () => {
    Logger.setDefaultLevel('error');
    Logger.error(`refused ${TOKEN}.`);
    expect(lines).toEqual(['error [VoiceML] refused [redacted].']);
  });

  it('carries a device that is given no level of its own', async () => {
    const { device } = makeRig();

    // A change of the shared level reaches a device that is already there.
    Logger.setLevel('debug');
    await device.register();
    logged(/debug .*REGISTER sent/, /debug .*Registered/);

    // An explicit level takes the device out of the following, and the
    // shared level stays where it was.
    device.updateOptions({ logLevel: 'silent' });
    expect(Logger.getLevel()).toBe(1);
    lines = [];
    await device.unregister();
    expect(lines).toEqual([]);
  });

  it('leaves a device of its own level alone', async () => {
    Logger.setLevel('silent');
    const { device } = makeRig('debug');
    await device.register();
    logged(/debug .*Registered/);
  });

  it('names the levels as loglevel numbers them, and enables or disables all', () => {
    expect(Logger.levels).toEqual({ TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, SILENT: 5 });
    Logger.enableAll();
    expect(Logger.getLevel()).toBe(0);
    Logger.disableAll();
    expect(Logger.getLevel()).toBe(5);
  });
});

describe('redact()', () => {
  it.each([
    [`Authorization: Digest username="alice", token="${TOKEN}"\r\nCSeq: 1`, 'Authorization: [redacted]\r\nCSeq: 1'],
    [`proxy-authorization: Digest response="abc"`, 'proxy-authorization: [redacted]'],
    [`x token="abc", response="def", uri="sip:a"`, 'x token="[redacted]", response="[redacted]", uri="sip:a"'],
    [`refused ${TOKEN}.`, 'refused [redacted].'],
    [
      'X-VoiceML-Bridge-Token: eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXY.Y2lwaGVy.dGFn\r\nCSeq: 1',
      'X-VoiceML-Bridge-Token: [redacted]\r\nCSeq: 1',
    ],
    [
      'X-VoiceML-Reconnect: CA' + 'a'.repeat(32) + ':takeover-secret\r\nCSeq: 1',
      'X-VoiceML-Reconnect: [redacted]\r\nCSeq: 1',
    ],
    ['refused eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXY.Y2lwaGVy.dGFn.', 'refused [redacted].'],
    [
      'Contact: <sip:alice@host;transport=ws;pn-provider=fcm;pn-prid=secret_push_token;pn-param=project>',
      'Contact: <sip:alice@host;transport=ws;pn-provider=fcm;pn-prid=<redacted>;pn-param=project>',
    ],
    ['nothing to hide', 'nothing to hide'],
  ])('%j becomes %j', (message, clean) => {
    expect(redact(message)).toBe(clean);
  });
});

describe('what a device logs', () => {
  it('at debug, names each step of a registration, its loss and its return', async () => {
    vi.useFakeTimers();
    const { device, registrar } = makeRig('debug');
    await device.register();
    logged(/Connecting to wss:\/\/edge\.example\.com\/ws/, /Connected/, /REGISTER sent/, /Registered/);

    lines = [];
    registrar.dropConnection('socket reset');
    logged(/warn .*Disconnected: socket reset/, /Reconnecting in 20 ms/);
    await vi.advanceTimersByTimeAsync(20);
    expect(device.state).toBe('registered');
    logged(/Registered/);

    lines = [];
    await device.unregister();
    logged(/Unregistered/);
  });

  it('names a refusal with its SIP status, at the error level', async () => {
    const { device, registrar } = makeRig();
    registrar.script.registerReject = { status: 403, reason: 'Forbidden' };
    await expect(device.register()).rejects.toThrow();

    logged(/error .*REGISTER refused.*SIP 403 Forbidden/);
  });

  it('at debug, names each step of a call out, with its SID and the state of its media path', async () => {
    const { device, registrar } = makeRig('debug');
    const call = await device.connect({ params: { To: '+15550001111' } });
    await settled();
    await settled();
    expect(call.status()).toBe('open');
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');
    registrar.sendRemoteBye('outgoing');
    await settled();

    logged(
      /outgoing call .*started/,
      /outgoing call .*Establishing/,
      /outgoing call CA1{32}: ringing/,
      /outgoing call CA1{32}: open, codec opus/,
      /outgoing call CA1{32}: ICE connected/,
      /outgoing call CA1{32}: ended by the far side/,
      /outgoing call CA1{32}: SIP session Terminated/,
    );
  });

  it('at debug, names each step of a call in', async () => {
    const { device, registrar } = makeRig('debug');
    await device.register();
    const arrived = new Promise<Call>((resolve) => device.on('incoming', resolve));
    registrar.sendIncomingInvite();
    (await arrived).accept();
    await settled();
    await settled();
    registrar.sendIncomingInvite();
    registrar.sendIncomingCancel();
    await settled();

    logged(/incoming call CA2{32}: started/, /incoming call CA2{32}: open/);
  });

  it('logs why a call failed, at the error level', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'reject', status: 486, reason: 'Busy Here' };
    await device.connect();
    await settled();
    await settled();

    logged(/error .*outgoing call .*failed.*SIP 486 Busy Here/);
  });

  it('says nothing by default when nothing fails', async () => {
    const { device } = makeRig();
    await device.register();
    await device.connect();
    await settled();

    expect(lines).toEqual([]);
  });

  it('leaks nothing from a device silenced before its teardown', async () => {
    // A device given its own level keeps it after the test ends, while a
    // sip.js transaction's teardown log fires later, from its own timer,
    // into whatever test is running then. The afterEach silences devices
    // before destroying them; this test pins that: after a trace-level
    // device is silenced and destroyed, no sip.js line may reach a fresh
    // capture, however long the teardown takes to fire.
    const { device } = makeRig('trace');
    await device.register();
    await settled();
    device.updateOptions({ logLevel: 'silent' });
    device.destroy();
    lines = [];
    for (let n = 0; n < 50; n += 1) await settled();

    expect(lines.filter((line) => line.includes('sip.transaction'))).toEqual([]);
  });

  it('has sip.js\'s own log at trace, and never a credential at any level', async () => {
    const { device, registrar } = makeRig('trace');
    await device.register();
    const call = await device.connect({ params: { To: '+15550001111' } });
    await settled();
    await settled();
    call.disconnect();
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 7200, 'alice'));
    await settled();
    registrar.script.registerReject = { status: 403, reason: `token="${TOKEN}" refused` };
    device.updateToken(TOKEN);
    await settled();

    logged(/\[sip\.js\] /);
    const everything = lines.join('\n');
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toMatch(/eyJ/);
    expect(everything).not.toMatch(/response="[0-9a-f]/);
  });

  it('at trace, hides a reconnect credential that rides a request or a response header', async () => {
    const { device, registrar } = makeRig('trace');
    await device.register();
    const callSid = 'CA' + 'b'.repeat(32);
    registrar.script.inviteBehavior = {
      mode: 'answer',
      callSid,
      ringReconnect: 'ringing-secret',
      answerReconnect: 'answered-secret',
    };
    const connectToken = encodeConnectToken({
      parameters: { CallSid: callSid },
      customParameters: new Map(),
      reconnectToken: 'takeover-secret',
    }) as string;
    const call = await device.connect({ connectToken });
    await settled();
    await settled();
    expect(call.status()).toBe('open');
    call.disconnect();
    await settled();

    // The INVITE carried the takeover credential, and the ring and answer
    // each delivered one. Whatever a traced line says, none of the three
    // may appear in it.
    const everything = lines.join('\n');
    expect(everything).not.toContain('takeover-secret');
    expect(everything).not.toContain('ringing-secret');
    expect(everything).not.toContain('answered-secret');
  });
});
