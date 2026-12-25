import { describe, expect, it, vi } from 'vitest';
import { Call } from '../src/call';
import type { CallEvents } from '../src/call';
import { ErrorCode, InvalidArgumentError, InvalidStateError, VoiceMLError, voiceMLError } from '../src/errors';
import type { CallDirection, CallMessage, CallSample, CallStatus } from '../src/types';
import { FakeTransportCall, recorder, settled } from './helpers/fake-transport';

const CALL_EVENTS = [
  'accept',
  'audio',
  'cancel',
  'disconnect',
  'error',
  'messageReceived',
  'messageSent',
  'mute',
  'reconnected',
  'reconnecting',
  'reject',
  'ringing',
  'sample',
  'volume',
  'warning',
  'warning-cleared',
] as const satisfies readonly (keyof CallEvents)[];

const INCOMING_PARAMETERS = { From: '+15550001111', CallSid: 'CA11111111111111111111111111111111', To: 'client:alice' };

type Made = {
  call: Call;
  media: FakeTransportCall;
  /** Every event raised, in order. */
  events: string[];
  /** The arguments the index-th raising of an event took. */
  args: (event: string, index?: number) => unknown[];
};

function make(media: FakeTransportCall, direction: CallDirection, status: CallStatus): Made {
  const call = new Call(media, direction, status);
  const { log, sequence, on } = recorder();

  for (const name of CALL_EVENTS) {
    call.on(name, ((...args: unknown[]) => on(name, ...args)) as never);
  }

  return { call, media, events: sequence, args: (event, index = 0) => log[event]?.[index] ?? [] };
}

/** An incoming call as the device hands it to the application. */
function incoming(): Made {
  return make(new FakeTransportCall(INCOMING_PARAMETERS, { FirstName: 'Jane' }), 'INCOMING', 'pending');
}

/** An outgoing call as device.connect() returns it. */
function outgoing(): Made {
  return make(new FakeTransportCall({}, { To: '+15550001234', agent: 'Smith' }), 'OUTGOING', 'connecting');
}

/** An outgoing call the callee is being told about. */
// The helpers below hand over a call already in a status. The events of
// getting there are cleared, so that a test sees what is raised from then
// on.
function ringing(): Made {
  const made = outgoing();
  made.media.ring(false);
  made.events.length = 0;

  return made;
}

/** A call that is answered, with its media established. */
function open(): Made {
  const made = outgoing();
  made.media.answer();
  made.events.length = 0;

  return made;
}

/** An open call whose media connection was lost. */
function reconnecting(): Made {
  const made = open();
  made.media.emit('reconnecting', mediaLost());
  made.events.length = 0;

  return made;
}

/** A call that is over. */
function closed(): Made {
  const made = open();
  made.call.disconnect();
  made.events.length = 0;

  return made;
}

const mediaLost = (): VoiceMLError => voiceMLError(53405);

function sample(codecName: string): CallSample {
  const totals = { bytesReceived: 0, bytesSent: 0, packetsLost: 0, packetsLostFraction: 0, packetsReceived: 0, packetsSent: 0 };

  return {
    timestamp: 1,
    audioInputLevel: 0,
    audioOutputLevel: 0,
    jitter: 0,
    mos: 4.4,
    packetsLost: 0,
    packetsLostFraction: 0,
    packetsReceived: 50,
    packetsSent: 50,
    bytesReceived: 8600,
    bytesSent: 8600,
    rtt: 77,
    codecName,
    totals,
  };
}

function message() {
  return { content: { hello: 'world' }, contentType: 'application/json', messageType: 'user-defined-message' };
}

const codeOf = (args: unknown[]): number => (args[0] as VoiceMLError).code;

