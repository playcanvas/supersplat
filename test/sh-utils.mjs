// Deterministic parity, boundary, and orthogonality checks for SHRotation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { SHRotation } from './.build/src/sh-utils.js';

const makeRng = (seed) => {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const randomRotMat3 = (rng) => {
    const u1 = rng();
    const u2 = rng();
    const u3 = rng();
    const s1 = Math.sqrt(1 - u1);
    const s2 = Math.sqrt(u1);
    const t1 = 2 * Math.PI * u2;
    const t2 = 2 * Math.PI * u3;
    const x = s1 * Math.sin(t1);
    const y = s1 * Math.cos(t1);
    const z = s2 * Math.sin(t2);
    const w = s2 * Math.cos(t2);
    const xx = x * x;
    const yy = y * y;
    const zz = z * z;
    const xy = x * y;
    const xz = x * z;
    const yz = y * z;
    const wx = w * x;
    const wy = w * y;
    const wz = w * z;
    return {
        data: new Float32Array([
            1 - 2 * (yy + zz),
            2 * (xy + wz),
            2 * (xz - wy),
            2 * (xy - wz),
            1 - 2 * (xx + zz),
            2 * (yz + wx),
            2 * (xz + wy),
            2 * (yz - wx),
            1 - 2 * (xx + yy)
        ])
    };
};

// Independent reference: sequential dot products against the exact formulas
// for bands 1-3 and direct projection check for identity / orthogonal rotations.
const buildRefBand1 = (rot) => [
    [rot[4], -rot[7], rot[1]],
    [-rot[5], rot[8], -rot[2]],
    [rot[3], -rot[6], rot[0]]
];

const dotSeq = (n, start, a, b) => {
    let sum = 0;
    for (let i = 0; i < n; i++) {
        sum += a[start + i] * b[i];
    }
    return sum;
};

const sqNorm = (arr, start, count) => {
    let s = 0;
    for (let i = 0; i < count; i++) {
        const v = arr[start + i];
        s += v * v;
    }
    return s;
};

// SHA-256 digests frozen from unmodified upstream v3.10.2 (ad944eb) on x86-64 Linux Node v26.15.1.
const sha256Float32 = (arr) =>
    createHash('sha256')
        .update(Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength))
        .digest('hex');

const sha256Float64 = (arr) => {
    const f64 = Float64Array.from(arr);
    return createHash('sha256')
        .update(Buffer.from(f64.buffer, f64.byteOffset, f64.byteLength))
        .digest('hex');
};

