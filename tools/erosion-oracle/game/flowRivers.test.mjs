import { describe, it, expect } from 'vitest';
import { flowGrid, priorityFlood, receivers, accumulate, hollows } from './flowGraph.mjs';
import { pickLakes, reaches, riverRows, lakeRecord, refineCourse } from './flowRivers.mjs';
import { planeToDir } from '../../../core/world/hydrology/lakeRefine.js';

// A small planet (R 1000 m): the ground tilts to the sea on the -x side, with a hollow on face 4 (inside a window)
// that fills to a lake and spills on toward the sea.
const R = 1000, SEA = 0, M = 16, W = { site: 'test', level: 'L2', face: 4, N: 64, i0: 20, j0: 20, nx: 24, ny: 24 };
const ground = d => {
    const r = Math.acos(Math.min(1, d[2]));
    return 100 * d[0] + 40 - 30 * Math.exp(-((r / 0.08) ** 2)) + 3 * Math.sin(9 * d[1]);
};
function water() {
    const g = flowGrid({ M, windows: [W], refine: () => 2 });
    const z = new Float32Array(g.n), d = [0, 0, 0];
    for (let c = 0; c < g.n; c++) if (g.active[c]) z[c] = ground(g.cellDir(c, d));
    const outlet = c => z[c] < SEA;
    const { filled, parent, order } = priorityFlood(g, z, outlet);
    const rcv = receivers(g, filled, parent, outlet);
    const cellM = c => Math.PI / 2 * R / g.blockOf(c).N;
    const area = c => cellM(c) ** 2;
    const Q = accumulate(g, order, rcv, c => (outlet(c) ? 0 : area(c) * 1e-4));
    const { lakes, lakeOf } = pickLakes(g, hollows(g, z, filled).hollows, rcv, area, { minArea: 100, minDepth: 2 });
    const rs = reaches(g, { Q, rcv, order, outlet, lakeOf, lakes, qMin: 2 });
    const { rows } = riverRows(g, rs, { Q, drawn: ground, R, cellM, lakes, seaLevel: SEA });
    return { g, z, outlet, rcv, filled, Q, lakes, lakeOf, rs, rows, cellM };
}

