import { describe, expect, it } from 'vitest';
import { candidatesNear, outcropSurveyDirs, readOutcrops, regionStyle, OUTCROP_DEPTH, OUTCROP_LATTICE_M } from './outcrops.js';
import { cubePoint } from './patchFrame.js';

const R = 131072, FINE_GRID = 128 * 2 ** 11, world = { fineGrid: FINE_GRID, radius: R, maxDepth: 11 };
const norm = a => { const l = Math.hypot(...a); return a.map(x => x / l); };

describe('outcrops', () => {
    const dir = norm(cubePoint(4, 0.53, 0.47));

    it('has one candidate per tile of its depth within reach', () => {
        const near = candidatesNear(dir, 1800, world), tileM = 2 * R / 2 ** OUTCROP_DEPTH;
        // About the disc's area in tiles.
        expect(near.length).toBeGreaterThan(0.6 * Math.PI * (1800 / tileM) ** 2);
        expect(near.length).toBeLessThan(1.6 * Math.PI * (1800 / tileM + 1) ** 2);
        expect(new Set(near.map(c => `${c.face}/${c.x}/${c.y}`)).size).toBe(near.length);
    });

    it('is an outcrop where steep, inside its own tile, on its lattice; none where flat', () => {
        const near = candidatesNear(dir, 1800, world);
        const dirs = outcropSurveyDirs(near);
        const steep = Float32Array.from({ length: dirs.length / 4 }, (_, k) => dirs[4 * k] * R * 0.9);   // a slope of 0.9 along x
        const flat = new Float32Array(dirs.length / 4);
        expect(readOutcrops(near, flat, world).every(s => s === null)).toBe(true);
        const specs = readOutcrops(near, steep, world), placed = specs.filter(Boolean);
        // The regions' densities let some be, and not all.
        expect(placed.length).toBeGreaterThan(0.15 * near.length);
        expect(placed.length).toBeLessThan(near.length);
        const n = 2 ** OUTCROP_DEPTH, tile = FINE_GRID / n, lattF = OUTCROP_LATTICE_M / (2 * R / FINE_GRID);
        specs.forEach((s, k) => {
            if (!s) return;
            const c = near[k], half = s.params.patchLength / 2 / (2 * R / FINE_GRID);
            expect(s.centre.x - half).toBeGreaterThan(c.x * tile);
            expect(s.centre.x + half).toBeLessThan((c.x + 1) * tile);
            expect(s.centre.y - half).toBeGreaterThan(c.y * tile);
            expect(s.centre.y + half).toBeLessThan((c.y + 1) * tile);
            expect([s.rootDepth, s.rootX, s.rootY]).toEqual([OUTCROP_DEPTH - 1, c.x >> 1, c.y >> 1]);
            expect(Number.isInteger(Math.round((s.centre.x - half) / lattF * 1e6) / 1e6)).toBe(true);
        });
    });

    it('gives neighbouring regions different styles, and a place always the same', () => {
        const a = regionStyle(4, 10, 10), b = regionStyle(4, 11, 10);
        expect(a).toEqual(regionStyle(4, 10, 10));
        expect(a).not.toEqual(b);
        for (const s of [a, b]) expect(s.maxHeight).toBeLessThanOrEqual(0.85 * s.period + 1e-9);
    });
});
