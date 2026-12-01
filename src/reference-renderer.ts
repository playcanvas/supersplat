import { GaussianRenderer, lensCamera } from '@playcanvas/splat-transform';
import type {
    FrameSampling,
    GaussianInput,
    GaussianInputPart,
    RenderCamera,
    RenderOptions,
    SamplingQuality
} from '@playcanvas/splat-transform';
import {
    BUFFERUSAGE_COPY_DST,
    PIXELFORMAT_RGBA32U,
    SAMPLETYPE_FLOAT,
    SAMPLETYPE_UINT,
    SAMPLETYPE_UNFILTERABLE_FLOAT,
    SHADERSTAGE_COMPUTE,
    BindStorageBufferFormat,
    BindTextureFormat,
    Quat,
    StorageBuffer,
    Texture,
    Vec3
} from 'playcanvas';
import type { Color, Compute, GraphicsDevice } from 'playcanvas';

import type { TrackPose } from './camera-poses';
import { effectiveModel } from './editor-splat-resource';
import { ElementType } from './element';
import type { Events } from './events';
import type { Scene } from './scene';
import { applyColorGradeWGSL, paletteGradeWGSL } from './shaders/color-grade-chunk';
import { paletteMatrixWGSL } from './shaders/palette-chunk';
import type { Splat } from './splat';

// Reference renderer for image and video exports: splat-transform's GPU
// rasterizer reading the editor's gaussians in place. Each visible layer is
// one input part; its static textures, instance buffers and palettes are
// bound straight into the rasterizer's shaders, so nothing is copied. Only the
// rasterizer's per-gaussian working buffers (about 72 bytes per gaussian) are
// allocated, for the length of the export.

// the editor input's per-part constants, see EditorPart below
const PART_FLOATS = 24;

// bytes per gaussian of the rasterizer's largest working buffer (its cache
// record), which one storage binding must hold for the whole scene
const CACHE_RECORD_BYTES = 44;

// SH texture bindings per band count, in binding order
const SH_TEXTURES = [
    'splatSH_1to3',
    'splatSH_4to7',
    'splatSH_8to11',
    'splatSH_12to15',
    'splatSH_16to19',
    'splatSH_20to23',
    'splatSH_24'
];
const shTextureCount = (bands: number) => (bands > 3 ? 7 : bands > 2 ? 4 : bands > 1 ? 3 : bands > 0 ? 1 : 0);