describe('water from the drawn ground', () => {
    const w = water();

    it('finds the hollow as a lake that spills into a river', () => {
        expect(w.lakes.length).toBe(1);
        const lake = w.lakes[0];
        expect(lake.spill).toBeGreaterThanOrEqual(0);
        const out = w.rs.filter(r => r.fromLake === lake.id);
        expect(out.length).toBe(1);
        expect(w.rows[w.rs.indexOf(out[0])][0][7]).toBe(1);
        expect(w.rows[w.rs.indexOf(out[0])][0][3]).toBeCloseTo(lake.level, 4);
    });

    it('ends every reach in the sea, a lake or the first point of the reach it joins, levels never rising', () => {
        expect(w.rs.length).toBeGreaterThan(3);
        w.rs.forEach((r, i) => {
            expect(['sea', 'lake', 'river']).toContain(r.dest.kind);
            const rw = w.rows[i], last = rw[rw.length - 1];
            if (r.dest.kind === 'river') {
                const to = w.rs[r.dest.id], first = w.rows[r.dest.id][to.fromLake >= 0 ? 1 : 0];
                for (let k = 0; k < 3; k++) expect(last[k]).toBeCloseTo(first[k], 9);
                expect(last[3]).toBeGreaterThanOrEqual(first[3] - 1e-4);
            }
            if (r.dest.kind === 'lake') expect(last[3]).toBeCloseTo(w.lakes[r.dest.id].level, 4);
            if (r.dest.kind === 'sea') expect(last[3]).toBe(SEA);
            for (let k = 1; k < rw.length; k++) expect(rw[k][3]).toBeLessThanOrEqual(rw[k - 1][3] + 1e-4);
            // the water under the drawn ground at every dry point, or at the water it runs into (the sea, a lake)
            let to = r;
            while (to.dest.kind === 'river') to = w.rs[to.dest.id];
            const floor = to.dest.kind === 'sea' ? SEA : w.lakes[to.dest.id].level;
            for (const p of rw) if (!p[7]) expect(p[3]).toBeLessThanOrEqual(Math.max(ground(p), floor) + 1e-3);
        });
    });

    // the record of a copy of the lake on the ground drawn: its mask's bits, and every wet texel's neighbours in it
    function record(drawn) {
        const lake = { ...w.lakes[0] }, level0 = lake.level;
        const rec = lakeRecord(w.g, lake, { lakeOf: w.lakeOf, outlet: w.outlet, rcv: w.rcv, filled: w.filled, drawn, R, cellM: w.cellM, source: 'test' });
        const bits = Buffer.from(rec.mask, 'base64'), f = rec.frame, on = t => !!(bits[t >> 3] & (1 << (t & 7)));
        const texel = d => {
            const k = Math.hypot(...d), p = [d[0] / k, d[1] / k, d[2] / k], kc = p[0] * f.c[0] + p[1] * f.c[1] + p[2] * f.c[2];
            const x = (p[0] * f.e1[0] + p[1] * f.e1[1] + p[2] * f.e1[2]) / kc * R, y = (p[0] * f.e2[0] + p[1] * f.e2[1] + p[2] * f.e2[2]) / kc * R;
            return Math.floor((y - f.y0) / f.spacing) * f.nx + Math.floor((x - f.x0) / f.spacing);
        };
        // a wet texel's neighbour off the mask: only dry ground at a pass (beside ground under the level the water
        // does not reach); a texel on the mask beside such ground: only wet ones
        const hAt = (i, j) => drawn(planeToDir(f.x0 + (i + 0.5) * f.spacing, f.y0 + (j + 0.5) * f.spacing, f, R));
        const under = (i, j) => hAt(i, j) < rec.levelM;
        const beside = (i, j, test) => { for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if ((di || dj) && test(i + di, j + dj)) return true; return false; };
        let wetAtEdge = 0, wet = 0, sliver = 0;
        for (let j = 1; j < f.ny - 1; j++) for (let i = 1; i < f.nx - 1; i++) {
            if (!on(j * f.nx + i)) continue;
            if (!under(i, j)) { if (beside(i, j, (a, b) => under(a, b) && !on(b * f.nx + a))) sliver++; continue; }
            wet++;
            if (beside(i, j, (a, b) => !on(b * f.nx + a) && (under(a, b) || !beside(a, b, (c, e) => under(c, e) && !on(e * f.nx + c))))) wetAtEdge++;
        }
        return { lake, level0, rec, f, bit: d => on(texel(d)), wet, wetAtEdge, sliver };
    }

    it('masks the lake: the water on the drawn ground, a shore all round it, nothing past its sill', () => {
        const { lake, level0, rec, f, bit, wet, wetAtEdge, sliver } = record(ground);
        expect(rec.levelM).toBeLessThanOrEqual(level0);
        expect(rec.levelM).toBeGreaterThan(level0 - 0.5);
        expect(lake.level).toBe(rec.levelM);
        expect(wet).toBeGreaterThan(20);
        expect(wetAtEdge).toBe(0);
        expect(sliver).toBe(0);
        for (const c of lake.cells) { const d = w.g.cellDir(c, [0, 0, 0]); if (ground(d) < rec.levelM) expect(bit(d)).toBe(true); }
        // past the sill (a third of a cell beyond the spill's centre, away from the lake) no lake water
        const sp = w.g.cellDir(lake.spill, [0, 0, 0]), lw = w.g.cellDir(lake.lastWet, [0, 0, 0]), past = sp.map((v, i) => v + (v - lw[i]) / 3);
        expect(bit(past) && ground(past) < rec.levelM).toBe(false);
        expect(bit(lw)).toBe(true);
        expect(rec.drawnKm2).toBeGreaterThan(0);
        expect(planeToDir(0, 0, f, R)[2]).toBeGreaterThan(0.9);
    });

    it('lowers a lake to a pass between the cells the flow grid saw', () => {
        // a channel 0.8 m deep and a few metres wide (a cell is 12 m) down the way out, from the lake over its sill and
        // two cells on down the grid's way: the grid's cells do not see it (their heights stay the plain ground's)
        const lake = w.lakes[0], d = [0, 0, 0];
        const way = [lake.lastWet, lake.spill, w.rcv[lake.spill], w.rcv[w.rcv[lake.spill]]].map(c => w.g.cellDir(c, [0, 0, 0]));
        const toSegment = (p, a, b) => {
            const u = b.map((v, i) => v - a[i]), q = p.map((v, i) => v - a[i]), uu = u[0] * u[0] + u[1] * u[1] + u[2] * u[2];
            const k = Math.max(0, Math.min(1, (q[0] * u[0] + q[1] * u[1] + q[2] * u[2]) / uu));
            return Math.hypot(q[0] - k * u[0], q[1] - k * u[1], q[2] - k * u[2]) * R;
        };
        const trench = p => {
            let off = Infinity;
            for (let k = 0; k + 1 < way.length; k++) off = Math.min(off, toSegment(p, way[k], way[k + 1]));
            return 0.8 * Math.exp(-((off / 2) ** 2));
        };
        const dug = p => ground(p) - trench(p);
        const { lake: low, level0, rec, wet, wetAtEdge, sliver } = record(dug);
        // the plain ground's pass lies about 0.2 m under the grid's (the mask test); the channel's is lower still
        expect(rec.levelM).toBeLessThan(level0 - 0.3);
        expect(rec.levelM).toBeGreaterThan(level0 - 0.85);
        expect(wet).toBeGreaterThan(10);
        expect(wetAtEdge).toBe(0);
        expect(sliver).toBe(0);
        // the way over the pass: from the lake to ground draining away, never higher than the pass
        expect(low.passPath.length).toBeGreaterThan(2);
        expect(low.passTop).toBeCloseTo(rec.levelM + 0.05, 4);
        // a second round on the grid lowered along it: the grid's lake now stands at the pass, and its record agrees
        const z = w.z.slice();
        for (const c of low.passPath) z[c] = Math.min(z[c], low.passTop);
        const outlet = c => z[c] < SEA, f2 = priorityFlood(w.g, z, outlet), rcv2 = receivers(w.g, f2.filled, f2.parent, outlet);
        const area = c => w.cellM(c) ** 2;
        const { lakes: l2, lakeOf: of2 } = pickLakes(w.g, hollows(w.g, z, f2.filled).hollows, rcv2, area, { minArea: 100, minDepth: 2 });
        expect(l2.length).toBe(1);
        expect(Math.abs(l2[0].level - (rec.levelM + 0.05))).toBeLessThan(0.15);
        const rec2 = lakeRecord(w.g, { ...l2[0] }, { lakeOf: of2, outlet, rcv: rcv2, filled: f2.filled, drawn: dug, R, cellM: w.cellM, source: 'test' });
        expect(rec2.loweredM).toBeLessThan(0.2);
        void d;
    });

    // cell paths on 100 m cells in the tangent plane at +z (R 1000 km)
    const Rp = 1e6, dirOf = ([x, y]) => { const l = Math.hypot(x / Rp, y / Rp, 1); return [x / Rp / l, y / Rp / l, 1 / l]; };
    const xyOf = d => [d[0] / d[2] * Rp, d[1] / d[2] * Rp];
    const turnsOf = pts => {
        const xy = pts.map(xyOf), t = [];
        for (let k = 1; k + 1 < xy.length; k++) {
            const a = [xy[k][0] - xy[k - 1][0], xy[k][1] - xy[k - 1][1]], b = [xy[k + 1][0] - xy[k][0], xy[k + 1][1] - xy[k][1]];
            t.push(Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / Math.hypot(...a) / Math.hypot(...b)))) * 180 / Math.PI);
        }
        return t;
    };

    it('straightens a course down a plain: no valley across it to seek, its cells\' corners smoothed away', () => {
        // the fall line 22.5 degrees off the grid's axis: the cells step east and north-east in turn (45 degree corners)
        const f = [Math.cos(Math.PI / 8), Math.sin(Math.PI / 8)], ground = d => { const [x, y] = xyOf(d); return -0.004 * (x * f[0] + y * f[1]); };
        const path = [[0, 0]];
        for (let k = 1; k < 40; k++) { const [x, y] = path[k - 1]; path.push(k % 2 ? [x + 100, y] : [x + 100, y + 100]); }
        const pts = path.map(dirOf), orig = pts.map(p => p.slice()), held = pts.map((_, k) => (k === pts.length - 1 ? 1 : 0));
        expect(Math.max(...turnsOf(pts))).toBeCloseTo(45, 0);
        refineCourse(pts, held, () => 60, ground, Rp, 3, () => 100);
        const inner = turnsOf(pts).slice(3, -3);
        expect(Math.max(...inner)).toBeLessThan(8);
        pts.forEach((p, k) => expect(ground(p)).toBeLessThanOrEqual(ground(orig[k]) + 0.25));
    });

    it('pulls a course onto the valley floor beside its cells', () => {
        // the cells run east along y = 0; the valley's floor lies 30 m to the north
        const ground = d => { const [x, y] = xyOf(d); return 0.5 * Math.abs(y - 30) - 0.002 * x; };
        const pts = Array.from({ length: 30 }, (_, k) => dirOf([100 * k, 0])), held = pts.map((_, k) => (k === pts.length - 1 ? 1 : 0));
        refineCourse(pts, held, () => 60, ground, Rp, 3, () => 100);
        for (let k = 3; k < pts.length - 3; k++) expect(Math.abs(xyOf(pts[k])[1] - 30)).toBeLessThan(4);
    });

    it('keeps a course round a spur: its points stay by their cells and never climb', () => {
        // a hairpin 100 m cells round the end of a 60 m spur (tangent plane at +z, R 1000 km)
        const Rb = 1e6, spur = d => { const x = d[0] * Rb, y = d[1] * Rb; return 60 * Math.exp(-((y / 120) ** 2)) * (x < 0 ? 1 : Math.exp(-((x / 80) ** 2))); };
        const ground = d => spur(d) + 0.001 * d[0] * Rb;
        const path = [[-600, -250], [-500, -250], [-400, -250], [-300, -250], [-200, -250], [-100, -250], [0, -250], [100, -200], [200, -100], [250, 0],
            [200, 100], [100, 200], [0, 250], [-100, 250], [-200, 250], [-300, 250], [-400, 250], [-500, 250], [-600, 250]];
        const pts = path.map(([x, y]) => { const l = Math.hypot(x / Rb, y / Rb, 1); return [x / Rb / l, y / Rb / l, 1 / l]; });
        const orig = pts.map(p => p.slice()), held = pts.map((_, k) => (k === pts.length - 1 ? 1 : 0));
        refineCourse(pts, held, () => 60, ground, Rb, 3, () => 50);
        pts.forEach((p, k) => {
            expect(ground(p)).toBeLessThanOrEqual(ground(orig[k]) + 0.25);
            expect(Math.hypot(p[0] - orig[k][0], p[1] - orig[k][1], p[2] - orig[k][2]) * Rb).toBeLessThanOrEqual(50.01);
        });
    });
});
