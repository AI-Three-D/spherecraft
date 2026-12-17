import { describe, it, expect } from 'vitest';
import { oracleLakeBasins, oracleRiverRecords, segmentSubCells } from './oracleWater.js';
import { dirToCellSub } from './waterGraph.js';
import { regionalWaterModel } from './regionalWater.js';
import { tangentBasis, planeToDir } from './lakeRefine.js';
import { RIVER_POINT_STRIDE } from './riverRefine.js';

const R = 131072, N = 64;
const b64 = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
const centre = [0, 0, 1];
const frame0 = { c: centre, ...tangentBasis(centre) };

// One lake (a disc of 600 m at 100 m) and one river running 2 km to it from the west, its last point in the lake, as exportAtlas.mjs writes them.
function data() {
    const n = 64, reach = 800, spacing = 2 * reach / n, bits = new Uint8Array(n * n / 8);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        if (Math.hypot(-reach + (i + 0.5) * spacing, -reach + (j + 0.5) * spacing) < 600) bits[(j * n + i) >> 3] |= 1 << ((j * n + i) & 7);
    }
    const lakes = { format: 'erosion-oracle-lakes-v1', maskN: n, maskBits: true, lakes: [{ source: 'planet', label: 0, centre, levelM: 100,
        frame: { ...frame0, x0: -reach, y0: -reach, spacing, nx: n, ny: n }, mask: b64(bits) }] };
    const pts = [];
    for (let k = 0; k <= 11; k++) {
        const x = -2600 + k * 200, d = planeToDir(x, 0, frame0, R), inLake = x > -600;
        pts.push(...d, inLake ? 100 : 130 - 3 * k, 4, 1.2, 9, inLake ? 1 : 0);
    }
    const rivers = { format: 'erosion-oracle-rivers-v1', stride: 8, freeboard: 0.25,
        rivers: [{ source: 'planet', fromLake: -1, dest: { kind: 'lake', id: 0 }, pts: b64(Float32Array.from(pts)), n: 12, qMax: 9 }] };
    return { lakes, rivers };
}

describe('erosion oracle water records', () => {
    it('ends a river into the sea at the sea level, not at its last point', () => {
        const { rivers } = data();
        const r0 = { ...rivers.rivers[0], dest: { kind: 'sea', id: -1 } };
        const recs = oracleRiverRecords({ ...rivers, rivers: [r0] }, { radius: R, gridN: N, lakeLevels: [100], seaLevel: -50 });
        expect(recs[0].mouths).toHaveLength(1);
        expect(recs[0].mouths[0]).toMatchObject({ sign: 1, level: -50 });
        // without a known sea level, the last point's
        const old = oracleRiverRecords({ ...rivers, rivers: [r0] }, { radius: R, gridN: N, lakeLevels: [100] });
        expect(old[0].mouths[0].level).toBeCloseTo(100);
    });
    it('publishes the oracle lakes and rivers as structured water with the oracle levels and widths', () => {
        const { lakes, rivers } = data();
        const basins = oracleLakeBasins(lakes, R, N);
        expect(basins).toHaveLength(1);
        expect(basins[0].mask.filter(v => v === 2).length).toBeGreaterThan(1000);
        expect(basins[0].maskCells.length).toBeGreaterThan(0);
        const recs = oracleRiverRecords(rivers, { radius: R, gridN: N, lakeLevels: [100] });
        expect(recs).toHaveLength(1);
        const r = recs[0], st = RIVER_POINT_STRIDE, n = r.points.length / st;
        expect(r.stride).toBe(st);
        expect(n).toBe(12);
        expect(r.structured).toBe(true);
        expect(r.segCellStart).toHaveLength(n);
        expect(r.segCells.length).toBeGreaterThan(0);
        expect(r.cells.length).toBeGreaterThan(0);
        // levels, half-widths and depths are the oracle's; lake points are pools at the lake's level
        expect(r.points[3]).toBeCloseTo(130);
        expect(r.points[4]).toBeCloseTo(4);
        expect(r.points[5]).toBeCloseTo(1.2);
        expect(r.points[(n - 1) * st + 9]).toBe(-1);
        expect(r.points[(n - 1) * st + 18]).toBeCloseTo(100);
        expect(r.points[9]).toBe(0);
        expect(r.points[18]).toBeLessThan(-1e19);   // no lake guard (float32 -1e20)
        // the mouth into the lake, at the lake's level
        expect(r.mouths).toHaveLength(1);
        expect(r.mouths[0]).toMatchObject({ sign: 1, level: 100 });
        const model = regionalWaterModel({ sourceKey: 'erosionOracle', basins, drainageConfig: { carve: true },
            drainagePlan: { rivers: recs } }, R, N);
        expect(model.lakes).toHaveLength(1);
        expect(model.riverRecs.get(0)).toBe(r);
        expect(model.lakes[0].closed).toBe(true);
    });
    it('lists every sub-cell within reach of a segment, and few beyond', () => {
        let seed = 12345;
        const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
        let listed = 0, near = 0;
        for (let t = 0; t < 200; t++) {
            const c = [rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1], l = Math.hypot(...c), d = c.map(v => v / l);
            const f = { c: d, ...tangentBasis(d) }, len = 10 + rand() * 300, ang = rand() * 2 * Math.PI, reach = 20 + rand() * 120;
            const a = planeToDir(0, 0, f, R), b = planeToDir(len * Math.cos(ang), len * Math.sin(ang), f, R), out = [];
            if (!segmentSubCells(a, b, reach, R, N, 4, out)) continue;   // across a face edge: the caller probes
            const set = new Set(out), within = new Set();
            for (let x = -reach - len; x <= reach + len; x += 3) for (let y = -reach - len; y <= reach + len; y += 3) {
                const ux = Math.cos(ang), uy = Math.sin(ang), s = Math.max(0, Math.min(len, x * ux + y * uy));
                if (Math.hypot(x - ux * s, y - uy * s) <= reach) within.add(dirToCellSub(planeToDir(x, y, f, R), N, 4));
            }
            for (const id of within) expect(set.has(id)).toBe(true);
            listed += set.size; near += within.size;
        }
        expect(listed).toBeLessThan(1.6 * near);
    });
    it('rejects other formats', () => {
        expect(() => oracleLakeBasins({ format: 'x' }, R, N)).toThrow();
        expect(() => oracleRiverRecords({ format: 'erosion-oracle-rivers-v1', stride: 7, rivers: [] }, { radius: R, gridN: N })).toThrow();
    });
});