// the input's SH evaluation: the editor's packed coefficients (11/10/11-bit
// snorm triples scaled by the first word), the same arithmetic as the
// projector's evaluateSH, up to the part's band count
const shWGSL = (maxBands: number) => {
    if (maxBands === 0) {
        return /* wgsl */ `
fn evaluateSH(uv: vec2i, d: vec3f, bands: u32) -> vec3f {
    return vec3f(0.0);
}`;
    }
    const band2 =
        maxBands > 1
            ? /* wgsl */ `
    if (bands > 1u) {
        let second = textureLoad(splatSH_4to7, uv, 0);
        let third = textureLoad(splatSH_8to11, uv, 0);
        let c3 = unpack111011s(second.x);
        let c4 = unpack111011s(second.y);
        let c5 = unpack111011s(second.z);
        let c6 = unpack111011s(second.w);
        let c7 = unpack111011s(third.x);
        let xx = d.x * d.x;
        let yy = d.y * d.y;
        let zz = d.z * d.z;
        let xy = d.x * d.y;
        let yz = d.y * d.z;
        let xz = d.x * d.z;
        result += c3 * (1.0925484305920792 * xy)
            + c4 * (-1.0925484305920792 * yz)
            + c5 * (0.31539156525252005 * (2.0 * zz - xx - yy))
            + c6 * (-1.0925484305920792 * xz)
            + c7 * (0.5462742152960396 * (xx - yy));${
                maxBands > 2
                    ? /* wgsl */ `
        if (bands > 2u) {
            let fourth = textureLoad(splatSH_12to15, uv, 0);
            result += unpack111011s(third.y) * (-0.5900435899266435 * d.y * (3.0 * xx - yy))
                + unpack111011s(third.z) * (2.890611442640554 * xy * d.z)
                + unpack111011s(third.w) * (-0.4570457994644658 * d.y * (4.0 * zz - xx - yy))
                + unpack111011s(fourth.x) * (0.3731763325901154 * d.z * (2.0 * zz - 3.0 * xx - 3.0 * yy))
                + unpack111011s(fourth.y) * (-0.4570457994644658 * d.x * (4.0 * zz - xx - yy))
                + unpack111011s(fourth.z) * (1.445305721320277 * d.z * (xx - yy))
                + unpack111011s(fourth.w) * (-0.5900435899266435 * d.x * (xx - 3.0 * yy));${
                    maxBands > 3
                        ? /* wgsl */ `
            if (bands > 3u) {
                let fifth = textureLoad(splatSH_16to19, uv, 0);
                let sixth = textureLoad(splatSH_20to23, uv, 0);
                result += unpack111011s(fifth.x) * (2.5033429417967046 * xy * (xx - yy))
                    + unpack111011s(fifth.y) * (-1.7701307697799304 * yz * (3.0 * xx - yy))
                    + unpack111011s(fifth.z) * (0.9461746957575601 * xy * (7.0 * zz - 1.0))
                    + unpack111011s(fifth.w) * (-0.6690465435572892 * yz * (7.0 * zz - 3.0))
                    + unpack111011s(sixth.x) * (0.10578554691520431 * (zz * (35.0 * zz - 30.0) + 3.0))
                    + unpack111011s(sixth.y) * (-0.6690465435572892 * xz * (7.0 * zz - 3.0))
                    + unpack111011s(sixth.z) * (0.47308734787878004 * (xx - yy) * (7.0 * zz - 1.0))
                    + unpack111011s(sixth.w) * (-1.7701307697799304 * xz * (xx - 3.0 * yy))
                    + unpack111011s(textureLoad(splatSH_24, uv, 0).x)
                        * (0.6258357354491761 * (xx * (xx - 3.0 * yy) - yy * (3.0 * xx - yy)));
            }`
                        : ''
                }
        }`
                    : ''
            }
    }`
            : '';
    return /* wgsl */ `
fn unpack111011s(bits: u32) -> vec3f {
    let value = vec3u((vec3u(bits) >> vec3u(21u, 11u, 0u)) & vec3u(0x7ffu, 0x3ffu, 0x7ffu));
    return vec3f(value) / vec3f(2047.0, 1023.0, 2047.0) * 2.0 - 1.0;
}

fn evaluateSH(uv: vec2i, d: vec3f, bands: u32) -> vec3f {
    let first = textureLoad(splatSH_1to3, uv, 0);
    let scale = bitcast<f32>(first.x);
    var result = 0.4886025119029199 * (
        -unpack111011s(first.y) * d.y
        + unpack111011s(first.z) * d.z
        - unpack111011s(first.w) * d.x
    );${band2}
    return result * scale;
}`;
};

