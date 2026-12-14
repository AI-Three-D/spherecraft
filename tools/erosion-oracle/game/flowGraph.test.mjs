import { describe, it, expect } from 'vitest';
import { flowGrid, priorityFlood, receivers, accumulate, hollows, drainFlats } from './flowGraph.mjs';

// A small planet: M cells to a face's edge, one window on face 4 (its cells split in two), the ground a tilt toward
// the sea (z < 0 on the -x side) with a closed hollow on face 4 inside the window.
const M = 16, W = { site: 'test', level: 'L2', face: 4, N: 64, i0: 20, j0: 20, nx: 24, ny: 24 };
const hollowAt = [0, 0, 1];
function world() {
    const g = flowGrid({ M, windows: [W], refine: () => 2 });
    const z = new Float32Array(g.n), d = [0, 0, 0];
    for (let c = 0; c < g.n; c++) {
        if (!g.active[c]) continue;
        g.cellDir(c, d);
        const r = Math.acos(Math.min(1, d[0] * hollowAt[0] + d[1] * hollowAt[1] + d[2] * hollowAt[2]));
        z[c] = 100 * d[0] + 40 - 30 * Math.exp(-((r / 0.08) ** 2));
    }
    const outlet = c => z[c] < 0;
    return { g, z, outlet };
}

describe('flow graph', () => {
    it('keeps the finest cells: those under the window are out, and links run both ways', () => {
        const { g } = world();
        const nb = new Int32Array(64), d = [0, 0, 0];
        let under = 0;
        for (let c = 0; c < 6 * M * M; c++) {
            g.cellDir(c, d);
            if (g.locate(d) !== c) { expect(g.active[c]).toBe(0); under++; }
        }
        expect(under).toBeGreaterThan(0);
        for (let c = 0; c < g.n; c++) {
            if (!g.active[c]) continue;
            const m = g.neighbours(c, nb), list = Array.from(nb.subarray(0, m));
            expect(m).toBeGreaterThanOrEqual(3);
            for (const t of list) {
                expect(g.active[t]).toBe(1);
                const back = new Int32Array(64), k = g.neighbours(t, back);
                expect(Array.from(back.subarray(0, k))).toContain(c);
            }
        }
    });

    it('floods every cell from the sea, fills the hollow to its spill, and drains every cell to the sea', () => {
        const { g, z, outlet } = world();
        const { filled, parent, order, unreached } = priorityFlood(g, z, outlet);
        expect(unreached).toBe(0);
        expect(order.length).toBe(g.activeCount);
        for (let k = 1; k < order.length; k++) expect(filled[order[k]]).toBeGreaterThanOrEqual(filled[order[k - 1]]);
        for (const c of order) expect(filled[c]).toBeGreaterThanOrEqual(z[c]);
        const rcv = receivers(g, filled, parent, outlet);
        const at = new Int32Array(g.n).fill(-1);
        order.forEach((c, k) => { at[c] = k; });
        for (const c of order) {
            if (outlet(c)) { expect(rcv[c]).toBe(-1); continue; }
            expect(rcv[c]).toBeGreaterThanOrEqual(0);
            expect(at[rcv[c]]).toBeLessThan(at[c]);
            expect(filled[rcv[c]]).toBeLessThanOrEqual(filled[c]);
        }
        // one unit of water from every land cell, all of it reaching the sea
        const Q = accumulate(g, order, rcv, c => (outlet(c) ? 0 : 1));
        let land = 0, sea = 0;
        for (const c of order) { if (outlet(c)) sea += Q[c]; else land++; }
        expect(sea).toBeCloseTo(land, 0);
        const { hollows: found } = hollows(g, z, filled);
        const big = found.filter(h => h.maxDepth > 5);
        expect(big.length).toBe(1);
        expect(big[0].level).toBeGreaterThan(Math.min(...big[0].cells.map(c => z[c])) + 5);
        for (const c of big[0].cells) expect(filled[c]).toBe(big[0].level);
    });

    it('routes by least transversal deviation as a tree like D8: down the order, never up, all water to the sea', () => {
        const { g, z, outlet } = world();
        const { filled, parent, order } = priorityFlood(g, z, outlet);
        const rcv = receivers(g, filled, parent, outlet, { order });
        const at = new Int32Array(g.n).fill(-1);
        order.forEach((c, k) => { at[c] = k; });
        for (const c of order) {
            if (outlet(c)) { expect(rcv[c]).toBe(-1); continue; }
            expect(at[rcv[c]]).toBeLessThan(at[c]);
            expect(filled[rcv[c]]).toBeLessThanOrEqual(filled[c]);
        }
        const Q = accumulate(g, order, rcv, c => (outlet(c) ? 0 : 1));
        let land = 0, sea = 0;
        for (const c of order) { if (outlet(c)) sea += Q[c]; else land++; }
        expect(sea).toBeCloseTo(land, 0);
    });
});

