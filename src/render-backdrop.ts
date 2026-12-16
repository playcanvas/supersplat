import { Vec3 } from 'playcanvas';

import type { CameraPose, ReferenceProjection } from './reference-renderer';

// A 360 background for reference renders: an equirectangular image drawn
// behind the splats. The splats are rendered over a transparent background and
// composited here, on the CPU, over the image as the frame's camera sees it.
// The image's centre lies along world -Z with +Y up, turned about the
// vertical axis by a rotation setting.

type BackdropImage = {
    name: string;
    width: number;
    height: number;
    // RGBA rows, top-down
    data: Uint8ClampedArray;
};

// wider images are scaled down as they load (a canvas this size is supported everywhere)
const MAX_WIDTH = 8192;

const loadBackdropImage = async (file: File): Promise<BackdropImage> => {
    const bitmap = await createImageBitmap(file);
    try {
        const scale = Math.min(1, MAX_WIDTH / bitmap.width);
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) {
            throw new Error('failed to create 2d context');
        }
        context.drawImage(bitmap, 0, 0, width, height);
        return { name: file.name, width, height, data: context.getImageData(0, 0, width, height).data };
    } finally {
        bitmap.close();
    }
};

// The image as a camera pose sees it: RGB rows (top-down) of width x height,
// written into `out` when given (it must hold width * height * 3 bytes).
// Pixels map to directions as the reference renderer's projections do.
const renderBackdrop = (
    image: BackdropImage,
    rotation: number,
    pose: CameraPose,
    projection: ReferenceProjection,
    width: number,
    height: number,
    out?: Uint8Array
) => {
    const layer = out ?? new Uint8Array(width * height * 3);
    const { data, width: iw, height: ih } = image;

    const f = pose.forward.clone().normalize();
    const r = new Vec3().cross(f, pose.up).normalize();
    const u = new Vec3().cross(r, f).normalize();
    const yaw = (rotation * Math.PI) / 180;
    const invTwoPi = 1 / (2 * Math.PI);
    const invPi = 1 / Math.PI;

    // bilinear sample along the unit direction (dx, dy, dz), wrapping around
    // the seam and clamping at the poles
    let o = 0;
    const sample = (dx: number, dy: number, dz: number) => {
        let s = (Math.atan2(dx, -dz) + yaw) * invTwoPi + 0.5;
        s -= Math.floor(s);
        const t = 0.5 - Math.asin(Math.max(-1, Math.min(1, dy))) * invPi;
        const x = s * iw - 0.5;
        const y = Math.max(0, Math.min(ih - 1, t * ih - 0.5));
        const xf = Math.floor(x);
        const y0 = Math.floor(y);
        const fx = x - xf;
        const fy = y - y0;
        const x0 = (xf + iw) % iw;
        const x1 = (x0 + 1) % iw;
        const y1 = Math.min(ih - 1, y0 + 1);
        const a = (y0 * iw + x0) * 4;
        const b = (y0 * iw + x1) * 4;
        const c = (y1 * iw + x0) * 4;
        const d = (y1 * iw + x1) * 4;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        layer[o++] = data[a] * w00 + data[b] * w10 + data[c] * w01 + data[d] * w11 + 0.5;
        layer[o++] = data[a + 1] * w00 + data[b + 1] * w10 + data[c + 1] * w01 + data[d + 1] * w11 + 0.5;
        layer[o++] = data[a + 2] * w00 + data[b + 2] * w10 + data[c + 2] * w01 + data[d + 2] * w11 + 0.5;
    };

    if (projection === 'equirect') {
        // image centre looks forward, the left and right edges behind; top is up
        const cosLon = new Float64Array(width);
        const sinLon = new Float64Array(width);
        for (let x = 0; x < width; x++) {
            const lon = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
            cosLon[x] = Math.cos(lon);
            sinLon[x] = Math.sin(lon);
        }
        for (let y = 0; y < height; y++) {
            const lat = (0.5 - (y + 0.5) / height) * Math.PI;
            const cl = Math.cos(lat);
            const sl = Math.sin(lat);
            for (let x = 0; x < width; x++) {
                const a = cl * cosLon[x];
                const b = cl * sinLon[x];
                sample(a * f.x + b * r.x + sl * u.x, a * f.y + b * r.y + sl * u.y, a * f.z + b * r.z + sl * u.z);
            }
        }
    } else if (projection === 'ortho') {
        // parallel rays: every pixel looks along the view direction
        sample(f.x, f.y, f.z);
        for (let i = 3; i < layer.length; i += 3) {
            layer[i] = layer[0];
            layer[i + 1] = layer[1];
            layer[i + 2] = layer[2];
        }
    } else {
        const tanY = Math.tan(pose.fovY * 0.5);
        const tanX = (tanY * width) / height;
        for (let y = 0; y < height; y++) {
            const ny = (1 - (2 * (y + 0.5)) / height) * tanY;
            const bx = f.x + u.x * ny;
            const by = f.y + u.y * ny;
            const bz = f.z + u.z * ny;
            for (let x = 0; x < width; x++) {
                const nx = ((2 * (x + 0.5)) / width - 1) * tanX;
                const dx = bx + r.x * nx;
                const dy = by + r.y * nx;
                const dz = bz + r.z * nx;
                const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
                sample(dx * inv, dy * inv, dz * inv);
            }
        }
    }

    return layer;
};

// Composite straight-alpha RGBA `pixels` over the RGB `layer` into `out`
// (which may be `pixels` itself); the result is opaque.
const compositeOverBackdrop = (pixels: Uint8Array, layer: Uint8Array, out: Uint8Array) => {
    for (let i = 0, j = 0; i < pixels.length; i += 4, j += 3) {
        const a = pixels[i + 3];
        if (a === 255) {
            out[i] = pixels[i];
            out[i + 1] = pixels[i + 1];
            out[i + 2] = pixels[i + 2];
        } else {
            const k = 255 - a;
            out[i] = (pixels[i] * a + layer[j] * k + 127) / 255;
            out[i + 1] = (pixels[i + 1] * a + layer[j + 1] * k + 127) / 255;
            out[i + 2] = (pixels[i + 2] * a + layer[j + 2] * k + 127) / 255;
        }
        out[i + 3] = 255;
    }
    return out;
};

export { compositeOverBackdrop, loadBackdropImage, renderBackdrop, type BackdropImage };
