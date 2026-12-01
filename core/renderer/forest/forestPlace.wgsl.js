// Forest placement and culling, every frame on the GPU (ForestPass.js).
//  place:   lattice candidates in three nested distance bands -> accepted trees at the density that realizes their
//           stand's cover -> on the drawn ground -> culled (frustum, Hi-Z of the last frame, shadow cascades) -> a LOD
//           by projected size -> counted into draw buckets.
//  prefix:  bucket bases, indirect draw counts, the scatter's dispatch.
//  scatter: each tree's index into its buckets' lists.
// Buckets: archetype a: camera LOD0..2 and impostor (4a..4a+3); near cascade LOD1 (4A+a); far cascade LOD2 and
// impostor (5A+2a, 5A+2a+1).
import { ECOLOGY_LATTICE_WGSL } from '../../world/ecology/ecologyLattice.wgsl.js';
import { buildDrawnGroundWGSL } from '../../world/ecology/drawnGround.wgsl.js';
import { buildEcologyReadWGSL } from '../../world/ecology/ecologyField.wgsl.js';
import { buildWindWGSL } from '../../world/ecology/wind.wgsl.js';
import { speciesShrubs } from './trees/species.js';
import { buildForestFieldWGSL } from '../../world/forest/forestField.wgsl.js';
import { buildTerrainLightWGSL } from '../terrain/light/terrainLight.wgsl.js';
import { AIR_FRAME_WGSL, AIR_READ_WGSL } from '../terrain/draw/TerrainAir.js';
import { buildForestShadowWGSL } from './forestShadow.wgsl.js';
import { buildHiZWGSL } from './ForestHiZ.js';

export const FOREST_FRAME_FLOATS = 96;
export const FOREST_MAX_BUCKETS = 480;
export const TREE_RECORD_BYTES = 80;
/** Counters from here are the enclosure (3 rings x 8 sectors); draw buckets stay below it. */
export const FOREST_ENCLOSURE_BASE = 448;
// The stand table's vec4 rows per stand (ForestPass.js _standTable): two of species, its canopy, two of its ecosystem's
// stands (up to 8 each).
export const FOREST_STAND_ROWS = 5;

export const FOREST_COMMON_WGSL = /* wgsl */`
struct ForestFrame {
    clip: mat4x4<f32>,
    planes: array<vec4<f32>, 6>,
    prevClip: mat4x4<f32>,
    prevOffset: vec4<f32>,   // this camera less the Hi-Z's (m), Hi-Z on (w)
    hizInfo: vec4<f32>,      // Hi-Z mip 0 width, height, mips, unused
    camPlanet: vec4<f32>,    // the camera from the planet's centre (m), radius
    sunDir: vec4<f32>, sun: vec4<f32>, ambient: vec4<f32>,
    lod: vec4<f32>,          // radians a pixel spans, projected-radius pixels for LOD0, LOD1, LOD2 (less: impostor)
    bands: vec4<f32>,        // trees' reach (m), where they start to dither into the canopy mesh (m), air's sun over the scene's, meshes' farthest (m)
    misc: vec4<f32>,         // sea level (m), density scale, time (s), wind strength
    counts: vec4<u32>,       // archetypes, variants, tree capacity, bucket count
};
struct Tree {
    p: vec4<f32>,            // from the camera (m), scale
    q: vec4<f32>,            // yaw, width, fade (1 drawn), gust
    r: vec4<u32>,            // archetype, (sun vis, sky vis, canopy sky, phase) unorm8, air through rg, (through b, scattered r)
    s: vec4<u32>,            // air scattered gb, buckets (camera | near cascade), lod, buckets (far cascade | blend): 16 bits, 0xffff none
    t: vec4<u32>,            // index in each bucket
};
struct Counters { trees: atomic<u32>, overflow: atomic<u32>, near: atomic<u32>, pad1: u32, buckets: array<atomic<u32>, ${FOREST_MAX_BUCKETS}> };
// The last 24 counters (past every draw bucket): trees about the camera by ring and sector (the forest's air).
const ENCLOSURE_BASE: u32 = ${FOREST_ENCLOSURE_BASE}u;
const NO_BUCKET: u32 = 0xFFFFu;
`;

/**
 * The camera-independent tree decision of a lattice candidate: species from the stand's shares, size class, and
 * acceptance at the Boolean-model density that realizes the stand's cover with these crowns. Shared by the placement and
 * the obstacle writer (trunks), so both see the same trees. Needs the ecology read (withPatch), the forest field, and
 * \`stands\`, \`archetypes\` bound by the includer.
 */