// Ground that falls along great circles toward one point s (a sea round it): every fall line is a great circle through
// s. How far a cell path from a start strays from the great circle through the start and s, in cells.
describe('flow paths and the fall line', () => {
    const N = 128, s = (() => { const v = [0.31, 0.47, 1]; const l = Math.hypot(...v); return v.map(x => x / l); })();
    const g = flowGrid({ M: N });
    const z = new Float32Array(g.n), d = [0, 0, 0];
    for (let c = 0; c < g.n; c++) { g.cellDir(c, d); z[c] = 1000 * Math.acos(Math.min(1, d[0] * s[0] + d[1] * s[1] + d[2] * s[2])); }
    const outlet = c => z[c] < 120;
    const { filled, parent, order } = priorityFlood(g, z, outlet);
    const worst = rcv => {
        const cell = 2 / N, p = [0, 0, 0];
        let most = 0, paths = 0;
        for (let a = 0; a < 24; a++) {
            // starts about 0.7 rad from s, all round it
            const t = (a / 24) * 2 * Math.PI, u = [s[1], -s[0], 0], ul = Math.hypot(...u), e = u.map(x => x / ul);
            const f = [s[1] * e[2] - s[2] * e[1], s[2] * e[0] - s[0] * e[2], s[0] * e[1] - s[1] * e[0]];
            const dir = s.map((v, i) => v * Math.cos(0.7) + (e[i] * Math.cos(t) + f[i] * Math.sin(t)) * Math.sin(0.7));
            let c = g.locate(dir);
            g.cellDir(c, p);
            const n = [p[1] * s[2] - p[2] * s[1], p[2] * s[0] - p[0] * s[2], p[0] * s[1] - p[1] * s[0]], nl = Math.hypot(...n);
            for (let k = 0; k < 4 * N && c >= 0 && !outlet(c); k++) {
                g.cellDir(c, p);
                most = Math.max(most, Math.asin(Math.abs(p[0] * n[0] + p[1] * n[1] + p[2] * n[2]) / nl) / cell);
                c = rcv[c];
            }
            paths++;
        }
        return { most, paths };
    };
    it('D8 strays several cells; D8-LTD stays within about a cell, on any face', () => {
        const d8 = worst(receivers(g, filled, parent, outlet));
        const ltd = worst(receivers(g, filled, parent, outlet, { order }));
        expect(d8.most).toBeGreaterThan(3);
        expect(ltd.most).toBeLessThan(1.5);
    });
});


