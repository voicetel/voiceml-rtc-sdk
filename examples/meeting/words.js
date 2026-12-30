// What the page says: every state, error and result of a meeting in words.
// Names and messages come from other people, so the page writes all of this
// with textContent.

const STATES = {
  idle: 'Not in a meeting',
  connecting: 'Joining the meeting…',
  connected: 'In the meeting',
  reconnecting: 'The connection to the meeting was lost. Reconnecting…',
  closed: 'The meeting is closed',
};

const ERRORS = {
  unauthorized: 'The participant token was not accepted. Get a new one from the join page',
  removed: 'You were removed from the meeting',
  ended: 'The meeting has ended, or there is no such meeting',
  room_full: 'The meeting is full',
  locked: 'The meeting is locked',
  budget_audio_only: 'The meeting is limited to audio',
  budget_blocked: 'The meeting is blocked by its usage limit',
  not_allowed: 'This participant is not allowed to do that',
  not_configured: 'Meetings are not set up for this account: it has no enabled media service keys. An administrator adds them in the VoiceML portal',
  conflict: 'The meeting service refused the request because the room had changed',
  rate_limited: 'Too many requests. Wait a moment and try again',
  unavailable: 'The meeting service is not available',
};

const RESULTS = {
  unsupported: 'not supported here',
  denied: 'permission denied',
  failed: 'failed',
};

/** A MeetingState in words. */
export function describeState(state) {
  return STATES[state] ?? `Unknown state: ${state}`;
}

/** A MeetingError by its code, with the service's own message; any other error by its message. */
export function describeError(error) {
  const message = String(error?.message ?? error);
  const words = error?.name === 'MeetingError' ? ERRORS[error.code] : undefined;
  return words === undefined ? message : `${words} (${error.code}: ${message})`;
}

/** The result of a media or device control. `done` says what an `ok` means. */
export function describeResult(what, result, done) {
  if (result.status === 'ok') return `${what}: ${done}`;
  const reason = result.reason ? `. ${result.reason}` : '';
  return `${what}: ${RESULTS[result.status] ?? result.status}${reason}`;
}

/** The name to show for a participant, who may have left or have none. */
export function nameOf(participant) {
  return participant?.displayName?.trim() || 'Unnamed participant';
}

/** One line of the list of people. */
export function describeParticipant(participant, { localId, activeSpeakerId }) {
  const { state } = participant;
  return [
    `${nameOf(participant)}${participant.id === localId ? ' (you)' : ''}`,
    participant.role,
    state.micMuted && 'muted',
    state.cameraOff && 'camera off',
    state.hand && 'hand raised',
    participant.id === activeSpeakerId && 'speaking',
  ].filter(Boolean).join(', ');
}

/** The caption of a remote video tile. */
export function describeTile(track, participant) {
  return `${nameOf(participant)}: ${track.source === 'screen' ? 'shared screen' : 'camera'}`;
}

/** What is unusual about the room as a whole; empty when nothing is. */
export function describeRoom(view) {
  return [
    view.recording && 'The host is recording this meeting.',
    view.locked && 'The meeting is locked.',
    view.chatDisabled && 'Chat is turned off.',
    view.budgetMode === 'audio_only' && 'The meeting is limited to audio.',
    view.budgetMode === 'blocked' && 'Media is blocked by the usage limit.',
  ].filter(Boolean).join(' ');
}

/** One line for each browser feature that session.capabilities() reports missing. */
export function describeMissing(capabilities) {
  const names = { audio: 'Microphone', video: 'Camera', screenShare: 'Screen sharing', recorder: 'Recording' };
  return Object.entries(names)
    .filter(([key]) => !capabilities[key].supported)
    .map(([key, name]) => describeResult(name, { status: 'unsupported', reason: capabilities[key].reason }));
}
