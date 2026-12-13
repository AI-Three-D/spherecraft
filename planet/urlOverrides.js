// planet/urlOverrides.js
//
// Review switches from the page's URL (?forest=1, ?biome=arid, ?terrainFix=2, ...),
// applied to the configs before terrain and water initialize. Moved from
// planet/index.html; it reads only the params it is given, not location.
// It edits engineConfig and gameDataConfig in place, as before, and throws on
// values it does not accept.

import { normalizeBiomeLandscape } from '../core/world/terrain-generator/biomeLandscapeConfig.js';
import { TERRAIN_FIX_PROTOTYPES, applyTerrainFixToConfig } from './terrainFixPrototypes.js';

/**
 * @param {URLSearchParams} params
 * @param {{ engineConfig: object, gameDataConfig: object }} configs
 */
export async function applyUrlOverrides(params, { engineConfig, gameDataConfig }) {
    // Apply review switches before terrain and water initialize.
    // Experimental near forest; leave the production default off
    // while its distant canopy and shared shade are unfinished.
    if (params.get('forest') === '1') engineConfig.rendering.forest.enabled = true;
    // Opt-in baseline for the legacy prop streamer. These switches must
    // be set before quadtree creation so its asset data is resident.
    if (params.get('propReview') === 'all') {
        Object.assign(engineConfig.features, {
            streamedAssets: true, treesNear: true, treesMid: true, treesFar: true,
        });
    }
    if (params.has('biome')) {
        const biome = normalizeBiomeLandscape({ preset: params.get('biome') });
        for (const planet of gameDataConfig.planets) if (planet.enabled) planet.terrain.biomeLandscape = biome;
    }
    const terrainSurface = params.get('terrainSurface');
    // The atlas textures of before instead of the generated ground surfaces.
    if (terrainSurface === 'atlas') engineConfig.rendering.terrainShader.groundMaterials = false;
    const regionalPreview = params.get('regionalTerrain');
    const regionalComparison = ['regionalTerrain', 'regionalBasins', 'regionalWhitewater',
        'regionalLargeLake', 'regionalOrganicRiver', 'waterPrecompute'].some(k => params.has(k));
    const historicalTerrain = params.get('lakeCells') === '0' || regionalComparison;
    const previewFeatures = params.has('terrainRework')
        ? new Set(params.get('terrainRework').split(',').filter(Boolean)) : null;
    const reviewFeatures = ['mountains', 'foothills', 'valleys', 'rolling', 'coast', 'coves', 'canyon', 'dunes'];
    if (previewFeatures && [...previewFeatures].some(feature => !reviewFeatures.includes(feature))) {
        throw new Error('terrainRework accepts ' + reviewFeatures.join(','));
    }
    if (previewFeatures || historicalTerrain) {
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            planet.terrain.landformDetails = {
                rangeValleys: previewFeatures?.has('valleys') ?? false,
                regionalRollingHills: previewFeatures?.has('rolling') ?? false,
                coastalHills: previewFeatures?.has('coast') ?? false,
                coves: previewFeatures?.has('coves') ?? false,
            };
        }
    }
    const tectonicRelief = params.get('tectonicRelief') ?? (previewFeatures || historicalTerrain ? '0' : null);
    if (tectonicRelief !== null) {
        if (!['0', '1'].includes(tectonicRelief)) throw new Error('tectonicRelief must be 0 or 1');
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            planet.terrain.tectonicRelief = { ...planet.terrain.tectonicRelief, enabled: tectonicRelief === '1' };
        }
    }
    const rangeModel = previewFeatures
        ? (previewFeatures.has('mountains') ? 'directional' : 'legacy')
        : params.get('mountainRangeModel') ?? (historicalTerrain ? 'legacy' : null);
    for (const feature of ['mesas', 'cuestas', 'fells', 'fjords']) {
        const historicalDefault = historicalTerrain && (feature === 'fells' || feature === 'fjords') ? '0' : null;
        const selection = params.get(feature) ?? historicalDefault;
        if (selection === null) continue;
        if (selection !== '0' && selection !== '1') throw new Error(feature + ' must be 0 or 1');
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            if (feature === 'fjords') {
                planet.terrain.fjords = selection === '1';
            } else {
                planet.terrain.inlandLandforms = { ...planet.terrain.inlandLandforms, [feature]: selection === '1' };
            }
        }
    }
    const calderas = params.get('calderas');
    if (calderas !== null) {
        if (!['0', '1'].includes(calderas)) throw new Error('calderas must be 0 or 1');
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            planet.terrain.calderas = { ...planet.terrain.calderas, enabled: calderas === '1' };
        }
    }
    if (rangeModel !== null) {
        if (!['legacy', 'directional'].includes(rangeModel)) {
            throw new Error('mountainRangeModel must be legacy or directional');
        }
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            planet.terrain.mountainRangeModel = rangeModel;
        }
    }
    const foothillModel = previewFeatures
        ? (previewFeatures.has('foothills') ? 'regional' : 'legacy')
        : params.get('foothillModel') ?? (historicalTerrain ? 'legacy' : null);
    if (foothillModel !== null) {
        if (!['legacy', 'regional'].includes(foothillModel)) {
            throw new Error('foothillModel must be legacy or regional');
        }
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            planet.terrain.foothills = { ...planet.terrain.foothills, model: foothillModel };
        }
    }
    // Lakes in the terrain function (LAKE_CELLS_PLAN.md): base
    // generator lakeLand, regional terrain off; the water service
    // publishes the lake table's lakes instead of solving a graph.
    // The default since 2026-11-10; ?lakeCells=0 or a regional
    // comparison parameter brings back the older terrain and water.
    if (!historicalTerrain) {
        for (const planet of gameDataConfig.planets) if (planet.enabled) {
            planet.terrain.baseGenerator = 'lakeLand';
            planet.terrain.regionalTerrain = { ...planet.terrain.regionalTerrain, enabled: false };
            planet.terrain.waterGraph = { ...planet.terrain.waterGraph, enabled: true };
        }
    }
    if(['regionalTerrain','regionalBasins','regionalWhitewater','regionalLargeLake','regionalOrganicRiver'].some(k=>params.has(k))) {
        for(const planet of gameDataConfig.planets)if(planet.enabled) {
            planet.terrain.regionalTerrain={...planet.terrain.regionalTerrain,world:{enabled:false},basins:{enabled:false}};
        }
    }
    if (regionalPreview !== null) {
        const cells = Number(regionalPreview);
        if (![0, 128, 256].includes(cells)) throw new Error('regionalTerrain preview must be 0, 128 or 256');
        for (const planet of gameDataConfig.planets) {
            if (planet.enabled) planet.terrain.regionalTerrain = {
                ...planet.terrain.regionalTerrain, enabled: cells > 0, cells: cells || 128, seamCells: 4,
            };
        }
    }
    const basinPreview=params.get('regionalBasins');
    const drainagePreview=params.get('regionalRivers');
    const valleyPreview=params.get('regionalValleys');
    const featurePreview=params.get('regionalFeature');
    const shapePreview=params.get('regionalShape');
    const shapeRegion=params.get('shapeRegion');
    const shapeAddress=shapeRegion!==null?(await import('../core/world/terrain-generator/regionalShape.js')).regionalShapeAddress(shapeRegion):{};
    const shapeOverrides={};
    for(const [query,key] of Object.entries({shapeRadius:'maxRadiusM',shapePotential:'maxPotentialCells',
        shapeMinLevel:'minLevelM',shapeSurface:'surfaceCells',shapeMinWet:'minWetCells'})) {
        const value=params.get(query);
        if(value!==null)shapeOverrides[key]=Number(value);
    }
    if(params.has('shapeRises')) {
        shapeOverrides.risesM=params.get('shapeRises').split(',').map(Number);
    }
    if(['1','organic'].includes(params.get('regionalDepression'))) {
        shapeOverrides.depression={radiusM:450,maxCutM:8,depthM:2.5,seed:17,
            profile:params.get('regionalDepression')==='organic'?'organic':'lobes'};
    }
    const basinOverrides={};
    for(const [query,key] of Object.entries({regionalBankReach:'bankReachM',regionalBasinRadius:'radiusM',
        regionalMinLevel:'minLevelM',regionalMaxRoughness:'maxRoughness',regionalMaxCut:'maxCentreCutM'})) {
        const value=params.get(query);
        if(value!==null) basinOverrides[key]=Number(value);
    }
    if(['1','reference'].includes(basinPreview)) {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.regionalTerrain={...planet.terrain.regionalTerrain,enabled:true,cells:256,seamCells:4,
                basins:{enabled:true,carve:basinPreview==='1',...basinOverrides},...(valleyPreview==='1'?{placement:{enabled:true}}:{}),
                ...(['1','dry','reference'].includes(featurePreview)?{valley:{enabled:true,terrain:featurePreview!=='reference'}}:{}),
                ...(['1','dry'].includes(shapePreview)?{shape:{enabled:true,
                    surfaceDepth:params.get('regionalSurface')!=='0',
                    ...(params.has('shapeEnclosure')?{
                        minimumEnclosureM:Number(params.get('shapeEnclosure'))}:{}),
                    ...(params.get('shapeSite')==='lowland'?{face:1,x:81,y:40,minLevelM:100}:{}),
                    ...shapeAddress,...shapeOverrides,
                    cells:Number(params.get('shapeCells')??128)}}:{}),
                drainage:drainagePreview==='1'||drainagePreview==='reference'?{enabled:true,carve:drainagePreview==='1'}:undefined};
        }
    }

    // ?water=off: no water drawn, beds and banks as generated (water debug view 10; qtDiag.water.tint(0) brings it back).
    if(params.get('water')==='off') engineConfig.waterDebugMode=10;

    // ?lodHeight=ground: non-regional terrain detail from each tile's own ground (gpuQuadtree.lodHeightSource).
    if(['sea','ground'].includes(params.get('lodHeight'))) {
        engineConfig.gpuQuadtree.lodHeightSource=params.get('lodHeight');
    }

    if(params.get('regionalWhitewater')==='1') {
        engineConfig.gpuQuadtree.regionalShapeLod=params.get('shapeLod')!=='0';
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.regionalTerrain={...planet.terrain.regionalTerrain,enabled:true,cells:256,seamCells:4,
                basins:{enabled:true},shape:{enabled:true,face:0,depth:7,x:102,y:114,
                    receiverRegion:{dx:-1,dy:0,minLevelM:100}},
                drainage:{enabled:true,carve:drainagePreview!=='reference',profile:'terrain',
                    minimumDropM:40,minDistanceM:1800,halfWidthM:4,spacingM:32,
                    course:params.get('regionalRiverCourse')??'coarse',
                    heightSource:params.get('regionalRouteHeight')??'natural',
                    fallExtraCutM:Number(params.get('regionalFallExtra')??4)}};
        }
    }
    if(['1','organic'].includes(params.get('regionalLargeLake'))) {
        const lakeVersion=params.get('regionalLakeVersion')??'current';
        if(!['current','previous'].includes(lakeVersion))throw new Error('regionalLakeVersion must be current or previous');
        for(const planet of gameDataConfig.planets)if(planet.enabled) {
            planet.terrain.regionalTerrain={enabled:true,cells:256,seamCells:4,
                basins:{enabled:true},shape:{enabled:true,face:1,depth:6,x:40,y:20,cells:256,minLevelM:100,
                    minimumEnclosureM:0,maxRadiusM:1000,maxPotentialCells:8192,minWetCells:256,surfaceCells:128,
                    depression:{radiusM:450,maxCutM:8,depthM:2.5,seed:17,
                        potentialVersion:lakeVersion,
                        profile:params.get('regionalLargeLake')==='organic'?'organic':'lobes'}}};
        }
    }
    if(params.get('regionalOrganicRiver')==='1') {
        for(const planet of gameDataConfig.planets)if(planet.enabled) {
            planet.terrain.regionalTerrain={...planet.terrain.regionalTerrain,enabled:true,cells:256,seamCells:4,
                basins:{enabled:true},drainage:{enabled:true,
                    course:params.get('regionalRiverCourse')??'organic',
                    heightSource:params.get('regionalRouteHeight')??'natural',
                    profile:'terrain',minimumDropM:2,minDistanceM:4000,maxDistanceM:8000,
                    halfWidthM:12,spacingM:128,profileStepM:16}};
        }
    }
    const regionalBankMode=params.get('regionalBanks');
    if(regionalBankMode==='organic'||regionalBankMode==='legacy') {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,
                carve:{...planet.terrain.waterGraph?.carve,bankDetail:regionalBankMode==='organic'?1:0}};
        }
    }
    // Whitewater (core/world/water/WhitewaterSim.js) is on unless ?whitewater=off.
    if(params.get('whitewater')==='off') {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,whitewater:{...planet.terrain.waterGraph?.whitewater,enabled:false}};
        }
    }
    // Rocks in its solver: ?rocks=steer|wall|drag (prototypes; Y cycles them in the game).
    const rockMode=params.get('rocks');
    if(rockMode) {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,whitewater:{...planet.terrain.waterGraph?.whitewater,rockMode}};
        }
    }
    // Original (terrain-sampled) lakes, every lake solved at 32 m
    // before it is drawn (WaterService refine.precompute).
    if(params.get('waterPrecompute')==='1') {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,
                refine:{...planet.terrain.waterGraph?.refine,precompute:true,spacingM:32,
                    // Small mountain lakes (mountainLakes.js); mountainLakes=0 compares without.
                    mountain:{enabled:params.get('mountainLakes')!=='0'}}};
        }
    }
    if(params.get('waterPools')==='legacy') {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,gpu:{structuredCapacity:false}};
        }
    }
    if(params.has('waterIndex')) {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,gpu:{...planet.terrain.waterGraph?.gpu,
                structuredLakeGridN:Number(params.get('waterIndex'))}};
        }
    }
    if(params.get('regionalRiverSurface')==='0') {
        for(const planet of gameDataConfig.planets) if(planet.enabled) {
            planet.terrain.waterGraph={...planet.terrain.waterGraph,gpu:{...planet.terrain.waterGraph?.gpu,
                structuredRiverSurface:false}};
        }
    }
    // Lab captures (tools/perf/flatTierLab): no cloud or fog layers
    // over the terrain, so image diffs measure the terrain alone.
    if (params.has('labNoClouds') && engineConfig.features) {
        Object.assign(engineConfig.features, { clouds: false, highClouds: false, lowClouds: false, midClouds: false, volumetricClouds: false, fogParticles: false, cloudParticles: false, rainParticles: false });
    }
    // Far-terrain fix prototype at start (?terrainFix=N, see G below).
    const terrainFixQuery = params.get('terrainFix');
    if (terrainFixQuery !== null && engineConfig.rendering?.terrainShader) {
        const proto = applyTerrainFixToConfig(engineConfig.rendering.terrainShader, Number(terrainFixQuery));
        if (proto) console.info(`[TerrainFix] start with ${terrainFixQuery}: ${proto.name}`);
        else console.warn(`[TerrainFix] no prototype ${terrainFixQuery} (0-${TERRAIN_FIX_PROTOTYPES.length - 1})`);
    }
}
