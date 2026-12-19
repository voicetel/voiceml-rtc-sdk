// An 'only' list that names CN or telephone-event still wants an audio codec:
// an offer with none of its audio codecs is left as it is, never cut down to
// comfort noise and DTMF alone.

import { describe, expect, it } from 'vitest';
import { createCodecModifier } from '../src/sip/codecs.js';
import { SAMPLE_OFFER_SDP } from './helpers/fake-registrar.js';

// The sample offer without G.722.
const NO_G722 = SAMPLE_OFFER_SDP
  .replace('RTP/SAVPF 111 103 9 0', 'RTP/SAVPF 111 103 0')
  .replace('a=rtpmap:9 G722/8000\r\n', '');

describe("the guard for an 'only' list with no codec offered", () => {
  it('holds when the list names telephone-event alone', async () => {
    const result = await createCodecModifier(undefined, ['telephone-event'])({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    expect(result.sdp).toBe(SAMPLE_OFFER_SDP);
  });

  it('holds when the list names CN and a codec the offer lacks', async () => {
    expect(NO_G722).not.toContain('G722');
    const result = await createCodecModifier(undefined, ['cn', 'g722'])({ type: 'offer', sdp: NO_G722 });
    expect(result.sdp).toBe(NO_G722);
  });

  it('still filters when a named audio codec is offered', async () => {
    const result = await createCodecModifier(undefined, ['cn', 'pcmu'])({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    const mLine = (result.sdp ?? '').split('\r\n').find((line) => line.startsWith('m=audio')) ?? '';
    expect(mLine.split(' ').slice(3)).toEqual(expect.arrayContaining(['0', '13', '126']));
    expect(mLine.split(' ')).not.toContain('111');
  });
});