// The viewport's per-splat output: each splat's gamma-space colour is decoded,
// tone mapped with the scene's exposure and encoded again before blending, as
// the engine's prepareOutputFromGamma does (the engine's tone mapping chunks)
const toneMapWGSL = (toneMapping: string, exposure: number) => {
    const e = exposure.toFixed(9);
    const maps: Record<string, string> = {
        linear: /* wgsl */ `
fn toneMap(color: vec3f) -> vec3f {
    return color * ${e};
}`,
        aces: /* wgsl */ `
fn toneMap(color: vec3f) -> vec3f {
    let x = color * ${e};
    return (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
}`,
        aces2: /* wgsl */ `
const ACESInputMat: mat3x3f = mat3x3f(
    vec3f(0.59719, 0.35458, 0.04823),
    vec3f(0.07600, 0.90834, 0.01566),
    vec3f(0.02840, 0.13383, 0.83777)
);
const ACESOutputMat: mat3x3f = mat3x3f(
    vec3f( 1.60475, -0.53108, -0.07367),
    vec3f(-0.10208,  1.10813, -0.00605),
    vec3f(-0.00327, -0.07276,  1.07602)
);
fn RRTAndODTFit(v: vec3f) -> vec3f {
    let a = v * (v + vec3f(0.0245786)) - vec3f(0.000090537);
    let b = v * (vec3f(0.983729) * v + vec3f(0.4329510)) + vec3f(0.238081);
    return a / b;
}
fn toneMap(color: vec3f) -> vec3f {
    var c = color * (${e} / 0.6);
    c = c * ACESInputMat;
    c = RRTAndODTFit(c);
    c = c * ACESOutputMat;
    return clamp(c, vec3f(0.0), vec3f(1.0));
}`,
        filmic: /* wgsl */ `
fn uncharted2Tonemap(x: vec3f) -> vec3f {
    return ((x * (0.15 * x + 0.10 * 0.50) + 0.20 * 0.02) / (x * (0.15 * x + 0.50) + 0.20 * 0.30)) - vec3f(0.02 / 0.30);
}
fn toneMap(color: vec3f) -> vec3f {
    let c = uncharted2Tonemap(color * ${e});
    return c / uncharted2Tonemap(vec3f(11.2));
}`,
        hejl: /* wgsl */ `
fn toneMap(color: vec3f) -> vec3f {
    let h = max(vec3f(0.0), color * ${e} - vec3f(0.004));
    return (h * ((1.25 * 0.22) * h + 1.25 * vec3f(0.1 * 0.3)) + 1.25 * vec3f(0.2 * 0.01)) /
        (h * (0.22 * h + vec3f(0.3)) + vec3f(0.2 * 0.3)) -
        1.25 * vec3f(0.01 / 0.3);
}`,
        neutral: /* wgsl */ `
fn toneMap(col: vec3f) -> vec3f {
    var color = col * ${e};
    let startCompression = 0.8 - 0.04;
    let desaturation = 0.15;
    let x = min(color.r, min(color.g, color.b));
    let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
    color -= vec3f(offset);
    let peak = max(color.r, max(color.g, color.b));
    if (peak < startCompression) {
        return color;
    }
    let d = 1.0 - startCompression;
    let newPeak = 1.0 - d * d / (peak + d - startCompression);
    color *= newPeak / peak;
    let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
    return mix(color, vec3f(newPeak), vec3f(g));
}`
    };
    return /* wgsl */ `${maps[toneMapping] ?? maps.linear}

fn decodeGamma3(raw: vec3f) -> vec3f {
    return select(pow(raw * 0.9478672986 + vec3f(0.0521327014), vec3f(2.4)), raw * 0.0773993808, raw <= vec3f(0.04045));
}

fn gammaCorrectOutput(color: vec3f) -> vec3f {
    let c = max(color, vec3f(0.0));
    return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - vec3f(0.055), c * 12.92, c <= vec3f(0.0031308));
}

fn outputColor(gammaColor: vec3f) -> vec3f {
    return gammaCorrectOutput(toneMap(decodeGamma3(gammaColor)));
}`;
};