export function buildForestTreeWGSL({ speciesAges, variants }) {
    return /* wgsl */`
const VARIANTS: u32 = ${variants}u;
// Per species: shares of young trees, old trees and snags (species.js speciesAges); archetype variants by form
// (species.js FORMS): 0, 1 mature, 2 young, 3 old, 4 snag.
const AGES = array<vec3<f32>, ${speciesAges.length}>(${speciesAges.map(a => `vec3<f32>(${a.map(x => x.toFixed(3)).join(', ')})`).join(', ')});
// Per species: 1 for a shrub (hazel): sized by itself, not by the stand's canopy top, and denser by its own crown.
const SHRUB = array<u32, ${speciesShrubs().length}>(${speciesShrubs().map(x => `${x}u`).join(', ')});
const FORM_YOUNG: u32 = 2u;
// The widest spread of a tree in a closed stand (forestTreeAt), and the stand's mean over its trees (mature trees, the
// cover's makers, spread; young ones do not).
const FOREST_SPREAD: f32 = 1.25;
fn forestSpreadMean(cover: f32) -> f32 { return mix(1.0, FOREST_SPREAD, smoothstep(0.45, 0.8, cover)); }
const FORM_OLD: u32 = 3u;
const FORM_SNAG: u32 = 4u;
const FOREST_STAND_ROWS: u32 = ${FOREST_STAND_ROWS}u;
fn speciesPick(stand: u32, u: f32) -> u32 {
    let x = u32(u * 65535.0);
    var last = 0xFFFFu;
    for (var i = 0u; i < 8u; i++) {
        let e = stands[stand * FOREST_STAND_ROWS + i / 4u][i % 4u];
        if (e == 0xFFFFFFFFu) { break; }
        last = e >> 16u;
        if (x < (e & 0xFFFFu)) { break; }
    }
    return last;
}
// The stand at a place (the ecology writer's pick, ecologyWriter.wgsl.js) within the ecosystem the field names (hint),
// picked at the place itself: a tile's texels choose at their middles, so coarse and fine tiles would disagree. Trees and
// the canopy mesh's coarse levels pick alike, so a wood keeps its colour from its trees to kilometres.
fn forestStandAt(hint: u32, world: vec3<f32>) -> u32 {
    var stand = hint;
    if (stands[hint * FOREST_STAND_ROWS + 3u].x != 0xFFFFFFFFu) {
        let pick = u32(ecoStandPick(world) * 65535.0);
        for (var i = 0u; i < 8u; i++) {
            let e = stands[hint * FOREST_STAND_ROWS + 3u + i / 4u][i % 4u];
            if (e == 0xFFFFFFFFu) { break; }
            stand = e >> 16u;
            if (pick < (e & 0xFFFFu)) { break; }
        }
    }
    return stand;
}
// The ecology field at a point from tiles no deeper than \`maxDepth\` (the finest made at or above it). Trees decide
// from one depth, so a tile refining near the camera never changes them (ecologyAtPatch takes the finest loaded).
fn ecologyAtPatchDepth(face: u32, p: vec2<u32>, f: vec2<f32>, maxDepth: u32) -> EcologySample {
    for (var k = 0u; k < 12u && k <= ground.tables.y; k++) {
        let depth = ground.tables.y - k;
        if (depth > maxDepth) { continue; }
        let shift = GROUND_LEVELS + k;
        let t = p >> vec2<u32>(shift);
        let layer = groundLookupLayer(face, depth, t.x, t.y);
        if (layer < 0) { continue; }
        let l = layer & 4095;
        let record = ecologyLayers[l];
        let key = groundTileKey(face, depth, t.x, t.y);
        if (record.x != key.x || record.y != key.y || (record.z & 3u) != 2u) { continue; }
        return ecologyAtLayer(l, groundInTile(p, shift, f));
    }
    // That depth not resident here (the quadtree keeps what it draws): the finest there is, rather than no forest.
    return ecologyAtPatch(face, p, f);
}
// Tiles four levels above the deepest (32 m texels at the game's planet): stands are hundreds of metres across.
const FOREST_ECO_UP: u32 = 4u;
struct ForestTree { ok: bool, c: ForestCandidate, archetype: u32, species: u32, scale: f32, height: f32, under: bool, cover: f32, eco: EcologySample, form: u32, width: f32 };
fn forestTreeAt(face: u32, cell: vec2<u32>, k: u32, patchLevel: u32, radius: f32, density: f32) -> ForestTree {
    var t: ForestTree;
    t.ok = false;
    let c = forestCandidate(face, cell, k, 2u, patchLevel);
    t.c = c;
    let eco = ecologyAtPatchDepth(face, c.patchCoord, c.fraction, ground.tables.y - min(FOREST_ECO_UP, ground.tables.y));
    t.eco = eco;
    if (eco.status == ECO_UNKNOWN || eco.suitability <= 0.0 || eco.standHint == 0u || eco.standHint >= 65535u) { return t; }
    let uv = (vec2<f32>(c.patchCoord) + c.fraction) / f32(1u << patchLevel);
    let dir = normalize(ecoFaceDirection(face, uv));
    let stand = forestStandAt(eco.standHint, dir * radius);
    let species = speciesPick(stand, u01(ecoDraw(c.hash, 2u)));
    if (species == 0xFFFFu) { return t; }
    let canopy = forestCanopy(dir, radius, eco.suitability, bitcast<vec4<f32>>(stands[stand * FOREST_STAND_ROWS + 2u]), 0.0);
    if (canopy.x <= 0.005) { return t; }
    // Its age: young (saplings to poles, under the canopy or in its gaps), a snag (dead, broken), old (taller, wider,
    // crooked) or mature (one of two). Height by age, as a share of the stand's top.
    let ages = AGES[min(species, ${speciesAges.length - 1}u)];
    let su = u01(ecoDraw(c.hash, 4u));
    let hu = u01(ecoDraw(c.hash, 6u));
    var form = ecoDraw(c.hash, 3u) % 2u;
    var heightFactor = mix(0.78, 1.1, hu);
    if (su < ages.x) { form = FORM_YOUNG; heightFactor = mix(0.09, 0.55, pow(su / max(ages.x, 1e-4), 0.8)); }
    else if (su < ages.x + ages.z) { form = FORM_SNAG; heightFactor = mix(0.3, 0.85, hu); }
    else if (su < ages.x + ages.z + ages.y) { form = FORM_OLD; heightFactor = mix(1.0, 1.2, hu); }
    // Stunted (a stand whose canopy tops out low: a bog's pines, the treeline's birches): a third of its trees grow as
    // young ones do, branched to the ground, at the stand's height; the rest are old trees kept small (thin, sparse
    // crowns, as a bog's pines are); more of them dead.
    let stunted = 1.0 - smoothstep(8.0, 14.0, canopy.y);
    var stuntedTree = false;
    if (stunted > 0.0 && form != FORM_YOUNG) {
        let sv = u01(ecoDraw(c.hash, 17u));
        if (sv < 0.08 * stunted) { form = FORM_SNAG; heightFactor = mix(0.5, 1.0, hu); }
        else if (sv < 0.35 * stunted) { form = FORM_YOUNG; heightFactor = mix(0.55, 1.05, hu); stuntedTree = true; }
    }
    let shrub = SHRUB[min(species, ${speciesShrubs().length - 1}u)] == 1u;
    // Under a closed canopy few saplings make it: young trees stand mostly in its gaps and at its edges, and the floor
    // under the roof stays open (they come on top of the canopy's density, which is left as it is).
    if (form == FORM_YOUNG && !stuntedTree && !shrub && u01(ecoDraw(c.hash, 19u)) >= mix(1.0, 0.25, smoothstep(0.45, 0.8, canopy.x))) { return t; }
    let under = (form == FORM_YOUNG && !stuntedTree) || form == FORM_SNAG || shrub;
    let archetype = species * VARIANTS + form;
    let A0 = archetypes[archetype * 2u];
    // A shrub stands its own height (its form's), under the canopy; a tree's is a share of the stand's top.
    let height = select(canopy.y * heightFactor, A0.x * mix(0.8, 1.2, hu), shrub);
    // Boolean-model density realizing the cover with the mature crowns: lambda = -ln(1 - cover) / crown area; young
    // trees and snags come on top of it. The crown is the area the mature tree hides seen from above as drawn (its
    // impostor's: ForestPass topView), so the trees hide the cover with as few stems as their crowns allow. (With the
    // radius the foliage fills, half that area for a spruce, and half as many trees again, a spruce wood stood a stem
    // every three square metres.) A shrub by its own crown, a little widened: a thicket, not a carpet.
    let M0 = archetypes[species * VARIANTS * 2u];
    // A tree grown in a closed stand spreads wider (crown and trunk alike, the draw's width): the stand's roof from fewer,
    // stouter stems, the floor between them open.
    let spread = select(mix(1.0, FOREST_SPREAD, smoothstep(0.45, 0.8, canopy.x)), 1.0, shrub || form == FORM_YOUNG);
    let crown = select(archetypes[species * VARIANTS * 2u + 1u].w * canopy.y / M0.x * forestSpreadMean(canopy.x), M0.y * 1.4, shrub);
    let lambda = -log(1.0 - min(canopy.x, 0.97)) / (3.14159 * crown * crown) / (1.0 - ages.x - ages.z) * density;
    let area = forestCellArea(cell, 2u, patchLevel, radius);
    if (u01(ecoDraw(c.hash, 5u)) >= lambda * area / 2.0) { return t; }
    t.ok = true; t.archetype = archetype; t.species = species; t.height = height; t.scale = height / A0.x; t.under = under; t.cover = canopy.x;
    t.form = form;
    t.width = mix(0.85, 1.15, u01(ecoDraw(c.hash, 7u))) * spread;
    return t;
}
`;
}

