import { describe, it, expect } from 'vitest';
import { taperSpring, networkLevels, spreadRivers, stitchHandovers, decodeRows, encodeRows, SPRING_START, RAISE_M, CONTAIN_M } from './riverNetwork.mjs';
import { tangentBasis, planeToDir, dirToPlane } from '../../../core/world/hydrology/lakeRefine.js';

const R = 131072;
const frame = { c: [0, 0, 1], ...tangentBasis([0, 0, 1]) };
const plane = d => dirToPlane(d, frame, R);
// a river point (x, y metres on the plane): x, y, z, level, half-width, depth, Q, in water
const pt = (x, y, level, hw = 3, depth = 1, q = 4, wet = 0) => [...planeToDir(x, y, frame, R), level, hw, depth, q, wet];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * R;
const reach = (rows, extra) => { const r = { source: 'planet', dest: { kind: 'none' }, ...extra }; encodeRows(r, rows); return r; };
// points every step metres from (x0, y) to (x1, y), the level falling linearly from l0 to l1
const line = (x0, x1, y, l0, l1, step = 50, rest = []) => {
    const n = Math.round((x1 - x0) / step), out = [];
    for (let k = 0; k <= n; k++) out.push(pt(x0 + k * step, y, l0 + (l1 - l0) * k / n, ...rest));
    return out;
};
const nonIncreasing = levels => levels.every((v, k) => !k || v <= levels[k - 1] + 1e-3);

describe('erosion oracle river network: springs', () => {
    it('starts a spring as a trickle that widens to the full river within its ramp', () => {
        const rows = line(0, 300, 0, 100, 97, 10, [2, 1]);   // ramp: max(80 m, 25 widths) = 100 m
        taperSpring(rows, R);
        expect(rows[0][4]).toBeCloseTo(2 * SPRING_START, 5);
        expect(rows[0][5]).toBeCloseTo(SPRING_START ** 0.7, 5);
        for (let k = 1; k < rows.length; k++) expect(rows[k][4]).toBeGreaterThanOrEqual(rows[k - 1][4] - 1e-6);
        expect(rows[10][4]).toBeCloseTo(2, 6);   // 100 m down: full width
        expect(rows[11][4]).toBe(2);
    });

    it('adds a point where the ramp ends when the first segment is much longer', () => {
        const rows = [pt(0, 0, 100, 2, 1), pt(1000, 0, 95, 2, 1)];
        taperSpring(rows, R);
        expect(rows).toHaveLength(3);
        expect(plane(rows[1])[0]).toBeCloseTo(100, 0);
        expect(rows[1][4]).toBeCloseTo(2, 3);
        expect(rows[0][4]).toBeCloseTo(2 * SPRING_START, 5);
    });
});

describe('erosion oracle river network: water levels', () => {
    it('never lets the water rise through a junction, nor fall under the lake it runs into', () => {
        const rivers = [
            { dest: { kind: 'river', id: 2 } },   // tributary ending at 110
            { dest: { kind: 'river', id: 2 } },   // main stem ending at 104
            { dest: { kind: 'sea' } },            // below the junction, its start (109) above the main stem's end
            { dest: { kind: 'lake', id: 0 } },    // into a lake at 105, its lower points under it
        ];
        const rows = [[[0, 0, 1, 120], [0, 0, 1, 115], [0, 0, 1, 110]], [[0, 0, 1, 108], [0, 0, 1, 106], [0, 0, 1, 104]],
            [[0, 0, 1, 109], [0, 0, 1, 103], [0, 0, 1, 101]], [[0, 0, 1, 110], [0, 0, 1, 104], [0, 0, 1, 102]]];
        const st = networkLevels(rivers, rows, { lakeLevel: () => 105, seaLevel: -50 });
        expect(rows[2].map(p => p[3])).toEqual([104, 103, 101]);
        expect(rows[3].map(p => p[3])).toEqual([110, 105, 105]);
        expect(rows[0].map(p => p[3])).toEqual([120, 115, 110]);
        expect(st.reachesOrdered).toBe(4);
    });
});