// The editor's gaussians through splat-transform's input contract. Local
// gaussian j of a part is the layer's instance j: its static row comes from
// instanceSource, its transform from the layer matrix times its palette
// entry, its colour grade from the colour palette. Locked gaussians take the
// viewport's locked tint, as the engine export does.
const editorInputWGSL = (first: number, maxBands: number, toneMapping: string, exposure: number) => {
    const sh = SH_TEXTURES.slice(0, shTextureCount(maxBands))
        .map((name, i) => `@group(0) @binding(${first + 9 + i}) var ${name}: texture_2d<u32>;`)
        .join('\n');
    return /* wgsl */ `
struct EditorPart {
    model: mat4x4f,
    lockedColor: vec4f,
    sourceWidth: u32,
    bands: u32,
    antialiased: u32,
    pad: u32,
}

@group(0) @binding(${first}) var<storage, read> part: EditorPart;
@group(0) @binding(${first + 1}) var<storage, read> instanceSource: array<u32>;
@group(0) @binding(${first + 2}) var<storage, read> instanceFlags: array<u32>;
@group(0) @binding(${first + 3}) var<storage, read> instancePalette: array<u32>;
@group(0) @binding(${first + 4}) var transformA: texture_2d<u32>;
@group(0) @binding(${first + 5}) var transformB: texture_2d<f32>;
@group(0) @binding(${first + 6}) var splatColor: texture_2d<f32>;
@group(0) @binding(${first + 7}) var transformPalette: texture_2d<f32>;
@group(0) @binding(${first + 8}) var colorPalette: texture_2d<f32>;
${sh}

${paletteMatrixWGSL}
${paletteGradeWGSL}
${applyColorGradeWGSL}
${shWGSL(maxBands)}
${toneMapWGSL(toneMapping, exposure)}

fn editorUv(j: u32) -> vec2i {
    let row = instanceSource[j];
    return vec2i(i32(row % part.sourceWidth), i32(row / part.sourceWidth));
}

fn editorModel(j: u32) -> mat4x4f {
    return part.model * paletteMatrix(instancePalette[j] & 0xffffu);
}

fn editorLocked(j: u32) -> bool {
    return ((instanceFlags[j >> 2u] >> ((j & 3u) * 8u)) & 2u) != 0u;
}

fn inputGaussian(j: u32) -> InputGaussian {
    let uv = editorUv(j);
    let a = textureLoad(transformA, uv, 0);
    let b = textureLoad(transformB, uv, 0);
    let model = editorModel(j);
    let world = model * vec4f(bitcast<vec3f>(a.xyz), 1.0);
    // the quaternion's x and y are packed in a.w, z in b.w, w implied
    let xy = unpack2x16float(a.w);
    let xyz = vec3f(xy, b.w);
    let grade = paletteGrade(instancePalette[j] >> 16u);
    var alpha = clamp(textureLoad(splatColor, uv, 0).a * grade.alpha, 0.0, 1.5625);
    if (editorLocked(j)) {
        alpha *= part.lockedColor.a;
    }
    var g: InputGaussian;
    g.center = world.xyz;
    g.valid = true;
    g.rotation = vec4<f32>(sqrt(max(0.0, 1.0 - dot(xyz, xyz))), xyz);
    g.scale = b.xyz;
    g.transform = mat3x3<f32>(model[0].xyz, model[1].xyz, model[2].xyz);
    g.opacity = alpha;
    g.antialiased = part.antialiased != 0u;
    return g;
}

fn inputColor(j: u32, dir: vec3<f32>) -> vec3<f32> {
    let uv = editorUv(j);
    var color = textureLoad(splatColor, uv, 0).rgb;
    if (part.bands > 0u) {
        let model = editorModel(j);
        let local = normalize(transpose(mat3x3f(model[0].xyz, model[1].xyz, model[2].xyz)) * dir);
        color += evaluateSH(uv, local, part.bands);
    }
    let grade = paletteGrade(instancePalette[j] >> 16u);
    var graded = applyColorGrade(color, grade.row0, grade.row1, grade.row2);
    if (editorLocked(j)) {
        graded *= part.lockedColor.rgb;
    }
    // clamped at zero before the output transform, as the viewport's projector does
    return outputColor(max(graded, vec3f(0.0)));
}
`;
};

type ReferenceProjection = 'pinhole' | 'equirect' | 'ortho';

type ReferenceOptions = {
    width: number;
    height: number;
    projection: ReferenceProjection;
    // RGBA in [0, 1]; alpha 0 for a transparent background
    background: { r: number; g: number; b: number; a: number };
};

// how an export samples depth of field and motion blur
type ReferenceSampling = {
    // an adaptive quality target, or a fixed sample count
    quality: SamplingQuality | number;
    // depth of field: lens f-number (undefined = off) and focus distance in world units
    fStop?: number;
    focusDistance?: number;
    // motion blur: the shutter's fraction of the frame interval (0 = off)
    shutter?: number;
};

// a camera pose at one instant, in the editor's world space
type CameraPose = {
    position: Vec3;
    forward: Vec3;
    up: Vec3;
    // vertical field of view in radians (pinhole) or half the image height (ortho)
    fovY: number;
    orthoHeight: number;
    near: number;
};

// lens radius for an f-number: a 35mm full-frame sensor (0.024 units tall)
// behind a lens of the camera's vertical field of view
const SENSOR_HEIGHT = 0.024;

const forwardAxis = new Vec3(0, 0, -1);
const upAxis = new Vec3(0, 1, 0);

class ReferenceRenderer {
    private scene: Scene;
    private events: Events;
    private device: GraphicsDevice;
    private options: ReferenceOptions;
    private renderer: GaussianRenderer | null = null;
    private maxBands = -1;
    // what the renderer's shaders were built for: band count, tone mapping, exposure, sort
    private built = '';
    private partBuffers: StorageBuffer[] = [];
    private dummy: Texture;
    // the layers and instance counts the renderer was prepared for
    private prepared: { splat: Splat; count: number; source: unknown; palettes: unknown[] }[] = [];

