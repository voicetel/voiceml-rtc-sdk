import { describe, expect, it } from 'vitest';
import { MeetingModel } from '../../src/meeting/model.js';
import type { MeetingSnapshot, MeetingTrack } from '../../src/meeting/types.js';

describe('MeetingModel', () => {
  it('builds a normalized, frozen view from a snapshot', () => {
    const model = new MeetingModel('p1', 'member');
    const snapshot: MeetingSnapshot = {
      participants: [
        {
          id: 'p1', displayName: 'Alice', role: 'host',
          state: { micMuted: true, cameraOff: false, hand: true, speaking: true },
        },
        { id: 'p2', displayName: '', role: 'guest', state: { micMuted: false, cameraOff: true, hand: false, speaking: false } },
        { id: '', displayName: 'ignored', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [
        { id: 't1', participantId: 'p1', source: 'mic' },
        { id: 't2', participantId: 'p2', source: 'camera', mid: 'm2', layer: 'low', muted: true },
        { id: 'bad', participantId: 'p2', source: 'unknown' as never },
        { id: 'bad2', participantId: '', source: 'mic' },
      ],
      activeSpeakerId: 'p2',
      recording: true,
      budgetMode: 'audio_only',
      locked: true,
      chatDisabled: true,
    };
    model.applySnapshot(snapshot);
    const view = model.view();
    expect(Object.keys(view.byId)).toEqual(['p1', 'p2']);
    expect(view.byId.p1).toMatchObject({
      displayName: 'Alice', role: 'host',
      state: { micMuted: true, cameraOff: false, hand: true, speaking: true },
    });
    expect(view.byTrack.t1?.source).toBe('mic');
    expect(view.byTrack.t2).toMatchObject({ mid: 'm2', layer: 'low', muted: true });
    expect(view.byTrack.bad).toBeUndefined();
    expect(view.bySource.p1?.mic?.id).toBe('t1');
    expect(view.bySource.p2?.camera?.id).toBe('t2');
    expect(view.activeSpeakerId).toBe('p2');
    expect(view.recording).toBe(true);
    expect(view.budgetMode).toBe('audio_only');
    expect(view.locked).toBe(true);
    expect(view.chatDisabled).toBe(true);
    expect(Object.isFrozen(view)).toBe(true);
    expect(model.localView()).toMatchObject({ participantId: 'p1', role: 'host', micMuted: true, hand: true });
  });

  it('inserts the local participant when the snapshot omits it and uses defaults', () => {
    const model = new MeetingModel('local', 'host');
    model.applySnapshot({
      participants: [{ id: 'other', displayName: 'Other', role: 'guest', state: {} as never }],
      tracks: [],
    });
    const view = model.view();
    expect(view.byId.local).toMatchObject({
      displayName: '', role: 'host', state: { micMuted: false, cameraOff: false, hand: false, speaking: false },
    });
    expect(view.byId.other?.role).toBe('guest');
    expect(view.activeSpeakerId).toBeNull();
    expect(view.budgetMode).toBe('normal');
    expect(view.recording).toBe(false);
    expect(view.locked).toBe(false);
    expect(view.chatDisabled).toBe(false);
  });

  it('updates, removes and deduplicates participants and tracks', () => {
    const model = new MeetingModel('p1', 'member');
    model.applySnapshot({
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [],
    });
    expect(model.upsertParticipant({ id: '' })).toBe(false);
    expect(model.upsertParticipant({ id: 'p2', displayName: 'Bob', state: { hand: true, bogus: true } as never })).toBe(true);
    expect(model.view().byId.p2).toMatchObject({
      displayName: 'Bob', role: 'member', state: { hand: true, micMuted: false },
    });
    expect(model.upsertParticipant({ id: 'p2', displayName: 'Bob' })).toBe(false);
    expect(model.upsertParticipant({ id: 'p2', displayName: 'Bobby', role: 'moderator' as never })).toBe(true);
    expect(model.view().byId.p2?.displayName).toBe('Bobby');
    expect(model.view().byId.p2?.role).toBe('member');

    expect(model.upsertTrack({ id: 'bad', participantId: 'p2' } as unknown as MeetingTrack)).toBe(false);
    const track: MeetingTrack = { id: 't1', participantId: 'p2', source: 'camera' };
    expect(model.upsertTrack(track)).toBe(true);
    expect(model.upsertTrack(track)).toBe(false);
    expect(model.removeTrack('missing')).toBeUndefined();
    expect(model.setSpeaker('p2')).toBe(true);
    expect(model.setSpeaker('p2')).toBe(false);
    expect(model.setSpeaker('')).toBe(true);
    expect(model.setSpeaker(null)).toBe(false);
    expect(model.setHand('missing', true)).toBe(false);
    expect(model.setHand('p2', false)).toBe(true);
    expect(model.setHand('p2', false)).toBe(false);
    expect(model.removeParticipant('missing')).toBe(false);
    expect(model.removeParticipant('p2')).toBe(true);
    expect(model.view().byTrack.t1).toBeUndefined();
    expect(model.view().activeSpeakerId).toBeNull();
  });

  it('applies forced mute, local patches, recording and mode changes', () => {
    const model = new MeetingModel('p1', 'member');
    model.applySnapshot({
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
        { id: 'p2', displayName: 'Bob', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [{ id: 's1', participantId: 'p1', source: 'screen' }],
    });
    expect(model.localView().sharingScreen).toBe(true);
    expect(model.applyMuted({ participantId: 'missing', mic: true })).toBe(false);
    expect(model.applyMuted({ participantId: 'p2', mic: true, camera: true })).toBe(true);
    expect(model.applyMuted({ participantId: 'p2', mic: true, camera: true })).toBe(false);
    expect(model.applyMuted({ participantId: 'p1', screen: true })).toBe(true);
    expect(model.localView()).toMatchObject({ micMuted: false, sharingScreen: false });
    expect(model.view().byId.p2?.state).toMatchObject({ micMuted: true, cameraOff: true });
    expect(model.setLocalPatch({ micMuted: true, cameraOff: true, hand: true, sharingScreen: true })).toBe(true);
    expect(model.localView()).toMatchObject({ micMuted: true, cameraOff: true, hand: true, sharingScreen: true });
    expect(model.setLocalPatch({ micMuted: true, cameraOff: true, hand: true, sharingScreen: true })).toBe(false);

    expect(model.setRecording({ active: true })).toBe(true);
    expect(model.setRecording({ active: true })).toBe(false);
    expect(model.setRecording({ active: false, recordingId: 'r1', participantId: 'p1' })).toBe(true);
    expect(model.view().recording).toBe(false);
    expect(model.setBudgetMode('audio_only')).toBe(true);
    expect(model.setBudgetMode('audio_only')).toBe(false);
    expect(model.setBudgetMode('bogus' as never)).toBe(false);
    expect(model.view().budgetMode).toBe('audio_only');
  });

  it('creates the local participant on a local patch when no snapshot was applied', () => {
    const model = new MeetingModel('new-local', 'host');
    expect(model.setLocalPatch({ hand: true })).toBe(true);
    expect(model.localView()).toMatchObject({ participantId: 'new-local', role: 'host', hand: true });
    expect(model.setLocalPatch({ sharingScreen: true })).toBe(true);
    expect(model.setLocalPatch({ sharingScreen: true })).toBe(false);
  });

  it('keeps the local microphone and camera intent against server snapshots and updates', () => {
    const model = new MeetingModel('p1', 'member');
    model.applySnapshot({
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: false, cameraOff: false, hand: false, speaking: false } },
      ],
      tracks: [],
    });
    expect(model.upsertParticipant({ id: 'p1', state: { micMuted: true, cameraOff: true } })).toBe(false);
    expect(model.localView()).toMatchObject({ micMuted: false, cameraOff: false });

    model.applySnapshot({
      participants: [
        { id: 'p1', displayName: 'Alice', role: 'member', state: { micMuted: true, cameraOff: true, hand: false, speaking: false } },
      ],
      tracks: [],
    });
    expect(model.localView()).toMatchObject({ micMuted: false, cameraOff: false });

    expect(model.applyMuted({ participantId: 'p1', mic: true, camera: true })).toBe(true);
    expect(model.localView()).toMatchObject({ micMuted: true, cameraOff: true });
  });
});