describe('erosion oracle river network: window hand-overs', () => {
    it('joins a river leaving one grid to the one entering the next, as one falling course', () => {
        // the planet's reach runs one node past the cut (750 m); the window's starts 40 m aside at 600 m
        const leaving = [...line(0, 500, 0, 200, 190), pt(750, 0, 189)];
        const rivers = [reach(leaving), reach(line(600, 1100, 40, 192, 185), { source: 'lowland/L3', cutStart: true, dest: { kind: 'sea' } })];
        const st = stitchHandovers(rivers, R, { lakes: [], lakeWet: () => () => true, seaLevel: -50 });
        expect(st).toMatchObject({ exits: 1, entries: 1, joined: 1, unjoinedExits: 0, unjoinedEntries: 0 });
        expect(rivers[0].dest).toEqual({ kind: 'river', id: 1 });
        const a = decodeRows(rivers[0]), b = decodeRows(rivers[1]);
        expect(a.some(p => plane(p)[0] > 700)).toBe(false);   // the overshoot is gone
        expect(dist(a.at(-1), b[0])).toBeLessThan(1e-3);
        const join = a.filter(p => plane(p)[0] > 500);
        for (let k = 1; k < join.length; k++) expect(dist(join[k - 1], join[k])).toBeLessThanOrEqual(10.5);
        expect(nonIncreasing([...a, ...b.slice(1)].map(p => p[3]))).toBe(true);
        expect(b[0][3]).toBeLessThanOrEqual(190 + 1e-3);   // the window's reach under the planet's end
    });

    it('does not join two reaches of the same grid unless they leave and enter through the same lake', () => {
        const mk = gone => [reach(line(0, 500, 0, 200, 190), gone ? { goneTo: 'planet:7' } : {}),
            reach(line(600, 1100, 0, 189, 185), { cutStart: !gone, ...(gone ? { goneFrom: 'planet:7' } : {}), dest: { kind: 'sea' } })];
        const apart = mk(false), through = mk(true);
        expect(stitchHandovers(apart, R, { lakes: [], lakeWet: () => () => true, seaLevel: -50 }).joined).toBe(0);
        expect(stitchHandovers(through, R, { lakes: [], lakeWet: () => () => true, seaLevel: -50 }).joined).toBe(1);
        expect(through[0].goneTo).toBeUndefined();
    });

    // a published lake: a 200 m square of water at x 200..400, y 2900..3100
    const lake = levelM => {
        const f = { ...frame, x0: 200, y0: 2900, spacing: 20, nx: 10, ny: 10 };
        return { frame: f, mask: Buffer.alloc(13, 0xff).toString('base64'), levelM, centre: planeToDir(300, 3000, frame, R) };
    };

    it('runs a leaving river with no partner on into the nearest lake not above it', () => {
        const rivers = [reach(line(-500, 0, 3000, 160, 150), { source: 'lowland/L3' })];
        const st = stitchHandovers(rivers, R, { lakes: [lake(149.5)], lakeWet: () => () => true, seaLevel: -50 });
        expect(st).toMatchObject({ intoLakes: 1, unjoinedExits: 0 });
        expect(rivers[0].dest).toEqual({ kind: 'lake', id: 0 });
        const a = decodeRows(rivers[0]), end = a.at(-1);
        expect(plane(end)[0]).toBeCloseTo(210, 0);
        expect(end[7]).toBe(1);
        expect(end[3]).toBe(149.5);
        expect(nonIncreasing(a.map(p => p[3]))).toBe(true);
    });

    it('brings an entering river with no partner out of the nearest lake not below it', () => {
        const rivers = [reach(line(600, 1100, 3000, 151, 140), { source: 'lowland/L3', cutStart: true, dest: { kind: 'sea' } })];
        const st = stitchHandovers(rivers, R, { lakes: [lake(150)], lakeWet: () => () => true, seaLevel: -50 });
        expect(st).toMatchObject({ outOfLakes: 1, unjoinedEntries: 0 });
        expect(rivers[0].fromLake).toBe(0);
        const b = decodeRows(rivers[0]);
        expect(plane(b[0])[0]).toBeCloseTo(390, 0);
        expect(b[0][7]).toBe(1);
        expect(b.every(p => p[3] <= 150)).toBe(true);
        expect(nonIncreasing(b.map(p => p[3]))).toBe(true);
    });

    it('leaves a leaving river alone when no lake within reach is low enough', () => {
        const rivers = [reach(line(-500, 0, 3000, 160, 140), { source: 'lowland/L3' })];
        const st = stitchHandovers(rivers, R, { lakes: [lake(149.5)], lakeWet: () => () => true, seaLevel: -50 });
        expect(st).toMatchObject({ intoLakes: 0, unjoinedExits: 1 });
        expect(rivers[0].dest).toEqual({ kind: 'none' });
    });
});

