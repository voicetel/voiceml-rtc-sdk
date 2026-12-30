// device.messages against the real sip.js stack: what goes on the wire for a
// text, a refusal and a receipt, and what the application is told.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Device } from '../src/device.js';
import { ErrorCode, InvalidArgumentError, InvalidStateError, NotSupportedError } from '../src/errors.js';
import { buildCpim, buildReceipt, parseCpim, parseReceipt } from '../src/messaging/cpim.js';
import { Messages } from '../src/messaging/messages.js';
import type { TextMessage, TextReceipt } from '../src/messaging/messages.js';
import { Logger } from '../src/logger.js';
import type { Transport } from '../src/transport.js';
import { SipTransport } from '../src/sip/sip-transport.js';
import { FakeRegistrar, headerOf, parseSipMessage } from './helpers/fake-registrar.js';
import type { ParsedSipMessage } from './helpers/fake-registrar.js';
import { FakeTransport, tokenExpiringAt } from './helpers/fake-transport.js';

const DOMAIN = 'client.vml.voice.tel';
const BOB = `sip:bob@${DOMAIN}`;
const ALICE = `sip:alice@${DOMAIN}`;
const devices: Device[] = [];

function makeRig() {
  const registrar = new FakeRegistrar(DOMAIN);
  const sent: ParsedSipMessage[] = [];
  const handle = registrar.handleClientMessage.bind(registrar);
  vi.spyOn(registrar, 'handleClientMessage').mockImplementation((raw) => {
    sent.push(parseSipMessage(raw));
    handle(raw);
  });
  const transport = new SipTransport({
    domain: DOMAIN,
    transportConstructor: registrar.transportConstructor(),
    sessionDescriptionHandlerFactory: registrar.sdhFactory(),
  });
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport, logLevel: 'silent' });
  devices.push(device);

  const answersTo = (callId: string): number[] =>
    sent.filter((m) => m.isResponse && headerOf(m, 'call-id') === callId).map((m) => m.statusCode!);
  const text = (id: string, content: string, callId: string, requestReceipts = true): void =>
    registrar.sendText({
      from: BOB,
      callId,
      contentType: 'message/cpim',
      body: buildCpim({ from: BOB, to: ALICE, messageId: id, content, contentType: 'text/plain', requestReceipts }),
    });
  const receipts = () =>
    registrar.texts.flatMap((m) => {
      const receipt = parseReceipt(parseCpim(m.body)?.content ?? '');
      return receipt ? [{ to: m.requestUri, ...receipt }] : [];
    });

  return { registrar, device, answersTo, text, receipts };
}