describe('a call as it is given', () => {
  it('arrives pending, with the parameters the platform sent and those the application attached', () => {
    const { call } = incoming();

    expect(call.status()).toBe('pending');
    expect(call.direction).toBe('INCOMING');
    expect(call.parameters).toEqual(INCOMING_PARAMETERS);
    expect(call.customParameters.get('FirstName')).toBe('Jane');
    expect(call.codec).toBe('');
    expect(call.callerInfo).toBeNull();
  });

  it('is placed connecting, with the parameters it was given and none from the platform yet', () => {
    const { call } = outgoing();

    expect(call.status()).toBe('connecting');
    expect(call.direction).toBe('OUTGOING');
    expect(call.parameters).toEqual({});
    expect([...call.customParameters]).toEqual([
      ['To', '+15550001234'],
      ['agent', 'Smith'],
    ]);
  });

  it('hands out copies: what the application does with them changes nothing', () => {
    const { call, media } = incoming();
    const parameters = call.parameters;

    parameters.From = 'tampered';
    call.customParameters.set('FirstName', 'tampered');

    expect(media.parameters.From).toBe('+15550001111');
    expect(call.parameters.From).toBe('+15550001111');
    expect(call.customParameters.get('FirstName')).toBe('Jane');
  });

  it('learns the parameters the platform sends later', () => {
    const { call, media } = outgoing();

    media.parameters.CallSid = 'CA22222222222222222222222222222222';

    expect(call.parameters).toEqual({ CallSid: 'CA22222222222222222222222222222222' });
  });

  it('knows its codec once a sample names it', () => {
    const { call, media } = open();

    expect(call.codec).toBe('');

    media.emit('sample', sample('opus'));

    expect(call.codec).toBe('opus');
  });

  it('carries the verification of its caller when the call carries one', () => {
    const { call, media } = incoming();

    media.callerInfo = { isVerified: true };

    expect(call.callerInfo).toEqual({ isVerified: true });
  });

  it.each([
    ['pending', incoming],
    ['connecting', outgoing],
    ['ringing', ringing],
    ['open', open],
    ['reconnecting', reconnecting],
    ['closed', closed],
  ] as const)('is %s when made so', (status, makeCall) => {
    expect(makeCall().call.status()).toBe(status);
  });
});

// The table of a call's life: from each status, what each method does, and
// what each thing the wire can say means. Every row is the documented
// behaviour of the Call.
describe.each([
  ['pending', incoming],
  ['connecting', outgoing],
  ['ringing', ringing],
  ['open', open],
  ['reconnecting', reconnecting],
  ['closed', closed],
] as const)('a call that is %s', (status, makeCall) => {
  // What the status allows, as the table lays it out.
  const canAccept = status === 'pending';
  const canDecline = status === 'pending';
  const canEnd = status === 'connecting' || status === 'ringing' || status === 'open' || status === 'reconnecting';
  const isOver = status === 'closed';
  const isSetUp = status === 'connecting' || status === 'ringing';
  const wasOpened = status === 'open' || status === 'reconnecting' || status === 'closed';
  const stays = (): CallStatus => status;

  it(`accept(): ${canAccept ? 'accepts it, and the status becomes connecting' : 'does nothing'}`, async () => {
    const { call, media, events } = makeCall();

    call.accept();
    await settled();

    expect(media.accepted).toBe(canAccept ? 1 : 0);
    expect(call.status()).toBe(canAccept ? 'connecting' : stays());
    expect(events).toEqual([]);
  });

  it(`reject(): ${canDecline ? 'declines it and raises reject, and nothing else' : 'does nothing'}`, () => {
    const { call, media, events } = makeCall();

    call.reject();

    expect(media.rejected).toBe(canDecline ? 1 : 0);
    expect(call.status()).toBe(canDecline ? 'closed' : stays());
    expect(events).toEqual(canDecline ? ['reject'] : []);
  });

  it(`ignore(): ${canDecline ? 'stops it locally and raises nothing' : 'does nothing'}`, () => {
    const { call, media, events } = makeCall();

    call.ignore();

    expect(media.ignored).toBe(canDecline ? 1 : 0);
    expect(call.status()).toBe(canDecline ? 'closed' : stays());
    expect(events).toEqual([]);
  });

  it(`disconnect(): ${canEnd ? 'ends it and raises disconnect' : 'does nothing: an incoming call not yet answered is declined or ignored, and a closed call is over'}`, () => {
    const { call, media, events } = makeCall();
    // A call that got to its status by being disconnected has had one.
    const before = media.disconnected;

    call.disconnect();

    expect(media.disconnected).toBe(before + (canEnd ? 1 : 0));
    expect(call.status()).toBe(canEnd ? 'closed' : stays());
    expect(events).toEqual(canEnd ? ['disconnect'] : []);
  });

  it(`ringing from the wire: ${isSetUp ? 'the call is ringing, and raises ringing' : 'nothing: the call is past ringing, or has not reached it'}`, () => {
    const { call, media, events } = makeCall();

    media.ring(true);

    expect(call.status()).toBe(isSetUp ? 'ringing' : stays());
    expect(events).toEqual(isSetUp ? ['ringing'] : []);

    // Every notification is raised while the call is being set up.
    media.ring();
    media.ring(true);
    expect(events).toEqual(isSetUp ? ['ringing', 'ringing', 'ringing'] : []);
  });

  it(`answered on the wire: ${isOver || wasOpened ? 'nothing: the call was open already, and accept is raised once' : 'the call is open, and raises accept'}`, () => {
    const { call, media, events } = makeCall();

    media.answer();

    expect(call.status()).toBe(isOver ? 'closed' : 'open');
    expect(events).toEqual(isOver || wasOpened ? [] : ['accept']);
  });

  it(`the caller gives up: ${isOver ? 'nothing' : 'the call is closed and raises cancel, and not disconnect'}`, () => {
    const { call, media, events } = makeCall();

    media.cancel();

    expect(call.status()).toBe('closed');
    expect(events).toEqual(isOver ? [] : ['cancel']);
  });

  it(`the far side hangs up: ${isOver ? 'nothing' : 'the call is closed and raises disconnect, and not cancel'}`, () => {
    const { call, media, events } = makeCall();

    media.hangUp();

    expect(call.status()).toBe('closed');
    expect(events).toEqual(isOver ? [] : ['disconnect']);
  });
});

