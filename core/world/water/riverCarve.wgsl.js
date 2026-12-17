// core/world/water/riverCarve.wgsl.js
//
// Rivers in the terrain height function: the last step of
// calculateTerrainHeightD (earthLikeBase.wgsl.js) adds the baked river
// field's ground change Δ (riverField.js, riverField.wgsl.js), so every
// consumer of the height gets the same river: tiles at every LOD, normals,
// the water simulation's bed. The hydrology sampler compiles the terrain
// without it (the rivers are traced and the field baked on the natural
// terrain). Micro detail is held against the field's water level; bed
// materials follow the depth under it, and the lakes' own rule elsewhere.

import { createWaterCommonWgsl, createWaterLookupWgsl } from './waterWgsl.js';
import { RIVER_SECTION } from './riverSection.js';
import { createRiverFieldWgsl } from './riverField.wgsl.js';
import { RIVER_FIELD, RIVER_FIELD_LAKE_REACH_M } from './riverField.js';

// Group 1 of the terrain generator's pipelines (binding 0 is its biome uniform).
// lakes, masks and sampler: the lake lookup of the shore materials (bankDetail).
export const RIVER_CARVE_GROUP = 1;
export const RIVER_CARVE_BINDINGS = Object.freeze({ index: 1, params: 2, lakes: 7, masks: 8, sampler: 9 });
// Near water the micro detail may not cross its level (riverCarveMicroAt): at
// the water's edge a dip stops MICRO_LEVEL_MARGIN_M above the level and a bump
// as far below it, both rounded over MICRO_LEVEL_SOFT_M, and the detail fades
// out within MICRO_LEVEL_FADE_M (height) of the level, so the shoreline stays
// where the field put it (no puddles beside the channel, no islands in it).
// Away from the water the room grows by MICRO_LEVEL_SLOPE per metre: the held
// ground is a bank sloping away from the river at that slope, and gone within
// (detail height) / slope. A hold that faded out over a band of distance
// (8-16 m) instead stood the metre-high detail's dips up to the level within
// the band and let them fall to their own depth past it: a step along the
// river, a ledge or a rock wall parallel to its bank (owner o4, o6, 2026-12-16).
const MICRO_LEVEL_MARGIN_M = 0.1;
const MICRO_LEVEL_SOFT_M = 0.25;
const MICRO_LEVEL_FADE_M = 0.35;
const MICRO_LEVEL_SLOPE = 0.25;
// In the water a bump keeps under MICRO_WET_ROOM of the depth there, saturating towards it (small ones stay whole).
// The water drawn over it is the simulation's, not the field's level: rapids run shallower than baked (the level
// hold keeps their deficit, WhitewaterSim.js), 0.15-0.3 m, so a bump held MICRO_LEVEL_MARGIN_M under the level
// broke through as a flat sheet of bed, cut straight by the mesh (owner o1, the wedge below the rapid, 2026-12-17).
const MICRO_WET_ROOM = 0.5;
// A lake owns its basin, as a river its channel (owner 2026-12-17: lakes "much deeper"; no barely-underwater ground).
// Its shore stays where the ground before the micro relief meets its level (the ground the water was solved on); under
// the level that depth w grows to depthM (1 - exp(-steep w / depthM)): steep times as steep beside the shore, flat
// at depthM in the middle, depthM = depthPerSize x the square root of the lake's frame, within depthRangeM. The
// game's micro relief keeps to the level as at a river (riverCarveMicroAt), the ground's height over the level
// standing in for the distance from the shore over shoreSlope. The water solve never sees that relief (the window
// bake is the height function without it, 2.5-4.8 m on grass and forest): over centimetre-deep lakes it stood through
// as specks and islands, and its dips around the shore filled as a shotgun of puddles. A lake's mask is where its
// water may show (lakeMaskSdf.js), not its shore: as the shore it carved whole rectangles.
export const LAKE_BED = Object.freeze({ steep: 6, depthPerSize: 0.05, depthRangeM: [3, 20], shoreSlope: 0.05 });

/**
 * @param {object} [o]
 * @param {boolean} [o.enabled=true]  false: pass-through stubs (no bindings)
 * @param {boolean} [o.bankDetail=false] compile the shore materials
 * @returns {string} WGSL: riverCarveTerrain_d(hd, unitDir), riverCarveMicroAt(unitDir, heightM, microM), riverCarveShoreWeights(dir, heightM, slope)
 */
