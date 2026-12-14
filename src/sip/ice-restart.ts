// What an ICE restart needs of sip.js's browser media handler to carry audio
// through rtpengine, which answers a restart on the port it already has.
//
// - Outside Firefox, the restart's offer is applied together with its answer.
//   Applied when it is made, Chromium opens new ports and checks them with
//   the far side's old credentials before the far side has seen the offer.
//   That pair works, and is kept when the credentials change, because the
//   address does not. Its checks then go unanswered and ICE disconnects for
//   good. An offer that is not applied names no candidates.
// - Firefox does not keep such a pair, and does need to name its candidates.
//   When the called side restarts, Firefox and rtpengine both take the
//   controlled role, and which of them gives way is chance. Without
//   candidates, half of those calls lost their audio after eleven seconds.
// - Every description names its DTLS association with `a=tls-id` (RFC 8842),
//   which browsers leave out. Without it rtpengine takes an ICE restart for a
//   new association and waits for a handshake the browser never starts.

import type { BodyAndContentType, SessionDescriptionHandler, SessionDescriptionHandlerModifier } from 'sip.js' with { 'resolution-mode': 'import' };

interface BrowserHandler extends SessionDescriptionHandler {
  readonly peerConnection?: RTCPeerConnection | undefined;
}

const SDP = 'application/sdp';

function isFirefox(): boolean {
  return typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent ?? '');
}

function newTlsId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function modify(
  description: RTCSessionDescriptionInit,
  modifiers: SessionDescriptionHandlerModifier[] = [],
): Promise<RTCSessionDescriptionInit> {
  let modified = description;
  for (const modifier of modifiers) {
    modified = await modifier(modified);
  }
  return modified;
}

/** Prepares a sip.js browser media handler for ICE restarts, and returns it. */
export function supportIceRestart(handler: SessionDescriptionHandler): SessionDescriptionHandler {
  const browser: BrowserHandler = handler;
  const getDescription = handler.getDescription.bind(handler);
  const setDescription = handler.setDescription.bind(handler);
  // One connection for each handler, and one association for each connection.
  const tlsId = newTlsId();
  let heldOffer: RTCSessionDescriptionInit | undefined;

  const named = (sdp: string): string => sdp.replace(/^a=setup:\S+\r\n/gm, (line) => `${line}a=tls-id:${tlsId}\r\n`);

  handler.getDescription = async (options, modifiers): Promise<BodyAndContentType> => {
    heldOffer = undefined;
    const { offerOptions } = (options ?? {}) as { offerOptions?: RTCOfferOptions };
    const connection = browser.peerConnection;
    if (offerOptions?.iceRestart && !isFirefox() && connection?.localDescription && connection.signalingState === 'stable') {
      // It names no candidates: the far side learns them from the checks.
      const offer = await modify(await connection.createOffer(offerOptions), modifiers);
      heldOffer = offer;
      return { body: named(offer.sdp ?? ''), contentType: SDP };
    }

    const description = await getDescription(options, modifiers);
    return { ...description, body: named(description.body) };
  };

  handler.setDescription = async (sdp, options, modifiers): Promise<void> => {
    const offer = heldOffer;
    const connection = browser.peerConnection;
    heldOffer = undefined;
    if (!offer || !connection) {
      return setDescription(sdp, options, modifiers);
    }
    const answer = await modify({ type: 'answer', sdp }, modifiers);
    // Both are queued at once, so that no port opens between them.
    await Promise.all([connection.setLocalDescription(offer), connection.setRemoteDescription(answer as RTCSessionDescriptionInit)]);
  };

  // sip.js calls this for an offer that was refused.
  const rollbackDescription = handler.rollbackDescription?.bind(handler);
  handler.rollbackDescription = async (): Promise<void> => {
    if (heldOffer) {
      heldOffer = undefined;
      return;
    }
    await rollbackDescription?.();
  };

  return handler;
}