describe('reject({ statusCode })', () => {
  it.each([486, 603, 503] as const)('declines a pending call with %s', (statusCode) => {
    const { call, media, events } = incoming();

    call.reject({ statusCode });

    expect(media.rejected).toBe(1);
    expect(media.rejectOptions).toEqual({ statusCode });
    expect(call.status()).toBe('closed');
    expect(events).toEqual(['reject']);
  });

  it('a bare reject() is passed on with nothing', () => {
    const { call, media, events } = incoming();

    call.reject();

    expect(media.rejected).toBe(1);
    expect(media.rejectOptions).toBeUndefined();
    expect(events).toEqual(['reject']);
  });

  it('an empty options object is passed on with nothing', () => {
    const { call, media } = incoming();

    call.reject({});

    expect(media.rejected).toBe(1);
    expect(media.rejectOptions).toEqual({});
  });

  it('throws InvalidArgumentError for any other status, before anything is sent', () => {
    const { call, media, events } = incoming();

    expect(() => call.reject({ statusCode: 480 as never })).toThrow(InvalidArgumentError);
    expect(() => call.reject({ statusCode: 200 as never })).toThrow(InvalidArgumentError);

    expect(media.rejected).toBe(0);
    expect(call.status()).toBe('pending');
    expect(events).toEqual([]);
  });

  it('validates the status even when the call is not pending', () => {
    const { call, media } = closed();

    expect(() => call.reject({ statusCode: 480 as never })).toThrow(InvalidArgumentError);
    expect(media.rejected).toBe(0);
  });
});

