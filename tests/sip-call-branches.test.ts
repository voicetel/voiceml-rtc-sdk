import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../src/call.js';
import { Device } from '../src/device.js';
import { ErrorCode, VoiceMLError } from '../src/errors.js';
import { SipTransportCall } from '../src/sip/sip-call.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import type { SipTransportOptions } from '../src/sip/sip-transport.js';
import type { CallMessage } from '../src/types.js';
import { FakeRegistrar, headerOf } from './helpers/fake-registrar.js';
import { flushMicrotasks, tokenExpiringAt, waitForOpen } from './helpers/fake-transport.js';

const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = tokenExpiringAt(FUTURE_EXP, 'alice');
const DOMAIN = 'client.vml.voice.tel';
const SERVER = 'wss://edge.voiceml.voicetel.com:8089/ws';

function makeRig(overrides: Partial<SipTransportOptions> = {}) {
  const registrar = new FakeRegistrar(DOMAIN);
  const transport = new SipTransport({
    server: SERVER,
    domain: DOMAIN,
    dtmfPauseMs: 10,
    reconnectMinMs: 100,
    reconnectMaxMs: 400,
    reconnectJitter: false,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
    ...overrides,
  });
  const device = new Device(TOKEN, { transport });
  activeDevices.push(device);
  return { registrar, transport, device };
}

const activeDevices: Device[] = [];

