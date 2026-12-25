// The codec named by a description the far side wrote.

import { describe, expect, it } from 'vitest';
import { extractPrimaryCodec } from '../src/sip/sip-call.js';

const sdp = (payload: string, ...attributes: string[]): string =>
  ['v=0', `m=audio 9 UDP/TLS/RTP/SAVPF ${payload}`, ...attributes, ''].join('\r\n');

describe('the primary codec of a description (#377)', () => {
  it.each([
    ['0 111', undefined, 'pcmu'],
    ['8', undefined, 'pcma'],
    ['18', undefined, 'g729'],
    ['111 0', 'a=rtpmap:111 opus/48000/2', 'opus'],
    ['9', 'a=rtpmap:9 G722/8000', 'g722'],
    ['11', 'a=rtpmap:111 opus/48000/2', undefined],
  ])('of payload %s with %s is %s', (payload, attribute, codec) => {
    expect(extractPrimaryCodec(sdp(payload, ...(attribute ? [attribute] : [])))).toBe(codec);
  });

  it.each(['( 0', '[', '1111', '.*', '\\d+'])('is unknown for the payload token %s', (payload) => {
    expect(extractPrimaryCodec(sdp(payload, 'a=rtpmap:111 opus/48000/2'))).toBeUndefined();
  });

  it('does not run a payload token as a pattern', () => {
    const started = performance.now();
    expect(extractPrimaryCodec(sdp('(a+)+b', `a=rtpmap:${'a'.repeat(60)} x/8000`))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