    constructor(scene: Scene, events: Events, options: ReferenceOptions) {
        this.scene = scene;
        this.events = events;
        this.device = scene.graphicsDevice;
        this.options = options;
        // bound in place of SH textures a layer with fewer bands lacks
        this.dummy = new Texture(this.device, {
            name: 'reference-sh-dummy',
            width: 1,
            height: 1,
            format: PIXELFORMAT_RGBA32U,
            mipmaps: false
        });
    }

    // the layers an export draws
    private visibleSplats() {
        return (this.scene.getElementsByType(ElementType.splat) as Splat[]).filter(
            (splat) => splat.visible && splat.numSplats > 0
        );
    }

    get projection(): ReferenceProjection {
        return this.options.projection;
    }

    // bring the renderer up to date with the scene: rebuilt when the layers,
    // their instance counts, their static resources (a sequence frame swaps the
    // resource) or their palette textures (replaced when a palette grows)
    // changed, since parts bind their resources only when prepared; else just
    // the per-part constants refreshed
    async sync() {
        const splats = this.visibleSplats();
        // fail with the reason up front rather than a WebGPU binding error mid-render
        const limits = (this.device as GraphicsDevice & { limits?: GPUSupportedLimits }).limits;
        const maxBytes = Math.min(limits?.maxStorageBufferBindingSize ?? 2 ** 27, limits?.maxBufferSize ?? 2 ** 28);
        const maxSplats = Math.floor(maxBytes / CACHE_RECORD_BYTES);
        const total = splats.reduce((sum, splat) => sum + splat.numSplats, 0);
        if (total > maxSplats) {
            throw new Error(
                `This GPU can render at most ${maxSplats.toLocaleString()} splats here, and the visible layers hold ${total.toLocaleString()}. Hide some layers and try again.`
            );
        }
        // every layer's full colour detail: the viewport's SH band limit only
        // speeds the viewport up
        const bands = splats.reduce((max, splat) => Math.max(max, splat.resource.shBands), 0);
        // the camera's tone mapping and the scene's exposure, as the viewport shows them
        const toneMapping = this.events.invoke('camera.tonemapping') as string;
        const exposure = this.scene.app.scene.exposure;
        const built = `${bands} ${toneMapping} ${exposure}`;
        const palettes = (splat: Splat) => [splat.transformPalette.texture, splat.colorPalette.texture];
        const same =
            this.renderer &&
            built === this.built &&
            splats.length === this.prepared.length &&
            splats.every(
                (splat, i) =>
                    this.prepared[i].splat === splat &&
                    this.prepared[i].count === splat.numSplats &&
                    this.prepared[i].source === splat.resource &&
                    this.prepared[i].palettes.every((texture, k) => texture === palettes(splat)[k])
            );

        for (const splat of splats) splat.instances.flush();

        if (!same) {
            this.releaseParts();
            if (!this.renderer || built !== this.built) {
                this.renderer?.destroy();
                this.renderer = new GaussianRenderer(this.device, this.input(bands, toneMapping, exposure, []), {
                    projection: this.options.projection,
                    width: this.options.width,
                    height: this.options.height,
                    background: this.options.background,
                    // distance from the camera, the viewport's default order (its
                    // sort setting is a viewport choice)
                    radialSort: true
                });
                this.maxBands = bands;
                this.built = built;
            }
            const parts = splats.map((splat) => this.part(splat, bands));
            this.prepared = splats.map((splat) => ({
                splat,
                count: splat.numSplats,
                source: splat.resource,
                palettes: palettes(splat)
            }));
            await this.renderer.prepare(parts);
        } else {
            splats.forEach((splat, i) => this.writePart(this.partBuffers[i], splat));
        }
    }