afterEach(() => {
  while (activeDevices.length > 0) {
    activeDevices.pop()!.destroy();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SipTransportCall uncovered branches', () => {
  it('closes an outgoing call with error then disconnect on a 3xx SIP redirect', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = {
      mode: 'reject',
      status: 302,
      reason: 'Moved Temporarily',
      errorCode: ErrorCode.ConnectionDeclined,
    };

    const call = await device.connect({ params: { To: '+18005550123' } });
    const events: string[] = [];
    const errors: VoiceMLError[] = [];
    call.on('error', (err) => {
      events.push('error');
      errors.push(err);
    });
    call.on('disconnect', () => {
      events.push('disconnect');
    });

    await flushMicrotasks();

    expect(events).toEqual(['error', 'disconnect']);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.ConnectionDeclined);
    expect(errors[0].message).toContain('302 Moved Temporarily');
    expect(call.status()).toBe('closed');
  });

  it('reports an error when the SIP INFO DTMF fallback is rejected by the registrar', async () => {
    const { device, registrar } = makeRig();
    registrar.allowRtpDtmf = false;
    registrar.script.infoStatus = 500;

    const call = await device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call);

    const errors: VoiceMLError[] = [];
    call.on('error', (err) => errors.push(err));

    expect(call.sendDigits('5')).toBeUndefined();
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.SignalingConnectionError);
    expect(errors[0].message).toContain('500');
  });

  it('reports an error and omits messageSent when an in-dialog SIP MESSAGE is rejected', async () => {
    const { device, registrar } = makeRig();
    registrar.script.messageStatus = 403;

    const call = await device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call);

    const errors: VoiceMLError[] = [];
    const sent: CallMessage[] = [];
    call.on('error', (err) => errors.push(err));
    call.on('messageSent', (msg) => sent.push(msg));

    const sid = call.sendMessage({
      content: { step: 'blocked' },
      contentType: 'application/json',
      messageType: 'user-defined-message',
    });

    expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(sent).toHaveLength(0);
    expect(errors[0].code).toBe(ErrorCode.Authorization);
  });

  it('rejects an incoming invitation with 600 when disconnected during accept setup', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    let incoming: Call | undefined;
    device.on('incoming', (call) => {
      incoming = call;
    });

    registrar.sendIncomingInvite({ callSid: 'CA44444444444444444444444444444444' });
    await flushMicrotasks();
    expect(incoming?.status()).toBe('pending');

    let disconnected = false;
    incoming!.on('disconnect', () => {
      disconnected = true;
    });

    // accept() transitions Call to connecting while the sip.js Invitation is
    // still Initial/Establishing; disconnecting immediately triggers reject(600).
    incoming!.accept();
    incoming!.disconnect();
    await flushMicrotasks();

    expect(disconnected).toBe(true);
    expect(incoming!.status()).toBe('closed');
    expect(registrar.received.some((m) => m.isResponse && m.statusCode === 600)).toBe(true);
  });

  it('cancels setup cleanly when an outgoing call disconnects before the answer', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = { mode: 'ring-only' };

    // connect() resolves once the initial INVITE has been sent. Cancelling
    // before an answer is a post-setup event, not an early rejection.
    const call = await device.connect({ params: { To: '+18005550123' } });
    const errors: VoiceMLError[] = [];
    call.on('error', (err) => errors.push(err));

    call.disconnect();
    await flushMicrotasks();

    expect(call.status()).toBe('closed');
    expect(errors).toHaveLength(0);
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'CANCEL')).toBe(true);
  });

  it('maps generic media setup errors on incoming accept to MediaConnectionFailed (53405)', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    let incoming: Call | undefined;
    device.on('incoming', (call) => {
      incoming = call;
    });

    registrar.sendIncomingInvite({ callSid: 'CA55555555555555555555555555555555' });
    await flushMicrotasks();

    registrar.sdhOfferError = new Error('ICE gathering failed');
    const events: string[] = [];
    const errors: VoiceMLError[] = [];
    incoming!.on('error', (err) => {
      events.push('error');
      errors.push(err);
    });
    incoming!.on('disconnect', () => {
      events.push('disconnect');
    });

    incoming!.accept();
    await flushMicrotasks();

    expect(events).toEqual(['disconnect', 'error']);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.MediaConnectionFailed);
  });

  // Approved difference (#168, owner decision 2026-12-16):  delivers DTMF
  // and messages during ringback; this SDK refuses both until the dialog is
  // Established. The platform delivers no digits before the answer yet,
  // and sip.js 0.21.2 refuses an in-dialog MESSAGE on an
  // early dialog (SessionDialog.message throws "Dialog not confirmed") and does
  // not retain the early dialog of a plain 180, so neither send can reach the
  // wire while ringing without working around sip.js internals. The refusal is
  // recorded in docs/-differences.md.
  it('keeps digits and messages given while the call rings for the answer', async () => {
    const { device, registrar } = makeRig();
    registrar.script.inviteBehavior = {
      mode: 'ring-only',
      ringCode: 180,
      callSid: 'CA66666666666666666666666666666666',
    };

    const call = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(call.status()).toBe('ringing');
    expect(call.parameters.CallSid).toBe('CA66666666666666666666666666666666');

    const errors: VoiceMLError[] = [];
    const sent: unknown[] = [];
    call.on('error', (err) => errors.push(err));
    call.on('messageSent', (m) => sent.push(m));

    call.sendDigits('1');
    const sid = call.sendMessage({
      content: { early: true },
      contentType: 'application/json',
      messageType: 'user-defined-message',
    });

    expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
    await flushMicrotasks();
    // 's contract: void return, a SID at once, and no error while the
    // call rings — the traffic waits for the answer, nothing is on the wire.
    expect(errors).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(registrar.received.some((m) => !m.isResponse && (m.method === 'INFO' || m.method === 'MESSAGE'))).toBe(
      false,
    );

    registrar.answerRingingCall();
    await flushMicrotasks();
    expect(call.status()).toBe('open');
    expect(registrar.received.some((m) => !m.isResponse && m.method === 'MESSAGE')).toBe(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(errors).toHaveLength(0);
  });

  it.each([false, true])('reports blocked playback and retries only while connected (ended: %s)', async (ended) => {
    const blocked = new DOMException('Gesture required', 'NotAllowedError');
    const play = vi.fn().mockRejectedValueOnce(blocked).mockResolvedValue(undefined);
    const page = Object.assign(new EventTarget(), { createElement: () => ({ play }) });
    vi.stubGlobal('document', page);
    const { device } = makeRig();
    const call = await device.connect({ params: { To: 'client:bob' } });
    const errors: VoiceMLError[] = [];
    call.on('error', (error) => errors.push(error));
    await waitForOpen(call);
    expect(errors).toMatchObject([{ name: 'PlaybackError', originalError: blocked }]);
    if (ended) call.disconnect();
    page.dispatchEvent(new Event('click'));
    page.dispatchEvent(new Event('keydown'));
    expect(play).toHaveBeenCalledTimes(ended ? 1 : 2);
  });

  it('reports an unavailable output device without ending the call', async () => {
    const missing = new DOMException('Unavailable', 'NotFoundError');
    const setSinkId = vi.fn().mockRejectedValue(missing);
    const play = vi.fn();
    vi.stubGlobal('document', Object.assign(new EventTarget(), { createElement: () => ({ play, setSinkId }) }));
    const { device, transport } = makeRig();
    await transport.useOutput('headset');
    const call = await device.connect({ params: { To: 'client:bob' } });
    const errors: VoiceMLError[] = [];
    call.on('error', (error) => errors.push(error));
    await waitForOpen(call);
    expect(setSinkId).toHaveBeenCalledWith('headset');
    expect(errors).toMatchObject([{ name: 'PlaybackError', originalError: missing }]);
    expect(play).toHaveBeenCalledOnce();
  });

  it('creates, emits, and tears down a remote audio element when document is available', async () => {
    const play = vi.fn(() => Promise.resolve());
    const pause = vi.fn();
    const fakeAudio = {
      autoplay: false,
      srcObject: null as MediaStream | null,
      play,
      pause,
    };

    vi.stubGlobal('document', {
      createElement: vi.fn((tag: string) => (tag === 'audio' ? fakeAudio : {})),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visibilityState: 'visible',
    });

    const { device, registrar } = makeRig();
    const call = await device.connect({ params: { To: '+18005550123' } });
    const audioEvents: unknown[] = [];
    call.on('audio', (el) => audioEvents.push(el));

    await waitForOpen(call);

    expect(audioEvents).toEqual([fakeAudio]);
    expect(fakeAudio.autoplay).toBe(true);
    expect(fakeAudio.srcObject).toBe(registrar.sdhs[0].remoteMediaStream);
    expect(play).toHaveBeenCalledTimes(1);

    call.disconnect();
    await flushMicrotasks();

    expect(pause).toHaveBeenCalledTimes(1);
    expect(fakeAudio.srcObject).toBeNull();
  });

  it('ignores late CANCEL, BYE, and MESSAGE on calls already ended locally', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    let incoming: Call | undefined;
    device.on('incoming', (call) => {
      incoming = call;
    });

    registrar.sendIncomingInvite({ callSid: 'CA77777777777777777777777777777777' });
    await flushMicrotasks();

    let cancelled = false;
    incoming!.on('cancel', () => {
      cancelled = true;
    });
    incoming!.ignore();
    registrar.sendIncomingCancel();
    await flushMicrotasks();
    expect(cancelled).toBe(false);

    // Now test late BYE and late MESSAGE after local disconnect on an open call.
    const outgoing = await device.connect({ params: { To: '+18005550123' } });
    await flushMicrotasks();
    expect(outgoing.status()).toBe('open');

    let disconnectCount = 0;
    const lateMessages: CallMessage[] = [];
    outgoing.on('disconnect', () => {
      disconnectCount += 1;
    });
    outgoing.on('messageReceived', (m) => lateMessages.push(m));

    outgoing.disconnect();
    await flushMicrotasks();
    expect(disconnectCount).toBe(1);

    registrar.sendRemoteMessage({ plain: 'late' });
    registrar.sendRemoteBye('outgoing');
    await flushMicrotasks();

    expect(disconnectCount).toBe(1);
    expect(lateMessages).toHaveLength(0);
  });

  it('wraps non-envelope JSON and plain-text incoming SIP MESSAGE bodies cleanly', async () => {
    const { device, registrar } = makeRig();
    const call = await device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call);

    const received: CallMessage[] = [];
    call.on('messageReceived', (m) => received.push(m));

    // Plain JSON object without envelope keys (content/messageType).
    registrar.sendRemoteMessage({ status: 'ok', count: 3 });
    await flushMicrotasks();

    expect(received).toEqual([
      {
        content: { status: 'ok', count: 3 },
        contentType: 'application/json',
        messageType: 'user-defined-message',
        voiceEventSid: undefined,
      },
    ]);

    // Raw non-JSON SIP MESSAGE with X-Voice-Event-Sid header.
    const invite = [...registrar.received].reverse().find((m) => !m.isResponse && m.method === 'INVITE')!;
    const ack = [...registrar.received].reverse().find((m) => !m.isResponse && m.method === 'ACK')!;
    const contactMatch = /<([^>]+)>/.exec(headerOf(invite, 'contact') ?? '');
    const clientContact = contactMatch?.[1] ?? 'sip:alice@client.invalid;transport=ws';
    const rawText = 'hello plain text';
    const rawSipMessage = [
      `MESSAGE ${clientContact} SIP/2.0`,
      `Via: SIP/2.0/WSS ${DOMAIN};branch=z9hG4bKplainmsg1`,
      'Max-Forwards: 70',
      `To: ${headerOf(ack, 'from')}`,
      `From: ${headerOf(ack, 'to')}`,
      `Call-ID: ${headerOf(ack, 'call-id')}`,
      'CSeq: 201 MESSAGE',
      'X-Voice-Event-Sid: KX99999999999999999999999999999999',
      'Content-Type: text/plain',
      `Content-Length: ${Buffer.byteLength(rawText)}`,
      '',
      rawText,
    ].join('\r\n');

    registrar.activeTransport?.onMessage?.(rawSipMessage);
    await flushMicrotasks();

    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({
      content: 'hello plain text',
      contentType: 'text/plain',
      messageType: 'user-defined-message',
      voiceEventSid: 'KX99999999999999999999999999999999',
    });
  });

  it('extracts static and dynamic codec payloads and yields undefined for unmapped entries', async () => {
    const { device, registrar } = makeRig();
    await device.register();

    const incoming: Call[] = [];
    device.on('incoming', (call) => incoming.push(call));

    const pcmaSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=audio 49170 RTP/SAVPF 8 0',
      'c=IN IP4 127.0.0.1',
      '',
    ].join('\r\n');

    const g729Sdp = ['v=0', 'm=audio 49170 RTP/SAVPF 18', ''].join('\r\n');
    const dynamicG729Sdp = ['v=0', 'm=audio 49170 RTP/SAVPF 96', 'a=rtpmap:96 G729/8000', ''].join('\r\n');
    const noAudioSdp = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', ''].join('\r\n');
    const noPayloadSdp = ['v=0', 'm=audio 49170 RTP/SAVPF', ''].join('\r\n');
    const unmappedPtSdp = ['v=0', 'm=audio 49170 RTP/SAVPF 99', ''].join('\r\n');

    registrar.sendIncomingInvite({ sdp: pcmaSdp });
    registrar.sendIncomingInvite({ sdp: g729Sdp });
    registrar.sendIncomingInvite({ sdp: dynamicG729Sdp });
    registrar.sendIncomingInvite({ sdp: noAudioSdp });
    registrar.sendIncomingInvite({ sdp: noPayloadSdp });
    registrar.sendIncomingInvite({ sdp: unmappedPtSdp });
    registrar.sendIncomingInvite({ sdp: '' });
    await flushMicrotasks();

    expect(incoming).toHaveLength(7);
    expect(incoming[0].codec).toBe('pcma');
    expect(incoming[1].codec).toBe('g729');
    expect(incoming[2].codec).toBe('g729');
    expect(incoming[3].codec).toBe('');
    expect(incoming[4].codec).toBe('');
    expect(incoming[5].codec).toBe('');
    expect(incoming[6].codec).toBe('');
  });

  it('guards accept() and reject() when invoked on an outgoing SipTransportCall', async () => {
    const outgoing = SipTransportCall.createOutgoing(
      {},
      {
        codecModifier: (d) => Promise.resolve(d),
        sdhOptions: () => ({}),
        outputDeviceIds: () => [],
        dtmfPauseMs: 10,
      },
    );

    await expect(outgoing.accept()).rejects.toMatchObject({
      code: ErrorCode.UnknownError,
    });
    expect(() => outgoing.reject()).not.toThrow();
  });
});

