import type { GraphicsDevice, WebgpuGraphicsDevice } from 'playcanvas';
import {
    BLEND_NONE,
    BLEND_NORMAL,
    BLEND_PREMULTIPLIED,
    BUFFERUSAGE_COPY_DST,
    BUFFERUSAGE_COPY_SRC,
    CULLFACE_NONE,
    FUNC_EQUAL,
    FUNC_LESS,
    PIXELFORMAT_R32U,
    PIXELFORMAT_RGBA32U,
    PRIMITIVE_TRIANGLES,
    SAMPLETYPE_DEPTH,
    SAMPLETYPE_FLOAT,
    SAMPLETYPE_UINT,
    SAMPLETYPE_UNFILTERABLE_FLOAT,
    SEMANTIC_POSITION,
    SHADERLANGUAGE_WGSL,
    SHADERSTAGE_COMPUTE,
    UNIFORMTYPE_FLOAT,
    UNIFORMTYPE_INT,
    UNIFORMTYPE_MAT4,
    UNIFORMTYPE_UINT,
    UNIFORMTYPE_UVEC4,
    UNIFORMTYPE_VEC2,
    UNIFORMTYPE_VEC3,
    UNIFORMTYPE_VEC4,
    BindGroupFormat,
    BindStorageBufferFormat,
    BindStorageTextureFormat,
    BindTextureFormat,
    BindUniformBufferFormat,
    BlendState,
    Camera,
    Compute,
    ComputeRadixSort,
    Entity,
    Mat4,
    Mesh,
    MeshInstance,
    Shader,
    ShaderMaterial,
    StorageBuffer,
    Texture,
    UniformBufferFormat,
    UniformFormat,
    Vec2
} from 'playcanvas';

import type { CameraFrame } from './camera';
import { createGradeTerms, gradeRows, gradeTerms } from './color-grade';
import type { GradeParams } from './color-grade';
import { maskByteSize } from './data-processor/histogram-config';
import { effectiveModel } from './editor-splat-resource';
import type { Scene } from './scene';
import { footprintIntersect } from './shaders/footprint-intersect-shader';
import { projectedSplatDepthReduce } from './shaders/projected-splat-depth-reduce-shader';
import { projectedSplatIndirectArgs } from './shaders/projected-splat-indirect-args-shader';
import { projectedSplatProjector } from './shaders/projected-splat-projector-shader';
import { fragmentShader, vertexShader } from './shaders/projected-splat-shader';
import {
    projectedSplatVisibility,
    projectedSplatVisibilitySample,
    projectedSplatVisibilityTail
} from './shaders/projected-splat-visibility-shader';
import {
    fragmentShader as centersFragmentShader,
    vertexShader as centersVertexShader
} from './shaders/splat-centers-shader';
import type { Splat } from './splat';

const INSTANCE_SIZE = 128;
const WORKGROUP_SIZE = 256;
const ENTRY_ALIGNMENT = 256;

// significant bits in a sort key: sortKeys stores (~depth) >> 12, so the top 12
// bits are always zero and sorting more than this cannot change the ordering
const SORT_KEY_BITS = 20;

// the id pass's inputs (see updateIdPass): the view-projection, the target
// size and the draw settings that decide which footprints it rasterises
const ID_KEY_SIZE = 29;

// centres mode, x-ray off: the share of a gaussian, weighted by its falloff,
// that must be unoccluded for its centre to show and be picked (see
// projectedSplatVisibilitySample)
const VISIBLE_CUTOFF = 0.3;

// the contribution cull on stochastic frames steps from zero to this floor and
// never above this ceiling (alpha * area in pixels), at most once per interval:
// a frame's span reports several frames after the threshold that produced it,
// so stepping every report overshoots. The ceiling is deliberately low: the
// mass of an opaque splat at the 2 px size cull is ~pi, so 1 never removes an
// opaque splat the size cull kept and only thins faint content (a 3 px splat
// below alpha 0.14). A ceiling of 8 culled 88% of the Bowes aerial survivors
// and doubled the error against the sorted frame; 1 costs ~2 RMS for -26% gpu
const MOTION_CONTRIBUTION_STEP = 0.05;
const MOTION_CONTRIBUTION_MAX = 1;
const MOTION_STEP_MS = 50;

// the occlusion cull's max-depth map: pixels per block. The projector gathers
// one or two blocks around a splat's centre and skips wider footprints, so
// this also bounds what it tests. Measured on the Bowes facade: 4 px blocks
// culled 26% of survivors, 8 px 41% - the footprint bound outweighs the
// statistical power of a smaller block
const OCCLUSION_BLOCK = 8;

const roundUp = (value: number, alignment: number) => Math.ceil(value / alignment) * alignment;

// projector viewMode values for Scene.viewOverride
const VIEW_MODES = { property: 1, selection: 2, layers: 3, shaded: 4 };

// a float's bit pattern as an int, for the log-spaced sort keys
const floatBits = new Float32Array(1);
const floatBitsI32 = new Int32Array(floatBits.buffer);
const toFloatBits = (value: number) => {
    floatBits[0] = value;
    return floatBitsI32[0];
};

type ProjectorVariant = {
    shader: Shader;
    bindGroupFormat: BindGroupFormat;
    uniformBufferFormat: UniformBufferFormat;
};

type Placement = {
    splat: Splat;
    count: number;
    entryBase: number;
    // entries reserved in the global cache. Always >= count and never shrinks, so
    // removing instances doesn't force a realloc of the whole cache; the projector
    // dispatches over the reservation and invalidates the tail
    entryCapacity: number;
    // first instance of this placement's group within the splat's instance list
    instanceBase: number;
    // each placement owns its Compute: a Compute's uniform buffer is a single
    // persistent GPU buffer written at dispatch-record time, so sharing one
    // instance would make every dispatch of the frame read the uniforms of the
    // last placement recorded
    compute: Compute | null;
    bands: number;
};

type ProjectedRendererStats = {
    placements: number;
    projectedSplats: number;
    sourceBytes: number;
    editingBytes: number;
    cacheBytes: number;
    keyBytes: number;
    estimatedRadixBytes: number;
    totalTransientBytes: number;
    totalSplatGpuBytes: number;
    submissionCpuMs: number;
    gpuFrameMs: number;
    motionContribution: number;
    occlusionActive: boolean;
};

const createQuadMesh = (device: GraphicsDevice) => {
    const positions = new Float32Array(INSTANCE_SIZE * 4 * 3);
    const indices = new Uint32Array(INSTANCE_SIZE * 6);
    for (let i = 0; i < INSTANCE_SIZE; ++i) {
        positions.set([-1, -1, i, 1, -1, i, 1, 1, i, -1, 1, i], i * 12);
        const vertex = i * 4;
        indices.set([vertex, vertex + 1, vertex + 2, vertex, vertex + 2, vertex + 3], i * 6);
    }

    const mesh = new Mesh(device);
    mesh.setPositions(positions, 3);
    mesh.setIndices(indices);
    mesh.update(PRIMITIVE_TRIANGLES);
    return mesh;
};

class ProjectedSplatRenderer {
    private readonly scene: Scene;
    private readonly device: GraphicsDevice;
    private readonly placements: Placement[] = [];
    private readonly variants = new Map<number, ProjectorVariant>();
    // the colour panel's pending grade, packed as three vec4 rows; reused per frame
    private readonly previewTerms = createGradeTerms();
    private readonly previewRows = new Float32Array(12);
    private readonly shaderProjection = new Mat4();
    private readonly viewProjection = new Mat4();
    private readonly dispatchSize = new Vec2();
    private readonly sorter: ComputeRadixSort;
    private readonly material: ShaderMaterial;
    private readonly mesh: Mesh;
    private readonly meshInstance: MeshInstance;
    private readonly entity: Entity;
    // the centres overlay: a second draw of the same quad mesh over the compact
    // list - survivors plus the size-culled tail - on the centres layer
    private readonly centersMaterial: ShaderMaterial;
    private readonly centersMeshInstance: MeshInstance;
    // faded unselected centres: centersMaterial turns depth-only and this pass
    // blends the colour of the centre that won each pixel (see the constructor)
    private readonly centersFadeMaterial: ShaderMaterial;
    private readonly centersFadeMeshInstance: MeshInstance;
    private centersFaded = false;
    private readonly centersEntity: Entity;

