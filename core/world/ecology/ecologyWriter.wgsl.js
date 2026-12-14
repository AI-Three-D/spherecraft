// @ts-nocheck
// The habitat writer (ECOLOGY_FOUNDATION_PLAN.md F3; EcologyField.js): for each pool layer given, its tile's habitat
// from climate, terrain and water, and its realized forest: empty, or the mock forest when asked for. A workgroup of
// 8 x 8 texels, z: the job (one layer).
//
// Coarse tiles are sampled at their texels' middles here (climate is smooth). A forest producer writes realized values
// for every level from its population (area averages of cover, crownLAI keeping the mean transmission at 45 degrees).

import { ECOLOGY_LATTICE_WGSL } from './ecologyLattice.wgsl.js';
import { biomeCoverWGSL, unpackBiomeIceWGSL } from '../../../templates/terrain-shaders/biomeLandscape.wgsl.js';
import { ECO_LAI_SCALE, ECO_TOP_SCALE } from './ecologyField.wgsl.js';
import { ECO_MAX_ECOSYSTEMS } from './ecologyRegistry.js';
import { GROUND_SINE_WGSL } from '../shaders/webgpu/tileNormalBand.js';

/**
 * realized: WGSL of the forest's field (core/world/forest/forestField.wgsl.js, forestCanopy), the realized producer.
 * With it, realized cover and tops come from the same masks the trees are placed by; without it, empty or the mock.
 */
