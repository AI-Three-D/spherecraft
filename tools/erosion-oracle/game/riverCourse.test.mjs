import { describe, it, expect } from 'vitest';
import { fitRiverNodes, riverCourse } from './riverCourse.mjs';
import { tangentBasis, planeToDir, dirToPlane } from '../../../core/world/hydrology/lakeRefine.js';

const R = 131072, spacing = 200;
const frame = { c: [0, 0, 1], ...tangentBasis([0, 0, 1]) };
// a straight V valley at atan(1/2) to the grid, falling 1 % along it, its sides rising 10 % across
const ux = 2 / Math.sqrt(5), uy = 1 / Math.sqrt(5);
const plane = d => dirToPlane(d, frame, R);
const across = d => { const [x, y] = plane(d); return -x * uy + y * ux; };
const drawn = d => { const [x, y] = plane(d); return 100 - 0.01 * (x * ux + y * uy) + 0.1 * Math.abs(-x * uy + y * ux); };

// the D8 cells of that valley: east and north-east steps in turn (45-degree corners every cell)
function staircase(count) {
    const cells = [[0, 0]];
    for (let k = 1; k < count; k++) {
        const [x, y] = cells[k - 1];
        cells.push(k % 2 ? [x + spacing, y] : [x + spacing, y + spacing]);
    }
    return cells.map(([x, y]) => planeToDir(x, y, frame, R));
}

describe('erosion oracle river course', () => {
    const cells = staircase(13), n = cells.length;   // its ends on the valley line (ends stay)
    const pos = fitRiverNodes({ nodes: cells.map((_, k) => k), up: k => k - 1, down: k => (k + 1 < n ? k + 1 : -1),
        fixed: k => k === 0 || k === n - 1, origin: k => cells[k], drawn, R, spacing });

    it('moves the grid steps onto the valley floor', () => {
        const before = Math.max(...cells.map(d => Math.abs(across(d))));
        const after = Math.max(...cells.slice(2, -2).map((_, k) => Math.abs(across(pos(k + 2)))));
        expect(before).toBeGreaterThan(80);
        expect(after).toBeLessThan(15);
    });

    it('runs a smooth course down the valley, the water falling, its ends on the nodes', () => {
        const q = cells.map(() => 4), depth = 0.30 * 4 ** 0.35;
        const course = riverCourse({ ctrl: cells.map((_, k) => pos(k)), before: null, after: null, q,
            cap: drawn(pos(0)) - 0.25 * depth, floor: drawn(pos(n - 1)) - 0.25 * depth, drawn, R, spacing, seed: 7,
            seaLevel: -50, freeboard: 0.25, shoreReach: 3 });
        const rows = course.rows;
        expect(course.sea).toBe(false);
        expect(rows.length).toBeGreaterThan(n);
        pos(0).forEach((v, i) => expect(rows[0][i]).toBeCloseTo(v, 9));
        pos(n - 1).forEach((v, i) => expect(rows.at(-1)[i]).toBeCloseTo(v, 9));
        // within the valley floor: the sides rise 10 %, so a metre of rise is 10 m off the line
        for (const r of rows) expect(Math.abs(across(r))).toBeLessThan(25);
        // no corners: consecutive segments turn by less than 20 degrees
        const dir = (a, b) => { const [ax, ay] = plane(a), [bx, by] = plane(b); return Math.atan2(by - ay, bx - ax); };
        for (let k = 1; k + 1 < rows.length; k++) {
            let t = Math.abs(dir(rows[k], rows[k + 1]) - dir(rows[k - 1], rows[k]));
            if (t > Math.PI) t = 2 * Math.PI - t;
            expect(t).toBeLessThan(20 * Math.PI / 180);
        }
        // the water: under the ground, never rising
        for (let k = 0; k < rows.length; k++) {
            expect(rows[k][3]).toBeLessThanOrEqual(drawn(rows[k]) + 1e-3);
            if (k) expect(rows[k][3]).toBeLessThanOrEqual(rows[k - 1][3] + 1e-6);
        }
    });

    it('ends a course at the shore of the water it runs into', () => {
        // the valley runs into a lake at 95 m: its last node lies under it
        const q = cells.map(() => 4);
        const course = riverCourse({ ctrl: cells.map((_, k) => pos(k)), before: null, after: null, q, cap: 99, floor: 95,
            endWater: 95, drawn: d => drawn(d) - 3, R, spacing, seed: 7, seaLevel: -50, freeboard: 0.25, shoreReach: 3 });
        const rows = course.rows, last = rows.at(-1), shore = rows.at(-2);
        expect(last[7]).toBe(1);
        expect(shore[7]).toBe(0);
        expect(shore[3]).toBeCloseTo(95);
        expect(drawn(shore) - 3).toBeCloseTo(95, 0);
        expect(rows.slice(0, -1).every(r => r[7] === 0)).toBe(true);
    });

    it('goes on down to water the drawn ground keeps beyond its end node, or ends dry without a drop', () => {
        const q = cells.map(() => 4), args = { ctrl: cells.map((_, k) => pos(k)), before: null, after: null, q, cap: 99,
            drawn, R, spacing, seed: 7, seaLevel: -50, freeboard: 0.25, shoreReach: 3 };
        const end = drawn(pos(n - 1));
        // the lake's water 1.5 m under the drawn end node: 150 m on down the valley
        const near = riverCourse({ ...args, floor: end - 1.5, endWater: end - 1.5 });
        expect(near.endDry).toBe(false);
        expect(near.rows.at(-1)[7]).toBe(1);
        expect(near.rows.at(-2)[3]).toBeCloseTo(end - 1.5);
        expect(drawn(near.rows.at(-2))).toBeCloseTo(end - 1.5, 0);
        // 20 m under it: beyond 3 cells, the river ends on land at its own level
        const far = riverCourse({ ...args, floor: end - 20, endWater: end - 20 });
        expect(far.endDry).toBe(true);
        expect(far.rows.every(r => r[7] === 0)).toBe(true);
        const last = far.rows.at(-1), prev = far.rows.at(-2);
        expect(last[3]).toBeGreaterThan(end - 1);
        const lengthM = Math.hypot(last[0] - prev[0], last[1] - prev[1], last[2] - prev[2]) * R;
        expect((prev[3] - last[3]) / lengthM).toBeLessThan(0.02);   // the valley's own fall (1 %), no drop
    });
});
