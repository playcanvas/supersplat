import { overlayEligibleWGSL, splatAlphaWGSL } from './projected-splat-chunk';
import { stochasticWarpWGSL } from './stochastic-warp-chunk';

const vertexShader = /* wgsl */ `
#include "gsplatOutputVS"

attribute vertex_position: vec3f;

// the frame's draw order over the projector's survivors: sorted back to front
// for blending, or the compact list itself on stochastic frames, whose depth
// test needs no order (see ProjectedSplatRenderer.render). The draw is indirect
// over the survivor count, so the cpu never knows it
var<storage, read> sortedIndices: array<u32>;
var<storage, read> splatCount: array<u32>;
// one bit per cache entry: the gaussians a visible-surface drag could select
// from this camera (the visibility pass, see ProjectedSplatRenderer)
var<storage, read> visible: array<u32>;
var cacheA: texture_2d<u32>;
var cacheB: texture_2d<u32>;

uniform cacheWidth: u32;
uniform viewportSize: vec4f;
uniform clipZParams: vec4f;
uniform pickBase: u32;
uniform pickCount: u32;
uniform pickOp: i32;
uniform pickFootprint: f32;
uniform ringColor: vec4f;
uniform selectedRingColor: vec4f;
uniform selectedColor: vec4f;
uniform ringSize: f32;
uniform ringMask: u32;
uniform ringsBase: u32;
uniform ringsCount: u32;
uniform outlineMode: u32;
uniform showGaussians: u32;
uniform showSelectedGaussians: u32;
uniform warpStrength: f32;
// x-ray off: an unselected ring draws only if its gaussian is selectable
uniform visibleOnly: u32;
// the id pass's radial depth: (radial, the projection's x and y scales, one
// over the squared distance's far end)
uniform idDepthParams: vec4f;

varying gaussianUV: vec2f;
// the two resolved colours - gaussian fill and ring band - travel as six halves
// in three flat words: (fill.r, fill.g), (fill.b, ring.r), (ring.g, ring.b).
// The vertex stage is bound by writing its outputs, not by arithmetic, and the
// three float colours were more than half of them. Every flat varying here is
// the same at all four corners of the quad, so 'either' lets the backend take
// its native provoking vertex instead of emulating WebGPU's first-vertex rule
varying @interpolate(flat, either) packedColor0: u32;
varying @interpolate(flat, either) packedColor1: u32;
varying @interpolate(flat, either) packedColor2: u32;
// bits 0-1 selected/locked, bits 8-15 the opacity byte
varying @interpolate(flat, either) gaussianFlags: u32;
varying @interpolate(flat, either) gaussianId: u32;
varying @interpolate(flat, either) gaussianDepth: f32;

${overlayEligibleWGSL}
${splatAlphaWGSL}
${stochasticWarpWGSL}

// selected markers always draw: they show what is selected, not what could be
fn overlayVisible(entry: u32, flags: u32) -> bool {
    return uniform.visibleOnly == 0u || (flags & 1u) != 0u || (visible[entry >> 5u] & (1u << (entry & 31u))) != 0u;
}

const discardPosition = vec4f(0.0, 0.0, 2.0, 1.0);

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    let order = pcInstanceIndex * 128u + u32(vertex_position.z);
    // the indirect instance count is rounded up to whole 128-quad instances, so
    // the tail of the last one has to be discarded here
    if (order >= splatCount[0]) {
        output.position = discardPosition;
        return output;
    }

    // the ordered list carries cache entry indices, so gaussian ids mean the
    // same on both paths
    #ifdef ID_PASS
        // the id pass draws front to back, so the depth test rejects hidden
        // footprints before they shade
        let entry = sortedIndices[splatCount[0] - 1u - order];
    #else
        let entry = sortedIndices[order];
    #endif
    #ifdef PICK_PASS
        if (entry < uniform.pickBase || entry >= uniform.pickBase + uniform.pickCount) {
            output.position = discardPosition;
            return output;
        }
    #endif
    let uv = vec2i(i32(entry % uniform.cacheWidth), i32(entry / uniform.cacheWidth));
    let a = textureLoad(cacheA, uv, 0);
    let b = textureLoad(cacheB, uv, 0).x;

    let alphaByte = (b >> 16u) & 0xffu;
    let alpha = decodeSplatAlpha(alphaByte);
    let flags = (b >> 24u) & 3u;
    // a zero-alpha splat is invisible to the gaussian pass but is still a real,
    // editable splat: keep its quad wherever rings mode would draw its ring band
    // (mirroring the fragment shader's eligibility test) so it renders and picks
    // there. Everywhere else skip it as before, so an invisible splat can't
    // steal frontmost picks or burn fill
    let ringShown = uniform.ringSize > 0.0
        && entry >= uniform.ringsBase && entry < uniform.ringsBase + uniform.ringsCount
        && overlayEligible(flags, uniform.ringMask);
    #ifdef ID_PASS
        // the id pass computes the visibility bits, so it cannot read them: a
        // splat it skipped for a missing bit would never earn one
        let ringEligible = ringShown;
    #else
        let ringEligible = ringShown && overlayVisible(entry, flags);
    #endif
    // the selection outline counts every selected footprint, however faint:
    // an invisible splat whose ring is hidden still needs it to show selected.
    // Hidden (locked) splats keep their selected bit but are not selected.
    // Picks are unaffected, so what can be selected stays the same
    var keepInvisible = ringEligible;
    #ifndef PICK_PASS
      #ifndef ID_PASS
        keepInvisible = keepInvisible || (uniform.outlineMode != 0u && (flags & 3u) == 1u);
      #endif
    #endif
    if (alpha == 0.0 && !keepInvisible) {
        output.position = discardPosition;
        return output;
    }
    #ifdef ID_PASS
        // the id pass draws the quads the pick would: the selected layer's
        // unlocked gaussians, whatever their fill shows. Locked splats are not
        // drawn by the pick, so they own no pixels
        if ((flags & 2u) != 0u || entry < uniform.ringsBase || entry >= uniform.ringsBase + uniform.ringsCount) {
            output.position = discardPosition;
            return output;
        }
    #endif
    #ifndef PICK_PASS
      #ifndef ID_PASS
        // with the gaussian display off for this splat's group (unselected or
        // selected), quads whose fragments could not contribute anything skip
        // rasterization entirely instead of blending transparent pixels - only
        // ring bands and the selection outline still need them
        let drawn = select(uniform.showGaussians != 0u, uniform.showSelectedGaussians != 0u || uniform.outlineMode != 0u, (flags & 1u) != 0u);
        if (!drawn && !ringEligible) {
            output.position = discardPosition;
            return output;
        }
      #endif
    #endif
    #ifdef PICK_PASS
        if ((uniform.pickOp == 0 && flags != 0u)
            || (uniform.pickOp == 1 && flags != 1u)
            || (uniform.pickOp == 2 && (flags & 2u) != 0u)) {
            output.position = discardPosition;
            return output;
        }
    #endif

    // reconstruct clip position: ndc from snorm16 over the projector's range,
    // w = view depth (1 for ortho), z affine in view depth via clipZParams.xy
    let maxRadius = min(1024.0, min(uniform.viewportSize.x, uniform.viewportSize.y));
    let ndcRange = vec2f(1.0) + vec2f(4.0 * maxRadius) / uniform.viewportSize.xy;
    let ndc = unpack2x16snorm(a.x) * ndcRange;
    let depth = bitcast<f32>(a.y);
    let w = select(depth, 1.0, uniform.clipZParams.z != 0.0);
    let clip = vec4f(ndc * w, clamp(uniform.clipZParams.x * depth + uniform.clipZParams.y, 0.0, w), w);

    let rgbBits = a.z;
    // the splat's own colour: the cache rgb carries no selection tint, so the
    // gaussian and ring blends below each start from it independently. The
    // tint alphas are blend weights; they only apply inside the selection
    // entry range (the edit target with overlays enabled)
    let color = vec3f(vec3u(rgbBits, rgbBits >> 10u, rgbBits >> 20u) & vec3u(1023u))
        * (f32(1u << (rgbBits >> 30u)) / 1023.0);
    var gaussianRgb = color;
    // a selected gaussian tints from the splat's own colour toward the
    // selection colour; the unselected fill is never tinted
    if (entry >= uniform.ringsBase && entry < uniform.ringsBase + uniform.ringsCount && (flags & 3u) == 1u) {
        gaussianRgb = mix(gaussianRgb, uniform.selectedColor.rgb, uniform.selectedColor.a);
    }
    // ring band colours, likewise from the untinted base: an unselected ring
    // toward the flat unselected colour, a selected one toward the selection colour
    let ringRgb = mix(color, uniform.ringColor.rgb, uniform.ringColor.a);
    let selectedRingRgb = mix(color, uniform.selectedRingColor.rgb, uniform.selectedRingColor.a);

    var axis1 = unpack2x16float(a.w);
    var axis2 = unpack2x16float(b).x * normalize(vec2f(axis1.y, -axis1.x));
    #ifdef PICK_PASS
        // id picks select by the footprint slider: scale each axis, clamped so
        // the quad still covers ~a pixel at 0 (centers semantics). Depth picks
        // pass 1 so surface estimation always sees the true footprint
        axis1 *= max(uniform.pickFootprint, 1.0 / max(length(axis1), 1e-6));
        axis2 *= max(uniform.pickFootprint, 1.0 / max(length(axis2), 1e-6));
    #elif defined(ID_PASS)
        // the id pass's quads cover what the pick's would
        axis1 *= max(1.0, 1.0 / max(length(axis1), 1e-6));
        axis2 *= max(1.0, 1.0 / max(length(axis2), 1e-6));
    #endif

    let corner = vertex_position.xy;
    let pixelOffset = corner.x * axis1 + corner.y * axis2;
    let clipOffset = pixelOffset * clip.w * uniform.viewportSize.zw;
    output.position = clip + vec4f(clipOffset, 0.0, 0.0);
    #ifdef STOCHASTIC
        #ifndef PICK_PASS
            if (uniform.warpStrength > 0.0) {
                let warpedCenter = warpPosition(ndc, uniform.warpStrength);
                let warpedOffset = warpOffset(ndc, pixelOffset * uniform.viewportSize.zw, uniform.warpStrength);
                output.position = vec4f((warpedCenter + warpedOffset) * w, clip.z, w);
            }
            // a radial sort, in perspective: the depth test picks the front
            // fragment, so it must order splats as the sort does, by the
            // centre's distance to the camera. Points on one pixel's ray share
            // the ratio of distance to view depth, k = sqrt(1 + lateral^2), so
            // the centre's distance divided by k at a pixel orders by distance
            // there while staying a view depth for the meshes the gaussians
            // cover (the grid, gizmos and tool overlays). k isn't linear across
            // the quad, which interpolates linearly, so it takes k's tangent
            // plane at the centre: exact at the centre, where the splat is most
            // opaque, and interpolated exactly whatever the quad's size (its
            // corners' true k would place a large quad's centre far too near).
            // Each splat has its own plane, so large off-centre splats that
            // overlap can still misorder; exact per-pixel k would cost early-z,
            // and a constant distance would misplace splats against meshes.
            // Per vertex, so early depth rejection still applies
            if (uniform.idDepthParams.x != 0.0 && uniform.clipZParams.z == 0.0) {
                let centreLateral = ndc / uniform.idDepthParams.yz;
                let cornerLateral = (ndc + pixelOffset * uniform.viewportSize.zw) / uniform.idDepthParams.yz;
                let centreK = sqrt(1.0 + dot(centreLateral, centreLateral));
                let cornerK = max(centreK + dot(centreLateral, cornerLateral - centreLateral) / centreK, 1e-3);
                // view depth = distance / k, so ndc z = x + y / view depth is affine in k
                let distance = depth * centreK;
                let ndcZ = uniform.clipZParams.x + uniform.clipZParams.y * cornerK / distance;
                output.position.z = clamp(ndcZ, 0.0, 1.0) * output.position.w;
            }
        #endif
    #endif
    #ifdef ID_PASS
        // the frontmost footprint is the one the sort draws last, so the id
        // pass's depth follows the sort. A radial sort orders by distance to
        // the camera (squared, as the projector keys it), which replaces the
        // clip depth; otherwise the clip depth already orders view depth over
        // the near-far interval, an orthographic camera's negative depths
        // included. Constant over the quad, so the depth test still rejects
        // hidden footprints before they shade
        if (uniform.idDepthParams.x != 0.0) {
            let lateral = ndc / uniform.idDepthParams.yz;
            let distance2 = depth * depth * (1.0 + dot(lateral, lateral));
            output.position.z = clamp(distance2 * uniform.idDepthParams.w, 0.0, 1.0) * output.position.w;
        }
    #endif
    output.gaussianUV = corner;
    let fill = prepareOutputFromGamma(gaussianRgb, clip.w);
    let ring = prepareOutputFromGamma(select(ringRgb, selectedRingRgb, (flags & 1u) != 0u), clip.w);
    output.packedColor0 = pack2x16float(fill.rg);
    output.packedColor1 = pack2x16float(vec2f(fill.b, ring.r));
    output.packedColor2 = pack2x16float(ring.gb);
    output.gaussianFlags = flags | (alphaByte << 8u);
    output.gaussianId = entry - uniform.pickBase;
    // linear view depth for the depth pick (fragment normalizes it by near/far).
    // clip.w carries this for perspective but is a constant 1 in ortho, which
    // collapsed every ortho pick to the same depth; the stored view depth works
    // for both (it equals clip.w under perspective).
    output.gaussianDepth = depth;
    return output;
}
`;

