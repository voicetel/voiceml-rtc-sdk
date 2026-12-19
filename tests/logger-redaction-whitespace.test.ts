// Credential headers are redacted however SIP lays them out: with whitespace
// before the colon, or with a value folded onto the lines that follow.

import { describe, expect, it } from 'vitest';
import { redact } from '../src/logger.js';

const SECRET = 'reconnect-secret-123';

describe('redact()', () => {
  it.each([
    `X-VoiceML-Reconnect : ${SECRET}`,
    `X-VoiceML-Reconnect\t: ${SECRET}`,
    `x-voiceml-bridge-token  :${SECRET}`,
    `Authorization : Digest username="alice", nonce="${SECRET}"`,
    `Proxy-Authorization :Digest nonce="${SECRET}"`,
  ])('takes out %s', (header) => {
    const out = redact(`REGISTER sip:h SIP/2.0\r\nVia: SIP/2.0/WSS h\r\n${header}\r\nContent-Length: 0\r\n\r\n`);
    expect(out).not.toContain(SECRET);
    expect(out).toMatch(/^(?:Proxy-)?Authorization: \[redacted\]|^X-VoiceML-(?:Reconnect|Bridge-Token): \[redacted\]/im);
    expect(out).toContain('Via: SIP/2.0/WSS h');
    expect(out).toContain('Content-Length: 0');
  });

  it.each(['\r\n', '\n'])('takes out a folded value (line break %j)', (eol) => {
    const message = [
      'INVITE sip:bob@h SIP/2.0',
      'Authorization: Digest username="alice",',
      ` nonce="${SECRET}",`,
      `\tresponse2=${SECRET}`,
      'X-VoiceML-Reconnect:',
      `  ${SECRET}`,
      'Content-Length: 0',
      '',
    ].join(eol);
    const out = redact(message);
    expect(out).not.toContain(SECRET);
    expect(out).toContain('Content-Length: 0');
    expect(out.split(eol)).toEqual([
      'INVITE sip:bob@h SIP/2.0',
      'Authorization: [redacted]',
      'X-VoiceML-Reconnect: [redacted]',
      'Content-Length: 0',
      '',
    ]);
  });

  it('keeps the usual form as it was', () => {
    expect(redact(`X-VoiceML-Reconnect: ${SECRET}`)).toBe('X-VoiceML-Reconnect: [redacted]');
  });
});
