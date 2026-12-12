import { describe, it, expect } from 'vitest';
import { lakeRim, lowerUnderWater, lowerNecks, NECK_WET_M, NECK_FLOOR_M, NECK_MAX_M } from './lakeGround.mjs';

const BS_HALF = [1 / 48, 23 / 48, 23 / 48, 1 / 48];

// A window-like grid (exportAtlas.mjs windowTaps): nx x ny cells, nodes at their corners as corner means, the
// drawn value at a cell's centre the B-spline of the 4 x 4 nodes around it.
function grid(nx, ny, groundOf, lakeOf) {
    const sx = nx + 1, ground = new Float32Array(nx * ny), wet = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        ground[j * nx + i] = groundOf(i, j);
        if (lakeOf(i, j)) wet.push(j * nx + i);
    }
    const isLake = new Set(wet), nodes = new Float32Array(sx * (ny + 1)), floor = new Float32Array(sx * (ny + 1)).fill(Infinity);
    for (let y = 0; y <= ny; y++) for (let x = 0; x <= nx; x++) {
        let sum = 0, n = 0;
        for (const j of [y - 1, y]) for (const i of [x - 1, x]) {
            if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
            sum += ground[j * nx + i];
            n++;
            if (isLake.has(j * nx + i)) floor[y * sx + x] = Math.min(floor[y * sx + x], ground[j * nx + i]);
        }
        nodes[y * sx + x] = sum / n;
    }
    const taps = c => {
        const i = c % nx, j = (c - i) / nx, acc = new Map();
        for (let b = 0; b < 4; b++) for (let q = 0; q < 4; q++) {
            const x = Math.min(Math.max(i - 1 + q, 0), nx), y = Math.min(Math.max(j - 1 + b, 0), ny), key = y * sx + x;
            acc.set(key, (acc.get(key) ?? 0) + BS_HALF[q] * BS_HALF[b]);
        }
        return [...acc].flat();
    };
    const drawn = c => { const t = taps(c); let v = 0; for (let k = 0; k < t.length; k += 2) v += nodes[t[k]] * t[k + 1]; return v; };
    const neighbours = c => {
        const i = c % nx, j = (c - i) / nx, out = [];
        for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
            if ((a || b) && i + a >= 0 && j + b >= 0 && i + a < nx && j + b < ny) out.push((j + b) * nx + i + a);
        }
        return out;
    };
    return { nodes, floor, wet, isLake, taps, drawn, neighbours, sx };
}

describe('lake ground', () => {
    // two pools joined by a channel one cell wide, the land 15 m over the water, the lake 0.3 m deep
    const LEVEL = 10, BED = 9.7, LAND = 25, NX = 20, NY = 11;
    const pool = (i, j) => j >= 2 && j <= 8 && ((i >= 1 && i <= 6) || (i >= 13 && i <= 18));
    const lakeOf = (i, j) => pool(i, j) || (j === 5 && i >= 7 && i <= 12);
    const channel = [];
    for (let i = 7; i <= 12; i++) channel.push(5 * NX + i);
    const lower = withNecks => {
        const g = grid(NX, NY, (i, j) => (lakeOf(i, j) ? BED : LAND), lakeOf);
        const rim = lakeRim(g.wet, g.neighbours, c => g.isLake.has(c), () => false, () => LEVEL);
        const before = g.nodes.slice();
        lowerUnderWater(g.nodes, g.floor, g.wet, g.taps, () => LEVEL - 0.25, rim.cells, rim.goal);
        const stats = withNecks ? lowerNecks(g.nodes, g.wet, g.taps, () => LEVEL) : null;
        return { g, before, stats };
    };

    it('a channel a cell wide between high land stays drawn over its water when only the lake nodes go down', () => {
        const { g } = lower(false);
        expect(channel.filter(c => g.drawn(c) > LEVEL).length).toBeGreaterThan(0);
    });

    it('a neck takes the land nodes of its spline down too, within its limits, and the lake is drawn whole', () => {
        const { g, before, stats } = lower(true);
        expect(stats.necks).toBeGreaterThan(0);
        expect(stats.stillDry).toBe(0);
        for (const c of g.wet) expect(g.drawn(c)).toBeLessThan(LEVEL - NECK_WET_M);
        // a lake's node no lower than its bed or the level less NECK_FLOOR_M; the land's no more than NECK_MAX_M down
        // and not under the level less NECK_FLOOR_M
        for (let k = 0; k < g.nodes.length; k++) {
            const least = Number.isFinite(g.floor[k]) ? Math.min(g.floor[k], LEVEL - NECK_FLOOR_M)
                : Math.min(before[k], Math.max(LEVEL - NECK_FLOOR_M, before[k] - NECK_MAX_M));
            expect(g.nodes[k]).toBeGreaterThanOrEqual(least - 1e-4);
        }
        expect(stats.maxDropM).toBeLessThanOrEqual(NECK_MAX_M);
        // the land away from the neck keeps its height: nothing moves more than two nodes from a lake cell
        for (let y = 0; y <= NY; y++) for (let x = 0; x <= NX; x++) {
            let near = false;
            for (const c of g.wet) {
                const i = c % NX, j = (c - i) / NX;
                if (x >= i - 1 && x <= i + 2 && y >= j - 1 && y <= j + 2) near = true;
            }
            if (!near) expect(g.nodes[y * g.sx + x]).toBe(before[y * g.sx + x]);
        }
    });
});
