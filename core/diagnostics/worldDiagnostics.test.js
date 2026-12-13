import { afterEach, describe, expect, it } from 'vitest';
import { createRegionalViewScript } from './worldDiagnostics.js';

const engine = (ready = true) => ({
    isInitialLoadComplete: () => ready,
    waterService: { state: 'ready', lakes: [{}] },
    terrainGenerator: { regionalTerrain: { basinPlan: { basins: [{}] } } },
});

describe('regional view script', () => {
    afterEach(() => { delete globalThis.window; });
    const regional = () => {
        const calls = [];
        globalThis.window = { qtDiag: { regional: {
            daylight: (...a) => calls.push(['daylight', ...a]),
            basin: (...a) => calls.push(['basin', ...a]),
            river: (...a) => calls.push(['river', ...a]),
        } } };
        return calls;
    };
    it('is absent without a view', () => {
        expect(createRegionalViewScript(null, new URLSearchParams())).toBeNull();
    });
    it('waits for the regional water, then sets daylight and flies to the view once', () => {
        const calls = regional();
        const step = createRegionalViewScript('basin', new URLSearchParams());
        expect(step(engine(false))).toBe(false);
        expect(step({ ...engine(), waterService: { state: 'loading', lakes: [{}] } })).toBe(false);
        expect(step({ ...engine(), terrainGenerator: { regionalTerrain: null } })).toBe(false);
        expect(calls).toEqual([]);
        expect(step(engine())).toBe(true);
        expect(calls).toEqual([['daylight'], ['basin', 1000, 700]]);
    });
    it('picks the river and flow views, flow by the whitewater preview', () => {
        const calls = regional();
        createRegionalViewScript('river', new URLSearchParams())(engine());
        createRegionalViewScript('flow', new URLSearchParams())(engine());
        createRegionalViewScript('flow', new URLSearchParams('regionalWhitewater=1'))(engine());
        expect(calls.filter(c => c[0] === 'river')).toEqual([['river', 0.205, 65, 90], ['river', 0.45, 5, 35], ['river', 0.45, 40, 25]]);
    });
});
