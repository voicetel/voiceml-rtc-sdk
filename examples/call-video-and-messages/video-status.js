// What the page says about camera video, in words.

/**
 * One line for a capability or for the result of a camera control:
 * `supported`, or `unsupported`, `denied` or `failed` with its reason.
 *
 * @param {string} name
 * @param {{ status: string, reason?: string, originalError?: unknown }} result
 */
export function resultLine(name, result) {
  if (result.status === 'supported') return `${name}: supported`;
  const cause = result.originalError?.message;
  return `${name}: ${result.status}. ${result.reason ?? 'No reason was given.'}${cause ? ` (${cause})` : ''}`;
}

/**
 * Whether the far end's picture is arriving. A track stays on the stream
 * when the far end stops its camera, and is muted while nothing arrives.
 *
 * @param {Pick<MediaStream, 'getVideoTracks'> | null | undefined} stream
 */
export function receivesVideo(stream) {
  return (stream?.getVideoTracks() ?? []).some((track) => track.readyState === 'live' && !track.muted);
}