describe('accept()', () => {
  it('raises accept, with the call, once the media is up', () => {
    const { call, media, events, args } = incoming();

    call.accept();
    media.answer();

    expect(call.status()).toBe('open');
    expect(events).toEqual(['accept']);
    expect(args('accept')).toEqual([call]);
  });

  it('raises accept for an outgoing call once its media is up', () => {
    const { call, media, events, args } = outgoing();

    media.answer();

    expect(call.status()).toBe('open');
    expect(events).toEqual(['accept']);
    expect(args('accept')).toEqual([call]);
  });

  it('raises accept once: not again when the media comes back', () => {
    const { call, media, events } = outgoing();

    media.answer();
    media.emit('reconnecting', mediaLost());
    media.emit('reconnected');

    expect(call.status()).toBe('open');
    expect(events).toEqual(['accept', 'reconnecting', 'reconnected']);
  });

  it('ends the call with the reason when the media cannot be set up', async () => {
    const { call, media, events, args } = incoming();

    media.acceptError = new DOMException('The request is not allowed', 'NotAllowedError');
    call.accept();
    await settled();

    expect(call.status()).toBe('closed');
    expect(events).toEqual(['disconnect', 'error']);
    expect(codeOf(args('error'))).toBe(31401);
    expect(args('disconnect')).toEqual([call]);
  });

  it('ends the call with the reason, as the general error, when it is no error the SDK knows', async () => {
    const { call, media, events, args } = incoming();

    media.acceptError = 'the device vanished';
    call.accept();
    await settled();

    expect(call.status()).toBe('closed');
    expect(events).toEqual(['disconnect', 'error']);
    expect(codeOf(args('error'))).toBe(31000);
  });

  it('is not put off by a failure that arrives after the call was closed anyway', async () => {
    const { call, media, events } = incoming();

    media.acceptError = new Error('late');
    call.accept();
    media.cancel();
    await settled();

    expect(events).toEqual(['cancel']);
    expect(call.status()).toBe('closed');
  });
});

describe('a call that the far side ended with an error', () => {
  it('raises the error, then disconnect', () => {
    const { call, media, events, args } = open();
    const declined = voiceMLError(31002, 'Connection declined');

    media.hangUp(declined);

    expect(call.status()).toBe('closed');
    expect(events).toEqual(['error', 'disconnect']);
    expect(args('error')).toEqual([declined]);
  });
});

describe('reconnection', () => {
  it('goes open, reconnecting, open, raising each change', () => {
    const { call, media, events, args } = open();
    events.length = 0;
    const lost = mediaLost();

    media.emit('reconnecting', lost);

    expect(call.status()).toBe('reconnecting');
    expect(events).toEqual(['reconnecting']);
    expect(args('reconnecting')).toEqual([lost]);

    media.emit('reconnected');

    expect(call.status()).toBe('open');
    expect(events).toEqual(['reconnecting', 'reconnected']);
  });

  it('raises reconnecting for each of what was lost, and is open after the listeners of reconnected', () => {
    const { call, media, events } = reconnecting();
    const seen: string[] = [];
    call.on('reconnected', () => seen.push(call.status()));
    events.length = 0;
    media.emit('reconnecting', mediaLost());
    media.emit('reconnected');

    expect(events).toEqual(['reconnecting', 'reconnected']);
    expect(seen).toEqual(['reconnecting']);
    expect(call.status()).toBe('open');
  });

  it('stays closed when a listener of reconnected ends it', () => {
    const { call, media } = reconnecting();
    call.on('reconnected', () => call.disconnect());
    media.emit('reconnected');

    expect(call.status()).toBe('closed');
  });

  it('raises reconnecting only from open: a call still being set up is not reconnecting', () => {
    const { call, media, events } = outgoing();

    media.emit('reconnecting', mediaLost());

    expect(call.status()).toBe('connecting');
    expect(events).toEqual([]);
  });

  it('raises reconnected only when it was reconnecting', () => {
    const { call, media, events } = open();
    events.length = 0;

    media.emit('reconnected');

    expect(call.status()).toBe('open');
    expect(events).toEqual([]);
  });

  it('can be disconnected while reconnecting', () => {
    const { call, media, events } = reconnecting();

    call.disconnect();

    expect(call.status()).toBe('closed');
    expect(media.disconnected).toBe(1);
    expect(events).toEqual(['disconnect']);
  });
});

