import { describe, expect, it, vi } from 'vitest';
import { applyUrlOverrides } from './urlOverrides.js';
import { createEngineConfig, createGameDataConfig } from './runtimeConfigs.js';

const configs = () => ({ engineConfig: createEngineConfig(), gameDataConfig: createGameDataConfig() });
const apply = async (query) => { const c = configs(); await applyUrlOverrides(new URLSearchParams(query), c); return c; };
const enabled = c => c.gameDataConfig.planets.filter(p => p.enabled);

describe('URL overrides', () => {
    it('uses lake-cell terrain by default and the older terrain for ?lakeCells=0', async () => {
        for (const p of enabled(await apply(''))) {
            expect(p.terrain.baseGenerator).toBe('lakeLand');
            expect(p.terrain.regionalTerrain.enabled).toBe(false);
            expect(p.terrain.waterGraph.enabled).toBe(true);
        }
        for (const p of enabled(await apply('lakeCells=0'))) {
            expect(p.terrain.mountainRangeModel).toBe('legacy');
            expect(p.terrain.tectonicRelief.enabled).toBe(false);
        }
    });
    it('switches features on and off', async () => {
        expect((await apply('forest=1')).engineConfig.rendering.forest.enabled).toBe(true);
        expect((await apply('water=off')).engineConfig.waterDebugMode).toBe(10);
        const clouds = (await apply('labNoClouds')).engineConfig.features;
        expect([clouds.clouds, clouds.volumetricClouds, clouds.rainParticles]).toEqual([false, false, false]);
        for (const p of enabled(await apply('whitewater=off&rocks=wall'))) {
            expect(p.terrain.waterGraph.whitewater).toMatchObject({ enabled: false, rockMode: 'wall' });
        }
        for (const p of enabled(await apply('regionalTerrain=256'))) {
            expect(p.terrain.regionalTerrain).toMatchObject({ enabled: true, cells: 256, seamCells: 4 });
        }
    });
    it('reads only the params it is given', async () => {
        const c = configs();
        const params = new URLSearchParams('calderas=0');
        const get = vi.spyOn(params, 'get');
        await applyUrlOverrides(params, c);
        expect(get).toHaveBeenCalledWith('calderas');
        for (const p of enabled(c)) expect(p.terrain.calderas.enabled).toBe(false);
    });
    it('rejects values it does not accept', async () => {
        await expect(apply('tectonicRelief=2')).rejects.toThrow('tectonicRelief must be 0 or 1');
        await expect(apply('terrainRework=bad')).rejects.toThrow('terrainRework accepts');
        await expect(apply('mountainRangeModel=x')).rejects.toThrow('mountainRangeModel must be legacy or directional');
        await expect(apply('regionalLargeLake=1&regionalLakeVersion=old')).rejects.toThrow('regionalLakeVersion must be current or previous');
    });
});
