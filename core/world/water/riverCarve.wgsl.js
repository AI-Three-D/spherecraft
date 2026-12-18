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
// fieldLevelFadeM: in the river field's pages, water standing this far (m) under the lake's level is not its basin
// (riverCarveLakeBed_d).
// beachSlope: off a shore flatter than a beach the bed still falls as a beach does (m/m), by its distance from the
// shore (owner o02, 2026-12-18: by the ground's depth alone, depth steep x w, a lake over flat ground was centimetres
// deep for tens of metres: the neck between its basins, its through-flow, a film over grass the distant ground's
// triangles stood through, two ponds where one lake ran on). The distance is w over the ground's slope, and where that
// vanishes (a basin's floor, a saddle, a valley's axis) over a bowl's of curvature flatCurvature (1/m): by the slope
// alone the bed fell to depthM at every such point, pits and slots in the lake's floor.
export const LAKE_BED = Object.freeze({ steep: 6, beachSlope: 0.08, flatCurvature: 3e-4, depthPerSize: 0.05, depthRangeM: [3, 20], shoreSlope: 0.05, fieldLevelFadeM: [0.03, 0.3] });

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
    let f = riverFieldAt(unitDir);
    var h = hd;
    if (f.found) { h += vec4<f32>(f.value.x, f.grad) / maxTerrainHeightM(); }
    return riverCarveLakeBed_d(h, hd, f, unitDir);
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
    // Away from a river's water a dip may go under its level (the held bank slopes away from it): the field draws
    // only water connected to the river's, and such a hollow stays dry. A lake's sheet draws its level wherever the
    // ground is under it within its mask (nearWaterSurface.wgsl.js), connected or not: there the dips that went under
    // it filled, round sheets of water over the meadow beside the lake (owner n1, 2026-12-18). Within a lake's mask
    // dry ground keeps over its level, however far from its shore.
    var slopeAway = ${MICRO_LEVEL_SLOPE.toFixed(2)};
    if (!f.found) {
        let lake = riverCarveLakeAt(unitDir);
        if (!lake.found) { return microM; }
        // The shore is the ground's own contour at the level (LAKE_BED): its distance, height over shoreSlope.
        f.found = true; f.value = vec4<f32>(0.0, lake.level, (lake.level - heightM) / ${LAKE_BED.shoreSlope.toFixed(3)}, 0.0);
        slopeAway = 0.0;
    }
    let d = heightM - f.value.y;
    let out = max(-f.value.z, 0.0);
    // The height from the level, grown by the bank's slope beyond the water's edge.
    let e = abs(d) + ${MICRO_LEVEL_SLOPE.toFixed(2)} * out;
    var held: f32;
    if (f.value.z < 0.0) {
        // Dry: a dip stops short of the water's level (a bump is the land's own).
        let room = max(d + slopeAway * out - ${MICRO_LEVEL_MARGIN_M.toFixed(2)}, 0.0);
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
fn riverCarveLakeBed_d(hd: vec4<f32>, nat: vec4<f32>, f: RiverFieldSample, dir: vec3<f32>) -> vec4<f32> { return hd; }`}
${bankDetail ? `${createWaterLookupWgsl(RIVER_CARVE_GROUP, RIVER_CARVE_BINDINGS)}
@group(${RIVER_CARVE_GROUP}) @binding(${RIVER_CARVE_BINDINGS.sampler}) var riverCarveLakeSampler: sampler;

fn riverCarveShoreEnabled() -> bool { return waterParams.bank.w > 0.0 && waterParams.enabled != 0u; }

// The bed (the shared mud) under all the water the field or a lake holds, and on past the waterline onto the land,
// where it gives way to the ground about it over a band whose start and width vary along the shore (broad noise,
// variation) and whose edge is ragged (fine noise, edge). inlandM: metres from the waterline onto the land (negative
// in the water). Before (owner 2026-10-25, 10-29: "the visible waterline stays grassy") the bed began 0.05-0.45 m
// under the water, so every shallow margin kept the land's cover under its water: grass standing in the river and
// the river read as spilled over the meadow (owner n3, n6), a mire's ground mottling its bed, its shallows (n4),
// a lake's rim a sheet of water over grass (n1). Owner 2026-12-18: the bed under the water, carried onto the land
// and blended into the terrain over a noise-varied width.
// lobe (0..1, mid-scale noise along the shore): where it is high the band reaches out up to lobeScale times as far
// (a bar of the bed's mud and gravel running up the land, owner 2026-12-19: "more organic and varying, 2-3x further
// in some spots"); its edge rags at two scales.
fn riverCarveShoreProfile(inlandM: f32, depthM: f32, variation: f32, edge: f32, lobe: f32) -> vec3<f32> {
    let v = clamp(0.5 + 0.5 * variation, 0.0, 1.0);
    let reach = 1.0 + (${RIVER_SECTION.shore.lobeScale.toFixed(2)} - 1.0) * smoothstep(0.55, 0.9, lobe);
    let start = (mix(${RIVER_SECTION.shore.landStartM[0].toFixed(2)}, ${RIVER_SECTION.shore.landStartM[1].toFixed(2)}, v) + ${RIVER_SECTION.shore.edgeM.toFixed(2)} * edge) * reach;
    let width = mix(${RIVER_SECTION.shore.landWidthM[0].toFixed(2)}, ${RIVER_SECTION.shore.landWidthM[1].toFixed(2)}, 1.0 - v) * reach;
    return vec3<f32>(1.0 - smoothstep(start, start + width, inlandM), 0.0, 0.0);
}
// Broad noise varies the band along a shore (tens of metres).
fn riverCarveShoreVariation(dir: vec3<f32>) -> f32 {
    let R = waterParams.planetRadius;
    let nReach = waterBankNoise((dir.x + dir.z * 0.31) * R * 0.08, (dir.y + dir.z * 0.73) * R * 0.08, 101.0).x;
    let nBlend = waterBankNoise((dir.y + dir.x * 0.47) * R * 0.1, (dir.z + dir.x * 0.29) * R * 0.1, 113.0).x;
    return 0.65 * nReach + 0.35 * nBlend;
}
// Fine noise rags its edge (a few metres, and under a metre).
fn riverCarveShoreEdge(dir: vec3<f32>) -> f32 {
    let R = waterParams.planetRadius;
    return 0.75 * waterBankNoise((dir.x + dir.y * 0.43) * R * 0.9, (dir.z + dir.x * 0.61) * R * 0.9, 127.0).x
        + 0.4 * waterBankNoise((dir.y + dir.z * 0.37) * R * 3.1, (dir.x + dir.y * 0.53) * R * 3.1, 131.0).x;
}
// Mid-scale noise (lobes some 15-30 m along the shore), 0..1.
fn riverCarveShoreLobe(dir: vec3<f32>) -> f32 {
    let R = waterParams.planetRadius;
    return 0.5 + 0.5 * waterBankNoise((dir.z + dir.x * 0.29) * R * 0.17, (dir.y + dir.z * 0.41) * R * 0.17, 137.0).x;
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
    let variation = riverCarveShoreVariation(dir);
    let edge = riverCarveShoreEdge(dir);
    let lobe = riverCarveShoreLobe(dir);
    if (field.found) { w = riverCarveShoreProfile(-field.value.z, field.value.y - heightM, variation, edge, lobe); }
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
    return max(w, riverCarveShoreProfile(-fromShore, lake.level - heightM, variation, edge, lobe) * lake.cover);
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
// The bed under the level: the natural ground's depth w there made depthM (1 - exp(-X / depthM)), X steep w or a
// beach's fall from the shore (beachSlope); the shore unmoved. hd: the ground with the rivers' cuts (f: the river
// field there), nat: before them.
// The basin is the natural ground's: taken on the cut ground, every channel under a lake's level came out steep times
// as deep, a moat running out into the lake (owner o01, 2026-12-17) and a trench through an outlet past the lake's
// water, where the near simulation drained the river's water down to the trench's own sill, a step across the outlet
// (o15). In the field's pages the lake deepens only the water the field holds at its level: an outlet's river, a
// hollow left dry behind a crest, ground beside a river lower than the lake keep their ground (the field's water and
// shores were solved on it). A river's cut deeper than the basin stays.
fn riverCarveLakeBed_d(hd: vec4<f32>, nat: vec4<f32>, f: RiverFieldSample, dir: vec3<f32>) -> vec4<f32> {
    let lake = riverCarveLakeAt(dir);
    if (!lake.found) { return hd; }
    let H = maxTerrainHeightM();
    let w = lake.level - nat.x * H;
    if (w <= 0.0) { return hd; }
    var share = 1.0;
    if (f.found) {
        share = smoothstep(-1.0, 0.0, f.value.z) * smoothstep(lake.level - ${LAKE_BED.fieldLevelFadeM[1].toFixed(2)}, lake.level - ${LAKE_BED.fieldLevelFadeM[0].toFixed(2)}, f.value.y);
        if (share <= 0.0) { return hd; }
    }
    // The depth's measure X: steep w, or a beach's slope times the distance from the shore (w over the ground's slope
    // in m/m, the tangential gradient per radian over the radius; a bowl's where that vanishes).
    let g = nat.yzw - dir * dot(nat.yzw, dir);
    let slope = length(g) * H / waterParams.planetRadius;
    let dist = w / sqrt(slope * slope + 2.0 * w * ${P.flatCurvature.toExponential(2)});
    let X = max(${P.steep.toFixed(2)} * w, ${P.beachSlope.toFixed(3)} * dist);
    let e = exp(-X / lake.depthM);
    // d bed / d h ~ (X / w) e (w falls as h rises; the slope's own change over the ground left out).
    let bed = vec4<f32>(lake.level - lake.depthM * (1.0 - e), nat.yzw * H * (X / max(w, 1.0e-6)) * e) / H;
    let low = select(hd, bed, bed.x < hd.x);
    return mix(hd, low, share);
}`;
}
