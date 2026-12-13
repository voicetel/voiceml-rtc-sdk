// Audio codec ordering for WebRTC SDP offers and answers.
//
// VoiceML's media relay (rtpengine) negotiates Opus, PCMU (G.711 u-law) and
// PCMA (G.711 A-law). Keeping CN (comfort noise) and telephone-event (RFC
// 4733 DTMF) alongside the preferred audio codecs ensures DTMF works in-band
// over RTP while stripping codecs the platform does not use.

import type { SessionDescriptionHandlerModifier } from 'sip.js' with { 'resolution-mode': 'import' };

export const DEFAULT_CODEC_PREFERENCES: readonly string[] = ['opus', 'pcmu', 'pcma'];

const AUXILIARY_CODECS: readonly string[] = ['cn', 'telephone-event'];

const STATIC_PAYLOAD_NAMES: Readonly<Record<string, string>> = {
  '0': 'pcmu',
  '8': 'pcma',
  '13': 'cn',
};

/**
 * Builds a sip.js SessionDescriptionHandlerModifier that filters and orders
 * the audio m-line according to `preferences` (case-insensitive codec names)
 * and enables Opus in-band FEC when Opus is kept.
 */
export function createCodecModifier(
  preferences: readonly string[] = DEFAULT_CODEC_PREFERENCES,
): SessionDescriptionHandlerModifier {
  const order = [...preferences.map((c) => c.toLowerCase()), ...AUXILIARY_CODECS];

  return (description: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> => {
    const sdp = description.sdp;
    if (!sdp) {
      return Promise.resolve(description);
    }

    const lineBreak = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(lineBreak);
    const audioIdx = lines.findIndex((line) => line.startsWith('m=audio '));
    if (audioIdx === -1) {
      return Promise.resolve(description);
    }

    // Limit codec map and filtering strictly to the audio media section so
    // any non-audio section is left untouched.
    let sectionEnd = lines.length;
    for (let i = audioIdx + 1; i < lines.length; i += 1) {
      if (lines[i].startsWith('m=')) {
        sectionEnd = i;
        break;
      }
    }

    const codecByPayload: Record<string, string> = { ...STATIC_PAYLOAD_NAMES };
    for (let i = audioIdx + 1; i < sectionEnd; i += 1) {
      const match = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(lines[i]);
      if (match) {
        codecByPayload[match[1]] = match[2].toLowerCase();
      }
    }

    const parts = lines[audioIdx].split(' ');
    const payloads = parts.slice(3);
    const ranked = payloads
      .map((payload) => {
        const name = codecByPayload[payload] ?? '';
        return { payload, name, rank: order.indexOf(name) };
      })
      .filter((entry) => entry.rank >= 0)
      .sort((a, b) => a.rank - b.rank)
      .map((entry) => entry.payload);

    // If none of the preferred codecs appeared in the SDP, leave the offer
    // untouched rather than emitting an empty m=audio payload list.
    if (ranked.length === 0) {
      return Promise.resolve(description);
    }

    parts.splice(3, parts.length - 3, ...ranked);
    lines[audioIdx] = parts.join(' ');

    const kept = new Set(ranked);
    const opusPayloads = new Set(ranked.filter((pt) => codecByPayload[pt] === 'opus'));

    const out: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (i > audioIdx && i < sectionEnd) {
        const attr = /^a=(rtpmap|fmtp|rtcp-fb):(\d+)\b/i.exec(line);
        if (attr && !kept.has(attr[2])) {
          continue;
        }
        if (attr && attr[1].toLowerCase() === 'fmtp' && opusPayloads.has(attr[2])) {
          if (line.includes('useinbandfec=')) {
            out.push(line.replace(/useinbandfec=[01]/, 'useinbandfec=1'));
          } else {
            out.push(`${line};useinbandfec=1`);
          }
          continue;
        }
      }
      out.push(line);
    }

    return Promise.resolve({ ...description, sdp: out.join(lineBreak) });
  };
}