/** speciesAges: per species index, the shares of young trees, old trees and snags (species.js speciesAges). */
export function buildForestPlaceWGSL({ field, speciesAges, variants }) {
    return /* wgsl */`
${ECOLOGY_LATTICE_WGSL}
${buildForestFieldWGSL(field)}
${buildDrawnGroundWGSL({ frame: [0, 1], loaded: [0, 2], visible: [0, 3], height: [0, 4] })}
${buildEcologyReadWGSL({ a: [0, 5], b: [0, 6], layers: [0, 7], withPatch: true, nearShadowCode: buildForestShadowWGSL({ frame: [0, 19], map: [0, 20], sampler: [0, 21] }) })}
${buildWindWGSL({ binding: [0, 10] })}
${buildTerrainLightWGSL(0, 14, 15)}
${AIR_FRAME_WGSL}
@group(0) @binding(16) var<uniform> air: AirFrame;
@group(0) @binding(17) var airTable: texture_2d_array<f32>;
@group(0) @binding(18) var clampSampler: sampler;
${AIR_READ_WGSL}
${buildHiZWGSL({ frame: [0, 22], map: [0, 13] })}
${FOREST_COMMON_WGSL}
@group(0) @binding(0) var<uniform> forest: ForestFrame;
@group(0) @binding(8) var<storage, read_write> trees: array<Tree>;
@group(0) @binding(9) var<storage, read_write> counters: Counters;
// Per stand id: (species << 16 | cumulative share) x4 (0xffffffff: none), its canopy (f32 bits), its ecosystem's stands.
@group(0) @binding(11) var<storage, read> stands: array<vec4<u32>>;
// Per archetype: (height, crown radius, sphere centre y, sphere radius), (trunk radius, species, 0, 0).
@group(0) @binding(12) var<storage, read> archetypes: array<vec4<f32>>;

${buildForestTreeWGSL({ speciesAges, variants })}

fn inFrustum(c: vec3<f32>, r: f32) -> bool {
    for (var i = 0; i < 6; i++) { if (dot(forest.planes[i].xyz, c) + forest.planes[i].w < -r) { return false; } }
    return true;
}
// Whether a tree's shadow can fall in view: the capsule its crown sweeps along the sun's rays to the ground, against
// the camera's frustum. (The near cascade is drawn every frame, so a caster whose shadow
// lies wholly behind the camera is left out.)
fn shadowInView(c: vec3<f32>, base: vec3<f32>, up: vec3<f32>, height: f32, r: f32) -> bool {
    let s = forest.sunDir.xyz;
    let sunUp = max(dot(s, up), 0.05);
    // The crown's sphere swept away from the sun until it is a radius under the ground (the whole of its shadow volume:
    // trunks, ground and anything between that it shades).
    let end = c - s * ((dot(c - base, up) + r) / sunUp);
    for (var i = 0; i < 6; i++) {
        let pl = forest.planes[i];
        if (dot(pl.xyz, c) + pl.w < -r && dot(pl.xyz, end) + pl.w < -r) { return false; }
    }
    return true;
}
fn inCascade(clip: mat4x4<f32>, c: vec3<f32>, rClip: f32) -> bool {
    let q = clip * vec4<f32>(c, 1.0);
    return all(abs(q.xy) <= vec2<f32>(1.0 + rClip)) && q.z > -rClip && q.z < 1.0 + rClip;
}
@compute @workgroup_size(64)
fn place(@builtin(global_invocation_id) id: vec3<u32>) {
    let fi = id.z;
    if (fi >= ground.tables.x) { return; }
    let F = ground.faces[fi];
    let face = u32(F.anchor.z);
    // Every tree to the reach, at full density; past fadeStart they dither out as the canopy mesh dithers in.
    let outer = forest.bands.x;
    let half = i32(ceil(outer / (F.dv.w * 2.0))) + 1;
    let gridWidth = u32(2 * half + 1);
    if (id.x >= gridWidth * gridWidth) { return; }
    let block = F.anchor.xy / 2 + vec2<i32>(i32(id.x % gridWidth) - half, i32(id.x / gridWidth) - half);
    let patchLevel = ground.tables.y + GROUND_LEVELS;
    let maxBlock = i32((1u << patchLevel) / 2u);
    if (any(block < vec2<i32>(0)) || any(block >= vec2<i32>(maxBlock))) { return; }
    let cell = vec2<u32>(block);
    for (var k = 0u; k < 2u; k++) {
        let c = forestCandidate(face, cell, k, 2u, patchLevel);
        let d = vec2<f32>(vec2<i32>(c.patchCoord) - F.anchor.xy) + c.fraction;
        // Cheap first test, along the ground (the camera may stand hundreds of metres over sea level).
        let rough = groundPlace(F, d, 0.0);
        let horizontal = length(rough.rel - ground.up.xyz * dot(rough.rel, ground.up.xyz));
        if (horizontal >= outer) { continue; }
        let tree = forestTreeAt(face, cell, k, patchLevel, forest.camPlanet.w, forest.misc.y);
        if (!tree.ok) { continue; }
        let eco = tree.eco;
        let archetype = tree.archetype;
        let scale = tree.scale;
        let under = tree.under;
        let A0 = archetypes[archetype * 2u];
        let surface = groundDrawnAt(face, c.patchCoord, c.fraction);
        if (surface.status == GROUND_NONE || surface.height <= forest.misc.x) { continue; }
        let place = groundPlace(F, d, surface.height);
        let up = normalize(place.up);
        // Into the canopy mesh by distance (ForestCanopyLayer dithers in where this dithers out).
        // Into the canopy mesh tree by tree: a tree goes when the fade passes its rank (the 4 bits the canopy mesh
        // keeps with its crown, ForestCanopyLayer splat), and the mesh shows that crown from then on. No dither.
        let fade = 1.0 - smoothstep(forest.bands.y, outer, length(place.rel + up * (0.6 * tree.height)));
        let rank = (f32(ecoDraw(tree.c.hash, 11u) & 15u) + 0.5) / 16.0;
        if (rank >= fade) { continue; }
        // How much forest stands about the camera (its air: ForestAtmosphere.js).
        // The forest about the camera, for its air (ForestAtmosphere.js): trees by direction (8 sectors about the
        // camera's up) and distance (0-40, 40-100, 100-200 m), while the camera stands among them (not over the canopy).
        {
            let cu = normalize(forest.camPlanet.xyz);
            let vert = dot(place.rel, cu);
            let hv = place.rel - cu * vert;
            let hd = length(hv);
            if (!under && vert > -30.0 && hd < 200.0) {
                let pole = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(cu.y) > 0.9);
                let ce = normalize(cross(pole, cu));
                let cn = cross(cu, ce);
                let sector = u32(floor((atan2(dot(hv, cn), dot(hv, ce)) / 6.2831853 + 0.5) * 8.0)) % 8u;
                let ring = select(select(2u, 1u, hd < 100.0), 0u, hd < 40.0);
                atomicAdd(&counters.buckets[ENCLOSURE_BASE + ring * 8u + sector], 1u);
            }
        }
        let width = tree.width;
        let A1 = archetypes[archetype * 2u + 1u];
        let radius = A0.w * scale * max(width, 1.0);
        let center = place.rel + up * (A0.z * scale);
        let distC = length(center);
        // Camera: frustum, then the last frame's depth; a LOD by projected size.
        var mainBucket = NO_BUCKET;
        var blendBucket = NO_BUCKET;
        // A continuous LOD: thresholds by projected size (the impostor's also by the meshes' reach), a band of 25 % about
        // each in which the tree is in both buckets and the two draws split its pixels (forestDraw.wgsl.js lodKeep).
        let px = radius / max(distC * forest.lod.x, 1e-4);
        let T = vec3<f32>(forest.lod.y, forest.lod.z, max(forest.lod.w, radius / (forest.bands.w * forest.lod.x)));
        var lodF = 3.0;
        for (var li = 0; li < 3; li++) {
            let hiPx = T[li] * 1.25; let loPx = T[li] / 1.25;
            if (px >= hiPx) { lodF = f32(li); break; }
            if (px > loPx) { lodF = f32(li) + smoothstep(hiPx, loPx, px); break; }
        }
        // Between two LODs a tree takes one of them by its own rank: each tree is drawn once, switching at its own
        // distance (spread over the band), not dithered.
        let lod = min(u32(floor(lodF)) + select(0u, 1u, fract(lodF) > u01(ecoDraw(tree.c.hash, 12u))), 3u);
        if (inFrustum(center, radius) && !hizOccluded(center, radius)) {
            mainBucket = archetype * 4u + lod;
        }
        // Shadow casters.
        let A = forest.counts.x;
        var c0 = NO_BUCKET; var c1 = NO_BUCKET;
        if (forestShadowFrame.controls.x > 0.0) {
            // The near cascade: LOD1 meshes for the nearest trees, LOD2 past LOD 1.5 (the far cascade's unused LOD2 bucket).
            if (inCascade(forestShadowFrame.clip0, center, radius / forestShadowFrame.extra.x) && lodF < 2.5
                && shadowInView(center, place.rel, up, tree.height, radius)) {
                c0 = select(4u * A + archetype, 5u * A + archetype * 2u, lodF >= 1.5);
            }
            if (forestShadowFrame.extra.z > 0.5 && inCascade(forestShadowFrame.clip1, center, radius / forestShadowFrame.extra.y)) { c1 = 5u * A + archetype * 2u + 1u; }
        }
        if (mainBucket == NO_BUCKET && c0 == NO_BUCKET && c1 == NO_BUCKET) { continue; }
        let index = atomicAdd(&counters.trees, 1u);
        if (index >= forest.counts.z) { atomicAdd(&counters.overflow, 1u); continue; }
        var local = vec4<u32>(0u);
        if (mainBucket != NO_BUCKET) { local.x = atomicAdd(&counters.buckets[mainBucket], 1u); }
        if (blendBucket != NO_BUCKET) { local.w = atomicAdd(&counters.buckets[blendBucket], 1u); }
        if (c0 != NO_BUCKET) { local.y = atomicAdd(&counters.buckets[c0], 1u); }
        if (c1 != NO_BUCKET) { local.z = atomicAdd(&counters.buckets[c1], 1u); }
        // Light at the tree: the land light (mountains' shade), the realized canopy over it (its lower crown's sky).
        let land = landLightAt(forest.camPlanet.xyz + place.rel, clampSampler);
        // Under a closed canopy the sky reaching the lower crowns and trunks is a fifth or so of the open sky's.
        let canopySky = 1.0 - 0.8 * tree.cover;
        var through = vec3<f32>(1.0); var scattered = vec3<f32>(0.0);
        if (mainBucket != NO_BUCKET) {
            let altitude = length(forest.camPlanet.xyz + center) - forest.camPlanet.w;
            let toEye = -center / max(distC, 1e-3);
            // The sun's light on the air as the terrain's haze takes it (TerrainAir sunOnPath: the atmosphere's sun, not
            // the scene's): the scene's sun times bands.z.
            let airSun = forest.sun.rgb * forest.bands.z;
            scattered = throughAir(vec3<f32>(0.0), altitude, distC, toEye, forest.sunDir.xyz, airSun);
            through = throughAir(vec3<f32>(1.0), altitude, distC, toEye, forest.sunDir.xyz, airSun) - scattered;
        }
        let yaw = u01(ecoDraw(c.hash, 9u)) * 6.2831853;
        var t: Tree;
        t.p = vec4<f32>(place.rel, scale);
        t.q = vec4<f32>(yaw, width, 1.0, windGust(place.rel));
        t.r = vec4<u32>(archetype, pack4x8unorm(vec4<f32>(saturate(land.x), saturate(land.y), canopySky, u01(ecoDraw(c.hash, 10u)))),
            pack2x16float(through.rg), pack2x16float(vec2<f32>(through.b, scattered.r)));
        // Its buckets, 16 bits each (in local's order: camera, near cascade | far cascade, blend).
        t.s = vec4<u32>(pack2x16float(scattered.gb), mainBucket | (c0 << 16u), bitcast<u32>(lodF), c1 | (blendBucket << 16u));
        t.t = local;
        trees[index] = t;
    }
}
`;
}

