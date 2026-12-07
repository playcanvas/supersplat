import { Vec3 } from 'playcanvas';

import type { KeyInput } from './editor-timeline';

// keys in a full orbit, as in the SuperSplat Viewer's auto-rotate track
const ORBIT_KEYS = 12;

/**
 * Camera keys for a looping 360° orbit around a fixed target. The circle maths
 * follows supersplat-viewer's create-rotate-track.ts: the camera keeps its
 * height above the target and its horizontal distance from it, and every key
 * looks at the target, so the subject stays centred. The first key is the
 * current camera position and the orbit turns the same way as the viewer's.
 *
 * Keys are spread evenly over the timeline with the last one before the end,
 * so a looping timeline wraps from it back to the first without a snap.
 *
 * @param position - Current camera position.
 * @param target - The point to orbit around.
 * @param fov - Field of view for every key.
 * @param frames - Timeline length in frames.
 * @param count - Number of keys in the orbit.
 * @returns The keys, in frame order.
 */
const createOrbitKeys = (position: Vec3, target: Vec3, fov: number, frames: number, count = ORBIT_KEYS): KeyInput[] => {
    // one key per frame at most, so no two keys share a frame
    const keys = Math.max(1, Math.min(count, frames));

    const dx = position.x - target.x;
    const dy = position.y - target.y;
    const dz = position.z - target.z;

    const horizontalRadius = Math.sqrt(dx * dx + dz * dz);
    const totalDist = Math.sqrt(dx * dx + dy * dy + dz * dz);

    // when the offset is nearly vertical, use a fraction of the total distance
    // as the orbit radius so the camera actually moves in a circle
    const minRadius = totalDist * 0.3;
    const radius = Math.max(horizontalRadius, minRadius);

    const startAngle = Math.atan2(dx, dz);

    const result: KeyInput[] = [];
    for (let i = 0; i < keys; ++i) {
        const angle = startAngle - (i / keys) * Math.PI * 2;
        result.push({
            frame: Math.floor((i * frames) / keys),
            position: new Vec3(target.x + radius * Math.sin(angle), target.y + dy, target.z + radius * Math.cos(angle)),
            target: target.clone(),
            fov
        });
    }
    return result;
};

export { createOrbitKeys, ORBIT_KEYS };