afterEach(() => {
  for (const device of devices.splice(0)) device.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a text that arrives', () => {
  it('is taken once the handler has it, and only then reported delivered', async () => {
    const { device, answersTo, text, receipts } = makeRig();
    const got: TextMessage[] = [];
    let stored: () => void = () => undefined;
    device.messages.setHandler((message) => {
      got.push(message);
      return new Promise<void>((resolve) => (stored = resolve));
    });
    await device.register();

    text('m1', 'héllo\r\n\r\nsecond paragraph', 'c1');
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ id: 'm1', from: BOB, sender: 'bob', text: 'héllo\r\n\r\nsecond paragraph', media: [], wantsReadReceipt: true });
    expect(got[0].sentAt).toBeInstanceOf(Date);
    expect(answersTo('c1')).toEqual([]);
    expect(receipts()).toEqual([]);

    stored();
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([200]));
    await vi.waitFor(() => expect(receipts()).toEqual([{ to: BOB, messageId: 'm1', status: 'delivered' }]));
  });

  it('stays with the platform when the handler fails, and is given again', async () => {
    const { device, answersTo, text, receipts } = makeRig();
    const handler = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    device.messages.setHandler(handler);
    await device.register();

    text('m1', 'hi', 'c1');
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([480]));
    expect(receipts()).toEqual([]);

    text('m1', 'hi', 'c2');
    await vi.waitFor(() => expect(answersTo('c2')).toEqual([200]));
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('is given to the application once however often it is delivered, with one receipt', async () => {
    const { device, answersTo, text, receipts } = makeRig();
    const handler = vi.fn();
    device.messages.setHandler(handler);
    await device.register();

    text('m1', 'hi', 'c1');
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([200]));
    text('m1', 'hi', 'c2');
    await vi.waitFor(() => expect(answersTo('c2')).toEqual([200]));
    await vi.waitFor(() => expect(receipts()).toHaveLength(1));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('is refused in time when the handler is slow, and taken when it comes again', async () => {
    const { device, answersTo, text } = makeRig();
    let stored: () => void = () => undefined;
    const handler = vi.fn(() => new Promise<void>((resolve) => (stored = resolve)));
    device.messages.setHandler(handler);
    await device.register();
    vi.useFakeTimers();

    text('m1', 'hi', 'c1');
    await vi.advanceTimersByTimeAsync(4100);
    expect(answersTo('c1')).toEqual([480]);

    stored();
    text('m1', 'hi', 'c2');
    await vi.advanceTimersByTimeAsync(10);
    expect(answersTo('c2')).toEqual([200]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('is refused without a handler, and after the handler is removed', async () => {
    const { device, answersTo, text } = makeRig();
    await device.register();
    text('m1', 'hi', 'c1');
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([480]));

    device.messages.setHandler(vi.fn());
    device.messages.setHandler(null);
    text('m1', 'hi', 'c2');
    await vi.waitFor(() => expect(answersTo('c2')).toEqual([480]));
  });

  it('may be bare text, and asks for no receipt then', async () => {
    const { device, registrar, answersTo, receipts } = makeRig();
    const handler = vi.fn();
    device.messages.setHandler(handler);
    await device.register();

    registrar.sendText({ from: BOB, callId: 'c1', contentType: 'text/plain;charset=utf-8', body: 'plain' });
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([200]));
    expect(handler).toHaveBeenCalledWith({ id: '1:c1', from: BOB, sender: 'bob', text: 'plain', media: [], wantsReadReceipt: false });

    registrar.sendText({ from: BOB, callId: 'c3', contentType: 'image/png', body: 'x' });
    await vi.waitFor(() => expect(answersTo('c3')).toEqual([415]));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(receipts()).toEqual([]);
  });

  it.each([
    'sip:a%0d%0aX:%201@host',
    'sip:a%40evil@host',
    'sip:%2B1555%20123@host',
  ])('refuses the malformed sender %s without queuing a receipt', async from => {
    const { device, registrar, answersTo, receipts } = makeRig();
    const handler = vi.fn();
    device.messages.setHandler(handler);
    await device.register();

    const body = buildCpim({
      from: BOB, to: ALICE, messageId: 'bad-address', content: 'hello', contentType: 'text/plain', requestReceipts: true,
    });
    registrar.sendText({ from, callId: 'bad-address', contentType: 'message/cpim', body });

    await vi.waitFor(() => expect(answersTo('bad-address')).toEqual([400]));
    expect(handler).not.toHaveBeenCalled();
    expect(receipts()).toEqual([]);
  });

  it('delivers a text that only starts like an IMDN report', async () => {
    const { device, registrar, answersTo } = makeRig();
    const got: TextMessage[] = [];
    const receipts: TextReceipt[] = [];
    device.messages.setHandler((message) => {
      got.push(message);
    });
    device.messages.on('receipt', (receipt) => receipts.push(receipt));
    await device.register();

    const body = '<imdn xmlns="urn:ietf:params:xml:ns:imdn">not a report</imdn>';
    registrar.sendText({ from: BOB, callId: 'c1', contentType: 'text/plain;charset=utf-8', body });
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([200]));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ text: body, wantsReadReceipt: false });
    expect(receipts).toEqual([]);
  });

  it('has the sender the platform vouches for, whatever its envelope says', async () => {
    const { device, registrar, answersTo } = makeRig();
    const handler = vi.fn();
    device.messages.setHandler(handler);
    await device.register();

    const body = buildCpim({ from: `sip:boss@${DOMAIN}`, to: ALICE, messageId: 'm1', content: 'pay', contentType: 'text/plain' });
    registrar.sendText({ from: BOB, callId: 'c1', contentType: 'message/cpim', body });
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([200]));
    expect(handler.mock.calls[0][0]).toMatchObject({ from: BOB, sender: 'bob' });
  });
});

