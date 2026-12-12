import { describe, expect, it } from 'vitest';
import { prefilterGrid, prefilterLine, prefilterPlanet } from './splinePrefilter.mjs';

// the cubic B-spline at a node: (c[i-1] + 4 c[i] + c[i+1]) / 6 per axis (planetCutPreview.wgsl.js planetCutCubic(0))
const W = [1 / 6, 4 / 6, 1 / 6];
const atNode = (c, nx, ny, x, y, clamp) => {
    let s = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        let xx = x + i, yy = y + j;
        if (clamp) { xx = Math.min(Math.max(xx, 0), nx - 1); yy = Math.min(Math.max(yy, 0), ny - 1); }
        s += c[yy * nx + xx] * W[i + 1] * W[j + 1];
    }
    return s;
};
const random = seed => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

describe('spline prefilter', () => {
    it('makes a line pass through its targets, ends fixed or clamped', () => {
        const rnd = random(7), n = 40, t = Array.from({ length: n }, () => 100 * rnd());
        for (const edge of ['fixed', 'clamp']) {
            const c = Float64Array.from(t);
            prefilterLine(c, 0, 1, n, edge, new Float64Array(n), new Float64Array(n));
            for (let i = 1; i < n - 1; i++) expect((c[i - 1] + 4 * c[i] + c[i + 1]) / 6).toBeCloseTo(t[i], 9);
            if (edge === 'fixed') { expect(c[0]).toBe(t[0]); expect(c[n - 1]).toBeCloseTo(t[n - 1], 9); }
            else { expect((5 * c[0] + c[1]) / 6).toBeCloseTo(t[0], 9); expect((c[n - 2] + 5 * c[n - 1]) / 6).toBeCloseTo(t[n - 1], 9); }
        }
    });

    it('makes a clamped grid (a window) pass through every target', () => {
        const rnd = random(11), nx = 23, ny = 17, t = Float64Array.from({ length: nx * ny }, () => 50 * rnd());
        const c = Float64Array.from(t);
        prefilterGrid(c, 0, nx, ny, 'clamp');
        for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) expect(atNode(c, nx, ny, x, y, true)).toBeCloseTo(t[y * nx + x], 6);
    });

    it('keeps a face edge at its targets and passes through them inside, where the spline is drawn alone', () => {
        const rnd = random(5), span = 21, t = Float32Array.from({ length: 6 * span * span }, () => 200 * rnd() - 50);
        const c = Float32Array.from(t);
        prefilterPlanet(c, span);
        for (let f = 0; f < 6; f++) {
            const o = f * span * span, face = c.subarray(o, o + span * span);
            for (let k = 0; k < span; k++) for (const [x, y] of [[k, 0], [0, k], [k, span - 1], [span - 1, k]]) expect(face[y * span + x]).toBe(t[o + y * span + x]);
            for (let y = 4; y <= span - 5; y++) for (let x = 4; x <= span - 5; x++)
                expect(atNode(face, span, span, x, y, false)).toBeCloseTo(t[o + y * span + x], 2);
        }
    });
});
