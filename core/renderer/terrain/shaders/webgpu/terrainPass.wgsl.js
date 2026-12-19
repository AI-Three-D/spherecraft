// The terrain as the game draws it: generated ground surfaces, light over the land, far water, air (TerrainPass.js).
// The same picture as terrainChunkFragmentShaderBuilder.js with groundMaterials and productionDraw, whose diagnostics,
// atlas, shadow cascades and clustered lights this has not. What a tile does not need is left out of its shader: on this
// GPU code costs registers and time whether it runs or not.

import { GROUND_LAYERS, GROUND_WIDE, GROUND_WIDE_LAYERS } from '../../materials/groundMaterials.js';
import { FLOOR_LAYERS, FLOOR_OPEN_WGSL, floorOpenWord, floorPoolWGSL } from '../../materials/floorLayers.js';
import { buildTerrainLightWGSL } from '../../light/terrainLight.wgsl.js';
import { createWaterWgsl } from '../../../../world/water/waterWgsl.js';
import { getAerialPerspectiveWGSL } from '../../../atmosphere/shaders/aerialPerspectiveCommon.js';
import { AIR_FRAME_WGSL, AIR_READ_WGSL, AIR_SUN_WGSL } from '../../draw/TerrainAir.js';
import { GROUND_WRAP_SHARE } from './groundSurface.wgsl.js';
import { GROUND_SINE_WGSL } from '../../../../world/shaders/webgpu/tileNormalBand.js';
import { biomeCoverWGSL, unpackBiomeIceWGSL } from '../../../../../templates/terrain-shaders/biomeLandscape.wgsl.js';
import { buildEdgeStitchWGSL, CUBE_POINT_WGSL, SAMPLE_HEIGHT_WGSL } from './terrainChunkVertexShaderBuilder.js';
import { GRASS_CANOPY_WGSL, GRASS_HUE_WGSL } from '../../../grass/grassHue.wgsl.js';
import { GRAIN_LATTICES } from '../../../grass/grassGrain.js';
import { GRASS_PORTRAIT_WGSL } from '../../../grass/grassPortraits.js';
import { buildEcologyReadWGSL } from '../../../../world/ecology/ecologyField.wgsl.js';
import { buildForestShadowWGSL } from '../../../forest/forestShadow.wgsl.js';
import { FOREST_CANOPY_WGSL, buildForestPatchWGSL } from '../../../forest/forestCanopy.wgsl.js';
import { grassMediumWGSL } from '../../../grass/grassMedium.wgsl.js';
import { SLICE_PERIOD_M } from '../../../grass/grassSlices.js';
import { GRASS_FIELD_WGSL } from '../../../grass/grassField.wgsl.js';

export const TERRAIN_PASS_FLOATS = 72;
/** The ground's daylight, in the shader's floats h, h2, h3 (the grass blades far off take it too: grassWgsl.js). Needs step3. */
export const GROUND_LIGHT_WGSL = /* wgsl */`
// Daylight on the ground (terrainChunkFragmentShaderBuilder.js terrainLight).
fn lightAt(n: h3, shape: h3, up: h3, sunDir: h3, sun: h3, ambient: h3, open: h, leaf: h, land: h2) -> h3 {
    let sunUp = dot(up, sunDir);
    let day = step3(-0.10, 0.20, sunUp);
    let facing = dot(n, sunDir);
    var direct = max(facing, 0.0) * saturate(facing + 2.0 * open - 1.0);
    direct = mix(direct, max((facing + 0.35) / 1.35, 0.0) * mix(h(0.75), 1.0, open), 0.6 * leaf);
    direct *= step3(-0.06, 0.18, dot(shape, sunDir)) * land.x;
    let skyTint = ambient / max(dot(ambient, h3(0.333)), 1.0e-4);
    let overhead = 0.5 + 0.5 * dot(n, up);
    let sky = dot(sun, h3(0.333)) * 0.34 * day * mix(h3(1.0), skyTint, 0.8);
    let covered = 1.0 - land.y;
    let bounce = sun * max(sunUp, 0.0) * h3(0.115, 0.105, 0.070) * mix(h(0.55), 1.0, land.x) * (covered + (1.0 - overhead) * 0.8);
    let hollow = mix(open, 1.0, 0.45);
    let light = sun * direct + (ambient + sky * overhead * land.y + bounce) * hollow;
    return max(light, h3(mix(h(0.30), 0.06, day) * mix(1.0, hollow, day)));
}
`;
/**
 * The grass canopy past the blades (GrassPass.js): how deep a sight line sees into it (blade area met per unit of
 * grass share, Beer-Lambert), and its brightness against the ground's grass colour. Fitted to the blades so that the
 * ground they hand over to looks as they do (tools/perf/grass/).
 */
export const GRASS_CANOPY = Object.freeze({
    // Optical depth of the canopy straight down where it is all grass; the blades' ramp (1 - ramp (1 - t)); the blades'
    // albedo against the ground's grass mean (which holds their shade and soil); the ground under standing blades.
    depth: 2.0, ramp: 0.78, gain: 1.5, lower: 1.0,
    // Light through the blades: from behind (by the facing), toward the sun, its tint, and its strength.
    back: 0.55, toward: 0.45, tint: [1.1, 1.2, 0.8], glow: 0.6,
});

export const FRAME_WGSL = /* wgsl */`
struct Frame {
    view: mat4x4<f32>,
    projection: mat4x4<f32>,
    planetOrigin: vec3<f32>, planetRadius: f32,
    camera: vec3<f32>, heightScale: f32,
    sunDir: vec3<f32>, wetness: f32,
    sun: vec3<f32>, fadeStart: f32,
    ambient: vec3<f32>, fadeEnd: f32,
    fogColor: vec3<f32>, normalStart: f32,
    normalEnd: f32, useAtlasMode: f32, grassReach: f32, time: f32,   // time: seconds, wrapped (a mire's ripples)
    // The camera's position less its float (camera): what a float some 131 km from the centre cannot hold (vertex).
    cameraLow: vec3<f32>, pad2: f32,
    moonDir: vec3<f32>, moonIntensity: f32,
    moonColor: vec3<f32>, moonPad: f32,
};
`;

// The vertex index is the vertex: a grid of SEGMENTS cells, row by row.
export function buildTerrainPassVertexWGSL({ segments }) {
    return /* wgsl */`${FRAME_WGSL}${AIR_FRAME_WGSL}${getAerialPerspectiveWGSL()}
struct ChunkInstance {
    position: vec3<f32>, face: u32,
    chunkLocation: vec2<f32>, chunkSizeUV: f32, pad: f32,
    uvOffset: vec2<f32>, uvScale: f32, lod: u32,
    neighborLODs: vec2<u32>, layer: u32, edgeMask: u32,
};
struct Out {
    @builtin(position) @invariant clip: vec4<f32>,
    @location(0) ground: vec3<f32>,  // metres along the cube face, wrapped, and the height
    @location(1) rel: vec3<f32>,     // from the camera
    @location(2) uv: vec4<f32>,      // in the tile of the shape, in the tile of the material
    @location(3) up: vec3<f32>,
    @location(4) land: vec2<f32>,
    @location(5) ud: vec3<f32>,      // how the ground's coordinate runs over the world
    @location(6) vd: vec3<f32>,
    @location(7) @interpolate(flat) face: vec2<f32>, // from the wrapped coordinate to the whole face's
    @location(8) @interpolate(flat) tile: u32,       // layer, layer of the material, 1 without material
    @location(9) sunlight: vec3<f32>, // on the air before it
};
@group(0) @binding(0) var<uniform> uniforms: Frame;
@group(1) @binding(0) var heightTexture: texture_2d_array<f32>;
@group(3) @binding(0) var<storage, read> chunks: array<ChunkInstance>;
@group(3) @binding(1) var<storage, read> edgeStitch: array<vec4<u32>>;
@group(3) @binding(2) var<storage, read> drawn: array<u32>;
@group(3) @binding(5) var landSampler: sampler;
@group(3) @binding(6) var<uniform> air: AirFrame;
@group(3) @binding(7) var transmittanceLUT: texture_2d<f32>;
${AIR_SUN_WGSL}${buildTerrainLightWGSL(3, 3, 4)}
fn loadHeightTex(coord: vec2<i32>, layer: i32) -> f32 { return textureLoad(heightTexture, coord, layer, 0).r; }
${CUBE_POINT_WGSL}
${SAMPLE_HEIGHT_WGSL}
${buildEdgeStitchWGSL(segments)}
// Where a vertex of a drawn tile lands (vertex: its index in the grid; instanceIdx: the tile's instance). Shared with
// the carved features' inserts (core/world/carve), whose rims are the terrain's own vertices: the same inputs through
// the same code give the same point.
struct TerrainPlaced {
    uv: vec2<f32>, height: f32, faceUV: vec2<f32>, cubePoint: vec3<f32>, sphereDir: vec3<f32>,
    worldPosition: vec3<f32>, fromCamera: vec3<f32>, clip: vec4<f32>,
};
fn terrainVertexPlace(vertex: u32, instanceIdx: u32) -> TerrainPlaced {
    let chunk = chunks[instanceIdx];
    let face = i32(chunk.face);
    let layer = i32(chunk.layer);
    var uv = vec2<f32>(f32(vertex % ${segments + 1}u), f32(vertex / ${segments + 1}u)) / ${segments}.0;
    let edge = any(uv == vec2<f32>(0.0)) || any(uv == vec2<f32>(1.0));
    if (edge) { uv = snapToStitchedVertex(uv, instanceIdx); }
    let heightMultiplier = max(uniforms.heightScale, 0.0001);
    var height = sampleHeightChunkLocal(uv, chunk.uvOffset, chunk.uvScale, layer);
    let faceUV = chunk.chunkLocation + uv * chunk.chunkSizeUV;
    let cubePoint = getCubePoint(face, faceUV);
    var sphereDir = normalize(cubePoint);
    var worldPosition = uniforms.planetOrigin + sphereDir * (uniforms.planetRadius + (height * heightMultiplier));
    if (edge) {
        let sewn = stitchEdgeVertex(uv, instanceIdx, face, chunk.chunkLocation, chunk.chunkSizeUV, heightMultiplier);
        if (sewn.applied) {
            height = sewn.height;
            worldPosition = sewn.worldPosition;
            sphereDir = normalize(worldPosition - uniforms.planetOrigin);
        }
    }
    var p: TerrainPlaced;
    p.uv = uv; p.height = height; p.faceUV = faceUV; p.cubePoint = cubePoint; p.sphereDir = sphereDir; p.worldPosition = worldPosition;
    // From the camera, exactly: the point less the camera's float (both floats this far out, so the difference is
    // exact), less the rest of the camera's position; then the view's turn alone. Through the whole view matrix (its
    // translation a float of the camera's ~131 km from the centre) the land moved in steps of up to 8 mm as the camera
    // moved, irregular from frame to frame, while the blades on it (GrassPass.js, from the camera) moved smoothly.
    p.fromCamera = (worldPosition - uniforms.camera) - uniforms.cameraLow;
    let viewPos = vec4<f32>(mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz) * p.fromCamera, 1.0);
    p.clip = uniforms.projection * viewPos;
    return p;
}

@vertex
fn main(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> Out {
    let instanceIdx = drawn[instance];
    return terrainVertexShade(terrainVertexPlace(vertex, instanceIdx), instanceIdx);
}

// What the fragment stage needs of a placed vertex of a tile (instanceIdx). Shared with the carved features' inserts,
// whose still-original ground is shaded as the terrain (core/world/carve/insertDraw.wgsl.js).
fn terrainVertexShade(placed: TerrainPlaced, instanceIdx: u32) -> Out {
    let chunk = chunks[instanceIdx];
    let face = i32(chunk.face);
    let uv = placed.uv;
    let height = placed.height;
    let faceUV = placed.faceUV;
    let cubePoint = placed.cubePoint;
    let sphereDir = placed.sphereDir;
    let worldPosition = placed.worldPosition;
    let heightMultiplier = max(uniforms.heightScale, 0.0001);
    var out: Out;
    let fromCamera = placed.fromCamera;
    out.clip = placed.clip;
    let faceSize = uniforms.planetRadius * 2.0;
    let wrapped = fract(chunk.chunkLocation / ${GROUND_WRAP_SHARE}) * (faceSize * ${GROUND_WRAP_SHARE});
    out.ground = vec3<f32>(wrapped + uv * chunk.chunkSizeUV * faceSize, height * heightMultiplier);
    out.face = chunk.chunkLocation * faceSize - wrapped;
    out.rel = fromCamera;
    out.up = sphereDir;
    out.sunlight = sunOnPath(worldPosition - uniforms.planetOrigin, uniforms.camera - uniforms.planetOrigin, uniforms.sunDir);
    out.land = landLightAt(worldPosition - uniforms.planetOrigin, landSampler);
    // On the cube's face the point is its axis + s u + t v: along u it moves by l (u - l s axis).
    let l = 1.0 / length(cubePoint);
    let st = faceUV * 2.0 - 1.0;
    let axis = getCubePoint(face, vec2<f32>(0.5, 0.5));
    let u = getCubePoint(face, vec2<f32>(1.0, 0.5)) - axis;
    let v = getCubePoint(face, vec2<f32>(0.5, 1.0)) - axis;
    let grow = 1.0 / l;
    out.ud = grow * (u - sphereDir * (dot(sphereDir, u)));
    out.vd = grow * (v - sphereDir * (dot(sphereDir, v)));
    // Texel centres of the tile's edges lie on its edges.
    let size = vec2<f32>(textureDimensions(heightTexture));
    let packed = chunk.neighborLODs.y;
    var material = vec3<f32>(chunk.uvOffset, chunk.uvScale);
    var materialLayer = chunk.layer;
    if ((packed & 16u) == 0u) {
        let levels = (packed >> 20u) & 31u;
        let span = 1u << levels;
        let tile = vec2<u32>(round(chunk.chunkLocation / max(chunk.chunkSizeUV, 1.0e-9)));
        material = vec3<f32>(vec2<f32>(tile & vec2<u32>(span - 1u)) / f32(span), 1.0 / f32(span));
        materialLayer = (packed >> 8u) & 0xFFFu;
    }
    let inner = size - vec2<f32>(1.0);
    out.uv = vec4<f32>(((chunk.uvOffset + uv * chunk.uvScale) * inner + 0.5) / size, ((material.xy + uv * material.z) * inner + 0.5) / size);
    // Bits: layer, material layer, far tier, the cube face (the grass field's hashes: grassField.wgsl.js).
    out.tile = (chunk.layer & 0xFFFu) | (materialLayer << 12u) | (((packed >> 4u) & 1u) << 24u) | ((u32(face) & 7u) << 25u);
    return out;
}
`;
}

