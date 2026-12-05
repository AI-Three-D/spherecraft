import { describe, expect, it } from 'vitest';
import { makeNeighbors } from '../../core/world/hydrology/waterGraph.js';
import { fillAuthored } from './fillAuthored.js';

function basin() {
    const N = 5, count = 6*N*N;
    const height = new Float64Array(count).fill(100);
    const waterKind = new Uint8Array(count), waterLevel = new Float64Array(count).fill(NaN);
    waterKind[0] = 2; height[0] = -1; waterLevel[0] = 0;
    const adjacent = makeNeighbors(N)(0);
    const immediate = new Set([...adjacent.list.subarray(0, adjacent.count), 0]);
    const pit = [...height.keys()].find(i => !immediate.has(i));
    height[pit] = 50;
    return {N, height, waterKind, waterLevel, pit};
}

describe('bounded dry sediment infill', () => {
    it('leaves a flat dry world untouched', () => {
        const N = 3, n = 6*N*N;
        const input = {N, height: new Float64Array(n).fill(-5), waterKind: new Uint8Array(n),
            waterLevel: new Float64Array(n).fill(NaN), maxFillM: 64};
        expect(fillAuthored(input).height).toEqual(input.height);
    });
    it('fills a reachable depression and preserves all water and shore samples', () => {
        const input = basin(), result = fillAuthored({...input, maxFillM: 64});
        expect(result.summary.changedDrySamples).toBeGreaterThan(0);
        expect(result.summary.maximumFillM).toBeLessThanOrEqual(64);
        expect(result.height[0]).toBe(input.height[0]);
        const shore = makeNeighbors(input.N)(0);
        for (const i of shore.list.subarray(0, shore.count)) expect(result.height[i]).toBe(input.height[i]);
        for (let i = 0; i < input.height.length; i++) {
            expect(result.height[i]).toBeGreaterThanOrEqual(input.height[i]);
            expect(result.height[i]).toBeLessThanOrEqual(result.ceiling[i]+1e-9);
        }
    });
    it('does not fill beyond its maximum amount', () => {
        const input = basin(), result = fillAuthored({...input, maxFillM: 20});
        expect(result.height).toEqual(input.height);
    });
});
