// What is logged of a call: each state of its SIP session and of its media
// path, and how it ended, so that a customer's console shows what happened.

import type { Invitation, Inviter } from 'sip.js' with { 'resolution-mode': 'import' };
import type { Logger } from '../logger.js';
import type { TransportCall, TransportCallEnd } from '../transport.js';
import { PlaybackError } from './playback.js';

function howEnded(end: TransportCallEnd): string {
  if (end.cause !== 'cancel') {
    return 'ended by the far side';
  }

  return end.answeredElsewhere ? 'answered on another device' : 'cancelled by the caller';
}

/** Logs what happens to a call from its session on. */
export function logCall(log: Logger, call: TransportCall, session: Invitation | Inviter, direction: 'incoming' | 'outgoing'): void {
  const name = (): string => `${direction} call ${call.parameters.CallSid ?? session.request.callId}`;
  const ended = new Set<() => void>();
  let connection: RTCPeerConnection | undefined;

  log.debug(`${name()}: started, SIP Call-ID ${session.request.callId}`);

  const watchIce = (): void => {
    const sdh = session.sessionDescriptionHandler as { peerConnection?: RTCPeerConnection } | undefined;
    const current = sdh?.peerConnection;
    if (!current || current === connection || typeof current.addEventListener !== 'function') {
      return;
    }

    connection = current;
    const onChange = (): void => log.debug(`${name()}: ICE ${current.iceConnectionState}`);
    current.addEventListener('iceconnectionstatechange', onChange);
    ended.add(() => current.removeEventListener('iceconnectionstatechange', onChange));
  };

  const onState = (state: unknown): void => {
    log.debug(`${name()}: SIP session ${String(state)}`);
    watchIce();
    if (String(state) === 'Terminated') {
      session.stateChange.removeListener(onState);
      ended.forEach((end) => end());
    }
  };
  session.stateChange.addListener(onState);

  call.on('ringing', (hasEarlyMedia) => log.debug(`${name()}: ringing${hasEarlyMedia ? ' with early media' : ''}`));
  call.on('open', () => log.info(`${name()}: open, codec ${call.codec ?? 'unknown'}`));
  call.on('error', (error) => {
    const message = `${name()}: ${error.message}`;
    if (error instanceof PlaybackError) log.warn(message);
    else log.error(message);
  });
  call.on('reconnecting', (error) => log.warn(`${name()}: media lost, ${error.message}`));
  call.on('reconnected', () => log.info(`${name()}: media restored`));
  call.on('closed', (end) => {
    if (end.cause === 'hangup' && end.error) {
      log.error(`${name()}: failed, ${end.error.message}`);
    } else {
      log.info(`${name()}: ${howEnded(end)}`);
    }
  });
}