/** Prefix and scatter: their own layout (counters, trees, lists, draws, indirect args, dispatch). */
export const FOREST_PACK_WGSL = /* wgsl */`
${FOREST_COMMON_WGSL}
@group(0) @binding(0) var<uniform> forest: ForestFrame;
@group(0) @binding(1) var<storage, read_write> counters: Counters;
@group(0) @binding(2) var<storage, read> trees: array<Tree>;
@group(0) @binding(3) var<storage, read_write> lists: array<u32>;
// Per draw (256 bytes apart): (list base, count, archetype, lod), mesh box min, box size (the vertex shader's).
@group(0) @binding(4) var<storage, read_write> draws: array<vec4<u32>>;
// Per bucket, three indirect draws (a mesh's bark, foliage and needle parts; an impostor uses the first):
// indexCount|vertexCount, instanceCount, firstIndex, baseVertex, firstInstance.
@group(0) @binding(5) var<storage, read_write> args: array<u32>;
@group(0) @binding(6) var<storage, read_write> dispatch: array<u32>;
// The forest about the camera, smoothed over frames: [0] how far the camera stands among trees (0..1), [1..8] how
// enclosed each direction is (8 sectors about its up, from east toward north).
@group(0) @binding(7) var<storage, read_write> ambience: array<f32>;
// A ring of a sector filled as a closed stand fills it (about 0.04 trees per m^2): 0..1.
fn ringFill(count: u32, area: f32) -> f32 { return smoothstep(0.12 * area * 0.04, 0.55 * area * 0.04, f32(count)); }

@compute @workgroup_size(1)
fn prefix() {
    var base = 0u;
    let n = forest.counts.w;
    let total = min(atomicLoad(&counters.trees), forest.counts.z);
    let capacity = arrayLength(&lists);
    for (var b = 0u; b < n; b++) {
        let count = atomicLoad(&counters.buckets[b]);
        let fit = min(count, capacity - min(base, capacity));
        draws[b * 16u].x = base;
        draws[b * 16u].y = fit;
        args[b * 15u + 1u] = fit; args[b * 15u + 6u] = fit; args[b * 15u + 11u] = fit;
        base += count;
    }
    dispatch[0] = (total + 63u) / 64u; dispatch[1] = 1u; dispatch[2] = 1u;
    // A direction is enclosed when trees stand close by in it and go on deep into it; the camera is among trees when
    // they stand close all about it.
    var among = 0.0;
    for (var s = 0u; s < 8u; s++) {
        let f0 = ringFill(atomicLoad(&counters.buckets[ENCLOSURE_BASE + s]), 628.0);
        let f1 = ringFill(atomicLoad(&counters.buckets[ENCLOSURE_BASE + 8u + s]), 3299.0);
        let f2 = ringFill(atomicLoad(&counters.buckets[ENCLOSURE_BASE + 16u + s]), 11781.0);
        ambience[1u + s] = mix(ambience[1u + s], f0 * (0.35 + 0.65 * (0.45 * f1 + 0.55 * f2)), 0.08);
        among += f0;
    }
    ambience[0] = mix(ambience[0], among / 8.0, 0.08);
}

@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id: vec3<u32>) {
    let total = min(atomicLoad(&counters.trees), forest.counts.z);
    if (id.x >= total) { return; }
    let t = trees[id.x];
    let capacity = arrayLength(&lists);
    for (var k = 0u; k < 4u; k++) {
        let b = (select(t.s.y, t.s.w, k >= 2u) >> (16u * (k & 1u))) & 0xFFFFu;
        if (b == NO_BUCKET) { continue; }
        let base = draws[b * 16u].x;
        let local = t.t[k];
        if (local >= draws[b * 16u].y) { continue; }
        let at = base + local;
        if (at < capacity) { lists[at] = id.x; }
    }
}
`;