    private sortKeys: StorageBuffer | null = null;
    // entry index per compact slot: the sort payload, and what the stochastic draw
    // reads directly. Keeping the entry index means gaussian ids are unchanged by
    // compaction, so picking, rings and the stochastic dither all still work
    private compactEntries: StorageBuffer | null = null;
    // two u32 the projector atomically appends into: the survivor count, consumed
    // by the indirect draw args, the sort's element count and the vertex shader's
    // bounds check, then the size-culled tail kept for the centres overlay
    private splatCounter: StorageBuffer | null = null;
    private argsCompute: Compute | null = null;
    private argsShader: Shader | null = null;
    private argsBindGroupFormat: BindGroupFormat | null = null;
    private footprintCompute: Compute | null = null;
    private footprintShader: Shader | null = null;
    private footprintBindGroupFormat: BindGroupFormat | null = null;
    private footprintOutput: StorageBuffer | null = null;
    private footprintIntervals: StorageBuffer | null = null;
    // indirect draw slot claimed by the last rendered frame. Draw commands are
    // bound per frame, so the pick passes - which render on user input, outside a
    // frame - have to re-arm them from the same slot
    private drawSlot = -1;
    private cacheA: Texture | null = null;
    private cacheB: Texture | null = null;
    private cacheWidth = 1;
    private cacheHeight = 1;
    private capacity = 0;
    private layoutDirty = true;
    private submissionCpuMs = 0;
    private stochastic = false;
    private overdraw = false;
    // contribution cull on stochastic frames, adapted from each stochastic
    // frame's gpu span toward motionBudgetMs: raised while frames run over the
    // budget, relaxed toward zero when they have headroom. It is a lossy motion
    // LOD, bounded by MOTION_CONTRIBUTION_MAX; the settled frame never culls
    // this way. Console-tweakable like scene.autoEngageMs
    motionBudgetMs = 12;
    private motionContribution = 0;
    private motionStepTime = 0;
    // occlusion cull on stochastic frames (see the projector shader). After a
    // stochastic splat pass, Camera's depth-reduce pass folds the depth buffer
    // into one max depth per block (reduceDepth), and the next stochastic
    // frame's projector tests splats against it through the matrices kept
    // here. A sorted frame writes no splat depth, so it invalidates the map.
    // The switch is console-tweakable, for measuring the cull
    occlusionCull = true;
    private depthMax: StorageBuffer | null = null;
    private depthReduceCompute: Compute | null = null;
    private depthReduceShader: Shader | null = null;
    private depthReduceBindGroupFormat: BindGroupFormat | null = null;
    private depthReduceSubgroups = false;
    // the visibility bits (scatterVisibility): one bit per cache entry, set
    // where a gaussian of the selected layer owns a pixel of the id pass's
    // target, which is the gaussian a visible-surface drag there would select.
    // With x-ray off the unselected markers draw for those gaussians alone, so
    // the markers show what a drag could select. The id pass runs before the
    // splat pass, so every marker draws from this frame's bits
    private visibleBits: StorageBuffer;
    // this frame's: whether the bits are being written (staged by render for
    // scatterVisibility)
    private frameFilterVisible = false;
    // the splat material's depth test, kept while the id pass swaps it
    private idPassDepthFunc: number = FUNC_LESS;
    // whether the compact list carries the size-culled tail (the centres draw it)
    private frameTail = false;
    // the current projection's idDepthParams (see render)
    private readonly idDepthParams = [0, 0, 0, 0];
    // centres mode: the id pass is stochastic and the bits come from how much
    // of each gaussian shows (projectedSplatVisibilitySample) rather than from
    // owning any pixel; rings keep the deterministic pass. With the selected
    // layer's entry range, staged for scatterVisibility
    private frameStochasticIds = false;
    private frameRangeBase = 0;
    private frameRangeCount = 0;
    // whether a pick has the material's stochastic id variant set (preparePick)
    private pickStochastic = false;
    // a centres pick's bits, apart from the display's (pickVisibility)
    private pickBits: StorageBuffer | null = null;
    // The id pass runs only when its bits could differ from the last ones
    // it produced (updateIdPass): the view, the target, the drawn set or a
    // layer's gaussians changed. While the camera or a layer keeps moving it
    // is skipped and the markers hold the bits from where the move began; the
    // frame the scene settles on is owed to the scene, which renders it
    idPassOwed = false;
    private idValid = false;
    private readonly idKey = new Float64Array(ID_KEY_SIZE);
    private readonly frameIdKey = new Float64Array(ID_KEY_SIZE);
    private idTexture: Texture | null = null;
    private contentVersion = 0;
    private idContentVersion = -1;
    private prevMoved = false;
    private visibilityCompute: Compute | null = null;
    private visibilityShader: Shader | null = null;
    private visibilityBindGroupFormat: BindGroupFormat | null = null;
    private visibilityTailCompute: Compute | null = null;
    private visibilityTailShader: Shader | null = null;
    private visibilityTailBindGroupFormat: BindGroupFormat | null = null;
    private visibilitySampleCompute: Compute | null = null;
    private visibilitySampleShader: Shader | null = null;
    private visibilitySampleBindGroupFormat: BindGroupFormat | null = null;
    private readonly occlusionBlocks = new Vec2();
    private prevValid = false;
    private readonly prevViewProjection = new Mat4();
    private readonly prevView = new Mat4();
    private prevClipZ = [0, 0, 0, 0];
    private readonly prevViewport = new Vec2();
    private readonly prevFocal = new Vec2();
    // this frame's, staged by render() for reduceDepth to promote
    private frameStochastic = false;
    private frameWarped = false;
    private readonly frameView = new Mat4();
    private frameClipZ = [0, 0, 0, 0];
    private readonly frameFocal = new Vec2();

    constructor(scene: Scene) {
        this.scene = scene;
        this.device = scene.graphicsDevice;

        // indirect only: the survivor count lives on the gpu, so every sort this
        // renderer issues is an indirect dispatch
        this.sorter = new ComputeRadixSort(this.device, { indirect: true });
        this.splatCounter = new StorageBuffer(this.device, 8, BUFFERUSAGE_COPY_SRC | BUFFERUSAGE_COPY_DST);
        this.visibleBits = new StorageBuffer(this.device, 4, BUFFERUSAGE_COPY_SRC | BUFFERUSAGE_COPY_DST);

        // the edits that can change which gaussians own pixels: their state
        // (removal, locks, the selection), positions, opacity, a layer's
        // visibility or transform
        for (const name of [
            'splat.stateChanged',
            'splat.positionsChanged',
            'splat.colorsChanged',
            'splat.visibility',
            'splat.moved'
        ]) {
            scene.events.on(name, () => {
                this.contentVersion++;
            });
        }

        this.material = new ShaderMaterial({
            uniqueName: 'ProjectedSplatMaterial',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexWGSL: vertexShader,
            fragmentWGSL: fragmentShader,
            fragmentOutputTypes: ['vec4', 'vec4', 'vec4']
        });
        this.material.blendType = BLEND_PREMULTIPLIED;
        this.material.cull = CULLFACE_NONE;
        this.material.depthWrite = false;
        this.material.depthTest = true;
        this.material.setParameter('cacheWidth', 1);
        this.material.setParameter('viewportSize', [1, 1, 2, 2]);
        this.material.setParameter('clipZParams', [0, 0, 0, 0]);
        this.material.setParameter('pickBase', 0);
        this.material.setParameter('pickCount', 0);
        this.material.setParameter('pickOp', 2);
        this.material.setParameter('outlineMode', 0);
        this.material.setParameter('selectionUnderlay', 1);
        this.material.setParameter('showGaussians', 1);
        this.material.setParameter('showSelectedGaussians', 0);
        this.material.setParameter('ringSize', 0);
        this.material.setParameter('ringMask', 0);
        this.material.setParameter('ringColor', [0, 0, 0, 0]);
        this.material.setParameter('selectedRingColor', [0, 0, 0, 0]);
        this.material.setParameter('ringsBase', 0);
        this.material.setParameter('ringsCount', 0);
        this.material.setParameter('ringOpacity', 1);
        this.material.setParameter('pickMode', 0);
        this.material.setParameter('pickFootprint', 1);
        this.material.setParameter('warpStrength', 0);
        this.material.setParameter('cameraParams', [0, 1, 0, 0]);
        this.material.update();

        this.mesh = createQuadMesh(this.device);
        this.meshInstance = new MeshInstance(this.mesh, this.material, null);
        this.meshInstance.cull = false;
        this.meshInstance.setInstancing(true, false);
        this.meshInstance.instancingCount = 0;

        this.entity = new Entity('projectedSplatRenderer');
        this.entity.addComponent('render', {
            meshInstances: [this.meshInstance],
            layers: [scene.splatLayer.id]
        });
        this.entity.enabled = false;
        scene.app.root.addChild(this.entity);

        // opaque and depth resolved: centres own the depth buffer of their layer,
        // so each pixel keeps the frontmost centre whatever order they draw in.
        // Blending them instead makes the result order-dependent - a pixel takes
        // one blend or several depending on which centre reached it first - which
        // reads as patches of differing density across a large scene. FUNC_LESS
        // matters: the LESSEQUAL default admits every coincident fragment, putting
        // the overdraw cost straight back
        this.centersMaterial = new ShaderMaterial({
            uniqueName: 'ProjectedSplatCentersMaterial',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexWGSL: centersVertexShader,
            fragmentWGSL: centersFragmentShader
        });
        this.centersMaterial.blendType = BLEND_NONE;
        this.centersMaterial.cull = CULLFACE_NONE;
        this.centersMaterial.depthWrite = true;
        this.centersMaterial.depthTest = true;
        this.centersMaterial.depthFunc = FUNC_LESS;
        this.centersMaterial.update();

        this.centersMeshInstance = new MeshInstance(this.mesh, this.centersMaterial, null);
        this.centersMeshInstance.cull = false;
        this.centersMeshInstance.setInstancing(true, false);

        // unselected centres faded below full opacity stay as cheap as opaque
        // ones with a depth prepass: centersMaterial stops writing colour (it
        // stays in the layer's opaque step), so it leaves only the frontmost
        // centre's depth in each pixel, and this transparent-step pass blends
        // only the centres at that depth - one per pixel, or the few in an exact
        // tie - instead of every centre, which stalls on blend contention with
        // millions of centres zoomed out
        this.centersFadeMaterial = new ShaderMaterial({
            uniqueName: 'ProjectedSplatCentersMaterial',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexWGSL: centersVertexShader,
            fragmentWGSL: centersFragmentShader
        });
        this.centersFadeMaterial.blendType = BLEND_NORMAL;
        this.centersFadeMaterial.cull = CULLFACE_NONE;
        this.centersFadeMaterial.depthWrite = false;
        this.centersFadeMaterial.depthTest = true;
        this.centersFadeMaterial.depthFunc = FUNC_EQUAL;
        this.centersFadeMaterial.update();

        this.centersFadeMeshInstance = new MeshInstance(this.mesh, this.centersFadeMaterial, null);
        this.centersFadeMeshInstance.cull = false;
        this.centersFadeMeshInstance.setInstancing(true, false);
        this.centersFadeMeshInstance.visible = false;

        this.centersEntity = new Entity('projectedSplatCenters');
        this.centersEntity.addComponent('render', {
            meshInstances: [this.centersMeshInstance, this.centersFadeMeshInstance],
            layers: [scene.centersLayer.id]
        });
        this.centersEntity.enabled = false;
        scene.app.root.addChild(this.centersEntity);

        // diagnostics hook, not consumed by the ui: invoke it from the console
        scene.events.function('splat.projectedRendererStats', () => this.stats);
    }

    add(splat: Splat) {
        // one placement per instance group; a group is a contiguous run of
        // instances sharing a static source, and there is exactly one until
        // cloning can mix sources into a single splat
        this.placements.push({
            splat,
            count: splat.instances.count,
            entryBase: 0,
            entryCapacity: 0,
            instanceBase: 0,
            compute: null,
            bands: -1
        });
        this.layoutDirty = true;
    }

    remove(splat: Splat) {
        const index = this.placements.findIndex((placement) => placement.splat === splat);
        if (index !== -1) {
            this.placements[index].compute?.destroy();
            this.placements.splice(index, 1);
            this.layoutDirty = true;
        }
    }

    // pick up a change in a splat's live instance count. called after every edit,
    // so it must stay a no-op when nothing moved
    replace(splat: Splat) {
        const placement = this.placements.find((item) => item.splat === splat);
        if (placement && placement.count !== splat.instances.count) {
            placement.count = splat.instances.count;
            this.layoutDirty = true;
        }
    }

    // Project and sort once, outside the frame loop, for selection or a depth pick. The pick
    // composites front to back, which only means anything in sorted order, and a
    // stochastic frame leaves the compact list in atomicAdd order. Projection and
    // sort are global - which splat is being picked is a shader-side filter - so
    // one call covers a whole multi-splat pick. It also refreshes the indirect
    // args, so the pick draw no longer leans on the previous frame's.
    // The caller sets the engine camera to the gesture's frame (Camera.withFrame);
    // size overrides the target size the projection is laid out for.
    renderSortedForPick(size?: { width: number; height: number }) {
        this.render(true, size);
    }

