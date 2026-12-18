import { describe, expect, it } from 'vitest';
import { riverStepLevels, RIVER_STEPS } from './riverSteps.mjs';

// A straight river falling evenly: n points dx apart from level top at slope.
const even = (n, dx, top, slope) => {
    const arc = Float64Array.from({ length: n }, (_, k) => k * dx);
    return { arc, levels: Float64Array.from(arc, s => top - slope * s), wet: new Uint8Array(n) };
};
// The first id the hash steps.
const steppedId = () => { for (let id = 0; id < 100; id++) { const r = even(10, 10, 100, 0.02); if (riverStepLevels(r.levels, r.arc, r.wet, id).rapids.length) return id; } return -1; };

describe('riverStepLevels', () => {
    it('never raises a level, never rises downstream, and keeps both ends', () => {
        const { arc, levels, wet } = even(301, 4, 200, 0.02), id = steppedId();
        expect(id).toBeGreaterThanOrEqual(0);
        const { levels: out, rapids } = riverStepLevels(levels, arc, wet, id);
        expect(rapids.length).toBeGreaterThan(3);
        for (let k = 0; k < out.length; k++) expect(out[k]).toBeLessThanOrEqual(levels[k] + 1e-9);
        for (let k = 1; k < out.length; k++) expect(out[k]).toBeLessThanOrEqual(out[k - 1] + 1e-9);
        expect(out[0]).toBeCloseTo(levels[0], 6);
        expect(out[out.length - 1]).toBeCloseTo(levels[levels.length - 1], 6);
    });
    it('gathers the fall into rapids several times steeper than the river, pools lowered within the bound', () => {
        const { arc, levels, wet } = even(301, 4, 200, 0.02), id = steppedId();
        const { levels: out, rapids } = riverStepLevels(levels, arc, wet, id);
        for (const r of rapids) expect(r.slope).toBeGreaterThan(3 * 0.02);
        let lower = 0;
        for (let k = 0; k < out.length; k++) lower = Math.max(lower, levels[k] - out[k]);
        expect(lower).toBeLessThan(RIVER_STEPS.rapidFall[1] * RIVER_STEPS.segDropM[1] + 1e-6);
    });
    it('leaves a flat river and a lake stretch as they are', () => {
        const flat = even(200, 4, 50, 0.001), id = steppedId();
        expect(riverStepLevels(flat.levels, flat.arc, flat.wet, id).rapids.length).toBe(0);
        const lake = even(200, 4, 50, 0.02); lake.wet.fill(1);
        const r = riverStepLevels(lake.levels, lake.arc, lake.wet, id);
        for (let k = 0; k < 200; k++) expect(r.levels[k]).toBeCloseTo(lake.levels[k], 9);
    });
});
