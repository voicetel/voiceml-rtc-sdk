// The reader of an RFC 3842 message summary: the examples of the RFC, a
// body without counts, and the bodies it refuses.

import { describe, expect, it } from 'vitest';
import { parseMessageSummary } from '../../src/voicemail/message-summary.js';

const summary = (...lines: string[]): string => lines.map((line) => `${line}\r\n`).join('');

describe('a message summary', () => {
  it('reads the examples of RFC 3842', () => {
    expect(parseMessageSummary(summary('Messages-Waiting: yes'))).toEqual({ waiting: true });
    expect(parseMessageSummary(summary('Messages-Waiting: yes', 'Message-Account: sip:alice@vmail.example.com', 'Voice-Message: 2/8 (0/2)')))
      .toEqual({ waiting: true, newMessages: 2, oldMessages: 8, newUrgent: 0, oldUrgent: 2 });
    // With the headers of the new messages after it.
    expect(parseMessageSummary(summary(
      'Messages-Waiting: yes',
      'Message-Account: sip:alice@vmail.example.com',
      'Voice-Message: 4/8 (1/2)',
      '',
      'To: <alice@atlanta.example.com>',
      'From: <bob@biloxi.example.com>',
      'Subject: carpool tomorrow?',
      '',
      'To: <alice@example.com>',
      'Subject: HELP! at home ill, present for me please',
      'Priority: urgent',
    ))).toEqual({ waiting: true, newMessages: 4, oldMessages: 8, newUrgent: 1, oldUrgent: 2 });
  });

  it('gives only the counts the notification gives', () => {
    expect(parseMessageSummary('Messages-Waiting: no')).toStrictEqual({ waiting: false });
    expect(parseMessageSummary(summary('Messages-Waiting: yes', 'Voice-Message: 4/8'))).toStrictEqual({ waiting: true, newMessages: 4, oldMessages: 8 });
    expect(parseMessageSummary(summary('Messages-Waiting: no', 'Voice-Message: 0/0 (0/0)')))
      .toStrictEqual({ waiting: false, newMessages: 0, oldMessages: 0, newUrgent: 0, oldUrgent: 0 });
  });

  it('ignores the other message classes, and lines it does not know', () => {
    expect(parseMessageSummary(summary(
      'Messages-Waiting: yes', 'Fax-Message: 2/4', 'Pager-Message: a/b', 'X-Voice-Message: 9/9', 'Voice-Message-Extra: 9/9',
      'Subject: long', '\tVoice-Message: 9/9', 'no line at all', ': 9/9', 'Voice-Message: 7/9 (3/4)',
    ))).toEqual({ waiting: true, newMessages: 7, oldMessages: 9, newUrgent: 3, oldUrgent: 4 });
  });

  it('reads any case, order, line end and spacing', () => {
    for (const end of ['\r\n', '\n', '\r']) {
      expect(parseMessageSummary(['', 'voice-message : 1 / 2 \t( 3 / 4 ) ', 'MESSAGES-WAITING:YES', ''].join(end)))
        .toEqual({ waiting: true, newMessages: 1, oldMessages: 2, newUrgent: 3, oldUrgent: 4 });
    }
  });

  it('reads a count over 2^32 - 1 as that, as the RFC asks', () => {
    expect(parseMessageSummary(summary('Messages-Waiting: yes', `Voice-Message: 4294967296/${'9'.repeat(400)}`)))
      .toEqual({ waiting: true, newMessages: 4_294_967_295, oldMessages: 4_294_967_295 });
  });

  it.each([
    '', '\r\n', 'Voice-Message: 1/2', 'Messages-Waiting:', 'Messages-Waiting: maybe', 'Messages-Waiting: yes/no',
    summary('Messages-Waiting: yes', 'Messages-Waiting: no'),
    ...['', '1', '1/', '/2', 'a/b', '-1/2', '1.0/2', '1/2/3', '1/2 (3)', '1/2 (3/4', '1/2 3/4)', '1/2 (3/4) 5', '١/٢']
      .map((counts) => summary('Messages-Waiting: yes', `Voice-Message: ${counts}`)),
  ])('refuses %j', (body) => {
    expect(() => parseMessageSummary(body)).toThrow(SyntaxError);
  });

  it('takes time in proportion to the length of hostile input', () => {
    const started = performance.now();
    for (const piece of ['1', '1 ', ' ', '1/', '(', '1/2 (', '\t']) {
      const counts = piece.repeat(Math.floor(60_000 / piece.length));
      expect(() => parseMessageSummary(`Messages-Waiting: yes\nVoice-Message: ${counts}x`)).toThrow(SyntaxError);
      expect(() => parseMessageSummary(`Messages-Waiting: yes\nVoice-Message: 1/2${counts}x`)).toThrow(SyntaxError);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
