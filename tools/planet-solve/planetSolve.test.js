import { expect, test } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGrid, erode, flood, solveDrainage } from './planetSolve.js';
import { fineSills, keepSillNeighborhood } from './fineSills.mjs';

function ring(sills = []) {
    return {
        n: 4, start: [0, 2, 4, 6, 8],
        nbr: [1, 3, 0, 2, 1, 3, 0, 2],
        dist: new Array(8).fill(1), area: new Array(4).fill(1e6),
        sill: new Map(sills),
    };
}

test('a later lower pass replaces the first queued route from the sea', () => {
    const grid = ring([[0, 20], [2, 20], [5, 9], [7, 9]]);
    const { W, recv } = flood(grid, [-1, 1, 2, 6], 0);
    expect([...W]).toEqual([-1, 9, 9, 6]);
    expect([...recv]).toEqual([-1, 2, 3, 0]);
});

test('a fine sill keeps adjacent coarse depressions at their own spill levels', () => {
    const grid = ring([[0, 5], [2, 5], [3, 20], [4, 20], [5, 11], [7, 11]]);
    const climate = { R: [0, 400, 400, 400], lakeNet: [0, -50, -50, 0] };
    const result = solveDrainage(grid, [-1, 1, 2, 9], climate, { seaLevelM: 0, depthM: 0.5 });
    expect(result.lakes.map(lake => lake.spill)).toEqual([5, 11]);
    expect(result.lakes.map(lake => lake.cells)).toEqual([[1], [2]]);
    expect([...result.recv]).toEqual([-1, 0, 3, 0]);
});

test('diffusion respects the cut budget and never turns original land into sea', () => {
    const initial = [-1, 0.1, 40, 90];
    const climate = { R: [0, 400, 400, 400], lakeNet: [0, 0, 0, 0] };
    const { h } = erode(ring(), initial, climate, 2, {
        K: 0, D: 1, dtYears: 1000, maxCutM: 1, p: { seaLevelM: 0, depthM: 0.5 },
    });
    expect(h[0]).toBe(initial[0]);
    for (let c = 1; c < initial.length; c++) {
        expect(h[c]).toBeGreaterThan(0);
        expect(h[c]).toBeGreaterThanOrEqual(initial[c] - 1);
    }
});

test('coarse lake beds present before erosion survive diffusion and uplift', () => {
    const grid = ring([[0, 5], [2, 5], [3, 20], [4, 20], [5, 11], [7, 11]]);
    const initial = [-1, 1, 2, 9];
    const climate = { R: [0, 400, 400, 400], lakeNet: [0, -50, -50, 0] };
    const p = { seaLevelM: 0, depthM: 0.5 };
    const water = solveDrainage(grid, initial, climate, p).lakes.flatMap(lake =>
        lake.cells.filter(c => lake.maxDepth >= 2 && (lake.terminal ? lake.wetSet.has(c) : initial[c] < lake.level)));
    expect(water.length).toBeGreaterThan(0);
    const { h, drainage } = erode(grid, initial, climate, 2, {
        D: 1, dtYears: 1000, maxCutM: 1, uplift: [0, 1, 1, 1], p,
    });
    for (const c of water) expect(h[c]).toBe(initial[c]);
    expect([...drainage.recv]).toEqual([...solveDrainage(grid, h, climate, p).recv]);
});

test('filtered terrain meets raw terrain gradually near the measured saddles', () => {
    const height = [40, 40, 40, 40];
    const raw = [0, 20, 0, 20];
    expect(keepSillNeighborhood(height, raw, ring(), [0], 2)).toBe(3);
    expect(height).toEqual([0, 30, 40, 30]);
});

test('offset surveys constrain the cells under their actual footprint', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'planet-saddle-test-'));
    try {
        const size = 129, spacing = 40, radius = 10000, seaLevel = -50;
        const grid = buildGrid(20, radius);
        const data = new Float32Array(size * size * 13);
        for (let i = 0; i < data.length; i += 13) {
            data[i] = data[i + 1] = 50;
            data[i + 4] = -1;
        }
        const read = async (name, originSouthEastM) => {
            const file = join(folder, name);
            await writeFile(file + '.json', JSON.stringify({ id: 'test', lat: 0, lon: 0, originSouthEastM,
                size, spacing, radius, seaLevel }));
            await writeFile(file + '.f32', new Uint8Array(data.buffer));
            return await fineSills(grid, seaLevel, file + '.f32');
        };
        const [centred, offset] = await Promise.all([read('centred', [0, 0]), read('offset', [0, 7000])]);
        expect(centred.floor.size).toBeGreaterThan(0);
        expect(offset.floor.size).toBeGreaterThan(0);
        expect(centred.cells.some(cell => offset.floor.has(cell))).toBe(false);
        expect([...offset.floor.values()].every(height => height === 50)).toBe(true);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
});