    private input(maxBands: number, toneMapping: string, exposure: number, parts: GaussianInputPart[]): GaussianInput {
        const S = SHADERSTAGE_COMPUTE;
        return {
            wgsl: (first: number) => editorInputWGSL(first, maxBands, toneMapping, exposure),
            bindings: () => [
                new BindStorageBufferFormat('part', S, true),
                new BindStorageBufferFormat('instanceSource', S, true),
                new BindStorageBufferFormat('instanceFlags', S, true),
                new BindStorageBufferFormat('instancePalette', S, true),
                new BindTextureFormat('transformA', S, undefined, SAMPLETYPE_UINT, false),
                new BindTextureFormat('transformB', S, undefined, SAMPLETYPE_FLOAT, false),
                new BindTextureFormat('splatColor', S, undefined, SAMPLETYPE_FLOAT, false),
                new BindTextureFormat('transformPalette', S, undefined, SAMPLETYPE_UNFILTERABLE_FLOAT, false),
                new BindTextureFormat('colorPalette', S, undefined, SAMPLETYPE_UNFILTERABLE_FLOAT, false),
                ...SH_TEXTURES.slice(0, shTextureCount(maxBands)).map(
                    (name) => new BindTextureFormat(name, S, undefined, SAMPLETYPE_UINT, false)
                )
            ],
            parts
        };
    }

    // one layer as an input part: its constants buffer and its resources
    private part(splat: Splat, maxBands: number): GaussianInputPart {
        const buffer = new StorageBuffer(this.device, PART_FLOATS * 4, BUFFERUSAGE_COPY_DST);
        this.partBuffers.push(buffer);
        this.writePart(buffer, splat);
        const { resource, instances } = splat;
        const bound = shTextureCount(maxBands);
        const own = shTextureCount(resource.shBands);
        return {
            count: splat.numSplats,
            bind: (compute: Compute) => {
                compute.setParameter('part', buffer);
                compute.setParameter('instanceSource', instances.instanceSource);
                compute.setParameter('instanceFlags', instances.instanceFlags);
                compute.setParameter('instancePalette', instances.instancePalette);
                compute.setParameter('transformA', resource.getTexture('transformA'));
                compute.setParameter('transformB', resource.getTexture('transformB'));
                compute.setParameter('splatColor', resource.getTexture('splatColor'));
                compute.setParameter('transformPalette', splat.transformPalette.texture);
                compute.setParameter('colorPalette', splat.colorPalette.texture);
                for (let i = 0; i < bound; i++) {
                    const name = SH_TEXTURES[i];
                    compute.setParameter(name, i < own ? resource.getTexture(name) : this.dummy);
                }
            }
        };
    }

    private writePart(buffer: StorageBuffer, splat: Splat) {
        const data = new Float32Array(PART_FLOATS);
        const words = new Uint32Array(data.buffer);
        data.set(splat.entity.getWorldTransform().data, 0);
        const locked = this.events.invoke('lockedClr') as Color;
        data.set([locked.r, locked.g, locked.b, locked.a], 16);
        words[20] = splat.resource.textureDimensions.x;
        words[21] = splat.resource.shBands;
        words[22] =
            effectiveModel(splat.resource.model, this.events.invoke('view.antiAlias')) === 'antialiased' ? 1 : 0;
        buffer.write(0, data, 0, PART_FLOATS);
    }

    // the editor camera's current pose, framed for the export's aspect ratio
    currentPose(levelHorizon = true): CameraPose {
        const camera = this.scene.camera;
        const rotation = new Quat();
        if (this.options.projection === 'equirect' && levelHorizon) {
            // supersplat cameras never roll: level is the camera's yaw alone
            rotation.setFromEulerAngles(0, camera.azim, 0);
        } else {
            rotation.copy(camera.mainCamera.getRotation());
        }
        return this.framedPose(
            camera.mainCamera.getPosition().clone(),
            rotation.transformVector(forwardAxis, new Vec3()),
            rotation.transformVector(upAxis, new Vec3()),
            camera.fov
        );
    }

    // a pose of the camera animation track, framed as currentPose frames the
    // camera, without moving the camera: looking at the track's target with no
    // roll (as supersplat cameras never roll), level for a level panorama
    trackPose(pose: TrackPose, levelHorizon = true): CameraPose {
        const forward = new Vec3().sub2(pose.target, pose.position);
        if (this.options.projection === 'equirect' && levelHorizon) {
            forward.y = 0;
        }
        forward.normalize();
        const right = new Vec3().cross(forward, upAxis).normalize();
        const up = new Vec3().cross(right, forward).normalize();
        return this.framedPose(pose.position.clone(), forward, up, pose.fov);
    }