    // footprint is the gesture's selection footprint, passed in rather than
    // read live so toggling it can't change a finished stroke. stochastic
    // renders the id pick as the stochastic id pass (pickVisibility)
    preparePick(splat: Splat, pickOp: number, depth: boolean, footprint: number, stochastic = false) {
        this.setPickStochastic(stochastic);
        if (this.drawSlot >= 0) {
            this.meshInstance.setIndirect(null, this.drawSlot, 1);
        }
        const placement = this.placements.find((item) => item.splat === splat);
        this.material.setParameter('pickBase', placement?.entryBase ?? 0);
        this.material.setParameter('pickCount', placement?.count ?? 0);
        this.material.setParameter('pickOp', pickOp);
        this.material.setParameter('pickMode', depth ? 1 : 0);
        // id picks select by the footprint value when it is fractional. At 0
        // (centers mode) the id pass is the full-size occlusion surface for the
        // visibility compute, and depth estimation always uses true footprints,
        // so both render at 1
        this.material.setParameter('pickFootprint', depth || footprint === 0 ? 1 : footprint);
    }

    finishPick() {
        this.setPickStochastic(false);
        this.material.setParameter('pickBase', 0);
        this.material.setParameter('pickCount', this.capacity);
        this.material.setParameter('pickOp', 2);
        this.material.setParameter('pickMode', 0);
        this.material.setParameter('pickFootprint', 1);
    }

    // finishPick runs every frame, so the variant only recompiles on a change
    private setPickStochastic(value: boolean) {
        if (value !== this.pickStochastic) {
            this.pickStochastic = value;
            this.material.setDefine('ID_STOCHASTIC', value ? '' : undefined);
            this.material.update();
        }
    }

    // Switch between the default sorted premultiplied-alpha renderer and the
    // 1 spp stochastic-transparency renderer (opaque, depth-tested, no per-frame
    // sort). Recompiles the material variant only when the mode actually
    // changes.
    private setStochastic(value: boolean) {
        if (value === this.stochastic) {
            return;
        }
        this.stochastic = value;
        this.material.setDefine('STOCHASTIC', value ? '' : undefined);
        this.material.blendType = value ? BLEND_NONE : BLEND_PREMULTIPLIED;
        this.material.depthWrite = value;
        this.material.update();
    }

    // the overdraw view keeps the sorted path's blend state and swaps the
    // fragment shader's colour for a fill count (see projected-splat-shader).
    // The define is outside the pick branch, so picks are unaffected
    private setOverdraw(value: boolean) {
        if (value === this.overdraw) {
            return;
        }
        this.overdraw = value;
        this.material.setDefine('OVERDRAW', value ? '' : undefined);
        this.material.update();
    }

