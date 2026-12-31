// The room model: participants, their tracks, the active speaker, recording
// and budget state, built from the session snapshot and kept in step with the
// ordered events of the signaling contract. Every read returns a frozen view,
// so callers can never change the session's own state.

import type {
  MeetingBudgetMode,
  MeetingLocalPatch,
  MeetingLocalSnapshot,
  MeetingMutedEvent,
  MeetingParticipant,
  MeetingParticipantState,
  MeetingParticipantUpdate,
  MeetingParticipantsView,
  MeetingRecordingState,
  MeetingRole,
  MeetingSnapshot,
  MeetingSource,
  MeetingTrack,
} from './types.js';

const SOURCES: readonly MeetingSource[] = ['mic', 'camera', 'screen', 'screenAudio'];
const ROLES: readonly MeetingRole[] = ['host', 'member', 'guest', 'phone'];
const MODES: readonly MeetingBudgetMode[] = ['normal', 'audio_only', 'blocked'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSource(value: unknown): value is MeetingSource {
  return typeof value === 'string' && (SOURCES as readonly string[]).includes(value);
}

function isRole(value: unknown): value is MeetingRole {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

function isMode(value: unknown): value is MeetingBudgetMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

function defaultState(): MeetingParticipantState {
  return { micMuted: false, cameraOff: false, hand: false, speaking: false };
}

function statePatch(value: unknown): Partial<MeetingParticipantState> {
  if (!isRecord(value)) {
    return {};
  }
  const patch: Partial<MeetingParticipantState> = {};
  if (typeof value.micMuted === 'boolean') patch.micMuted = value.micMuted;
  if (typeof value.cameraOff === 'boolean') patch.cameraOff = value.cameraOff;
  if (typeof value.hand === 'boolean') patch.hand = value.hand;
  if (typeof value.speaking === 'boolean') patch.speaking = value.speaking;
  return patch;
}

function normalizeParticipant(raw: unknown, fallbackId: string, fallbackRole: MeetingRole): MeetingParticipant {
  const input = isRecord(raw) ? raw : {};
  const id = typeof input.id === 'string' && input.id !== '' ? input.id : fallbackId;
  const role = isRole(input.role) ? input.role : fallbackRole;
  const displayName = typeof input.displayName === 'string' ? input.displayName : '';
  return {
    id,
    displayName,
    role,
    state: { ...defaultState(), ...statePatch(input.state) },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTrackInput(raw: unknown): raw is Record<string, unknown> & { id: string; participantId: string; source: MeetingSource } {
  return isRecord(raw) && isNonEmptyString(raw.id) && isNonEmptyString(raw.participantId) && isSource(raw.source);
}

function normalizeTrack(raw: unknown): MeetingTrack | null {
  if (!isTrackInput(raw)) {
    return null;
  }
  const track: MeetingTrack = { id: raw.id, participantId: raw.participantId, source: raw.source };
  if (typeof raw.mid === 'string') track.mid = raw.mid;
  if (raw.layer === 'high' || raw.layer === 'low') track.layer = raw.layer;
  if (typeof raw.muted === 'boolean') track.muted = raw.muted;
  return track;
}

function freezeParticipant(participant: MeetingParticipant): MeetingParticipant {
  return Object.freeze({
    id: participant.id,
    displayName: participant.displayName,
    role: participant.role,
    state: Object.freeze({ ...participant.state }),
  });
}

function freezeTrack(track: MeetingTrack): MeetingTrack {
  return Object.freeze({ ...track });
}

export class MeetingModel {
  private readonly participants = new Map<string, MeetingParticipant>();
  private readonly tracks = new Map<string, MeetingTrack>();
  private readonly localId: string;
  private localRole: MeetingRole;
  private activeSpeakerId: string | null = null;
  private recordingState: MeetingRecordingState = { active: false };
  private budgetMode: MeetingBudgetMode = 'normal';
  private locked = false;
  private chatDisabled = false;
  private sharingScreen = false;

  constructor(localId: string, localRole: MeetingRole) {
    this.localId = localId;
    this.localRole = localRole;
  }

  applySnapshot(snapshot: MeetingSnapshot): void {
    const localBefore = this.participants.get(this.localId);
    this.participants.clear();
    this.tracks.clear();
    this.activeSpeakerId = typeof snapshot.activeSpeakerId === 'string' ? snapshot.activeSpeakerId : null;
    this.recordingState = { active: snapshot.recording === true };
    this.budgetMode = isMode(snapshot.budgetMode) ? snapshot.budgetMode : 'normal';
    this.locked = snapshot.locked === true;
    this.chatDisabled = snapshot.chatDisabled === true;
    this.sharingScreen = false;
    for (const raw of snapshot.participants) {
      const participant = normalizeParticipant(raw, '', this.localRole);
      if (participant.id !== '') {
        this.participants.set(participant.id, participant);
        if (participant.id === this.localId) {
          this.localRole = participant.role;
        }
      }
    }
    if (!this.participants.has(this.localId)) {
      this.participants.set(this.localId, {
        id: this.localId,
        displayName: '',
        role: this.localRole,
        state: defaultState(),
      });
    }
    this.keepLocalMuteIntent(localBefore);
    for (const raw of snapshot.tracks) {
      const track = normalizeTrack(raw);
      if (track !== null) {
        this.tracks.set(track.id, track);
      }
    }
    this.syncSharingScreen();
  }

  private keepLocalMuteIntent(localBefore: MeetingParticipant | undefined): void {
    if (localBefore === undefined) {
      return;
    }
    const local = this.participants.get(this.localId);
    if (local === undefined) {
      return;
    }
    local.state.micMuted = localBefore.state.micMuted;
    local.state.cameraOff = localBefore.state.cameraOff;
  }

  upsertParticipant(update: MeetingParticipantUpdate): boolean {
    if (typeof update.id !== 'string' || update.id === '') {
      return false;
    }
    const existing = this.participants.get(update.id);
    const before = existing ? JSON.stringify(existing) : '';
    const base = existing ?? {
      id: update.id,
      displayName: '',
      role: update.id === this.localId ? this.localRole : ('member' as MeetingRole),
      state: defaultState(),
    };
    const next: MeetingParticipant = {
      id: base.id,
      displayName: typeof update.displayName === 'string' ? update.displayName : base.displayName,
      role: isRole(update.role) ? update.role : base.role,
      state: { ...base.state, ...statePatch(update.state) },
    };
    if (next.id === this.localId) {
      // The local participant's own mute and camera flags are intent, not
      // server state: a host's mute arrives as its own event.
      next.state.micMuted = base.state.micMuted;
      next.state.cameraOff = base.state.cameraOff;
      this.localRole = next.role;
    }
    this.participants.set(next.id, next);
    return JSON.stringify(next) !== before;
  }

  removeParticipant(id: string): boolean {
    const existed = this.participants.delete(id);
    let removedTrack = false;
    for (const [trackId, track] of this.tracks) {
      if (track.participantId === id) {
        this.tracks.delete(trackId);
        removedTrack = true;
      }
    }
    if (this.activeSpeakerId === id) {
      this.activeSpeakerId = null;
    }
    const changed = existed || removedTrack;
    if (changed) {
      this.syncSharingScreen();
    }
    return changed;
  }

  upsertTrack(track: MeetingTrack): boolean {
    const normalized = normalizeTrack(track);
    if (normalized === null) {
      return false;
    }
    const changed = JSON.stringify(this.tracks.get(normalized.id)) !== JSON.stringify(normalized);
    this.tracks.set(normalized.id, normalized);
    this.syncSharingScreen();
    return changed;
  }

  removeTrack(id: string): MeetingTrack | undefined {
    const track = this.tracks.get(id);
    if (track !== undefined) {
      this.tracks.delete(id);
      this.syncSharingScreen();
    }
    return track;
  }

  setSpeaker(participantId: string | null): boolean {
    const next = typeof participantId === 'string' && participantId !== '' ? participantId : null;
    if (this.activeSpeakerId === next) {
      return false;
    }
    this.activeSpeakerId = next;
    return true;
  }

  setHand(participantId: string, raised: boolean): boolean {
    const participant = this.participants.get(participantId);
    if (!participant || participant.state.hand === raised) {
      return false;
    }
    participant.state.hand = raised;
    return true;
  }

  applyMuted(event: MeetingMutedEvent): boolean {
    const participant = this.participants.get(event.participantId);
    if (!participant) {
      return false;
    }
    const before = JSON.stringify(participant);
    const screenBefore = this.sharingScreen;
    if (event.mic === true) participant.state.micMuted = true;
    if (event.camera === true) participant.state.cameraOff = true;
    if (event.screen === true && event.participantId === this.localId) this.sharingScreen = false;
    return JSON.stringify(participant) !== before || screenBefore !== this.sharingScreen;
  }

  setLocalPatch(patch: MeetingLocalPatch): boolean {
    let participant = this.participants.get(this.localId);
    let changed = false;
    if (!participant) {
      participant = { id: this.localId, displayName: '', role: this.localRole, state: defaultState() };
      this.participants.set(this.localId, participant);
      changed = true;
    }
    const before = JSON.stringify(participant);
    if (typeof patch.micMuted === 'boolean') participant.state.micMuted = patch.micMuted;
    if (typeof patch.cameraOff === 'boolean') participant.state.cameraOff = patch.cameraOff;
    if (typeof patch.hand === 'boolean') participant.state.hand = patch.hand;
    if (typeof patch.sharingScreen === 'boolean' && this.sharingScreen !== patch.sharingScreen) {
      this.sharingScreen = patch.sharingScreen;
      changed = true;
    }
    return JSON.stringify(participant) !== before || changed;
  }

  setRecording(state: MeetingRecordingState): boolean {
    const before = JSON.stringify(this.recordingState);
    const next: MeetingRecordingState = { active: state.active };
    if (typeof state.recordingId === 'string') next.recordingId = state.recordingId;
    if (typeof state.participantId === 'string') next.participantId = state.participantId;
    this.recordingState = next;
    return JSON.stringify(next) !== before;
  }

  setBudgetMode(mode: MeetingBudgetMode): boolean {
    if (!isMode(mode) || this.budgetMode === mode) {
      return false;
    }
    this.budgetMode = mode;
    return true;
  }

  localView(): MeetingLocalSnapshot {
    const participant = this.participants.get(this.localId);
    const state = participant?.state ?? defaultState();
    return Object.freeze({
      participantId: this.localId,
      role: participant?.role ?? this.localRole,
      displayName: participant?.displayName ?? '',
      micMuted: state.micMuted,
      cameraOff: state.cameraOff,
      hand: state.hand,
      sharingScreen: this.sharingScreen,
    });
  }

  view(): MeetingParticipantsView {
    const byId: Record<string, MeetingParticipant> = {};
    const byTrack: Record<string, MeetingTrack> = {};
    const bySource: Record<string, Partial<Record<MeetingSource, MeetingTrack>>> = {};
    for (const [id, participant] of this.participants) {
      byId[id] = freezeParticipant(participant);
      bySource[id] = {};
    }
    for (const [id, track] of this.tracks) {
      const frozen = freezeTrack(track);
      byTrack[id] = frozen;
      const forParticipant = bySource[track.participantId] ?? {};
      forParticipant[track.source] = frozen;
      bySource[track.participantId] = forParticipant;
    }
    for (const id of Object.keys(bySource)) {
      Object.freeze(bySource[id]);
    }
    return Object.freeze({
      byId: Object.freeze(byId),
      byTrack: Object.freeze(byTrack),
      bySource: Object.freeze(bySource),
      activeSpeakerId: this.activeSpeakerId,
      recording: this.recordingState.active,
      budgetMode: this.budgetMode,
      locked: this.locked,
      chatDisabled: this.chatDisabled,
    });
  }

  private syncSharingScreen(): void {
    let sharing = false;
    for (const track of this.tracks.values()) {
      if (track.participantId === this.localId && track.source === 'screen') {
        sharing = true;
        break;
      }
    }
    this.sharingScreen = sharing;
  }
}