export function createRiverCarveWgsl({ enabled = true, bankDetail = false } = {}) {
    if (!enabled) {
        return /* wgsl */`
// Rivers off in this shader (riverCarve.wgsl.js).
fn riverCarveTerrain_d(hd: vec4<f32>, unitDir: vec3<f32>) -> vec4<f32> { return hd; }
fn riverCarveMicroAt(unitDir: vec3<f32>, heightM: f32, microM: f32) -> f32 { return microM; }
fn riverCarveShoreWeights(dir: vec3<f32>, heightM: f32, slope: f32) -> vec3<f32> { return vec3<f32>(0.0); }
fn riverCarveShoreEnabled() -> bool { return false; }
fn riverCarveShoreNoise(dir: vec3<f32>) -> f32 { return 0.0; }
`;
    }
    return /* wgsl */`
// ==================== Rivers in the terrain (core/world/water/riverCarve.wgsl.js) ====
${createWaterCommonWgsl(RIVER_CARVE_GROUP, RIVER_CARVE_BINDINGS)}
${createRiverFieldWgsl({ group: RIVER_CARVE_GROUP })}

fn riverCarveTerrain_d(hd: vec4<f32>, unitDir: vec3<f32>) -> vec4<f32> {
    if (!terrainFeatureOn(TF_WATER_CARVE)) { return hd; }
    let h = hd + riverFieldDelta_d(unitDir) / maxTerrainHeightM();
    return riverCarveLakeBed_d(h, unitDir);
}

fn riverMicroSmin(a: f32, b: f32, k: f32) -> f32 {
    let h = max(k - abs(a - b), 0.0) / k;
    return min(a, b) - h * h * k * 0.25;
}

// The per-tile micro detail (microM, m) at unitDir over ground at heightM (the ground before it). Which side of the
// shore a point is on is the field's (its signed distance), not heightM's: the oracle's meso detail is tens of metres,
// so ground under the level before it can be a ridge well over the water with it. Held as a bump in the water there
// (by heightM under the level), such ridges were cut down out to the field's pages and stood there in steps of
// several metres, straight along the pages' edges (owner o4, 2026-12-16).
fn riverCarveMicroAt(unitDir: vec3<f32>, heightM: f32, microM: f32) -> f32 {
    var f = riverFieldAt(unitDir);
    if (!f.found) {
        let lake = riverCarveLakeAt(unitDir);
        if (!lake.found) { return microM; }
        // The shore is the ground's own contour at the level (LAKE_BED): its distance, height over shoreSlope.
        f.found = true; f.value = vec4<f32>(0.0, lake.level, (lake.level - heightM) / ${LAKE_BED.shoreSlope.toFixed(3)}, 0.0);
    }
    let d = heightM - f.value.y;
    let out = max(-f.value.z, 0.0);
    // The height from the level, grown by the bank's slope beyond the water's edge.
    let e = abs(d) + ${MICRO_LEVEL_SLOPE.toFixed(2)} * out;
    var held: f32;
    if (f.value.z < 0.0) {
        // Dry: a dip stops short of the water's level (a bump is the land's own).
        let room = max(d + ${MICRO_LEVEL_SLOPE.toFixed(2)} * out - ${MICRO_LEVEL_MARGIN_M.toFixed(2)}, 0.0);
        held = -riverMicroSmin(-microM, room, ${MICRO_LEVEL_SOFT_M.toFixed(2)});
    } else {
        // Wet: a bump stays well under it, rounded (no flat top); a dip is deeper water.
        let room = ${MICRO_WET_ROOM.toFixed(2)} * max(-d, 0.0);
        held = select(microM, room * (1.0 - exp(-microM / max(room, 1e-4))), microM > 0.0);
    }
    // Near the level the detail toward it fades out (a dip on dry ground, a bump in the water); away from it (higher
    // land, deeper water) it never crosses the level and stays whole: faded too, a gully under the water was filled
    // up to the base's height, 5 m over its bed (o4).
    let toward = select((held < 0.0), (held > 0.0), (f.value.z >= 0.0));
    return held * select(1.0, smoothstep(0.0, ${MICRO_LEVEL_FADE_M.toFixed(2)}, e), toward);
}

${bankDetail ? lakeBedWgsl() : `struct RiverCarveLake { level: f32, F: f32, depthM: f32, found: bool, }
fn riverCarveLakeAt(dir: vec3<f32>) -> RiverCarveLake { return RiverCarveLake(0.0, 0.0, 0.0, false); }
fn riverCarveLakeBed_d(hd: vec4<f32>, dir: vec3<f32>) -> vec4<f32> { return hd; }`}
${bankDetail ? `${createWaterLookupWgsl(RIVER_CARVE_GROUP, RIVER_CARVE_BINDINGS)}
@group(${RIVER_CARVE_GROUP}) @binding(${RIVER_CARVE_BINDINGS.sampler}) var riverCarveLakeSampler: sampler;

fn riverCarveShoreEnabled() -> bool { return waterParams.bank.w > 0.0 && waterParams.enabled != 0u; }

// Mud belongs below the water: the visible waterline stays grassy, then
// the bed turns to the shared mud over submerged depth (owner 2026-10-25,
// 10-29); nothing on dry ground.
fn riverCarveShoreProfile(inlandM: f32, depthM: f32, variation: f32) -> vec3<f32> {
    let v = clamp(0.5 + 0.5 * variation, 0.0, 1.0);
    let start = mix(${RIVER_SECTION.shore.mudStartDepthM[0].toFixed(2)}, ${RIVER_SECTION.shore.mudStartDepthM[1].toFixed(2)}, v);
    let full = mix(${RIVER_SECTION.shore.mudFullDepthM[0].toFixed(2)}, ${RIVER_SECTION.shore.mudFullDepthM[1].toFixed(2)}, v);
    let mud = smoothstep(start, full, depthM) * (1.0 - smoothstep(0.0, 0.25, inlandM));
    return vec3<f32>(mud, 0.0, 0.0);
}
// Broad noise varies the depth of the submerged transition.
fn riverCarveShoreVariation(dir: vec3<f32>) -> f32 {
    let R = waterParams.planetRadius;
    let nReach = waterBankNoise((dir.x + dir.z * 0.31) * R * 0.08, (dir.y + dir.z * 0.73) * R * 0.08, 101.0).x;
    let nBlend = waterBankNoise((dir.y + dir.x * 0.47) * R * 0.1, (dir.z + dir.x * 0.29) * R * 0.1, 113.0).x;
    return 0.65 * nReach + 0.35 * nBlend;
}
// Broad noise of the regional lakes' shore material (surfaceCommon.wgsl.js).
fn riverCarveShoreNoise(dir: vec3<f32>) -> f32 {
    let R = waterParams.planetRadius;
    return waterBankNoise((dir.x + dir.z * 0.31) * R * 0.08, (dir.y + dir.z * 0.73) * R * 0.08, 927.0).x;
}
// Bed mud / rock (none) / reserved (zero). This controls existing splat
// materials; it neither paints a solid colour nor changes where water is.
// In the river field's pages by depth under its level within its connected
// water; elsewhere under a lake, distance from the waterline being depth
// over the ground's gradient (lakes without a solved shore count by level,
// looked up 3 m lower so the shore just above the water finds its lake).
fn riverCarveShoreWeights(dir: vec3<f32>, heightM: f32, slope: f32) -> vec3<f32> {
    if (!riverCarveShoreEnabled()) { return vec3<f32>(0.0); }
    // The river field's water and a lake's both: the more of each. In a field page only the field's
    // water counted, and a lake beside or under it whose drawn water the field's does not take in
    // had its bed end at the field's shoreline, a bright ring across the lake (r2 pond, 2026-12-16).
    let field = riverFieldAt(dir);
    var w = vec3<f32>(0.0);
    if (field.found) { w = riverCarveShoreProfile(-field.value.z, field.value.y - heightM, riverCarveShoreVariation(dir)); }
    let lake = waterLakeHitView(dir, heightM - 3.0, riverCarveLakeSampler, true);
    if (lake.level <= WATER_NO_LAKE) { return w; }
    // In the field's pages the field holds the lakes' water up to its own level, connected water
    // only (riverField.js: a hollow under a lake's level behind a crest stays dry): the lake's own
    // term there painted mud on dry ground, a brown wedge beside a river (owner 2026-12-16, o1).
    // It still marks a lake the field does not hold, standing over the field's level by more than
    // the reach it takes lakes in by (riverField.js RIVER_FIELD_LAKE_REACH_M). (Gated by the field's
    // level alone the wedge stayed: a dry texel takes its nearest water's level, there the river's, lower.)
    if (field.found && lake.level <= field.value.y + ${RIVER_FIELD_LAKE_REACH_M.toFixed(1)}) { return w; }
    let s = clamp(slope, 0.0, 0.99);
    let fromShore = (lake.level - heightM) / max(s / sqrt(1.0 - s * s), 0.02);
    return max(w, riverCarveShoreProfile(-fromShore, lake.level - heightM, riverCarveShoreVariation(dir)) * lake.cover);
}` : `fn riverCarveShoreEnabled() -> bool { return false; }
fn riverCarveShoreNoise(dir: vec3<f32>) -> f32 { return 0.0; }
fn riverCarveShoreWeights(dir: vec3<f32>, heightM: f32, slope: f32) -> vec3<f32> { return vec3<f32>(0.0); }`}
`;
}


