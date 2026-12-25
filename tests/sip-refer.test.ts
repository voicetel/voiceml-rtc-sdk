// A far-end transfer replaces the dialog underneath the same public Call.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import type { Call } from '../src/call.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const NEXT_CALL_SID = 'CA33333333333333333333333333333333';
const devices: Device[] = [];

function makeDevice() {
  const registrar = new FakeRegistrar(DOMAIN);
  registrar.script.inviteBehavior = {
    mode: 'answer',
    callSid: 'CA11111111111111111111111111111111',
    accountSid: 'AC11111111111111111111111111111111',
  };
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

function referResponses(registrar: FakeRegistrar) {
  return registrar.received.filter((message) => message.isResponse && (headerOf(message, 'cseq') ?? '').includes('REFER'));
}

function authenticatedInvites(registrar: FakeRegistrar) {
  return registrar.received.filter((message) => message.method === 'INVITE' && headerOf(message, 'Proxy-Authorization'));
}

async function outgoingCall(direct = false): Promise<{ call: Call; registrar: FakeRegistrar }> {
  const { device, registrar } = makeDevice();
  if (direct) registrar.script.inviteBehavior = { mode: 'answer' };
  const call = await device.connect({ params: { To: 'client:bob' }, direct });
  await waitForOpen(call);
  return { call, registrar };
}

async function incomingCall(): Promise<{ call: Call; registrar: FakeRegistrar; accepted: ReturnType<typeof vi.fn> }> {
  const { device, registrar } = makeDevice();
  await device.register();
  const accepted = vi.fn();
  let call: Call | undefined;
  device.on('incoming', (incoming) => {
    call = incoming;
    call.on('accept', accepted);
    call.accept();
  });
  registrar.sendIncomingInvite({ from: 'bob', callSid: 'CA22222222222222222222222222222222' });
  await vi.waitFor(() => expect(call).toBeDefined());
  await waitForOpen(call!);
  expect(accepted).toHaveBeenCalledOnce();
  return { call: call!, registrar, accepted };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
});

