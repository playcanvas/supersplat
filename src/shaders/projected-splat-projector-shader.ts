import { applyColorGradeWGSL, paletteGradeWGSL } from './color-grade-chunk';
import { indexToUvWGSL, paletteMatrixWGSL } from './palette-chunk';
import { compactTailWGSL, overlayEligibleWGSL, splatAlphaWGSL } from './projected-splat-chunk';
import { stochasticWarpWGSL } from './stochastic-warp-chunk';

const shCode = (bands: number) => {
    if (bands === 0) {
        return `
fn evaluateSH(sourceUv: vec2i, direction: vec3f) -> vec3f {
    return vec3f(0.0);
}`;
    }

    const count = bands === 1 ? 3 : bands === 2 ? 8 : bands === 3 ? 15 : 24;
    const loads = [
        `let first = textureLoad(splatSH_1to3, sourceUv, 0);
    let scale = bitcast<f32>(first.x);
    coefficients[0] = unpack111011s(first.y);
    coefficients[1] = unpack111011s(first.z);
    coefficients[2] = unpack111011s(first.w);`
    ];

    if (bands > 1) {
        loads.push(`let second = textureLoad(splatSH_4to7, sourceUv, 0);
    coefficients[3] = unpack111011s(second.x);
    coefficients[4] = unpack111011s(second.y);
    coefficients[5] = unpack111011s(second.z);
    coefficients[6] = unpack111011s(second.w);
    coefficients[7] = unpack111011s(textureLoad(splatSH_8to11, sourceUv, 0).x);`);
    }

    if (bands > 2) {
        loads[loads.length - 1] = `let second = textureLoad(splatSH_4to7, sourceUv, 0);
    coefficients[3] = unpack111011s(second.x);
    coefficients[4] = unpack111011s(second.y);
    coefficients[5] = unpack111011s(second.z);
    coefficients[6] = unpack111011s(second.w);
    let third = textureLoad(splatSH_8to11, sourceUv, 0);
    coefficients[7] = unpack111011s(third.x);
    coefficients[8] = unpack111011s(third.y);
    coefficients[9] = unpack111011s(third.z);
    coefficients[10] = unpack111011s(third.w);
    let fourth = textureLoad(splatSH_12to15, sourceUv, 0);
    coefficients[11] = unpack111011s(fourth.x);
    coefficients[12] = unpack111011s(fourth.y);
    coefficients[13] = unpack111011s(fourth.z);
    coefficients[14] = unpack111011s(fourth.w);`;
    }

    if (bands > 3) {
        loads.push(`let fifth = textureLoad(splatSH_16to19, sourceUv, 0);
    coefficients[15] = unpack111011s(fifth.x);
    coefficients[16] = unpack111011s(fifth.y);
    coefficients[17] = unpack111011s(fifth.z);
    coefficients[18] = unpack111011s(fifth.w);
    let sixth = textureLoad(splatSH_20to23, sourceUv, 0);
    coefficients[19] = unpack111011s(sixth.x);
    coefficients[20] = unpack111011s(sixth.y);
    coefficients[21] = unpack111011s(sixth.z);
    coefficients[22] = unpack111011s(sixth.w);
    coefficients[23] = unpack111011s(textureLoad(splatSH_24, sourceUv, 0).x);`);
    }

    const band2 =
        bands > 1
            ? `
    let xx = direction.x * direction.x;
    let yy = direction.y * direction.y;
    let zz = direction.z * direction.z;
    let xy = direction.x * direction.y;
    let yz = direction.y * direction.z;
    let xz = direction.x * direction.z;
    result += coefficients[3] * (1.0925484305920792 * xy)
        + coefficients[4] * (-1.0925484305920792 * yz)
        + coefficients[5] * (0.31539156525252005 * (2.0 * zz - xx - yy))
        + coefficients[6] * (-1.0925484305920792 * xz)
        + coefficients[7] * (0.5462742152960396 * (xx - yy));`
            : '';

    const band3 =
        bands > 2
            ? `
    result += coefficients[8] * (-0.5900435899266435 * direction.y * (3.0 * xx - yy))
        + coefficients[9] * (2.890611442640554 * xy * direction.z)
        + coefficients[10] * (-0.4570457994644658 * direction.y * (4.0 * zz - xx - yy))
        + coefficients[11] * (0.3731763325901154 * direction.z * (2.0 * zz - 3.0 * xx - 3.0 * yy))
        + coefficients[12] * (-0.4570457994644658 * direction.x * (4.0 * zz - xx - yy))
        + coefficients[13] * (1.445305721320277 * direction.z * (xx - yy))
        + coefficients[14] * (-0.5900435899266435 * direction.x * (xx - 3.0 * yy));`
            : '';

    const band4 =
        bands > 3
            ? `
    result += coefficients[15] * (2.5033429417967046 * xy * (xx - yy))
        + coefficients[16] * (-1.7701307697799304 * yz * (3.0 * xx - yy))
        + coefficients[17] * (0.9461746957575601 * xy * (7.0 * zz - 1.0))
        + coefficients[18] * (-0.6690465435572892 * yz * (7.0 * zz - 3.0))
        + coefficients[19] * (0.10578554691520431 * (zz * (35.0 * zz - 30.0) + 3.0))
        + coefficients[20] * (-0.6690465435572892 * xz * (7.0 * zz - 3.0))
        + coefficients[21] * (0.47308734787878004 * (xx - yy) * (7.0 * zz - 1.0))
        + coefficients[22] * (-1.7701307697799304 * xz * (xx - 3.0 * yy))
        + coefficients[23] * (0.6258357354491761 * (xx * (xx - 3.0 * yy) - yy * (3.0 * xx - yy)));`
            : '';

    return `
fn unpack111011s(bits: u32) -> vec3f {
    let value = vec3u((vec3u(bits) >> vec3u(21u, 11u, 0u)) & vec3u(0x7ffu, 0x3ffu, 0x7ffu));
    return vec3f(value) / vec3f(2047.0, 1023.0, 2047.0) * 2.0 - 1.0;
}

fn evaluateSH(sourceUv: vec2i, direction: vec3f) -> vec3f {
    var coefficients: array<vec3f, ${count}>;
    ${loads.join('\n    ')}
    var result = 0.4886025119029199 * (
        -coefficients[0] * direction.y
        + coefficients[1] * direction.z
        - coefficients[2] * direction.x
    );${band2}${band3}${band4}
    return result * scale;
}`;
};