    private getVariant(bands: number) {
        let variant = this.variants.get(bands);
        if (variant) {
            return variant;
        }

        const textureFormats = [
            new BindTextureFormat('transformA', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false),
            new BindTextureFormat('transformB', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_FLOAT, false),
            new BindTextureFormat('splatColor', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_FLOAT, false),
            new BindTextureFormat(
                'transformPalette',
                SHADERSTAGE_COMPUTE,
                undefined,
                SAMPLETYPE_UNFILTERABLE_FLOAT,
                false
            ),
            new BindTextureFormat('colorPalette', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UNFILTERABLE_FLOAT, false)
        ];
        if (bands > 0) {
            textureFormats.push(
                new BindTextureFormat('splatSH_1to3', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
        }
        if (bands > 1) {
            textureFormats.push(
                new BindTextureFormat('splatSH_4to7', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
            textureFormats.push(
                new BindTextureFormat('splatSH_8to11', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
        }
        if (bands > 2) {
            textureFormats.push(
                new BindTextureFormat('splatSH_12to15', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
        }
        if (bands > 3) {
            textureFormats.push(
                new BindTextureFormat('splatSH_16to19', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
            textureFormats.push(
                new BindTextureFormat('splatSH_20to23', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
            textureFormats.push(
                new BindTextureFormat('splatSH_24', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false)
            );
        }

        const uniformBufferFormat = new UniformBufferFormat(this.device, [
            new UniformFormat('numSplats', UNIFORMTYPE_UINT),
            new UniformFormat('entryBase', UNIFORMTYPE_UINT),
            new UniformFormat('entryCount', UNIFORMTYPE_UINT),
            new UniformFormat('instanceBase', UNIFORMTYPE_UINT),
            new UniformFormat('sourceWidth', UNIFORMTYPE_UINT),
            new UniformFormat('cacheWidth', UNIFORMTYPE_UINT),
            new UniformFormat('viewport', UNIFORMTYPE_VEC2),
            new UniformFormat('isOrtho', UNIFORMTYPE_UINT),
            new UniformFormat('focal', UNIFORMTYPE_VEC2),
            new UniformFormat('model', UNIFORMTYPE_MAT4),
            new UniformFormat('view', UNIFORMTYPE_MAT4),
            new UniformFormat('viewProj', UNIFORMTYPE_MAT4),
            new UniformFormat('cameraPosition', UNIFORMTYPE_VEC3),
            new UniformFormat('previewMode', UNIFORMTYPE_UINT),
            new UniformFormat('colorAlpha', UNIFORMTYPE_FLOAT),
            new UniformFormat('colorRow0', UNIFORMTYPE_VEC4),
            new UniformFormat('colorRow1', UNIFORMTYPE_VEC4),
            new UniformFormat('colorRow2', UNIFORMTYPE_VEC4),
            new UniformFormat('lockedColor', UNIFORMTYPE_VEC4),
            new UniformFormat('visible', UNIFORMTYPE_UINT),
            new UniformFormat('selectionEnabled', UNIFORMTYPE_UINT),
            new UniformFormat('pickOp', UNIFORMTYPE_INT),
            new UniformFormat('minPixelSize', UNIFORMTYPE_FLOAT),
            new UniformFormat('antiAlias', UNIFORMTYPE_UINT),
            new UniformFormat('near', UNIFORMTYPE_FLOAT),
            new UniformFormat('far', UNIFORMTYPE_FLOAT),
            new UniformFormat('radialSort', UNIFORMTYPE_UINT),
            new UniformFormat('sortKeyMinBits', UNIFORMTYPE_INT),
            new UniformFormat('sortKeyScale', UNIFORMTYPE_FLOAT),
            new UniformFormat('capacity', UNIFORMTYPE_UINT),
            new UniformFormat('keepCulled', UNIFORMTYPE_UINT),
            new UniformFormat('minContribution', UNIFORMTYPE_FLOAT),
            new UniformFormat('keepRings', UNIFORMTYPE_UINT),
            new UniformFormat('prevViewProj', UNIFORMTYPE_MAT4),
            new UniformFormat('prevView', UNIFORMTYPE_MAT4),
            new UniformFormat('prevClipZ', UNIFORMTYPE_VEC4),
            new UniformFormat('prevViewport', UNIFORMTYPE_VEC2),
            new UniformFormat('prevFocal', UNIFORMTYPE_VEC2),
            new UniformFormat('occlusionBlocksX', UNIFORMTYPE_UINT),
            new UniformFormat('occlusionBlocksY', UNIFORMTYPE_UINT),
            new UniformFormat('occlusionBlock', UNIFORMTYPE_FLOAT),
            new UniformFormat('occlusionEnabled', UNIFORMTYPE_UINT),
            new UniformFormat('viewMode', UNIFORMTYPE_UINT),
            new UniformFormat('viewProp', UNIFORMTYPE_UINT),
            new UniformFormat('viewRange', UNIFORMTYPE_VEC2),
            new UniformFormat('viewColor', UNIFORMTYPE_VEC4)
        ]);
        const bindGroupFormat = new BindGroupFormat(this.device, [
            new BindStorageBufferFormat('sortKeys', SHADERSTAGE_COMPUTE),
            new BindStorageBufferFormat('compactEntries', SHADERSTAGE_COMPUTE),
            new BindStorageBufferFormat('splatCounter', SHADERSTAGE_COMPUTE),
            new BindStorageTextureFormat('cacheA', PIXELFORMAT_RGBA32U),
            new BindStorageTextureFormat('cacheB', PIXELFORMAT_R32U),
            new BindStorageBufferFormat('instanceSource', SHADERSTAGE_COMPUTE, true),
            new BindStorageBufferFormat('instanceFlags', SHADERSTAGE_COMPUTE, true),
            new BindStorageBufferFormat('instancePalette', SHADERSTAGE_COMPUTE, true),
            new BindStorageBufferFormat('prevDepthMax', SHADERSTAGE_COMPUTE, true),
            ...textureFormats,
            new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
        ]);
        const shader = new Shader(this.device, {
            name: `ProjectedSplatProjector-${bands}`,
            shaderLanguage: SHADERLANGUAGE_WGSL,
            cshader: projectedSplatProjector(bands),
            computeBindGroupFormat: bindGroupFormat,
            computeUniformBufferFormats: { uniforms: uniformBufferFormat }
        });
        variant = { shader, bindGroupFormat, uniformBufferFormat };
        this.variants.set(bands, variant);
        return variant;
    }

    // the shader (and its pipeline) is shared per band count, the Compute - and
    // with it the uniform buffer and bind group - is per placement
    private getCompute(placement: Placement, bands: number) {
        if (!placement.compute || placement.bands !== bands) {
            placement.compute?.destroy();
            placement.compute = new Compute(
                this.device,
                this.getVariant(bands).shader,
                `ProjectedSplatProjector-${bands}`
            );
            placement.bands = bands;
        }
        return placement.compute;
    }

    // gpu-driven arguments: one workgroup turns the projector's survivor count into
    // the indexed draw args and the sort's dispatch args
    private getArgsCompute() {
        if (!this.argsCompute) {
            const uniformBufferFormat = new UniformBufferFormat(this.device, [
                new UniformFormat('drawSlot', UNIFORMTYPE_UINT),
                new UniformFormat('indexCount', UNIFORMTYPE_UINT),
                new UniformFormat('sortSlotBase', UNIFORMTYPE_UINT),
                new UniformFormat('centersDrawSlot', UNIFORMTYPE_UINT),
                new UniformFormat('sortIndirectInfo', UNIFORMTYPE_UVEC4)
            ]);
            const bindGroupFormat = new BindGroupFormat(this.device, [
                new BindStorageBufferFormat('splatCounter', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('indirectDrawArgs', SHADERSTAGE_COMPUTE),
                new BindStorageBufferFormat('indirectDispatchArgs', SHADERSTAGE_COMPUTE),
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
            ]);
            this.argsShader = new Shader(this.device, {
                name: 'ProjectedSplatIndirectArgs',
                shaderLanguage: SHADERLANGUAGE_WGSL,
                cshader: projectedSplatIndirectArgs(INSTANCE_SIZE),
                computeBindGroupFormat: bindGroupFormat,
                computeUniformBufferFormats: { uniforms: uniformBufferFormat }
            });
            this.argsBindGroupFormat = bindGroupFormat;
            this.argsCompute = new Compute(this.device, this.argsShader, 'ProjectedSplatIndirectArgs');
        }
        return this.argsCompute;
    }

    // the gpu span of a stochastic frame, from Scene.onGpuReport. Frame time is
    // roughly proportional to survivors and survivors roughly inverse in the
    // threshold, so a damped proportional step, bounded and rate limited,
    // settles within a few hundred milliseconds without hunting
    reportStochasticFrame(gpuMs: number) {
        const now = performance.now();
        if (now - this.motionStepTime < MOTION_STEP_MS) {
            return;
        }
        this.motionStepTime = now;
        const ratio = gpuMs / this.motionBudgetMs;
        const factor = Math.min(1.2, Math.max(0.85, 1 + 0.5 * (ratio - 1)));
        if (ratio > 1.05) {
            this.motionContribution = Math.min(
                MOTION_CONTRIBUTION_MAX,
                Math.max(MOTION_CONTRIBUTION_STEP, this.motionContribution * factor)
            );
        } else if (ratio < 0.9) {
            this.motionContribution *= factor;
            if (this.motionContribution < MOTION_CONTRIBUTION_STEP) {
                this.motionContribution = 0;
            }
        }
    }

    // Reduce each depth block to its maximum, batching four blocks with subgroups.
    private getDepthReduceCompute() {
        if (!this.depthReduceCompute) {
            const device = this.device;
            // Pin 32 lanes so each subgroup owns exactly one 8x8 block.
            this.depthReduceSubgroups =
                device.supportsSubgroups &&
                device.supportsSubgroupSizeControl &&
                device.supportsSubgroupId &&
                device.minSubgroupSize <= 32 &&
                device.maxSubgroupSize >= 32;
            const uniformBufferFormat = new UniformBufferFormat(this.device, [
                new UniformFormat('width', UNIFORMTYPE_UINT),
                new UniformFormat('height', UNIFORMTYPE_UINT),
                new UniformFormat('blocksX', UNIFORMTYPE_UINT),
                new UniformFormat('pad0', UNIFORMTYPE_UINT)
            ]);
            const bindGroupFormat = new BindGroupFormat(this.device, [
                new BindTextureFormat('depthTexture', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_DEPTH, false),
                new BindStorageBufferFormat('depthMax', SHADERSTAGE_COMPUTE),
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
            ]);
            this.depthReduceShader = new Shader(this.device, {
                name: 'ProjectedSplatDepthReduce',
                shaderLanguage: SHADERLANGUAGE_WGSL,
                cshader: projectedSplatDepthReduce(OCCLUSION_BLOCK, this.depthReduceSubgroups),
                computeBindGroupFormat: bindGroupFormat,
                computeUniformBufferFormats: { uniforms: uniformBufferFormat }
            });
            this.depthReduceBindGroupFormat = bindGroupFormat;
            this.depthReduceCompute = new Compute(this.device, this.depthReduceShader, 'ProjectedSplatDepthReduce');
        }
        return this.depthReduceCompute;
    }

    // the map is sized to the target in blocks; a change in size drops the
    // previous frame's map, whose blocks would no longer line up
    private updateDepthMap(width: number, height: number) {
        const blocksX = Math.ceil(width / OCCLUSION_BLOCK);
        const blocksY = Math.ceil(height / OCCLUSION_BLOCK);
        if (!this.depthMax || this.occlusionBlocks.x !== blocksX || this.occlusionBlocks.y !== blocksY) {
            this.depthMax?.destroy();
            this.depthMax = new StorageBuffer(this.device, blocksX * blocksY * 4, BUFFERUSAGE_COPY_SRC);
            this.occlusionBlocks.set(blocksX, blocksY);
            this.prevValid = false;
        }
    }

    // after the splat pass and before the gizmo pass clears depth (Camera's
    // depth-reduce pass): on a stochastic frame fold the depth buffer into the
    // max-depth map and promote this frame's matrices for the next frame's
    // projector; otherwise the map goes stale
    reduceDepth() {
        const camera = this.scene.camera;
        const depthBuffer = (this.frameWarped ? camera.warpTarget : camera.mainTarget)?.depthBuffer;
        if (!this.frameStochastic || !this.occlusionCull || !this.depthMax || !depthBuffer) {
            this.prevValid = false;
            return;
        }
        const compute = this.getDepthReduceCompute();
        compute.setParameter('depthTexture', depthBuffer);
        compute.setParameter('depthMax', this.depthMax);
        compute.setParameter('width', depthBuffer.width);
        compute.setParameter('height', depthBuffer.height);
        compute.setParameter('blocksX', this.occlusionBlocks.x);
        compute.setParameter('pad0', 0);
        compute.setupDispatch(
            Math.ceil(this.occlusionBlocks.x / (this.depthReduceSubgroups ? 4 : 1)),
            this.occlusionBlocks.y
        );
        this.device.computeDispatch([compute], 'ProjectedSplatDepthReduce');
        this.prevViewProjection.copy(this.viewProjection);
        this.prevView.copy(this.frameView);
        this.prevClipZ = this.frameClipZ;
        this.prevViewport.set(depthBuffer.width, depthBuffer.height);
        this.prevFocal.copy(this.frameFocal);
        this.prevValid = true;
    }

    private getFootprintCompute() {
        if (!this.footprintCompute) {
            const uniformBufferFormat = new UniformBufferFormat(this.device, [
                new UniformFormat('cacheWidth', UNIFORMTYPE_UINT),
                new UniformFormat('viewport', UNIFORMTYPE_VEC2),
                new UniformFormat('entryBase', UNIFORMTYPE_UINT),
                new UniformFormat('entryCount', UNIFORMTYPE_UINT),
                new UniformFormat('regionY0', UNIFORMTYPE_INT),
                new UniformFormat('regionY1', UNIFORMTYPE_INT),
                new UniformFormat('footprint', UNIFORMTYPE_FLOAT),
                new UniformFormat('outputWords', UNIFORMTYPE_UINT)
            ]);
            const bindGroupFormat = new BindGroupFormat(this.device, [
                new BindStorageBufferFormat('result', SHADERSTAGE_COMPUTE),
                new BindStorageBufferFormat('compactEntries', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('splatCounter', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('intervals', SHADERSTAGE_COMPUTE, true),
                new BindTextureFormat('cacheA', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false),
                new BindTextureFormat('cacheB', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false),
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
            ]);
            this.footprintShader = new Shader(this.device, {
                name: 'FootprintIntersect',
                shaderLanguage: SHADERLANGUAGE_WGSL,
                cshader: footprintIntersect,
                computeBindGroupFormat: bindGroupFormat,
                computeUniformBufferFormats: { uniforms: uniformBufferFormat }
            });
            this.footprintBindGroupFormat = bindGroupFormat;
            this.footprintCompute = new Compute(this.device, this.footprintShader, 'FootprintIntersect');
        }
        return this.footprintCompute;
    }

    // Through-mode footprint selection: test every projected splat's screen
    // ellipse, scaled by the footprint factor, against the gesture region
    // (per-row x-intervals in render-target pixels). Returns the per-instance
    // byte mask consumed by SelectOp. No depth test - selects through all
    // layers, like the centers intersect, but by footprint instead of center.
    async footprintIntersect(
        splat: Splat,
        region: { y0: number; y1: number; intervals: Uint32Array },
        footprint: number,
        frame: CameraFrame
    ): Promise<Uint8Array | null> {
        const placement = this.placements.find((item) => item.splat === splat);
        if (!placement) {
            return null;
        }

        // re-project under the gesture's frame and target size, so the cache
        // matches the region's pixel space even if the camera moved or the
        // viewport resized since the stroke
        this.scene.camera.withFrame(frame, () => this.renderSortedForPick(frame.target));

        const byteSize = maskByteSize(placement.count);
        if (!this.footprintOutput || this.footprintOutput.byteSize !== byteSize) {
            this.footprintOutput?.destroy();
            this.footprintOutput = new StorageBuffer(
                this.device,
                byteSize,
                BUFFERUSAGE_COPY_DST | BUFFERUSAGE_COPY_SRC
            );
        }
        this.footprintOutput.clear();

        if (!this.footprintIntervals || this.footprintIntervals.byteSize < region.intervals.byteLength) {
            this.footprintIntervals?.destroy();
            this.footprintIntervals = new StorageBuffer(this.device, region.intervals.byteLength, BUFFERUSAGE_COPY_DST);
        }
        this.footprintIntervals.write(0, region.intervals, 0, region.intervals.length);

        const compute = this.getFootprintCompute();
        compute.setParameter('result', this.footprintOutput);
        compute.setParameter('compactEntries', this.compactEntries);
        compute.setParameter('splatCounter', this.splatCounter);
        compute.setParameter('intervals', this.footprintIntervals);
        compute.setParameter('cacheA', this.cacheA);
        compute.setParameter('cacheB', this.cacheB);
        compute.setParameter('cacheWidth', this.cacheWidth);
        compute.setParameter('viewport', [frame.target.width, frame.target.height]);
        compute.setParameter('entryBase', placement.entryBase);
        compute.setParameter('entryCount', placement.count);
        compute.setParameter('regionY0', region.y0);
        compute.setParameter('regionY1', region.y1);
        compute.setParameter('footprint', footprint);
        compute.setParameter('outputWords', byteSize / 4);
        Compute.calcDispatchSize(Math.ceil(this.capacity / WORKGROUP_SIZE), this.dispatchSize);
        compute.setupDispatch(this.dispatchSize.x, this.dispatchSize.y);
        this.device.computeDispatch([compute], 'footprintIntersect');

        const readback = this.footprintOutput.read(0, byteSize, null, false);
        (this.device as WebgpuGraphicsDevice).submit();
        return (await readback) as Uint8Array;
    }

    private rebuildLayout() {
        let count = 0;
        for (const placement of this.placements) {
            if (placement.count > placement.entryCapacity) {
                // grow geometrically so repeated appends don't realloc every time
                placement.entryCapacity = roundUp(
                    Math.max(placement.count, Math.ceil(placement.entryCapacity * 1.25)),
                    ENTRY_ALIGNMENT
                );
            }
            placement.entryBase = count;
            count += placement.entryCapacity;
        }

        if (count !== this.capacity) {
            this.sortKeys?.destroy();
            this.compactEntries?.destroy();
            this.cacheA?.destroy();
            this.cacheB?.destroy();
            this.sortKeys = null;
            this.compactEntries = null;
            this.cacheA = null;
            this.cacheB = null;
            this.capacity = count;

            if (count > 0) {
                this.cacheWidth = Math.min(this.device.maxTextureSize, Math.ceil(Math.sqrt(count)));
                this.cacheHeight = Math.ceil(count / this.cacheWidth);
                this.cacheA = new Texture(this.device, {
                    name: 'ProjectedSplatCacheA',
                    width: this.cacheWidth,
                    height: this.cacheHeight,
                    format: PIXELFORMAT_RGBA32U,
                    mipmaps: false,
                    storage: true
                });
                this.cacheB = new Texture(this.device, {
                    name: 'ProjectedSplatCacheB',
                    width: this.cacheWidth,
                    height: this.cacheHeight,
                    format: PIXELFORMAT_R32U,
                    mipmaps: false,
                    storage: true
                });
                this.sortKeys = new StorageBuffer(this.device, count * 4, BUFFERUSAGE_COPY_SRC | BUFFERUSAGE_COPY_DST);
                this.compactEntries = new StorageBuffer(
                    this.device,
                    count * 4,
                    BUFFERUSAGE_COPY_SRC | BUFFERUSAGE_COPY_DST
                );
                this.sorter.capacity = count;
            }
            this.visibleBits.destroy();
            this.visibleBits = new StorageBuffer(
                this.device,
                Math.max(1, Math.ceil(count / 32)) * 4,
                BUFFERUSAGE_COPY_SRC | BUFFERUSAGE_COPY_DST
            );
            this.idValid = false;
            this.motionContribution = 0;
        }

        // The forward draw is gpu-driven, but indirect draw commands are bound per
        // frame (the engine clears them in frameEnd), so passes that render outside
        // a frame - the id and depth picker - fall back to this count. It has to
        // cover the whole capacity for them: the vertex shader trims the draw to
        // the live count either way, so this only costs the picker, never a frame.
        this.meshInstance.instancingCount = Math.ceil(count / INSTANCE_SIZE);
        this.entity.enabled = count > 0;
        this.layoutDirty = false;
    }

    render(forPick = false, size?: { width: number; height: number }) {
        if (this.layoutDirty) {
            this.rebuildLayout();
        }
        if (this.capacity === 0 || !this.sortKeys || !this.compactEntries || !this.cacheA || !this.cacheB) {
            this.centersEntity.enabled = false;
            this.frameStochastic = false;
            // nothing to draw, so no id pass is owed (updateIdPass never runs)
            this.idValid = false;
            this.idPassOwed = false;
            return;
        }

        const start = performance.now();
        const { camera, events } = this.scene;
        // a footprint pick lays the projection out for its gesture's target size
        const targetSize = size ?? this.scene.targetSize;
        const cameraComponent = camera.camera;
        const view = cameraComponent.viewMatrix;
        // match the depth convention of engine-drawn meshes: the forward
        // renderer maps clip z to WebGPU's 0..1 range (setCameraUniforms), so
        // splat depth must be produced with the same transform to test
        // correctly against the depth they write (grid, tool overlays)
        const proj = Camera.applyShaderProjectionTransform(
            cameraComponent.projectionMatrix,
            this.shaderProjection,
            false,
            this.device.isWebGPU
        );
        this.viewProjection.mul2(proj, view);
        const cameraPosition = camera.mainCamera.getPosition();
        const projection = cameraComponent.projectionMatrix.data;
        const viewport = [targetSize.width, targetSize.height];
        const focal = [
            Math.abs(projection[0]) * targetSize.width * 0.5,
            Math.abs(projection[5]) * targetSize.height * 0.5
        ];
        const selectedSplat = events.invoke('selection') as Splat;
        const selectedColor = events.invoke('selectedClr');
        const unselectedColor = events.invoke('unselectedClr');
        const lockedColor = events.invoke('lockedClr');
        const viewBands = events.invoke('view.bands') as number;
        const antiAlias = events.invoke('view.antiAlias');
        // Size culling is visual only: selection and depth queries need every footprint.
        const minPixelSize = forPick ? 0 : ((events.invoke('view.minPixelSize') as number) ?? 0);

        // the colour panel's uncommitted grade, previewed on the layer it targets.
        // Packed once per frame: it is the same for every placement, only the
        // preview mode differs. While it previews, the outline stands in for
        // every marker, which would otherwise cover the grade; in outline mode
        // it stands in for the selected ones. Picks keep the markers: rings
        // decide what a pick can hit. Stochastic frames draw no outline (their
        // work buffer stays clear), so outside a preview the selected markers
        // stay up on them
        const pending = events.invoke('colorPanel.pending') as GradeParams;
        const outlineSelection = events.invoke('view.outlineSelection') || !!pending;
        if (pending) {
            gradeRows(gradeTerms(pending, this.previewTerms), this.previewRows);
        }

        // the centres overlay draws the selected layer's centres from this
        // frame's projection: the unselected ones while the markers (tab) are
        // up, the selected ones too. With the markers down the selection shows
        // as its tint and outline, falling back to its markers when both are
        // off so it never vanishes. The tint counts only at a visible strength:
        // a zero selection colour alpha, or a drag (which zeroes the layer's
        // selectionAlpha to show the gaussians' own colours), leaves the
        // markers up. Each overlay takes a group mask: bit 0 unselected, bit 1
        // selected
        const editView = events.invoke('view.editView');
        const tintStrength =
            events.invoke('view.selectionColor') && !pending
                ? selectedColor.a * (selectedSplat?.selectionAlpha ?? 1)
                : 0;
        const tintSelection = tintStrength > 0;
        const centerSize = events.invoke('view.centerSize') as number;
        const numSelected = selectedSplat?.instances.numSelected ?? 0;
        const showMarkers = !pending || forPick;
        const showSelectedMarkers =
            (showMarkers && (editView || !tintSelection) && (!outlineSelection || this.scene.movingRender)) || forPick;
        const showUnselectedCenters = showMarkers && events.invoke('view.centers') && editView;
        const showSelectedCenters = showSelectedMarkers && events.invoke('view.selectionCenters') && numSelected > 0;
        const centersMask = (showUnselectedCenters ? 1 : 0) | (showSelectedCenters ? 2 : 0);
        // centres draw opaque over the overdraw view's fragment counts, so a
        // selection would blank the heat map under its dots: skip them there
        const showCenters =
            !!selectedSplat &&
            camera.renderOverlays &&
            centerSize > 0 &&
            !this.scene.overdrawRender &&
            centersMask !== 0;
        // rings likewise. Decided here because the projector exempts ringed
        // splats from the contribution cull
        const showUnselectedRings = showMarkers && events.invoke('view.rings') && editView;
        const showSelectedRings = showSelectedMarkers && events.invoke('view.selectionRings') && numSelected > 0;
        const ringsMask = (showUnselectedRings ? 1 : 0) | (showSelectedRings ? 2 : 0);
        const showRings = ringsMask !== 0;
        // x-ray off: the unselected markers draw only for the gaussians a drag
        // could select from this camera (scatterVisibility, after the id pass).
        // The selected markers are never filtered, so only the unselected group
        // decides whether the pass is needed. A frame without the id pass (the
        // warp path) draws them all rather than filter by stale bits
        const filterVisible =
            !!events.invoke('selection.useDepth') &&
            editView &&
            !!selectedSplat &&
            camera.visibilityIds &&
            ((centersMask | ringsMask) & 1) !== 0;

        // motion-adaptive: fast stochastic while interacting, clean sorted &
        // blended when the scene settles (driven by Scene.onUpdate)
        this.setStochastic(this.scene.movingRender && !forPick);
        this.setOverdraw(this.scene.overdrawRender);
        this.material.setParameter(
            'warpStrength',
            this.scene.warpedRender ? this.scene.stochastic.warpStrength - 1 : 0
        );

        // the occlusion cull reads the previous stochastic frame's map, which
        // a sorted frame or a resize in between has invalidated. An edit to the
        // scene content makes it stale for this frame - splats would test
        // against the depth of what moved or vanished, their own included -
        // and a projection switch changes its depth mapping; both skip the
        // cull, and the frame writes a fresh map
        // the live size: a pick-size projection must not reallocate the map
        this.updateDepthMap(this.scene.targetSize.width, this.scene.targetSize.height);
        const isOrtho = cameraComponent.projection === 1;
        const occlusion =
            this.stochastic &&
            this.occlusionCull &&
            this.prevValid &&
            !this.scene.editedRender &&
            this.prevClipZ[2] === (isOrtho ? 1 : 0);

        // radial sorting orders by distance to the camera instead of depth along
        // its forward axis. Orthographic rays are parallel, so depth is the only
        // order there. The projector keeps splats whose centres are off-screen
        // but whose footprints reach it, so the frustum does not bound their
        // distance; the scene bound does: no centre lies farther than the
        // bound's centre plus its radius
        const radialSort = !isOrtho && events.invoke('view.sortMode') === 'radial';
        const bound = this.scene.bound;
        const sortFar = radialSort
            ? cameraPosition.distance(bound.center) + bound.halfExtents.length()
            : cameraComponent.farClip;

        // perspective sort keys are spaced by log distance, as in the engine's
        // projector: they span the bit patterns of the distances from ten
        // doublings inside the near clip out to sortFar, squared for radial
        // (see the projector shader). Orthographic keys stay linear
        let sortKeyMinBits = 0;
        let sortKeyScale = 0;
        if (!isOrtho) {
            const nearDist = cameraComponent.nearClip / 1024;
            sortKeyMinBits = toFloatBits(radialSort ? nearDist * nearDist : nearDist);
            const bitsRange = toFloatBits(radialSort ? sortFar * sortFar : sortFar) - sortKeyMinBits;
            sortKeyScale = bitsRange > 0 ? ((1 << SORT_KEY_BITS) - 1) / bitsRange : 0;
        }

        // a radial sort's order for the id pass's depth (see the splat shader),
        // which the visibility sample kernel compares by too
        const idDepthParams = this.idDepthParams;
        idDepthParams[0] = radialSort ? 1 : 0;
        idDepthParams[1] = projection[0];
        idDepthParams[2] = projection[5];
        idDepthParams[3] = radialSort ? 1 / (sortFar * sortFar) : 0;
        this.material.setParameter('idDepthParams', idDepthParams);

        let ringsBase = 0;
        let ringsCount = 0;

        // the projector appends survivors, so the counts start each frame at zero.
        // The clear is recorded on the shared command encoder, which orders it
        // ahead of the dispatches below
        this.splatCounter.clear();

        for (const placement of this.placements) {
            const { splat } = placement;
            const { instances } = splat;
            const resource = splat.resource;
            const bands = Math.min(viewBands, resource.shBands);
            const compute = this.getCompute(placement, bands);
            const selectionEnabled = selectedSplat === splat && camera.renderOverlays;
            // only the layer the panel is editing previews, and an empty selection
            // means the whole layer - the rule SplatsColorOp applies. Analysis
            // views show committed data only, the values get_histogram measures
            const previewMode =
                pending && selectedSplat === splat && !this.scene.viewOverride
                    ? instances.numSelected === 0
                        ? 2
                        : 1
                    : 0;

            if (selectionEnabled) {
                ringsBase = placement.entryBase;
                ringsCount = placement.count;
            }

            compute.setParameter('sortKeys', this.sortKeys);
            compute.setParameter('compactEntries', this.compactEntries);
            compute.setParameter('splatCounter', this.splatCounter);
            compute.setParameter('cacheA', this.cacheA);
            compute.setParameter('cacheB', this.cacheB);
            compute.setParameter('instanceSource', instances.instanceSource);
            compute.setParameter('instanceFlags', instances.instanceFlags);
            compute.setParameter('instancePalette', instances.instancePalette);
            compute.setParameter('transformA', resource.getTexture('transformA'));
            compute.setParameter('transformB', resource.getTexture('transformB'));
            compute.setParameter('splatColor', resource.getTexture('splatColor'));
            compute.setParameter('transformPalette', splat.transformPalette.texture);
            compute.setParameter('colorPalette', splat.colorPalette.texture);
            if (bands > 0) {
                compute.setParameter('splatSH_1to3', resource.getTexture('splatSH_1to3'));
            }
            if (bands > 1) {
                compute.setParameter('splatSH_4to7', resource.getTexture('splatSH_4to7'));
                compute.setParameter('splatSH_8to11', resource.getTexture('splatSH_8to11'));
            }
            if (bands > 2) {
                compute.setParameter('splatSH_12to15', resource.getTexture('splatSH_12to15'));
            }
            if (bands > 3) {
                compute.setParameter('splatSH_16to19', resource.getTexture('splatSH_16to19'));
                compute.setParameter('splatSH_20to23', resource.getTexture('splatSH_20to23'));
                compute.setParameter('splatSH_24', resource.getTexture('splatSH_24'));
            }

            compute.setParameter('numSplats', placement.count);
            compute.setParameter('entryBase', placement.entryBase);
            compute.setParameter('entryCount', placement.entryCapacity);
            compute.setParameter('instanceBase', placement.instanceBase);
            compute.setParameter('sourceWidth', resource.textureDimensions.x);
            compute.setParameter('cacheWidth', this.cacheWidth);
            compute.setParameter('viewport', viewport);
            compute.setParameter('isOrtho', cameraComponent.projection === 1 ? 1 : 0);
            compute.setParameter('focal', focal);
            compute.setParameter('model', splat.entity.getWorldTransform().data);
            compute.setParameter('view', view.data);
            compute.setParameter('viewProj', this.viewProjection.data);
            compute.setParameter('cameraPosition', [cameraPosition.x, cameraPosition.y, cameraPosition.z]);
            compute.setParameter('previewMode', previewMode);
            compute.setParameter('colorAlpha', previewMode ? this.previewTerms.transparency : 1);
            compute.setParameter('colorRow0', this.previewRows.subarray(0, 4));
            compute.setParameter('colorRow1', this.previewRows.subarray(4, 8));
            compute.setParameter('colorRow2', this.previewRows.subarray(8, 12));
            compute.setParameter('lockedColor', [lockedColor.r, lockedColor.g, lockedColor.b, lockedColor.a]);
            compute.setParameter('visible', splat.visible ? 1 : 0);
            compute.setParameter('selectionEnabled', selectionEnabled ? 1 : 0);
            compute.setParameter('pickOp', -1);
            compute.setParameter('minPixelSize', minPixelSize);
            compute.setParameter(
                'antiAlias',
                effectiveModel(splat.resource.model, antiAlias) === 'antialiased' ? 1 : 0
            );
            compute.setParameter('near', cameraComponent.nearClip);
            compute.setParameter('far', sortFar);
            compute.setParameter('radialSort', radialSort ? 1 : 0);
            compute.setParameter('sortKeyMinBits', sortKeyMinBits);
            compute.setParameter('sortKeyScale', sortKeyScale);
            compute.setParameter('capacity', this.capacity);
            // culled splats of the selected layer stay projected while the
            // centres overlay is up, so their centres still draw
            compute.setParameter('keepCulled', showCenters && selectedSplat === splat ? 1 : 0);
            compute.setParameter('minContribution', this.stochastic ? this.motionContribution : 0);
            // rings draw from the survivor list, so the projector never culls a
            // splat whose ring would show: the groups with rings on, as a mask
            compute.setParameter('keepRings', selectionEnabled ? ringsMask : 0);
            // render_view's analysis views
            const viewOverride = this.scene.viewOverride;
            compute.setParameter('viewMode', viewOverride ? VIEW_MODES[viewOverride.mode] : 0);
            compute.setParameter('viewProp', viewOverride?.prop ?? 0);
            compute.setParameter('viewRange', viewOverride?.range ?? [0, 1]);
            compute.setParameter(
                'viewColor',
                viewOverride?.layerColors?.get(splat.uid) ?? viewOverride?.color ?? [1, 1, 1, 1]
            );
            compute.setParameter('prevDepthMax', this.depthMax);
            compute.setParameter('prevViewProj', this.prevViewProjection.data);
            compute.setParameter('prevView', this.prevView.data);
            compute.setParameter('prevClipZ', this.prevClipZ);
            compute.setParameter('prevViewport', [this.prevViewport.x, this.prevViewport.y]);
            compute.setParameter('prevFocal', [this.prevFocal.x, this.prevFocal.y]);
            compute.setParameter('occlusionBlocksX', this.occlusionBlocks.x);
            compute.setParameter('occlusionBlocksY', this.occlusionBlocks.y);
            compute.setParameter('occlusionBlock', OCCLUSION_BLOCK);
            compute.setParameter('occlusionEnabled', occlusion ? 1 : 0);

            const workgroups = Math.ceil(placement.entryCapacity / WORKGROUP_SIZE);
            Compute.calcDispatchSize(workgroups, this.dispatchSize);
            compute.setupDispatch(this.dispatchSize.x, this.dispatchSize.y);
            this.device.computeDispatch([compute], `project-splats-${splat.uid}`);
        }

        // Turn the survivor count into indirect draw and sort arguments. Indirect
        // slots are recycled at frame end, so they are claimed fresh every frame.
        const sortInfo = this.sorter.prepareIndirect();
        // two consecutive slots: the gaussian draw, then the centres draw
        const drawSlot = this.device.getIndirectDrawSlot(2);
        this.drawSlot = drawSlot;
        const sortSlotBase = this.device.getIndirectDispatchSlot(sortInfo[0]);
        const args = this.getArgsCompute();
        args.setParameter('splatCounter', this.splatCounter);
        args.setParameter('indirectDrawArgs', this.device.indirectDrawBuffer);
        args.setParameter('indirectDispatchArgs', this.device.indirectDispatchBuffer);
        args.setParameter('drawSlot', drawSlot);
        args.setParameter('indexCount', INSTANCE_SIZE * 6);
        args.setParameter('sortSlotBase', sortSlotBase);
        args.setParameter('centersDrawSlot', drawSlot + 1);
        // sorter-owned Uint32Array, uploaded as a vec4u - setParameter's types only cover f32 arrays
        args.setParameter('sortIndirectInfo', sortInfo as unknown as Float32Array);
        args.setupDispatch(1, 1);
        this.device.computeDispatch([args], 'ProjectedSplatIndirectArgs');
        this.meshInstance.setIndirect(null, drawSlot, 1);
        this.material.setParameter('splatCount', this.splatCounter);

        if (this.stochastic) {
            // no sort: the draw is opaque and depth tested, so it reads the
            // compact list in the projector's append order. Both lists carry
            // cache entry indices, so gaussian ids mean the same on either path
            this.material.setParameter('sortedIndices', this.compactEntries);
        } else {
            // the sort requires numBits to be a multiple of the active backend's
            // radix width, and the backend is chosen from the device: 4 bits for
            // the portable multipass sorter, 8 for OneSweep (NVIDIA only). A
            // non-multiple is undefined behaviour and hangs OneSweep's lookback
            // loop, which surfaces as a D3D12 device-removed TDR - and the
            // engine's guard is a Debug.assert, so release builds fail silently.
            // Rounding up is free: the extra bits of the key are always zero.
            const sortBits = roundUp(SORT_KEY_BITS, this.sorter.radixBits);
            // capacity is the worst-case element count; the live count comes from
            // splatCounter, and compactEntries seeds the payload so the sorted
            // output is cache entry indices, exactly as before compaction
            const sortedIndices = this.sorter.sortIndirect(
                this.sortKeys,
                this.capacity,
                sortBits,
                sortSlotBase,
                this.splatCounter,
                this.compactEntries,
                true,
                true
            );
            this.material.setParameter('sortedIndices', sortedIndices);
        }
        this.material.setParameter('cacheA', this.cacheA);
        this.material.setParameter('cacheB', this.cacheB);
        this.material.setParameter('cacheWidth', this.cacheWidth);
        this.finishPick();
        const viewportParams = [targetSize.width, targetSize.height, 2 / targetSize.width, 2 / targetSize.height];
        this.material.setParameter('viewportSize', viewportParams);
        this.material.setParameter('outlineMode', outlineSelection ? 1 : 0);
        // the selection's 80/20 split only pays off if the Underlay pass adds
        // the 20% back this frame; the transform handler disables that pass
        // for the length of a drag
        this.material.setParameter('selectionUnderlay', this.scene.underlay.enabled ? 1 : 0);
        // the fill hides only in the markers-only view; a colour preview draws
        // both groups so the grade can be seen
        const showGaussians = events.invoke('view.gaussians') || pending ? 1 : 0;
        this.material.setParameter('showGaussians', showGaussians);
        this.material.setParameter('showSelectedGaussians', showGaussians);
        const ringSize = showRings ? events.invoke('view.ringSize') * 0.01 : 0;
        this.material.setParameter('ringSize', ringSize);
        this.material.setParameter('ringMask', ringsMask);
        this.material.setParameter('visible', this.visibleBits);
        this.material.setParameter('visibleOnly', filterVisible ? 1 : 0);
        // the colour alphas carry blend weights, not opacity. The selection
        // tint blends the selected gaussians' fill toward the selection colour;
        // the vertex shader applies it inside the selection entry range
        // (ringsBase / ringsCount), which stands in for the projector's
        // per-placement selectionEnabled
        this.material.setParameter(
            'selectedColor',
            tintSelection ? [selectedColor.r, selectedColor.g, selectedColor.b, tintStrength] : [0, 0, 0, 0]
        );
        // the unselected markers take the flat colour or the gaussians' own,
        // one switch per marker, and fade by the unselected colour's alpha;
        // selected markers take the selection colour in full, so the selection
        // stays readable whatever the selected alpha does to the gaussian tint.
        // The ring blends start from the splat's own colour, so they stay
        // independent of the gaussian tints
        this.material.setParameter('ringColor', [
            unselectedColor.r,
            unselectedColor.g,
            unselectedColor.b,
            events.invoke('view.tintRings') ? 1 : 0
        ]);
        this.material.setParameter('selectedRingColor', [
            selectedColor.r,
            selectedColor.g,
            selectedColor.b,
            events.invoke('view.selectionRings') ? (selectedSplat?.selectionAlpha ?? 1) : 0
        ]);
        this.material.setParameter('ringOpacity', unselectedColor.a);
        this.material.setParameter('ringsBase', ringsBase);
        this.material.setParameter('ringsCount', ringsCount);
        this.material.setParameter('cameraParams', [
            1 / cameraComponent.farClip,
            cameraComponent.farClip,
            cameraComponent.nearClip,
            cameraComponent.projection
        ]);
        // clip z is affine in view depth for perspective/ortho projections:
        // z = -m22 * depth + m23, taken from the WebGPU-transformed projection
        const shaderProj = this.shaderProjection.data;
        const clipZParams = [-shaderProj[10], shaderProj[14], cameraComponent.projection === 1 ? 1 : 0, 0];
        this.material.setParameter('clipZParams', clipZParams);
        // staged for reduceDepth, which runs after the splat pass
        this.frameStochastic = this.stochastic;
        this.frameWarped = this.stochastic && this.scene.warpedRender;
        this.frameView.copy(view);
        this.frameClipZ = [
            clipZParams[0],
            clipZParams[1],
            clipZParams[2],
            this.frameWarped ? this.scene.stochastic.warpStrength - 1 : 0
        ];
        this.frameFocal.set(focal[0], focal[1]);

        // the centres overlay reads this frame's projection through the same
        // compact list, counter and cache. Its entry range is the selected
        // placement's, which is also the rings range
        this.centersMeshInstance.setIndirect(null, drawSlot + 1, 1);
        this.centersFadeMeshInstance.setIndirect(null, drawSlot + 1, 1);
        this.centersEntity.enabled = showCenters;
        if (showCenters) {
            // fully opaque centres keep the single opaque draw; faded ones
            // switch it to the depth prepass and add the blended colour pass
            const faded = unselectedColor.a < 1;
            if (faded !== this.centersFaded) {
                this.centersFaded = faded;
                this.centersMaterial.blendState = faded ? BlendState.NOWRITE : BlendState.NOBLEND;
                this.centersMaterial.update();
                this.centersFadeMeshInstance.visible = faded;
            }
            for (const centers of [this.centersMaterial, this.centersFadeMaterial]) {
                centers.setParameter('compactEntries', this.compactEntries);
                centers.setParameter('splatCount', this.splatCounter);
                centers.setParameter('cacheA', this.cacheA);
                centers.setParameter('cacheB', this.cacheB);
                centers.setParameter('cacheWidth', this.cacheWidth);
                centers.setParameter('capacity', this.capacity);
                centers.setParameter('viewportSize', viewportParams);
                centers.setParameter('clipZParams', clipZParams);
                centers.setParameter('depthRange', [
                    cameraComponent.nearClip,
                    1 / Math.max(cameraComponent.farClip - cameraComponent.nearClip, 1e-6)
                ]);
                centers.setParameter('centersBase', ringsBase);
                centers.setParameter('centersCount', ringsCount);
                centers.setParameter('centerSize', centerSize * window.devicePixelRatio);
                centers.setParameter('drawMask', centersMask);
                centers.setParameter('visible', this.visibleBits);
                centers.setParameter('visibleOnly', filterVisible ? 1 : 0);
                centers.setParameter('colorBlend', events.invoke('view.tintCenters') ? 1 : 0);
                centers.setParameter('selectedClr', [
                    selectedColor.r,
                    selectedColor.g,
                    selectedColor.b,
                    selectedColor.a
                ]);
                centers.setParameter('unselectedClr', [
                    unselectedColor.r,
                    unselectedColor.g,
                    unselectedColor.b,
                    unselectedColor.a
                ]);
            }
        }
        // staged for scatterVisibility, which runs after the id pass
        if (!forPick) {
            this.frameFilterVisible = filterVisible && ringsCount > 0;
            this.frameTail = showCenters;
            this.frameStochasticIds = (centersMask & 1) !== 0 && (ringsMask & 1) === 0;
            this.frameRangeBase = ringsBase;
            this.frameRangeCount = ringsCount;
            const key = this.frameIdKey;
            key.set(this.viewProjection.data);
            key[16] = targetSize.width;
            key[17] = targetSize.height;
            key[18] = ringsBase;
            key[19] = ringsCount;
            key[20] = ringsMask;
            key[21] = ringSize;
            key[22] = radialSort ? 1 : 0;
            key[23] = this.stochastic ? 1 : 0;
            key[24] = showCenters ? 1 : 0;
            // the size cull and the anti-aliased dilation decide which
            // footprints reach the id pass, and how large
            key[25] = minPixelSize;
            key[26] =
                selectedSplat && effectiveModel(selectedSplat.resource.model, antiAlias) === 'antialiased' ? 1 : 0;
            // the colour panel's previewed transparency scales the selected
            // layer's opacity, and a gaussian previewed to zero drops out (the
            // pick previews it too); the other grade terms leave ownership be
            key[27] = pending && !this.scene.viewOverride ? this.previewTerms.transparency : 1;
            key[28] = this.frameStochasticIds ? 1 : 0;
            this.updateIdPass();
        }
        this.submissionCpuMs = performance.now() - start;
    }

    // Whether this frame runs the id pass (Camera enables it whenever x-ray
    // off wants the bits; this turns it off when they would not change): the
    // first frame of a move runs it, the frames that continue the move skip
    // it, and the frame the scene settles on runs it again. A move is the
    // camera's or a layer's (a gizmo drag, say). A mouse drag of the camera
    // is one move from press to release, pauses included, so it runs once
    // the drag is released and the camera has coasted to a stop
    private updateIdPass() {
        const { scene } = this;
        const camera = scene.camera;
        const moved = scene.cameraChanged || scene.elementsChanged;
        const moving = camera.controller.held() || (moved && this.prevMoved);
        this.prevMoved = moved;
        if (!camera.visibilityIds || !this.frameFilterVisible) {
            this.idValid = false;
            this.idPassOwed = false;
            camera.idClearPass.enabled = false;
            camera.idPass.enabled = false;
            camera.visibilityPass.enabled = false;
            return;
        }
        let changed =
            !this.idValid ||
            camera.visibilityBuffer !== this.idTexture ||
            this.contentVersion !== this.idContentVersion;
        for (let i = 0; i < ID_KEY_SIZE && !changed; i++) {
            changed = this.frameIdKey[i] !== this.idKey[i];
        }
        const run = changed && !moving;
        camera.idClearPass.enabled = run;
        camera.idPass.enabled = run;
        camera.visibilityPass.enabled = run;
        if (run) {
            this.idValid = true;
            this.idKey.set(this.frameIdKey);
            this.idTexture = camera.visibilityBuffer;
            this.idContentVersion = this.contentVersion;
        }
        // owed only while the bits are stale: a move that returns to the
        // cached view clears the debt with no pass
        this.idPassOwed = changed && !run;
    }

    // whether this frame should run the id pass: x-ray off, with the markers
    // up and a layer selected. Camera asks before the frame
    visibilityWanted() {
        const { events, camera } = this.scene;
        return (
            camera.renderOverlays &&
            !!events.invoke('selection') &&
            !!events.invoke('selection.useDepth') &&
            !!events.invoke('view.editView')
        );
    }

    // the id pass draws the splat material as its opaque, depth-writing id
    // variant (the splat shader's ID_PASS, stochastic in centres mode),
    // restored after the pass. The test is strict so that of two footprints at
    // equal depth the first drawn, the nearer in the front-to-back order,
    // keeps the pixel
    beginIdPass() {
        this.idPassDepthFunc = this.material.depthFunc;
        this.material.setDefine('ID_PASS', '');
        this.material.setDefine('ID_STOCHASTIC', this.frameStochasticIds ? '' : undefined);
        this.material.blendType = BLEND_NONE;
        this.material.depthWrite = true;
        this.material.depthFunc = FUNC_LESS;
        this.material.update();
    }

    endIdPass() {
        this.material.setDefine('ID_PASS', undefined);
        this.material.setDefine('ID_STOCHASTIC', undefined);
        this.material.blendType = this.stochastic ? BLEND_NONE : BLEND_PREMULTIPLIED;
        this.material.depthWrite = this.stochastic;
        this.material.depthFunc = this.idPassDepthFunc;
        this.material.update();
    }

    // Camera's compute pass after the id pass: scatter its target into the
    // bits, which the splat pass's rings and the centres then read
    scatterVisibility() {
        if (this.frameFilterVisible) {
            this.scatterBits();
        }
    }

    // Camera's compute pass between the splat and gizmo passes
    afterSplatPass() {
        this.reduceDepth();
    }

    // clear the bits and scatter the id pass's target into them; false if
    // there is no target to read
    private scatterBits() {
        const { scene, device } = this;
        const idTexture = scene.camera.visibilityBuffer;
        if (!idTexture) {
            return false;
        }
        this.visibleBits.clear();
        if (this.frameStochasticIds) {
            // the display's id target: entry + 1, zero where none
            this.dispatchVisibilitySample(
                idTexture,
                this.visibleBits,
                this.frameRangeBase,
                this.frameRangeCount,
                0xffffffff,
                0
            );
        } else {
            const compute = this.getVisibilityCompute();
            compute.setParameter('idTexture', idTexture);
            compute.setParameter('visible', this.visibleBits);
            compute.setParameter('width', idTexture.width);
            compute.setParameter('height', idTexture.height);
            compute.setParameter('capacity', this.capacity);
            compute.setParameter('pad0', 0);
            compute.setupDispatch(Math.ceil(idTexture.width / 8), Math.ceil(idTexture.height / 8));
            device.computeDispatch([compute], 'ProjectedSplatVisibility');
        }

        // the size-culled tail, which the splat pass never drew (the sample
        // kernel covers it in stochastic mode)
        if (this.frameTail && !this.frameStochasticIds && this.compactEntries && this.cacheA) {
            const tail = this.getVisibilityTailCompute();
            tail.setParameter('compactEntries', this.compactEntries);
            tail.setParameter('splatCounter', this.splatCounter);
            tail.setParameter('cacheA', this.cacheA);
            tail.setParameter('idTexture', idTexture);
            tail.setParameter('visible', this.visibleBits);
            tail.setParameter('width', idTexture.width);
            tail.setParameter('height', idTexture.height);
            tail.setParameter('capacity', this.capacity);
            tail.setParameter('cacheWidth', this.cacheWidth);
            Compute.calcDispatchSize(Math.ceil(this.capacity / WORKGROUP_SIZE), this.dispatchSize);
            tail.setupDispatch(this.dispatchSize.x, this.dispatchSize.y);
            device.computeDispatch([tail], 'ProjectedSplatVisibilityTail');
        }
        return true;
    }

    // set a bit in bits for each gaussian of the entry range that shows enough
    // in idTexture (see projectedSplatVisibilitySample): entry = id + idOffset
    // unless id is idNone. Reads the current projection, so it runs on the
    // frame or pick that drew idTexture
    private dispatchVisibilitySample(
        idTexture: Texture,
        bits: StorageBuffer,
        rangeBase: number,
        rangeCount: number,
        idOffset: number,
        idNone: number
    ) {
        const compute = this.getVisibilitySampleCompute();
        compute.setParameter('compactEntries', this.compactEntries);
        compute.setParameter('splatCounter', this.splatCounter);
        compute.setParameter('cacheA', this.cacheA);
        compute.setParameter('cacheB', this.cacheB);
        compute.setParameter('idTexture', idTexture);
        compute.setParameter('visible', bits);
        compute.setParameter('width', idTexture.width);
        compute.setParameter('height', idTexture.height);
        compute.setParameter('capacity', this.capacity);
        compute.setParameter('cacheWidth', this.cacheWidth);
        compute.setParameter('rangeBase', rangeBase);
        compute.setParameter('rangeCount', rangeCount);
        compute.setParameter('idOffset', idOffset);
        compute.setParameter('idNone', idNone);
        compute.setParameter('cutoff', VISIBLE_CUTOFF);
        compute.setParameter('radial', this.idDepthParams[0]);
        compute.setParameter('projX', this.idDepthParams[1]);
        compute.setParameter('projY', this.idDepthParams[2]);
        Compute.calcDispatchSize(Math.ceil(this.capacity / WORKGROUP_SIZE), this.dispatchSize);
        compute.setupDispatch(this.dispatchSize.x, this.dispatchSize.y);
        this.device.computeDispatch([compute], 'ProjectedSplatVisibilitySample');
    }

    // Centres mode with x-ray off: the instances of splat a pick can select,
    // the gaussians that show enough in the stochastic id pick just rendered
    // into idTexture (Picker.prepareId with stochastic set, which also
    // projected the gesture's frame). The marker display applies the same
    // rule to its own id pass, so what is picked is what the centres show
    async pickVisibility(splat: Splat, idTexture: Texture): Promise<Set<number>> {
        const visible = new Set<number>();
        const placement = this.placements.find((item) => item.splat === splat);
        if (!placement || placement.count === 0 || !this.compactEntries || !this.cacheA || !this.cacheB) {
            return visible;
        }
        const byteSize = Math.max(1, Math.ceil(this.capacity / 32)) * 4;
        if (!this.pickBits || this.pickBits.byteSize !== byteSize) {
            this.pickBits?.destroy();
            this.pickBits = new StorageBuffer(this.device, byteSize, BUFFERUSAGE_COPY_SRC | BUFFERUSAGE_COPY_DST);
        }
        this.pickBits.clear();
        // the pick's id target: the instance index, all ones where none
        this.dispatchVisibilitySample(
            idTexture,
            this.pickBits,
            placement.entryBase,
            placement.count,
            placement.entryBase,
            0xffffffff
        );

        // entryBase is ENTRY_ALIGNMENT-aligned, so the layer's bits start on a word
        const firstWord = placement.entryBase / 32;
        const words = Math.ceil(placement.count / 32);
        const bytes = (await this.pickBits.read(firstWord * 4, words * 4, null, true)) as Uint8Array;
        const bits = new Uint32Array(bytes.buffer, bytes.byteOffset, words);
        for (let w = 0; w < words; w++) {
            let word = bits[w];
            while (word !== 0) {
                const bit = 31 - Math.clz32(word & -word);
                visible.add(w * 32 + bit);
                word &= word - 1;
            }
        }
        return visible;
    }

    private getVisibilitySampleCompute() {
        if (!this.visibilitySampleCompute) {
            const uniformBufferFormat = new UniformBufferFormat(this.device, [
                new UniformFormat('width', UNIFORMTYPE_UINT),
                new UniformFormat('height', UNIFORMTYPE_UINT),
                new UniformFormat('capacity', UNIFORMTYPE_UINT),
                new UniformFormat('cacheWidth', UNIFORMTYPE_UINT),
                new UniformFormat('rangeBase', UNIFORMTYPE_UINT),
                new UniformFormat('rangeCount', UNIFORMTYPE_UINT),
                new UniformFormat('idOffset', UNIFORMTYPE_UINT),
                new UniformFormat('idNone', UNIFORMTYPE_UINT),
                new UniformFormat('cutoff', UNIFORMTYPE_FLOAT),
                new UniformFormat('radial', UNIFORMTYPE_UINT),
                new UniformFormat('projX', UNIFORMTYPE_FLOAT),
                new UniformFormat('projY', UNIFORMTYPE_FLOAT)
            ]);
            const bindGroupFormat = new BindGroupFormat(this.device, [
                new BindStorageBufferFormat('compactEntries', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('splatCounter', SHADERSTAGE_COMPUTE, true),
                new BindTextureFormat('cacheA', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false),
                new BindTextureFormat('cacheB', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false),
                new BindTextureFormat('idTexture', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_FLOAT, false),
                new BindStorageBufferFormat('visible', SHADERSTAGE_COMPUTE),
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
            ]);
            this.visibilitySampleShader = new Shader(this.device, {
                name: 'ProjectedSplatVisibilitySample',
                shaderLanguage: SHADERLANGUAGE_WGSL,
                cshader: projectedSplatVisibilitySample,
                computeBindGroupFormat: bindGroupFormat,
                computeUniformBufferFormats: { uniforms: uniformBufferFormat }
            });
            this.visibilitySampleBindGroupFormat = bindGroupFormat;
            this.visibilitySampleCompute = new Compute(
                this.device,
                this.visibilitySampleShader,
                'ProjectedSplatVisibilitySample'
            );
        }
        return this.visibilitySampleCompute;
    }

    private getVisibilityCompute() {
        if (!this.visibilityCompute) {
            const uniformBufferFormat = new UniformBufferFormat(this.device, [
                new UniformFormat('width', UNIFORMTYPE_UINT),
                new UniformFormat('height', UNIFORMTYPE_UINT),
                new UniformFormat('capacity', UNIFORMTYPE_UINT),
                new UniformFormat('pad0', UNIFORMTYPE_UINT)
            ]);
            const bindGroupFormat = new BindGroupFormat(this.device, [
                new BindTextureFormat('idTexture', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_FLOAT, false),
                new BindStorageBufferFormat('visible', SHADERSTAGE_COMPUTE),
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
            ]);
            this.visibilityShader = new Shader(this.device, {
                name: 'ProjectedSplatVisibility',
                shaderLanguage: SHADERLANGUAGE_WGSL,
                cshader: projectedSplatVisibility,
                computeBindGroupFormat: bindGroupFormat,
                computeUniformBufferFormats: { uniforms: uniformBufferFormat }
            });
            this.visibilityBindGroupFormat = bindGroupFormat;
            this.visibilityCompute = new Compute(this.device, this.visibilityShader, 'ProjectedSplatVisibility');
        }
        return this.visibilityCompute;
    }

    private getVisibilityTailCompute() {
        if (!this.visibilityTailCompute) {
            const uniformBufferFormat = new UniformBufferFormat(this.device, [
                new UniformFormat('width', UNIFORMTYPE_UINT),
                new UniformFormat('height', UNIFORMTYPE_UINT),
                new UniformFormat('capacity', UNIFORMTYPE_UINT),
                new UniformFormat('cacheWidth', UNIFORMTYPE_UINT)
            ]);
            const bindGroupFormat = new BindGroupFormat(this.device, [
                new BindStorageBufferFormat('compactEntries', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('splatCounter', SHADERSTAGE_COMPUTE, true),
                new BindTextureFormat('cacheA', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_UINT, false),
                new BindTextureFormat('idTexture', SHADERSTAGE_COMPUTE, undefined, SAMPLETYPE_FLOAT, false),
                new BindStorageBufferFormat('visible', SHADERSTAGE_COMPUTE),
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE)
            ]);
            this.visibilityTailShader = new Shader(this.device, {
                name: 'ProjectedSplatVisibilityTail',
                shaderLanguage: SHADERLANGUAGE_WGSL,
                cshader: projectedSplatVisibilityTail,
                computeBindGroupFormat: bindGroupFormat,
                computeUniformBufferFormats: { uniforms: uniformBufferFormat }
            });
            this.visibilityTailBindGroupFormat = bindGroupFormat;
            this.visibilityTailCompute = new Compute(
                this.device,
                this.visibilityTailShader,
                'ProjectedSplatVisibilityTail'
            );
        }
        return this.visibilityTailCompute;
    }

    get stats(): ProjectedRendererStats {
        const cacheBytes = this.cacheWidth * this.cacheHeight * 20 * (this.capacity > 0 ? 1 : 0);
        // 4 bytes of sort key plus 4 of compacted entry index, per slot
        const keyBytes = this.capacity * 8;
        const estimatedRadixBytes = this.capacity * 12;
        const resources = new Set(this.placements.map((placement) => placement.splat.resource));
        const splats = new Set(this.placements.map((placement) => placement.splat));
        const sourceBytes = Array.from(resources).reduce((sum, resource) => {
            return (
                sum +
                Array.from(resource.streams.textures.values()).reduce(
                    (textureSum, texture) => textureSum + texture.gpuSize,
                    0
                )
            );
        }, 0);
        // the instance list (source row + flags + palette indices) is the whole
        // of the per-gaussian editable data now
        const editingBytes = Array.from(splats).reduce((sum, splat) => sum + splat.instances.byteSize, 0);
        const totalTransientBytes = cacheBytes + keyBytes + estimatedRadixBytes;
        return {
            placements: this.placements.length,
            projectedSplats: this.capacity,
            sourceBytes,
            editingBytes,
            cacheBytes,
            keyBytes,
            estimatedRadixBytes,
            totalTransientBytes,
            totalSplatGpuBytes: sourceBytes + editingBytes + totalTransientBytes,
            submissionCpuMs: this.submissionCpuMs,
            gpuFrameMs: this.device.gpuProfiler['_frameTime'] ?? 0,
            motionContribution: this.motionContribution,
            occlusionActive: this.occlusionCull && this.prevValid
        };
    }

    destroy() {
        for (const placement of this.placements) {
            placement.compute?.destroy();
        }
        for (const variant of this.variants.values()) {
            variant.shader.destroy();
            variant.bindGroupFormat.destroy();
        }
        this.sortKeys?.destroy();
        this.compactEntries?.destroy();
        this.splatCounter?.destroy();
        this.argsCompute?.destroy();
        this.argsShader?.destroy();
        this.argsBindGroupFormat?.destroy();
        this.depthMax?.destroy();
        this.depthReduceCompute?.destroy();
        this.depthReduceShader?.destroy();
        this.depthReduceBindGroupFormat?.destroy();
        this.visibleBits.destroy();
        this.visibilityCompute?.destroy();
        this.visibilityShader?.destroy();
        this.visibilityBindGroupFormat?.destroy();
        this.visibilityTailCompute?.destroy();
        this.visibilityTailShader?.destroy();
        this.visibilityTailBindGroupFormat?.destroy();
        this.visibilitySampleCompute?.destroy();
        this.visibilitySampleShader?.destroy();
        this.visibilitySampleBindGroupFormat?.destroy();
        this.pickBits?.destroy();
        this.footprintCompute?.destroy();
        this.footprintShader?.destroy();
        this.footprintBindGroupFormat?.destroy();
        this.footprintOutput?.destroy();
        this.footprintIntervals?.destroy();
        this.cacheA?.destroy();
        this.cacheB?.destroy();
        this.sorter.destroy();
        this.entity.destroy();
        this.meshInstance.destroy();
        this.material.destroy();
        this.centersEntity.destroy();
        this.centersMeshInstance.destroy();
        this.centersMaterial.destroy();
        this.centersFadeMeshInstance.destroy();
        this.centersFadeMaterial.destroy();
    }
}

export { ProjectedSplatRenderer };
export type { ProjectedRendererStats };
