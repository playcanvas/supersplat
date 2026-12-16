import { Vec3 } from 'playcanvas';

import { CubicSpline } from './anim/spline';
import type { AnimTrack } from './anim-track';
import type { Events } from './events';

type Pose = {
    name: string;
    frame: number;
    position: Vec3;
    target: Vec3;
    fov?: number;
    // the camera slows into this key and out of it again
    ease?: boolean;
};

// pose as stored in documents
type PackedPose = {
    name: string;
    frame?: number;
    position: number[];
    target: number[];
    fov?: number;
    ease?: boolean;
};

// the camera on the track at one frame
type TrackPose = {
    position: Vec3;
    target: Vec3;
    fov: number;
};

type PoseSet = {
    name: string;
    poses: PackedPose[];
};

/**
 * Camera animation track that manages camera keyframes and interpolation.
 * Implements AnimTrack interface so it can be used with the timeline system.
 *
 * Fully self-contained: subscribes to timeline events internally for
 * evaluation and spline rebuilding.
 */
class CameraAnimTrack implements AnimTrack {
    private poses: Pose[] = [];
    private events: Events;
    private onTimelineChange: ((frame: number) => void) | null = null;
    // the track's pose at a frame, without moving the camera; null without keys
    private sample: ((frame: number) => TrackPose) | null = null;

    constructor(events: Events) {
        this.events = events;

        // Evaluate on timeline playback and scrub
        events.on('timeline.time', (time: number) => {
            this.evaluate(time);
        });

        events.on('timeline.frame', (frame: number) => {
            this.evaluate(frame);
        });

        // Rebuild spline when timeline parameters change
        events.on('timeline.frames', () => {
            this.rebuildSpline();
        });

        events.on('timeline.smoothness', () => {
            this.rebuildSpline();
        });

        events.on('timeline.loop', () => {
            this.rebuildSpline();
        });

        // Clear track when scene is cleared
        events.on('scene.clear', () => {
            this.clear();
        });
    }

    get keys(): readonly number[] {
        return this.poses.map((p) => p.frame);
    }

    addKey(frame: number): boolean {
        const pose = this.events.invoke('camera.getPose');
        if (!pose) return false;

        const existingIndex = this.poses.findIndex((p) => p.frame === frame);

        const newPose: Pose = {
            name: `camera_${this.poses.length}`,
            frame,
            position: new Vec3(pose.position.x, pose.position.y, pose.position.z),
            target: new Vec3(pose.target.x, pose.target.y, pose.target.z),
            fov: pose.fov
        };

        if (existingIndex === -1) {
            this.poses.push(newPose);
            this.rebuildSpline();
            this.events.fire('track.keyAdded', frame);
        } else {
            // overwriting a key's pose keeps its easing
            newPose.ease = this.poses[existingIndex].ease;
            this.poses[existingIndex] = newPose;
            this.rebuildSpline();
            this.events.fire('track.keyUpdated', frame);
        }
        return true;
    }

    removeKey(frame: number): boolean {
        const index = this.poses.findIndex((p) => p.frame === frame);
        if (index === -1) return false;
        this.poses.splice(index, 1);
        this.rebuildSpline();
        this.events.fire('track.keyRemoved', frame);
        return true;
    }

    moveKey(fromFrame: number, toFrame: number): boolean {
        if (fromFrame === toFrame) return false;

        const index = this.poses.findIndex((p) => p.frame === fromFrame);
        if (index === -1) return false;

        // Remove any existing pose at the target frame
        const toIndex = this.poses.findIndex((p) => p.frame === toFrame);
        if (toIndex !== -1) {
            this.poses.splice(toIndex, 1);
        }

        // Update the frame (re-find index since splice may have shifted it)
        const movedIndex = this.poses.findIndex((p) => p.frame === fromFrame);
        this.poses[movedIndex].frame = toFrame;
        this.rebuildSpline();
        this.events.fire('track.keyMoved', fromFrame, toFrame);
        return true;
    }