const fragmentShader = /* wgsl */ `
varying gaussianUV: vec2f;
varying @interpolate(flat, either) packedColor0: u32;
varying @interpolate(flat, either) packedColor1: u32;
varying @interpolate(flat, either) packedColor2: u32;
varying @interpolate(flat, either) gaussianFlags: u32;
varying @interpolate(flat, either) gaussianId: u32;
varying @interpolate(flat, either) gaussianDepth: f32;

uniform outlineMode: u32;
// whether the Underlay pass will add the selection's work-buffer share back
// this frame; when it will not, selected gaussians draw in full like the rest
uniform selectionUnderlay: u32;
uniform showGaussians: u32;
uniform showSelectedGaussians: u32;
uniform ringSize: f32;
uniform ringMask: u32;
uniform ringsBase: u32;
uniform ringsCount: u32;
// the unselected colour's alpha: an unselected ring band's opacity
uniform ringOpacity: f32;
uniform pickMode: i32;
uniform pickBase: u32;
uniform cameraParams: vec4f;
uniform visibleOnly: u32;

var<storage, read> visible: array<u32>;

${overlayEligibleWGSL}
${splatAlphaWGSL}

fn overlayVisible(entry: u32, flags: u32) -> bool {
    return uniform.visibleOnly == 0u || (flags & 1u) != 0u || (visible[entry >> 5u] & (1u << (entry & 31u))) != 0u;
}

// the id pass's output (rgba8): the gaussian's cache entry plus one, a byte a
// channel; zero is the clear, where no footprint reached the pixel. The pass
// is opaque, so the alpha byte carries the id too. The visibility compute
// scatters the result into the visible bits
fn idOutput() -> vec4f {
    let id1 = gaussianId + 1u;
    return vec4f(vec4u(id1, id1 >> 8u, id1 >> 16u, id1 >> 24u) & vec4u(255u)) / 255.0;
}

const EXP4 = exp(-4.0);
const INV_EXP4 = 1.0 / (1.0 - EXP4);

fn normExp(x: f32) -> f32 {
    return (exp(x * -4.0) - EXP4) * INV_EXP4;
}

// integer hash (Chris Wellons' "prospector" mix) → uniform u32, used for the
// per-(pixel, splat) stochastic-transparency coverage decision
fn hashU32(x: u32) -> u32 {
    var v = x;
    v ^= v >> 16u;
    v *= 0x7feb352du;
    v ^= v >> 15u;
    v *= 0x846ca68bu;
    v ^= v >> 16u;
    return v;
}

// the stochastic id passes (centres mode, x-ray off): a fragment survives with
// probability equal to its alpha, from a fixed hash of pixel and cache entry so
// a still view always gives the same owners. The nearest survivor owns the
// pixel, so a gaussian behind faint ones is reached as often as light reaches
// it there, where the deterministic pass let any footprint block it outright
fn idSurvives(radius: f32, opacity: f32, entry: u32) -> bool {
    let pix = vec2u(pcPosition.xy);
    // WGSL requires parentheses when mixing bitwise (^) with arithmetic (*)
    let h = hashU32((pix.x * 1973u) ^ (pix.y * 9277u) ^ ((entry + 1u) * 26699u));
    return f32(h >> 8u) * (1.0 / 16777216.0) < splatAlpha(radius, opacity);
}

@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
    var output: FragmentOutput;
    let radius = dot(gaussianUV, gaussianUV);
    if (radius > 1.0) {
        discard;
    }

    // true opacity, above 1 for merged gaussians (see splatAlphaWGSL)
    let opacity = decodeSplatAlpha(gaussianFlags >> 8u);

    #ifdef PICK_PASS
        if (uniform.pickMode == 1) {
            let depth = (gaussianDepth - uniform.cameraParams.z) / (uniform.cameraParams.y - uniform.cameraParams.z);
            let contribution = splatAlpha(radius, opacity);
            if (contribution < 1.0 / 255.0) {
                discard;
            }
            let weight = min(opacity, 1.0);
            output.color = vec4f(depth * weight, 0.0, 0.0, weight);
        } else {
            #ifdef ID_STOCHASTIC
                if (!idSurvives(radius, opacity, gaussianId + uniform.pickBase)) {
                    discard;
                }
            #endif
            let id = gaussianId;
            output.color = vec4f(vec4u(id, id >> 8u, id >> 16u, id >> 24u) & vec4u(255u)) / 255.0;
        }
    #elif defined(ID_PASS)
        // every fragment of the footprint ellipse, however faint, as the pick
        // counts it (its id branch has no alpha test), or with ID_STOCHASTIC
        // those that survive their alpha. Opaque and depth tested, so the
        // frontmost footprint owns the pixel whatever the order
        #ifdef ID_STOCHASTIC
            if (!idSurvives(radius, opacity, gaussianId)) {
                discard;
            }
        #endif
        output.color = idOutput();
    #else
      #ifdef OVERDRAW
        // overdraw view: every fragment past the ellipse discard is one unit of
        // fill, whatever its alpha. Red 1 with alpha 0 turns the premultiplied
        // blend into plain addition, so the RGBA16F target accumulates the
        // per-pixel fragment count for the final blit's heat ramp
        output.color = vec4f(1.0, 0.0, 0.0, 0.0);
        output.color1 = vec4f(0.0);
      #else
        // hidden (locked) splats keep their selected bit, but neither outline
        // nor show through as selected
        let selected = (gaussianFlags & 3u) == 1u;
        let norm = normExp(radius);
        let showGaussian = select(uniform.showGaussians != 0u, uniform.showSelectedGaussians != 0u, selected);
        var alpha = select(0.0, splatAlpha(radius, opacity), showGaussian);
        let packedMid = unpack2x16float(packedColor1);
        var color = vec3f(unpack2x16float(packedColor0), packedMid.x);
        // Rings apply only to the selected splat's gaussians (gaussianId is the
        // cache entry index in the forward pass, where pickBase is 0). Their
        // alpha is composed with the independently-controlled gaussian fill.
        let rings = gaussianId >= uniform.ringsBase && gaussianId < uniform.ringsBase + uniform.ringsCount;
        if (rings && uniform.ringSize > 0.0 && overlayEligible(gaussianFlags, uniform.ringMask)
            && overlayVisible(gaussianId, gaussianFlags)) {
            let ringBand = radius >= 1.0 - uniform.ringSize;
            if (ringBand) {
                // unselected bands fade by the unselected colour's alpha;
                // selected ones always show in full
                let ringAlpha = 0.6 * select(uniform.ringOpacity, 1.0, selected);
                // the ring colour arrives fully resolved from the vertex stage:
                // blended from the splat's own colour so it stays independent
                // of the gaussian tints, and already the selected variant
                let ringColor = vec3f(packedMid.y, unpack2x16float(packedColor2));
                // the band composites over the gaussian's own fill rather than
                // replacing it, so a faded ring leaves the gaussian intact
                let bandAlpha = ringAlpha + alpha * (1.0 - ringAlpha);
                color = (ringColor * ringAlpha + color * (alpha * (1.0 - ringAlpha))) / max(bandAlpha, 1e-6);
                alpha = bandAlpha;
            } else {
                // rings mode shades the whole gaussian: the interior keeps its
                // fill but never drops below a faint floor, so even invisible
                // splats read as discs inside their rings. Skipped in stochastic
                // mode, where a floor would dither every footprint with noise
                #ifndef STOCHASTIC
                    // the floor is part of the marker, so it fades with the band
                    alpha = max(0.05 * select(uniform.ringOpacity, 1.0, selected), alpha);
                #endif
            }
        }
      #ifdef STOCHASTIC
        // 1 spp stochastic transparency (StochasticSplats, Listing 1): keep this
        // fragment with raw probability alpha, write it opaque; the depth test
        // resolves visibility, so no sorting. Coverage thresholds are stratified
        // across each screen-space 2x2 quad — the quad's four pixels take the
        // four strata of [0,1) in a per-(quad, splat) scrambled order with a
        // shared jitter — so a splat with alpha a covers 4a±1 of the quad. The
        // resolve averages each quad and bilinearly interpolates between quad
        // centres, replacing most of the sampling noise with quantization error.
        // Hashing quad +
        // splat id keeps overlapping splats decorrelated and each pixel's
        // threshold marginally uniform. The settle still renders the exact
        // sorted blend.
        let pix = vec2u(pcPosition.xy);
        let quad = pix >> vec2u(1u);
        // WGSL requires parentheses when mixing bitwise (^) with arithmetic (*)
        let h = hashU32((quad.x * 1973u) ^ (quad.y * 9277u) ^ ((gaussianId + 1u) * 26699u));
        let stratum = ((pix.y & 1u) * 2u + (pix.x & 1u)) ^ (h & 3u);
        let rnd = (f32(stratum) + f32(h >> 8u) * (1.0 / 16777216.0)) * 0.25;
        if (rnd >= alpha) {
            discard;
        }
        // Opaque coverage in the dedicated RGBA8 splat target; empty pixels
        // remain transparent for the resolve to composite over the world pass.
        output.color = vec4f(color, 1.0);
        output.color1 = vec4f(0.0);
      #else
        if (uniform.outlineMode != 0u) {
            output.color = vec4f(color * alpha, alpha);
            output.color1 = vec4f(0.0, 0.0, 0.0, select(0.0, norm, selected));
        } else if (selected && uniform.selectionUnderlay != 0u) {
            // 80% composited in place, 20% into the work buffer for the
            // Underlay pass to add back unoccluded after the splat pass, so a
            // selected gaussian shows through whatever is in front of it. Only
            // while that pass runs: the transform handler disables it for a
            // drag, and splitting then would leave the selection 20% dark
            output.color = vec4f(color * alpha * 0.8, alpha);
            output.color1 = vec4f(color * alpha * 0.2, alpha);
        } else {
            output.color = vec4f(color * alpha, alpha);
            output.color1 = vec4f(0.0);
        }
      #endif
      #endif
    #endif
    return output;
}
`;

export { vertexShader, fragmentShader };
