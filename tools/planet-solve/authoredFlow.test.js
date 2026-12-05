import { describe, expect, it } from 'vitest';
import { makeNeighbors } from '../../core/world/hydrology/waterGraph.js';
import { routeAuthoredSnapshot } from './authoredFlow.js';

function sample(N = 4) {
    const n = 6*N*N;
    return { N, radiusM: 131072, height: Float64Array.from({length: n}, (_, i) => 100+i),
        waterKind: new Uint8Array(n), waterLevel: new Float64Array(n).fill(NaN), runoff: new Float64Array(n).fill(1) };
}

describe('explicit authored-water snapshot', () => {
    it('routes only downhill and conserves runoff without creating water', () => {
        const input = sample();
        input.waterKind[0] = 1; input.height[0] = 5; input.waterLevel[0] = 10;
        input.waterKind[20] = 2; input.height[20] = -2; input.waterLevel[20] = 0;
        const kindBefore = input.waterKind.slice(), levelsBefore = input.waterLevel.slice();
        const result = routeAuthoredSnapshot(input);
        const neighbors = makeNeighbors(input.N);
        for (let i = 0; i < result.receivers.length; i++) {
            const next = result.receivers[i];
            if (input.waterKind[i]) expect(next).toBe(-1);
            if (next >= 0) {
                const list = neighbors(i);
                expect([...list.list.subarray(0, list.count)]).toContain(next);
                const a = input.waterKind[i] ? input.waterLevel[i] : input.height[i];
                const b = input.waterKind[next] ? input.waterLevel[next] : input.height[next];
                expect(b).toBeLessThan(a);
            }
        }
        expect(result.summary.sinkDischargeM3PerYear).toBeCloseTo(result.summary.totalSourceM3PerYear, 3);
        expect(input.waterKind).toEqual(kindBefore);
        expect(input.waterLevel).toEqual(levelsBefore);
    });

    it('keeps flat, below-zero terrain dry when no ocean was supplied', () => {
        const input = sample();
        input.height.fill(-1000);
        const result = routeAuthoredSnapshot(input);
        expect(result.receivers.every(value => value === -1)).toBe(true);
        expect(result.summary.drySinks).toBe(input.height.length);
        expect(result.summary.oceanSinks).toBe(0);
        expect(result.summary.lakeSinks).toBe(0);
    });

    it('does not double-count land runoff on lake surfaces', () => {
        const input = sample();
        input.waterKind.fill(1);
        input.waterLevel.fill(1000);
        const result = routeAuthoredSnapshot(input);
        expect(result.summary.totalSourceM3PerYear).toBe(0);
        expect(result.discharge.every(value => value === 0)).toBe(true);
    });

    it('rejects malformed water and runoff instead of guessing', () => {
        const input = sample();
        input.waterKind[5] = 1;
        expect(() => routeAuthoredSnapshot(input)).toThrow(/valid stage/);
        input.waterLevel[5] = 0;
        expect(() => routeAuthoredSnapshot(input)).toThrow(/above the bed/);
        input.waterLevel[5] = 200;
        input.runoff[10] = -1;
        expect(() => routeAuthoredSnapshot(input)).toThrow(/runoff/);
        input.runoff[10] = 1;
        input.waterKind[6] = 3;
        expect(() => routeAuthoredSnapshot(input)).toThrow(/Unknown water/);
    });
});