describe('erosion oracle river network: water over the valley floor', () => {
    // a U valley along x: a floor 20 m wide (y -5..15), walls rising 0.5 m a metre; the river 5 m off its middle
    const ground = d => { const [x, y] = plane(d); return 100 - 0.001 * x + 0.5 * Math.max(0, Math.abs(y - 5) - 10); };
    const valley = () => [line(0, 400, 0, 0, 0, 20, [1, 0.5])].map(rw => rw.map(p => { p[3] = ground(p) - 0.2; return p; }));

    it('raises the water over the floor, out to the walls, its line in the valley middle', () => {
        const rows = valley(), rivers = [{ dest: { kind: 'sea' } }];
        const st = spreadRivers(rivers, rows, { drawn: ground, R, raise: true });
        expect(st.raised).toBe(rows[0].length);
        const mid = rows[0].slice(2, -2);
        for (const p of mid) {
            expect(p[3]).toBeCloseTo(ground(planeToDir(plane(p)[0], 0, frame, R)) + RAISE_M, 2);
            expect(plane(p)[1]).toBeCloseTo(5, 0);
            expect(p[4]).toBeGreaterThanOrEqual(11);
            expect(p[4]).toBeLessThanOrEqual(13);
        }
        // the ends stay put (junctions and joins), the water reaching the far wall from there
        expect(plane(rows[0][0])[1]).toBeCloseTo(0, 3);
        expect(rows[0][0][4]).toBeGreaterThanOrEqual(16);
    });

    it('keeps the water under the ground where nothing within reach would hold it raised', () => {
        const plain = d => 100 - 0.001 * plane(d)[0];
        const rows = [line(0, 400, 0, 0, 0, 20, [1, 0.5]).map(p => { p[3] = plain(p) - 0.2; return p; })];
        const st = spreadRivers([{ dest: { kind: 'sea' } }], rows, { drawn: plain, R, raise: true });
        expect(st.heldDown).toBe(rows[0].length);
        for (const p of rows[0]) expect(p[3]).toBeCloseTo(plain(p) - CONTAIN_M, 2);
    });
});

describe('erosion oracle river network: the level the game keeps', () => {
    it('brings the water down to what the banks hold, ignores short notches, and never lets it rise again', async () => {
        const { containedLevels, CONTAIN_M_GAME } = await import('./riverNetwork.mjs');
        // the channel (half-width 3 m) at 100 m; the banks 2 m up from 3.5 m out, except a low bank (100.4 m) on one
        // side from x 200 to 300 and a 4 m notch (to 99 m) at x 100
        const ground = d => { const [x, y] = plane(d), a = Math.abs(y);
            if (Math.abs(x - 100) < 2 && a > 3.5) return 99;
            if (a < 3.5) return 100;
            return x > 200 && x < 300 && y > 0 ? 100.4 : 102; };
        const rows = [line(0, 400, 0, 101, 101, 20, [3, 0.5])];
        const st = containedLevels([{ dest: { kind: 'sea' } }], rows, { drawn: ground, R });
        const at = x => rows[0].find(p => Math.abs(plane(p)[0] - x) < 1)[3];
        expect(at(60)).toBeCloseTo(101, 3);    // the banks at 102 hold it
        expect(at(120)).toBeCloseTo(101, 3);   // the notch is shorter than NOTCH_M
        expect(at(240)).toBeCloseTo(100.4 - CONTAIN_M_GAME, 3);
        expect(at(380)).toBeCloseTo(100.4 - CONTAIN_M_GAME, 3);   // and it stays down
        expect(st.maxDropM).toBeCloseTo(101 - 100.15, 2);
    });
});
