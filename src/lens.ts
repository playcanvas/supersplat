import type { Events } from './events';

// The camera's lens for renders: depth of field, motion blur and how many
// samples a render takes. The viewport draws without them; the render preview
// and the image and video exports apply them. Saved with the document.

// adaptive sampling targets, or a fixed sample count
type LensSamples = 'draft' | 'normal' | 'high' | number;

type LensSettings = {
    depthOfField: boolean;
    // lens f-number
    fStop: number;
    // world units from the camera to the plane in focus; null follows the orbit target
    focusDistance: number | null;
    // blur an animated camera's motion over the shutter
    motionBlur: boolean;
    // degrees of the frame interval the shutter is open
    shutterAngle: number;
    samples: LensSamples;
};

const defaultLens = (): LensSettings => ({
    depthOfField: false,
    fStop: 2.8,
    focusDistance: null,
    motionBlur: false,
    shutterAngle: 180,
    samples: 'normal'
});

const isSamples = (value: unknown): value is LensSamples => {
    return (
        value === 'draft' ||
        value === 'normal' ||
        value === 'high' ||
        (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 512)
    );
};

// keep what a document or caller supplies only where it is valid
const sanitize = (value: Partial<LensSettings>, base: LensSettings): LensSettings => {
    const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    return {
        depthOfField: typeof value.depthOfField === 'boolean' ? value.depthOfField : base.depthOfField,
        fStop: finite(value.fStop) && value.fStop > 0 ? value.fStop : base.fStop,
        focusDistance:
            value.focusDistance === null
                ? null
                : finite(value.focusDistance) && value.focusDistance > 0
                  ? value.focusDistance
                  : base.focusDistance,
        motionBlur: typeof value.motionBlur === 'boolean' ? value.motionBlur : base.motionBlur,
        shutterAngle: finite(value.shutterAngle) ? Math.min(360, Math.max(0, value.shutterAngle)) : base.shutterAngle,
        samples: isSamples(value.samples) ? value.samples : base.samples
    };
};

const registerLensEvents = (events: Events) => {
    let lens = defaultLens();

    events.function('camera.lens', (): LensSettings => ({ ...lens }));

    // merge a partial update; fires camera.lens with the result
    events.on('camera.setLens', (value: Partial<LensSettings>) => {
        const next = sanitize({ ...lens, ...value }, lens);
        if (JSON.stringify(next) !== JSON.stringify(lens)) {
            lens = next;
            events.fire('camera.lens', { ...lens });
        }
    });

    // the plane in focus: the set distance, or the orbit target's
    events.function('camera.focusDistance', (): number => {
        if (lens.focusDistance !== null) return lens.focusDistance;
        const pose = events.invoke('camera.getPose');
        if (!pose) return 1;
        const { position: p, target: t } = pose;
        return Math.max(1e-3, Math.hypot(t.x - p.x, t.y - p.y, t.z - p.z));
    });
};

export { registerLensEvents, defaultLens, type LensSamples, type LensSettings };