// Whole repeats per wrap along and across, so that the pattern also wraps when turned (groundSurface.wgsl.js).
export function lattices(faceSizeMeters) {
    const wrap = faceSizeMeters * GROUND_WRAP_SHARE;
    const lattice = (period, degrees) => {
        const n = wrap / period, a = degrees * Math.PI / 180;
        return [Math.round(n * Math.cos(a)), Math.round(n * Math.sin(a))];
    };
    // Rounded as groundSurface.wgsl.js prints them: over the planet a last digit moves the patterns by metres.
    const turned = (period, degrees) => [Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180)].map(x => Number((x * wrap / period).toFixed(5)));
    const turns = [11, 37, 23, 68, 52, 0, 17, 74, 31, 58, 42, 65, 29, 47, 61, 13, 79];
    const [mosaic, cliff, fields] = GROUND_WIDE;
    const unit = n => n.map(x => x / Math.hypot(...n));
    return {
        over: n => n.map(x => x / wrap), unit,
        near: GROUND_LAYERS.map((l, i) => lattice(l.periodM, turns[i])),
        far: GROUND_LAYERS.map((l, i) => lattice(l.periodM * 4.7, turns[i] + 33)),
        mosaic: lattice(mosaic.periodM, 20),
        fields: [turned(fields.periodM, -35), turned(fields.periodM * 5.3, 12)],
        cliff: [lattice(cliff.periodM, 0), ...[4.6, 21, 97].map((k, i) => turned(cliff.periodM * k, [7, -5, 4][i]))],
    };
}

// The landscape's rules in the shader's own floats: they read 8-bit climate, and their widths are tenths.
const halfCover = code => code.replace(/vec3<f32>/g, 'h3').replace(/\bf32\b/g, 'h');

const number = (x) => { const s = Number(x).toPrecision(9); return /[.e]/.test(s) ? s : `${s}.0`; };
const vector = (values, type = 'f32') => `vec${values.length}<${type}>(${values.map(number).join(', ')})`;
const table = (name, type, rows) => `const ${name} = array<${type}, ${rows.length}>(${rows.join(', ')});`;

/**
 * fine: the close surfaces (within fineEndMeters). live: tiles made of the splat's families; else all far tier.
 * far: the far tier's share of live tiles. water: lakes, rivers and the sea where the near meshes do not draw them.
 * half: 16-bit floats where they are enough. exactAir: the air worked out here, not from TerrainAir's tables.
 * biome: the landscape's rules (biomeLandscapeConfig.js): what the ground is made of follows the tile's climate, not the
 * splat's families (groundSurface.wgsl.js biomeLandscape).
 * floors: with biome and ecology, the forest floor under each stand's canopy (forestFloorSurfaces): the shares of moss,
 * litter and lichen; litter takes what they leave, and a stand not listed is all litter.
 */
