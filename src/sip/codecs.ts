// Audio codec ordering for WebRTC SDP offers and answers.
//
// The preference order is Opus, PCMU (G.711 u-law), PCMA (G.711 A-law), and
// G.729 where the WebRTC implementation offers it. CN (comfort noise) and
// telephone-event (RFC 4733 DTMF) stay alongside the audio codecs. Codecs the
// browser did not offer are never synthesized into its SDP.

import type { SessionDescriptionHandlerModifier } from 'sip.js' with { 'resolution-mode': 'import' };

export const DEFAULT_CODEC_PREFERENCES: readonly string[] = ['opus', 'pcmu', 'pcma', 'g729'];

const AUXILIARY_CODECS: readonly string[] = ['cn', 'telephone-event'];

const STATIC_PAYLOAD_NAMES: Readonly<Record<string, string>> = {
  '0': 'pcmu',
  '8': 'pcma',
  '13': 'cn',
  '18': 'g729',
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
    const audioIdx = audioSectionOf(lines);
    if (audioIdx === -1) {
      return Promise.resolve(description);
    }

    // Limit codec map and filtering strictly to the audio media section so
    // any non-audio section is left untouched.
    const sectionEnd = sectionEndOf(lines, audioIdx);
    const codecByPayload = codecNamesOf(lines, audioIdx, sectionEnd);
    const ranked = rankedPayloads(lines[audioIdx], codecByPayload, order);

    // If none of the preferred codecs appeared in the SDP, leave the offer
    // untouched rather than emitting an empty m=audio payload list.
    if (ranked.length === 0) {
      return Promise.resolve(description);
    }

    const parts = lines[audioIdx].split(' ');
    parts.splice(3, parts.length - 3, ...ranked);
    lines[audioIdx] = parts.join(' ');

    const kept = new Set(ranked);
    const opusPayloads = new Set(ranked.filter((pt) => codecByPayload[pt] === 'opus'));

    return Promise.resolve({
      ...description,
      sdp: filteredLines(lines, audioIdx, sectionEnd, kept, opusPayloads).join(lineBreak),
    });
  };
}

/** The index of the audio m-line, or -1 when the description has none. */
function audioSectionOf(lines: string[]): number {
  return lines.findIndex((line) => line.startsWith('m=audio '));
}

/** The line just past the end of the audio section. */
function sectionEndOf(lines: string[], audioIdx: number): number {
  for (let i = audioIdx + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('m=')) {
      return i;
    }
  }
  return lines.length;
}

/** Payload type to codec name: the static types plus the section's rtpmap lines. */
function codecNamesOf(lines: string[], audioIdx: number, sectionEnd: number): Record<string, string> {
  const names: Record<string, string> = { ...STATIC_PAYLOAD_NAMES };
  for (let i = audioIdx + 1; i < sectionEnd; i += 1) {
    const match = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(lines[i]);
    if (match) {
      names[match[1]] = match[2].toLowerCase();
    }
  }
  return names;
}

/** The payload types of the audio m-line, in preference order. */
function rankedPayloads(mLine: string, names: Record<string, string>, order: string[]): string[] {
  return mLine
    .split(' ')
    .slice(3)
    .map((payload) => {
      const name = names[payload] ?? '';
      return { payload, name, rank: order.indexOf(name) };
    })
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.payload);
}

/** The section's lines, kept to the ranked payloads, with Opus in-band FEC on. */
function filteredLines(
  lines: string[],
  audioIdx: number,
  sectionEnd: number,
  kept: Set<string>,
  opusPayloads: Set<string>,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i <= audioIdx || i >= sectionEnd) {
      out.push(line);
      continue;
    }

    const attr = /^a=(rtpmap|fmtp|rtcp-fb):(\d+)\b/i.exec(line);
    if (attr && !kept.has(attr[2])) {
      continue;
    }
    if (attr && attr[1].toLowerCase() === 'fmtp' && opusPayloads.has(attr[2])) {
      out.push(
        line.includes('useinbandfec=') ? line.replace(/useinbandfec=[01]/, 'useinbandfec=1') : `${line};useinbandfec=1`,
      );
      continue;
    }

    out.push(line);
  }
  return out;
}