export function buildEcologyWriterWGSL({ biome, realized = null }) {
    return /* wgsl */`${ECOLOGY_LATTICE_WGSL}
${biome ? biomeCoverWGSL(biome) : ''}
${realized ? `${realized}
const FOREST_PRODUCER: bool = true;` : 'const FOREST_PRODUCER: bool = false;\nfn forestCanopy(d: vec3<f32>, r: f32, s: f32, c: vec4<f32>, f: f32) -> vec2<f32> { return vec2<f32>(0.0); }'}
struct WriterFrame {
    counts: vec4<u32>,  // jobs, resolution, mock forest (1), the mock's stand everywhere vegetated (0: by habitat)
    scale: vec4<f32>,   // planet radius (m), height scale (m), sea level (m; far below without a sea), unused
};
@group(0) @binding(0) var<uniform> wf: WriterFrame;
// Two per job: (layer, face, depth, beds made), (x, y, unused, unused).
@group(0) @binding(1) var<storage, read> jobs: array<vec4<u32>>;
// The registry (ecologyRegistry.js): a header, two per ecosystem, three per stand.
@group(0) @binding(2) var<storage, read> registry: array<vec4<f32>>;
@group(0) @binding(3) var outA: texture_storage_2d_array<rgba8unorm, write>;
@group(0) @binding(4) var outB: texture_storage_2d_array<rg32uint, write>;
@group(1) @binding(0) var tileHeight: texture_2d_array<f32>;
@group(1) @binding(1) var tileNormals: texture_2d_array<f32>;
@group(1) @binding(2) var climateMap: texture_2d_array<f32>;
@group(1) @binding(3) var tileBeds: texture_2d_array<f32>;

const STANDS_AT: u32 = ${1 + 2 * ECO_MAX_ECOSYSTEMS}u;
${GROUND_SINE_WGSL}

// A share of a cover class of the landscape (ecologyRegistry.js ECO_COVER_CLASSES' order).
${biome ? `fn coverShare(c: BiomeCover, k: u32) -> f32 {
    switch (k) {
        case 0u: { return c.grass; }
        case 1u: { return c.forest; }
        case 2u: { return c.marsh; }
        case 3u: { return c.tundra; }
        case 4u: { return c.snow; }
        case 5u: { return c.sand; }
        default: { return c.rock; }
    }
}` : ''}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(workgroup_id) wg: vec3<u32>) {
    let res = wf.counts.y;
    if (wg.z >= wf.counts.x || gid.x >= res || gid.y >= res) { return; }
    let j0 = jobs[wg.z * 2u];
    let j1 = jobs[wg.z * 2u + 1u];
    let layer = i32(j0.x);
    let face = j0.y;
    let depth = j0.z;
    // Each texel is its tile's alone (at its middle): a reader blending past the tile's edge takes the next texels from
    // the neighbour's layer (ecologyField.wgsl.js ecologyTexelRef).
    let local = (vec2<f32>(gid.xy) + 0.5) / f32(res);
    // The tile's texel under this one (its texels' middles lie on its edges).
    let size = vec2<i32>(textureDimensions(tileHeight));
    let src = clamp(vec2<i32>(round(local * vec2<f32>(size - 1))), vec2<i32>(0), size - 1);
    // Where it is: the face's (u, v), the direction from the planet's centre, the world position (for noise).
    let faceUv = (vec2<f32>(j1.xy) + local) / f32(1u << depth);
    let up = normalize(ecoFaceDirection(face, faceUv));
    let world = up * wf.scale.x;
    var suitability = 0.0;
    var hint = ${0}u;
    // Whether the hint's stand has trees (a heath, a mire, a desert's scrub has none), and whether its floor is the open
    // one (a mire's few trees: realized as an open community where they leave it).
    var hintTrees = 1.0;
    var hintOpenFloor = 0.0;
    // Its share of ground under open water (ecologyRegistry.js standPoolShare), its ecosystem's cover class and the share
    // of it where its floor begins (floorLayers.js floorFrom).
    var hintPool = 0.0;
    var hintClass = 0u;
    var hintFrom = 0.2;
    ${biome ? `
    let climate = textureLoad(climateMap, src, layer, 0);
    let ice = ${unpackBiomeIceWGSL};
    // The ground's own slope (the normal texture's alpha, tileNormalBand.js), as the terrain and the grass read it: not
    // the light's normal, which fades to the smooth base heights within two texels of the tile's edges, flatter there
    // than the ground (the texels by an edge would take a mire's level ground along every tile's edge).
    let groundSample = textureLoad(tileNormals, src, layer, 0);
    let groundSine = groundSineOf(groundSample);
    let level = sqrt(max(1.0 - groundSine * groundSine, 0.0));
    let elevation = textureLoad(tileHeight, src, layer, 0).r * wf.scale.y;
    // with the ground's wetness from the drainage, where the terrain has it (the normal texture's blue)
    let cover = biomeCover(climate.r, climate.g, sqrt(max(1.0 - level * level, 0.0)), elevation, 0.0, groundWetOf(groundSample));
    var bed = 0.0;
    if (j0.w != 0u) { bed = saturate(textureLoad(tileBeds, src, layer, 0).r); }
    // Nothing grows under the sea (the landscape's cover does not know of it).
    let dry = smoothstep(wf.scale.z, wf.scale.z + 2.0, elevation);
    suitability = saturate(cover.forest * (1.0 - bed) * (1.0 - ice)) * dry;
    // The first ecosystem whose cover class holds here and whose climate band this is; a stand of it by its share,
    // in woods a kilometre or two across (ecoStandPick).
    let ecosystems = u32(registry[0].x);
    for (var k = 0u; k < ecosystems; k++) {
        let a = registry[1u + k * 2u];
        let b = registry[2u + k * 2u];
        // (Not under the sea: the landscape's cover does not know of it. b.w: the least share of its class it takes.)
        if (dry < 0.5 || coverShare(cover, u32(a.x)) < select(0.2, b.w, b.w > 0.0) || climate.r < a.y || climate.r > a.z || climate.g < a.w || climate.g > b.x) { continue; }
        let first = u32(b.y);
        let count = u32(b.z);
        // An ecosystem of another cover class (a mire) grows its trees by its own class's share, not the forest's (a
        // mire's share runs lower than a forest's: 0.3-0.7 where it lies, so it counts 1.4 times for its groves).
        if (u32(a.x) != 1u) { suitability = max(suitability, saturate(coverShare(cover, u32(a.x)) * 1.4 * (1.0 - bed) * (1.0 - ice)) * dry); }
        var total = 0.0;
        for (var s = 0u; s < count; s++) { total += registry[STANDS_AT + (first + s) * 3u].y; }
        var pick = ecoStandPick(world) * total;
        hint = u32(registry[STANDS_AT + first * 3u].x);
        hintClass = u32(a.x);
        hintFrom = b.w;
        for (var s = 0u; s < count; s++) {
            let stand = registry[STANDS_AT + (first + s) * 3u];
            hint = u32(stand.x);
            hintTrees = registry[STANDS_AT + (first + s) * 3u + 2u].x;
            hintOpenFloor = registry[STANDS_AT + (first + s) * 3u + 2u].y;
            hintPool = registry[STANDS_AT + (first + s) * 3u + 2u].z;
            if (pick < stand.y) { break; }
            pick -= stand.y;
        }
        break;
    }` : ''}
    // Realized: empty, or the mock forest (a stand of trees where its hint is one, its canopy ranges by noise, gaps).
    // A lab can ask for one stand wherever the landscape is vegetated (wf.counts.w), whatever the climate.
    var realized = vec3<f32>(0.0);
    var stand = ${0}u;
    var mockHint = hint;
    var mockSuit = suitability;
    ${biome ? `if (wf.counts.w != 0u) { mockHint = wf.counts.w; mockSuit = 0.9 * step3(0.25, 0.5, cover.grass + cover.forest) * (1.0 - ice) * dry; }` : ''}
    if ((wf.counts.z == 1u || FOREST_PRODUCER) && mockHint != 0u) {
        let hint = mockHint;
        let suitability = mockSuit;
        let standCount = u32(registry[0].y);
        for (var s = 0u; s < standCount; s++) {
            let a = registry[STANDS_AT + s * 3u];
            if (u32(a.x) != hint) { continue; }
            let b = registry[STANDS_AT + s * 3u + 1u];
            if (FOREST_PRODUCER && registry[STANDS_AT + s * 3u + 2u].x > 0.5) {
                // The forest's own field: what a texel this size stands for (m) fades masks finer than it.
                let footprint = 2.0 * wf.scale.x / f32(1u << depth) / f32(res);
                let canopy = forestCanopy(up, wf.scale.x, suitability, vec4<f32>(a.z, a.w, b.x, b.y), footprint);
                if (canopy.x > 0.02) {
                    stand = hint;
                    realized = vec3<f32>(canopy.x, mix(b.z, b.w, 0.5), canopy.y);
                }
            } else if (registry[STANDS_AT + s * 3u + 2u].x > 0.5) {
                let gaps = smoothstep(0.18, 0.4, ecoNoise3(world / 35.0, 79u));
                let cover = suitability * mix(a.z, a.w, ecoNoise3(world / 90.0, 83u)) * gaps;
                if (cover > 0.02) {
                    stand = hint;
                    realized = vec3<f32>(cover, mix(b.z, b.w, ecoNoise3(world / 70.0, 89u)), mix(b.x, b.y, ecoNoise3(world / 110.0, 97u)));
                }
            }
            break;
        }
    }
    // An open community (a stand without trees: a heath, a mire, a desert's scrub) is the habitat's own: realized wherever
    // it is the habitat's choice, with no canopy and no producer needed (not where a lab forces one stand).
    if (stand == 0u && hint != 0u && (hintTrees < 0.5 || hintOpenFloor > 0.5) && wf.counts.w == 0u) { stand = hint; }
    textureStore(outA, gid.xy, layer, vec4<f32>(suitability, realized.x, realized.y / ${ECO_LAI_SCALE}.0, realized.z / ${ECO_TOP_SCALE}.0));
    // The share of its ground under open water: the habitat's pools, as far as its floor is here (an open community's
    // as much as the landscape holds of its cover class, floorLayers.js floorFrom; a stand of trees' where its canopy
    // stands, grassWgsl.js floorPresence). Every reader takes the pools from this, between texels (ecologyField.wgsl.js
    // ecologyTexelsAt): the terrain draws them, the grass and the props leave them free, all from one value.
    var pool = 0.0;
    ${biome ? `if (hint != 0u && hintPool > 0.0) {
        let t = saturate((coverShare(cover, hintClass) - hintFrom) / 0.2);
        pool = hintPool * select(smoothstep(0.05, 0.3, realized.x), t * t * (3.0 - 2.0 * t), hintTrees < 0.5 || hintOpenFloor > 0.5);
        // where the drainage is known, its pools lie deep in its wet ground (a valley mire's middle, a water track), none
        // at its edge (0.5: planetCutPreview.wgsl.js terrainWetness): not dotted evenly over the stand
        let wet = groundWetOf(groundSample);
        pool *= select(1.0, smoothstep(0.5, 1.0, wet), wet >= 0.0);
    }` : ''}
    textureStore(outB, gid.xy, layer, vec4<u32>(stand | (hint << 16u), bitcast<u32>(pool), 0u, 0u));
}
`;
}
