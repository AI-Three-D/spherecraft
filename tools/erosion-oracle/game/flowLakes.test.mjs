import { describe, it, expect } from 'vitest';
import { flowGrid, priorityFlood, receivers, accumulate, hollows } from './flowGraph.mjs';
import { balanceLakes } from './flowLakes.mjs';

// A small planet (R 1000 m) tilting to the sea on the -x side, with one hollow of two pits (a deep one and a shallower
// one beside it, a saddle between them, in a wider bowl) inside a window on face 4.
const R = 1000, SEA = 0, M = 16, W = { site: 'test', level: 'L2', face: 4, N: 64, i0: 20, j0: 20, nx: 24, ny: 24 };
const pit = (d, c, w) => Math.exp(-((Math.acos(Math.min(1, d[0] * c[0] + d[1] * c[1] + d[2] * c[2])) / w) ** 2));
const P1 = [0, 0.08, 1].map((v, _, a) => v / Math.hypot(...a)), P2 = [0, -0.08, 1].map((v, _, a) => v / Math.hypot(...a)), C0 = [0, 0, 1];
const ground = d => 60 * d[0] + 40 - 30 * pit(d, C0, 0.2) - 10 * pit(d, P1, 0.05) - 9 * pit(d, P2, 0.05) + 0.5 * Math.sin(9 * d[1]);
const g = flowGrid({ M, windows: [W], refine: () => 2 });
const z = new Float32Array(g.n), dd = [0, 0, 0];
for (let c = 0; c < g.n; c++) if (g.active[c]) z[c] = ground(g.cellDir(c, dd));
const outlet = c => z[c] < SEA;
const { filled, parent, order } = priorityFlood(g, z, outlet);
const area = c => (Math.PI / 2 * R / g.blockOf(c).N) ** 2;
const runoff = c => (outlet(c) ? 0 : area(c) * 1e-4);
const H = hollows(g, z, filled);

function balance(lossPerM2) {
    const rcv = receivers(g, filled, parent, outlet);
    const res = balanceLakes(g, { z, order, rcv, label: H.label, hollowList: H.hollows, runoff, loss: c => area(c) * lossPerM2, area,
        minArea: 100, minDepth: 2, qMin: 1e9 });
    return { ...res, rcv };
}
// what reaches the sea: every cell that drains into it
const toSea = ({ Q, rcv, lakeOf }) => {
    let s = 0;
    for (let c = 0; c < g.n; c++) if (g.active[c] && !outlet(c) && lakeOf[c] < 0 && rcv[c] >= 0 && outlet(rcv[c])) s += Q[c];
    return s;
};
let total = 0;
for (let c = 0; c < g.n; c++) if (g.active[c]) total += runoff(c);
const plain = Math.max(...accumulate(g, order, receivers(g, filled, parent, outlet), runoff));

const near = (a, b, rel = 1e-5) => expect(Math.abs(a - b)).toBeLessThanOrEqual(rel * Math.max(1, Math.abs(b)));
const hollow = H.hollows.find(h => h.maxDepth >= 2);
let hollowArea = 0;
for (const c of hollow.cells) hollowArea += area(c);
// the loss (per m^2) at which the full hollow loses all it gets
const kFull = (() => { const l = balance(0).lakes[0]; return l.inflow / hollowArea; })();
const ks = Array.from({ length: 40 }, (_, i) => kFull * 1.25 ** i);

describe('lakes in balance with the climate', () => {
    it('fills the hollow to its brim where the lake loses little, and passes the rest on', () => {
        expect(H.hollows.filter(h => h.maxDepth >= 2).length).toBe(1);
        const k = 0.3 * kFull, res = balance(k);
        expect(res.lakes.length).toBe(1);
        const l = res.lakes[0];
        expect(l.closed).toBe(false);
        expect(l.level).toBe(hollow.level);
        near(l.outflow, l.inflow - k * hollowArea);
        near(toSea(res), total - k * hollowArea);
        expect(plain).toBeGreaterThan(l.inflow * 0.99);
    });

    it('keeps a closed lake under its brim where the water it gets evaporates: two pools, nothing out', () => {
        const k = ks.find(k => { const r = balance(k); return r.lakes.length === 2 && r.lakes.every(l => l.spill < 0); });
        expect(k).toBeDefined();
        const res = balance(k);
        expect(res.stats.closed).toBe(1);
        let inflow = 0;
        for (const l of res.lakes) {
            expect(l.closed).toBe(true);
            expect(l.level).toBeLessThan(hollow.level);
            expect(l.outflow).toBe(0);
            // the pool loses what it gets, to within its last cell
            let lost = 0, last = 0;
            for (const c of l.cells) { lost += area(c) * k; last = Math.max(last, area(c) * k); }
            expect(Math.abs(lost - l.inflow)).toBeLessThanOrEqual(last * 1.001);
            inflow += l.inflow;
        }
        // everything is somewhere: in the sea or evaporated from the pools
        near(toSea(res) + inflow, total);
        // the hollow's other cells run down the ground into a pool
        for (const c of hollow.cells) {
            if (res.lakeOf[c] >= 0) continue;
            let t = c, guard = 0;
            while (t >= 0 && res.lakeOf[t] < 0 && guard++ < 1000) t = res.rcv[t];
            expect(t).toBeGreaterThanOrEqual(0);
            expect(res.lakeOf[t]).toBeGreaterThanOrEqual(0);
        }
    });

    it('lets a full pool spill over its saddle into the lower one', () => {
        const k = ks.find(k => balance(k).lakes.some(l => l.closed && l.spill >= 0));
        expect(k).toBeDefined();
        const res = balance(k), s = res.lakes.find(l => l.closed && l.spill >= 0), other = res.lakes.find(l => l !== s);
        expect(res.lakes.length).toBe(2);
        expect(other.level).toBeLessThan(s.level);
        expect(res.lakeOf[s.lastWet]).toBe(s.id);
        // its spill runs down into the other pool, which loses what it gets with the spill's water
        let t = s.spill, guard = 0;
        while (t >= 0 && res.lakeOf[t] < 0 && guard++ < 1000) t = res.rcv[t];
        expect(res.lakeOf[t]).toBe(other.id);
        expect(other.inflow).toBeGreaterThan(s.outflow);
        let lost = 0;
        for (const c of s.cells) lost += area(c) * k;
        near(s.outflow, s.inflow - lost);
        let inflow = 0;
        for (const l of res.lakes) inflow += l.inflow;
        near(toSea(res) + inflow - s.outflow, total);
    });

    it('lets a river cut through a hollow shallower than the breach depth, and keeps a deeper one', () => {
        const rcv = receivers(g, filled, parent, outlet), fedQ = accumulate(g, order, rcv, runoff);
        const run = breach => balanceLakes(g, { z, order, rcv: rcv.slice(), label: H.label, hollowList: H.hollows, runoff,
            loss: () => 0, area, minArea: 100, minDepth: 2, qMin: 0, fedQ, breach });
        const kept = run(hollow.maxDepth - 0.1), cut = run(hollow.maxDepth + 0.1);
        expect(kept.lakes.length).toBe(1);
        expect(kept.stats.breached).toBe(0);
        expect(cut.lakes.length).toBe(0);
        expect(cut.stats.breached).toBe(1);
        // the water runs on through it: all of it reaches the sea
        near(toSea({ ...cut, rcv }), total);
    });
});