describe('a text that is sent', () => {
  it('keeps a receipt target on one CPIM header line', () => {
    const body = buildCpim({
      from: BOB,
      to: `sip:bob@${DOMAIN}>\r\nX-Injected: yes`,
      messageId: 'm1',
      content: 'hello',
      contentType: 'text/plain',
    });
    expect(body).not.toContain('\r\nX-Injected:');
  });

  it('goes out authenticated, asking for receipts, and resolves when the platform took it', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    const media = [{ sid: `ME${'0'.repeat(32)}`, type: 'image/jpeg' }];

    const result = await device.messages.send('1001', 'hi', { media });

    expect(result.to).toBe(`sip:1001@${DOMAIN}`);
    expect(registrar.texts).toHaveLength(1);
    expect(registrar.texts[0].requestUri).toBe(result.to);
    expect(headerOf(registrar.texts[0], 'content-type')).toBe('message/cpim');
    expect(parseCpim(registrar.texts[0].body)).toMatchObject({
      messageId: result.id,
      content: 'hi',
      contentType: 'text/plain',
      dispositions: ['positive-delivery', 'display'],
      media,
    });
  });

  it.each([
    ['+1 (631) 555-0104', `sip:+16315550104@${DOMAIN}`],
    ['10-1', `sip:10-1@${DOMAIN}`],
    ['sip:bob@other.example', 'sip:bob@other.example'],
  ])('takes %s as %s', async (to, address) => {
    const { device } = makeRig();
    await device.register();
    expect((await device.messages.send(to, 'hi')).to).toBe(address);
  });

  it.each(['', 'a b', 'bob@x@y', 'bob>\r\nX: 1', 'bob@'])('refuses the address %j', async (to) => {
    const { device, registrar } = makeRig();
    await device.register();
    await expect(device.messages.send(to, 'hi')).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(registrar.texts).toEqual([]);
  });

  it('rejects an empty text, a bad ID, and one before the registration', async () => {
    const { device } = makeRig();
    await expect(device.messages.send('1001', 'hi')).rejects.toBeInstanceOf(InvalidStateError);
    await device.register();
    await expect(device.messages.send('1001', '')).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(device.messages.send('1001', 'hi', { id: 'a\r\nb' })).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('rejects when the platform refuses it', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    registrar.script.textStatus = 404;
    await expect(device.messages.send('1001', 'hi')).rejects.toMatchObject({ code: ErrorCode.NotFound });
  });

  it('rejects when nothing answers, and can be sent again under the same ID', async () => {
    const { device, registrar } = makeRig();
    await device.register();
    registrar.script.textStatus = undefined;
    vi.useFakeTimers();
    const sending = device.messages.send('1001', 'hi', { id: 'mine' });
    const failed = expect(sending).rejects.toMatchObject({ code: ErrorCode.SignalingConnectionError });
    await vi.advanceTimersByTimeAsync(15_100);
    await failed;

    registrar.script.textStatus = 202;
    const again = device.messages.send('1001', 'hi', { id: 'mine' });
    await vi.advanceTimersByTimeAsync(10);
    expect((await again).id).toBe('mine');
  });
});