describe('a closed call', () => {
  const wire: Array<[string, (media: FakeTransportCall) => void]> = [
    ['cancel', (media) => media.cancel()],
    ['hangup', (media) => media.hangUp()],
    ['hangup with an error', (media) => media.hangUp(voiceMLError(31002))],
    ['error', (media) => media.fail(31005)],
    ['ringing', (media) => media.ring(true)],
    ['answered', (media) => media.answer()],
    ['reconnecting', (media) => media.emit('reconnecting', mediaLost())],
    ['reconnected', (media) => media.emit('reconnected')],
    ['sample', (media) => media.emit('sample', sample('opus'))],
    ['volume', (media) => media.emit('volume', 0.1, 0.2)],
    ['warning', (media) => media.emit('warning', 'low-mos', { name: 'mos', values: [2], samples: [], threshold: { name: 'min', value: 3 } })],
    ['warning cleared', (media) => media.emit('warningCleared', 'low-mos')],
    ['audio', (media) => media.emit('audio', {} as HTMLAudioElement)],
    ['message', (media) => media.emit('messageReceived', { ...message(), voiceEventSid: 'KX1' })],
  ];

  it.each(wire)('raises nothing more when the wire says %s', (_what, say) => {
    const { call, media, events } = closed();

    say(media);

    expect(call.status()).toBe('closed');
    expect(events).toEqual([]);
  });

  it.each([
    ['declined', (): Made => {
      const made = incoming();
      made.call.reject();

      return made;
    }],
    ['ignored', (): Made => {
      const made = incoming();
      made.call.ignore();

      return made;
    }],
    ['cancelled by the caller', (): Made => {
      const made = incoming();
      made.media.cancel();

      return made;
    }],
    ['disconnected here', (): Made => closed()],
    ['hung up on', (): Made => {
      const made = open();
      made.media.hangUp();

      return made;
    }],
  ])('is over, all the same, once it was %s', (_, end) => {
    const { call } = end();

    call.accept();
    call.reject();
    call.ignore();
    call.disconnect();
    call.mute();

    expect(call.status()).toBe('closed');
  });

  it('does not raise disconnect when told to disconnect again', () => {
    const { call, media, events } = closed();

    call.disconnect();

    expect(media.disconnected).toBe(1);
    expect(events).toEqual([]);
  });
});

describe('mute()', () => {
  it('mutes by default, and raises mute with the call', () => {
    const { call, events, args } = open();
    events.length = 0;

    call.mute();

    expect(call.isMuted()).toBe(true);
    expect(events).toEqual(['mute']);
    expect(args('mute')).toEqual([true, call]);
  });

  it('raises mute only when the state changed', () => {
    const { call, events } = open();
    events.length = 0;

    call.mute();
    call.mute(true);
    call.mute(false);
    call.mute(false);
    call.mute(true);

    expect(call.isMuted()).toBe(true);
    expect(events).toEqual(['mute', 'mute', 'mute']);
  });

  it('does nothing on a closed call', () => {
    const { call, media, events } = closed();

    call.mute();

    expect(media.muted).toBe(false);
    expect(events).toEqual([]);
  });
});