    // a camera position and orientation framed for the export: the vertical
    // field of view from the editor's (which spans the larger image axis), the
    // ortho height and the near plane
    private framedPose(position: Vec3, forward: Vec3, up: Vec3, fovDegrees: number): CameraPose {
        const camera = this.scene.camera;
        const { width, height, projection } = this.options;
        const fov = (fovDegrees * Math.PI) / 180;
        const fovY = width > height ? 2 * Math.atan((Math.tan(fov / 2) * height) / width) : fov;
        // ortho height follows the same rule: undo the viewport's aspect, apply the export's
        const target = camera.targetSize;
        const viewportFactor = target.width > target.height ? target.height / target.width : 1;
        const exportFactor = width > height ? height / width : 1;
        // the camera's near plane is fitted to the scene along its view; a
        // panorama sees every direction, so it clips at the scene's bounding
        // sphere instead, as the engine's 360 capture does
        let near = camera.near;
        if (projection === 'equirect') {
            const boundRadius = this.scene.bound.halfExtents.length();
            const dist = new Vec3().sub2(this.scene.bound.center, position).length();
            near = Math.max(1e-6, dist < boundRadius ? (dist + boundRadius) / (1024 * 16) : dist - boundRadius);
        }
        return {
            position,
            forward,
            up,
            fovY,
            orthoHeight: (camera.camera.orthoHeight / viewportFactor) * exportFactor,
            near
        };
    }

    // the rasterizer camera for a pose
    renderCamera(pose: CameraPose, focusDistance?: number): RenderCamera {
        const { width, height, projection } = this.options;
        return {
            projection,
            position: pose.position.clone(),
            target: pose.position.clone().add(pose.forward),
            up: pose.up.clone(),
            fovY: projection === 'pinhole' ? pose.fovY : 0,
            orthoHeight: projection === 'ortho' ? pose.orthoHeight : undefined,
            width,
            height,
            near: pose.near,
            focusDistance
        };
    }

    // render one frame. poseAt(t) gives the camera at shutter fraction t in
    // [0, 1); with motion blur off it is only asked for t = 0.5. options abort
    // it between samples and report the frame so far
    async renderFrame(poseAt: (t: number) => CameraPose, sampling: ReferenceSampling, options?: RenderOptions) {
        if (!this.renderer) {
            throw new Error('ReferenceRenderer: sync before rendering');
        }
        const lens = this.options.projection === 'pinhole' && sampling.fStop !== undefined;
        const motion = (sampling.shutter ?? 0) > 0;
        const frame: FrameSampling = {
            camera: (t, x, y) => {
                const pose = poseAt(t);
                const camera = this.renderCamera(pose, lens ? sampling.focusDistance : undefined);
                if (!lens) return camera;
                const radius = SENSOR_HEIGHT / (4 * sampling.fStop * Math.tan(pose.fovY * 0.5));
                return lensCamera(camera, radius, x, y);
            },
            motion,
            lens,
            ...(typeof sampling.quality === 'number' ? { samples: sampling.quality } : { quality: sampling.quality })
        };
        // Hold the GPU profiler off for the render. Its timestamp slots are
        // recycled only when a frame renders, and none does while the view is
        // still, so the render's passes would use them all up and be counted
        // into the next frame's timing. The request applies at the next frame
        // start, so the profiler is switched off directly too; frames re-enable
        // it once the hold is released.
        const profiler = this.device.gpuProfiler;
        this.scene.profilerHold++;
        profiler.enabled = false;
        (profiler as unknown as { _enabled: boolean })._enabled = false;
        try {
            return await this.renderer.renderFrame(frame, options);
        } finally {
            this.scene.profilerHold--;
        }
    }

    private releaseParts() {
        this.partBuffers.forEach((buffer) => buffer.destroy());
        this.partBuffers = [];
        this.prepared = [];
    }

    destroy() {
        this.renderer?.destroy();
        this.renderer = null;
        this.releaseParts();
        this.dummy.destroy();
    }
}

export { ReferenceRenderer, type CameraPose, type ReferenceProjection, type ReferenceSampling };
