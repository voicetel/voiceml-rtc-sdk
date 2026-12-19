// The audio codecs of WebRTC SDP offers and answers.
//
// The preferred ones come first: PCMU (G.711 u-law) and Opus, 's own
// default order, with Opus in-band error correction requested. The others the
// browser has follow in its own order, as with 's SDK, unless an
// application names the only codecs it wants — `['opus', 'pcmu']` puts Opus
// first. CN (comfort noise) and telephone-event (RFC 4733 DTMF) are no choice
// of codec and stay in any case. Codecs the browser did not offer are never
// synthesized into its SDP.

import type { SessionDescriptionHandler, SessionDescriptionHandlerModifier } from 'sip.js' with { 'resolution-mode': 'import' };

export const DEFAULT_CODEC_PREFERENCES: readonly string[] = ['pcmu', 'opus'];

const AUXILIARY_CODECS: readonly string[] = ['cn', 'telephone-event'];

const STATIC_PAYLOAD_NAMES: Readonly<Record<string, string>> = {
  '0': 'pcmu',
  '8': 'pcma',
  '13': 'cn',
  '18': 'g729',
};

// The bounds of Opus's average bitrate, in bits a second (RFC 7587, 6.1).
const MIN_AVERAGE_BITRATE = 6_000;
const MAX_AVERAGE_BITRATE = 510_000;

/**
 * Builds a sip.js SessionDescriptionHandlerModifier that puts the codecs of
 * `preferences` first in the audio m-line (case-insensitive names), leaves out
 * those `only` does not name when it is given, and enables Opus in-band FEC.
 */
export function createCodecModifier(
  preferences: readonly string[] = DEFAULT_CODEC_PREFERENCES,
  only?: readonly string[],
): SessionDescriptionHandlerModifier {
  const order = preferences.map((c) => c.toLowerCase());
  const allowed = only && new Set([...only.map((c) => c.toLowerCase()), ...AUXILIARY_CODECS]);
  // CN and telephone-event are no audio codec, whether 'only' names them or not.
  const wanted = only && new Set(only.map((c) => c.toLowerCase()).filter((c) => !AUXILIARY_CODECS.includes(c)));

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
    const ranked = rankedPayloads(lines[audioIdx], codecByPayload, order, allowed);

    // If none of the codecs wanted appeared in the SDP, leave the offer
    // untouched. Comfort noise and telephone-event payloads are no audio
    // codec: an m-line holding them alone is an offer no peer can play.
    const noneWanted = wanted !== undefined && !ranked.some((payload) => wanted.has(codecByPayload[payload] ?? ''));
    if (ranked.length === 0 || noneWanted) {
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

/**
 * Has a media handler ask for Opus at this average bitrate at most, in bits a
 * second, in every offer and answer it makes, and returns the handler. A value
 * that is no bitrate for Opus changes nothing, as with 's SDK. What the
 * far side asks for is left as it is.
 */
export function limitAverageBitrate(handler: SessionDescriptionHandler, bitrate: unknown): SessionDescriptionHandler {
  if (!Number.isInteger(bitrate) || Number(bitrate) < MIN_AVERAGE_BITRATE || Number(bitrate) > MAX_AVERAGE_BITRATE) {
    return handler;
  }

  const limit: SessionDescriptionHandlerModifier = (description) =>
    Promise.resolve({ ...description, sdp: withOpusParameter(description.sdp ?? '', `maxaveragebitrate=${Number(bitrate)}`) });
  const getDescription = handler.getDescription.bind(handler);
  handler.getDescription = (options, modifiers = []) => getDescription(options, [...modifiers, limit]);
  return handler;
}

/** Adds a parameter to the format of each Opus payload. */
function withOpusParameter(sdp: string, parameter: string): string {
  const payloads = new Set(Array.from(sdp.matchAll(/^a=rtpmap:(\d+) opus\//gim), (match) => match[1]));
  return sdp.replace(/^a=fmtp:(\d+) [^\r\n]*/gm, (line, payload: string) => (payloads.has(payload) ? `${line};${parameter}` : line));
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

/**
 * The payload types of the audio m-line that are allowed, the preferred ones
 * first and in that order, and the others as they were.
 */
function rankedPayloads(
  mLine: string,
  names: Record<string, string>,
  order: string[],
  allowed: ReadonlySet<string> | undefined,
): string[] {
  const rank = (payload: string): number => {
    const index = order.indexOf(names[payload] ?? '');
    return index < 0 ? order.length : index;
  };
  return mLine
    .split(' ')
    .slice(3)
    .filter((payload) => !allowed || allowed.has(names[payload] ?? ''))
    .sort((a, b) => rank(a) - rank(b));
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
