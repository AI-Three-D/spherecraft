import { describe, it, expect } from 'vitest';
import { planetTaps, checkPlanet } from './levelGrid.mjs';
import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';

// A planet atlas of C cells to a face's edge whose nodes hold a smooth field of their direction: ridges ~6 cells
// apart, steep enough that a sampler that treats a face's edge differently from its inside shows it.
const C = 64, span = C + 1;
const field = d => 300 * Math.sin(9 * d[0] + 2) * Math.cos(7 * d[1] - 1) + 200 * Math.sin(11 * d[2] + 0.5 * d[0]);
const nodes = new Float64Array(6 * span * span);
for (let f = 0; f < 6; f++) for (let y = 0; y <= C; y++) for (let x = 0; x <= C; x++) nodes[f * span * span + y * span + x] = field(faceUVToDir(f, x / C, y / C));
const taps = [];
const drawn = d => { planetTaps(d, C, taps); let h = 0; for (let t = 0; t < taps.length; t += 2) h += nodes[taps[t]] * taps[t + 1]; return h; };
const unit = v => { const l = Math.hypot(...v); return v.map(a => a / l); };
const plainSpline = (f, px, py) => {   // the B-spline of the face's own nodes (inside it)
    const bs = t => { const a = 1 - t; return [a * a * a / 6, (4 - 6 * t * t + 3 * t * t * t) / 6, (1 + 3 * t + 3 * t * t - 3 * t * t * t) / 6, t * t * t / 6]; };
    const nx = Math.floor(px), ny = Math.floor(py), wx = bs(px - nx), wy = bs(py - ny);
    let s = 0;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) s += nodes[f * span * span + (ny + j - 1) * span + nx + i - 1] * wx[i] * wy[j];
    return s;
};
let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

describe('planetTaps (the planet ground the game draws)', () => {
    it('weights sum to one', () => {
        for (let k = 0; k < 500; k++) {
            planetTaps(unit([rand() - 0.5, rand() - 0.5, rand() - 0.5]), C, taps);
            let s = 0;
            for (let t = 1; t < taps.length; t += 2) s += taps[t];
            expect(s).toBeCloseTo(1, 12);
        }
    });

    it('is the face\'s own B-spline away from its edges', () => {
        for (let k = 0; k < 300; k++) {
            const f = k % 6, px = 2 + rand() * (C - 4), py = 2 + rand() * (C - 4);
            expect(drawn(faceUVToDir(f, px / C, py / C))).toBeCloseTo(plainSpline(f, px, py), 9);
        }
    });

    it('is continuous across face edges and corners', () => {
        const eps = 1e-7;
        let worst = 0;
        for (let k = 0; k < 400; k++) {
            // a point on an edge of face f (u = 1), stepped a hair to either side
            const f = k % 6, v = k % 50 === 0 ? 0 : rand(), e = faceUVToDir(f, 1, v);
            const inside = faceUVToDir(f, 1 - eps, v), outside = unit(e.map((a, i) => 2 * a - inside[i]));
            worst = Math.max(worst, Math.abs(drawn(inside) - drawn(outside)));
        }
        expect(worst).toBeLessThan(0.05);   // metres, over a field of 1000 m relief
    });

    it('smooths the ground at a face\'s edge as it does inside the face', () => {
        // node-scale ridges (3-5 nodes): the B-spline lowers each node's peak toward its neighbours by about the same
        // amount everywhere; a sampler that reads the nodes exactly at an edge (bilinear) draws a step along it
        const sharp = d => 300 * Math.sin(60 * d[0] + 2) * Math.cos(50 * d[1] - 1) + 200 * Math.sin(70 * d[2] + 0.5 * d[0]);
        const vals = new Float64Array(nodes.length);
        for (let f = 0; f < 6; f++) for (let y = 0; y <= C; y++) for (let x = 0; x <= C; x++) vals[f * span * span + y * span + x] = sharp(faceUVToDir(f, x / C, y / C));
        const smoothing = (x, y, f) => {
            planetTaps(faceUVToDir(f, x / C, y / C), C, taps);
            let h = 0;
            for (let t = 0; t < taps.length; t += 2) h += vals[taps[t]] * taps[t + 1];
            return Math.abs(h - vals[f * span * span + y * span + x]);
        };
        let edge = 0, inner = 0, n = 0;
        for (let f = 0; f < 6; f++) for (let k = 4; k <= C - 4; k++) {
            edge += smoothing(0, k, f) + smoothing(C, k, f);
            inner += smoothing(6, k, f) + smoothing(C - 6, k, f);
            n += 2;
        }
        expect(edge / n).toBeGreaterThan(0.75 * inner / n);
        expect(edge / n).toBeLessThan(1.25 * inner / n);
    });
});

describe('checkPlanet (every source of an export is for the game samples\' planet)', () => {
    it('accepts the same radius and sea level', () => {
        expect(() => checkPlanet('level', 131072, 131072, -50, -50)).not.toThrow();
        expect(() => checkPlanet('level', '131072', 131072)).not.toThrow();
    });
    it('refuses another, a missing or an invalid radius, and another sea level', () => {
        for (const bad of [262144, undefined, null, NaN, Infinity, 0, -131072, 'x'])
            expect(() => checkPlanet('level', bad, 131072), String(bad)).toThrow();
        expect(() => checkPlanet('level', 131072, NaN)).toThrow();
        expect(() => checkPlanet('level', 131072, 131072, -40, -50)).toThrow();
    });
});