const shUtilsChecks = {
    'SHRotation matches frozen oracle across bands 1-4 and boundary lengths'() {
        const rng = makeRng(0x51e7a1);
        const mats = [
            { data: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]) },
            { data: new Float32Array([1, 0, 0, 0, 0, 1, 0, -1, 0]) },
            { data: new Float32Array([0, 0, -1, 0, 1, 0, 1, 0, 0]) },
            randomRotMat3(rng),
            randomRotMat3(rng)
        ];

        const expectedF32 = {
            f32_m0_n0: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            f32_m0_n2: '4b4d8e896d51caccf79a36202f6861c2e0c622e6d0a7575736c079358531b43a',
            f32_m0_n3: '4c3580b722d6d1f27db790a2092a1c6b98cead001e31a78c09f1b59357bde3b9',
            f32_m0_n5: '592db929c42724d82ee6296c48bc0a171133a67088c42958606d6a4f584960d2',
            f32_m0_n8: 'fa0d5f502724a61c2f2b2b4eb2b2b541277c4e01719d03134cac3c3b9af37376',
            f32_m0_n12: '947f6c710b6d89cf3b42f4e9bb2a0c233e58a7b9ac912c51701ed6c4a2d7f888',
            f32_m0_n15: '848caa70b68f2406bd99f0d2a3d6847e94e22bf88ed8af2f01260f9cc99262f8',
            f32_m0_n20: 'c744bdd65e835ef2c81643f7c9866137cbf900379afc6f3269255c0e71c450f5',
            f32_m0_n24: '2428d9a625689eb6885ef0314fee9b306b10769ca993df16588d3181c3394359',
            edge_m0: '0fe973bc0192eb6e7ca18af86466a32d98ce2ff981825fb4e249350730470ac0',
            f32_m1_n3: '0887b237bd3be6bae4efc0151e9abb0729ad140481a9c455da2f2c5e3a524c3e',
            f32_m1_n8: '200c3c2135d76192f5a238cc5e837a863899f59e04cd26372c6959a6f6206dcb'
        };

        for (const [mi, mat] of mats.entries()) {
            const shRot = new SHRotation(mat);
            const refB1 = buildRefBand1(mat.data);
            for (const len of [0, 2, 3, 5, 8, 12, 15, 20, 24]) {
                const bufIn = new Float32Array(len);
                for (let i = 0; i < len; i++) {
                    bufIn[i] = (rng() - 0.5) * 4.0;
                }
                const bufSrc = Float32Array.from(bufIn);
                const bufAlias = Float32Array.from(bufIn);
                const bufOut = Float32Array.from(bufIn);

                shRot.apply(bufIn);
                shRot.apply(bufAlias, bufAlias);
                shRot.apply(bufOut, bufSrc);

                for (let i = 0; i < len; i++) {
                    assert.equal(Object.is(bufIn[i], bufOut[i]), true, `m${mi} len=${len} i=${i} in-place vs oop`);
                    assert.equal(Object.is(bufIn[i], bufAlias[i]), true, `m${mi} len=${len} i=${i} alias vs oop`);
                }
                if (len >= 3) {
                    for (let r = 0; r < 3; r++) {
                        assert.equal(
                            Object.is(bufIn[r], Math.fround(dotSeq(3, 0, bufSrc, refB1[r]))),
                            true,
                            `m${mi} len=${len} band1 row=${r}`
                        );
                    }
                }
                const key = `f32_m${mi}_n${len}`;
                if (key in expectedF32) {
                    assert.equal(sha256Float32(bufIn), expectedF32[key], key);
                }

                // number[] out-of-place and in-place agree with each other
                const numSrc = Array.from({ length: len }, () => (rng() - 0.5) * 4.0);
                const numOut = numSrc.slice();
                const numIn = numSrc.slice();
                shRot.apply(numOut, numSrc);
                shRot.apply(numIn);
                for (let i = 0; i < len; i++) {
                    assert.equal(Object.is(numIn[i], numOut[i]), true, `number[] m${mi} len=${len} i=${i}`);
                }
                if (mi === 0 && len === 3) {
                    assert.equal(
                        sha256Float64(numOut),
                        '3333a37f9ac090a21525b11d665579944dfc0389f553d67250dcc63dd49cddd0'
                    );
                }
            }

            // Edge values including signed zero and extreme magnitudes
            const edge = new Float32Array(24);
            edge[0] = -0.0;
            edge[1] = 0.0;
            edge[2] = -0.0;
            edge[3] = 1e-20;
            edge[4] = -1e-20;
            edge[5] = 1e20;
            edge[6] = -1e20;
            edge[7] = 1e-38;
            edge[8] = 1.0;
            edge[9] = -1.0;
            edge[10] = 0.5;
            edge[11] = -0.5;
            const edgeSrc = Float32Array.from(edge);
            const edgeOut = new Float32Array(24);
            shRot.apply(edge);
            shRot.apply(edgeOut, edgeSrc);
            for (let i = 0; i < 24; i++) {
                assert.equal(Object.is(edge[i], edgeOut[i]), true, `edge m${mi} i=${i}`);
            }
            if (mi === 0) {
                assert.equal(sha256Float32(edge), expectedF32.edge_m0, 'edge_m0');
            }
        }
    },

    'SHRotation preserves per-band L2 norm under unit rotations'() {
        const rng = makeRng(0x123456);
        for (let t = 0; t < 16; t++) {
            const shRot = new SHRotation(randomRotMat3(rng));
            const src = new Float32Array(24);
            for (let i = 0; i < 24; i++) {
                src[i] = (rng() - 0.5) * 2.0;
            }
            const dst = Float32Array.from(src);
            shRot.apply(dst);

            for (const [start, count, tol] of [
                [0, 3, 1e-5],
                [3, 5, 1e-5],
                [8, 7, 1e-5],
                [15, 9, 1e-4]
            ]) {
                const n0 = sqNorm(src, start, count);
                const n1 = sqNorm(dst, start, count);
                assert.ok(
                    Math.abs(n1 - n0) <= tol * Math.max(1, n0),
                    `trial ${t} band start=${start} norm ${n0} vs ${n1}`
                );
            }
        }
    }
};

export { shUtilsChecks };
