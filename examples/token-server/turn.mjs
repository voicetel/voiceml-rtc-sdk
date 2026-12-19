// Fetches short-lived TURN credentials from Cloudflare Realtime TURN.
//
// VoiceML hosts no TURN server. On a network that blocks UDP, the audio needs
// a relay: Cloudflare's TURN service answers on 3478 and 5349 (turn/turns)
// and on 443 and 80, which most firewalls let through.
//
// One-time setup: create a TURN key in the Cloudflare dashboard (Realtime >
// TURN Server) or with `npx cf realtime turn keys create --name production`.
// It returns a uid (TURN_KEY_ID) and a secret (TURN_KEY_API_TOKEN, starting
// with k1). Both stay on the server: never send them to a browser.
//
// Per user, this calls
//   POST https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
// which answers 201 { iceServers: [...] }: an array ready for
// RTCPeerConnection, and so for the SDK's `iceServers`. The usernames in it
// are opaque: pass them on as they are.

/** The lifetimes Cloudflare accepts for TURN credentials, in seconds. */
export const TURN_TTL = { min: 60, max: 172_800, default: 86_400 };

/**
 * @param {object} options
 * @param {string} options.keyId     The TURN key uid (TURN_KEY_ID).
 * @param {string} options.apiToken  The TURN key secret (TURN_KEY_API_TOKEN).
 * @param {number} [options.ttlSeconds=86400] How long the credentials are valid.
 * @param {typeof fetch} [options.fetch] For tests.
 * @returns {Promise<RTCIceServer[]>}
 */
export async function fetchTurnIceServers({ keyId, apiToken, ttlSeconds = TURN_TTL.default, fetch = globalThis.fetch }) {
  if (!keyId || !apiToken) throw new Error('keyId and apiToken are required');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < TURN_TTL.min || ttlSeconds > TURN_TTL.max) {
    throw new Error(`ttlSeconds must be a whole number from ${TURN_TTL.min} to ${TURN_TTL.max}`);
  }

  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: ttlSeconds }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 201) {
    throw new Error(`Cloudflare TURN answered ${response.status}`);
  }

  const { iceServers } = await response.json();
  if (!Array.isArray(iceServers) || iceServers.length === 0) {
    throw new Error('Cloudflare TURN returned no iceServers');
  }
  return iceServers;
}
