// core/composition/terrainVegetation.js
//
// Which grass and forest the terrain renderer draws, built here so that terrain
// does not construct grass or forest itself. QuadtreeTerrainRenderer asks for each
// piece at the point it needs it (options.vegetation) and owns what it gets: it
// drives them each frame and destroys them. Each factory returns null when its
// piece cannot be made, after warning why.

import { GrassPass } from '../renderer/grass/GrassPass.js';
import { createGrassGrain } from '../renderer/grass/grassGrain.js';
import { createGrassPortraits } from '../renderer/grass/grassPortraits.js';
import { createGrassSlices } from '../renderer/grass/grassSlices.js';
import { ForestPass, forestAges } from '../renderer/forest/ForestPass.js';
import { createForestObstacleWriter } from '../renderer/forest/ForestObstacles.js';
import { ForestCanopyLayer } from '../renderer/forest/ForestCanopyLayer.js';
import { VARIANTS } from '../renderer/forest/trees/species.js';
import { buildForestFieldWGSL } from '../world/forest/forestField.wgsl.js';
import { Logger } from '../../shared/Logger.js';

async function attempt(message, run, cleanup = null) {
    try {
        return await run();
    } catch (error) {
        cleanup?.();
        Logger.warn(`[TerrainVegetation] ${message}: ${error?.message ?? error}`);
        return null;
    }
}

/**
 * @param {{ backend: object, tileManager: object, planetConfig: object }} world
 * @returns {import('../renderer/terrain/QuadtreeTerrainRenderer.js').TerrainVegetation}
 */
export function createTerrainVegetation({ backend, tileManager, planetConfig }) {
    const device = backend.device;
    return {
        // The grass's looks that the terrain wears too: its grain far off (grassGrain.js) and portraits of the field
        // rendered from its own blades (grassPortraits.js). Slices of the field (grassSlices.js), past the blades the
        // terrain traces its sight line through them, are an experiment, off: only made when asked for
        // (rendering.grass.slices; TerrainPass options.slices too).
        async grassLook({ config, have = {} }) {
            const grain = have.grain ?? createGrassGrain(device);
            const portraits = have.portraits ?? await createGrassPortraits(device);
            const slices = have.slices ?? (config.slices === true ? await createGrassSlices(device) : null);
            return { grain, portraits, slices };
        },

        // The forest (rendering.forest): its trees, the realized canopy they produce into the ecology field
        // (far forest, orbit, light under the canopy), and their trunks in the obstacle table.
        async forest({ config, ecology, obstacles, landLight, keepTrunks }) {
            if (!ForestPass.supported(device, tileManager, ecology)) {
                Logger.warn('[TerrainVegetation] forest unavailable: ecology or required GPU resources are missing');
                return null;
            }
            const forest = new ForestPass({ device, backend, tileManager, planetConfig, ecology, landLight, config });
            const made = await attempt('forest unavailable', async () => { await forest.initialize(); return forest; }, () => forest.destroy());
            if (!made) return null;
            await attempt('forest canopy producer unavailable',
                () => ecology.setRealizedProducer(buildForestFieldWGSL(made.fieldConfig)));
            if (obstacles) {
                await attempt('forest trunks unavailable', async () => {
                    const trunks = await createForestObstacleWriter({ device, obstacles, forest: made,
                        ecology, tileManager, variants: VARIANTS,
                        speciesAges: forestAges() });
                    keepTrunks(trunks);
                    obstacles.addWriter(trunks);
                });
            }
            return made;
        },

        // The forest as one mesh past its trees, to about 8 km, in the terrain pass's air.
        async forestCanopy({ forest, ecology, air }) {
            const layer = new ForestCanopyLayer({ device, forest, ecology, tileManager,
                planetConfig, format: backend.sceneFormat || backend.format, speciesAges: forestAges(),
                variants: VARIANTS, air });
            return attempt('forest canopy mesh unavailable', async () => { await layer.initialize(); return layer; });
        },

        // Grass blades over the ground the terrain pass draws (rendering.grass).
        async grass({ config, ground, landLight, biome, grain, portraits, ecology, forestShadow }) {
            if (!GrassPass.supported(device, tileManager)) return null;
            const grass = new GrassPass({
                device, backend, tileManager, ground,
                landLight, planetConfig, biome, config, grain,
                portraits, ecology, forestShadow,
            });
            return attempt('grass unavailable', async () => { await grass.initialize(); return grass; }, () => grass.destroy());
        },
    };
}