const projectedSplatProjector = (bands: number) => /* wgsl */ `
struct ProjectorUniforms {
    numSplats: u32,
    entryBase: u32,
    entryCount: u32,
    instanceBase: u32,
    sourceWidth: u32,
    cacheWidth: u32,
    viewport: vec2f,
    isOrtho: u32,
    focal: vec2f,
    model: mat4x4f,
    view: mat4x4f,
    viewProj: mat4x4f,
    cameraPosition: vec3f,
    // the colour panel's uncommitted grade, previewed on the edit target only:
    // 0 = off, 1 = selected instances, 2 = every instance (an empty selection
    // means the whole layer). Locked instances are never a target, matching
    // SplatsColorOp.forEachTarget.
    previewMode: u32,
    colorAlpha: f32,
    // rows of the affine colour grade, see color-grade-chunk
    colorRow0: vec4f,
    colorRow1: vec4f,
    colorRow2: vec4f,
    lockedColor: vec4f,
    visible: u32,
    selectionEnabled: u32,
    pickOp: i32,
    minPixelSize: f32,
    // the layer was trained with antialiasing (Mip-Splatting style): draw it
    // with its training filter and opacity compensation, see AA_FILTER
    antiAlias: u32,
    // the orthographic sort key's linear range: the camera clip planes
    near: f32,
    far: f32,
    radialSort: u32,
    // the perspective sort key's log range (logSortKey): the bit pattern of the
    // nearest distance it spans, and keys per unit of bit pattern
    sortKeyMinBits: i32,
    sortKeyScale: f32,
    // total cache entries: the culled tail of the compact list grows down from
    // here (compactTailSlot)
    capacity: u32,
    // keep culled splats projected, for the centres overlay, instead of
    // dropping them
    keepCulled: u32,
    // minimum alpha mass of a projected gaussian, in pixels; 0 = off
    minContribution: f32,
    // splats exempt from the contribution and occlusion culls because their
    // ring would draw: a group mask, bit 0 the unselected splats, bit 1 the
    // selected ones (overlayEligible decides)
    keepRings: u32,
    // the previous stochastic frame, for the occlusion cull: its view and
    // view-projection, its clip-z mapping (a, b, isOrtho - the render shader's
    // clipZParams, with warp strength in w), viewport and focal length, and
    // the block grid of its max-depth map. occlusionEnabled is 0 when no
    // usable previous frame exists
    prevViewProj: mat4x4f,
    prevView: mat4x4f,
    prevClipZ: vec4f,
    prevViewport: vec2f,
    prevFocal: vec2f,
    occlusionBlocksX: u32,
    occlusionBlocksY: u32,
    occlusionBlock: f32,
    occlusionEnabled: u32,
    // analysis views for render_view: 0 off, 1 colour by property (viewProp
    // uses the histogram's property modes, mapped over viewRange), 2 selection
    // highlight, 3 flat layer colour (viewColor), 4 shaded by splat normal
    viewMode: u32,
    viewProp: u32,
    viewRange: vec2f,
    viewColor: vec4f
}

// Turbo colour map (polynomial fit): blue at 0, red at 1
fn turbo(x: f32) -> vec3f {
    let t = clamp(x, 0.0, 1.0);
    let v4 = vec4f(1.0, t, t * t, t * t * t);
    let v2 = v4.zw * v4.z;
    return clamp(vec3f(
        dot(v4, vec4f(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2f(-152.94239396, 59.28637943)),
        dot(v4, vec4f(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2f(4.27729857, 2.82956604)),
        dot(v4, vec4f(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2f(-89.90310912, 27.34824973))
    ), vec3f(0.0), vec3f(1.0));
}

// compaction output: surviving splats are appended to a dense list, so the sort
// and the draw cover the visible count instead of the whole capacity. sortKeys
// and compactEntries are indexed by compact slot, not by entry; the cache stays
// indexed by entry, and the entry index rides along as the sort payload so
// gaussian ids keep their meaning downstream (picking, rings, stochastic dither).
// With the centres overlay up, splats that fail the size, contribution or
// occlusion cull are appended to a tail growing down from the end of
// compactEntries (counted in splatCounter[1], placed by compactTailSlot); only
// the centres draw reads it
@group(0) @binding(0) var<storage, read_write> sortKeys: array<u32>;
@group(0) @binding(1) var<storage, read_write> compactEntries: array<u32>;
@group(0) @binding(2) var<storage, read_write> splatCounter: array<atomic<u32>>;
@group(0) @binding(3) var cacheA: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(4) var cacheB: texture_storage_2d<r32uint, write>;
@group(0) @binding(5) var<storage, read> instanceSource: array<u32>;
@group(0) @binding(6) var<storage, read> instanceFlags: array<u32>;
@group(0) @binding(7) var<storage, read> instancePalette: array<u32>;
// max depth per block of the previous stochastic frame (projected-splat-depth-reduce-shader)
@group(0) @binding(8) var<storage, read> prevDepthMax: array<f32>;
@group(0) @binding(9) var transformA: texture_2d<u32>;
@group(0) @binding(10) var transformB: texture_2d<f32>;
@group(0) @binding(11) var splatColor: texture_2d<f32>;
@group(0) @binding(12) var transformPalette: texture_2d<f32>;
@group(0) @binding(13) var colorPalette: texture_2d<f32>;
${bands > 0 ? '@group(0) @binding(14) var splatSH_1to3: texture_2d<u32>;' : ''}
${bands > 1 ? '@group(0) @binding(15) var splatSH_4to7: texture_2d<u32>;\n@group(0) @binding(16) var splatSH_8to11: texture_2d<u32>;' : ''}
${bands > 2 ? '@group(0) @binding(17) var splatSH_12to15: texture_2d<u32>;' : ''}
${bands > 3 ? '@group(0) @binding(18) var splatSH_16to19: texture_2d<u32>;\n@group(0) @binding(19) var splatSH_20to23: texture_2d<u32>;\n@group(0) @binding(20) var splatSH_24: texture_2d<u32>;' : ''}
@group(0) @binding(${14 + (bands > 0 ? 1 : 0) + (bands > 1 ? 2 : 0) + (bands > 2 ? 1 : 0) + (bands > 3 ? 3 : 0)}) var<uniform> uniforms: ProjectorUniforms;

${shCode(bands)}
${indexToUvWGSL('sourceCoord', 'uniforms.sourceWidth')}
${indexToUvWGSL('cacheCoord', 'uniforms.cacheWidth')}
${paletteMatrixWGSL}
${applyColorGradeWGSL}
${paletteGradeWGSL}
${overlayEligibleWGSL}
${compactTailWGSL}
${splatAlphaWGSL}
${stochasticWarpWGSL}

fn rotationMatrix(qIn: vec4f) -> mat3x3f {
    let q = normalize(qIn);
    let x = q.x;
    let y = q.y;
    let z = q.z;
    let w = q.w;
    return mat3x3f(
        vec3f(1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y)),
        vec3f(2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x)),
        vec3f(2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y))
    );
}

const MAX_SORT_KEY = (1u << 20u) - 1u;

// screen-space filters added to the projected covariance, in pixels squared:
// the standard 3DGS dilation, and the smaller filter splats trained with
// antialiasing were trained with - 0.1 for most trainers, including
// Mip-Splatting and Brush's mip mode, as the engine's antiAliasFilterSize
const LOWPASS = 0.3;
const AA_FILTER = 0.1;

// sort key spaced by log distance, as in the engine's projector. A positive
// float's bit pattern grows with its value almost exactly as its log2, so keys
// taken from the bits give every doubling of distance the same number of keys,
// and stray far splats cost no precision near the camera. The bits are
// measured from those of a distance ten doublings inside the near clip, and
// inverted so far splats sort first
fn logSortKey(value: f32) -> u32 {
    let bits = bitcast<i32>(value) - uniforms.sortKeyMinBits;
    let keyFromNear = clamp(f32(bits) * uniforms.sortKeyScale, 0.0, f32(MAX_SORT_KEY));
    return MAX_SORT_KEY - u32(keyFromNear);
}

// per-instance editor state, packed 4 bytes to a word
fn instanceFlagByte(instance: u32) -> u32 {
    return (instanceFlags[instance >> 2u] >> ((instance & 3u) * 8u)) & 0xffu;
}

@compute @workgroup_size(256)
fn main(
    @builtin(global_invocation_id) gid: vec3u,
    @builtin(num_workgroups) numWorkgroups: vec3u
) {
    let localIndex = gid.y * numWorkgroups.x * 256u + gid.x;
    if (localIndex >= uniforms.entryCount) {
        return;
    }

    // entries beyond the live instance count are reserved slack
    let entry = uniforms.entryBase + localIndex;
    if (localIndex >= uniforms.numSplats || uniforms.visible == 0u) {
        return;
    }

    // per-instance channels are indexed by instance; the static gaussian data
    // is reached through the instance's source row
    let instance = uniforms.instanceBase + localIndex;
    let sourceIndex = instanceSource[instance];
    let uv = sourceCoord(sourceIndex);
    let state = instanceFlagByte(instance) & 3u;
    if ((uniforms.pickOp == 0 && state != 0u)
        || (uniforms.pickOp == 1 && state != 1u)
        || (uniforms.pickOp == 2 && (state & 2u) != 0u)) {
        return;
    }

    let a = textureLoad(transformA, uv, 0);
    let b = textureLoad(transformB, uv, 0);
    let packedRotation = unpack2x16float(a.w);
    let rotation = vec4f(packedRotation, b.w, sqrt(max(0.0, 1.0 - dot(vec3f(packedRotation, b.w), vec3f(packedRotation, b.w)))));
    let localCenter = bitcast<vec3f>(a.xyz);
    let paletteWord = instancePalette[instance];
    let model = uniforms.model * paletteMatrix(paletteWord & 0xffffu);
    let worldCenter = model * vec4f(localCenter, 1.0);
    let viewCenter = uniforms.view * worldCenter;
    let depth = -viewCenter.z;
    if (uniforms.isOrtho == 0u && depth <= 0.0) {
        return;
    }

    let clip = uniforms.viewProj * worldCenter;
    if (clip.w == 0.0) {
        return;
    }

    let viewport = uniforms.viewport;
    let focal = uniforms.focal;

    let modelView = uniforms.view * model;
    let linear = mat3x3f(modelView[0].xyz, modelView[1].xyz, modelView[2].xyz);
    let gaussian = linear * rotationMatrix(rotation) * mat3x3f(
        vec3f(b.x, 0.0, 0.0),
        vec3f(0.0, b.y, 0.0),
        vec3f(0.0, 0.0, b.z)
    );
    let row0 = vec3f(gaussian[0].x, gaussian[1].x, gaussian[2].x);
    let row1 = vec3f(gaussian[0].y, gaussian[1].y, gaussian[2].y);
    let row2 = vec3f(gaussian[0].z, gaussian[1].z, gaussian[2].z);
    let c00 = dot(row0, row0);
    let c01 = dot(row0, row1);
    let c02 = dot(row0, row2);
    let c11 = dot(row1, row1);
    let c12 = dot(row1, row2);
    let c22 = dot(row2, row2);

    var cov00: f32;
    var cov01: f32;
    var cov11: f32;
    if (uniforms.isOrtho != 0u) {
        cov00 = focal.x * focal.x * c00;
        cov01 = focal.x * focal.y * c01;
        cov11 = focal.y * focal.y * c11;
    } else {
        let safeDepth = max(depth, 0.001);
        let invDepth = 1.0 / safeDepth;
        let jx0 = focal.x * invDepth;
        let jx2 = focal.x * viewCenter.x * invDepth * invDepth;
        let jy1 = focal.y * invDepth;
        let jy2 = focal.y * viewCenter.y * invDepth * invDepth;
        let u00 = jx0 * c00 + jx2 * c02;
        let u01 = jx0 * c01 + jx2 * c12;
        let u02 = jx0 * c02 + jx2 * c22;
        let u11 = jy1 * c11 + jy2 * c12;
        let u12 = jy1 * c12 + jy2 * c22;
        cov00 = u00 * jx0 + u02 * jx2;
        cov01 = u01 * jy1 + u02 * jy2;
        cov11 = u11 * jy1 + u12 * jy2;
    }

    // splats trained with antialiasing are drawn with their training filter, and
    // their opacity scaled by the ratio of the footprint's determinant before
    // and after it (aaFactor, the engine's GSPLAT_AA compensation); without it
    // small and distant splats draw too bright
    let lowpass = select(LOWPASS, AA_FILTER, uniforms.antiAlias != 0u);
    let rawDeterminant = cov00 * cov11 - cov01 * cov01;
    cov00 += lowpass;
    cov11 += lowpass;
    let determinant = cov00 * cov11 - cov01 * cov01;
    if (determinant <= 0.0) {
        return;
    }
    let aaFactor = select(1.0, sqrt(max(rawDeterminant / determinant, 0.0)), uniforms.antiAlias != 0u);
    // the culls measure the standard footprint whatever the filter, so an
    // antialiased layer culls the splats a standard one would. Adding the
    // shift to the covariance adds it to both eigenvalues
    let cullShift = LOWPASS - lowpass;
    let cullDeterminant = determinant + cullShift * (cov00 + cov11) + cullShift * cullShift;

    let mid = 0.5 * (cov00 + cov11);
    let radius = length(vec2f(0.5 * (cov00 - cov11), cov01));
    let lambda1 = mid + radius;
    let lambda2 = max(mid - radius, 0.1);

    // skip splats whose projected size falls below the cull threshold. With the
    // centres overlay up they are projected anyway - their centre still draws -
    // but land in the tail list below instead of among the survivors
    let sizeCulled = 2.0 * sqrt(2.0 * (lambda1 + cullShift)) < uniforms.minPixelSize;
    if (sizeCulled && uniforms.keepCulled == 0u) {
        return;
    }

    // principal-axis direction. When the projected covariance is (near-)circular
    // the eigenvector is undefined and vec2f(cov01, lambda1 - cov00) collapses to
    // zero, so normalize() would yield NaN and poison the whole quad. Isotropic
    // gaussians project to exact circles under an orthographic camera (the
    // perspective Jacobian never breaks the symmetry), so this is the common case
    // for spherical skybox splats, not a corner case - fall back to an arbitrary
    // axis, which is correct for a circle.
    let eigenVec = vec2f(cov01, lambda1 - cov00);
    let eigenLen = length(eigenVec);
    let direction = select(vec2f(1.0, 0.0), eigenVec / eigenLen, eigenLen > 1e-9);
    // Cap the longest radius in screen pixels and scale both axes equally
    // to preserve the ellipse's aspect ratio.
    let maxRadius = min(1024.0, min(viewport.x, viewport.y));
    let len1 = 2.0 * sqrt(2.0 * lambda1);
    let radiusScale = min(1.0, maxRadius / len1);
    let axis1 = len1 * radiusScale * direction;
    let len2 = 2.0 * sqrt(2.0 * lambda2) * radiusScale;
    let axis2 = len2 * vec2f(direction.y, -direction.x);

    let ndc = clip.xy / clip.w;
    let extent = abs(axis1) + abs(axis2);
    let centerPixels = (ndc * 0.5 + 0.5) * viewport;
    if (centerPixels.x + extent.x < 0.0 || centerPixels.x - extent.x > viewport.x
        || centerPixels.y + extent.y < 0.0 || centerPixels.y - extent.y > viewport.y) {
        return;
    }

    // splats whose ring would draw are exempt from the motion culls below:
    // rings draw from the survivor list
    let ringKept = uniforms.keepRings != 0u && overlayEligible(state, uniforms.keepRings);

    // occlusion cull on stochastic frames. The previous stochastic frame's
    // depth buffer samples the visibility function: each pixel kept the
    // nearest fragment that passed its coverage test, so the chance a pixel's
    // depth lies beyond d is the transmittance to d, and the farthest depth
    // over the blocks around a splat bounds what could still have shown
    // behind it there. A splat whose front lies beyond that bound was
    // invisible last frame, up to sampling - a splat with transmittance T
    // escapes a block of N samples with probability (1 - T)^N - and is routed
    // like a size-culled one. Static splats reproject exactly through the
    // previous view, so only true disocclusions arrive a frame late. The
    // gather widens with the footprint - g blocks around the centre covers at
    // least g blocks from it in every direction - and splats wider than two
    // blocks skip the test. The blocks are the previous frame's, so the
    // footprint the splat had there bounds the gather as well: footprints
    // scale with focal length over depth (focal length alone in ortho)
    var occluded = false;
    if (uniforms.occlusionEnabled != 0u && !ringKept) {
        let prevClip = uniforms.prevViewProj * worldCenter;
        let prevDepth = -(uniforms.prevView * worldCenter).z;
        let prevOrtho = uniforms.prevClipZ.z != 0.0;
        let prevLen1 = len1 * (uniforms.prevFocal.x / focal.x)
            * select(depth / max(prevDepth, 0.001), 1.0, prevOrtho);
        let prevNdc = prevClip.xy / max(prevClip.w, 1e-6);
        // The depth map stays in the coordinates it was rasterized in. Match
        // the vertex shader's affine warp, bounding its footprint by the
        // largest axis scale of the local Jacobian (also handles warp toggles).
        var warpedNdc = prevNdc;
        var radius = max(len1, prevLen1);
        if (uniforms.prevClipZ.w > 0.0) {
            let warpScale = warpOffset(prevNdc, vec2f(1.0), uniforms.prevClipZ.w);
            radius *= max(warpScale.x, warpScale.y);
            warpedNdc = warpPosition(prevNdc, uniforms.prevClipZ.w);
        }
        let gather = max(i32(ceil(radius / uniforms.occlusionBlock)), 1);
        if (gather <= 2 && prevClip.w > 0.0 && (prevOrtho || prevDepth > 0.0)) {
            // texture rows run top-down
            let prevPixel = vec2f(warpedNdc.x * 0.5 + 0.5, 0.5 - warpedNdc.y * 0.5) * uniforms.prevViewport;
            let block = vec2i(floor(prevPixel / uniforms.occlusionBlock));
            let blocks = vec2i(i32(uniforms.occlusionBlocksX), i32(uniforms.occlusionBlocksY));
            if (block.x >= gather && block.y >= gather && block.x < blocks.x - gather && block.y < blocks.y - gather) {
                var farthest = 0.0;
                for (var dy = -gather; dy <= gather; dy++) {
                    for (var dx = -gather; dx <= gather; dx++) {
                        farthest = max(farthest, prevDepthMax[u32((block.y + dy) * blocks.x + block.x + dx)]);
                    }
                }
                // the splat's front along the previous view ray, at the same
                // cut-off as the quad's edge, mapped to the depth buffer's
                // clip z the way the render shader maps the centre
                let front = prevDepth - 2.8284 * sqrt(c22);
                let w = select(front, 1.0, prevOrtho);
                if (w > 0.0) {
                    let frontZ = clamp(uniforms.prevClipZ.x * front + uniforms.prevClipZ.y, 0.0, w) / w;
                    occluded = frontZ > farthest;
                }
            }
        }
    }
    if (occluded && uniforms.keepCulled == 0u) {
        return;
    }

    var color = textureLoad(splatColor, uv, 0);
    // the gaussian's committed grade, then the panel's pending one if this
    // gaussian is part of what an Apply would affect. The alpha factors are
    // resolved first, because the contribution cull below needs the opacity
    // the splat will actually draw with; the colour rows wait until after SH
    let grade = paletteGrade(paletteWord >> 16u);
    let previewed = (state & 2u) == 0u &&
        (uniforms.previewMode == 2u || (uniforms.previewMode == 1u && (state & 1u) != 0u));
    var gradedAlpha = color.a * grade.alpha;
    if (previewed) {
        gradedAlpha *= uniforms.colorAlpha;
    }
    // true opacity: above 1 for merged gaussians, up to what the cache byte holds
    gradedAlpha = clamp(gradedAlpha, 0.0, 1.5625);
    // stochastic frames also cull by contribution - the gaussian's alpha mass in
    // pixels, alpha * 2 pi * sqrt(det) of the dilated covariance, the engine's
    // minContribution rule - on top of the size cull. It runs ahead of the SH
    // and colour grade work, so a culled splat costs little more than a
    // size-culled one. A splat whose ring would show is exempt; otherwise it
    // is routed like a size-culled one - dropped, or kept for its centre
    let contributionCulled = !ringKept
        && gradedAlpha * 6.283185 * sqrt(cullDeterminant) < uniforms.minContribution;
    if (contributionCulled && uniforms.keepCulled == 0u) {
        return;
    }
    if (${bands}u > 0u) {
        let worldDirection = normalize(worldCenter.xyz - uniforms.cameraPosition);
        let localDirection = normalize(transpose(mat3x3f(model[0].xyz, model[1].xyz, model[2].xyz)) * worldDirection);
        color = vec4f(color.rgb + evaluateSH(uv, localDirection), color.a);
    }
    var graded = applyColorGrade(color.rgb, grade.row0, grade.row1, grade.row2);
    if (previewed) {
        graded = applyColorGrade(graded, uniforms.colorRow0, uniforms.colorRow1, uniforms.colorRow2);
    }
    color = vec4f(graded, gradedAlpha * aaFactor);

    // analysis views keep a little of the splat's own brightness so form still
    // reads; property values mirror the histogram shader's property modes
    if (uniforms.viewMode != 0u) {
        let luma = dot(clamp(color.rgb, vec3f(0.0), vec3f(1.0)), vec3f(0.299, 0.587, 0.114));
        if (uniforms.viewMode == 1u) {
            let p = uniforms.viewProp;
            var value = 0.0;
            if (p <= 2u) {
                value = worldCenter[p];
            } else if (p == 3u) {
                value = length(worldCenter.xyz);
            } else if (p == 4u) {
                value = depth;
            } else if (p <= 7u) {
                value = color[p - 5u];
            } else if (p == 8u) {
                value = gradedAlpha;
            } else if (p <= 11u) {
                value = b[p - 9u];
            } else if (p == 12u) {
                value = b.x * b.y * b.z;
            } else {
                value = dot(b.xyz, b.xyz);
            }
            let t = (value - uniforms.viewRange.x) / max(uniforms.viewRange.y - uniforms.viewRange.x, 1e-20);
            if (t < 0.0 || t > 1.0) {
                // outside the range: dim grey, so in-range splats stand out
                color = vec4f(vec3f(0.12 + 0.2 * luma), color.a);
            } else {
                // faint splats get enough opacity to be seen
                color = vec4f(turbo(t), max(color.a, 0.5));
            }
        } else if (uniforms.viewMode == 2u) {
            if ((state & 1u) != 0u) {
                color = vec4f(uniforms.viewColor.rgb * (0.6 + 0.4 * luma), max(color.a, 0.5));
            } else {
                color = vec4f(vec3f(0.12 + 0.3 * luma), color.a);
            }
        } else if (uniforms.viewMode == 3u) {
            color = vec4f(uniforms.viewColor.rgb * (0.55 + 0.45 * luma), color.a);
        } else {
            // clay: a flat splat's normal is its shortest axis; light it two-sided
            // from above left with a little colour kept, so curvature, creases
            // and bumps show regardless of paint
            let axes = linear * rotationMatrix(rotation);
            var normal = axes[2];
            if (b.x <= b.y && b.x <= b.z) {
                normal = axes[0];
            } else if (b.y <= b.z) {
                normal = axes[1];
            }
            let lambert = abs(dot(normalize(normal), normalize(vec3f(-0.6, 0.65, 0.45))));
            let clay = mix(vec3f(0.78, 0.76, 0.72), clamp(color.rgb, vec3f(0.0), vec3f(1.0)), 0.25);
            color = vec4f(clay * (0.12 + 0.88 * lambert * lambert), color.a);
        }
    }

    let selected = (state & 1u) != 0u && uniforms.selectionEnabled != 0u;
    let locked = (state & 2u) != 0u;
    if (locked) {
        color *= uniforms.lockedColor;
    }
    // the cache colour stays untinted: the render shader's vertex stage applies
    // the gaussian selection blends, so the ring path can blend from the
    // splat's own colour independently of them
    // zero-alpha gaussians stay in the frame: they are real, editable splats,
    // so rings mode must still draw and pick them. The render shader's vertex
    // stage skips their quads unless a ring would show, so keeping them here
    // costs only cache slots and sort keys
    color = vec4f(max(color.rgb, vec3f(0.0)), color.a);

    // rgb: 10/10/10 unorm with a 2-bit shared exponent (scale 1/2/4/8, range [0, 8])
    let maxChannel = max(color.r, max(color.g, color.b));
    var exponent = 0u;
    if (maxChannel > 4.0) {
        exponent = 3u;
    } else if (maxChannel > 2.0) {
        exponent = 2u;
    } else if (maxChannel > 1.0) {
        exponent = 1u;
    }
    let rgb = vec3u(clamp(color.rgb / f32(1u << exponent), vec3f(0.0), vec3f(1.0)) * 1023.0 + 0.5);

    // center: ndc as snorm16. The offscreen cull above bounds visible centers to
    // |ndc| <= 1 + 2 * extentMax / viewport with extentMax = 2 * maxRadius; the
    // render shader derives the same range from its viewport uniform
    let ndcRange = vec2f(1.0) + vec2f(4.0 * maxRadius) / viewport;

    let cacheUv = cacheCoord(entry);
    textureStore(cacheA, cacheUv, vec4u(
        pack2x16snorm(ndc / ndcRange),
        bitcast<u32>(depth),
        rgb.r | (rgb.g << 10u) | (rgb.b << 20u) | (exponent << 30u),
        pack2x16float(axis1)
    ));
    textureStore(cacheB, cacheUv, vec4u(
        pack2x16float(vec2f(len2, 0.0))
            | (encodeSplatAlpha(color.a) << 16u)
            | select(0u, 0x01000000u, selected)
            | select(0u, 0x02000000u, locked)
    ));
    if (sizeCulled || contributionCulled || occluded) {
        let tail = atomicAdd(&splatCounter[1], 1u);
        compactEntries[compactTailSlot(tail, uniforms.capacity)] = entry;
        return;
    }
    // survivor: claim a slot in the compact list. Only surviving threads contend,
    // which is 0.1-10% of the dispatch in practice
    let slot = atomicAdd(&splatCounter[0], 1u);
    // sort key, back-to-front: the farthest splat gets the smallest key and
    // composites first. Perspective keys are log-spaced (logSortKey) on the
    // view depth, or on the squared distance to the camera when sorting
    // radially, so the order does not change as the camera turns in place; the
    // squared distance's bits follow log2 as well. Orthographic keys linearly
    // normalize view depth over the clip range: near may be negative there (the
    // camera sits inside the bound), and the subtraction handles that with no
    // sign special-case
    if (uniforms.isOrtho != 0u) {
        let normDepth = saturate((depth - uniforms.near) / (uniforms.far - uniforms.near));
        sortKeys[slot] = u32((1.0 - normDepth) * f32(MAX_SORT_KEY));
    } else {
        let sortValue = select(depth, dot(viewCenter.xyz, viewCenter.xyz), uniforms.radialSort != 0u);
        sortKeys[slot] = logSortKey(sortValue);
    }
    compactEntries[slot] = entry;
}
`;

export { projectedSplatProjector };
