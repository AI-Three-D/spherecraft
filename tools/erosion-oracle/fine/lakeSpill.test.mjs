import { describe, expect, it } from 'vitest';
import { refineLakeLevel, spillHeights, traceToWater, waterPaths } from './lakeSpill.mjs';

// A bowl of radius 20 cells, 5 m deep, rim at 0, with a notch through the rim to the grid's edge on +x.
const bowl = ({ nx = 64, notchM = -0.4, notchW = 1 } = {}) => {
    const ny = nx, nat = new Float32Array(nx * ny), inside = new Uint8Array(nx * ny).fill(1), c = nx / 2;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const r = Math.hypot(i - c, j - c);
        let h = r < 20 ? -5 * (1 - (r / 20) ** 2) : 0.5 * (r - 20) / 10;
        if (i > c && Math.abs(j - c) < notchW && r >= 15) h = Math.min(h, notchM - 0.01 * (i - c));
        nat[j * nx + i] = h;
    }
    return { nx, ny, nat, inside };
};

describe('lake level on the drawn ground', () => {
    it('keeps a lake its level where the ground holds it', () => {
        const g = bowl({ notchM: 0.3 });
        const r = refineLakeLevel({ ...g, level: -0.2 });
        expect(r.level).toBe(-0.2);
        expect(r.drop).toBe(0);
        expect(r.leaky).toBe(0);
    });

    it('lowers a lake under the pass its water would leave its mask by, a notch one cell wide', () => {
        const g = bowl({ notchM: -0.4 });
        const r = refineLakeLevel({ ...g, level: -0.1, eps: 0.05 });
        // the notch's highest point on the way out: where it leaves the bowl's slope (r = 19), -0.4 - 0.01 * 19
        expect(r.level).toBeCloseTo(-0.59 - 0.05, 4);
        // its water no longer reaches the grid's edge: no cell of it on the border
        for (let i = 0; i < g.nx; i++) for (const j of [0, g.ny - 1]) expect(r.main[j * g.nx + i]).toBe(0);
        for (let j = 0; j < g.ny; j++) for (const i of [0, g.nx - 1]) expect(r.main[j * g.nx + i]).toBe(0);
    });

    it("with an outlet (fill) raises a lake to its sill: the notch's crest less eps, above the solve's level", () => {
        const g = bowl({ notchM: -0.4 });
        const r = refineLakeLevel({ ...g, level: -1.5, eps: 0.05, fill: true });
        expect(r.level).toBeCloseTo(-0.59 - 0.05, 4);
        // without an outlet it keeps the solve's level, the ground holding it there
        expect(refineLakeLevel({ ...g, level: -1.5, eps: 0.05 }).level).toBe(-1.5);
    });

    it('takes the mask as the edge: water may not reach past it', () => {
        const g = bowl({ notchM: 0.3 });
        // the mask stops at r = 18, inside the rim: the lake's level is what the ground holds within it
        const c = g.nx / 2;
        for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) if (Math.hypot(i - c, j - c) > 18) g.inside[j * g.nx + i] = 0;
        const spill = spillHeights(g);
        const r = refineLakeLevel({ ...g, level: 0 });
        let edgeMin = Infinity;
        for (let k = 0; k < spill.length; k++) if (g.inside[k] && spill[k] === g.nat[k]) edgeMin = Math.min(edgeMin, g.nat[k]);
        expect(r.level).toBeLessThan(edgeMin);
    });

    it('starts from the solve\'s body, not from a deeper hollow elsewhere in the mask', () => {
        const g = bowl({ notchM: 0.3 });
        // a deep pit at the corner, open to the edge: lowest of all, not the lake's
        g.nat[2 * g.nx + 2] = -20;
        const seeds = new Uint8Array(g.nx * g.ny);
        seeds[(g.ny / 2) * g.nx + g.nx / 2] = 1;
        const r = refineLakeLevel({ ...g, level: -0.2, seeds });
        expect(r.level).toBe(-0.2);
        expect(r.main[(g.ny / 2) * g.nx + g.nx / 2]).toBe(1);
        expect(r.main[2 * g.nx + 2]).toBe(0);
    });
});