    copyKey(fromFrame: number, toFrame: number): boolean {
        if (fromFrame === toFrame) return false;

        const source = this.poses.find((p) => p.frame === fromFrame);
        if (!source) return false;

        // Remove any existing pose at the target frame
        const toIndex = this.poses.findIndex((p) => p.frame === toFrame);
        if (toIndex !== -1) {
            this.poses.splice(toIndex, 1);
        }

        this.poses.push({
            name: `camera_${this.poses.length}`,
            frame: toFrame,
            position: source.position.clone(),
            target: source.target.clone(),
            fov: source.fov,
            ease: source.ease
        });

        this.rebuildSpline();
        this.events.fire('track.keyAdded', toFrame);
        return true;
    }

    moveKeys(moves: readonly (readonly [number, number])[]): boolean {
        // the poses that change frame, found before any of them moves
        const moved = new Map<Pose, number>();
        for (const [fromFrame, toFrame] of moves) {
            const pose = this.poses.find((p) => p.frame === fromFrame);
            if (pose && fromFrame !== toFrame) moved.set(pose, toFrame);
        }
        if (moved.size === 0) return false;

        // a pose left where it is gives way to one landing on its frame
        const destinations = new Set(moved.values());
        this.poses = this.poses.filter((p) => moved.has(p) || !destinations.has(p.frame));
        moved.forEach((toFrame, pose) => {
            pose.frame = toFrame;
        });

        this.rebuildSpline();
        this.events.fire('track.keysMoved', moves);
        return true;
    }

    get easedKeys(): readonly number[] {
        return this.poses.filter((p) => p.ease).map((p) => p.frame);
    }

    setKeysEase(frames: readonly number[], ease: boolean): boolean {
        const changed = this.poses.filter((p) => frames.includes(p.frame) && !!p.ease !== ease);
        if (changed.length === 0) return false;
        changed.forEach((pose) => {
            pose.ease = ease;
        });
        this.rebuildSpline();
        this.events.fire('track.keyUpdated', changed[0].frame);
        return true;
    }

    evaluate(frame: number): void {
        this.onTimelineChange?.(frame);
    }

    /**
     * The track's pose at a frame, leaving the camera where it is.
     *
     * @param frame - The frame, fractional between keys.
     * @returns A new pose, or null when the track has no keys.
     */
    poseAt(frame: number): TrackPose | null {
        return this.sample?.(frame) ?? null;
    }

    clear(): void {
        this.poses.length = 0;
        this.onTimelineChange = null;
        this.events.fire('track.keysCleared');
    }

    snapshot(): Pose[] {
        return this.poses.map((p) => ({
            name: p.name,
            frame: p.frame,
            position: p.position.clone(),
            target: p.target.clone(),
            fov: p.fov,
            ease: p.ease
        }));
    }

    restore(snapshot: unknown): void {
        this.poses = (snapshot as Pose[]).map((p) => ({
            name: p.name,
            frame: p.frame,
            position: p.position.clone(),
            target: p.target.clone(),
            fov: p.fov,
            ease: p.ease
        }));
        this.rebuildSpline();
        this.events.fire('track.keysLoaded');
    }

    /**
     * Add a pose directly (used for deserialization).
     */
    addPose(pose: Pose): void {
        if (pose.frame === undefined) {
            return;
        }

        pose.fov ??= this.events.invoke('camera.fov') ?? 60;

        const idx = this.poses.findIndex((p) => p.frame === pose.frame);
        if (idx !== -1) {
            this.poses[idx] = pose;
            this.rebuildSpline();
            this.events.fire('track.keyUpdated', pose.frame);
        } else {
            this.poses.push(pose);
            this.rebuildSpline();
            this.events.fire('track.keyAdded', pose.frame);
        }
    }

    /**
     * Get all poses (used for serialization).
     */
    getPoses(): readonly Pose[] {
        return this.poses;
    }

    /**
     * Load poses from serialized data.
     */
    loadPoses(posesData: Pose[]): void {
        const defaultFov = this.events.invoke('camera.fov');
        this.poses.length = 0;
        posesData.forEach((pose) => {
            this.poses.push({
                ...pose,
                fov: pose.fov ?? defaultFov
            });
        });
        this.rebuildSpline();
        this.events.fire('track.keysLoaded');
    }