// A level corridor (a plain the ground gives no fall on) bent in an L between rising ground, open to the sea at one end:
// on face 4 (x, y = d0/d2, d1/d2) the sea at x < -0.6, one arm |y| < 0.15 to x = 0.3, the other 0 <= x < 0.3 up to
// y = 0.8, both about nine cells across.
describe('flow across a flat', () => {
    const M = 64, g = flowGrid({ M }), z = new Float32Array(g.n), d = [0, 0, 0];
    const xy = c => { g.cellDir(c, d); return d[2] > Math.abs(d[0]) && d[2] > Math.abs(d[1]) ? [d[0] / d[2], d[1] / d[2]] : null; };
    const inL = p => (p[0] < 0.3 && Math.abs(p[1]) < 0.15) || (p[0] >= 0 && p[0] < 0.3 && p[1] > -0.15 && p[1] < 0.8);
    for (let c = 0; c < g.n; c++) {
        const p = xy(c);
        z[c] = p && p[0] < -0.6 ? -10 : p && inL(p) ? 5 : 6 + 300 * (1 - d[2]);
    }
    const outlet = c => z[c] < 0, nb = new Int32Array(64);
    // each flat cell's steps from the rising ground
    const wall = new Int32Array(g.n).fill(-1), queue = [];
    for (let c = 0; c < g.n; c++) {
        if (z[c] !== 5) continue;
        const m = g.neighbours(c, nb);
        for (let r = 0; r < m; r++) if (z[nb[r]] > 5) { wall[c] = 1; queue.push(c); break; }
    }
    for (let h = 0; h < queue.length; h++) {
        const c = queue[h], m = g.neighbours(c, nb);
        for (let r = 0; r < m; r++) { const t = nb[r]; if (z[t] === 5 && wall[t] < 0) { wall[t] = wall[c] + 1; queue.push(t); } }
    }
    // from the far end of the second arm, a cell from its rising end: the path's least steps from the rising ground
    // down that arm, once it has had room to find the middle (the middle is 5)
    const start = (() => { const v = [0.15, 0.75, 1], l = Math.hypot(...v); return g.locate(v.map(x => x / l)); })();
    const nearestWall = next => {
        let least = Infinity;
        for (let c = next[start], k = 0; c >= 0 && !outlet(c) && k < 4 * M; c = next[c], k++) {
            const p = xy(c);
            if (p[1] > 0.3 && p[1] < 0.6) least = Math.min(least, wall[c]);
        }
        return least;
    };

    it('crosses it down the middle toward its lower edge, not in the flood\'s straight lines; a tree in order', () => {
        const { filled, parent, order } = priorityFlood(g, z, outlet);
        const byFlood = nearestWall(parent);
        const rcv = receivers(g, filled, parent, outlet, { order });
        const at = new Int32Array(g.n).fill(-1);
        order.forEach((c, k) => { at[c] = k; });
        for (let k = 1; k < order.length; k++) expect(filled[order[k]]).toBeGreaterThanOrEqual(filled[order[k - 1]]);
        for (const c of order) {
            if (outlet(c)) { expect(rcv[c]).toBe(-1); continue; }
            expect(at[rcv[c]]).toBeLessThan(at[c]);
            expect(filled[rcv[c]]).toBeLessThanOrEqual(filled[c]);
        }
        const Q = accumulate(g, order, rcv, c => (outlet(c) ? 0 : 1));
        let land = 0, sea = 0;
        for (const c of order) { if (outlet(c)) sea += Q[c]; else land++; }
        expect(sea).toBeCloseTo(land, 0);
        // the flood's way runs at 45 degrees into the rising ground and back; the water keeps to the middle
        expect(byFlood).toBeLessThanOrEqual(1);
        expect(nearestWall(rcv)).toBeGreaterThanOrEqual(4);
    });

    it('counts the flat, every cell of it drained', () => {
        const { filled, parent, order } = priorityFlood(g, z, outlet);
        const rcv = new Int32Array(g.n).fill(-1);
        const r = drainFlats(g, filled, outlet, rcv, order, parent);
        expect(r.flats).toBe(1);
        expect(r.fallback).toBe(0);
        expect(r.noEdge).toBe(0);
        let flat = 0;
        for (let c = 0; c < g.n; c++) if (z[c] === 5) flat++;
        // all of it but its edge row by the sea
        expect(r.flatCells).toBeGreaterThan(flat * 0.9);
        expect(r.flatCells).toBeLessThan(flat);
    });
});