describe('a device the platform keeps under another domain', () => {
  const REAL = 'acme.vml.voice.tel';

  it('texts from that address, to it by default, authenticated for it', async () => {
    const { device, registrar } = makeRig();
    registrar.script.registeredDomain = REAL;
    await device.register();

    expect((await device.messages.send('1001', 'hi')).to).toBe(`sip:1001@${REAL}`);
    expect(headerOf(registrar.texts[0], 'from')).toContain(`<sip:alice@${REAL}>`);
    expect(registrar.texts[0].body).toContain(`From: <sip:alice@${REAL}>`);
  });

  it('sends the receipt of a text that came before the registration was confirmed, once', async () => {
    const { device, registrar, answersTo, text, receipts } = makeRig();
    const handler = vi.fn();
    device.messages.setHandler(handler);
    registrar.script.registeredDomain = REAL;
    let confirm: () => void = () => undefined;
    registrar.script.registerGate = new Promise<void>((resolve) => (confirm = resolve));
    const registering = device.register();
    await vi.waitFor(() => expect(registrar.activeTransport).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 20));

    text('m1', 'stored', 'c1');
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([200]));
    expect(receipts()).toEqual([]);
    confirm();
    await registering;
    await vi.waitFor(() => expect(receipts()).toEqual([{ to: BOB, messageId: 'm1', status: 'delivered' }]));
    expect(headerOf(registrar.texts[0], 'from')).toContain(REAL);

    text('m1', 'stored', 'c2');
    await vi.waitFor(() => expect(answersTo('c2')).toEqual([200]));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(['no spaces allowed', 'x>;tag=1', 'local'])('ignores the domain %j', async (named) => {
    const { device, registrar } = makeRig();
    registrar.script.registeredDomain = named;
    await device.register();
    expect((await device.messages.send('1001', 'hi')).to).toBe(`sip:1001@${DOMAIN}`);
  });
});