export function buildTerrainPassFragmentWGSL({ faceSizeMeters, fine = true, live = true, far = true, water = false, rain = false, half = true, exactAir = false, fineEndMeters = 150, deepEndMeters = 16, biome = null, grain = null, grassLook = true, portraits = null, slices = null, ecology = false, floors = [], floorPatches = false, forestShadow = false, forestSeed = 0, standColors = [] }) {
    const L = lattices(faceSizeMeters);
    const W = GROUND_WIDE_LAYERS;
    const deep = fine && deepEndMeters > 0;
    const close = live && fine;
    const farTier = far || !live;
    // Glacier ice has its own close surface on every tile of families.
    const fineSurfaces = close || (!!biome && live);
    const mean = name => `h3(${GROUND_LAYERS.find(l => l.name === name).mean.map(number).join(', ')})`;
    const layerOf = name => GROUND_LAYERS.findIndex(l => l.name === name);
    // The weights of the close surfaces, with their layers.
    const weights = [['wGrass', 'grass'], ['wDry', 'dryGrass'], ['wForest', 'forest'], ['wDirt', 'dirt'], ['wGravel', 'gravel'], ['wRock', 'rock'], ['wSand', 'sand'], ['wSnow', 'snow'], ['wMud', 'mud'],
        ...(biome ? [['wTundra', 'tundra'], ['wMarsh', 'marsh'], ['wMoss', 'moss'], ['wLichen', 'lichen'], ['wLeafLitter', 'leafLitter'],
            ['wSphagnum', 'sphagnum'], ['wPavement', 'desertPavement']] : [])].map(([w, name]) => [w, layerOf(name)]);
    // The floor under a forest's canopy (core/world/ecology): only where the landscape's rules draw the ground.
    // floors null: none of a stand's floor terms (for measuring their cost).
    const forestFloor = !!(biome && ecology && floors);
    return /* wgsl */`${half ? 'enable f16;' : ''}
alias h = ${half ? 'f16' : 'f32'}; alias h2 = vec2<h>; alias h3 = vec3<h>; alias h4 = vec4<h>;
${FRAME_WGSL}${AIR_FRAME_WGSL}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(1) @binding(0) var heightTexture: texture_2d_array<f32>;
@group(1) @binding(1) var tileNormals: texture_2d_array<f32>;
@group(1) @binding(2) var tileFamilies: texture_2d_array<f32>;
@group(1) @binding(3) var tileBeds: texture_2d_array<f32>;
@group(1) @binding(4) var tileColors: texture_2d_array<f32>;
@group(1) @binding(5) var groundAlbedo: texture_2d_array<f32>;
@group(1) @binding(6) var groundSurface: texture_2d_array<f32>;
@group(1) @binding(7) var groundSampler: sampler;
@group(1) @binding(8) var wideSampler: sampler;
@group(1) @binding(9) var clampSampler: sampler;
@group(1) @binding(10) var airTable: texture_2d_array<f32>;
@group(1) @binding(11) var<uniform> air: AirFrame;
@group(1) @binding(12) var transmittanceLUT: texture_2d<f32>;
${biome ? '@group(1) @binding(13) var climateMap: texture_2d_array<f32>;' : ''}
${grain !== null ? `@group(1) @binding(${grain}) var grassGrain: texture_2d<f32>;
${GRAIN_LATTICES.map((n, i) => `const GRAIN${i} = ${vector(L.over(n))};`).join('\n')}` : ''}
${slices !== null ? `@group(1) @binding(${slices}) var grassSlices: texture_2d_array<f32>;` : ''}
${ecology ? buildEcologyReadWGSL({ a: [3, 8], b: [3, 9], layers: [3, 10], nearShadowCode: forestShadow ? buildForestShadowWGSL({frame:[3,11],map:[3,12],sampler:[3,13]}) : null }) : ''}
${ecology ? buildForestPatchWGSL(forestSeed, standColors) + FOREST_CANOPY_WGSL : ''}
${forestFloor ? `// The forest floor under a stand's canopy (ecology.json ground types the terrain draws): moss, litter, lichen.
// Shares of the floor layers (forestFloor.js FLOOR_LAYERS: moss, needle litter, lichen, leaf litter, sphagnum, sand,
// desert pavement, gravel).
fn floorSurfaceOf(stand: u32) -> array<f32, ${FLOOR_LAYERS.length}> {
    switch (stand) {
        ${floors.map(f => `case ${f.stand >>> 0}u: { return array<f32, ${FLOOR_LAYERS.length}>(${FLOOR_LAYERS.map(l => number(f.shares?.[l] ?? 0)).join(', ')}); }`).join('\n        ')}
        default: { return array<f32, ${FLOOR_LAYERS.length}>(${FLOOR_LAYERS.map(() => '0.0').join(', ')}); }
    }
}
${FLOOR_OPEN_WGSL}
// An open community's word (no trees: a heath, a mire, a desert's scrub; floorLayers.js floorOpenWord), or 0 for a stand
// of trees.
fn floorOpenOf(stand: u32) -> u32 {
    switch (stand) {
        ${floors.filter(f => f.open).map(f => `case ${f.stand >>> 0}u: { return ${floorOpenWord({ cover: f.open - 1, minShare: f.from })}u; }`).join('\n        ')}
        default: { return 0u; }
    }
}
// The share of its ground under open water (a mire's pools: ground type "pool"; floorLayers.js floorPool).
fn floorPoolOf(stand: u32) -> f32 {
    switch (stand) {
        ${floors.filter(f => f.pool > 0).map(f => `case ${f.stand >>> 0}u: { return ${number(f.pool)}; }`).join('\n        ')}
        default: { return 0.0; }
    }
}
${floorPoolWGSL('fpNoise3')}
// Its floor plants from above (the grass system draws them near): their colour on the whole, and their cover.
fn floorPlantsOf(stand: u32) -> vec4<f32> {
    switch (stand) {
        ${floors.filter(f => f.plants?.cover > 0).map(f => `case ${f.stand >>> 0}u: { return vec4<f32>(${[...f.plants.colour, f.plants.cover].map(number).join(', ')}); }`).join('\n        ')}
        default: { return vec4<f32>(0.0); }
    }
}` : ''}
${portraits !== null ? `@group(1) @binding(${portraits}) var grassPortraits: texture_2d_array<f32>;
const GRAIN0_TURN: f32 = ${number(Math.atan2(GRAIN_LATTICES[0][1], GRAIN_LATTICES[0][0]))};
${GRASS_PORTRAIT_WGSL}` : ''}
${exactAir ? getAerialPerspectiveWGSL() : AIR_READ_WGSL}
${GROUND_SINE_WGSL}
${grassLook ? GRASS_CANOPY_WGSL : ''}
${grassLook ? GRASS_FIELD_WGSL : ''}
${grassLook && grain !== null && slices !== null ? grassMediumWGSL() : ''}
${water ? createWaterWgsl({ group: 2, riverField: true }) : ''}
${biome ? `${halfCover(biomeCoverWGSL(biome))}
${halfCover(GRASS_HUE_WGSL)}
const G_ICE: i32 = ${layerOf('ice')};` : ''}
const G_ROCK: i32 = ${layerOf('rock')};
${table('NEAR', 'vec4<f32>', L.near.map((n, i) => vector([...L.over(n), GROUND_LAYERS[i].slope / Math.hypot(...L.over(n)), deep ? GROUND_LAYERS[i].deepM ?? 0 : 0])))}
${table('NEAR_WIDE', 'vec2<f32>', L.far.map(n => vector(L.over(n))))}
${table('MEAN', 'vec3<f32>', GROUND_LAYERS.map(l => vector(l.mean)))}
${table('CLIFF', 'vec4<f32>', L.cliff.map(n => vector([...L.over(n), ...L.unit(n).map(x => x * GROUND_WIDE[1].slope)])))}
const MOSAIC = ${vector(L.over(L.mosaic))};
const MOSAIC_TURN = ${vector(L.unit(L.mosaic).map(x => x * GROUND_WIDE[0].slope))};
const FIELDS = ${vector(L.over(L.fields[0]))};
const FIELDS_WIDE = ${vector(L.over(L.fields[1]))};

struct In {
    @builtin(position) @invariant pos: vec4<f32>,
    @location(0) ground: vec3<f32>,
    @location(1) rel: vec3<f32>,
    @location(2) uv: vec4<f32>,
    @location(3) up: vec3<f32>,
    @location(4) land: vec2<f32>,
    @location(5) ud: vec3<f32>,
    @location(6) vd: vec3<f32>,
    @location(7) @interpolate(flat) face: vec2<f32>,
    @location(8) @interpolate(flat) tile: u32,
    @location(9) sunlight: vec3<f32>,
};

fn turnedUv(n: vec2<f32>, p: vec2<f32>) -> vec2<f32> { return vec2<f32>(dot(n, p), n.x * p.y - n.y * p.x); }
fn turnedSlope(n: h2, s: h2) -> h2 { return s.x * n + s.y * h2(-n.y, n.x); }
fn step3(a: h, b: h, x: h) -> h { let t = saturate((x - a) / (b - a)); return t * t * (3.0 - 2.0 * t); }

// How a pattern lies at a lattice coordinate: which variant, and 1 or -1 for turned around (groundSurface.wgsl.js groundLie).
fn lieOf(uv: vec2<f32>, variants: f32) -> vec2<f32> {
    var p = fract(floor(uv).xyx * 0.1031);
    p += dot(p, p.yzx + 33.33);
    let k = fract((p.x + p.y) * p.z) * variants;
    return vec2<f32>(floor(k), select(-1.0, 1.0, fract(k) < 0.5));
}

// The ground's broad patterns at a point of one cube face's coordinate: the fields (x lush, y bare, z lively, w dry)
// and the mosaic's masks. q: metres along the face (faceUV x 2 R); wrapped: the same less whole wraps of the mosaic;
// gx, gy: q's screen gradients.
struct GroundPat { a: vec4<f32>, broad: vec4<f32>, wideBend: vec2<f32> };
fn groundPatternsIn(q: vec2<f32>, wrapped: vec2<f32>, gx: vec2<f32>, gy: vec2<f32>, distance: f32) -> GroundPat {
    let fa = textureSampleGrad(groundSurface, wideSampler, turnedUv(FIELDS, q), ${W.fields}, turnedUv(FIELDS, gx), turnedUv(FIELDS, gy));
    let fb = textureSampleGrad(groundSurface, wideSampler, turnedUv(FIELDS_WIDE, q), ${W.fields}, turnedUv(FIELDS_WIDE, gx), turnedUv(FIELDS_WIDE, gy));
    var r: GroundPat;
    r.broad = saturate(fa + 0.7 * (fb - 0.5));
    // The bends are lengths: in half floats they would step.
    r.wideBend = (fb.xw - 0.5) * 160.0;
    r.a = vec4<f32>(0.5);
    if (distance < 9000.0) {
        let lie = lieOf(turnedUv(MOSAIC, q + r.wideBend), ${GROUND_WIDE[0].variants}.0);
        // Nearby a little sharper than the footprint: seen flat along the ground the pattern would blur away.
        let sharp = mix(0.65, 1.0, smoothstep(800.0, 2000.0, distance));
        let m = textureSampleGrad(groundSurface, wideSampler, turnedUv(MOSAIC, wrapped + r.wideBend) * lie.y, ${W.masks} + i32(lie.x),
            turnedUv(MOSAIC, gx) * sharp, turnedUv(MOSAIC, gy) * sharp);
        r.a = mix(m, r.a, smoothstep(5000.0, 9000.0, distance));
    }
    return r;
}

// A cube face's axis, u and v (getCubePoint: axis + (2 u - 1) U + (2 v - 1) V).
fn cubeFrameOf(face: u32) -> mat3x3<f32> {
    switch (face) {
        case 0u: { return mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, -1.0), vec3<f32>(0.0, 1.0, 0.0)); }
        case 1u: { return mat3x3<f32>(vec3<f32>(-1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 1.0, 0.0)); }
        case 2u: { return mat3x3<f32>(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, -1.0)); }
        case 3u: { return mat3x3<f32>(vec3<f32>(0.0, -1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0)); }
        case 4u: { return mat3x3<f32>(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0)); }
        default: { return mat3x3<f32>(vec3<f32>(0.0, 0.0, -1.0), vec3<f32>(-1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0)); }
    }
}

// How far (m) the cross-fade between two faces' patterns reaches from their edge, on each side.
const GROUND_SEAM_M: f32 = 400.0;

// The ground's broad patterns at a point drawn on face 'own': they lie in each face's own coordinate, so at a face edge
// they would jump (and with them the dry grass, peat and mires they set, in a straight line along the edge). Within
// GROUND_SEAM_M of an edge they are drawn in the next face's coordinate too, and cross-faded: on both sides of the edge
// the mix there is the same. d: the point's unit direction; wx, wy: its screen gradients in the world (m). wideBend: the
// own face's, for the finer patterns drawn in its coordinate.
fn groundPatterns(own: u32, q: vec2<f32>, wrapped: vec2<f32>, gx: vec2<f32>, gy: vec2<f32>, d: vec3<f32>,
                  wx: vec3<f32>, wy: vec3<f32>, distance: f32) -> GroundPat {
    var r = groundPatternsIn(q, wrapped, gx, gy, distance);
    let R = frame.planetRadius;
    let wrap = 2.0 * R * ${GROUND_WRAP_SHARE};
    var a = r.a;
    var broad = r.broad;
    var total = 1.0;
    // The other faces of d's octant: the only ones whose edges can be near.
    let octant = array<u32, 3>(select(1u, 0u, d.x > 0.0), select(3u, 2u, d.y > 0.0), select(5u, 4u, d.z > 0.0));
    for (var i = 0; i < 3; i++) {
        let f = octant[i];
        if (f == own) { continue; }
        let F = cubeFrameOf(f);
        let m = dot(d, F[0]);
        if (m < 0.3) { continue; }
        let s = vec2<f32>(dot(d, F[1]), dot(d, F[2])) / m;
        // Outside the face by this much of its gnomonic coordinate: about R / 2 metres a unit at an edge.
        let away = max(max(abs(s.x), abs(s.y)) - 1.0, 0.0) * 0.5 * R;
        let w = 1.0 - smoothstep(0.0, GROUND_SEAM_M, away);
        if (w <= 0.0) { continue; }
        let qf = (s + 1.0) * R;
        // q's gradient on this face: dq/dp = (U m - s_u axis) / m^2 (and V), along the ground.
        let ju = (F[1] - s.x * F[0]) / m;
        let jv = (F[2] - s.y * F[0]) / m;
        let pf = groundPatternsIn(qf, qf - floor(qf / wrap) * wrap, vec2<f32>(dot(ju, wx), dot(jv, wx)),
            vec2<f32>(dot(ju, wy), dot(jv, wy)), distance);
        a += w * pf.a;
        broad += w * pf.broad;
        total += w;
    }
    r.a = a / total;
    r.broad = broad / total;
    return r;
}

// The side a steep place faces most: what rock and cliffs are drawn from. x, y: along the ground's coordinate; else from above.
struct Side { p: vec2<f32>, q: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>, ax: h3, ay: h3, seed: f32 };

struct Cliff { gradient: h3, open: h, tint: h };
fn cliffAt(side: Side, distance: f32) -> Cliff {
    let k = clamp(log2(max(distance, 1.0)) * ${number(1 / Math.log2(4.6))} - ${number(Math.log2(110) / Math.log2(4.6))}, 0.0, 3.0);
    let i = i32(k);
    let blend = step3(0.78, 1.0, h(fract(k)));
    let n = CLIFF[i];
    let cell = turnedUv(n.xy, side.q);
    let lie = lieOf(cell + side.seed, ${GROUND_WIDE[1].variants}.0);
    // Softer than the footprint: sharper, a far cliff flickers as one moves.
    var s = h4(textureSampleGrad(groundSurface, wideSampler, select(cell, turnedUv(n.xy, side.p), i == 0) * lie.y, ${W.cliff} + i32(lie.x),
        turnedUv(n.xy, side.dx) * 1.4, turnedUv(n.xy, side.dy) * 1.4));
    var slope = turnedSlope(h2(n.zw), (s.xy * 2.0 - 1.0) * h(lie.y));
    if (blend > 0.0) {
        let m = CLIFF[min(i + 1, 3)];
        let cell2 = turnedUv(m.xy, side.q);
        let lie2 = lieOf(cell2 + side.seed, ${GROUND_WIDE[1].variants}.0);
        let t = h4(textureSampleGrad(groundSurface, wideSampler, cell2 * lie2.y, ${W.cliff} + i32(lie2.x), turnedUv(m.xy, side.dx) * 1.4, turnedUv(m.xy, side.dy) * 1.4));
        slope = mix(slope, turnedSlope(h2(m.zw), (t.xy * 2.0 - 1.0) * h(lie2.y)), blend);
        s = mix(s, t, blend);
    }
    return Cliff(slope.x * side.ax + slope.y * side.ay, s.z, s.w);
}

${fineSurfaces ? `
struct Fine { albedo: h3, height: h, gradient: h3, rough: h, open: h };
fn fineAt(layer: i32, p: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>, ax: h3, ay: h3) -> Fine {
    let n = NEAR[layer];
    let uv = turnedUv(n.xy, p);
    // A little softer than the footprint: nothing but the mips keeps it still in motion.
    let gx = turnedUv(n.xy, dx) * 1.15;
    let gy = turnedUv(n.xy, dy) * 1.15;
    let c = h4(textureSampleGrad(groundAlbedo, groundSampler, uv, layer, gx, gy));
    let s = h4(textureSampleGrad(groundSurface, groundSampler, uv, layer, gx, gy));
    let slope = turnedSlope(h2(n.xy * n.z), s.xy * 2.0 - 1.0);
    return Fine(c.rgb, c.a, slope.x * ax + slope.y * ay, s.z, s.w);
}
` : ''}

${GROUND_LIGHT_WGSL}
@fragment
fn main(in: In) -> @location(0) vec4<f32> {
    let layer = i32(in.tile & 4095u);
    // Where in its tile (0..1, edge to edge) the point lies: in.uv's texel centres of the edges lie on the edges, the
    // ecology field's texels on its grid points (ecologyTexelPoint); the grass and the props read the field at this
    // place too (groundInTile).
    let heightSize = vec2<f32>(textureDimensions(heightTexture));
    let tileLocal = (in.uv.xy * heightSize - 0.5) / (heightSize - 1.0);
    let distance = length(in.rel);
    let up32 = normalize(in.up);
    let up = h3(up32);
    let ud = h3(in.ud);
    let vd = h3(in.vd);
    let dx = dpdx(in.ground);
    let dy = dpdy(in.ground);
    // The same in the world, for patterns drawn in another cube face's coordinate (groundPatterns).
    let dwx = dpdx(in.rel);
    let dwy = dpdy(in.rel);
    let toEye = h3(-in.rel / max(distance, 0.01));
    ${ecology ? `
    // The forest over this ground (core/world/ecology): its shade on the land's light (none until a forest is made, or
    // the mock forest), and the field's debug views.
    let eco = ecologyAtLayer(layer, tileLocal);
    if (frame.pad2 > 0.5) { return vec4<f32>(ecologyDebugColour(eco, u32(frame.pad2 + 0.5)), 1.0); }
    // The sun under the canopy: where the forest's cascades hold every tree (nearShadowCoverage), its own shadows with
    // their sun flecks; elsewhere flecks of the canopy (canopyDapple). The sky by its cover. Past the individual crowns
    // (about a kilometre), the canopy only inside the patches the forest's mesh and baked canopy draw (forestPatchRank):
    // the field's area-average cover would shade the open gaps between them too.
    var ecoLocal = eco;
    if (eco.status != ECO_UNKNOWN && eco.cover > 0.001) {
        let fpx = distance * 0.0018 / max(dot(vec3<f32>(toEye), up32), 0.05);
        let rk = forestPatchRank(up32 * frame.planetRadius, fpx);
        let sf = clamp(fpx / 1500.0, 0.03, 0.25);
        let inPatch = smoothstep(rk - sf, rk + sf, fpExtent(eco.cover, up32 * frame.planetRadius, fpx) * 1.08);
        ecoLocal.cover = mix(eco.cover, eco.cover * inPatch, smoothstep(900.0, 1800.0, distance));
    }
    let sunUpEco = dot(up32, frame.sunDir);
    let footprint = max(length(dpdx(in.rel)), length(dpdy(in.rel)));
    let dapple = canopyDappleBlur(canopyGap(ecoLocal), canopyCrownTransmission(ecoLocal, sunUpEco), up32, frame.planetRadius, frame.sunDir, footprint);
    let canopyLand = vec2<f32>(mix(dapple, nearShadowAt(in.rel), nearShadowCoverage(in.rel)), canopyLight(ecoLocal, sunUpEco, 0.0).y);` : `
    let canopyLand = vec2<f32>(1.0);`}

    // The tile's normal, about the planet's: its tangent lies level, across the planet's axis.
    let tileNormalSample = textureSampleLevel(tileNormals, clampSampler, in.uv.xy, layer, 0.0);
    let e = tileNormalSample.rg * 2.0 - 1.0;
    var tx = vec3<f32>(-up32.z, 0.0, up32.x);
    if (abs(up32.y) > 0.99) { tx = vec3<f32>(0.0, up32.z, -up32.y); }
    tx = normalize(tx);
    let tileNormal32 = normalize(e.x * tx + e.y * cross(up32, tx) + (1.0 - abs(e.x) - abs(e.y)) * up32);
    let tileNormal = h3(tileNormal32);

    var albedo = ${mean('mud')};
    var gradient = h3(0.0);
    var open: h = 1.0;
    var leaf: h = 0.0;
    var rough: h = 0.8;
    var wet: h = 0.35;
    var pool: h = 0.0;
    // The hue of the grass by climate, on the grass share (grassWgsl.js grassHue; the blades take it alike).
    var grassTint = h3(1.0);
    // A mire's open water here (floorPool: water, its wet shore), from the stand's floor.
    var marshWater: h = 0.0;
    var marshShore: h = 0.0;
    // The grass blades' own colour here (grassWgsl.js), for the canopy past them.
    var canopyAlbedo = ${mean('grass')};
    ${live && farTier ? 'let share = select(h(smoothstep(frame.fadeStart, frame.fadeEnd, distance)), 0.0, frame.fadeEnd <= frame.fadeStart);\n    let farShare = select(share, 1.0, ((in.tile >> 24u) & 1u) != 0u);' : `let farShare: h = ${live ? '0.0' : '1.0'};`}
    ${live && water ? `// Nothing of the sea's bed is seen through this much water.
    if (!(waterParams.enabled != 0u && waterParams.sea.y > 0.5 && in.ground.z < waterParams.sea.x - 60.0))` : ''} {
        // The ground's own slope, for what it is made of (the normal texture's alpha, tileNormalBand.js): the light's
        // normal fades to the smooth base heights near the tile's edges, flatter than the ground there, and marsh,
        // grass and pools would line every tile's edge.
        let groundSine = groundSineOf(tileNormalSample);
        let groundLevel = sqrt(max(1.0 - groundSine * groundSine, 0.0));
        let slope = h(1.0 - groundLevel);
        let q = vec3<f32>(in.ground.xy + in.face, in.ground.z);

        // All differences broader than the mosaic's: fields, and the same larger, which also bends the mosaic's cells.
        // x lush, y bare, z lively, w dry. Cross-faded with the next cube face's near its edges (groundPatterns).
        let pat = groundPatterns((in.tile >> 25u) & 7u, q.xy, in.ground.xy, dx.xy, dy.xy, up32, dwx, dwy, distance);
        let broad = pat.broad;
        let b = h4(broad);
        let a = h4(pat.a);
        // The mosaic's cell on this face, for the finer patterns drawn in its coordinate below.
        let wideBend = pat.wideBend;
        let lie = lieOf(turnedUv(MOSAIC, q.xy + wideBend), ${GROUND_WIDE[0].variants}.0);
        let uvA = turnedUv(MOSAIC, in.ground.xy + wideBend) * lie.y;
        // Nearby a little sharper than the footprint: seen flat along the ground the pattern would blur away.
        let sharp = mix(0.65, 1.0, smoothstep(800.0, 2000.0, distance));
        let axA = turnedUv(MOSAIC, dx.xy) * sharp;
        let ayA = turnedUv(MOSAIC, dy.xy) * sharp;
        let edge = 0.6 * (a.x - 0.5) + 0.5 * (b.y - 0.5) + 0.35 * (a.y - 0.5);
        ${biome ? `
        // What covers the ground follows the tile's climate: temperature, humidity, glacier ice, bedrock (biomeLandscape.wgsl.js).
        let climate = textureSampleLevel(climateMap, clampSampler, in.uv.xy, layer, 0.0);
        let level = groundLevel;
        let cover = biomeCover(h(climate.r), h(climate.g), h(sqrt(max(1.0 - level * level, 0.0))), h(in.ground.z), edge, h(groundWetOf(tileNormalSample)));
        let ice = h(${unpackBiomeIceWGSL});
        let lithology = biomeLithology(h(climate.a));
        let mineral = step3(0.30, 0.74, 0.64 * a.x + 0.36 * b.y);
        let grainTone = (lithology.x * h3(0.103, 0.107, 0.111) + lithology.y * h3(0.158, 0.158, 0.156)
            + lithology.z * mix(h3(0.150, 0.123, 0.099), h3(0.204, 0.168, 0.134), mineral)) / h3(MEAN[G_ROCK]);
        let sandTone = mix(h3(0.68, 0.63, 0.53), h3(0.89, 0.82, 0.71), step3(0.24, 0.75, 0.6 * b.y + 0.4 * a.z));
        let tundraTone = mix(h3(0.92, 1.01, 0.91), h3(1.21, 0.82, 0.72), step3(0.34, 0.70, 0.47 * a.x + 0.35 * b.w + 0.18 * (1.0 - h(climate.y))));
        let dryGrass = step3(0.38, 0.73, a.w * 0.45 + b.w * 0.55 + 0.35 * slope + (0.55 - h(climate.y)) * 0.95);
        ${grassLook ? 'grassTint = mix(grassHue(h(climate.r), h(climate.g)), h3(1.0), 0.7 * dryGrass);' : ''}
        let litter = mix(h(0.78), 1.0, step3(0.3, 0.7, a.x * 0.5 + b.x * 0.5));
        let shortGrass = cover.grass + cover.forest * (1.0 - litter);
        let peat = mirePeat(h(groundWetOf(tileNormalSample)), 0.64 * a.y + 0.36 * b.x);
        let marshColor = mix(${mean('marsh')}, ${mean('mud')} * h3(0.66, 0.62, 0.53), peat);
        ${forestFloor ? `
        // A stand's own floor in place of the open ground's soft cover, by its layers' shares (floorSurfaceOf). Under trees
        // it is all floor, needle litter taking the rest, wherever they stand at all (grassWgsl.js floorPresence: an open
        // pine heath's floor is the heath's); an open community (a mire, a desert's scrub) takes as much of its desert's
        // sand and its mire's ground too, as the landscape holds of its cover class, and only its shares of it.
        // The stand of the habitat here, of the field's texels around (ecologyField.wgsl.js ecologyTexelsAt and
        // ecologyStandChoice, as the grass and the props read it): its edge with the next stand a wiggly curve, not the
        // texels' steps.
        let floorTexels = ecologyTexelsAt(layer, tileLocal, up32 * frame.planetRadius, true);
        let floorStand = ecologyStandChoice(floorTexels, up32 * frame.planetRadius, footprint);
        var fk = floorSurfaceOf(floorStand);
        let floorOpen = floorOpenOf(floorStand);
        var fkSum = 0.0;
        for (var i = 0; i < ${FLOOR_LAYERS.length}; i++) { fkSum += fk[i]; }
        if (floorOpen == 0u) {
            fk[1] += max(1.0 - fkSum, 0.0);
            let total = max(fkSum, 1.0);
            for (var i = 0; i < ${FLOOR_LAYERS.length}; i++) { fk[i] /= total; }
            fkSum = 1.0;
        }
        var classShare = 0.0;
        switch (floorOpenClassOf(floorOpen)) {
            case 1u: { classShare = f32(cover.grass); }
            case 3u: { classShare = f32(cover.marsh); }
            case 4u: { classShare = f32(cover.tundra); }
            case 6u: { classShare = f32(cover.sand); }
            default: {}
        }
        let floorShare = select(step3(0.05, 0.3, h(eco.cover)), h(floorFrom(floorOpen, classShare)), floorOpen != 0u);
        let floorTake = floorShare * h(min(fkSum, 1.0));
        let openGround = select(h(0.0), h(1.0), floorOpen != 0u);
        // No mire pools: drawn as open water in the ground's material they stood pasted on the land, blobs with hard
        // edges and a mud strip against the rivers (owner 2026-12-17: removed; to be made again, better, as the
        // terrain's own small basins). marshWater and marshShore stay 0.${floorPatches ? `
        // Its layers in patches by their shares, each by a pattern of its own (the ground's mosaic and fields), not mixed
        // evenly everywhere: so one stands alone over most of the ground, as the landscape's own layers do, and the
        // second fine surface (fineAt) is drawn only where two meet.
        // (The last four take the first four's patterns turned over: moss and sphagnum share a fen, and take turns.)
        // An open community's main layer lies unbroken (a bog's sphagnum carpet), the others in patches over it.
        var fkMain = 0;
        for (var i = 1; i < ${FLOOR_LAYERS.length}; i++) { if (fk[i] > fk[fkMain]) { fkMain = i; } }
        let fkMainShare = fk[fkMain];
        ${FLOOR_LAYERS.map((_, k) => `fk[${k}] *= f32(2.0 * step3(0.35, 0.65, ${k < 4 ? '' : '1.0 - '}(0.6 * a.${'xyzw'[k % 4]} + 0.4 * b.${'xyzw'[(k + 1) % 4]})));`).join('\n        ')}
        if (floorOpen != 0u) { fk[fkMain] = max(fk[fkMain], fkMainShare); }` : ''}` : `
        var fk = array<f32, ${FLOOR_LAYERS.length}>(${FLOOR_LAYERS.map(() => '0.0').join(', ')});
        var fkSum = 0.0;
        let floorShare: h = 0.0;
        let floorTake: h = 0.0;
        let openGround: h = 0.0;`}` : `
        let steep = step3(0.15, 0.31, slope + 0.16 * edge);
        let shed = step3(0.20, 0.40, slope + 0.18 * edge);
        let ledges = step3(0.35, 0.62, 0.55 * a.x + 0.45 * b.x + slope * 1.2);
        let dry = step3(0.39, 0.75, a.w * 0.45 + b.w * 0.55 + 0.35 * slope);
        let bareness = a.y * 0.6 + b.y * 0.4;
        let woods = b.x * 0.5 + a.x * 0.25 + 0.25 * (1.0 - a.w);`}
        let toneBase = (1.0 + 0.34 * (b.x - 0.5) + 0.40 * (a.x - 0.5) + 0.22 * (b.w - 0.5)) * h3(1.0 + 0.16 * (b.w - 0.5), 1.0, 1.0 - 0.18 * (b.w - 0.5));
        ${forestFloor ? `// A bog's mosaic over tens of metres (its sphagnum, an open community's): wetter green hollows, ochre lawns,
        // rust-red fields of hummocks, each fading into the next over most of the noise's range: with edges a sixth of
        // it wide they stood as hard-edged patches (owner 2026-12-18: "mires look like ugly patches").
        let bogShare = openGround * floorShare * h(saturate(fk[4]));
        let bogU = 0.55 * a.z + 0.45 * b.z;
        let bogTone = mix(mix(h3(0.86, 0.95, 0.84), h3(1.08, 1.0, 0.84), step3(0.2, 0.6, bogU)), h3(1.1, 0.9, 0.8), step3(0.45, 0.9, bogU));
        let tone = toneBase * mix(h3(1.0), bogTone, bogShare);` : 'let tone = toneBase;'}
        // As the blades average far off: their straw and bleached tips make a field a little greyer than its green.
        canopyAlbedo = mix(${mean('grass')}, ${mean('dryGrass')} * h3(1.09, 0.97, 0.69), ${biome ? 'dryGrass' : 'dry'}) * grassTint * tone * h3(1.0, 0.96, 1.07);

        var rock: h = 0.0;
        var snow: h = 0.0;
        var farColor = h3(0.0);
        var farRock: h = 0.0;
        ${farTier ? `
        // The far tiers: the fields and the bare rock of the close ground go on in the tile's own colour.
        ${live ? 'if (farShare > 0.0) ' : ''}{${biome ? `
            // Each cover in its mean colour: they share all that is not rock.
            farColor = (shortGrass * mix(${mean('grass')}, ${mean('dryGrass')}, dryGrass) + cover.forest * litter * ${mean('forest')}
                + cover.tundra * ${mean('tundra')} * tundraTone + cover.sand * ${mean('sand')} * sandTone + cover.snow * ${mean('snow')}
                + cover.marsh * marshColor) / max(1.0 - cover.rock, 0.001);
            // The stand's floor in place of the soft cover it takes.
            let softShare = saturate((shortGrass + cover.forest * litter + cover.tundra + openGround * (cover.sand + cover.marsh)) / max(1.0 - cover.rock, 0.001));
            let floorMean = (${FLOOR_LAYERS.map((l, i) => `h(fk[${i}]) * ${mean(l)}`).join(' + ')}) / h(max(fkSum, 0.001));
            farColor = mix(farColor, floorMean, floorTake * softShare);
            farRock = cover.rock;
            rock = farRock * farShare;
            leaf = shortGrass * farShare * (1.0 - floorShare);
            snow = cover.snow * farShare;
        }` : `
            let coarse = h3(textureSampleLevel(tileColors, clampSampler, in.uv.xy, layer, 0.0).rgb);
            let bright = dot(coarse, h3(0.3333));
            let hue = coarse.b / max(coarse.g, 0.001);
            let dim = 1.0 - step3(0.16, 0.24, bright);
            let organic = (1.0 - step3(0.42, 0.58, hue)) * dim;
            let stony = step3(0.80, 0.86, hue) * dim;
            let snowy = step3(0.35, 0.6, bright);
            var field = mix(${mean('grass')}, ${mean('dryGrass')}, dry);
            field = mix(field, ${mean('forest')}, 0.45 * step3(0.60, 0.80, woods));
            field = mix(field, ${mean('dirt')}, step3(0.64, 0.84, bareness + 0.9 * slope));
            farColor = mix(coarse, field, 0.85 * organic);
            farRock = mix(max(steep, stony * ledges), shed, snowy);
            rock = farRock * farShare;
            leaf = 0.85 * organic * (1.0 - steep) * farShare;
            snow = snowy * farShare;
        }`}` : ''}
        ${live ? `
        let near = 1.0 - farShare;
        var relief = h4(0.5, 0.5, 0.9, 0.5);
        var nearRock: h = 0.0;
        var first = 0;
        var second = 0;
        var w1: h = 1.0;
        var w2: h = 0.0;
        var cold: h = 0.0;
        ${farTier ? 'if (farShare < 1.0) ' : ''}{
            let materialLayer = i32((in.tile >> 12u) & 4095u);
            ${biome ? `// Where water runs: the bed's weight, which is never more than the soil's (the old materials read it only where
            // there is soil, which makes no difference worth a texture read).
            let bed = saturate(h(textureSampleLevel(tileBeds, clampSampler, in.uv.zw, materialLayer, 0.0).r));` : `// What the families are here: organic, mineral, soil, cold.
            var families = h4(textureSampleLevel(tileFamilies, clampSampler, in.uv.zw, materialLayer, 0.0));
            let total = families.x + families.y + families.z + families.w;
            families = select(h4(1.0, 0.0, 0.0, 0.0), families / max(total, 0.001), total > 0.001);
            var bed: h = 0.0;
            if (families.z > 0.02) { bed = saturate(h(textureSampleLevel(tileBeds, clampSampler, in.uv.zw, materialLayer, 0.0).r) / families.z); }`}
            if (distance < 1400.0) {
                relief = mix(h4(textureSampleGrad(groundSurface, wideSampler, uvA, ${W.slopes} + i32(lie.x), axA, ayA)), relief, h(smoothstep(900.0, 1400.0, distance)));
            }
            ${biome ? `
            cold = cover.snow;
            let exposed = 1.0 - bed;
            let bare = 0.42 * step3(0.64, 0.85, 0.6 * a.y + 0.4 * b.y + slope);
            let gravel = step3(0.075, 0.25, slope) * step3(0.36, 0.72, 0.6 * a.z + 0.4 * b.y);
            let meadow = shortGrass * exposed;
            let turf = meadow * (1.0 - bare) * (1.0 - gravel);
            // A stand's floor takes the soft ground's share (floorTake), by its layers (fk): an open community its sand and
            // its mire's ground too (openGround).
            let keepOpen = 1.0 - floorTake;
            let litterGround = cover.forest * litter * exposed;
            let dirtGround = meadow * bare * (1.0 - gravel);
            let tundraGround = cover.tundra * exposed;
            let sandGround = cover.sand * exposed;
            let marshGround = cover.marsh * exposed * (1.0 - peat);
            // (A mire's floor takes its bare peat too.)
            let peatGround = cover.marsh * exposed * peat;
            let floorLand = floorShare * (turf + litterGround + dirtGround + tundraGround + openGround * (sandGround + marshGround + peatGround));
            let wGrass = turf * (1.0 - dryGrass) * keepOpen;
            let wDry = turf * dryGrass * keepOpen;
            let wForest = litterGround * keepOpen + floorLand * h(fk[1]);
            let wDirt = dirtGround * keepOpen;
            let wGravel = meadow * gravel + floorLand * h(fk[7]);
            let wRock = cover.rock * exposed;
            let wSand = sandGround * (1.0 - openGround * floorTake) + floorLand * h(fk[5]);
            let wSnow = cover.snow * exposed;
            let wTundra = tundraGround * keepOpen;
            let wMarsh = marshGround * (1.0 - openGround * floorTake);
            let wMud = bed + peatGround * (1.0 - openGround * floorTake);
            let wMoss = floorLand * h(fk[0]);
            let wLichen = floorLand * h(fk[2]);
            let wLeafLitter = floorLand * h(fk[3]);
            let wSphagnum = floorLand * h(fk[4]);
            let wPavement = floorLand * h(fk[6]);` : `
            cold = families.w;
            let lowland = 1.0 - step3(0.02, 0.10, slope);
            let bare = step3(0.66, 0.78, bareness + 0.9 * slope);
            let wood = step3(0.60, 0.74, woods) * (1.0 - bare);
            let scree = step3(0.07, 0.19, slope + 0.10 * (b.y - 0.5)) * step3(0.36, 0.60, bareness + 0.25 * a.z);
            let stones = a.z * step3(0.35, 0.6, b.y + 0.5 * slope);
            let organic = families.x * (1.0 - steep);
            let turf = organic * (1.0 - bare) * (1.0 - scree) * (1.0 - 0.85 * stones);
            let mineral = families.y * (1.0 - steep);
            let poor = step3(0.4, 0.6, bareness);
            let soil = families.z * (1.0 - 0.9 * steep);
            let dune = 1.0 - step3(0.50, 0.66, bareness);
            let grown = turf * (1.0 - 0.9 * wood);
            let grit = mineral * (1.0 - ledges);
            let loose = soil * (1.0 - bed);
            let wGrass = grown * (1.0 - dry);
            let wDry = grown * dry + grit * 0.45 * (1.0 - poor) * (0.4 + 0.6 * lowland);
            let wForest = turf * wood * 0.9;
            let wDirt = organic * bare * (1.0 - scree);
            let wGravel = organic * max(scree, 0.85 * stones) + grit * mix(h(0.55), 1.0, poor) + loose * (1.0 - dune) * 0.75;
            let wRock = (families.x + families.y + 0.9 * families.z) * steep + mineral * ledges + families.w * shed;
            let wSand = loose * mix(h(0.25), 1.0, dune);
            let wSnow = families.w * (1.0 - shed);
            let wMud = soil * bed;`}
            // The three largest. A weight and its index are one number, so min and max alone sort them.
            var m1 = 0.0; var m2 = 0.0; var m3 = 0.0; var key = 0.0; var top = 0.0;
            ${weights.map(([w, i]) => `key = floor(f32(${w}) * 4096.0) * 16.0 + ${i}.0; top = max(m1, key); key = min(m1, key); m1 = top; top = max(m2, key); key = min(m2, key); m2 = top; m3 = max(m3, key);`).join('\n            ')}
            first = i32(m1) & 15;
            second = i32(m2) & 15;
            let w3 = h(floor(m3 / 16.0) / 4096.0);
            // The third fades the second out before they change places.
            w2 = max(h(floor(m2 / 16.0) / 4096.0) - w3, 0.0);
            w1 = max(h(floor(m1 / 16.0) / 4096.0) - 0.5 * w3, 0.0005);
            nearRock = saturate(wRock);
            rock += nearRock * near;
            snow += ${biome ? 'wSnow' : 'cold'} * near;
            leaf += saturate((wGrass + wDry) / max(w1 + w2 + w3, 0.001)) * near;
        }` : ''}

        var cliff = Cliff(h3(0.0), 1.0, 0.5);
        var side: Side;
        if (rock > 0.02) {
            // Where the side changes the border is ragged, as a crack is.
            let ragged = 0.30 * (a.y - 0.5) + 0.20 * (a.w - 0.5);
            let w = abs(h3(dot(tileNormal, normalize(ud)), dot(tileNormal, normalize(vd)), dot(tileNormal, up) * 0.80)) + h3(ragged, -ragged, 0.0);
            side = Side(in.ground.xy, q.xy, dx.xy, dy.xy, ud, vd, 91.0);
            if (w.x > max(w.y, w.z)) { side = Side(in.ground.yz, q.yz, dx.yz, dy.yz, vd, up, 0.0); }
            else if (w.y > w.z) { side = Side(in.ground.xz, q.xz, dx.xz, dy.xz, ud, up, 517.0); }
            cliff = cliffAt(side, distance);
        }
        let rockTone = (0.66 + 0.76 * cliff.tint)${biome ? ' * grainTone' : ''};
        // What is left of the small hollows' shade where they are not drawn.
        open = 0.77;
        ${live ? `
        ${farTier ? 'if (farShare < 1.0) ' : ''}{
            var over = w2 / (w1 + w2);
            let plain = mix(h3(MEAN[first]), h3(MEAN[second]), over);
            var color = plain;
            var soft = (1.0 - nearRock) * (1.0 - 0.6 * cold);
            let hummocks = turnedSlope(h2(MOSAIC_TURN), (relief.xy * 2.0 - 1.0) * h(lie.y));
            var bumps = (hummocks.x * ud + hummocks.y * vd) * (soft * 0.8);
            var hollows: h = 0.86;
            var grain: h = 0.8;
            ${fine ? `
            let fineFade = h(1.0 - smoothstep(${number(fineEndMeters * 0.6)}, ${number(fineEndMeters)}, distance));
            if (fineFade > 0.0) {
                // The broadest pattern bends the fine ones, so that their repeats do not line up. (A finer one would smear them.)
                var bend = (broad.xwy - 0.5) * 4.0;
                let rock1 = first == G_ROCK;
                let rock2 = second == G_ROCK;
                ${deep ? `
                // Close by, stones and rock hide each other: the point on their relief this view ray meets.
                let depth1 = NEAR[first].w;
                if (distance < ${number(deepEndMeters)} && depth1 > 0.0) {
                    let along = tileNormal - toEye / max(dot(tileNormal, toEye), 0.18);
                    let shift = vec3<f32>(h3(dot(along, ud), dot(along, vd), dot(along, up)));
                    let depth = depth1 * (1.0 - smoothstep(${number(deepEndMeters * 0.5)}, ${number(deepEndMeters)}, distance));
                    var p = in.ground.xy + bend.xy;
                    var s = shift.xy;
                    if (rock1) {
                        if (side.seed == 0.0) { p = in.ground.yz + bend.yz; s = shift.yz; }
                        else if (side.seed == 517.0) { p = in.ground.xz + bend.xz; s = shift.xz; }
                    }
                    let n = NEAR[first].xy;
                    let px = dx.xy + vec2<f32>(0.0, dx.z);
                    let py = dy.xy + vec2<f32>(0.0, dy.z);
                    let mip = max(0.0, 10.0 + 0.5 * log2(max(dot(n, n) * min(dot(px, px), dot(py, py)), 1.0e-12)));
                    let at = turnedUv(n, p);
                    let stride = turnedUv(n, s * depth);
                    // Three steps toward the height found, each from the last: shapes are shallow, so this settles.
                    var z = 0.5;
                    z = mix(z, 1.0 - textureSampleLevel(groundAlbedo, wideSampler, at + stride * (z - 0.5), first, mip).a, 0.7);
                    z = mix(z, 1.0 - textureSampleLevel(groundAlbedo, wideSampler, at + stride * (z - 0.5), first, mip).a, 0.6);
                    z = mix(z, 1.0 - textureSampleLevel(groundAlbedo, wideSampler, at + stride * (z - 0.5), first, mip).a, 0.5);
                    bend += shift * ((z - 0.5) * depth);
                }` : ''}
                // Fine surfaces, interlocked by height. Rock is drawn from its side.
                let g = in.ground + bend;
                var sideP = g.xy;
                if (side.seed == 0.0) { sideP = g.yz; } else if (side.seed == 517.0) { sideP = g.xz; }
                var fine = fineAt(first, select(g.xy, sideP, rock1), select(dx.xy, side.dx, rock1), select(dy.xy, side.dy, rock1), select(ud, side.ax, rock1), select(vd, side.ay, rock1));
                // Under this share the second never stands out of the first.
                if (over > 0.13) {
                    let s2 = fineAt(second, select(g.xy, sideP, rock2), select(dx.xy, side.dx, rock2), select(dy.xy, side.dy, rock2), select(ud, side.ax, rock2), select(vd, side.ay, rock2));
                    let h1 = fine.height + 1.10 - over;
                    let h2 = s2.height + over + 0.10;
                    let top = max(h1, h2) - 0.22;
                    let m1 = max(h1 - top, 0.0);
                    let m2 = max(h2 - top, 0.0);
                    // Far off the pieces are too small to interlock: the same ones would stand out of every repeat.
                    over = mix(m2 / max(m1 + m2, 0.001), over, h(smoothstep(18.0, 75.0, distance)));
                    fine = Fine(mix(fine.albedo, s2.albedo, over), 0.5, mix(fine.gradient, s2.gradient, over), mix(fine.rough, s2.rough, over), mix(fine.open, s2.open, over));
                } else { over = 0.0; }
                // The same surface, larger and turned, so that its repeats do not show.
                if (!rock1) {
                    let n = NEAR_WIDE[first];
                    let big = h3(textureSampleGrad(groundAlbedo, groundSampler, turnedUv(n, in.ground.xy), first, turnedUv(n, dx.xy), turnedUv(n, dy.xy)).rgb);
                    fine.albedo *= mix(h3(1.0), clamp(big / h3(MEAN[first]), h3(0.55), h3(1.7)), 0.65 * (1.0 - over));
                }
                color = mix(plain, fine.albedo, fineFade);
                bumps += fine.gradient * (fineFade * mix(h(0.8), 0.6, nearRock));
                hollows = mix(hollows, fine.open, fineFade);
                grain = fine.rough;
            }` : ''}
            // Broad colour: patches a field or a hillside wide.
            ${biome ? `let surfaceTone = tone * mix(h3(1.0), sandTone, cover.sand) * mix(h3(1.0), tundraTone, cover.tundra)
                * mix(h3(1.0), h3(0.62, 0.58, 0.49), 0.76 * cover.marsh * peat);` : 'let surfaceTone = tone;'}
            albedo = color * mix(surfaceTone, h3(rockTone), nearRock) * near;
            gradient = bumps * near;
            open = mix(hollows * mix(1.0, relief.z, soft), open, farShare);
            rough = mix(grain, rough, farShare);
        } ${farTier ? 'else { albedo = h3(0.0); }' : ''}` : 'albedo = h3(0.0);'}
        ${farTier ? `albedo += mix(farColor * tone, ${mean('rock')} * rockTone, farRock) * farShare;` : ''}
        ${forestFloor ? `
        // The floor's plants as the ground's colour where they thin away (near, they stand on it themselves).
        let floorPlants = h4(floorPlantsOf(floorStand));
        albedo = mix(albedo, floorPlants.rgb * tone, floorPlants.a * floorShare * (1.0 - saturate(rock)) * h(smoothstep(8.0, 40.0, distance)));` : ''}
        ${biome ? `
        // Glacier ice; firn in the upper accumulation zone lies over the darker ice below.
        if (ice > 0.005) {
            var iceColor = ${mean('ice')};
            var iceGradient = h3(0.0);
            var iceRough: h = 0.56;
            let iceMid = h(smoothstep(45.0, 180.0, distance) * (1.0 - smoothstep(700.0, 1950.0, distance)));
            if (iceMid > 0.0) {
                let n = NEAR_WIDE[G_ICE];
                let bend = (vec2<f32>(a.xy) - 0.5) * 31.0;
                let wide = h3(textureSampleGrad(groundAlbedo, wideSampler, turnedUv(n, in.ground.xy + bend), G_ICE, turnedUv(n, dx.xy), turnedUv(n, dy.xy)).rgb);
                iceColor = mix(iceColor, wide, iceMid * 0.67);
            }${live ? `
            let iceDetail = (1.0 - farShare) * h(1.0 - smoothstep(120.0, 340.0, distance));
            if (iceDetail > 0.0) {
                let sample = fineAt(G_ICE, in.ground.xy, dx.xy, dy.xy, ud, vd);
                iceColor = mix(iceColor, sample.albedo, iceDetail);
                iceGradient = sample.gradient * iceDetail;
                iceRough = mix(iceRough, sample.rough, iceDetail);
            }` : ''}
            let frost = (1.0 - step3(0.21, 0.37, h(climate.r))) * step3(0.30, 0.74, 0.68 * a.x + 0.32 * b.x);
            albedo = mix(albedo, mix(iceColor, ${mean('snow')}, 0.47 * frost) * tone, ice);
            gradient = mix(gradient, iceGradient, ice);
            rough = mix(rough, iceRough, ice);
            rock *= 1.0 - ice;
            leaf *= 1.0 - ice;
            snow = mix(snow, 1.0, ice);
        }` : ''}
        gradient += cliff.gradient * (0.6 * rock${biome ? ' * dot(lithology, h3(0.84, 1.25, 0.70))' : ''});
        open *= mix(1.0, cliff.open, rock);
        ${rain ? `
        let dryable = 1.0 - snow;
        wet = dryable * mix(h(0.42), 0.30, rock);
        pool = dryable * (1.0 - rock) * (1.0 - farShare) * (1.0 - step3(0.0015, 0.010, slope)) * (1.0 - step3(0.36, 0.50, 0.6 * a.x + 0.4 * b.x));` : ''}
    }

${grassLook ? `
    albedo *= mix(h3(1.0), grassTint, saturate(leaf));
    // Grass as a canopy (grassHue.wgsl.js grassCanopy): what a sight line meets of its blades, by its slant through them
    // (bright tips seen along the ground, the darker depths and a little soil from above), the sun reaching what it
    // meets, the hotspot. The far blades are lit by the same, so that where they end the ground looks as they did.
    let grassShare = saturate(leaf);
    // The sight line's slant through the canopy: the stands grow up, but the layer they make lies along the ground, so
    // on a slope facing the viewer a sight line meets it more steeply and sees deeper (and less steeply on one facing
    // away). Its run to a height H over the ground is H (up . n) / (toEye . n).
    let slant = h(max(dot(vec3<f32>(toEye), tileNormal32) / max(dot(up32, tileNormal32), 0.3), 0.02));
    let sunUpG = dot(up32, frame.sunDir);
    let sunDepthG = grassSunDepth(sunUpG, f32(grassShare), vec3<f32>(toEye), frame.sunDir);
    var gc = h3(grassCanopy(${number(GRASS_CANOPY.depth)} * f32(grassShare) / f32(slant), sunDepthG, ${number(GRASS_CANOPY.ramp)}));
    ${grain !== null && slices !== null ? `
    // Past the blades' dense near field the sight line is traced through slices of the field standing on the ground
    // (grassMedium.wgsl.js, grassSlices.js): what it meets of the stands, how high, how lit, how much of it reaches the
    // ground. The analytic canopy keeps the mean; the slices give it the field's structure. Far off, where the field
    // is a few pixels deep, the analytic canopy again.
    let mediumShare = h(smoothstep(12.0, 30.0, distance) * (1.0 - smoothstep(900.0, 1400.0, distance)));
    if (mediumShare > 0.0 && grassShare > 0.0) {
        let udN = normalize(in.ud);
        let vdN = normalize(in.vd);
        let te = vec3<f32>(toEye);
        let faceEye = vec2<f32>(dot(te, udN), dot(te, vdN));
        // The slices' tile: the grain's lattice (4 m, turned), a turn of the ground's metres.
        let tileEye = turnedUv(GRAIN0, faceEye) * ${number(SLICE_PERIOD_M)};
        let tilePos = turnedUv(GRAIN0, in.ground.xy) * ${number(SLICE_PERIOD_M)};
        let mean4 = textureSampleLevel(grassSlices, groundSampler, vec2<f32>(0.5), 0, 16.0);
        let footprint = min(length(dx.xy), length(dy.xy));
        let m = grassMedium(in.ground.xy + in.face, tilePos, vec3<f32>(tileEye, f32(slant)), faceEye, f32(grassShare), sunDepthG,
            footprint, mean4.rgb / max(mean4.a, 1.0e-4));
        let met = max(1.0 - m.z, 1.0e-3);
        gc = mix(gc, h3(vec3<f32>(f32(gc.x) * m.x / met, f32(gc.x) * m.y / met, m.z)), mediumShare);
    }` : ''}
    // The blades' ramp shades all their light, their self-shade only the sun's: sunlight's share of the day's light.
    let sunShare = h(0.65) * h(in.land.x * canopyLand.x) * step3(0.0, 0.25, h(sunUpG));
    // Where blades stand (GrassPass.js, out to grassReach m) they are the canopy's top; the ground between them shows
    // what lies under it. As they sink into the ground at the end of their reach, it takes their place.
    var lowered: h = 1.0;
    if (frame.grassReach > 0.0) {
        lowered = mix(h(${number(GRASS_CANOPY.lower)}), 1.0, h(smoothstep(frame.grassReach * 0.7, frame.grassReach, distance)));
    }
    var grassAlbedo = canopyAlbedo * (h(${number(GRASS_CANOPY.gain)}) * mix(gc.x, gc.y, sunShare) * lowered);
    // What the analytic canopy misses, fitted to the field drawn as it is (grassHue.wgsl.js grassCanopyCorrection).
    grassAlbedo *= h3(grassCanopyCorrection(f32(slant), dot(vec3<f32>(toEye), frame.sunDir), sunUpG, distance));
    // The field's own clumps, patches and zones, the blades' at their places (grassField.wgsl.js): its fine textures
    // are one stand that repeats; this is what varies over it.
    grassAlbedo *= h3(grassFieldColour(in.ground.xy + in.face, (in.tile >> 25u) & 7u, min(length(dx.xy), length(dy.xy)),
        max(length(dx.xy), length(dy.xy)), 0.0));
    ${grain !== null ? `
    // The grain of grass (grassGrain.js): tufts, the dark between them, straw and clumps, the same the far blades take
    // their colour from. Fine, and tussocks; mean 1, so its mips take it away far off without a change of colour.
    if (grassShare > 0.0 && distance < 4000.0) {
        // Not bent by the ground's patterns: bent, the strands stood as marble swirls from above, and as its mips did not
        // know the bend, they shimmered. The portrait is one stand; the field's variation comes from grassField.wgsl.js.
        // At the same place as the blades take it (grassWgsl.js grainAt).
        let gp = in.ground.xy;
        ${portraits !== null ? `
        // The field's portrait seen from here (grassPortraits.js): our blades rendered from the view's elevation and
        // way over the ground, as a structure of mean 1 (the canopy above gives the mean).
        let udN = normalize(vec3<f32>(in.ud));
        let vdN = normalize(vec3<f32>(in.vd));
        let toward = -vec3<f32>(toEye);
        let azimuth = atan2(dot(toward, vdN), dot(toward, udN)) - GRAIN0_TURN;
        let g0 = grassPortrait(groundSampler, turnedUv(GRAIN0, gp), f32(slant), azimuth, turnedUv(GRAIN0, dx.xy), turnedUv(GRAIN0, dy.xy)).rgb;` : `
        let g0 = textureSampleGrad(grassGrain, groundSampler, turnedUv(GRAIN0, gp), turnedUv(GRAIN0, dx.xy), turnedUv(GRAIN0, dy.xy)).rgb;`}
        // Tussocks some 21 m across: the wide sampler, as the ground's other broad fields (two taps, not four).
        let g1 = textureSampleGrad(grassGrain, wideSampler, turnedUv(GRAIN1, gp), turnedUv(GRAIN1, dx.xy), turnedUv(GRAIN1, dy.xy)).rgb;
        // Far off the mips flatten the field's structure more than the eye does: kept up a little with distance, as the
        // last blades (a pixel wide) keep theirs. Filtered first, so it does not shimmer.
        // Its fine contrast against the field drawn as it is (grassRig.js zoomTruth): about half as much past 40 m, so
        // raised from where the blades thin (the portrait is one stand now: raised, nothing of the field repeats in it).
        var keep = h(${portraits !== null ? '1.0' : '1.35'}) * (1.0 + 1.2 * h(smoothstep(15.0, 45.0, distance)));
        ${slices !== null ? `// Where the slices give the field its structure, the grain's is not raised: raised, its one tile repeated.
        keep = mix(keep, h(1.0), mediumShare);` : ''}
        let grain = max(h3(1.0) + keep * (h3(g0) * mix(h3(1.0), h3(g1), 0.75) - 1.0), h3(0.15));
        grassAlbedo *= mix(h3(1.0), grain, h(1.0 - smoothstep(1500.0, 4000.0, distance)));
    }` : ''}
    // The soil the sight line reaches between the blades lies in their shade.
    let cover = grassShare * (1.0 - gc.z);
    albedo = mix(albedo * mix(h(1.0), 0.55, grassShare), grassAlbedo, cover);
    leaf = max(leaf, cover);
    let canopySeen = cover;
    ` : `
    let canopySeen: h = 0.0;
    `}
    var shape = mix(up, tileNormal, h(1.0 - smoothstep(frame.normalStart, frame.normalEnd, distance)));
    shape = normalize(select(shape, -shape, dot(shape, up) < 0.0));
    var n = normalize(shape - (gradient - shape * dot(gradient, shape)));
${grassLook ? `
    // The grass canopy takes light as its blades far off do (grassWgsl.js velvet): seen at a slant, its blades face the
    // viewer, so a low sun behind one lights them more than it lights the ground.
    let velvet = normalize(toEye - shape * dot(toEye, shape) + shape);
    n = normalize(mix(n, velvet, 0.5 * canopySeen));
    ` : ``}
    let land = h2(in.land * canopyLand);
    ${rain ? `
    // Rain: soaked ground is darker, and lies smooth under its puddles.
    let wetness = h(frame.wetness);
    if (wetness > 0.0) {
        pool *= step3(0.35, 0.9, wetness) * (1.0 - farShare);
        albedo *= 1.0 - wet * wetness - 0.35 * pool;
        n = normalize(mix(n, up, pool));
    }` : ''}
    // A mire's shores are soaked and dark; its water lies flat.
    albedo *= 1.0 - 0.5 * marshShore;
    n = normalize(mix(n, up, marshWater));
    var color = albedo * lightAt(n, shape, up, h3(frame.sunDir), h3(frame.sun), h3(frame.ambient), open, leaf, land);
    color += albedo * h3(frame.moonColor) * h(frame.moonIntensity) * max(dot(n, h3(frame.moonDir)), 0.0);
${grassLook ? `
    // As the blades far off (grassWgsl.js fsMain): light through them from behind, strongest toward the sun, and the
    // hotspot, where with the sun behind the viewer the canopy's shadows hide behind the blades that cast them.
    let sunDir = h3(frame.sunDir);
    let towardSun = saturate(dot(-toEye, sunDir));
    let towardSun2 = towardSun * towardSun;
    let grassThrough = h(${number(GRASS_CANOPY.back)}) * max(-dot(velvet, sunDir), 0.0) + h(${number(GRASS_CANOPY.toward)}) * towardSun2 * towardSun2 * towardSun;
    color += h3(frame.sun) * land.x * grassAlbedo * h3(${GRASS_CANOPY.tint.map(number).join(', ')}) * (h(${number(GRASS_CANOPY.glow)}) * grassThrough * canopySeen);
    ` : ``}
    ${forestFloor ? `
    // A mire's pools: peat-brown water that gives back little light of its own and mirrors the sky (Fresnel), brighter
    // toward the horizon, with the sun's glitter on it; faint ripples where the wind reaches. Under the haze like the rest.
    if (marshWater > 0.0) {
        let V = vec3<f32>(toEye);
        let wpos = up32 * frame.planetRadius;
        let ripple = (vec2<f32>(fpNoise3(wpos * 1.7 + vec3<f32>(frame.time * 0.3), 0x5E1u), fpNoise3(wpos * 1.7 - vec3<f32>(frame.time * 0.3), 0x5E3u)) - 0.5)
            * 0.05 * (1.0 - smoothstep(30.0, 120.0, distance));
        let tx = normalize(cross(up32, select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(up32.y) > 0.9)));
        let N = normalize(up32 + tx * ripple.x + cross(up32, tx) * ripple.y);
        let ndv = max(dot(N, V), 0.0);
        let fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
        let Rd = reflect(-V, N);
        let sunD = frame.sunDir;
        let skyTint = frame.ambient / max(dot(frame.ambient, vec3<f32>(0.333)), 1.0e-4);
        let skyRad = (frame.ambient + dot(frame.sun, vec3<f32>(0.333)) * 0.34 * mix(vec3<f32>(1.0), skyTint, 0.8))
            * mix(1.9, 0.85, saturate(dot(Rd, up32) * 1.4)) * f32(land.y);
        // Low over the water it mirrors the trees and ground about it, not the sky: a dark band of forest under the
        // sky's reflection (a mire lies among woods), its tops catching some sun.
        let rim = 1.0 - smoothstep(0.05, 0.45, dot(Rd, up32));
        let woodsRad = vec3<f32>(0.030, 0.044, 0.024) * (frame.ambient * 1.3 + frame.sun * 0.35 * f32(land.x));
        let mirrored = mix(skyRad, woodsRad, rim * 0.9);
        let rs = max(dot(Rd, sunD), 0.0);
        let glint = frame.sun * f32(land.x) * (0.012 * pow(rs, 60.0) + 9.0 * pow(rs, 1200.0)) * (1.0 - 0.8 * rim);
        let body = vec3<f32>(0.018, 0.013, 0.008) * (frame.ambient * 1.4 + frame.sun * max(dot(up32, sunD), 0.0) * f32(land.x) * 0.6);
        color = h3(mix(vec3<f32>(color), mix(body, mirrored, fres) + glint, f32(marshWater)));
    }` : ''}
    ${ecology ? `
    // The forest past its drawn trees: the realized canopy over the ground (core/renderer/forest/forestCanopy.wgsl.js).
    {
        // The point at sea level on the sphere (the mesh's coarse levels sample their patches there).
        let world = up32 * frame.planetRadius;
        let footprint = distance * 0.0018 / max(dot(vec3<f32>(toEye), up32), 0.05);
        color = h3(forestCanopyOver(vec3<f32>(color), eco, distance, vec3<f32>(toEye), up32, frame.sunDir, frame.sun, frame.ambient,
            vec2<f32>(land), world, footprint, dot(tileNormal32, up32)));
    }` : ''}
    ${rain ? `
    if (wetness > 0.0) {
        // A film of water over it, a mirror in the puddles.
        let grazing = 1.0 - max(dot(n, toEye), 0.0);
        let g2 = grazing * grazing;
        let mirror = 0.02 + 0.98 * g2 * g2 * grazing;
        let film = wetness * mix(0.16 * open, 1.0, pool);
        // The sky is grey while it rains.
        let fog = h3(frame.fogColor);
        let skyLight = mix(h3(dot(fog, h3(0.30, 0.45, 0.25))), fog, 0.25) * (0.5 + 0.5 * land.y);
        color = mix(color, skyLight, saturate(mirror * film));
    }` : ''}
    ${water ? `
    // Lake, river and sea water (exact shoreline per pixel). Past the near meshes the ground's height for it is the
    // tile's texel height, not the triangles' (waterWgsl.js waterCoverHeight).
    var texHeight = -1.0e30;
    if (waterParams.sea.w > 0.5 && distance > waterParams.near.x) {
        let last = vec2<i32>(textureDimensions(heightTexture)) - 1;
        let at = clamp(in.uv.xy * vec2<f32>(last + 1) - 0.5, vec2<f32>(0.0), vec2<f32>(last));
        let i = vec2<i32>(at);
        let j = min(i + 1, last);
        let f = fract(at);
        texHeight = mix(mix(textureLoad(heightTexture, i, layer, 0).r, textureLoad(heightTexture, vec2<i32>(j.x, i.y), layer, 0).r, f.x),
            mix(textureLoad(heightTexture, vec2<i32>(i.x, j.y), layer, 0).r, textureLoad(heightTexture, j, layer, 0).r, f.x), f.y);
    }
    color = h3(applyWater(vec3<f32>(color), frame.camera + in.rel, frame.camera, frame.planetOrigin, frame.sunDir, frame.sun, frame.ambient, clampSampler, texHeight));
    // Water debug views 6 and 7 (who draws the water): flat colours, no haze.
    if (waterParams.debugMode == 6u || waterParams.debugMode == 7u) { return vec4<f32>(vec3<f32>(color), 1.0); }` : ''}
    ${exactAir ? `
    let reach = smoothstep(air.sun.x, air.sun.y, distance);
    var through = vec3<f32>(1.0);
    var light = vec3<f32>(0.0);
    if (reach > 0.001) {
        let ap = ap_computeSimple(transmittanceLUT, clampSampler, frame.camera + in.rel, frame.camera, frame.sunDir, frame.planetOrigin,
            air.planet.x, air.planet.y, air.planet.z, air.planet.w, air.rayleigh.xyz, air.rayleigh.w, air.sun.z, air.sun.w);
        through = mix(vec3<f32>(1.0), ap.transmittance, reach);
        light = ap.inscatter * (mix(0.2, 1.0, smoothstep(-0.10, 0.10, dot(up32, frame.sunDir))) * reach);
    }
    return vec4<f32>(vec3<f32>(color) * through + light, 1.0);` : `
    if (distance <= air.sun.x) { return vec4<f32>(vec3<f32>(color), 1.0); }
    return vec4<f32>(throughAir(vec3<f32>(color), in.ground.z, distance, vec3<f32>(toEye), frame.sunDir, in.sunlight), 1.0);`}
}
`;
}
