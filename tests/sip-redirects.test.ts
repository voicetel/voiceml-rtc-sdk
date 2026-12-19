import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode, type VoiceMLError } from '../src/errors.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar } from './helpers/fake-registrar.js';
import { tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const TOKEN = tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice');
const devices: Device[] = [];

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    domain: DOMAIN,
    reconnectMinMs: 1,
    reconnectMaxMs: 1,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(TOKEN, { transport, logLevel: 'silent' });
  device.on('error', () => undefined);
  devices.push(device);
  return { registrar, transport, device };
}

async function openCall(device: Device): Promise<Call> {
  const call = await device.connect({ params: { To: '+15550001111' } });
  await waitForOpen(call);
  return call;
}

function redirectInvites(registrar: FakeRegistrar): void {
  const deliver = registrar.handleClientMessage.bind(registrar);
  registrar.handleClientMessage = (raw) => {
    const usual = registrar.script.inviteBehavior;
    if (raw.startsWith('INVITE ')) {
      registrar.script.inviteBehavior = { mode: 'reject', status: 302, reason: 'Moved Temporarily' };
    }
    deliver(raw);
    registrar.script.inviteBehavior = usual;
  };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
  vi.restoreAllMocks();
});

describe('final SIP redirects', () => {
  it('reject unregister() instead of leaving it pending', async () => {
    const { registrar, device } = makeRig();
    await device.register();
    registrar.script.registerReject = { status: 302, reason: 'Moved Temporarily' };

    const unregistering = device.unregister();
    const settled = vi.fn();
    void unregistering.then(settled, settled);

    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    await expect(unregistering).rejects.toMatchObject({ message: expect.stringContaining('302') });
    expect(device.state).toBe('registered');
  });

  it('end a call whose recovery re-INVITE is redirected instead of wedging recovery', async () => {
    const { registrar, device } = makeRig();
    const call = await openCall(device);
    registrar.sdhs[0].fakePeerConnection.setIceConnectionState('connected');

    redirectInvites(registrar);

    const errors: VoiceMLError[] = [];
    const events: string[] = [];
    call.on('error', (error) => {
      errors.push(error);
      events.push('error');
    });
    call.on('disconnect', () => events.push('disconnect'));
    call.on('reconnected', () => events.push('reconnected'));

    registrar.dropConnection();

    await vi.waitFor(() => expect(call.status()).toBe('closed'));
    expect(events).toEqual(['disconnect', 'error']);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.MediaConnectionFailed);
    expect(errors[0].message).toContain('302');
    expect(events).not.toContain('reconnected');
  });

  it('end a call whose ICE-restart re-INVITE is redirected instead of leaving an offer pending', async () => {
    const { registrar, device } = makeRig();
    const call = await openCall(device);
    const ice = registrar.sdhs[0].fakePeerConnection;
    ice.setIceConnectionState('connected');
    redirectInvites(registrar);

    const errors: VoiceMLError[] = [];
    const events: string[] = [];
    call.on('error', (error) => {
      errors.push(error);
      events.push('error');
    });
    call.on('disconnect', () => events.push('disconnect'));

    ice.setIceConnectionState('failed');

    await vi.waitFor(() => expect(call.status()).toBe('closed'));
    expect(events).toEqual(['disconnect', 'error']);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.MediaConnectionFailed);
    expect(errors[0].message).toContain('302');
  });

  it('report a redirected in-dialog MESSAGE without waiting for the unanswered-request deadline', async () => {
    const { registrar, device } = makeRig();
    const call = await openCall(device);
    registrar.script.messageStatus = 302;
    const errors: VoiceMLError[] = [];
    call.on('error', (error) => errors.push(error));

    call.sendMessage({ content: { test: true }, messageType: 'user-defined-message' });

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(ErrorCode.UnknownError);
    expect(errors[0].message).toContain('302');
    expect(call.status()).toBe('open');
  });

  it('report a redirected SIP INFO DTMF fallback without waiting for the unanswered-request deadline', async () => {
    const { registrar, device } = makeRig();
    registrar.allowRtpDtmf = false;
    const call = await openCall(device);
    registrar.script.infoStatus = 302;
    const errors: VoiceMLError[] = [];
    call.on('error', (error) => errors.push(error));

    call.sendDigits('5');

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].code).toBe(ErrorCode.UnknownError);
    expect(errors[0].message).toContain('302');
    expect(call.status()).toBe('open');
  });
});