describe('waterPaths', () => {
    it('leads from a basin over its lowest sill to the water', () => {
        // water at x = 0; a ridge at x = 3 with a gap (1.0) at y = 4; a hollow beyond
        const nx = 8, ny = 7, n = nx * ny, nat = new Float32Array(n).fill(0.5), inside = new Uint8Array(n).fill(1), water = new Uint8Array(n);
        for (let j = 0; j < ny; j++) { water[j * nx] = 1; nat[j * nx] = 0; nat[j * nx + 3] = j === 4 ? 1.0 : 3.0; }
        nat[2 * nx + 6] = 0.2;
        const { height, parent } = waterPaths({ nx, ny, inside, nat, water });
        expect(height[2 * nx + 6]).toBeCloseTo(1.0);
        const path = traceToWater(parent, nx, 2 * nx + 6, water);
        expect(water[path[path.length - 1]]).toBe(1);
        expect(path).toContain(4 * nx + 3);
        for (let s = 1; s < path.length; s++) {
            const a = path[s - 1], b = path[s];
            expect(Math.abs(a % nx - b % nx) + Math.abs(Math.floor(a / nx) - Math.floor(b / nx))).toBe(1);
        }
    });
    it('leaves cells outside unreached', () => {
        const nx = 4, ny = 1, inside = Uint8Array.from([1, 1, 0, 1]), water = Uint8Array.from([1, 0, 0, 0]);
        const { height, parent } = waterPaths({ nx, ny, inside, nat: new Float32Array(4), water });
        expect(height[3]).toBe(Infinity);
        expect(traceToWater(parent, nx, 3, water)).toBeNull();
    });
});

describe('the body of a lake', () => {
    it('is the water holding the most seeds, not a deeper basin beside it', () => {
        const g = bowl({ notchM: 0.3 });
        // a deeper basin in the corner (a valley below the lake, within its margin), closed under the lake's level
        for (let j = 1; j < 8; j++) for (let i = 1; i < 8; i++) g.nat[j * g.nx + i] = -30 + i * 0.01;
        const seeds = new Uint8Array(g.nx * g.ny), c = g.nx / 2;
        for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) if (Math.hypot(i - c, j - c) < 22) seeds[j * g.nx + i] = 1;
        const r = refineLakeLevel({ ...g, level: -0.2, seeds });
        expect(r.level).toBe(-0.2);
        expect(r.main[c * g.nx + c]).toBe(1);
        expect(r.main[3 * g.nx + 3]).toBe(0);
    });
});

describe('a lake of several basins', () => {
    it('keeps every basin the ground holds at its level that held its water, not the largest alone', () => {
        // two bowls side by side, a ridge between them over the level; a third, open to the edge, leaks
        const nx = 60, ny = 20, nat = new Float32Array(nx * ny).fill(1), inside = new Uint8Array(nx * ny).fill(1), seeds = new Uint8Array(nx * ny);
        const bowl = (cx, r, depth) => { for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const d = Math.hypot(i - cx, j - 10); if (d < r) { nat[j * nx + i] = Math.min(nat[j * nx + i], -depth * (1 - (d / r) ** 2)); seeds[j * nx + i] = 1; } } };
        bowl(10, 7, 3); bowl(27, 5, 1);
        bowl(50, 6, 2); for (let i = 50; i < nx; i++) nat[10 * nx + i] = -0.5;   // a channel from the third to the edge
        const r = refineLakeLevel({ nx, ny, inside, nat, level: -0.1, seeds, minCells: 4 });
        expect(r.level).toBe(-0.1);
        expect(r.main[10 * nx + 10]).toBe(1);
        expect(r.main[10 * nx + 27]).toBe(1);
        expect(r.main[10 * nx + 50]).toBe(0);
        expect(r.parts).toBe(2);
    });
});