describe('sendDigits()', () => {
  it('sends the digits it is given and returns void', async () => {
    const { call, media } = open();

    expect(call.sendDigits('1234w*#')).toBeUndefined();
    await settled();

    expect(media.digits).toEqual(['1234w*#']);
  });

  it('takes an empty string: nothing in it is an illegal digit', async () => {
    const { call, media, events } = open();
    events.length = 0;

    expect(call.sendDigits('')).toBeUndefined();
    await settled();

    expect(media.digits).toEqual(['']);
    expect(events).toEqual([]);
  });

  it.each(['a', '1 2', '12,3', '+', 'wW'])('refuses %j: a digit outside 0-9, *, # and w', (digits) => {
    const { call, media, events } = open();

    expect(() => call.sendDigits(digits)).toThrow(InvalidArgumentError);
    expect(() => call.sendDigits(digits)).toThrow('Illegal character passed into sendDigits');
    expect(media.digits).toEqual([]);
    expect(events).toEqual([]);
  });

  it('reports a tone that could not be sent with error, and returns void', async () => {
    const { call, media, events, args } = open();
    events.length = 0;

    media.sendError = new Error('the tone was dropped');
    expect(call.sendDigits('5')).toBeUndefined();
    await settled();

    expect(events).toEqual(['error']);
    expect(codeOf(args('error'))).toBe(31000);
    expect(media.digits).toEqual([]);
  });

  it('does nothing on a closed call', async () => {
    const { call, media, events } = closed();

    expect(call.sendDigits('5')).toBeUndefined();
    await settled();

    expect(media.digits).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe('sendMessage()', () => {
  it('defaults the media type on the transport only, leaving it absent in the sent event', async () => {
    const { call, media, args } = open();
    const sid = call.sendMessage({ content: {}, messageType: 'user-defined-message' });
    expect(media.messages[0].contentType).toBe('application/json');
    expect(media.messages[0].voiceEventSid).toBe(sid);
    expect(args('messageSent')).toEqual([]);

    await settled();
    expect(args('messageSent')[0]).toStrictEqual({
      content: {}, contentType: undefined, messageType: 'user-defined-message', voiceEventSid: sid,
    });
  });

  it('repeats only the message fields in the sent event', async () => {
    const { call, args } = open();
    const sid = call.sendMessage({ ...message(), extra: 1 } as CallMessage);

    await settled();
    expect(args('messageSent')[0]).toStrictEqual({ ...message(), voiceEventSid: sid });
  });

  it.each(['', 'plain', 'text/', 'text/plain\r\nX-Test: yes', 'text/plain; charset=', 'text/plain; x="a\tb"'])(
    'forwards the content type %j unchecked',
    async (contentType) => {
      const { call, media, args } = open();
      const sid = call.sendMessage({ ...message(), contentType });
      expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
      expect(media.messages).toHaveLength(1);
      expect(media.messages[0].contentType).toBe(contentType);

      await settled();
      expect(args('messageSent')[0]).toEqual(media.messages[0]);
    },
  );

  it('returns the identifier on the wire, and raises messageSent with it after acceptance', async () => {
    const { call, media, events, args } = open();
    events.length = 0;

    const sid = call.sendMessage(message());

    expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
    expect(events).toEqual([]);
    expect(media.messages).toHaveLength(1);

    const sent = media.messages[0];
    expect(sent.voiceEventSid).toBe(sid);
    await settled();

    expect(events).toEqual(['messageSent']);
    expect(sent).toEqual(args('messageSent')[0]);
    expect(sent.content).toEqual({ hello: 'world' });
  });

  it('gives each message an identifier of its own', async () => {
    const { call, media } = open();

    const first = call.sendMessage(message());
    const second = call.sendMessage(message());
    await settled();

    expect(first).not.toBe(second);
    expect(media.messages[0].voiceEventSid).toBe(first);
    expect(media.messages[1].voiceEventSid).toBe(second);
  });

  it.each([{ content: undefined }, { content: null }])('refuses a message whose content is $content', ({ content }) => {
    const { call, media } = open();

    expect(() => call.sendMessage({ ...message(), content })).toThrow(InvalidArgumentError);
    expect(() => call.sendMessage({ ...message(), content })).toThrow('`content` is empty');
    expect(media.messages).toEqual([]);
  });

  it('refuses a message with no message type', () => {
    const { call, media } = open();

    const without = (messageType: unknown): CallMessage => ({ ...message(), messageType }) as CallMessage;

    expect(() => call.sendMessage(without(undefined))).toThrow('`messageType` must be a string.');
    expect(() => call.sendMessage(without(42))).toThrow('`messageType` must be a string.');
    expect(() => call.sendMessage({ ...message(), messageType: '' })).toThrow('`messageType` must be a non-empty string.');
    expect(media.messages).toEqual([]);
  });

  it('refuses a closed call', () => {
    const { call } = closed();

    expect(() => call.sendMessage(message())).toThrow(InvalidStateError);
    expect(() => call.sendMessage(message())).toThrow('Could not send CallMessage; Signaling channel is disconnected');
  });

  it('refuses an outgoing call the platform has not given a CallSid yet', () => {
    const { call } = outgoing();

    expect(() => call.sendMessage(message())).toThrow('Could not send CallMessage; Call has no CallSid');
  });

  it('takes a message once the platform has given the call a CallSid', async () => {
    const { call, media } = outgoing();

    media.parameters.CallSid = 'CA33333333333333333333333333333333';
    const sid = call.sendMessage(message());
    await settled();

    expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
    expect(media.messages).toHaveLength(1);
  });

  it('returns the SID, then reports a message that could not be sent with error and no messageSent', async () => {
    const { call, media, events } = open();
    events.length = 0;

    media.sendError = new Error('the message was refused');
    const sid = call.sendMessage(message());
    expect(sid).toMatch(/^KX[0-9a-f]{32}$/);
    await settled();

    expect(events).toEqual(['error']);
  });

  it('raises messageReceived with the message the application sent', () => {
    const { media, events, args } = open();
    events.length = 0;
    const received = { ...message(), voiceEventSid: 'KX11111111111111111111111111111111' };

    media.emit('messageReceived', received);

    expect(events).toEqual(['messageReceived']);
    expect(args('messageReceived')).toEqual([received]);
  });
});

describe('the media and its quality', () => {
  it('passes a sample on', () => {
    const { media, events, args } = open();
    events.length = 0;

    media.emit('sample', sample('pcmu'));

    expect(events).toEqual(['sample']);
    expect(args('sample')[0]).toMatchObject({ codecName: 'pcmu', mos: 4.4 });
  });

  it('passes the volumes on', () => {
    const { media, events, args } = open();
    events.length = 0;

    media.emit('volume', 0.25, 0.75);

    expect(events).toEqual(['volume']);
    expect(args('volume')).toEqual([0.25, 0.75]);
  });

  it('passes a quality warning on, and its clearing', () => {
    const { media, events, args } = open();
    events.length = 0;
    const data = { name: 'mos', values: [2, 2], samples: [], threshold: { name: 'min' as const, value: 3 } };

    media.emit('warning', 'low-mos', data);
    // As sip-call relays its monitor: the clearing of a quality warning
    // carries null, the second argument the listeners get.
    media.emit('warningCleared', 'low-mos', null);

    expect(events).toEqual(['warning', 'warning-cleared']);
    expect(args('warning')).toEqual(['low-mos', data]);
    expect(args('warning-cleared')).toEqual(['low-mos', null]);
  });

  it('passes the audio element on when it is created', () => {
    const { media, events, args } = open();
    events.length = 0;
    const audio = {} as HTMLAudioElement;

    media.emit('audio', audio);

    expect(events).toEqual(['audio']);
    expect(args('audio')).toEqual([audio]);
  });

  it('passes a failure that does not end the call on as error, and the call stays open', () => {
    const { call, media, events } = open();
    events.length = 0;

    media.fail(31009, 'no transport');

    expect(call.status()).toBe('open');
    expect(events).toEqual(['error']);
  });
});

describe('the streams', () => {
  it('are those of the transport', () => {
    const { call, media } = open();
    const local = { id: 'local' } as unknown as MediaStream;
    const remote = { id: 'remote' } as unknown as MediaStream;

    vi.spyOn(media, 'getLocalStream').mockReturnValue(local);
    vi.spyOn(media, 'getRemoteStream').mockReturnValue(remote);

    expect(call.getLocalStream()).toBe(local);
    expect(call.getRemoteStream()).toBe(remote);
  });

  it('are undefined until there are any', () => {
    expect(open().call.getLocalStream()).toBeUndefined();
    expect(open().call.getRemoteStream()).toBeUndefined();
  });
});

describe('Call.State and Call.CallDirection', () => {
  it('name the statuses and the directions as documented', () => {
    expect(Call.State).toEqual({
      Pending: 'pending',
      Connecting: 'connecting',
      Ringing: 'ringing',
      Open: 'open',
      Reconnecting: 'reconnecting',
      Closed: 'closed',
    });
    expect(Call.CallDirection).toEqual({ Incoming: 'INCOMING', Outgoing: 'OUTGOING' });
  });
});

describe('an error nobody listens for', () => {
  it('is dropped, and no listener of the SDK shows on the call', () => {
    const uncaught = vi.fn();
    vi.stubGlobal('reportError', uncaught);
    try {
      const media = new FakeTransportCall();
      const call = new Call(media, 'OUTGOING', 'open');
      expect(call.listenerCount('error')).toBe(0);
      expect(call.eventNames()).toEqual([]);

      const heard = vi.fn();
      call.on('error', heard);
      media.fail(ErrorCode.UnknownError);
      expect(heard).toHaveBeenCalledOnce();

      call.removeAllListeners();
      media.fail(ErrorCode.UnknownError);
      expect(call.emit('error', voiceMLError(ErrorCode.UnknownError))).toBe(false);
      expect(uncaught).not.toHaveBeenCalled();
      expect(heard).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
