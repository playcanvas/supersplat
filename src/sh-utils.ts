import type { Mat3 } from 'playcanvas';

const kSqrt03_02 = Math.sqrt(3.0 / 2.0);
const kSqrt01_03 = Math.sqrt(1.0 / 3.0);
const kSqrt02_03 = Math.sqrt(2.0 / 3.0);
const kSqrt04_03 = Math.sqrt(4.0 / 3.0);
const kSqrt01_04 = Math.sqrt(1.0 / 4.0);
const kSqrt03_04 = Math.sqrt(3.0 / 4.0);
const kSqrt01_05 = Math.sqrt(1.0 / 5.0);
const kSqrt03_05 = Math.sqrt(3.0 / 5.0);
const kSqrt06_05 = Math.sqrt(6.0 / 5.0);
const kSqrt08_05 = Math.sqrt(8.0 / 5.0);
const kSqrt09_05 = Math.sqrt(9.0 / 5.0);
const kSqrt01_06 = Math.sqrt(1.0 / 6.0);
const kSqrt05_06 = Math.sqrt(5.0 / 6.0);
const kSqrt03_08 = Math.sqrt(3.0 / 8.0);
const kSqrt05_08 = Math.sqrt(5.0 / 8.0);
const kSqrt09_08 = Math.sqrt(9.0 / 8.0);
const kSqrt05_09 = Math.sqrt(5.0 / 9.0);
const kSqrt08_09 = Math.sqrt(8.0 / 9.0);
const kSqrt01_10 = Math.sqrt(1.0 / 10.0);
const kSqrt03_10 = Math.sqrt(3.0 / 10.0);
const kSqrt01_12 = Math.sqrt(1.0 / 12.0);
const kSqrt04_15 = Math.sqrt(4.0 / 15.0);
const kSqrt01_16 = Math.sqrt(1.0 / 16.0);
const kSqrt15_16 = Math.sqrt(15.0 / 16.0);
const kSqrt01_18 = Math.sqrt(1.0 / 18.0);
const kSqrt01_60 = Math.sqrt(1.0 / 60.0);

// ---- band 4 (ported from splat-transform's sh-utils) ----------------------
//
// sh-lib stops at band 3, so band 4 is computed by projection: the rotated
// coefficients c' satisfy sum_m c'_m Y_m(d) = sum_m c_m Y_m(R^T d) for every
// direction d, which a least-squares fit over a fixed set of directions solves
// exactly (band 4 is a 9-dimensional space, closed under rotation).
const BAND4_DIRS = 64;

// Degree-4 real SH basis at unit direction (x, y, z), as renderers evaluate it.
const band4Basis = (x: number, y: number, z: number, out: Float64Array, o: number) => {
    const xx = x * x,
        yy = y * y,
        zz = z * z;
    out[o] = 2.5033429417967046 * x * y * (xx - yy);
    out[o + 1] = -1.7701307697799304 * y * z * (3 * xx - yy);
    out[o + 2] = 0.9461746957575601 * x * y * (7 * zz - 1);
    out[o + 3] = -0.6690465435572892 * y * z * (7 * zz - 3);
    out[o + 4] = 0.10578554691520431 * (zz * (35 * zz - 30) + 3);
    out[o + 5] = -0.6690465435572892 * x * z * (7 * zz - 3);
    out[o + 6] = 0.47308734787878004 * (xx - yy) * (7 * zz - 1);
    out[o + 7] = -1.7701307697799304 * x * z * (xx - 3 * yy);
    out[o + 8] = 0.6258357354491761 * (xx * (xx - 3 * yy) - yy * (3 * xx - yy));
};

// Fibonacci-sphere directions (flat xyz) and the 9 x N pseudo-inverse of
// their basis matrix, built once on first use.
let band4: { dirs: Float64Array; pinv: Float64Array } | null = null;

