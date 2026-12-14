import { describe, expect, it } from 'vitest';
import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';
import { flowGrid, priorityFlood, receivers } from './flowGraph.mjs';
import { facePos, spreadFlow, wetThrough, wetnessNodes, WETNESS } from './wetness.mjs';

describe('wetness', () => {
    it('projects a direction to its face as the atlas lays its nodes out', () => {
        for (let face = 0; face < 6; face++) for (const [u, v] of [[0.1, 0.2], [0.5, 0.5], [0.93, 0.07], [0.31, 0.77]]) {
            const [f, x, y] = facePos(faceUVToDir(face, u, v));
            expect(f).toBe(face);
            expect(x).toBeCloseTo(2 * u - 1, 9);
            expect(y).toBeCloseTo(2 * v - 1, 9);
        }
    });

    // An island on face 4 (+z) of a 2 km planet, the rest sea: a valley along x falling 0.002 to the sea at +x, its
    // sides rising at 0.1 to divides at |y| = 300 m, beyond them flat tops falling 0.002 away from the valley (and the
    // same toward +x). The ground beside a divide is as flat as the valley's floor, but only the floor collects water.
    const R = 2000, SEA = -50, runoffMs = 3e-9;   // about 0.1 m/yr
    const at = d => [d[0] / d[2] * R, d[1] / d[2] * R];
    const ground = d => {
        if (d[2] < 0.6) return -100;
        const [x, y] = at(d);
        const a = Math.abs(y);
        return (a <= 300 ? 0.1 * a : 30 - 0.002 * (a - 300)) - 0.002 * x + 10;
    };
    const build = () => {
        const g = flowGrid({ M: 48 }), z = new Float32Array(g.n), d = [0, 0, 0];
        for (let c = 0; c < g.n; c++) z[c] = ground(g.cellDir(c, d));
        const outlet = c => z[c] < SEA, flood = priorityFlood(g, z, outlet);
        const rcv = receivers(g, flood.filled, flood.parent, outlet, { order: flood.order });
        const runoff = c => (outlet(c) ? 0 : runoffMs * g.metric(c).area * R * R);
        return { g, z, outlet, flood, rcv, runoff };
    };

    it('spreads all the rain to the sea, none lost or made', () => {
        const { g, outlet, flood, rcv, runoff } = build();
        const Q = spreadFlow(g, { filled: flood.filled, order: flood.order, rcv, runoff, outlet, R });
        let rain = 0, sea = 0;
        for (let c = 0; c < g.n; c++) { rain += runoff(c); if (outlet(c)) sea += Q[c]; }
        expect(rain).toBeGreaterThan(0);
        expect(sea / rain).toBeCloseTo(1, 5);
    });

    it('wets a valley floor through and leaves a flat hilltop as flat dry', () => {
        const { g, z, outlet, flood, rcv, runoff } = build();
        const Q = spreadFlow(g, { filled: flood.filled, order: flood.order, rcv, runoff, outlet, R });
        const s = wetThrough(g, { z, Q, R, outlet });
        const sAt = (x, y) => s[g.locate((v => v.map(a => a / Math.hypot(...v)))([x / R, y / R, 1]))];
        expect(sAt(1000, 0)).toBeGreaterThan(0.95);    // the floor, 2.8 km of valley above it
        expect(sAt(0, 340)).toBeLessThan(0.05);        // the top by its divide, the same fall
        expect(sAt(0, 150)).toBeLessThan(0.05);        // the valley's side
        expect(Number.isNaN(s[g.locate([1, 0, 0])])).toBe(true);   // the sea
        // the flat top 300 m past its divide: dry in this climate, wet through in one with 30 times the runoff (a
        // blanket bog)
        expect(sAt(0, 600)).toBeLessThan(0.2);
        const wet = wetThrough(g, { z, Q: Q.map(q => 30 * q), R, outlet });
        expect(wet[g.locate((v => v.map(a => a / Math.hypot(...v)))([0, 600 / R, 1]))]).toBeGreaterThan(0.9);
    });

    it('gives each atlas node the mean share of the cells nearest it', () => {
        const g = flowGrid({ M: 16 }), s = new Float32Array(g.n).fill(NaN), d = [0, 0, 0];
        // face 4 wet in its x > 0 half, dry in the other; the rest of the planet sea
        for (let c = 0; c < g.n; c++) { const [f, x] = facePos(g.cellDir(c, d)); if (f === 4) s[c] = x > 0 ? 1 : 0; }
        const span = 5, nodes = wetnessNodes(g, s, span);
        const node = (f, i, j) => nodes[f * span * span + j * span + i];
        expect(node(4, 4, 2)).toBe(255);
        expect(node(4, 0, 2)).toBe(0);
        expect(node(4, 2, 2)).toBeGreaterThan(64);   // on the line: half and half
        expect(node(4, 2, 2)).toBeLessThan(192);
        expect(node(0, 2, 2)).toBe(0);               // the sea's not counted: nothing there
        // the edge face 4 shares with a neighbour takes both faces' cells: the same value seen from either
        const shared = [];
        for (let f = 0; f < 6; f++) for (let j = 0; j < span; j++) for (let i = 0; i < span; i++) {
            if (f === 4 || (i > 0 && j > 0 && i < span - 1 && j < span - 1)) continue;
            const key = faceUVToDir(f, i / (span - 1), j / (span - 1)).map(v => Math.round(v * 1e7)).join();
            const k4 = [0, span - 1].flatMap(jj => [...Array(span).keys()].map(ii => [ii, jj])).concat([0, span - 1].flatMap(ii => [...Array(span).keys()].map(jj => [ii, jj])))
                .find(([ii, jj]) => faceUVToDir(4, ii / (span - 1), jj / (span - 1)).map(v => Math.round(v * 1e7)).join() === key);
            if (k4) shared.push([node(f, i, j), node(4, k4[0], k4[1])]);
        }
        expect(shared.length).toBeGreaterThan(8);
        for (const [a, b] of shared) expect(a).toBe(b);
        expect(WETNESS.T).toBe(1e-3);
    });
});
