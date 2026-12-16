// Retiming several keyframes at once: the new frames of a sorted list of key
// frames, as whole frames that stay in order and never share a frame.

// keep ascending frames distinct and inside [min, max] (which must have room for them)
const separate = (frames: number[], min: number, max: number) => {
    const result = frames.slice();
    const n = result.length;
    for (let i = 0; i < n; i++) {
        result[i] = Math.max(result[i], i === 0 ? min : result[i - 1] + 1);
    }
    for (let i = n - 1; i >= 0; i--) {
        result[i] = Math.min(result[i], i === n - 1 ? max : result[i + 1] - 1);
    }
    return result;
};

/**
 * Space keys evenly between the first and the last, which stay where they are.
 *
 * @param frames - The keys' frames, ascending.
 * @returns Their new frames, in the same order.
 */
const equalizeFrames = (frames: readonly number[]) => {
    const n = frames.length;
    if (n < 3) return frames.slice();
    const first = frames[0];
    const last = frames[n - 1];
    return separate(
        frames.map((_, i) => Math.round(first + (i * (last - first)) / (n - 1))),
        first,
        last
    );
};

/**
 * Stretch keys proportionally about an anchor: the key dragged from frame
 * `from` lands on `to` and every other key keeps its share of the distance to
 * the anchor. The keys can't cross the anchor or be squeezed onto shared frames.
 *
 * @param frames - The keys' frames, ascending.
 * @param anchor - The frame that stays put (the first or last of `frames`).
 * @param from - The dragged key's frame (the other end of `frames`).
 * @param to - Where it is dragged to.
 * @returns Their new frames, in the same order.
 */
const stretchFrames = (frames: readonly number[], anchor: number, from: number, to: number) => {
    const n = frames.length;
    if (n < 2 || from === anchor) return frames.slice();
    // the dragged end stays on its side of the anchor, with room for the keys between
    const room = n - 1;
    const end = from > anchor ? Math.max(to, anchor + room) : Math.min(to, anchor - room);
    const scale = (end - anchor) / (from - anchor);
    const scaled = frames.map((frame) => Math.round(anchor + (frame - anchor) * scale));
    return from > anchor ? separate(scaled, anchor, end) : separate(scaled, end, anchor);
};

/**
 * Move keys together by a number of frames, kept on the timeline.
 *
 * @param frames - The keys' frames, ascending.
 * @param delta - Frames to move by.
 * @param maxFrame - The last frame keys may be dragged onto.
 * @returns Their new frames, in the same order.
 */
const shiftFrames = (frames: readonly number[], delta: number, maxFrame: number) => {
    const first = frames[0];
    const last = frames[frames.length - 1];
    // keys already past the end can only come back
    const clamped = Math.max(-first, Math.min(delta, Math.max(0, maxFrame - last)));
    return frames.map((frame) => frame + clamped);
};

export { equalizeFrames, shiftFrames, stretchFrames };
