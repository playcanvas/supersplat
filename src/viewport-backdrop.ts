import type { Layer, ScopeSpace } from 'playcanvas';
import {
    ADDRESS_CLAMP_TO_EDGE,
    ADDRESS_REPEAT,
    CULLFACE_NONE,
    FILTER_LINEAR,
    PIXELFORMAT_RGBA8,
    SEMANTIC_POSITION,
    BlendState,
    DepthState,
    QuadRender,
    ShaderUtils,
    Texture
} from 'playcanvas';

import type { BackdropImage } from './render-backdrop';
import type { Scene } from './scene';
import { vertexShader } from './shaders/infinite-grid-shader';

// The 360 background in the viewport: the equirectangular image the reference
// renders composite over (see render-backdrop), drawn as a fullscreen quad at
// the start of the world layer, under the grid and the splats. It maps
// directions to the image exactly as renderBackdrop does.

const fragmentShader = /* wgsl */ `
uniform backdrop_yaw: f32;
var backdropTexture: texture_2d<f32>;
var backdropTexture_sampler: sampler;

varying worldFar: vec3f;
varying worldNear: vec3f;

const PI = 3.141592653589793;

@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
    var output: FragmentOutput;
    let d = normalize(input.worldFar - input.worldNear);
    let uv = vec2f(
        (atan2(d.x, -d.z) + uniform.backdrop_yaw) / (2.0 * PI) + 0.5,
        0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI
    );
    // one level: the seam's jump in u would pick the smallest mip there
    output.color = vec4f(textureSampleLevel(backdropTexture, backdropTexture_sampler, uv, 0.0).rgb, 1.0);
    return output;
}
`;

const resolve = (scope: ScopeSpace, values: Record<string, unknown>) => {
    for (const key in values) {
        scope.resolve(key).setValue(values[key]);
    }
};

class ViewportBackdrop {
    private scene: Scene;
    private texture: Texture | null = null;
    // degrees about the vertical axis
    private rotation = 0;

    // construct before anything else that draws at the start of the world
    // layer (the grid), which this lies under
    constructor(scene: Scene) {
        this.scene = scene;
        const device = scene.graphicsDevice;

        const shader = ShaderUtils.createShader(device, {
            uniqueName: 'viewport-backdrop',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexWGSL: vertexShader,
            fragmentWGSL: fragmentShader
        });
        const quadRender = new QuadRender(shader);

        scene.camera.camera.on('preRenderLayer', (layer: Layer, transparent: boolean) => {
            // the overdraw view counts fragments in this buffer
            if (!this.texture || layer !== scene.worldLayer || transparent || scene.overdrawRender) {
                return;
            }

            device.setBlendState(BlendState.NOBLEND);
            device.setCullMode(CULLFACE_NONE);
            device.setDepthState(DepthState.NODEPTH);
            device.setStencilState(null, null);

            resolve(device.scope, {
                backdropTexture: this.texture,
                backdrop_yaw: (this.rotation * Math.PI) / 180
            });

            quadRender.render();
        });
    }

    setImage(image: BackdropImage | null) {
        this.texture?.destroy();
        this.texture = null;
        if (image) {
            this.texture = new Texture(this.scene.graphicsDevice, {
                name: 'viewport-backdrop',
                width: image.width,
                height: image.height,
                format: PIXELFORMAT_RGBA8,
                mipmaps: false,
                minFilter: FILTER_LINEAR,
                magFilter: FILTER_LINEAR,
                addressU: ADDRESS_REPEAT,
                addressV: ADDRESS_CLAMP_TO_EDGE,
                levels: [new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength)]
            });
        }
        this.scene.forceRender = true;
    }

    setRotation(degrees: number) {
        this.rotation = degrees;
        this.scene.forceRender = true;
    }
}

export { ViewportBackdrop };