const getBand4 = () => {
    if (band4) return band4;
    const n = BAND4_DIRS;
    const dirs = new Float64Array(n * 3);
    const A = new Float64Array(n * 9);
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let k = 0; k < n; k++) {
        const z = 1 - (2 * (k + 0.5)) / n;
        const r = Math.sqrt(1 - z * z);
        const x = r * Math.cos(golden * k);
        const y = r * Math.sin(golden * k);
        dirs.set([x, y, z], k * 3);
        band4Basis(x, y, z, A, k * 9);
    }
    // pinv = (A^T A)^-1 A^T, inverting the 9x9 normal matrix by Gauss-Jordan
    const M = new Float64Array(9 * 18);
    for (let i = 0; i < 9; i++) {
        for (let j = 0; j < 9; j++) {
            let sum = 0;
            for (let k = 0; k < n; k++) sum += A[k * 9 + i] * A[k * 9 + j];
            M[i * 18 + j] = sum;
        }
        M[i * 18 + 9 + i] = 1;
    }
    for (let c = 0; c < 9; c++) {
        let piv = c;
        for (let r = c + 1; r < 9; r++) if (Math.abs(M[r * 18 + c]) > Math.abs(M[piv * 18 + c])) piv = r;
        for (let j = 0; j < 18; j++) {
            const t = M[c * 18 + j];
            M[c * 18 + j] = M[piv * 18 + j];
            M[piv * 18 + j] = t;
        }
        const inv = 1 / M[c * 18 + c];
        for (let j = 0; j < 18; j++) M[c * 18 + j] *= inv;
        for (let r = 0; r < 9; r++) {
            if (r === c) continue;
            const f = M[r * 18 + c];
            if (f !== 0) for (let j = 0; j < 18; j++) M[r * 18 + j] -= f * M[c * 18 + j];
        }
    }
    const pinv = new Float64Array(9 * n);
    for (let i = 0; i < 9; i++) {
        for (let k = 0; k < n; k++) {
            let sum = 0;
            for (let j = 0; j < 9; j++) sum += M[i * 18 + 9 + j] * A[k * 9 + j];
            pinv[i * n + k] = sum;
        }
    }
    band4 = { dirs, pinv };
    return band4;
};

// The 9x9 band-4 SH rotation matrix for a column-major rotation, flat row-major.
const band4Matrix = (rot: Float32Array | number[]) => {
    const { dirs, pinv } = getBand4();
    const n = BAND4_DIRS;
    const B = new Float64Array(n * 9);
    for (let k = 0; k < n; k++) {
        const x = dirs[k * 3],
            y = dirs[k * 3 + 1],
            z = dirs[k * 3 + 2];
        // R^T d, with R column-major
        band4Basis(
            rot[0] * x + rot[1] * y + rot[2] * z,
            rot[3] * x + rot[4] * y + rot[5] * z,
            rot[6] * x + rot[7] * y + rot[8] * z,
            B,
            k * 9
        );
    }
    const flat = new Float64Array(81);
    for (let i = 0; i < 9; i++) {
        for (let j = 0; j < 9; j++) {
            let sum = 0;
            for (let k = 0; k < n; k++) sum += pinv[i * n + k] * B[k * 9 + j];
            flat[i * 9 + j] = sum;
        }
    }
    return flat;
};

// Rotate spherical harmonics up to band 4: bands 1-3 based on
// https://github.com/andrewwillmott/sh-lib, band 4 by projection (see band4Matrix).
//
// This implementation calculates the rotation factors during construction which can then
// be used to rotate multiple spherical harmonics cheaply.
class SHRotation {
    apply: (result: Float32Array | number[], src?: Float32Array | number[]) => void;