    private rebuildSpline(): void {
        const duration = this.events.invoke('timeline.frames');
        const smoothness = this.events.invoke('timeline.smoothness');
        const loop = this.events.invoke('timeline.loop');

        const orderedPoses = this.poses
            .slice()
            .filter((a) => a.frame < duration)
            .sort((a, b) => a.frame - b.frame);

        const times = orderedPoses.map((p) => p.frame);
        const ease = orderedPoses.map((p) => !!p.ease);
        const points: number[] = [];
        for (let i = 0; i < orderedPoses.length; ++i) {
            const p = orderedPoses[i];
            points.push(p.position.x, p.position.y, p.position.z);
            points.push(p.target.x, p.target.y, p.target.z);
            points.push(p.fov);
        }

        if (orderedPoses.length > 1) {
            // when not looping the spline clamps, holding the first/last pose
            // beyond the outer keys instead of wrapping the end into the start
            const spline = loop
                ? CubicSpline.fromPointsLooping(duration, times, points, smoothness, ease)
                : CubicSpline.fromPoints(times, points, smoothness, ease);
            const result: number[] = [];
            const pose = { position: new Vec3(), target: new Vec3(), fov: 0 };

            this.sample = (frame: number) => {
                spline.evaluate(frame, result);
                return {
                    position: new Vec3(result[0], result[1], result[2]),
                    target: new Vec3(result[3], result[4], result[5]),
                    fov: result[6]
                };
            };
            this.onTimelineChange = (frame: number) => {
                spline.evaluate(frame, result);
                pose.position.set(result[0], result[1], result[2]);
                pose.target.set(result[3], result[4], result[5]);
                pose.fov = result[6];
                this.events.fire('camera.setPose', pose, 0);
            };
        } else if (orderedPoses.length === 1) {
            // a single key can't form a spline; hold its pose at every frame
            const p = orderedPoses[0];
            const pose = { position: p.position.clone(), target: p.target.clone(), fov: p.fov };

            this.sample = () => ({ position: pose.position.clone(), target: pose.target.clone(), fov: pose.fov });
            this.onTimelineChange = () => {
                this.events.fire('camera.setPose', pose, 0);
            };
        } else {
            this.sample = null;
            this.onTimelineChange = null;
        }

        // re-evaluate at the current frame so the camera updates immediately
        this.evaluate(this.events.invoke('timeline.frame'));
    }
}

/**
 * Register the camera animation track and expose it via events.
 * The track is fully self-contained (subscribes to timeline events internally),
 * so this function only needs to create it, expose it, and handle serialization.
 */
const registerCameraPosesEvents = (events: Events) => {
    const track = new CameraAnimTrack(events);

    // Expose the camera animation track
    events.function('camera.animTrack', () => {
        return track;
    });

    // expose poses
    events.function('camera.poses', () => {
        return track.getPoses();
    });

    // the track's pose at a frame without moving the camera (null without keys)
    events.function('camera.trackPose', (frame: number) => {
        return track.poseAt(frame);
    });

    events.on('camera.loadPoses', (poses: Pose[]) => {
        track.loadPoses(poses);
    });

    // Serialization

    events.function('docSerialize.poseSets', (): PoseSet[] => {
        const pack3 = (v: Vec3) => [v.x, v.y, v.z];
        const poses = track.getPoses();

        if (poses.length === 0) {
            return [];
        }

        return [
            {
                name: 'set0',
                poses: poses.map((pose) => {
                    return {
                        name: pose.name,
                        frame: pose.frame,
                        position: pack3(pose.position),
                        target: pack3(pose.target),
                        fov: pose.fov,
                        // only written when set, so other documents are unchanged
                        ease: pose.ease || undefined
                    };
                })
            }
        ];
    });

    events.function('docDeserialize.poseSets', (poseSets: PoseSet[], documentCameraFov?: number) => {
        if (!poseSets || poseSets.length === 0) {
            return;
        }

        const fps = events.invoke('timeline.frameRate');

        const defaultFov = documentCameraFov ?? events.invoke('camera.fov') ?? 60;

        const loadedPoses: Pose[] = poseSets[0].poses.map((docPose, index) => {
            return {
                name: docPose.name,
                frame: docPose.frame ?? index * fps,
                position: new Vec3(docPose.position),
                target: new Vec3(docPose.target),
                fov: docPose.fov ?? defaultFov,
                ease: docPose.ease
            };
        });

        track.loadPoses(loadedPoses);
    });
};

export type { TrackPose };
export { registerCameraPosesEvents, CameraAnimTrack, Pose };
