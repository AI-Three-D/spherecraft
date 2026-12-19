// The terrain generator's WGSL sources and tile vocabulary, shared by the
// game (gameEngine.js) and standalone harnesses (carve_lab/) so both build
// the generator from the same inputs.
import { TILE_TYPES, TILE_CATEGORIES, NUM_TILE_CATEGORIES, buildTileCategoryLookupWGSL } from '../templates/configs/tileTypes.js';
import { createTerrainCommon } from '../templates/terrain-shaders/terrainCommon.wgsl.js';
import { createSurfaceCommon } from '../templates/terrain-shaders/surfaceCommon.wgsl.js';
import { createTerrainFeatureContinents } from '../templates/terrain-shaders/features/featureContinents.wgsl.js';
import { createTerrainFeaturePlains } from '../templates/terrain-shaders/features/featurePlains.wgsl.js';
import { createTerrainFeatureHills } from '../templates/terrain-shaders/features/featureHills.wgsl.js';
import { createTerrainFeatureMountains } from '../templates/terrain-shaders/features/featureMountains.wgsl.js';
import { createTerrainFeatureCanyons } from '../templates/terrain-shaders/features/featureCanyons.wgsl.js';
import { createTerrainFeatureLoneHills } from '../templates/terrain-shaders/features/featureLoneHills.wgsl.js';
import { createTerrainFeatureMicro } from '../templates/terrain-shaders/features/featureMicro.wgsl.js';
import { createTerrainFeatureMesoDetail } from '../templates/terrain-shaders/features/featureMesoDetail.wgsl.js';
import { createTerrainFeatureRivers } from '../templates/terrain-shaders/features/featureRivers.wgsl.js';
import { createTerrainFeatureErosionSeeds } from '../templates/terrain-shaders/features/featureErosionSeeds.wgsl.js';
import { createTerrainFeatureErosionFilter } from '../templates/terrain-shaders/features/featureErosionFilter.wgsl.js';
import { createEarthlikeConstants, createEarthlikeBase } from '../templates/terrain-shaders/base/earthLikeBase.wgsl.js';
import { createLakeLandConstants, createLakeLandBase } from '../templates/terrain-shaders/base/lakeLandBase.wgsl.js';

export const TERRAIN_SHADER_BUNDLE = {
    createTerrainCommon,
    createSurfaceCommon,
    createTerrainFeatureContinents,
    createTerrainFeaturePlains,
    createTerrainFeatureHills,
    createTerrainFeatureMountains,
    createTerrainFeatureCanyons,
    createTerrainFeatureLoneHills,
    createTerrainFeatureMicro,
    createTerrainFeatureMesoDetail,
    createTerrainFeatureRivers,
    createTerrainFeatureErosionSeeds,
    createTerrainFeatureErosionFilter,
    baseGenerators: {
        earthLike: {
            constants: createEarthlikeConstants,
            base: createEarthlikeBase,
        },
        // Lakes in the terrain function (LAKE_CELLS_PLAN.md; the default, ?lakeCells=0 off).
        lakeLand: {
            constants: createLakeLandConstants,
            base: createLakeLandBase,
        },
    },
};

export const TERRAIN_THEME = {
    TILE_TYPES,
    TILE_CATEGORIES,
    NUM_TILE_CATEGORIES,
    buildTileCategoryLookupWGSL,
    terrainShaderBundle: TERRAIN_SHADER_BUNDLE,
};
