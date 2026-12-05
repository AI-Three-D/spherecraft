import { describe, expect, it } from 'vitest';
import { makeNeighbors } from '../../core/world/hydrology/waterGraph.js';
import { breachAuthored } from './breachAuthored.js';

function basin() {
    const N = 5, count = 6*N*N;
    const height = new Float64Array(count).fill(100);
    const waterKind = new Uint8Array(count), waterLevel = new Float64Array(count).fill(NaN);
    waterKind[0] = 2; height[0] = -1; waterLevel[0] = 0;
    const adjacent = makeNeighbors(N)(0);
    const immediate = new Set([...adjacent.list.subarray(0, adjacent.count), 0]);
    const pit = [...height.keys()].find(i => !immediate.has(i));
    height[pit] = 50;
    return {N, height, waterKind, waterLevel, pit, seaLevelM: 0};
}

describe('bounded authored terrain breach', () => {
    it('leaves a flat dry world untouched, even below zero', () => {
        const N = 3, n = 6*N*N;
        const input = {N, height: new Float64Array(n).fill(-5), waterKind: new Uint8Array(n),
            waterLevel: new Float64Array(n).fill(NaN), maxCutM: 64};
        const result = breachAuthored(input);
        expect(result.height).toEqual(input.height);
        expect(result.summary.changedDrySamples).toBe(0);
    });

    it('cuts a reachable dry basin within its budget and preserves wet beds', () => {
        const input = basin();
        const result = breachAuthored({...input, maxCutM: 64});
        expect(result.summary.changedDrySamples).toBeGreaterThan(0);
        expect(result.summary.maximumCutM).toBeLessThanOrEqual(64);
        expect(result.height[0]).toBe(input.height[0]);
        expect(input.waterKind.reduce((a, b) => a+b, 0)).toBe(2);
        for (let i = 0; i < input.height.length; i++) {
            expect(result.height[i]).toBeGreaterThanOrEqual(result.floor[i] - 1e-9);
            expect(result.height[i]).toBeLessThanOrEqual(input.height[i]);
        }
    });

    it('does not cut towards a terminal that cannot be reached within budget', () => {
        const input = basin();
        const result = breachAuthored({...input, maxCutM: 20});
        expect(result.height).toEqual(input.height);
        expect(result.summary.changedDrySamples).toBe(0);
    });
});
