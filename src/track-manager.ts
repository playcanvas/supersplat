import type { AnimTrack } from './anim-track';
import { AnimTrackEditOp } from './edit-ops';
import type { Events } from './events';
import { equalizeFrames } from './key-retime';

/**
 * Manages the active animation track and provides undo-wrapped
 * key operations. Resolves which track the user is interacting
 * with and ensures all mutations are undoable.
 *
 * For now, the active track is always the camera track.
 * When selection-based switching is added, getActiveTrack()
 * will inspect the current selection.
 */
const registerTrackManagerEvents = (events: Events) => {
    // Get the animation track of the currently active element.
    // For now, always returns the camera animation track.
    const getActiveTrack = (): AnimTrack | null => {
        return events.invoke('camera.animTrack') ?? null;
    };

    // Helper: execute an edit on the active track wrapped in undo.
    // The editFn must return true if it modified the track, false if it was a no-op.
    const trackEdit = (name: string, editFn: (track: AnimTrack) => boolean) => {
        const track = getActiveTrack();
        if (!track) return;
        const before = track.snapshot();
        if (!editFn(track)) return;
        const after = track.snapshot();
        events.fire('edit.add', new AnimTrackEditOp(name, track, before, after), true);
    };

    // Get keys from active track
    events.function('track.keys', () => {
        const track = getActiveTrack();
        return track ? track.keys : [];
    });

    // Add key to active track
    events.on('track.addKey', (frame?: number) => {
        const keyFrame = frame ?? events.invoke('timeline.frame');
        trackEdit('addKey', (track) => track.addKey(keyFrame));
    });

    // Remove key from active track
    events.on('track.removeKey', (frame?: number) => {
        const keyFrame = frame ?? events.invoke('timeline.frame');
        trackEdit('removeKey', (track) => track.removeKey(keyFrame));
    });

    // Move key in active track
    events.on('track.moveKey', (fromFrame: number, toFrame: number) => {
        trackEdit('moveKey', (track) => track.moveKey(fromFrame, toFrame));
    });

    // Copy key in active track
    events.on('track.copyKey', (fromFrame: number, toFrame: number) => {
        trackEdit('copyKey', (track) => track.copyKey(fromFrame, toFrame));
    });

    // The selected keys of the active track, as ascending frames. Selection is
    // not an edit: it follows the keys as they move and drops those that go.
    let selection: number[] = [];

    const setSelection = (frames: readonly number[]) => {
        const keys = new Set(getActiveTrack()?.keys ?? []);
        const next = [...new Set(frames)].filter((frame) => keys.has(frame)).sort((a, b) => a - b);
        if (next.length !== selection.length || next.some((frame, i) => frame !== selection[i])) {
            selection = next;
            events.fire('track.selection', selection);
        }
    };

    events.function('track.selection', () => selection);

    events.on('track.setSelection', (frames: readonly number[]) => {
        setSelection(frames);
    });

    // the selection moves with its keys
    events.on('track.keyMoved', (fromFrame: number, toFrame: number) => {
        setSelection(selection.map((frame) => (frame === fromFrame ? toFrame : frame)));
    });
    events.on('track.keysMoved', (moves: readonly (readonly [number, number])[]) => {
        const to = new Map(moves.map(([fromFrame, toFrame]) => [fromFrame, toFrame]));
        setSelection(selection.map((frame) => to.get(frame) ?? frame));
    });
    ['track.keyAdded', 'track.keyRemoved', 'track.keysLoaded', 'track.keysCleared'].forEach((name) => {
        events.on(name, () => setSelection(selection));
    });

    // Move several keys of the active track at once: [fromFrame, toFrame] pairs
    events.on('track.moveKeys', (moves: readonly (readonly [number, number])[]) => {
        trackEdit('moveKeys', (track) => track.moveKeys(moves));
    });

    // Space the selected keys evenly between the first and last of them
    events.on('track.equalizeKeys', () => {
        const spaced = equalizeFrames(selection);
        const moves = selection.map((frame, i) => [frame, spaced[i]] as const);
        trackEdit('equalizeKeys', (track) => track.moveKeys(moves));
    });

    // Eased keys of the active track
    events.function('track.easedKeys', () => {
        return getActiveTrack()?.easedKeys ?? [];
    });

    // The keys the ease button acts on: the selection, else the key under the playhead
    const easeTargets = () => {
        if (selection.length > 0) return selection;
        const frame = events.invoke('timeline.frame') as number;
        return (getActiveTrack()?.keys ?? []).includes(frame) ? [frame] : [];
    };

    events.function('track.easeTargets', easeTargets);

    // Ease those keys, or stop easing them if they all ease already
    events.on('track.toggleKeysEase', () => {
        const targets = easeTargets();
        const eased = new Set(getActiveTrack()?.easedKeys ?? []);
        const ease = !targets.every((frame) => eased.has(frame));
        trackEdit('easeKeys', (track) => track.setKeysEase(targets, ease));
    });
};

export { registerTrackManagerEvents };