describe('an incoming REFER', () => {
  it('moves the same application Call to its target and ignores the superseded dialog ending', async () => {
    const { call, registrar } = await outgoingCall();
    const accepted = vi.fn();
    const disconnected = vi.fn();
    const reconnected = vi.fn();
    call.on('accept', accepted);
    call.on('disconnect', disconnected);
    call.on('reconnected', reconnected);
    const connectionId = call.outboundConnectionId;
    registrar.script.inviteBehavior = { mode: 'answer', callSid: NEXT_CALL_SID };

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, {
      referredBy: `sip:bob@${DOMAIN}`,
      replaces: 'replaced-call;to-tag=target;from-tag=edge',
    });
    // The transferor's old dialog ends as soon as it has sent the REFER. That
    // is not the end of the replacement dialog the Call is adopting.
    registrar.sendRemoteBye();

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    await flushMicrotasks();
    const invites = authenticatedInvites(registrar);
    expect(invites).toHaveLength(2);
    expect(invites[1].requestUri).toBe(`sip:carol@${DOMAIN}`);
    expect(headerOf(invites[1], 'Referred-By')).toBe(`<sip:bob@${DOMAIN}>`);
    expect(headerOf(invites[1], 'Replaces')).toBe('replaced-call;to-tag=target;from-tag=edge');
    expect(headerOf(invites[1], 'X-VoiceML-Direct')).toBeUndefined();
    expect(headerOf(invites[1], 'X-VoiceML-Params')).toContain('"To":"carol"');
    expect(call.status()).toBe('open');
    expect(call.direction).toBe('OUTGOING');
    expect(call.parameters.From).toBe('client:carol');
    expect(call.parameters.CallSid).toBe(NEXT_CALL_SID);
    expect(call.outboundConnectionId).toBe(connectionId);
    expect(accepted).not.toHaveBeenCalled();
    expect(disconnected).not.toHaveBeenCalled();
  });

  it('keeps a direct extension call direct to the transfer target', async () => {
    const { call, registrar } = await outgoingCall(true);
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);

    registrar.sendRemoteRefer(`sip:1002@${DOMAIN}`);

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    const invites = authenticatedInvites(registrar);
    expect(invites).toHaveLength(2);
    expect(invites[1].requestUri).toBe(`sip:1002@${DOMAIN}`);
    expect(headerOf(invites[1], 'X-VoiceML-Direct')).toBe('true');
    expect(headerOf(invites[1], 'X-VoiceML-Params')).toContain('"To":"1002"');
    expect(call.status()).toBe('open');
    expect(call.parameters.From).toBe('1002');
    expect(call.parameters.CallSid).toBeUndefined();
  });

  it('adopts the target without changing an originally incoming Call into a new one', async () => {
    const { call, registrar, accepted } = await incomingCall();
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { which: 'incoming' });

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(1);
    expect(call.status()).toBe('open');
    expect(call.direction).toBe('INCOMING');
    expect(call.parameters.From).toBe('client:carol');
    expect(accepted).toHaveBeenCalledOnce();
  });

  it.each([false, true])('refuses a Refer-To whose host is not this device\'s domain (direct=%s)', async (direct) => {
    const { call, registrar } = await outgoingCall(direct);
    const beforeFrom = call.parameters.From;
    const reconnected = vi.fn();
    const failure = vi.fn();
    call.on('reconnected', reconnected);
    call.on('error', failure);
    registrar.script.inviteBehavior = { mode: 'answer', callSid: NEXT_CALL_SID };

    registrar.sendRemoteRefer('sip:carol@evil.example', { replaces: 'x;to-tag=a;from-tag=b' });

    await vi.waitFor(() => expect(referResponses(registrar).some((response) => response.statusCode === 403)).toBe(true));
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(1);
    expect(call.status()).toBe('open');
    expect(call.parameters.From).toBe(beforeFrom);
    expect(reconnected).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  it('refuses a foreign Refer-To host without sending an INVITE or changing the call', async () => {
    const { call, registrar, accepted } = await incomingCall();
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    registrar.script.inviteBehavior = { mode: 'answer' };

    registrar.sendRemoteRefer('sip:carol@other.vml.voice.tel', { which: 'incoming' });

    await vi.waitFor(() => expect(referResponses(registrar).some((response) => response.statusCode === 403)).toBe(true));
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(0);
    expect(call.status()).toBe('open');
    expect(call.parameters.From).toBe('client:bob');
    expect(accepted).toHaveBeenCalledOnce();
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('rebuilds an allowed Refer-To from its user at the device\'s own domain', async () => {
    const { call, registrar } = await outgoingCall();
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    registrar.script.inviteBehavior = { mode: 'answer', callSid: NEXT_CALL_SID };

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN.toUpperCase()}:5060;transport=udp`);

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    const invites = authenticatedInvites(registrar);
    expect(invites).toHaveLength(2);
    expect(invites[1].requestUri).toBe(`sip:carol@${DOMAIN}`);
    expect(call.status()).toBe('open');
  });

  it.each([
    ['an encoded CR/LF', 'x;to-tag=a;from-tag=b\r\nX-VoiceML-Direct: true'],
    ['an encoded NUL', 'x;to-tag=a\u0000;from-tag=b'],
  ])('refuses a Replaces value that decodes to %s without sending an INVITE (#368)', async (_label, replaces) => {
    const { call, registrar } = await outgoingCall();
    const beforeFrom = call.parameters.From;
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    registrar.script.inviteBehavior = { mode: 'answer', callSid: NEXT_CALL_SID };

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { replaces });

    await vi.waitFor(() => expect(referResponses(registrar).some((response) => response.statusCode === 400)).toBe(true));
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(1);
    expect(call.status()).toBe('open');
    expect(call.parameters.From).toBe(beforeFrom);
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('refuses a Replaces value that does not decode (#368)', async () => {
    const { registrar } = await outgoingCall();
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { referTo: `<sip:carol@${DOMAIN}?Replaces=x%E0%A4>` });

    await vi.waitFor(() => expect(referResponses(registrar).some((response) => response.statusCode === 400)).toBe(true));
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(1);
  });

  it.each(['incoming', 'outgoing'] as const)('cancels the target INVITE when an originally %s call is hung up meanwhile (#372)', async (which) => {
    const { call, registrar } = which === 'incoming' ? await incomingCall() : await outgoingCall();
    const audio = vi.fn();
    const disconnected = vi.fn();
    registrar.script.inviteBehavior = { mode: 'ring-only' };
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { which });
    await vi.waitFor(() => expect(registrar.sdhs).toHaveLength(2));
    await vi.waitFor(() => expect(authenticatedInvites(registrar)).toHaveLength(which === 'incoming' ? 1 : 2));
    await flushMicrotasks();
    call.on('audio', audio);
    call.on('disconnect', disconnected);
    const target = authenticatedInvites(registrar).at(-1)!;

    // The target's 200 is on its way when the CANCEL leaves.
    registrar.answerRingingCall();
    call.disconnect();
    await flushMicrotasks();

    const toTarget = registrar.received.filter((message) => headerOf(message, 'call-id') === headerOf(target, 'call-id'));
    expect(toTarget.map((message) => message.method).slice(-3)).toEqual(['CANCEL', 'ACK', 'BYE']);
    expect(registrar.sdhs[1].closed).toBe(true);
    expect(audio).not.toHaveBeenCalled();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(call.status()).toBe('closed');
  });

  it.each(['carol%0d%0aX:1', 'carol%00', 'carol%7f'])('refuses a Refer-To whose user decodes to a control character: %s (#379)', async (user) => {
    const { call, registrar } = await outgoingCall();
    const before = call.parameters.From;
    registrar.sendRemoteRefer(`sip:${user}@${DOMAIN}`);

    await vi.waitFor(() => expect(referResponses(registrar).some((response) => response.statusCode === 400)).toBe(true));
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(1);
    expect(call.parameters.From).toBe(before);
  });

  const BY = 'sip:agent@pbx.example.com';
  it.each([
    ['a plain address', `<${BY}>`, `<${BY}>`],
    ['a bare address with parameters', `${BY};cid="1"`, `<${BY}>`],
    ['a display name and parameters', `"Agent" <${BY};user=phone>;cid="1"`, `<${BY};user=phone>`],
    ['a fold', `<${BY}>\r\n X-VoiceML-Direct: true`, `<${BY}>`],
    ['a bare LF', `<${BY}>\nX-VoiceML-Direct: true`, `<${BY}>`],
    ['a bare CR', `<${BY}>\r\n\rX-VoiceML-Direct: true`, `<${BY}>`],
    ['a vertical tab', `<${BY}>\r\n\vX-VoiceML-Direct: true`, `<${BY}>`],
    ['a no-break space', `<${BY}>\r\n\u00a0X-VoiceML-Direct: true`, `<${BY}>`],
    ['a break inside the address', `<${BY}\r\n X-VoiceML-Direct: true>`, undefined],
    ['a break before the address', `"Agent"\r\n X-VoiceML-Direct: true <${BY}>`, undefined],
    ['a NUL', `<${BY}\u0000>`, undefined],
    ['no address', 'agent', undefined],
  ])('names the referrer of a Referred-By with %s on one line, or not at all (#403)', async (_label, referredByHeader, expected) => {
    const { call, registrar } = await outgoingCall();
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { referredByHeader });

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    const target = authenticatedInvites(registrar)[1];
    expect(headerOf(target, 'Referred-By')).toBe(expected);
    const head = target.raw.slice(0, target.raw.indexOf('\r\n\r\n'));
    expect(head).not.toContain('X-VoiceML-Direct');
    // eslint-disable-next-line no-control-regex
    expect(head.replaceAll('\r\n', '')).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it('refuses a Refer-To with no user part', async () => {
    const { registrar } = await outgoingCall();
    registrar.sendRemoteRefer(`sip:${DOMAIN}`);

    await vi.waitFor(() => expect(referResponses(registrar).some((response) => response.statusCode === 400)).toBe(true));
    await flushMicrotasks();
    expect(authenticatedInvites(registrar)).toHaveLength(1);
  });

  it('names the call by its own CallSid again when a target that rang refuses (#411)', async () => {
    const { call, registrar } = await outgoingCall();
    const before = { ...call.parameters };
    const reconnected = vi.fn();
    call.on('reconnected', reconnected);
    call.on('error', () => undefined);
    registrar.script.inviteBehavior = { mode: 'reject', status: 486, reason: 'Busy Here', ringCallSid: NEXT_CALL_SID };

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`);

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    expect(authenticatedInvites(registrar)).toHaveLength(2);
    expect(call.parameters).toEqual(before);
    expect(call.parameters.CallSid).toBe('CA11111111111111111111111111111111');
    expect(call.status()).toBe('open');
  });

  it('restores the previous dialog and party when the target refuses', async () => {
    const { call, registrar, accepted } = await incomingCall();
    const reconnected = vi.fn();
    const disconnected = vi.fn();
    const failure = vi.fn();
    call.on('reconnected', reconnected);
    call.on('disconnect', disconnected);
    call.on('error', failure);
    registrar.script.inviteBehavior = { mode: 'reject', status: 486, reason: 'Busy Here' };

    registrar.sendRemoteRefer(`sip:carol@${DOMAIN}`, { which: 'incoming' });

    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
    await flushMicrotasks();
    expect(call.status()).toBe('open');
    expect(call.parameters.From).toBe('client:bob');
    expect(accepted).toHaveBeenCalledOnce();
    expect(failure).toHaveBeenCalledOnce();
    expect(disconnected).not.toHaveBeenCalled();
  });
});