    constructor(mat: Mat3) {
        const rot = mat.data;

        // band 1
        const sh1 = [
            [rot[4], -rot[7], rot[1]],
            [-rot[5], rot[8], -rot[2]],
            [rot[3], -rot[6], rot[0]]
        ];

        // band 2
        const sh2 = [
            [
                kSqrt01_04 *
                    (sh1[2][2] * sh1[0][0] + sh1[2][0] * sh1[0][2] + (sh1[0][2] * sh1[2][0] + sh1[0][0] * sh1[2][2])),
                sh1[2][1] * sh1[0][0] + sh1[0][1] * sh1[2][0],
                kSqrt03_04 * (sh1[2][1] * sh1[0][1] + sh1[0][1] * sh1[2][1]),
                sh1[2][1] * sh1[0][2] + sh1[0][1] * sh1[2][2],
                kSqrt01_04 *
                    (sh1[2][2] * sh1[0][2] - sh1[2][0] * sh1[0][0] + (sh1[0][2] * sh1[2][2] - sh1[0][0] * sh1[2][0]))
            ],
            [
                kSqrt01_04 *
                    (sh1[1][2] * sh1[0][0] + sh1[1][0] * sh1[0][2] + (sh1[0][2] * sh1[1][0] + sh1[0][0] * sh1[1][2])),
                sh1[1][1] * sh1[0][0] + sh1[0][1] * sh1[1][0],
                kSqrt03_04 * (sh1[1][1] * sh1[0][1] + sh1[0][1] * sh1[1][1]),
                sh1[1][1] * sh1[0][2] + sh1[0][1] * sh1[1][2],
                kSqrt01_04 *
                    (sh1[1][2] * sh1[0][2] - sh1[1][0] * sh1[0][0] + (sh1[0][2] * sh1[1][2] - sh1[0][0] * sh1[1][0]))
            ],
            [
                kSqrt01_03 * (sh1[1][2] * sh1[1][0] + sh1[1][0] * sh1[1][2]) -
                    kSqrt01_12 *
                        (sh1[2][2] * sh1[2][0] +
                            sh1[2][0] * sh1[2][2] +
                            (sh1[0][2] * sh1[0][0] + sh1[0][0] * sh1[0][2])),
                kSqrt04_03 * sh1[1][1] * sh1[1][0] - kSqrt01_03 * (sh1[2][1] * sh1[2][0] + sh1[0][1] * sh1[0][0]),
                sh1[1][1] * sh1[1][1] - kSqrt01_04 * (sh1[2][1] * sh1[2][1] + sh1[0][1] * sh1[0][1]),
                kSqrt04_03 * sh1[1][1] * sh1[1][2] - kSqrt01_03 * (sh1[2][1] * sh1[2][2] + sh1[0][1] * sh1[0][2]),
                kSqrt01_03 * (sh1[1][2] * sh1[1][2] - sh1[1][0] * sh1[1][0]) -
                    kSqrt01_12 *
                        (sh1[2][2] * sh1[2][2] -
                            sh1[2][0] * sh1[2][0] +
                            (sh1[0][2] * sh1[0][2] - sh1[0][0] * sh1[0][0]))
            ],
            [
                kSqrt01_04 *
                    (sh1[1][2] * sh1[2][0] + sh1[1][0] * sh1[2][2] + (sh1[2][2] * sh1[1][0] + sh1[2][0] * sh1[1][2])),
                sh1[1][1] * sh1[2][0] + sh1[2][1] * sh1[1][0],
                kSqrt03_04 * (sh1[1][1] * sh1[2][1] + sh1[2][1] * sh1[1][1]),
                sh1[1][1] * sh1[2][2] + sh1[2][1] * sh1[1][2],
                kSqrt01_04 *
                    (sh1[1][2] * sh1[2][2] - sh1[1][0] * sh1[2][0] + (sh1[2][2] * sh1[1][2] - sh1[2][0] * sh1[1][0]))
            ],
            [
                kSqrt01_04 *
                    (sh1[2][2] * sh1[2][0] + sh1[2][0] * sh1[2][2] - (sh1[0][2] * sh1[0][0] + sh1[0][0] * sh1[0][2])),
                sh1[2][1] * sh1[2][0] - sh1[0][1] * sh1[0][0],
                kSqrt03_04 * (sh1[2][1] * sh1[2][1] - sh1[0][1] * sh1[0][1]),
                sh1[2][1] * sh1[2][2] - sh1[0][1] * sh1[0][2],
                kSqrt01_04 *
                    (sh1[2][2] * sh1[2][2] - sh1[2][0] * sh1[2][0] - (sh1[0][2] * sh1[0][2] - sh1[0][0] * sh1[0][0]))
            ]
        ];

        // band 3
        const sh3 = [
            [
                kSqrt01_04 *
                    (sh1[2][2] * sh2[0][0] + sh1[2][0] * sh2[0][4] + (sh1[0][2] * sh2[4][0] + sh1[0][0] * sh2[4][4])),
                kSqrt03_02 * (sh1[2][1] * sh2[0][0] + sh1[0][1] * sh2[4][0]),
                kSqrt15_16 * (sh1[2][1] * sh2[0][1] + sh1[0][1] * sh2[4][1]),
                kSqrt05_06 * (sh1[2][1] * sh2[0][2] + sh1[0][1] * sh2[4][2]),
                kSqrt15_16 * (sh1[2][1] * sh2[0][3] + sh1[0][1] * sh2[4][3]),
                kSqrt03_02 * (sh1[2][1] * sh2[0][4] + sh1[0][1] * sh2[4][4]),
                kSqrt01_04 *
                    (sh1[2][2] * sh2[0][4] - sh1[2][0] * sh2[0][0] + (sh1[0][2] * sh2[4][4] - sh1[0][0] * sh2[4][0]))
            ],
            [
                kSqrt01_06 * (sh1[1][2] * sh2[0][0] + sh1[1][0] * sh2[0][4]) +
                    kSqrt01_06 *
                        (sh1[2][2] * sh2[1][0] +
                            sh1[2][0] * sh2[1][4] +
                            (sh1[0][2] * sh2[3][0] + sh1[0][0] * sh2[3][4])),
                sh1[1][1] * sh2[0][0] + (sh1[2][1] * sh2[1][0] + sh1[0][1] * sh2[3][0]),
                kSqrt05_08 * sh1[1][1] * sh2[0][1] + kSqrt05_08 * (sh1[2][1] * sh2[1][1] + sh1[0][1] * sh2[3][1]),
                kSqrt05_09 * sh1[1][1] * sh2[0][2] + kSqrt05_09 * (sh1[2][1] * sh2[1][2] + sh1[0][1] * sh2[3][2]),
                kSqrt05_08 * sh1[1][1] * sh2[0][3] + kSqrt05_08 * (sh1[2][1] * sh2[1][3] + sh1[0][1] * sh2[3][3]),
                sh1[1][1] * sh2[0][4] + (sh1[2][1] * sh2[1][4] + sh1[0][1] * sh2[3][4]),
                kSqrt01_06 * (sh1[1][2] * sh2[0][4] - sh1[1][0] * sh2[0][0]) +
                    kSqrt01_06 *
                        (sh1[2][2] * sh2[1][4] -
                            sh1[2][0] * sh2[1][0] +
                            (sh1[0][2] * sh2[3][4] - sh1[0][0] * sh2[3][0]))
            ],
            [
                kSqrt04_15 * (sh1[1][2] * sh2[1][0] + sh1[1][0] * sh2[1][4]) +
                    kSqrt01_05 * (sh1[0][2] * sh2[2][0] + sh1[0][0] * sh2[2][4]) -
                    kSqrt01_60 *
                        (sh1[2][2] * sh2[0][0] +
                            sh1[2][0] * sh2[0][4] -
                            (sh1[0][2] * sh2[4][0] + sh1[0][0] * sh2[4][4])),
                kSqrt08_05 * sh1[1][1] * sh2[1][0] +
                    kSqrt06_05 * sh1[0][1] * sh2[2][0] -
                    kSqrt01_10 * (sh1[2][1] * sh2[0][0] - sh1[0][1] * sh2[4][0]),
                sh1[1][1] * sh2[1][1] +
                    kSqrt03_04 * sh1[0][1] * sh2[2][1] -
                    kSqrt01_16 * (sh1[2][1] * sh2[0][1] - sh1[0][1] * sh2[4][1]),
                kSqrt08_09 * sh1[1][1] * sh2[1][2] +
                    kSqrt02_03 * sh1[0][1] * sh2[2][2] -
                    kSqrt01_18 * (sh1[2][1] * sh2[0][2] - sh1[0][1] * sh2[4][2]),
                sh1[1][1] * sh2[1][3] +
                    kSqrt03_04 * sh1[0][1] * sh2[2][3] -
                    kSqrt01_16 * (sh1[2][1] * sh2[0][3] - sh1[0][1] * sh2[4][3]),
                kSqrt08_05 * sh1[1][1] * sh2[1][4] +
                    kSqrt06_05 * sh1[0][1] * sh2[2][4] -
                    kSqrt01_10 * (sh1[2][1] * sh2[0][4] - sh1[0][1] * sh2[4][4]),
                kSqrt04_15 * (sh1[1][2] * sh2[1][4] - sh1[1][0] * sh2[1][0]) +
                    kSqrt01_05 * (sh1[0][2] * sh2[2][4] - sh1[0][0] * sh2[2][0]) -
                    kSqrt01_60 *
                        (sh1[2][2] * sh2[0][4] -
                            sh1[2][0] * sh2[0][0] -
                            (sh1[0][2] * sh2[4][4] - sh1[0][0] * sh2[4][0]))
            ],
            [
                kSqrt03_10 * (sh1[1][2] * sh2[2][0] + sh1[1][0] * sh2[2][4]) -
                    kSqrt01_10 *
                        (sh1[2][2] * sh2[3][0] +
                            sh1[2][0] * sh2[3][4] +
                            (sh1[0][2] * sh2[1][0] + sh1[0][0] * sh2[1][4])),
                kSqrt09_05 * sh1[1][1] * sh2[2][0] - kSqrt03_05 * (sh1[2][1] * sh2[3][0] + sh1[0][1] * sh2[1][0]),
                kSqrt09_08 * sh1[1][1] * sh2[2][1] - kSqrt03_08 * (sh1[2][1] * sh2[3][1] + sh1[0][1] * sh2[1][1]),
                sh1[1][1] * sh2[2][2] - kSqrt01_03 * (sh1[2][1] * sh2[3][2] + sh1[0][1] * sh2[1][2]),
                kSqrt09_08 * sh1[1][1] * sh2[2][3] - kSqrt03_08 * (sh1[2][1] * sh2[3][3] + sh1[0][1] * sh2[1][3]),
                kSqrt09_05 * sh1[1][1] * sh2[2][4] - kSqrt03_05 * (sh1[2][1] * sh2[3][4] + sh1[0][1] * sh2[1][4]),
                kSqrt03_10 * (sh1[1][2] * sh2[2][4] - sh1[1][0] * sh2[2][0]) -
                    kSqrt01_10 *
                        (sh1[2][2] * sh2[3][4] -
                            sh1[2][0] * sh2[3][0] +
                            (sh1[0][2] * sh2[1][4] - sh1[0][0] * sh2[1][0]))
            ],
            [
                kSqrt04_15 * (sh1[1][2] * sh2[3][0] + sh1[1][0] * sh2[3][4]) +
                    kSqrt01_05 * (sh1[2][2] * sh2[2][0] + sh1[2][0] * sh2[2][4]) -
                    kSqrt01_60 *
                        (sh1[2][2] * sh2[4][0] +
                            sh1[2][0] * sh2[4][4] +
                            (sh1[0][2] * sh2[0][0] + sh1[0][0] * sh2[0][4])),
                kSqrt08_05 * sh1[1][1] * sh2[3][0] +
                    kSqrt06_05 * sh1[2][1] * sh2[2][0] -
                    kSqrt01_10 * (sh1[2][1] * sh2[4][0] + sh1[0][1] * sh2[0][0]),
                sh1[1][1] * sh2[3][1] +
                    kSqrt03_04 * sh1[2][1] * sh2[2][1] -
                    kSqrt01_16 * (sh1[2][1] * sh2[4][1] + sh1[0][1] * sh2[0][1]),
                kSqrt08_09 * sh1[1][1] * sh2[3][2] +
                    kSqrt02_03 * sh1[2][1] * sh2[2][2] -
                    kSqrt01_18 * (sh1[2][1] * sh2[4][2] + sh1[0][1] * sh2[0][2]),
                sh1[1][1] * sh2[3][3] +
                    kSqrt03_04 * sh1[2][1] * sh2[2][3] -
                    kSqrt01_16 * (sh1[2][1] * sh2[4][3] + sh1[0][1] * sh2[0][3]),
                kSqrt08_05 * sh1[1][1] * sh2[3][4] +
                    kSqrt06_05 * sh1[2][1] * sh2[2][4] -
                    kSqrt01_10 * (sh1[2][1] * sh2[4][4] + sh1[0][1] * sh2[0][4]),
                kSqrt04_15 * (sh1[1][2] * sh2[3][4] - sh1[1][0] * sh2[3][0]) +
                    kSqrt01_05 * (sh1[2][2] * sh2[2][4] - sh1[2][0] * sh2[2][0]) -
                    kSqrt01_60 *
                        (sh1[2][2] * sh2[4][4] -
                            sh1[2][0] * sh2[4][0] +
                            (sh1[0][2] * sh2[0][4] - sh1[0][0] * sh2[0][0]))
            ],
            [
                kSqrt01_06 * (sh1[1][2] * sh2[4][0] + sh1[1][0] * sh2[4][4]) +
                    kSqrt01_06 *
                        (sh1[2][2] * sh2[3][0] +
                            sh1[2][0] * sh2[3][4] -
                            (sh1[0][2] * sh2[1][0] + sh1[0][0] * sh2[1][4])),
                sh1[1][1] * sh2[4][0] + (sh1[2][1] * sh2[3][0] - sh1[0][1] * sh2[1][0]),
                kSqrt05_08 * sh1[1][1] * sh2[4][1] + kSqrt05_08 * (sh1[2][1] * sh2[3][1] - sh1[0][1] * sh2[1][1]),
                kSqrt05_09 * sh1[1][1] * sh2[4][2] + kSqrt05_09 * (sh1[2][1] * sh2[3][2] - sh1[0][1] * sh2[1][2]),
                kSqrt05_08 * sh1[1][1] * sh2[4][3] + kSqrt05_08 * (sh1[2][1] * sh2[3][3] - sh1[0][1] * sh2[1][3]),
                sh1[1][1] * sh2[4][4] + (sh1[2][1] * sh2[3][4] - sh1[0][1] * sh2[1][4]),
                kSqrt01_06 * (sh1[1][2] * sh2[4][4] - sh1[1][0] * sh2[4][0]) +
                    kSqrt01_06 *
                        (sh1[2][2] * sh2[3][4] -
                            sh1[2][0] * sh2[3][0] -
                            (sh1[0][2] * sh2[1][4] - sh1[0][0] * sh2[1][0]))
            ],
            [
                kSqrt01_04 *
                    (sh1[2][2] * sh2[4][0] + sh1[2][0] * sh2[4][4] - (sh1[0][2] * sh2[0][0] + sh1[0][0] * sh2[0][4])),
                kSqrt03_02 * (sh1[2][1] * sh2[4][0] - sh1[0][1] * sh2[0][0]),
                kSqrt15_16 * (sh1[2][1] * sh2[4][1] - sh1[0][1] * sh2[0][1]),
                kSqrt05_06 * (sh1[2][1] * sh2[4][2] - sh1[0][1] * sh2[0][2]),
                kSqrt15_16 * (sh1[2][1] * sh2[4][3] - sh1[0][1] * sh2[0][3]),
                kSqrt03_02 * (sh1[2][1] * sh2[4][4] - sh1[0][1] * sh2[0][4]),
                kSqrt01_04 *
                    (sh1[2][2] * sh2[4][4] - sh1[2][0] * sh2[4][0] - (sh1[0][2] * sh2[0][4] - sh1[0][0] * sh2[0][0]))
            ]
        ];

        // flatten rotation matrices into typed arrays and scalar locals for band 1
        const m100 = sh1[0][0],
            m101 = sh1[0][1],
            m102 = sh1[0][2];
        const m110 = sh1[1][0],
            m111 = sh1[1][1],
            m112 = sh1[1][2];
        const m120 = sh1[2][0],
            m121 = sh1[2][1],
            m122 = sh1[2][2];
        const f2 = new Float64Array(25);
        for (let r = 0; r < 5; r++) {
            const row = sh2[r];
            const o = r * 5;
            f2[o] = row[0];
            f2[o + 1] = row[1];
            f2[o + 2] = row[2];
            f2[o + 3] = row[3];
            f2[o + 4] = row[4];
        }
        const f3 = new Float64Array(49);
        for (let r = 0; r < 7; r++) {
            const row = sh3[r];
            const o = r * 7;
            f3[o] = row[0];
            f3[o + 1] = row[1];
            f3[o + 2] = row[2];
            f3[o + 3] = row[3];
            f3[o + 4] = row[4];
            f3[o + 5] = row[5];
            f3[o + 6] = row[6];
        }
        const f4 = band4Matrix(rot);

        this.apply = (result: Float32Array | number[], src?: Float32Array | number[]) => {
            const len = result.length;

            // band 1
            if (len < 3) {
                return;
            }
            const s = !src || src === result ? result : src;
            const s0 = s[0],
                s1 = s[1],
                s2 = s[2];
            result[0] = 0 + s0 * m100 + s1 * m101 + s2 * m102;
            result[1] = 0 + s0 * m110 + s1 * m111 + s2 * m112;
            result[2] = 0 + s0 * m120 + s1 * m121 + s2 * m122;

            // band 2
            if (len < 8) {
                return;
            }
            const s3 = s[3],
                s4 = s[4],
                s5 = s[5],
                s6 = s[6],
                s7 = s[7];
            result[3] = 0 + s3 * f2[0] + s4 * f2[1] + s5 * f2[2] + s6 * f2[3] + s7 * f2[4];
            result[4] = 0 + s3 * f2[5] + s4 * f2[6] + s5 * f2[7] + s6 * f2[8] + s7 * f2[9];
            result[5] = 0 + s3 * f2[10] + s4 * f2[11] + s5 * f2[12] + s6 * f2[13] + s7 * f2[14];
            result[6] = 0 + s3 * f2[15] + s4 * f2[16] + s5 * f2[17] + s6 * f2[18] + s7 * f2[19];
            result[7] = 0 + s3 * f2[20] + s4 * f2[21] + s5 * f2[22] + s6 * f2[23] + s7 * f2[24];

            // band 3
            if (len < 15) {
                return;
            }
            const s8 = s[8],
                s9 = s[9],
                s10 = s[10],
                s11 = s[11],
                s12 = s[12],
                s13 = s[13],
                s14 = s[14];
            result[8] =
                0 + s8 * f3[0] + s9 * f3[1] + s10 * f3[2] + s11 * f3[3] + s12 * f3[4] + s13 * f3[5] + s14 * f3[6];
            result[9] =
                0 + s8 * f3[7] + s9 * f3[8] + s10 * f3[9] + s11 * f3[10] + s12 * f3[11] + s13 * f3[12] + s14 * f3[13];
            result[10] =
                0 +
                s8 * f3[14] +
                s9 * f3[15] +
                s10 * f3[16] +
                s11 * f3[17] +
                s12 * f3[18] +
                s13 * f3[19] +
                s14 * f3[20];
            result[11] =
                0 +
                s8 * f3[21] +
                s9 * f3[22] +
                s10 * f3[23] +
                s11 * f3[24] +
                s12 * f3[25] +
                s13 * f3[26] +
                s14 * f3[27];
            result[12] =
                0 +
                s8 * f3[28] +
                s9 * f3[29] +
                s10 * f3[30] +
                s11 * f3[31] +
                s12 * f3[32] +
                s13 * f3[33] +
                s14 * f3[34];
            result[13] =
                0 +
                s8 * f3[35] +
                s9 * f3[36] +
                s10 * f3[37] +
                s11 * f3[38] +
                s12 * f3[39] +
                s13 * f3[40] +
                s14 * f3[41];
            result[14] =
                0 +
                s8 * f3[42] +
                s9 * f3[43] +
                s10 * f3[44] +
                s11 * f3[45] +
                s12 * f3[46] +
                s13 * f3[47] +
                s14 * f3[48];

            // band 4
            if (len < 24) {
                return;
            }
            const s15 = s[15],
                s16 = s[16],
                s17 = s[17],
                s18 = s[18],
                s19 = s[19],
                s20 = s[20],
                s21 = s[21],
                s22 = s[22],
                s23 = s[23];
            result[15] =
                0 +
                s15 * f4[0] +
                s16 * f4[1] +
                s17 * f4[2] +
                s18 * f4[3] +
                s19 * f4[4] +
                s20 * f4[5] +
                s21 * f4[6] +
                s22 * f4[7] +
                s23 * f4[8];
            result[16] =
                0 +
                s15 * f4[9] +
                s16 * f4[10] +
                s17 * f4[11] +
                s18 * f4[12] +
                s19 * f4[13] +
                s20 * f4[14] +
                s21 * f4[15] +
                s22 * f4[16] +
                s23 * f4[17];
            result[17] =
                0 +
                s15 * f4[18] +
                s16 * f4[19] +
                s17 * f4[20] +
                s18 * f4[21] +
                s19 * f4[22] +
                s20 * f4[23] +
                s21 * f4[24] +
                s22 * f4[25] +
                s23 * f4[26];
            result[18] =
                0 +
                s15 * f4[27] +
                s16 * f4[28] +
                s17 * f4[29] +
                s18 * f4[30] +
                s19 * f4[31] +
                s20 * f4[32] +
                s21 * f4[33] +
                s22 * f4[34] +
                s23 * f4[35];
            result[19] =
                0 +
                s15 * f4[36] +
                s16 * f4[37] +
                s17 * f4[38] +
                s18 * f4[39] +
                s19 * f4[40] +
                s20 * f4[41] +
                s21 * f4[42] +
                s22 * f4[43] +
                s23 * f4[44];
            result[20] =
                0 +
                s15 * f4[45] +
                s16 * f4[46] +
                s17 * f4[47] +
                s18 * f4[48] +
                s19 * f4[49] +
                s20 * f4[50] +
                s21 * f4[51] +
                s22 * f4[52] +
                s23 * f4[53];
            result[21] =
                0 +
                s15 * f4[54] +
                s16 * f4[55] +
                s17 * f4[56] +
                s18 * f4[57] +
                s19 * f4[58] +
                s20 * f4[59] +
                s21 * f4[60] +
                s22 * f4[61] +
                s23 * f4[62];
            result[22] =
                0 +
                s15 * f4[63] +
                s16 * f4[64] +
                s17 * f4[65] +
                s18 * f4[66] +
                s19 * f4[67] +
                s20 * f4[68] +
                s21 * f4[69] +
                s22 * f4[70] +
                s23 * f4[71];
            result[23] =
                0 +
                s15 * f4[72] +
                s16 * f4[73] +
                s17 * f4[74] +
                s18 * f4[75] +
                s19 * f4[76] +
                s20 * f4[77] +
                s21 * f4[78] +
                s22 * f4[79] +
                s23 * f4[80];
        };
    }
}

export { SHRotation };