// Lake beds (LAKE_BED): needs the lake lookup (bankDetail compiles it).
function lakeBedWgsl() {
    const P = LAKE_BED;
    return /* wgsl */`
struct RiverCarveLake { level: f32, F: f32, depthM: f32, found: bool, }
// One lake slot (1-based) at dir, if its water may show there (F: metres inside its mask's edge, lakeMaskSdf.js).
fn riverCarveLakeIn(slot: u32, dir: vec3<f32>) -> RiverCarveLake {
    let miss = RiverCarveLake(0.0, -1.0e9, 0.0, false);
    if (slot == 0u) { return miss; }
    let lake = waterLakes[slot - 1u];
    if (lake.maskLayer < 0 || lake.surfaceDepthRangeM >= 0.0) { return miss; }
    let k = dot(dir, lake.c);
    if (k <= 0.0) { return miss; }
    let R = waterParams.planetRadius;
    let uv = vec2<f32>((dot(dir, lake.e1) / k * R - lake.x0) / lake.sizeX, (dot(dir, lake.e2) / k * R - lake.y0) / lake.sizeY);
    if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { return miss; }
    let F = waterLakeMaskSampleSmooth(lake, uv, riverCarveLakeSampler) * 255.0 - 128.0;
    if (F <= lake.surfaceDepthRangeM) { return miss; }
    let depth = clamp(${P.depthPerSize.toFixed(3)} * sqrt(lake.sizeX * lake.sizeY), ${P.depthRangeM[0].toFixed(1)}, ${P.depthRangeM[1].toFixed(1)});
    return RiverCarveLake(lake.level, F, depth, true);
}
// The lake whose water may show at dir (the one deepest inside its mask).
fn riverCarveLakeAt(dir: vec3<f32>) -> RiverCarveLake {
    var best = RiverCarveLake(0.0, -1.0e9, 0.0, false);
    let n = waterParams.gridN;
    if (n == 0u) { return best; }
    let cell = waterDirToCell(dir, n);
    let count = waterLakeCandidateCount(cell);
    for (var k = 0u; k < count; k++) {
        let c = riverCarveLakeIn(waterLakeCandidate(cell, k), dir);
        if (c.found && c.F > best.F) { best = c; }
    }
    return best;
}
// The bed under the level: the ground's depth w there made depthM (1 - exp(-steep w / depthM)); the shore unmoved.
fn riverCarveLakeBed_d(hd: vec4<f32>, dir: vec3<f32>) -> vec4<f32> {
    let lake = riverCarveLakeAt(dir);
    if (!lake.found) { return hd; }
    let H = maxTerrainHeightM();
    let w = lake.level - hd.x * H;
    if (w <= 0.0) { return hd; }
    let e = exp(-${P.steep.toFixed(2)} * w / lake.depthM);
    // d bed / d h = steep e (w falls as h rises).
    return vec4<f32>(lake.level - lake.depthM * (1.0 - e), hd.yzw * H * ${P.steep.toFixed(2)} * e) / H;
}`;
}
