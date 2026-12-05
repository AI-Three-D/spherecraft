import { expect, test } from 'vitest';
import { createGrid, drainage, evolve, rainfall, waterFeatures } from './landscape.js';

test('fills an inland basin to its spill and distinguishes it from connected sea', () => {
    const grid = createGrid(9, 32, 2);
    const initial = Float32Array.from({ length: grid.count }, (_, i) => i % grid.size === 0 ? 1 : 11);
    for (let y = 3; y <= 5; y++) {
        for (let x = 3; x <= 5; x++) initial[y * grid.size + x] = 1;
    }
    initial[4 * grid.size + 2] = 7;
    initial[4 * grid.size + 1] = 6;
    const flow = drainage(grid, initial);
    const water = waterFeatures(grid, initial, flow);
    const center = 4 * grid.size + 4;
    expect(flow.ocean[center]).toBe(0);
    expect(water.level[center]).toBe(7);
    expect(water.level[0]).toBe(2);
    expect(water.basins).toHaveLength(1);
    expect(water.basins[0].volumeM3).toBe(9 * 6 * 32 ** 2);
});

test('routes and conserves runoff with several downstream receivers', () => {
    const grid = createGrid(11, 32, -20);
    const height = Float32Array.from({ length: grid.count }, (_, i) => (i % grid.size) * 8 + Math.floor(i / grid.size));
    const flow = drainage(grid, height, undefined, true);
    const input = height.reduce((sum, h) => sum + rainfall(h, grid.seaLevel) * grid.spacing ** 2 / 1e6, 0);
    let output = 0, distributed = 0;
    const ranks = new Int32Array(grid.count);
    flow.order.forEach((cell, rank) => { ranks[cell] = rank; });
    for (let i = 0; i < grid.count; i++) {
        if (flow.receiver[i] === -1) {
            output += flow.discharge[i];
            distributed += flow.distributed[i];
        }
        else {
            const start = i * 8, weights = flow.weights.subarray(start, start + 8);
            expect(weights.reduce((sum, w) => sum + w, 0)).toBeCloseTo(1, 6);
            weights.forEach((weight, d) => {
                if (weight > 0) expect(ranks[grid.neighbors[start + d]]).toBeLessThan(ranks[i]);
            });
        }
    }
    expect(output).toBeCloseTo(input, 6);
    expect(distributed).toBeCloseTo(input, 6);
});

test('evolves bedrock while holding boundaries fixed and accounting for the sediment', () => {
    const grid = createGrid(19, 32, -50);
    const heights = Float32Array.from({ length: grid.count }, (_, i) => {
        const x = i % grid.size, y = Math.floor(i / grid.size);
        return 70 + y * 12 + (x - 9) ** 2 * 0.6;
    });
    const result = evolve(grid, heights, { age: 0.4 });
    expect(result.height[9 * grid.size + 9]).toBeLessThan(heights[9 * grid.size + 9]);
    expect(result.sediment.erodedM3).toBeGreaterThan(0);
    expect(Math.abs(result.sediment.depositedM3 + result.sediment.exportedM3 - result.sediment.erodedM3)
        / result.sediment.erodedM3).toBeLessThan(1e-6);
    grid.edge.forEach((edge, i) => { if (edge) expect(result.height[i]).toBe(heights[i]); });
    expect(evolve(grid, heights, { age: 0 }).height).toEqual(heights);
    let checkpoint;
    evolve(grid, heights, { age: 0.4, onStep(step, _, height, sediment) {
        if (step === 10) checkpoint = { step, height: height.slice(), ...sediment };
    } });
    const resumed = evolve(grid, heights, { age: 0.4, resume: checkpoint });
    expect(resumed.height).toEqual(result.height);
    expect(resumed.sediment).toEqual(result.sediment);
});