describe('receipts', () => {
  it('tells what became of a text, and is no text itself', async () => {
    const { device, registrar, answersTo } = makeRig();
    const got: TextReceipt[] = [];
    const handler = vi.fn();
    device.messages.setHandler(handler);
    device.messages.on('receipt', (receipt) => got.push(receipt));
    await device.register();

    const wrap = (xml: string) => buildCpim({ from: BOB, to: ALICE, messageId: 'r', content: xml, contentType: 'message/imdn+xml' });
    registrar.sendText({ from: BOB, callId: 'c1', contentType: 'message/cpim', body: wrap(buildReceipt('m1', 'delivered', BOB)) });
    registrar.sendText({ from: BOB, callId: 'c2', contentType: 'text/plain', body: buildReceipt('m1', 'read', BOB) });
    const failure = buildReceipt('m2', 'delivered', BOB).replace('<delivered/>', '<failed/>');
    registrar.sendText({ from: BOB, callId: 'c3', contentType: 'message/cpim', body: wrap(failure) });

    await vi.waitFor(() => expect(answersTo('c3')).toEqual([200]));
    expect(got).toEqual([
      { id: 'm1', from: BOB, status: 'delivered' },
      { id: 'm1', from: BOB, status: 'read' },
      { id: 'm2', from: BOB, status: 'failed' },
    ]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('handles an unterminated message-id without stalling the page', async () => {
    const huge = `<imdn><message-id>${' '.repeat(50_000)}`;

    const start = performance.now();
    expect(parseReceipt(huge)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(250);

    const { device, registrar, answersTo } = makeRig();
    const handler = vi.fn();
    const gotReceipt = vi.fn();
    device.messages.setHandler(handler);
    device.messages.on('receipt', gotReceipt);
    await device.register();

    registrar.sendText({ from: BOB, callId: 'huge-imdn', contentType: 'message/imdn+xml', body: huge });
    registrar.sendText({ from: BOB, callId: 'huge-plain', contentType: 'text/plain', body: huge });
    await vi.waitFor(() => expect(answersTo('huge-imdn')).toEqual([200]));
    await vi.waitFor(() => expect(answersTo('huge-plain')).toEqual([200]));
    expect(gotReceipt).not.toHaveBeenCalled();
  });

  it('reads IMDN headers under the prefix the sender declared', async () => {
    const { device, registrar, answersTo, receipts } = makeRig();
    const got: TextMessage[] = [];
    device.messages.setHandler((message) => {
      got.push(message);
    });
    await device.register();

    const body = [
      `From: <${BOB}>`,
      `To: <${ALICE}>`,
      'DateTime: 2026-12-28T12:00:00.000Z',
      'NS: x <urn:ietf:params:imdn>',
      'x.Message-ID: prefixed-1',
      'x.Disposition-Notification: positive-delivery, display',
      '',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'hello with prefix',
    ].join('\r\n');
    registrar.sendText({ from: BOB, callId: 'prefix-1', contentType: 'message/cpim', body });

    await vi.waitFor(() => expect(answersTo('prefix-1')).toEqual([200]));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ id: 'prefixed-1', from: BOB, text: 'hello with prefix', wantsReadReceipt: true });
    await vi.waitFor(() => expect(receipts()).toEqual([{ to: BOB, messageId: 'prefixed-1', status: 'delivered' }]));
  });

  it('says a text was read when the application does, once, and only if asked', async () => {
    const { device, receipts } = makeRig();
    await device.register();
    device.messages.markRead({ id: 'm1', from: BOB, wantsReadReceipt: true });
    device.messages.markRead({ id: 'm1', from: BOB, wantsReadReceipt: true });
    device.messages.markRead({ id: 'm2', from: BOB, wantsReadReceipt: false });

    await vi.waitFor(() => expect(receipts()).toEqual([{ to: BOB, messageId: 'm1', status: 'read' }]));
  });

  it('waits for a registration when it cannot be sent', async () => {
    const { device, registrar, receipts } = makeRig();
    device.messages.markRead({ id: 'm1', from: BOB, wantsReadReceipt: true });
    registrar.script.textStatus = 503;
    await device.register();
    await vi.waitFor(() => expect(registrar.texts).toHaveLength(1));

    registrar.script.textStatus = 202;
    await device.unregister();
    await device.register();
    await vi.waitFor(() => expect(receipts()).toHaveLength(2));
  });

  it('keeps a receipt for the previous identity until that identity registers', async () => {
    const { device, receipts } = makeRig();
    device.messages.markRead({ id: 'm1', from: BOB, wantsReadReceipt: true });

    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'bob'));
    await device.register();
    expect(receipts()).toEqual([]);

    await device.unregister();
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'));
    await device.register();
    await vi.waitFor(() => expect(receipts()).toEqual([{ to: BOB, messageId: 'm1', status: 'read' }]));
  });

  it('a full queue gives the current identity room over a former one', async () => {
    const { device, receipts } = makeRig();
    // Alice, unregistered: one hundred receipts fill the waiting queue (each
    // attempt to send one is refused locally, so the receipt waits).
    for (let i = 0; i < 100; i += 1) {
      device.messages.markRead({ id: `m${i}`, from: BOB, wantsReadReceipt: true });
    }
    // Bob registers: his registration leaves Alice's receipts alone.
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'bob'));
    await device.register();
    expect(receipts()).toEqual([]);

    // Bob signs out, so his next receipt cannot go out and must wait.
    await device.unregister();
    device.messages.markRead({ id: 'mx', from: BOB, wantsReadReceipt: true });

    // Alice's oldest receipt made room for it. Bob registers again and his
    // receipt goes out.
    await device.register();
    await vi.waitFor(() => expect(receipts()).toEqual([{ to: BOB, messageId: 'mx', status: 'read' }]));

    // Alice registers again: every receipt she still owns goes out, one short
    // of the hundred that waited, and the queue never grew past its cap.
    await device.unregister();
    device.updateToken(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'));
    await device.register();
    await vi.waitFor(() => {
      const sent = receipts().map((receipt) => receipt.messageId);
      expect(sent).toHaveLength(100);
      expect(sent).toContain('mx');
      expect(sent).not.toContain('m0');
    }, { timeout: 10_000 });
  }, 30_000);

  it('holds a read receipt requested in the handler until the text is taken', async () => {
    const { device, answersTo, text, receipts } = makeRig();
    let attempts = 0;
    device.messages.setHandler((message) => {
      attempts += 1;
      device.messages.markRead(message);
      if (attempts === 1) {
        throw new Error('not saved yet');
      }
    });
    await device.register();

    text('m1', 'hi', 'c1');
    await vi.waitFor(() => expect(answersTo('c1')).toEqual([480]));
    expect(receipts()).toEqual([]);

    text('m1', 'hi', 'c2');
    await vi.waitFor(() => expect(answersTo('c2')).toEqual([200]));
    await vi.waitFor(() => expect(receipts()).toEqual([
      { to: BOB, messageId: 'm1', status: 'delivered' },
      { to: BOB, messageId: 'm1', status: 'read' },
    ]));
    expect(receipts().filter((receipt) => receipt.status === 'read')).toHaveLength(1);
  });
});

