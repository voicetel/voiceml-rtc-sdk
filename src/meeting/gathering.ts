// The wait for ICE candidates before a description is sent to the media
// service. The service lists its own public addresses and never starts a check
// itself, so the description does not need every candidate: one that is
// reachable from outside is enough, and the browser goes on gathering.

/** How long gathering may take when no candidate reachable from outside appears. */
export const GATHERING_LIMIT_MS = 5_000;

/** A wait for ICE gathering; `cancel` ends it before the candidates or the limit do. */
export interface GatheringWait {
  promise: Promise<void>;
  cancel(): void;
}

/** A server-reflexive or relayed candidate, in an event or as a line of a description. */
const REACHABLE = /^(?:a=)?candidate:.* typ (?:srflx|relay)(?: |\r?$)/m;

/** Resolves on a reachable candidate, at the end of gathering, or at the limit. */
export function waitForIceGathering(pc: RTCPeerConnection): GatheringWait {
  const wait: GatheringWait = { promise: Promise.resolve(), cancel: () => undefined };
  const ready = (): boolean => pc.iceGatheringState === 'complete' || REACHABLE.test(pc.localDescription?.sdp ?? '');
  if (typeof pc.addEventListener !== 'function' || ready()) return wait;
  wait.promise = new Promise<void>((resolve) => {
    const finish = (): void => {
      pc.removeEventListener?.('icegatheringstatechange', check);
      pc.removeEventListener?.('icecandidate', found);
      clearTimeout(timer);
      resolve();
    };
    const check = (): void => {
      if (ready()) finish();
    };
    const found = (event: RTCPeerConnectionIceEvent): void => {
      if (REACHABLE.test(event.candidate?.candidate ?? '')) finish();
    };
    const timer = setTimeout(finish, GATHERING_LIMIT_MS);
    wait.cancel = finish;
    pc.addEventListener('icegatheringstatechange', check);
    pc.addEventListener('icecandidate', found);
  });
  return wait;
}