describe('remote audio routing', () => {
  interface Element {
    paused: boolean;
    srcObject: unknown;
    play: () => Promise<void>;
    pause: () => void;
    setSinkId: (id: string) => Promise<void>;
  }

  /** A document whose created elements the test can read. */
  function stubDocument() {
    const elements: Element[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const el: Element = { paused: false, srcObject: null, play: async () => undefined, pause: () => undefined, setSinkId: async () => undefined };
        elements.push(el);
        return el;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    return elements;
  }

  const makeStream = (id: string): MediaStream => ({
    getAudioTracks: () => [],
    getTracks: () => [],
    getVideoTracks: () => [],
    getTrackById: () => null,
    addTrack: () => undefined,
    removeTrack: () => undefined,
    onaddtrack: null,
    onremovetrack: null,
    id,
    active: true,
  }) as unknown as MediaStream;

  async function openOutgoing(device: Device) {
    const call = await device.connect({ params: { To: '+18005550123' } });
    await waitForOpen(call);
    return call;
  }

  it('does not let a stale processor result replace the raw stream after removal', async () => {
    const { device, transport } = makeRig();
    const elements = stubDocument();
    const pending: Array<(stream: MediaStream) => void> = [];
    transport.remoteStreamProcessor = () => new Promise((resolve) => pending.push(resolve));
    const call = await openOutgoing(device);
    await flushMicrotasks();
    const element = elements[0];
    const raw = element.srcObject;
    expect(raw).not.toBeNull();
    expect(pending).toHaveLength(1);

    // The processor is removed: the raw stream is restored at once.
    transport.remoteStreamProcessor = undefined;
    await transport.rerouteRemote();
    expect(element.srcObject).toBe(raw);

    // The stale processed result arrives afterwards and must not take over.
    pending[0](makeStream('stale'));
    await flushMicrotasks();
    expect(element.srcObject).toBe(raw);

    call.disconnect();
  });

  it('keeps the replacement processor result when the replaced one resolves late', async () => {
    const { device, transport } = makeRig();
    const elements = stubDocument();
    const replaced: Array<(stream: MediaStream) => void> = [];
    transport.remoteStreamProcessor = () => new Promise((resolve) => replaced.push(resolve));
    const call = await openOutgoing(device);
    await flushMicrotasks();
    expect(replaced).toHaveLength(1);

    const current = makeStream('current');
    transport.remoteStreamProcessor = () => Promise.resolve(current);
    await transport.rerouteRemote();
    expect(elements[0].srcObject).toBe(current);

    replaced[0](makeStream('replaced'));
    await flushMicrotasks();
    expect(elements[0].srcObject).toBe(current);

    call.disconnect();
  });

  it('does not play a processor result that arrives after the call ended', async () => {
    const { device, transport } = makeRig();
    const elements = stubDocument();
    const pending: Array<(stream: MediaStream) => void> = [];
    transport.remoteStreamProcessor = () => new Promise((resolve) => pending.push(resolve));
    const call = await openOutgoing(device);
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    const media = (transport as unknown as {
      calls: Set<{ remotePlayback?: MediaStream | undefined }>;
    }).calls.values().next().value!;

    call.disconnect();
    await flushMicrotasks();
    const afterEnd = elements[0].srcObject;
    pending[0](makeStream('late'));
    await flushMicrotasks();
    expect(elements[0].srcObject).toBe(afterEnd);
    // The element is cleared by any disconnect, with or without the route
    // guard. The playback state is what proves the late result did not land.
    expect(media.remotePlayback).toBeUndefined();

    call.disconnect();
  });

  it('keeps the extra outputs on the restored raw stream when a stale result arrives', async () => {
    const { device, transport } = makeRig();
    const elements = stubDocument();
    const pending: Array<(stream: MediaStream) => void> = [];
    transport.remoteStreamProcessor = () => new Promise((resolve) => pending.push(resolve));
    const call = await openOutgoing(device);
    await transport.useOutputs(['speaker', 'speaker2']);
    await flushMicrotasks();
    const raw = elements[0].srcObject;
    expect(raw).not.toBeNull();
    expect(elements[1].srcObject).not.toBeNull();

    transport.remoteStreamProcessor = undefined;
    await transport.rerouteRemote();
    expect(elements[0].srcObject).toBe(raw);
    expect(elements[1].srcObject).toBe(raw);

    pending[0](makeStream('stale'));
    await flushMicrotasks();
    expect(elements[0].srcObject).toBe(raw);
    expect(elements[1].srcObject).toBe(raw);

    call.disconnect();
  });
});