describe('the waiting receipt queue', () => {
  // Only what Messages reads: its texting seam and the registered listeners.
  function messagesWith(address: string | undefined) {
    const logger = new Logger('messages', 'silent');
    const texting = { address, ready: false, send: vi.fn(async (_to: string, _body: string, _contentType: string) => undefined), receiver: undefined };
    const listeners: Array<() => void> = [];
    const messages = new Messages(
      { texting, on: (event: string, cb: () => void) => { if (event === 'registered') listeners.push(cb); } } as unknown as Transport,
      logger,
    );
    return { messages, logger, texting, fireRegistered: (): void => listeners.forEach((cb) => cb()) };
  }

  it('a registered event with no address leaves the queue intact', async () => {
    const { messages, texting, fireRegistered } = messagesWith('sip:alice@x');
    messages.markRead({ id: 'm1', from: 'sip:bob@x', wantsReadReceipt: true });

    // The address is unavailable when the registration lands: nothing is
    // sent, and nothing is lost.
    texting.address = undefined;
    fireRegistered();
    expect(texting.send).not.toHaveBeenCalled();

    // A later registration of an identity that can be found sends it.
    texting.address = 'sip:alice@x';
    texting.ready = true;
    fireRegistered();
    await vi.waitFor(() => expect(texting.send).toHaveBeenCalledTimes(1));
    expect(texting.send.mock.calls[0]?.[0]).toBe('sip:bob@x');
  });

  it('a drop and a former identity making room are said at debug', () => {
    const { messages, logger, texting } = messagesWith('sip:alice@x');
    const debug = vi.spyOn(logger, 'debug');
    for (let i = 0; i < 100; i += 1) {
      messages.markRead({ id: `m${i}`, from: 'sip:bob@x', wantsReadReceipt: true });
    }

    // One more for the identity that is signed in: the queue is full and
    // nothing of a former identity is there to give way, so it is dropped.
    messages.markRead({ id: 'mx', from: 'sip:bob@x', wantsReadReceipt: true });
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('is dropped'));

    // A receipt of another identity makes the oldest of Alice's give way.
    texting.address = 'sip:carol@x';
    messages.markRead({ id: 'my', from: 'sip:bob@x', wantsReadReceipt: true });
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('made way'));
  });
});

describe('media in a CPIM envelope', () => {
  const sid = `ME${'0'.repeat(32)}`;

  it('drops a media type that is not two RFC tokens', () => {
    const body = buildCpim({
      from: BOB,
      to: ALICE,
      messageId: 'm1',
      content: 'hi',
      contentType: 'text/plain',
      media: [{ sid, type: 'image/svg+xml"onload="alert(1)' }],
    });
    expect(parseCpim(body)?.media).toEqual([]);
  });

  it('normalizes a valid media type to lower case', () => {
    const body = buildCpim({
      from: BOB,
      to: ALICE,
      messageId: 'm1',
      content: 'hi',
      contentType: 'text/plain',
      media: [{ sid, type: 'IMAGE/SVG+XML' }],
    });
    expect(parseCpim(body)?.media).toEqual([{ sid, type: 'image/svg+xml' }]);
  });
});

it('a transport without texts says so', async () => {
  const device = new Device(tokenExpiringAt(Math.floor(Date.now() / 1000) + 3600, 'alice'), { transport: new FakeTransport(), logLevel: 'silent' });
  devices.push(device);
  expect(device.messages.isSupported).toBe(false);
  expect(() => device.messages.setHandler(() => undefined)).toThrow(NotSupportedError);
  expect(() => device.messages.setHandler(null)).not.toThrow();
  await expect(device.messages.send('1001', 'hi')).rejects.toBeInstanceOf(NotSupportedError);
  device.messages.markRead({ id: 'm', from: BOB, wantsReadReceipt: true });
});

it('a handler must be a function', () => {
  const { device } = makeRig();
  expect(() => device.messages.setHandler('x' as never)).toThrow(InvalidArgumentError);
});
