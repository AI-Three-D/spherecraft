// The forest as one mesh past its individual trees: a clipmap of the canopy over the ground (levels of 1, 2, 4 ... 128 m
// texels about the camera, to about 50 km), drawn as a displaced, terrain-following grid. A level draws where the finer
// one has no data (outside its square, or past where its texel is under a pixel), so a level that has not re-centred
// yet never leaves a hole: the coarser one covers it. Levels by distance so a texel stays about one to two pixels: the
// finest levels carry every tree's crown (splatted from the same forestTreeAt the trees are placed by, so a crown stands
// where its tree stood), the coarse ones the trees' statistics (their field's cover and top, their stand picked as they
// pick it): crowns over the cover's share of the ground, the ground between them blended through. Every level is lit
// as the trees and the terrain are (the land light, the ground's slope to the sun), so levels and the trees agree where
// one hands over to the next (tools/perf/forest/bandMatch.mjs measures it).
// It dithers in where the individual trees dither out (ForestPass reach) and out where the terrain's baked canopy takes
// over (forestCanopy.wgsl.js), and writes depth, so it hides the ground and what stands behind it (Hi-Z).
//
// A level is rebuilt when the camera has gone a quarter of its half span from its anchor (it moves by whole quads), or
// in place as the ecology fills in or the sun turns.
import { ECOLOGY_LATTICE_WGSL } from '../../world/ecology/ecologyLattice.wgsl.js';
import { buildDrawnGroundWGSL } from '../../world/ecology/drawnGround.wgsl.js';
import { buildEcologyReadWGSL } from '../../world/ecology/ecologyField.wgsl.js';
import { buildForestFieldWGSL } from '../../world/forest/forestField.wgsl.js';
import { AIR_FRAME_WGSL, AIR_READ_WGSL, AIR_SUN_WGSL } from '../terrain/draw/TerrainAir.js';
import { getAerialPerspectiveWGSL } from '../atmosphere/shaders/aerialPerspectiveCommon.js';
import { buildForestTreeWGSL } from './forestPlace.wgsl.js';
import { TREE_SHADE_WGSL } from './forestShading.wgsl.js';
import { buildHiZWGSL } from './ForestHiZ.js';
import { buildTerrainLightWGSL } from '../terrain/light/terrainLight.wgsl.js';
import { FOREST_STAT_CROWNS, buildForestPatchWGSL, forestStandColors, speciesSeenColor } from './forestCanopy.wgsl.js';
import { SPECIES, SPECIES_KEYS } from './trees/species.js';

export const CANOPY_LEVELS = 8;
export const CANOPY_SIZE = 1024;
export const CANOPY_TEXEL0 = 1;
/** Levels below this splat individual crowns; from it on, the realized canopy. */
export const CANOPY_SPLAT_LEVELS = 3;
const GROUND_ANY_WGSL = /* wgsl */`
// The ground at any distance: the drawn surface, else the finest loaded tile at any depth (the shared lookups stop a
// few levels above the deepest; from high up the terrain far off is drawn from tiles coarser than that). (height, found)
fn groundAnyAt(face: u32, p: vec2<u32>, f: vec2<f32>) -> vec2<f32> {
    let s = groundDrawnAt(face, p, f);
    if (s.status != GROUND_NONE) { return vec2<f32>(s.height, 1.0); }
    for (var k = 4u; k <= ground.tables.y; k++) {
        let depth = ground.tables.y - k;
        let shift = GROUND_LEVELS + k;
        let layer = groundLookupLayer(face, depth, (p >> vec2<u32>(shift)).x, (p >> vec2<u32>(shift)).y);
        if (layer >= 0) { return vec2<f32>(groundHeightAt(layer & 4095, groundInTile(p, shift, f)), 1.0); }
    }
    return vec2<f32>(0.0, 0.0);
}
`;
const BLOCK = 32;            // quads a block side
const STEP = 2;              // texels a quad side (crown levels; the ground cache's grid)
const BLOCKS = CANOPY_SIZE / (BLOCK * STEP);
/** Texels a quad side by level: crowns need every other texel; the smooth patches of coarse levels, every fourth. */
const levelStep = k => (k < CANOPY_SPLAT_LEVELS ? 2 : 4);
const FRAME_FLOATS = 64;
const CANOPY_BLEND = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } };

// Crown profile by species shape: (depth of the crown as a share of the tree's height, exponent of the profile).
const SHAPES = { cone: [0.75, 1.0], pine: [0.3, 2.0], ovoid: [0.45, 2.0], dome: [0.32, 2.0], umbrella: [0.18, 3.0], palm: [0.12, 2.0] };
const CROWN_SHADE = { ovoid: 0.88, dome: 0.88, umbrella: 0.88 };

const COMMON = /* wgsl */`
struct LevelFrame {
    anchor: vec4<f32>,   // the level's anchor direction (unit), planet radius
    east: vec4<f32>,     // its tangent basis, texel size (m)
    north: vec4<f32>,    // , texels a side
    rel: vec4<f32>,      // the anchor's point on the sphere less the camera (m), level index
};
fn levelDirection(L: LevelFrame, xz: vec2<f32>) -> vec3<f32> {
    return normalize(L.anchor.xyz + (L.east.xyz * xz.x + L.north.xyz * xz.y) / L.anchor.w);
}
// Texel coordinates (continuous) of a direction in a level.
fn levelTexel(L: LevelFrame, d: vec3<f32>) -> vec2<f32> {
    let a = dot(d, L.anchor.xyz);
    let xz = vec2<f32>(dot(d, L.east.xyz), dot(d, L.north.xyz)) / a * L.anchor.w;
    return xz / L.east.w + L.north.w * 0.5;
}
fn texelXZ(L: LevelFrame, t: vec2<f32>) -> vec2<f32> { return (t - L.north.w * 0.5) * L.east.w; }
`;

function buildBuildWGSL({ field, speciesAges, variants, standColors = [] }) {
    const shapes = SPECIES_KEYS.map(k => SHAPES[SPECIES[k].crownShape] ?? SHAPES.dome);
    // Each species' crown seen from above: its foliage and the lighter young shoots that top it, as the statistical
    // levels and the baked canopy take a stand's (forestStandColors). (The bare foliage colour made the crown levels
    // darker and bluer than the trees beside them and the levels after them.)
    // Broad crowns (domes, ovoids, umbrellas) splat as smooth domes lit over their whole flank; the trees' leaf clusters
    // shade one another inside the crown: darker by CROWN_SHADE (measured at a birch-alder wood, bandMatch.mjs).
    const colors = SPECIES_KEYS.map(k => speciesSeenColor(k).map(c => c * (CROWN_SHADE[SPECIES[k].crownShape] ?? 1)));
    return /* wgsl */`
${ECOLOGY_LATTICE_WGSL}
${buildForestFieldWGSL(field)}
${buildDrawnGroundWGSL({ frame: [0, 1], loaded: [0, 2], visible: [0, 3], height: [0, 4] })}
${buildEcologyReadWGSL({ a: [0, 5], b: [0, 6], layers: [0, 7], withPatch: true })}
${GROUND_ANY_WGSL}
@group(0) @binding(8) var<storage, read> stands: array<vec4<u32>>;
@group(0) @binding(9) var<storage, read> archetypes: array<vec4<f32>>;
${buildForestTreeWGSL({ speciesAges, variants })}
${buildForestPatchWGSL(field.seed ?? 0, standColors)}
${COMMON}
struct BuildFrame { level: LevelFrame, range: vec4<u32>, misc: vec4<f32>, sun: vec4<f32> };  // face, cell x0, y0, cells a side; density, splat (1), ecology depth; the sun
@group(0) @binding(0) var<uniform> build: BuildFrame;
@group(0) @binding(10) var<storage, read_write> groundH: array<f32>;
@group(0) @binding(11) var<storage, read_write> crowns: array<atomic<u32>>;
@group(0) @binding(12) var outHeight: texture_storage_2d<rg32float, write>;
@group(0) @binding(13) var outLook: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(14) var<storage, read_write> topH: array<f32>;
@group(0) @binding(15) var outShade: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(16) var outSlope: texture_storage_2d<rgba8unorm, write>;
const N: u32 = ${CANOPY_SIZE}u;
const CROWN_REACH: f32 = 1.0;
const SHAPES = array<vec2<f32>, ${shapes.length}>(${shapes.map(([a, b]) => `vec2<f32>(${a}, ${b})`).join(', ')});
const COLORS = array<vec3<f32>, ${colors.length}>(${colors.map(c => `vec3<f32>(${c.join(', ')})`).join(', ')});

fn place(d: vec3<f32>) -> vec4<f32> {   // face, patch x, y (as f32 of the whole), unused: via ecoDirectionToFace
    return vec4<f32>(ecoDirectionToFace(d), 0.0);
}
// 1) Every texel: the drawn ground's height; crowns cleared.
@compute @workgroup_size(8, 8)
fn base(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= N || id.y >= N) { return; }
    let i = id.y * N + id.x;
    atomicStore(&crowns[i], 0u);
    let d = levelDirection(build.level, texelXZ(build.level, vec2<f32>(id.xy) + 0.5));
    let fuv = ecoDirectionToFace(d);
    let patchLevel = ground.tables.y + GROUND_LEVELS;
    let g = clamp(fuv.yz, vec2<f32>(0.0), vec2<f32>(0.999999)) * f32(1u << patchLevel);
    let p = vec2<u32>(floor(g));
    let s = groundAnyAt(u32(fuv.x), p, fract(g));
    groundH[i] = select(-1.0e9, s.x, s.y > 0.5);
}
// 2) Fine levels: every tree of the lattice cells in range, its crown splatted (highest wins).
@compute @workgroup_size(8, 8)
fn splat(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= build.range.w || id.y >= build.range.w) { return; }
    let face = build.range.x;
    let patchLevel = ground.tables.y + GROUND_LEVELS;
    let cells = (1u << patchLevel) / 2u;
    let cell = vec2<u32>(build.range.y + id.x, build.range.z + id.y);
    if (any(cell >= vec2<u32>(cells))) { return; }
    let L = build.level;
    for (var k = 0u; k < 2u; k++) {
        let t = forestTreeAt(face, cell, k, patchLevel, L.anchor.w, build.misc.x);
        // (A snag has no crown.)
        if (!t.ok || t.form == FORM_SNAG) { continue; }
        let uv = (vec2<f32>(t.c.patchCoord) + t.c.fraction) / f32(1u << patchLevel);
        let d = normalize(ecoFaceDirection(face, uv));
        let at = levelTexel(L, d);
        let width = mix(0.85, 1.15, u01(ecoDraw(t.c.hash, 7u)));
        // The crown's radius: the disc with the area the tree hides from above as drawn (its impostor's frames about the
        // zenith: ForestImpostors coverRadii), so a porous pine's crown is drawn as small as the ground it hides and a
        // dense spruce's as wide, whatever the stand's density.
        let rc = max(archetypes[t.archetype * 2u + 1u].w * t.scale * width * CROWN_REACH, 0.6);
        let r = rc / L.east.w;
        if (any(at < vec2<f32>(-r)) || any(at > vec2<f32>(f32(N) + r))) { continue; }
        let shape = SHAPES[min(t.species, ${shapes.length - 1}u)];
        let variation = ecoDraw(t.c.hash, 11u) & 15u;
        let lo = vec2<i32>(floor(at - r)); let hi = vec2<i32>(ceil(at + r));
        for (var y = max(lo.y, 0); y <= min(hi.y, i32(N) - 1); y++) {
            for (var x = max(lo.x, 0); x <= min(hi.x, i32(N) - 1); x++) {
                let q = (vec2<f32>(f32(x), f32(y)) + 0.5 - at) / max(r, 0.5);
                let rr = length(q);
                if (rr > 1.0) { continue; }
                let h = t.height * (1.0 - shape.x * pow(rr, shape.y));
                let packed = (u32(clamp(h * 100.0, 0.0, 16777215.0)) << 8u) | (t.species << 4u) | variation;
                atomicMax(&crowns[u32(y) * N + u32(x)], packed);
            }
        }
    }
}
fn crownAt(x: i32, y: i32) -> f32 {
    let c = vec2<i32>(clamp(x, 0, i32(N) - 1), clamp(y, 0, i32(N) - 1));
    return f32(atomicLoad(&crowns[u32(c.y) * N + u32(c.x)]) >> 8u) / 100.0;
}
// 3) Every texel: the canopy over its ground (crowns, or the realized field on coarse levels), its colour, occlusion.
@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= N || id.y >= N) { return; }
    let i = id.y * N + id.x;
    var g = groundH[i];
    // No ground drawn here (beyond loaded tiles): a neighbour's height, so no triangle stretches to it; no canopy.
    var unknown = g < -1.0e8;
    if (unknown) {
        g = 0.0;
        for (var r = 2; r <= 32; r *= 2) {
            var found = false;
            for (var k = 0; k < 8; k++) {
                let a = f32(k) * 0.785398;
                let q = clamp(vec2<i32>(id.xy) + vec2<i32>(i32(round(cos(a) * f32(r))), i32(round(sin(a) * f32(r)))), vec2<i32>(0), vec2<i32>(i32(N) - 1));
                let v = groundH[u32(q.y) * N + u32(q.x)];
                if (v > -1.0e8) { g = v; found = true; break; }
            }
            if (found) { break; }
        }
    }
    var h = 0.0;
    var albedo = vec3<f32>(0.0);
    var ao = 1.0;
    if (build.misc.y > 0.5) {
        let packed = atomicLoad(&crowns[i]);
        h = f32(packed >> 8u) / 100.0;
        let species = (packed >> 4u) & 15u;
        let v = f32(packed & 15u) / 15.0;
        albedo = COLORS[min(species, ${colors.length - 1}u)] * mix(0.8, 1.2, v);
        // Lower than the crowns about it: in their shade (gaps, understorey).
        var around = 0.0;
        // The crowns within about 4 m (in metres, so every level shades alike).
        let reachT = max(1.0, 4.0 / build.level.east.w);
        for (var k = 0; k < 8; k++) {
            let a = f32(k) * 0.785398;
            around = max(around, crownAt(i32(id.x) + i32(round(cos(a) * reachT)), i32(id.y) + i32(round(sin(a) * reachT))));
        }
        ao = 1.0 - 0.75 * saturate((around - h) / max(around * 0.4, 2.0));
    } else {
        let L = build.level;
        let d = levelDirection(L, texelXZ(L, vec2<f32>(id.xy) + 0.5));
        let fuv = ecoDirectionToFace(d);
        let patchLevel = ground.tables.y + GROUND_LEVELS;
        let gp = clamp(fuv.yz, vec2<f32>(0.0), vec2<f32>(0.999999)) * f32(1u << patchLevel);
        let e = ecologyAtPatchDepth(u32(fuv.x), vec2<u32>(floor(gp)), fract(gp), u32(build.misc.z));
        let world = d * L.anchor.w;
        // The trees' own field here (forestTreeAt): their stand, picked at this place, and the cover their crowns realize,
        // its patterns finer than the texel at their means. (Not the tiles' realized texels: tiles of different depths
        // disagree, and their seams showed as straight-edged patches of another shade.) The surface stands over the
        // whole stand; the fragment shows its crowns over that cover's share of the ground and the ground between
        // them, as the crown levels' trees do, so the levels agree where they hand over (tools/perf/forest/bandMatch.mjs).
        var stand = 0u;
        var cover = 0.0;
        var top = 0.0;
        if (e.status != ECO_UNKNOWN && e.suitability > 0.0 && e.standHint != 0u && e.standHint < 65535u) {
            stand = forestStandAt(e.standHint, world);
            if (stands[stand * FOREST_STAND_ROWS].x != 0xFFFFFFFFu) {
                let field = forestCanopy(d, L.anchor.w, e.suitability, bitcast<vec4<f32>>(stands[stand * FOREST_STAND_ROWS + 2u]), L.east.w);
                cover = field.x;
                top = field.y;
            }
        }
        // Variation smooth over a few texels (a per-texel hash is pixel noise at 32-128 m texels).
        let nv = ecoNoise3(world / (L.east.w * 2.5), FOREST_SEED ^ 0xA1u);
        let nb = ecoNoise3(world / max(60.0, L.east.w * 3.0), FOREST_SEED ^ 5u);
        // A colour even outside the forest: coarse quads span texels the stand does not, and the surface over them
        // takes this texel's colour.
        albedo = forestStandAlbedo(select(stand, e.standHint, stand == 0u), nv);
        if (cover > 0.02) {
            // The crowns' tops: the trees stand 0.8-1.1 of the stand's top, their crowns' upper parts a little under.
            h = top * mix(0.8, 1.0, nb) * mix(0.9, 1.0, nv);
            // As the crown levels' tops (their occlusion is ~0.9-1 where crowns are seen from above).
            ao = mix(0.86, 1.0, nb);
        }
        atomicStore(&crowns[i], bitcast<u32>(cover));
    }
    // No forest on cliffs: the ground's slope over two texels.
    let gx = groundH[id.y * N + min(id.x + 1u, N - 1u)] - groundH[id.y * N + max(id.x, 1u) - 1u];
    let gz = groundH[min(id.y + 1u, N - 1u) * N + id.x] - groundH[(max(id.y, 1u) - 1u) * N + id.x];
    let slope = length(vec2<f32>(gx, gz)) / (2.0 * build.level.east.w);
    if (slope > 0.85) { h = 0.0; }
    // Ground not known here at build time: marked (-1), so a vertex with no drawn ground either is dropped.
    if (unknown) { h = -1.0; }
    textureStore(outHeight, vec2<i32>(id.xy), vec4<f32>(g, h, 0.0, 0.0));
    textureStore(outLook, vec2<i32>(id.xy), vec4<f32>(sqrt(saturate(albedo)), ao));
    topH[i] = g + max(h, 0.0);
}
// The ground's rise between two texels (b to a), 0 where either is unknown.
fn groundRise(g0: f32, a: u32, b: u32) -> f32 {
    let ga = groundH[a]; let gb = groundH[b];
    return select(ga - gb, 0.0, ga < -1.0e8 || gb < -1.0e8 || g0 < -1.0e8);
}
fn reliefAt(i: u32) -> f32 {
    let g = groundH[i];
    return select(0.0, topH[i] - g, g > -1.0e8);
}
// 4) Every texel: how much of the sun reaches it over the canopy's own relief (a march toward the sun).
@compute @workgroup_size(8, 8)
fn shade(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= N || id.y >= N) { return; }
    let L = build.level;
    let s = build.sun.xyz;
    let sx = vec2<f32>(dot(s, L.east.xyz), dot(s, L.north.xyz));
    let ls = max(length(sx), 1e-4);
    let up = levelDirection(L, texelXZ(L, vec2<f32>(id.xy) + 0.5));
    let sy = max(dot(s, up), 0.02);
    // Over the canopy's own relief (crowns over their ground): the land's shade (hills, mountains) is the land light's,
    // which the terrain under it reads too. (Marched over the ground as well, it gave hill shadows of its own, coarse
    // and per vertex: stair-stepped lit and shaded triangles that did not meet the terrain's, and jumped at rebuilds.)
    let base = reliefAt(id.y * N + id.x);
    var lit = 1.0;
    for (var k = 1; k <= 8; k++) {
        let dist = f32(k * k) * 1.2 * L.east.w;
        let at = vec2<i32>(vec2<f32>(id.xy) + sx / ls * dist / L.east.w);
        if (any(at < vec2<i32>(0)) || any(at >= vec2<i32>(i32(N)))) { break; }
        let rise = reliefAt(u32(at.y) * N + u32(at.x)) - base;
        lit = min(lit, saturate(1.0 - (rise - dist * sy / ls) / (2.0 + 0.03 * dist)));
    }
    // The crown's tree's rank (the 4 bits forestPlace fades it by), so the mesh shows a crown exactly where its tree
    // has gone; no crown (or the realized canopy of coarse levels): 1, shown wherever the mesh is.
    // A texel with no crown of its own (the slope down from a crown to the gap beside it) takes the rank of the highest
    // crown within three texels: it appears and goes with that tree, never beside a tree still drawn.
    var rank = 1.0;
    if (build.misc.y > 0.5) {
        var packed = atomicLoad(&crowns[id.y * N + id.x]);
        if ((packed >> 8u) == 0u) {
            for (var dy = -3; dy <= 3; dy++) {
                for (var dx = -3; dx <= 3; dx++) {
                    let q = clamp(vec2<i32>(id.xy) + vec2<i32>(dx, dy), vec2<i32>(0), vec2<i32>(i32(N) - 1));
                    packed = max(packed, atomicLoad(&crowns[u32(q.y) * N + u32(q.x)]));
                }
            }
        }
        if ((packed >> 8u) > 0u) { rank = (f32(packed & 15u) + 0.5) / 16.0; }
    }
    // Coarse levels: the realized cover, so the fragment can cut the stand's outline below the texel (organic, not stepped).
    var cover = 0.0;
    if (build.misc.y < 0.5) { cover = bitcast<f32>(atomicLoad(&crowns[id.y * N + id.x])); }
    // Crown levels: whether a crown stands on this texel (alpha), so the fragment cuts crowns at their texels' bilinear
    // occupancy with one filtered sample.
    let occupied = select(1.0, select(0.0, 1.0, reliefAt(id.y * N + id.x) >= 0.5), build.misc.y > 0.5);
    textureStore(outShade, vec2<i32>(id.xy), vec4<f32>(lit, rank, saturate(cover), occupied));
    // The canopy's relief over its ground: its slope over the neighbouring texels, and the highest crown about the texel
    // (fine levels; the fragment shader cuts what lies far under it): one texel for the fragment shader's normal.
    let c = vec2<i32>(id.xy);
    let m = i32(N) - 1;
    let ex = reliefAt(u32(c.y) * N + u32(min(c.x + 1, m))) - reliefAt(u32(c.y) * N + u32(max(c.x - 1, 0)));
    let ez = reliefAt(u32(min(c.y + 1, m)) * N + u32(c.x)) - reliefAt(u32(max(c.y - 1, 0)) * N + u32(c.x));
    let gx = ex / (2.0 * L.east.w); let gz = ez / (2.0 * L.east.w);
    // The ground's slope to the sun (its sunlight over level ground's, 0..3): crowns on a slope toward the sun take more
    // of its light, as the ground beside them does. Made with the level, which is rebuilt as the sun turns.
    let g0 = groundH[u32(c.y) * N + u32(c.x)];
    let gAt = groundRise(g0, u32(c.y) * N + u32(min(c.x + 2, m)), u32(c.y) * N + u32(max(c.x - 2, 0)));
    let gBt = groundRise(g0, u32(min(c.y + 2, m)) * N + u32(c.x), u32(max(c.y - 2, 0)) * N + u32(c.x));
    let Ng = normalize(up - L.east.xyz * gAt / (4.0 * L.east.w) - L.north.xyz * gBt / (4.0 * L.east.w));
    let slopeSun = clamp(max(dot(Ng, s), 0.0) / max(dot(up, s), 0.1), 0.0, 3.0);
    var nb = 0.0;
    if (build.misc.y > 0.5) {
        nb = f32(atomicLoad(&crowns[id.y * N + id.x]) >> 8u);
        nb = max(nb, f32(atomicLoad(&crowns[u32(c.y) * N + u32(min(c.x + 1, m))]) >> 8u));
        nb = max(nb, f32(atomicLoad(&crowns[u32(c.y) * N + u32(max(c.x - 1, 0))]) >> 8u));
        nb = max(nb, f32(atomicLoad(&crowns[u32(min(c.y + 1, m)) * N + u32(c.x)]) >> 8u));
        nb = max(nb, f32(atomicLoad(&crowns[u32(max(c.y - 1, 0)) * N + u32(c.x)]) >> 8u));
        nb = nb / 100.0;
    }
    textureStore(outSlope, c, vec4<f32>(saturate(gx * 0.125 + 0.5), saturate(gz * 0.125 + 0.5), saturate(nb / 64.0), slopeSun / 3.0));
}
`;
}

function buildDrawWGSL(seed = 0, standColors = []) {
    return /* wgsl */`
${buildForestPatchWGSL(seed, standColors)}
${COMMON}
${TREE_SHADE_WGSL}
${AIR_FRAME_WGSL}
// The ground the terrain draws (its mesh at this distance), cached per vertex (buildGroundNowWGSL).
@group(0) @binding(7) var groundNow_: texture_2d_array<f32>;

struct CanopyFrame {
    clip: mat4x4<f32>,
    camPlanet: vec4<f32>,     // the camera from the planet's centre, radius
    sunDir: vec4<f32>, sun: vec4<f32>, ambient: vec4<f32>,
    fade: vec4<f32>,          // trees' fadeStart, reach (m); baked canopy from, to (m)
    misc: vec4<f32>,          // radians a pixel spans
};
// span: the finer level's end (m), this level's end (m), a finer level drawn (1), margin (finer texels)
// grid: texels a quad side, blocks a side
// coarser: the next level's frame; morph.x: it is drawn (1), so this level morphs onto it in its hand-over band.
struct LevelDraw { level: LevelFrame, span: vec4<f32>, finer: LevelFrame, grid: vec4<u32>, coarser: LevelFrame, morph: vec4<f32> };
@group(0) @binding(0) var<uniform> canopy: CanopyFrame;
@group(0) @binding(1) var heights: texture_2d_array<f32>;
@group(0) @binding(2) var looks: texture_2d_array<f32>;
@group(0) @binding(3) var<uniform> air: AirFrame;
@group(0) @binding(4) var airTable: texture_2d_array<f32>;
@group(0) @binding(5) var clampSampler: sampler;
@group(0) @binding(6) var shades: texture_2d_array<f32>;
@group(0) @binding(8) var slopes: texture_2d_array<f32>;
${buildTerrainLightWGSL(0, 9, 10)}
@group(0) @binding(11) var transmittanceLUT: texture_2d<f32>;
@group(1) @binding(0) var<uniform> lvl: LevelDraw;
@group(1) @binding(1) var<storage, read> blockList: array<u32>;
${AIR_READ_WGSL}
${getAerialPerspectiveWGSL()}
${AIR_SUN_WGSL.replaceAll('landSampler', 'clampSampler')}
const N: i32 = ${CANOPY_SIZE};
const BLOCK: u32 = ${BLOCK}u;
const STEP: u32 = ${STEP}u;
struct VOut {
    @builtin(position) clip: vec4<f32>, @location(0) rel: vec3<f32>, @location(1) texel: vec2<f32>,
    @location(2) up: vec3<f32>, @location(3) sun: f32, @location(4) canopyH: f32, @location(5) ground: f32,
    @location(6) morph: f32, @location(8) airSun: vec3<f32>,
};
fn heightBilinear(layer: i32, tc: vec2<f32>) -> vec2<f32> {
    let p = tc - 0.5;
    let i0 = vec2<i32>(floor(p));
    let f = fract(p);
    let m = vec2<i32>(N - 1);
    let a = textureLoad(heights, clamp(i0, vec2<i32>(0), m), layer, 0).xy;
    let b = textureLoad(heights, clamp(i0 + vec2<i32>(1, 0), vec2<i32>(0), m), layer, 0).xy;
    let c = textureLoad(heights, clamp(i0 + vec2<i32>(0, 1), vec2<i32>(0), m), layer, 0).xy;
    let d = textureLoad(heights, clamp(i0 + vec2<i32>(1, 1), vec2<i32>(0), m), layer, 0).xy;
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
fn heightAt(t: vec2<i32>) -> vec2<f32> {
    return textureLoad(heights, clamp(t, vec2<i32>(0), vec2<i32>(N - 1)), i32(lvl.level.rel.w), 0).xy;
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) inst: u32) -> VOut {
    let block = blockList[inst];
    let bx = block % lvl.grid.y; let by = block / lvl.grid.y;
    let q = vec2<u32>(vi % (BLOCK + 1u), vi / (BLOCK + 1u));
    let t = vec2<i32>((vec2<u32>(bx, by) * BLOCK + q) * lvl.grid.x);
    let hgt = heightAt(t);
    var top = hgt.y;
    // Open ground: the mesh lies just under the terrain; the fragment cuts the edge at the crowns' outline.
    if (top < 0.5) { top = -0.6; }
    let L = lvl.level;
    let xz = texelXZ(L, vec2<f32>(t) + 0.5);
    let delta = (L.east.xyz * xz.x + L.north.xyz * xz.y) / L.anchor.w;
    let l2 = dot(delta, delta);
    let l = sqrt(1.0 + l2);
    let dir = (L.anchor.xyz + delta) / l;
    var groundNow = hgt.x;
    let cached = textureLoad(groundNow_, vec2<i32>(t / i32(STEP)), i32(L.rel.w), 0).r;
    if (cached > -1.0e8) { groundNow = cached; }
    else {
        // No drawn ground found under this vertex: the nearest neighbour's (a triangle is never stretched to the
        // build's fallback of 0 m into a wall).
        let gv = vec2<i32>(t / i32(STEP));
        for (var r = 1; r <= 3; r++) {
            var found = false;
            for (var k = 0; k < 8; k++) {
                let o2 = vec2<i32>(i32(round(cos(f32(k) * 0.785398) * f32(r))), i32(round(sin(f32(k) * 0.785398) * f32(r))));
                let v2 = textureLoad(groundNow_, clamp(gv + o2, vec2<i32>(0), vec2<i32>(${CANOPY_SIZE / STEP})), i32(L.rel.w), 0).r;
                if (v2 > -1.0e8) { groundNow = v2; found = true; break; }
            }
            if (found) { break; }
        }
    }
    // The point less the anchor's point, in small numbers: R (dir - A) + h dir.
    let base = L.anchor.w * (delta - L.anchor.xyz * (l2 / (l + 1.0))) / l;
    // Geomorph: in its hand-over band the level's surface moves onto the coarser level's, so where one hands over to
    // the other they are the same surface (no seam, no dither).
    var blendV = 0.0;
    var coarseSun = 1.0;
    if (lvl.morph.x > 0.5) {
        blendV = levelBlend(L, vec2<f32>(t) + 0.5, length(L.rel.xyz + base + dir * (groundNow + top)), lvl.span.y);
        if (blendV > 0.0) {
            let tc = levelTexel(lvl.coarser, dir);
            let ch = heightBilinear(i32(L.rel.w) + 1, tc);
            var ctop = ch.y;
            if (ctop < 0.5) { ctop = -0.6; }
            top = mix(top, ctop, blendV);
            coarseSun = textureLoad(shades, clamp(vec2<i32>(tc), vec2<i32>(0), vec2<i32>(N - 1)), i32(L.rel.w) + 1, 0).r;
        }
    }
    let off = base + dir * (groundNow + top);
    var o: VOut;
    o.rel = L.rel.xyz + off;
    o.clip = canopy.clip * vec4<f32>(o.rel, 1.0);
    o.texel = vec2<f32>(t) + 0.5;
    o.up = dir;
    o.canopyH = top;
    o.ground = groundNow;
    let lit = textureLoad(shades, clamp(t, vec2<i32>(0), vec2<i32>(N - 1)), i32(L.rel.w), 0).r;
    o.sun = mix(lit, coarseSun, blendV);
    o.morph = blendV;
    // The sun's light on the air before it, as the terrain's vertices carry it (TerrainAir sunOnPath): the same haze
    // over the forest as over the ground beside it. (The scene's sun, a sixth of it, left far woods dark and unhazed.)
    o.airSun = sunOnPath(canopy.camPlanet.xyz + o.rel, canopy.camPlanet.xyz, canopy.sunDir.xyz);
    return o;
}
fn dither(p: vec2<f32>) -> f32 { return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715)))); }
// Value noise with its analytic gradient: (value 0..1, d/dp) in one pass over the cell's eight corners.
// One PCG step a lattice corner (the shared fpHash3 takes three): for the patterns only this shader draws.
fn fpHashFast(x: u32, y: u32, z: u32) -> u32 { return fpPcg((x * 0x8da6b343u) ^ (y * 0xd8163841u) ^ (z * 0xcb1ab31fu)); }
fn fpNoiseFast(p: vec3<f32>, seed: u32) -> f32 {
    let i = floor(p);
    let f = p - i;
    let w = f * f * (3.0 - 2.0 * f);
    let k = vec3<u32>(vec3<i32>(i) + vec3<i32>(1 << 22)) + vec3<u32>(seed * 0x9E3779B1u);
    let a = mix(fpU01(fpHashFast(k.x, k.y, k.z)), fpU01(fpHashFast(k.x + 1u, k.y, k.z)), w.x);
    let b = mix(fpU01(fpHashFast(k.x, k.y + 1u, k.z)), fpU01(fpHashFast(k.x + 1u, k.y + 1u, k.z)), w.x);
    let c = mix(fpU01(fpHashFast(k.x, k.y, k.z + 1u)), fpU01(fpHashFast(k.x + 1u, k.y, k.z + 1u)), w.x);
    let e = mix(fpU01(fpHashFast(k.x, k.y + 1u, k.z + 1u)), fpU01(fpHashFast(k.x + 1u, k.y + 1u, k.z + 1u)), w.x);
    return mix(mix(a, b, w.y), mix(c, e, w.y), w.z);
}
fn fpNoise3d(p: vec3<f32>, seed: u32) -> vec4<f32> {
    let i = floor(p);
    let f = p - i;
    let u = f * f * (3.0 - 2.0 * f);
    let du = 6.0 * f * (1.0 - f);
    let k = vec3<u32>(vec3<i32>(i) + vec3<i32>(1 << 22));
    let s = seed * 0x9E3779B1u;
    let a = fpU01(fpHashFast(k.x ^ s, k.y, k.z));
    let b = fpU01(fpHashFast((k.x + 1u) ^ s, k.y, k.z));
    let c = fpU01(fpHashFast(k.x ^ s, k.y + 1u, k.z));
    let d = fpU01(fpHashFast((k.x + 1u) ^ s, k.y + 1u, k.z));
    let e = fpU01(fpHashFast(k.x ^ s, k.y, k.z + 1u));
    let g = fpU01(fpHashFast((k.x + 1u) ^ s, k.y, k.z + 1u));
    let h = fpU01(fpHashFast(k.x ^ s, k.y + 1u, k.z + 1u));
    let m = fpU01(fpHashFast((k.x + 1u) ^ s, k.y + 1u, k.z + 1u));
    let k1 = b - a; let k2 = c - a; let k3 = e - a;
    let k4 = a - b - c + d; let k5 = a - c - e + h; let k6 = a - b - e + g;
    let k7 = -a + b + c - d + e - g - h + m;
    let v = a + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
    let grad = du * vec3<f32>(k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z,
                              k2 + k5 * u.z + k4 * u.x + k7 * u.z * u.x,
                              k3 + k6 * u.x + k5 * u.y + k7 * u.x * u.y);
    return vec4<f32>(v, grad);
}
// (slope along east, slope along north, brightness): crowns about 7 m and clumps about 2 m, octaves dropped as the
// pixel's footprint passes them (the finest levels have their crowns as geometry and take the clumps only).
fn crownRelief(world: vec3<f32>, east: vec3<f32>, north: vec3<f32>, footprint: f32, crownsDrawn: bool) -> vec3<f32> {
    let w1 = select(1.0 - smoothstep(3.0, 9.0, footprint), 0.0, crownsDrawn);
    let w2 = 1.0 - smoothstep(0.8, 2.6, footprint);
    if (w1 + w2 <= 0.0) { return vec3<f32>(0.0, 0.0, 1.0); }
    var n1 = vec4<f32>(0.5, 0.0, 0.0, 0.0);
    var n2 = vec4<f32>(0.5, 0.0, 0.0, 0.0);
    if (w1 > 0.0) { n1 = fpNoise3d(world / 6.5, FP_SEED ^ 0xC1u); n1 = vec4<f32>(n1.x, n1.yzw / 6.5); }
    if (w2 > 0.0) { n2 = fpNoise3d(world / 2.1, FP_SEED ^ 0xC3u); n2 = vec4<f32>(n2.x, n2.yzw / 2.1); }
    let b = w1 * n1.x + w2 * 0.45 * n2.x;
    let grad = w1 * n1.yzw + w2 * 0.45 * n2.yzw;
    // Relief of about 3 m over the noise's range: crown sides slope to about 0.45, clumps to about 0.6.
    let k = 3.0;
    let mean = 0.5 * (w1 + w2 * 0.45);
    let bright = mix(0.62, 1.12, saturate((b - mean) / max(w1 + w2 * 0.45, 1e-3) * 2.0 + 0.5));
    // Mean-preserving: as the octaves fade with distance the brightness goes to the pattern's mean (0.87), not to 1
    // (the canopy brightened where its relief faded).
    return vec3<f32>(dot(grad, east) * k, dot(grad, north) * k, mix(0.87, bright, saturate(w1 + w2 * 0.6)));
}
fn coverAt(tc: vec2<f32>, layer: i32) -> f32 {
    let p = tc - 0.5;
    let i0 = vec2<i32>(floor(p));
    let f = fract(p);
    let m = vec2<i32>(N - 1);
    let a = textureLoad(shades, clamp(i0, vec2<i32>(0), m), layer, 0).b;
    let b = textureLoad(shades, clamp(i0 + vec2<i32>(1, 0), vec2<i32>(0), m), layer, 0).b;
    let c = textureLoad(shades, clamp(i0 + vec2<i32>(0, 1), vec2<i32>(0), m), layer, 0).b;
    let d = textureLoad(shades, clamp(i0 + vec2<i32>(1, 1), vec2<i32>(0), m), layer, 0).b;
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
const OCCUPANCY_CUT = array<f32, 3>(0.5, 0.34, 0.31);
fn crownOccupancy(tc: vec2<f32>, layer: i32) -> f32 {
    return textureSampleLevel(shades, clampSampler, tc / f32(N), layer, 0.0).a;
}
// The crown levels and the statistical ones draw with their own pipelines (this constant): each compiles only its own
// work, so neither carries the other's registers (as one shader, the canopy cost twice as much from 600 m).
override STATISTICAL: bool = false;
// The crown levels' leaves as the trees beside them show them: their impostors draw each texel (about 0.4 m, coarser
// with distance) by chance (forestDraw.wgsl.js coverageCut), so a crown is lit leaf clusters with gaps into its dark
// inside. The crowns here are smooth heightfield domes: the same speckle in cells fixed to the world, of the impostors'
// texel or the pixel, whichever is larger, brightness about 1 on average. (Without it the canopy's crowns were two to
// four times smoother than the trees they take over from: each tree turned to a smooth blob as the camera rose.)
const LEAF_CELL: f32 = 0.45;
const LEAF_GAPS: f32 = 0.25;     // the share of a crown's cells that look into its dark inside
const LEAF_GAP: f32 = 0.3;       // their brightness
fn leafCell(c: vec3<f32>, k: u32) -> f32 {
    let q = vec3<u32>(vec3<i32>(c) + vec3<i32>(1 << 22));
    let h = fpHashFast(q.x ^ (k * 0x2c1b3c6du), q.y, q.z);
    let u = f32(h & 0xFFFFu) / 65535.0;
    let v = f32(h >> 16u) / 65535.0;
    let lit = (1.0 - LEAF_GAPS * LEAF_GAP) / (1.0 - LEAF_GAPS);
    return select(lit * mix(0.8, 1.2, v), LEAF_GAP, u < LEAF_GAPS) - 1.0;
}
fn leafSpeckle(wpos: vec3<f32>, pixel: f32) -> f32 {
    let l = max(log2(pixel / LEAF_CELL), 0.0);
    let l0 = floor(l);
    let w = l - l0;
    let a = leafCell(floor(wpos / (LEAF_CELL * exp2(l0))), u32(l0));
    let b = leafCell(floor(wpos / (LEAF_CELL * exp2(l0 + 1.0))), u32(l0) + 1u);
    return 1.0 + LEAF_SPECKLE * mix(a, b, w) / sqrt(w * w + (1.0 - w) * (1.0 - w));
}
const LEAF_SPECKLE: f32 = 1.0;
const BAND: f32 = 48.0;
// The last crown level hands over to the first statistical one over a wider band, by dither (they draw the forest in
// different ways, so one cannot morph onto the other): the last 160 texels of its square, the last 30 % of its reach.
const SPLAT_LAST: f32 = ${CANOPY_SPLAT_LEVELS - 1}.0;
const DITHER_BAND: f32 = 160.0;
// How far crowns seen at a slant hide the ground between them: the gaps' share is (1 - cover)^(1 + CROWN_SIDE tan),
// crowns as discs with sides (Boolean model; a crown's depth about its width).
const CROWN_SIDE: f32 = 0.9;
const CANOPY_TINT: vec3<f32> = vec3<f32>(0.95, 0.92, 0.91);
// The statistical levels' crowns against the crown levels' (forestCanopy.wgsl.js FOREST_STAT_CROWNS).
const STAT_CROWNS: f32 = ${FOREST_STAT_CROWNS};
// The crown pattern's value (0.75 of a 2.8 m value noise, 0.25 of a 9 m one) as its rank: the share of the ground under
// that value, so cutting the pattern at a share leaves that share.
fn crownPatternRank(v: f32) -> f32 { return smoothstep(0.18, 0.815, v); }
fn grainHash(c: vec3<f32>, k: u32) -> vec2<f32> {
    let q = vec3<u32>(vec3<i32>(c) + vec3<i32>(1 << 22));
    let h = fpHashFast(q.x, q.y ^ (k * 0x2c1b3c6du), q.z);
    return vec2<f32>(f32(h & 0xFFFFu), f32(h >> 16u)) / 65535.0;
}
// Crowns and the ground between them as the trees show them at this distance (x: the share of the pixel the crowns
// hide, y: their brightness against the mean). While a crown spans a pixel or more: crowns as domes on a jittered grid
// fixed to the planet (its cube face, so every level and every rebuild draws the same crowns), as many as leave "seen"
// of the ground hidden, each lit on its sun side. Past that, world cells of one to two pixels, each with the share and
// the light a count of the crowns in it gives: about the mean, spread by sqrt(share (1 - share)) over the crowns across
// the cell, so the forest keeps its grain far off and smooths out only where a pixel holds hundreds of crowns (from
// orbit). Levels blend, so neither crowns nor cells pop.
// A dome stands for a clump of crowns as the crown levels show them where they hand over (crowns of neighbouring
// trees merge in their 4 m texels): about 7 m across.
const CROWN_R: f32 = 3.6;
const CROWN_CELL: f32 = 6.5;    // the grid's spacing (m)
const GRAIN_GAIN: f32 = 1.8;
// The clumps' widest scale (levels of doubling from CROWN_CELL): 6.5 m x 2^3 = 52 m groves, pixels of about 30 m
// (further off, where the cells' grain reads well enough, the clumps cost more than they show).
const CLUMP_FAR: f32 = 3.0;
const CROWN_LIGHT: f32 = 0.55;  // the far cells' brightness spread (lit and shaded crowns), as the domes' near
const CROWN_SHADOW: f32 = 0.7;  // how dark a crown's shadow on the ground between crowns is (the sky still lights it)
// A planet-fixed plane about a direction: its cube face's (u, v) in metres at the face's middle, and the face's axes.
struct FacePlane { p: vec2<f32>, ax: vec3<f32>, ay: vec3<f32>, face: u32 };
fn facePlane(d: vec3<f32>, radius: f32) -> FacePlane {
    let a = abs(d);
    var f: FacePlane;
    if (a.x >= a.y && a.x >= a.z) { f.ax = vec3<f32>(0.0, 1.0, 0.0); f.ay = vec3<f32>(0.0, 0.0, 1.0); f.face = select(1u, 0u, d.x > 0.0); f.p = d.yz / a.x; }
    else if (a.y >= a.z) { f.ax = vec3<f32>(1.0, 0.0, 0.0); f.ay = vec3<f32>(0.0, 0.0, 1.0); f.face = select(3u, 2u, d.y > 0.0); f.p = d.xz / a.y; }
    else { f.ax = vec3<f32>(1.0, 0.0, 0.0); f.ay = vec3<f32>(0.0, 1.0, 0.0); f.face = select(5u, 4u, d.z > 0.0); f.p = d.xy / a.z; }
    f.p = f.p * radius;
    return f;
}
// What a pixel of the crowns shows: the share the crowns hide, their brightness against the mean, the highest dome's
// slope (along the face's axes), its occlusion, and the share of the ground between them in a crown's shadow.
struct Crowns { cover: f32, bright: f32, slope: vec2<f32>, ao: f32, shade: f32 };
// k: the clumps' scale (0: a clump of a few crowns; each level twice as wide: groups of trees, groves).
fn crownDomes(F: FacePlane, seen: f32, sun: vec3<f32>, up: vec3<f32>, pixel: f32, top: f32, k: f32) -> Crowns {
    let scale = exp2(k);
    let CELL = CROWN_CELL * scale;
    let RAD = CROWN_R * scale;
    // Clumps a cell: as many as hide "seen" of the ground (discs on the grid, overlapping at random).
    let disc = 3.14159 * CROWN_R * CROWN_R / (CROWN_CELL * CROWN_CELL);
    let q = saturate(-log(max(1.0 - seen, 0.02)) / disc);
    let sT = vec2<f32>(dot(sun, F.ax), dot(sun, F.ay));
    let sU = max(dot(sun, up), 0.05);
    // A clump's shadow on the ground: its disc moved away from the sun by its middle's height over the sun's slope.
    let away = -sT / max(length(sT), 1e-4) * min(0.6 * top * length(sT) / sU, 0.9 * CELL);
    let seed = u32(k) * 0x51u;
    var c: Crowns;
    c.cover = 0.0; c.bright = 0.0; c.slope = vec2<f32>(0.0); c.ao = 1.0; c.shade = 0.0;
    var best = -1.0;
    // The domes about the pixel (3 x 3 cells), and their shadows (cast at most about a cell, so the same cells hold the
    // crowns whose shadows reach it).
    let c0 = floor(F.p / CELL);
    for (var j = -1; j <= 1; j++) {
        for (var i = -1; i <= 1; i++) {
            let cell = c0 + vec2<f32>(f32(i), f32(j));
            let h2 = grainHash(vec3<f32>(cell, f32(F.face) + 9.0), 5u ^ seed);
            if (h2.y >= q) { continue; }
            let h = grainHash(vec3<f32>(cell, f32(F.face)), 3u ^ seed);
            let centre = (cell + 0.5 + (h - 0.5) * 0.7) * CELL;
            let r = RAD * mix(0.75, 1.25, h2.x);
            let edge = 0.5 * pixel / r;
            c.shade = max(c.shade, 1.0 - smoothstep(1.0 - edge, 1.0 + edge, length(F.p - centre - away) / r));
            let o = (F.p - centre) / r;
            let d = length(o);
            let inside = 1.0 - smoothstep(1.0 - edge, 1.0 + edge, d);
            if (inside <= 0.0) { continue; }
            // The highest dome here is the one seen.
            let hgt = sqrt(max(1.0 - d * d, 0.0)) * r;
            if (hgt > best) {
                best = hgt;
                // (Wider clumps are groups of trees, rounded less than one crown.)
                c.slope = o / max(sqrt(max(1.0 - min(d, 0.97) * min(d, 0.97), 0.0)), 0.25) * 0.8 / (1.0 + 0.4 * k);
                // Darker to the rim, about its mean over the dome (0.78): domes and the cells past them alike bright.
                c.ao = mix(0.35, 1.0, sqrt(max(1.0 - d * d, 0.0))) / 0.78;
            }
            c.cover = max(c.cover, inside);
        }
    }
    c.shade = c.shade * (1.0 - c.cover);
    return c;
}
// The forest's density at a pixel against its texel's: what the texels lost (the field's patterns finer than about
// two texels: clumps, gaps, thinner and denser parts at 40-360 m) put back where the pixel resolves them. Nothing on the
// first statistical level (its 8 m texels keep them, as the crown levels' trees do), more on every coarser one. A
// factor about 1 on average.
fn densityAt(wpos: vec3<f32>, texel: f32, pixel: f32) -> f32 {
    var lg = 0.0; var v = 0.0;
    let scales = array<f32, 3>(40.0, 120.0, 360.0);
    let amps = array<f32, 3>(0.9, 0.7, 0.5);
    for (var k = 0; k < 3; k++) {
        let s = scales[k];
        let w = (1.0 - smoothstep(2.0 * texel, 4.0 * texel, s)) * smoothstep(pixel, 3.0 * pixel, s);
        if (w <= 0.0) { continue; }
        let n = (fpNoiseFast(wpos / s, 0xD1u + u32(k) * 2u) - 0.5) * 2.0;
        lg += w * amps[k] * n;
        v += w * w * amps[k] * amps[k] * 0.12;
    }
    return exp(lg - 0.5 * v);
}
// The crowns' cover and light about their mean in a cell of the pixel's size. A count of crowns scattered at random
// would spread by sqrt(c (1 - c)) over the crowns across the cell; woods grow in clumps and gaps at every scale, so the
// spread falls more slowly (the square root of that): grain to far off, smooth only from orbit.
fn grainOctave(wpos: vec3<f32>, cover: f32, size: f32, k: u32) -> vec2<f32> {
    let h = grainHash(floor(wpos / size), k);
    let h2 = grainHash(floor(wpos / size) + 0.5, k ^ 7u);
    // Unit variance from two uniforms (a triangle distribution).
    let z = (h.x + h.y - 1.0) * 2.449;
    let zb = (h2.x + h2.y - 1.0) * 2.449;
    let crowns = sqrt(CROWN_CELL / size);
    return vec2<f32>(z * sqrt(cover * (1.0 - cover)) * crowns * GRAIN_GAIN, zb * CROWN_LIGHT * 0.5 * crowns * sqrt(cover));
}
// cover: the crowns' share of the ground here (density put back); slantK: how many times the ground's share hides at
// this view's slant (crowns with sides: the gaps' share is (1 - cover)^slantK).
fn crownGrain(wpos: vec3<f32>, cover: f32, slantK: f32, pixel: f32, sun: vec3<f32>, top: f32) -> Crowns {
    let up = normalize(wpos);
    let seen = 1.0 - pow(1.0 - min(cover, 0.98), slantK);
    // Clumps about three to four pixels wide: a few crowns near, groups of trees and groves further off (each scale
    // twice the last, the next blended in over the middle fifth of the step), so the forest keeps granules a few pixels wide.
    // Past CLUMP_FAR (pixels of tens of metres) cells of one to two pixels; at a grazing view too (clumps overlap there).
    let kk = max(log2(3.5 * pixel / (2.0 * CROWN_R)), 0.0);
    let toCells = max(smoothstep(CLUMP_FAR - 1.0, CLUMP_FAR, kk), smoothstep(3.5, 5.0, (slantK - 1.0) / CROWN_SIDE));
    var c: Crowns;
    c.cover = seen; c.bright = 1.0; c.slope = vec2<f32>(0.0); c.ao = 1.0; c.shade = 0.0;
    if (toCells < 1.0) {
        let F = facePlane(up, length(wpos));
        let k0 = floor(kk);
        let w = smoothstep(0.4, 0.6, kk - k0);
        c = crownDomes(F, seen, sun, up, pixel, top, k0);
        if (w > 0.0) {
            let b = crownDomes(F, seen, sun, up, pixel, top, k0 + 1.0);
            c.cover = mix(c.cover, b.cover, w); c.slope = mix(c.slope, b.slope, w); c.ao = mix(c.ao, b.ao, w); c.shade = mix(c.shade, b.shade, w);
        }
        c.bright = 1.0;
    }
    if (toCells > 0.0) {
        let u = log2(max(pixel, 1e-3) / CROWN_CELL);
        let uu = max(u + 1.0, 0.0);
        let o = floor(uu);
        let w = fract(uu);
        let a = grainOctave(wpos, cover, CROWN_CELL * exp2(o), u32(o));
        let b = grainOctave(wpos, cover, CROWN_CELL * exp2(o + 1.0), u32(o) + 1u);
        let far = mix(a, b, w) / sqrt(w * w + (1.0 - w) * (1.0 - w));
        // The cell's cover varies before the slant hides its ground: a sparse cell still shows ground at a slant.
        let cellSeen = 1.0 - pow(1.0 - saturate(cover + far.x), slantK);
        c.cover = mix(c.cover, cellSeen, toCells);
        c.bright = mix(c.bright, max(1.0 + far.y, 0.2), toCells);
        c.slope = c.slope * (1.0 - toCells);
        c.ao = mix(c.ao, 1.0, toCells);
        // The crowns' shadows between them on average: about their own share of the open ground.
        c.shade = mix(c.shade, cellSeen, toCells);
    }
    return c;
}
// How far into a level's hand-over band a point is (0 inside, 1 at its square's edge or its reach).
fn levelBlend(L: LevelFrame, t: vec2<f32>, dist: f32, end: f32) -> f32 {
    let edge = max(abs(t.x - f32(N) * 0.5), abs(t.y - f32(N) * 0.5));
    if (L.rel.w == SPLAT_LAST) {
        return max(smoothstep(f32(N) * 0.5 - DITHER_BAND, f32(N) * 0.5 - 3.0, edge), smoothstep(end * 0.7, end, dist));
    }
    return max(smoothstep(f32(N) * 0.5 - BAND, f32(N) * 0.5 - 3.0, edge), smoothstep(end * 0.88, end, dist));
}
@fragment fn fs(i: VOut) -> @location(0) vec4<f32> {
    let dist = length(i.rel);
    // Where the individual trees still stand, the mesh comes in as they go (complementary dither); past the level's
    // span the next level draws; far off the terrain's baked canopy takes over.
    let tIn = smoothstep(canopy.fade.x, canopy.fade.y, dist);
    let dz = dither(i.clip.xy);
    // A tree stays while its rank is under 1 - tIn (forestPlace): its crown here shows from then on.
    // Nearer than where the trees begin to go, every tree is drawn: no canopy at all.
    if (dist < canopy.fade.x) { discard; }
    let crownRank = textureLoad(shades, clamp(vec2<i32>(i.texel), vec2<i32>(0), vec2<i32>(N - 1)), i32(lvl.level.rel.w), 0).g;
    if (crownRank < 1.0 - tIn) { discard; }
    // Levels hand over in a band (the last texels of a level's square, the last tenth of its reach): there the finer
    // keeps the pixels whose dither is over the blend, the coarser the rest, so the change is spread, not a seam.
    let dirW = normalize(canopy.camPlanet.xyz + i.rel);
    let own = select(levelBlend(lvl.level, levelTexel(lvl.level, dirW), dist, lvl.span.y), 0.0, lvl.level.rel.w >= ${CANOPY_LEVELS - 1}.0);
    // Each level draws until its band's end; the coarser one from there (the finer has morphed onto it by then). The last
    // crown level hands over to the first statistical one crown by crown, as the trees hand over to the crown levels:
    // a crown goes when the blend passes its rank (fixed to its tree), and the statistical level comes in by coverage
    // where they have gone (handOver, below). Nothing depends on the screen, so moving changes only the crowns whose
    // rank the blend passes. (A screen-space dither here flipped every pixel of a band hundreds of metres wide between
    // the two levels as the camera moved: the forest boiled.)
    if (lvl.level.rel.w == SPLAT_LAST) { if (crownRank < own) { discard; } }
    else if (own >= 1.0) { discard; }
    var handOver = 1.0;
    if (lvl.span.z > 0.5 && dist < lvl.span.x) {
        let tf = levelTexel(lvl.finer, dirW);
        if (all(tf > vec2<f32>(lvl.span.w)) && all(tf < vec2<f32>(f32(N) - lvl.span.w))) {
            let finerBlend = levelBlend(lvl.finer, tf, dist, lvl.span.x);
            if (lvl.finer.rel.w == SPLAT_LAST) { if (finerBlend <= 0.0) { discard; } handOver = finerBlend; }
            else if (finerBlend < 1.0) { discard; }
        }
    }
    let tOut = smoothstep(canopy.fade.z, canopy.fade.w, dist);
    if (dz < tOut) { discard; }
    let L = lvl.level;
    let t = vec2<i32>(i.texel);
    // A stand's edge: where the interpolated canopy falls under a metre and a half (crown outlines, not a wall).
    if (i.canopyH < 1.5) { discard; }
    // Crown levels: only where crowns were splatted (the texels' occupancy, bilinear, cut at a half). The surface between
    // a crown's texels and its gap's slopes over a whole quad; without this its slopes widened every crown by about
    // half a quad, and sparse stands (small crowns, wide gaps) drew half as much again as their trees hide.
    // (Cut lower on coarser texels: a crown a texel wide is a bilinear tent, whose area at a cut of 0.38 is the texel's.)
    if (!STATISTICAL && crownOccupancy(i.texel, i32(lvl.level.rel.w)) < OCCUPANCY_CUT[min(u32(lvl.level.rel.w), 2u)]) { discard; }
    // The texel's slope and the highest crown about it (made with the level: canopy slopes).
    let sl = textureLoad(slopes, clamp(t, vec2<i32>(0), vec2<i32>(N - 1)), i32(L.rel.w), 0);
    // Fine levels (single crowns): no wall under a crown's base down to the ground (a heightfield cannot overhang; a
    // trunk is under a pixel this far off): fragments far under the crowns about them are cut.
    if (!STATISTICAL && i.canopyH < 0.55 * sl.b * 64.0) { discard; }
    let toEye = -i.rel / dist;
    // The canopy's own relief over its ground (canopy slopes): the crowns' shading is about level ground, the ground's
    // slope to the sun scales their sunlight (below, made with the level).
    let gx = (sl.r - 0.5) * 8.0;
    let gz = (sl.g - 0.5) * 8.0;
    var n = normalize(i.up - L.east.xyz * gx - L.north.xyz * gz);
    var look = textureLoad(looks, clamp(t, vec2<i32>(0), vec2<i32>(N - 1)), i32(L.rel.w), 0);
    if (i.morph > 0.0) {
        // Colour and shape onto the coarser level's as the surface morphs (its relief, not a level surface: flattened,
        // the band caught the sun and showed as a bright strip moving with the camera).
        let tcC = clamp(vec2<i32>(levelTexel(lvl.coarser, dirW)), vec2<i32>(0), vec2<i32>(N - 1));
        let lookC = textureLoad(looks, tcC, i32(L.rel.w) + 1, 0);
        look = mix(look, lookC, i.morph);
        let slC = textureLoad(slopes, tcC, i32(L.rel.w) + 1, 0);
        let nC = normalize(i.up - lvl.coarser.east.xyz * ((slC.r - 0.5) * 8.0) - lvl.coarser.north.xyz * ((slC.g - 0.5) * 8.0));
        n = normalize(mix(n, nC, i.morph));
    }
    // Crowns and leaf clumps finer than the level's texels, as relief in the light (crownRelief): octaves dropped as
    // the pixel's footprint passes them; the finest levels have their crowns as geometry and take the clumps only.
    let footprint = dist * canopy.misc.x / max(abs(dot(toEye, i.up)), 0.2);
    let relief = crownRelief(canopy.camPlanet.xyz + i.rel, L.east.xyz, L.north.xyz, footprint, !STATISTICAL);
    n = normalize(n - (L.east.xyz * relief.x + L.north.xyz * relief.y));
    // Statistical levels (no crowns of their own) draw the trees' statistics: the stand's crowns over the share of the
    // ground their cover hides, the ground between them seen through (blended: the terrain under them is drawn), so
    // they agree with the crown levels where those hand over. While a crown spans a few pixels, crowns and gaps as a
    // crown-scale pattern cut at that share (ragged crown outlines at the stand's edge); past that, the share itself.
    // (Every level, so the crown levels and the statistical ones keep the same leaves where they hand over.)
    let leaves = leafSpeckle(canopy.camPlanet.xyz + i.rel, dist * canopy.misc.x);
    var gaps = leaves;
    var alpha = 1.0;
    var crowns: Crowns;
    crowns.shade = 0.0;
    if (STATISTICAL) {
        let wpos = canopy.camPlanet.xyz + i.rel;
        let pixel = dist * canopy.misc.x;
        let cov = saturate(coverAt(i.texel, i32(L.rel.w)) * densityAt(wpos, L.east.w, pixel));
        // Seen at a slant, crowns hide more of the ground between them.
        let mu = clamp(dot(toEye, i.up), 0.05, 1.0);
        let slant = min(sqrt(1.0 - mu * mu) / mu, 8.0);
        crowns = crownGrain(wpos, cov, 1.0 + CROWN_SIDE * slant, pixel, canopy.sunDir.xyz, max(i.canopyH, 2.0));
        alpha = crowns.cover;
        // In the last crown level's hand-over band its crowns have gone by handOver of their share, and stand over the
        // rest: this level draws over the ground they left, so the two together hide what the crowns did.
        if (handOver < 1.0) {
            let seenMean = 1.0 - pow(1.0 - min(cov, 0.98), 1.0 + CROWN_SIDE * slant);
            let share = handOver / max(1.0 - seenMean + seenMean * handOver, 1e-3);
            alpha *= share;
            crowns.shade *= share;
        }
        gaps = crowns.bright * crowns.ao * leaves;
        if (alpha + crowns.shade < 0.02) { discard; }
        // The domes' slopes into the normal (the face's axes laid on the ground here).
        let F = facePlane(normalize(wpos), 1.0);
        let ax = normalize(F.ax - i.up * dot(F.ax, i.up));
        let ay = normalize(F.ay - i.up * dot(F.ay, i.up));
        n = normalize(n - ax * crowns.slope.x - ay * crowns.slope.y);
    }
    // A canopy reflects less than its leaves (the shade inside crowns), deepened by the texel's occlusion.
    // CANOPY_TINT: the trees' branches, bark and yellowed leaves that show among their crowns (measured against the
    // trees drawn alone over the same ground: tools/perf/forest/bench.mjs FOREST_COMPARE).
    let albedo = look.rgb * look.rgb * 0.8 * mix(0.6, 1.0, look.a) * relief.z * gaps * CANOPY_TINT * select(1.0, STAT_CROWNS, STATISTICAL);
    var Li: TreeLightIn;
    Li.sunDir = canopy.sunDir.xyz; Li.sun = canopy.sun.rgb; Li.ambient = canopy.ambient.rgb; Li.up = i.up;
    // The land's light (TerrainLightMap: sun over the hills, open sky), as the terrain under the canopy and the trees
    // read it: forest and ground shaded by the same hills.
    Li.land = landLightAt(canopy.camPlanet.xyz + i.rel, clampSampler);
    Li.canopySky = mix(0.6, 1.0, look.a);
    // The ground's slope to the sun: crowns on a slope toward it take more of its light, on one away less, as the ground
    // beside them does (wrapped round their own relief, the crowns' light hardly followed the hills: a flat green).
    let slopeSun = sl.a * 3.0;
    var color = treeLight(albedo, normalize(mix(n, i.up, 0.25)), 1u, look.a, 0.35, toEye, i.sun * slopeSun, Li);
    // A stand's edge seen from the side: under the crowns, trunks in their shade, not a hedge. (From the side only:
    // from above, every crown's lower flank took it, and the crown levels read as dark grey blobs.)
    let steep = 1.0 - smoothstep(0.35, 0.7, dot(n, i.up));
    let above = length(canopy.camPlanet.xyz + i.rel) - canopy.camPlanet.w - i.ground;
    let crownTop = max(i.canopyH, 1.0);
    let under = steep * (1.0 - smoothstep(0.35, 0.6, above / crownTop)) * (1.0 - smoothstep(0.15, 0.4, dot(toEye, i.up)));
    if (under > 0.0) {
        let stripes = 0.55 + 0.45 * fract(sin(floor(dot(i.texel, vec2<f32>(0.71, 0.71)) * 3.0) * 43758.5) * 1.7);
        let bark = vec3<f32>(0.09, 0.08, 0.065) * stripes;
        let shade = treeLight(bark, n, 0u, 0.35, 0.0, toEye, 0.2, Li);
        color = mix(color, shade, under);
    }
    let altitude = length(canopy.camPlanet.xyz + i.rel) - canopy.camPlanet.w;
    // The ground between crowns in their shadow: drawn as the air alone over it, so the ground there is darkened under
    // its own haze (the terrain's colour is behind: blending keeps its share).
    let shadowA = crowns.shade * CROWN_SHADOW * (1.0 - alpha);
    let crownC = throughAir(color, altitude, dist, toEye, canopy.sunDir.xyz, i.airSun);
    let airOnly = throughAir(vec3<f32>(0.0), altitude, dist, toEye, canopy.sunDir.xyz, i.airSun);
    let total = alpha + shadowA;
    return vec4<f32>((crownC * alpha + airOnly * shadowA) / max(total, 1e-4), total);
}
`;
}

// Per frame, each level's blocks (frustum-culled on the CPU) on the GPU: a block whose bounding sphere lies wholly
// nearer than where the trees begin to hand over draws nothing (its fragments are all discarded) and one wholly behind
// the last frame's depth (ForestHiZ: trees, hills, nearer canopy) is hidden; the rest go to the level's indirect draw.
// (The mesh's fragment shader discards, which turns the GPU's hidden-surface removal off: culled blocks are the saving.)
function buildCullWGSL() {
    return /* wgsl */`
${COMMON}
struct CanopyFrame { clip: mat4x4<f32>, camPlanet: vec4<f32>, sunDir: vec4<f32>, sun: vec4<f32>, ambient: vec4<f32>, fade: vec4<f32>, misc: vec4<f32> };
struct LevelDraw { level: LevelFrame, span: vec4<f32>, finer: LevelFrame, grid: vec4<u32>, coarser: LevelFrame, morph: vec4<f32> };
@group(0) @binding(0) var<uniform> canopy: CanopyFrame;
@group(0) @binding(1) var heights: texture_2d_array<f32>;
@group(0) @binding(2) var groundNow_: texture_2d_array<f32>;
${buildHiZWGSL({ frame: [0, 3], map: [0, 4] })}
@group(1) @binding(0) var<uniform> lvl: LevelDraw;
@group(1) @binding(1) var<storage, read> candidates: array<u32>;
@group(1) @binding(2) var<storage, read_write> culled: array<u32>;
@group(1) @binding(3) var<storage, read_write> args: array<atomic<u32>>;
const N: i32 = ${CANOPY_SIZE};
const BLOCK: u32 = ${BLOCK}u;
const STEP: u32 = ${STEP}u;
fn pointAt(t: vec2<i32>) -> vec3<f32> {
    let L = lvl.level;
    let tc = clamp(t, vec2<i32>(0), vec2<i32>(N - 1));
    let hgt = textureLoad(heights, tc, i32(L.rel.w), 0).xy;
    var ground = hgt.x;
    let cached = textureLoad(groundNow_, tc / i32(STEP), i32(L.rel.w), 0).r;
    if (cached > -1.0e8) { ground = cached; }
    let xz = texelXZ(L, vec2<f32>(t) + 0.5);
    let delta = (L.east.xyz * xz.x + L.north.xyz * xz.y) / L.anchor.w;
    let l2 = dot(delta, delta);
    let l = sqrt(1.0 + l2);
    let dir = (L.anchor.xyz + delta) / l;
    let base = L.anchor.w * (delta - L.anchor.xyz * (l2 / (l + 1.0))) / l;
    return L.rel.xyz + base + dir * (ground + max(hgt.y, 0.0));
}
@compute @workgroup_size(64)
fn cull(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= lvl.grid.z) { return; }
    let block = candidates[id.x];
    let bx = block % lvl.grid.y; let by = block / lvl.grid.y;
    let t0 = vec2<i32>(vec2<u32>(bx, by) * BLOCK * lvl.grid.x);
    let side = i32(BLOCK * lvl.grid.x);
    // The block's box from a 3 x 3 sampling of its surface, widened for what lies between the samples (crowns up to
    // a few tens of metres, the morph onto the coarser level).
    var lo = vec3<f32>(1.0e9); var hi = vec3<f32>(-1.0e9);
    for (var j = 0; j <= 2; j++) {
        for (var i = 0; i <= 2; i++) {
            let p = pointAt(t0 + vec2<i32>(i, j) * (side / 2));
            lo = min(lo, p); hi = max(hi, p);
        }
    }
    let c = (lo + hi) * 0.5;
    let r = length(hi - lo) * 0.5 + 40.0 + 0.1 * lvl.level.east.w * f32(side);
    if (length(c) + r < canopy.fade.x) { return; }
    if (hizOccluded(c, r)) { return; }
    let at = atomicAdd(&args[1], 1u);
    culled[at] = block;
}
`;
}

// The ground the terrain draws under each vertex of a level, cached (refreshed a few levels a frame), so the canopy's
// vertices need not search the tile tables every frame.
function buildGroundNowWGSL() {
    return /* wgsl */`
${COMMON}
${ECOLOGY_LATTICE_WGSL}
${buildDrawnGroundWGSL({ frame: [0, 0], loaded: [0, 1], visible: [0, 2], height: [0, 3] })}
${GROUND_ANY_WGSL}
@group(0) @binding(4) var<uniform> level: LevelFrame;
@group(0) @binding(5) var outGround: texture_storage_2d<r32float, write>;
const VERTS: u32 = ${CANOPY_SIZE / STEP}u;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x > VERTS || id.y > VERTS) { return; }
    let t = vec2<f32>(id.xy * ${STEP}u) + 0.5;
    let dir = levelDirection(level, texelXZ(level, t));
    let fuv = ecoDirectionToFace(dir);
    let gp = clamp(fuv.yz, vec2<f32>(0.0), vec2<f32>(0.999999)) * f32(1u << (ground.tables.y + GROUND_LEVELS));
    let drawn = groundAnyAt(u32(fuv.x), vec2<u32>(floor(gp)), fract(gp));
    textureStore(outGround, vec2<i32>(id.xy), vec4<f32>(select(-1.0e9, drawn.x, drawn.y > 0.5), 0.0, 0.0, 0.0));
}
`;
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };
const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
// ecoFaceDirection's (u, v) axes per face (ecologyLattice.wgsl.js): st = uv * 2 - 1.
const FACE_UV = [
    { u: [0, 0, -1], v: [0, 1, 0] }, { u: [0, 0, 1], v: [0, 1, 0] }, { u: [1, 0, 0], v: [0, 0, -1] },
    { u: [1, 0, 0], v: [0, 0, 1] }, { u: [1, 0, 0], v: [0, 1, 0] }, { u: [-1, 0, 0], v: [0, 1, 0] },
];

export class ForestCanopyLayer {
    constructor({ device, forest, ecology, tileManager, planetConfig, format, speciesAges, variants, air }) {
        Object.assign(this, { device, forest, ecology, tileManager, planetConfig, format, speciesAges, variants, air });
        this.levels = Array.from({ length: CANOPY_LEVELS }, (_, k) => ({ k, texel: CANOPY_TEXEL0 * (1 << k), anchor: null, built: -1, version: -1, rebuildAt: 0 }));
        this._frame = new Float32Array(FRAME_FLOATS);
        /** A level hands over where its texel is this many pixels (quads are two texels). */
        this.texelPixels = 1.0;
        /** Tools (tools/perf/forest/bandMatch.mjs): this level drawn alone, over all of its square (-1: every level). */
        this.soloLevel = -1;
        this.ready = false;
    }

    async initialize() {
        const d = this.device, U = GPUBufferUsage, T = GPUTextureUsage;
        const n = CANOPY_SIZE;
        this.heights = d.createTexture({ label: 'Canopy heights', size: [n, n, CANOPY_LEVELS], format: 'rg32float', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING | T.COPY_SRC });
        this.looks = d.createTexture({ label: 'Canopy looks', size: [n, n, CANOPY_LEVELS], format: 'rgba8unorm', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING | T.COPY_SRC });
        this.groundNow = d.createTexture({ label: 'Canopy ground now', size: [n / STEP + 1, n / STEP + 1, CANOPY_LEVELS], format: 'r32float', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING });
        this.shades = d.createTexture({ label: 'Canopy sun', size: [n, n, CANOPY_LEVELS], format: 'rgba8unorm', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING });
        // The surface's slope (east, north) and the highest crown about each texel, made with the level: the fragment
        // shader reads one texel for its normal instead of five heights.
        this.slopes = d.createTexture({ label: 'Canopy slopes', size: [n, n, CANOPY_LEVELS], format: 'rgba8unorm', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING });
        this._ground = d.createBuffer({ label: 'Canopy ground', size: n * n * 4, usage: U.STORAGE });
        this._top = d.createBuffer({ label: 'Canopy tops', size: n * n * 4, usage: U.STORAGE });
        this._crowns = d.createBuffer({ label: 'Canopy crowns', size: n * n * 4, usage: U.STORAGE });
        // Each level its own build uniforms: two levels built in one frame must not overwrite each other's before the
        // commands run (queue writes land before the frame's commands).
        for (const L of this.levels) L.buildFrames = Array.from({ length: 8 }, () => d.createBuffer({ label: `Canopy build frame ${L.k}`, size: 256, usage: U.UNIFORM | U.COPY_DST }));
        const code = buildBuildWGSL({ field: this.forest.fieldConfig, speciesAges: this.speciesAges, variants: this.variants,
            standColors: forestStandColors(this.ecology.compiled) });
        const module = d.createShaderModule({ label: 'Canopy build', code });
        const drawModule = d.createShaderModule({ label: 'Canopy draw', code: buildDrawWGSL(this.forest.fieldConfig.seed ?? 0, forestStandColors(this.ecology.compiled)) });
        const errors = (await Promise.all([module, drawModule].map(m => m.getCompilationInfo()))).flatMap(i => i.messages.filter(m => m.type === 'error'));
        if (errors.length) throw new Error(errors.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
        const C = GPUShaderStage.COMPUTE, V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT;
        const b = (binding, visibility, rest) => ({ binding, visibility, ...rest });
        const ro = { buffer: { type: 'read-only-storage' } }, rw = { buffer: { type: 'storage' } }, uniform = { buffer: { type: 'uniform' } };
        const array = s => ({ texture: { sampleType: s, viewDimension: '2d-array' } });
        this._buildLayout = d.createBindGroupLayout({ label: 'Canopy build', entries: [
            b(0, C, uniform), b(1, C, uniform), b(2, C, ro), b(3, C, ro), b(4, C, array('unfilterable-float')), b(5, C, array('float')),
            b(6, C, array('uint')), b(7, C, ro), b(8, C, ro), b(9, C, ro), b(10, C, rw), b(11, C, rw),
            b(12, C, { storageTexture: { access: 'write-only', format: 'rg32float' } }), b(13, C, { storageTexture: { access: 'write-only', format: 'rgba8unorm' } }),
            b(14, C, rw), b(15, C, { storageTexture: { access: 'write-only', format: 'rgba8unorm' } }),
            b(16, C, { storageTexture: { access: 'write-only', format: 'rgba8unorm' } })] });
        const buildLayout = d.createPipelineLayout({ bindGroupLayouts: [this._buildLayout] });
        [this._base, this._splat, this._resolve, this._shade] = await Promise.all(['base', 'splat', 'resolve', 'shade'].map(entryPoint =>
            d.createComputePipelineAsync({ label: `Canopy ${entryPoint}`, layout: buildLayout, compute: { module, entryPoint } })));
        this._drawLayout = d.createBindGroupLayout({ label: 'Canopy draw', entries: [
            b(0, V | F, uniform), b(1, V | F, array('unfilterable-float')), b(2, F, array('float')), b(3, V | F, uniform), b(4, F, array('float')),
            b(5, V | F, { sampler: { type: 'filtering' } }), b(6, V | F, array('float')), b(7, V, array('unfilterable-float')), b(8, F, array('float')),
            b(9, F, uniform), b(10, F, array('float')), b(11, V, { texture: { sampleType: 'float' } })] });
        this._levelLayout = d.createBindGroupLayout({ label: 'Canopy level', entries: [b(0, V | F, uniform), b(1, V, ro)] });
        this._groundLayout = d.createBindGroupLayout({ label: 'Canopy ground now', entries: [
            b(0, C, uniform), b(1, C, ro), b(2, C, ro), b(3, C, array('unfilterable-float')), b(4, C, uniform),
            b(5, C, { storageTexture: { access: 'write-only', format: 'r32float' } })] });
        const groundModule = d.createShaderModule({ label: 'Canopy ground now', code: buildGroundNowWGSL() });
        const gErr = (await groundModule.getCompilationInfo()).messages.filter(m => m.type === 'error');
        if (gErr.length) throw new Error(gErr.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
        this._groundNowPipeline = await d.createComputePipelineAsync({ label: 'Canopy ground now',
            layout: d.createPipelineLayout({ bindGroupLayouts: [this._groundLayout] }), compute: { module: groundModule, entryPoint: 'main' } });
        // GPU block culling (buildCullWGSL).
        this._cullLayout0 = d.createBindGroupLayout({ label: 'Canopy cull', entries: [
            b(0, C, uniform), b(1, C, array('unfilterable-float')), b(2, C, array('unfilterable-float')), b(3, C, uniform),
            b(4, C, { texture: { sampleType: 'unfilterable-float' } })] });
        this._cullLayout1 = d.createBindGroupLayout({ label: 'Canopy cull level', entries: [b(0, C, uniform), b(1, C, ro), b(2, C, rw), b(3, C, rw)] });
        const cullModule = d.createShaderModule({ label: 'Canopy cull', code: buildCullWGSL() });
        const cErr = (await cullModule.getCompilationInfo()).messages.filter(m => m.type === 'error');
        if (cErr.length) throw new Error(cErr.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
        this._cullPipeline = await d.createComputePipelineAsync({ label: 'Canopy cull',
            layout: d.createPipelineLayout({ bindGroupLayouts: [this._cullLayout0, this._cullLayout1] }), compute: { module: cullModule, entryPoint: 'cull' } });
        // The crown levels' pipeline and the statistical levels' (blended: they show the ground between their crowns).
        // (Only the statistical levels blend: blending on the crown levels, which are opaque, cost 1.4 ms at 70 m.)
        const meshPipeline = (label, statistical) => d.createRenderPipelineAsync({ label,
            layout: d.createPipelineLayout({ bindGroupLayouts: [this._drawLayout, this._levelLayout] }),
            vertex: { module: drawModule, entryPoint: 'vs' },
            fragment: { module: drawModule, entryPoint: 'fs', constants: { STATISTICAL: statistical ? 1 : 0 },
                targets: [statistical ? { format: this.format, blend: CANOPY_BLEND } : { format: this.format }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' } });
        [this._pipeline, this._statPipeline] = await Promise.all([meshPipeline('Canopy crowns', false), meshPipeline('Canopy statistics', true)]);
        // One block's indices (shared by every block and level).
        const idx = new Uint32Array(BLOCK * BLOCK * 6);
        let o = 0;
        for (let y = 0; y < BLOCK; y++) for (let x = 0; x < BLOCK; x++) {
            const a = y * (BLOCK + 1) + x, c = a + BLOCK + 1;
            idx.set([a, c, a + 1, a + 1, c, c + 1], o); o += 6;
        }
        this._indices = d.createBuffer({ label: 'Canopy block indices', size: idx.byteLength, usage: U.INDEX | U.COPY_DST });
        d.queue.writeBuffer(this._indices, 0, idx);
        this._frameBuffer = d.createBuffer({ label: 'Canopy frame', size: FRAME_FLOATS * 4, usage: U.UNIFORM | U.COPY_DST });
        for (const L of this.levels) {
            L.uniform = d.createBuffer({ label: `Canopy level ${L.k}`, size: 256, usage: U.UNIFORM | U.COPY_DST });
            L.blocks = d.createBuffer({ label: `Canopy blocks ${L.k}`, size: BLOCKS * BLOCKS * 4, usage: U.STORAGE | U.COPY_DST });
            // The blocks that survive the GPU cull, and the level's indirect draw (instance count filled by the cull).
            L.culled = d.createBuffer({ label: `Canopy culled ${L.k}`, size: BLOCKS * BLOCKS * 4, usage: U.STORAGE });
            L.args = d.createBuffer({ label: `Canopy args ${L.k}`, size: 20, usage: U.STORAGE | U.INDIRECT | U.COPY_DST });
            L.group = d.createBindGroup({ layout: this._levelLayout, entries: [{ binding: 0, resource: { buffer: L.uniform } }, { binding: 1, resource: { buffer: L.culled } }] });
            L.cullGroup = d.createBindGroup({ layout: this._cullLayout1, entries: [L.uniform, L.blocks, L.culled, L.args].map((buffer, binding) => ({ binding, resource: { buffer } })) });
            L.data = new Float32Array(64);
        }
        this._heightsView = this.heights.createView({ dimension: '2d-array' });
        this._looksView = this.looks.createView({ dimension: '2d-array' });
        this._shadesView = this.shades.createView({ dimension: '2d-array' });
        this._slopesView = this.slopes.createView({ dimension: '2d-array' });
        this._groundNowView = this.groundNow.createView({ dimension: '2d-array' });
        this._groundNowLayers = this.levels.map(L => this.groundNow.createView({ dimension: '2d', baseArrayLayer: L.k, arrayLayerCount: 1 }));
        this._groundTurn = 0;
        this._sampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
        this.ready = true;
    }

    _levelFrame(L, camRel) {
        const R = this.planetConfig.radius;
        const A = L.anchor, E = L.east, Nn = L.north;
        const rel = A.map((a, i) => a * R - camRel[i]);
        return [...A, R, ...E, L.texel, ...Nn, CANOPY_SIZE, ...rel, L.k];
    }

    /**
     * Where a level is anchored when it is rebuilt. Rebuilt in place (the ecology or the sun changed), it keeps its
     * anchor; moved, it goes by whole quads in its own plane and keeps its axes, so the same places keep (nearly) the
     * same texels. (Anchored at the camera at every rebuild, the grid slid by a fraction of a texel each time, and the
     * stands' outlines, heights and colours shimmered every second or two while tiles streamed in.)
     */
    _anchor(L, up, moved) {
        if (L.anchor && !moved) return;
        if (!L.anchor || dot(up, L.anchor) < 0.9) {
            const pole = Math.abs(up[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
            L.anchor = [...up]; L.east = unit(cross(pole, up)); L.north = cross(up, L.east);
            return;
        }
        const R = this.planetConfig.radius, quad = L.texel * levelStep(L.k);
        const a = dot(up, L.anchor);
        const x = Math.round(dot(up, L.east) / a * R / quad) * quad, z = Math.round(dot(up, L.north) / a * R / quad) * quad;
        const A = unit(A_plus(L.anchor, L.east, L.north, x / R, z / R));
        const E = unit(L.east.map((v, i) => v - A[i] * dot(L.east, A)));
        L.anchor = A; L.east = E; L.north = cross(A, E);
    }

    /** Faces and cell ranges the level's square covers (conservative): [{ face, x0, y0, side }]. */
    _cellRanges(L, patchLevel) {
        const R = this.planetConfig.radius, half = CANOPY_SIZE * L.texel / 2 + 15;
        const cells = 2 ** patchLevel / 2;
        const points = [];
        for (let i = 0; i <= 16; i++) for (let j = 0; j <= 16; j++) {
            if (i > 0 && i < 16 && j > 0 && j < 16 && (i % 4 || j % 4)) continue;
            const x = (i / 16 * 2 - 1) * half, z = (j / 16 * 2 - 1) * half;
            points.push(unit(A_plus(L.anchor, L.east, L.north, x / R, z / R)));
        }
        const out = [];
        for (let face = 0; face < 6; face++) {
            const ax = FACES[face], { u, v } = FACE_UV[face];
            let lo = [Infinity, Infinity], hi = [-Infinity, -Infinity], on = false;
            for (const p of points) {
                const m = dot(p, ax);
                if (m <= 0.05) continue;
                const st = [dot(p, u) / m, dot(p, v) / m];
                const uv = st.map(s => (s + 1) / 2);
                if (uv.every(c => c >= 0 && c <= 1)) on = true;
                for (let c = 0; c < 2; c++) { lo[c] = Math.min(lo[c], uv[c]); hi[c] = Math.max(hi[c], uv[c]); }
            }
            if (!on) continue;
            const a = lo.map(x => Math.max(0, Math.floor(Math.max(0, x) * cells) - 2));
            const bb = hi.map(x => Math.min(cells - 1, Math.ceil(Math.min(1, x) * cells) + 2));
            if (bb[0] < a[0] || bb[1] < a[1]) continue;
            out.push({ face, x0: a[0], y0: a[1], side: Math.max(bb[0] - a[0], bb[1] - a[1]) + 1 });
        }
        return out;
    }

    _sourcesReady() {
        return !!this.tileManager.getArrayTextures()?.height?._gpuTexture?.view && !!this.forest._groundFrame?.faces;
    }

    /** Before the frame's draws: rebuild what is due (at most two levels a frame). camRel: the camera (doubles). */
    update(encoder, { camRel, sun }) {
        if (!this.ready) return;
        if (sun) this._sun = sun;
        const R = this.planetConfig.radius;
        const up = unit(camRel);
        const now = performance.now();
        const version = this.ecology.version();
        let built = 0;
        for (const L of this.levels) {
            const half = CANOPY_SIZE * L.texel / 2;
            let due = !L.anchor;
            if (L.anchor) {
                const a = dot(up, L.anchor);
                const off = Math.hypot(dot(up, L.east) / a, dot(up, L.north) / a) * R;
                const turned = this._sun && L.sun && dot(this._sun, L.sun) < Math.cos(1.5 * Math.PI / 180);
                // (The last crown level by an eighth: where it ends at its square, its jumps showed as a strip of the
                // forest turning granular at once.)
                L.moved = off > half / (L.k === CANOPY_SPLAT_LEVELS - 1 ? 8 : 4);
                due = L.moved || turned || (version !== L.version && now - L.rebuildAt > 1500 + 500 * L.k);
            }
            if (!due || built >= 2) continue;
            if (!this._sourcesReady()) return;
            this._anchor(L, up, L.moved);
            L.moved = false;
            L.version = version; L.rebuildAt = now;
            this._build(encoder, L, camRel);
            built++;
        }
    }

    _build(encoder, L, camRel) {
        const d = this.device;
        const level = this._levelFrame(L, camRel);
        const splat = L.k < CANOPY_SPLAT_LEVELS;
        const patchLevel = this.tileManager.quadtreeGPU.maxDepth + 6;
        const ranges = splat ? this._cellRanges(L, patchLevel) : [];
        const frames = [{ face: 0, x0: 0, y0: 0, side: 0 }, ...ranges].slice(0, L.buildFrames.length);
        const views = [this.heights.createView({ dimension: '2d', baseArrayLayer: L.k, arrayLayerCount: 1 }),
            this.looks.createView({ dimension: '2d', baseArrayLayer: L.k, arrayLayerCount: 1 }),
            this.shades.createView({ dimension: '2d', baseArrayLayer: L.k, arrayLayerCount: 1 }),
            this.slopes.createView({ dimension: '2d', baseArrayLayer: L.k, arrayLayerCount: 1 })];
        const groups = frames.map((r, i) => {
            const data = new Float32Array(64), u = new Uint32Array(data.buffer);
            data.set(level, 0);
            u.set([r.face, r.x0, r.y0, r.side], 16);
            // Ecology texels about twice the level's (never finer than the trees' own depth): stable as tiles refine.
            const maxDepth = this.tileManager.quadtreeGPU.maxDepth;
            const ecoDepth = Math.max(0, Math.min(maxDepth - 4, maxDepth + 1 - Math.round(Math.log2(L.texel * 2))));
            data.set([this.forest.config.density, splat ? 1 : 0, ecoDepth, 0], 20);
            data.set([...(this._sun ?? [0, 1, 0]), 0], 24);
            d.queue.writeBuffer(L.buildFrames[i], 0, data);
            return d.createBindGroup({ layout: this._buildLayout, entries: [
                ...[{ buffer: L.buildFrames[i] }, ...this.forest._groundFrame.resources(this.tileManager.quadtreeGPU, this.tileManager.getArrayTextures().height._gpuTexture.view),
                    ...this.ecology.resources, { buffer: this.forest._stands }, { buffer: this.forest.assets.archetypeTable },
                    { buffer: this._ground }, { buffer: this._crowns }, views[0], views[1], { buffer: this._top }, views[2], views[3]].map((resource, binding) => ({ binding, resource }))] });
        });
        const n = CANOPY_SIZE / 8;
        const pass = encoder.beginComputePass({ label: `Canopy build ${L.k}` });
        pass.setPipeline(this._base); pass.setBindGroup(0, groups[0]); pass.dispatchWorkgroups(n, n);
        if (splat) {
            pass.setPipeline(this._splat);
            ranges.forEach((r, i) => { if (i + 1 < groups.length) { pass.setBindGroup(0, groups[i + 1]); pass.dispatchWorkgroups(Math.ceil(r.side / 8), Math.ceil(r.side / 8)); } });
        }
        pass.setPipeline(this._resolve); pass.setBindGroup(0, groups[0]); pass.dispatchWorkgroups(n, n);
        pass.setPipeline(this._shade); pass.dispatchWorkgroups(n, n);
        pass.end();
        L.sun = [...(this._sun ?? [0, 1, 0])];
        L.built = performance.now();
    }

    /** Per frame: frame uniform, each level's distance span and visible blocks. */
    prepare({ encoder, clip, camRel, sun, sunColor, ambient, pixelAngle, fadeStart, reach, bakedFrom, bakedTo }) {
        if (!this.ready) return;
        const R = this.planetConfig.radius;
        const f = this._frame;
        const solo = this.soloLevel >= 0;
        f.fill(0);
        f.set(clip, 0); f.set([...camRel, R], 16); f.set([...sun, 0], 20); f.set([...sunColor, 0], 24); f.set([...ambient, 0], 28);
        // (A level drawn alone for tools also stands where the trees do: no hand-over to them.)
        f.set([solo ? 0 : fadeStart, solo ? 1e-3 : reach, bakedFrom, bakedTo], 32); f.set([pixelAngle, 0, 0, 0], 36);
        this.device.queue.writeBuffer(this._frameBuffer, 0, f);
        const row = r => [clip[r], clip[4 + r], clip[8 + r], clip[12 + r]];
        const r0 = row(0), r1 = row(1), r3 = row(3);
        const planes = [r3.map((x, i) => x + r0[i]), r3.map((x, i) => x - r0[i]), r3.map((x, i) => x + r1[i]), r3.map((x, i) => x - r1[i])]
            .map(p => { const l = Math.hypot(p[0], p[1], p[2]) || 1; return p.map(x => x / l); });
        let finer = null;
        const camUp = unit(camRel);
        const altitude = Math.hypot(...camRel) - R;
        const vertical = Math.max(Math.abs(altitude + 500), Math.abs(altitude - this.planetConfig.maxTerrainHeight - 60));
        // The least height between the camera and any canopy: from high up the fine levels' blocks are all beyond their
        // reach (drawn, every fragment was discarded: hundreds of thousands of triangles from a few kilometres up).
        const above = Math.max(0, altitude - this.planetConfig.maxTerrainHeight - 60);
        for (const L of this.levels) {
            L.visible = 0;
            if (!L.anchor || L.built < 0 || (solo && L.k !== this.soloLevel)) continue;
            const half = CANOPY_SIZE * L.texel / 2;
            // Its end: where its texel would be under texelPixels (the last level: where the baked canopy has taken over).
            const last = L.k === CANOPY_LEVELS - 1;
            const end = solo ? 1e7 : last ? bakedTo : Math.max(reach, L.texel / (this.texelPixels * pixelAngle));
            L.span = [finer ? finer.end : 0, end];
            const data = L.data;
            data.fill(0);
            data.set(this._levelFrame(L, camRel), 0);
            data.set([finer ? finer.end : 0, end, finer ? 1 : 0, 2], 16);
            const step = levelStep(L.k), blocks = CANOPY_SIZE / (BLOCK * step);
            new Uint32Array(data.buffer).set([step, blocks, 0, 0], 36);
            const coarser = this.levels[L.k + 1];
            // (The last crown level does not morph onto the first statistical one: it hands over by dither.)
            const morph = !solo && L.k !== CANOPY_SPLAT_LEVELS - 1 && !!(coarser?.anchor && coarser.built >= 0);
            if (morph) data.set(this._levelFrame(coarser, camRel), 40);
            data.set([morph ? 1 : 0, 0, 0, 0], 56);
            if (finer) data.set(this._levelFrame(finer.L, camRel), 20);
            this.device.queue.writeBuffer(L.uniform, 0, data);
            // Blocks: not wholly where the finer level draws, not wholly past this level's end, in the frustum.
            const list = [];
            const bs = BLOCK * step * L.texel;
            for (let by = 0; by < blocks; by++) for (let bx = 0; bx < blocks; bx++) {
                const cx = (bx + 0.5) * bs - half, cz = (by + 0.5) * bs - half;
                const dir = unit(A_plus(L.anchor, L.east, L.north, cx / R, cz / R));
                const p = dir.map((x, i) => x * R - camRel[i]);
                const rad = bs * 0.75 + 60;
                const along = p.reduce((a, x, i) => a + x * camUp[i], 0);
                const horiz = Math.hypot(...p.map((x, i) => x - camUp[i] * along));
                if (Math.hypot(Math.max(0, horiz - rad), above) > end + 50) continue;
                // Wholly where the finer level draws (inside its square, clear of its hand-over band, within its reach).
                // Spans are 3D distances: bound the block's farthest 3D distance with the height between camera and ground.
                // (The last crown level's band is wider: the last 30 % of its reach, 160 texels of its square.)
                const dithered = finer?.L.k === CANOPY_SPLAT_LEVELS - 1;
                if (finer && Math.hypot(horiz + rad, vertical) < finer.end * (dithered ? 0.68 : 0.85) && [[-1, -1], [1, -1], [-1, 1], [1, 1]].every(([sx, sz]) => {
                    const c = unit(A_plus(L.anchor, L.east, L.north, (cx + sx * bs / 2) / R, (cz + sz * bs / 2) / R));
                    const a = dot(c, finer.L.anchor);
                    const tx = dot(c, finer.L.east) / a * R / finer.L.texel, tz = dot(c, finer.L.north) / a * R / finer.L.texel;
                    return Math.max(Math.abs(tx), Math.abs(tz)) < CANOPY_SIZE / 2 - (dithered ? 168 : 56);
                })) continue;
                // In the frustum: the block stands somewhere between the sea floor and the highest ground (its point
                // above is at sea level only), so it is culled only when that whole column lies outside one plane. (Tested
                // at sea level alone, blocks under a camera over high ground fell below the view and were culled: a band
                // with no forest where the trees hand over, and block-shaped holes seen from higher up.)
                const lowP = dir.map((x, i) => x * (R - 500) - camRel[i]);
                const highP = dir.map((x, i) => x * (R + this.planetConfig.maxTerrainHeight + 60) - camRel[i]);
                if (planes.some(pl => Math.max(pl[0] * lowP[0] + pl[1] * lowP[1] + pl[2] * lowP[2], pl[0] * highP[0] + pl[1] * highP[1] + pl[2] * highP[2]) + pl[3] < -rad - 60)) continue;
                list.push(by * blocks + bx);
            }
            L.visible = list.length;
            // The candidates' count for the GPU cull (grid.z), and the level's draw reset (its instance count is the cull's).
            new Uint32Array(data.buffer).set([list.length], 38);
            this.device.queue.writeBuffer(L.uniform, 38 * 4, data, 38, 1);
            this.device.queue.writeBuffer(L.args, 0, new Uint32Array([BLOCK * BLOCK * 6, 0, 0, 0, 0]));
            if (list.length) this.device.queue.writeBuffer(L.blocks, 0, new Uint32Array(list));
            finer = { L, end, half };
        }
        // The ground under each vertex: levels just built at once, then one more a frame.
        const heightView = this.tileManager.getArrayTextures()?.height?._gpuTexture?.view;
        if (encoder && heightView && this.forest._groundFrame?.buffer) {
            const res = this.forest._groundFrame.resources(this.tileManager.quadtreeGPU, heightView);
            const key = res.map(r => r?.buffer ?? r);
            if (!this._groundKey || this._groundKey.some((x, i) => x !== key[i])) { this._groundKey = key; this._groundGroups = null; }
            this._groundGroups ??= this.levels.map(L => this.device.createBindGroup({ layout: this._groundLayout, entries: [
                ...res, { buffer: L.uniform }, this._groundNowLayers[L.k]].map((resource, binding) => ({ binding, resource })) }));
            const live = this.levels.filter(L => L.anchor && L.built >= 0);
            const due = live.filter(L => L.groundFor !== L.built);
            // (One level a frame: a sweep of all eight takes eight frames; tiles refine slower than that.)
            if (live.length) due.push(live[(this._groundTurn++) % live.length]);
            const pass = encoder.beginComputePass({ label: 'Canopy ground now' });
            pass.setPipeline(this._groundNowPipeline);
            const v = Math.ceil((CANOPY_SIZE / STEP + 1) / 8);
            for (const L of new Set(due)) { pass.setBindGroup(0, this._groundGroups[L.k]); pass.dispatchWorkgroups(v, v); L.groundFor = L.built; }
            pass.end();
        }
        // The GPU cull: each level's candidates against the trees' hand-over and the last frame's depth.
        const hiz = this.forest.hiz;
        if (encoder && hiz?.view && this.levels.some(L => L.visible)) {
            if (!this._cullGroup || this._cullHiz !== hiz.view) {
                this._cullHiz = hiz.view;
                this._cullGroup = this.device.createBindGroup({ layout: this._cullLayout0, entries: [
                    { buffer: this._frameBuffer }, this._heightsView, this._groundNowView, ...hiz.resources].map((resource, binding) => ({ binding, resource })) });
            }
            const pass = encoder.beginComputePass({ label: 'Canopy cull' });
            pass.setPipeline(this._cullPipeline);
            pass.setBindGroup(0, this._cullGroup);
            for (const L of this.levels) {
                if (!L.visible) continue;
                pass.setBindGroup(1, L.cullGroup);
                pass.dispatchWorkgroups(Math.ceil(L.visible / 64));
            }
            pass.end();
        }
        const land = this.forest.landLight?.resources, lut = this.air?._lutView;
        if (this._drawLut !== lut) this._drawGroup = null;
        if (!this._drawGroup && this.air?.frame && this.air?.view && land?.frame && land?.map && lut) {
            this._drawLut = lut;
            this._drawGroup = this.device.createBindGroup({ layout: this._drawLayout, entries: [
                { buffer: this._frameBuffer }, this._heightsView, this._looksView, { buffer: this.air.frame }, this.air.view, this._sampler, this._shadesView,
                this._groundNowView, this._slopesView, { buffer: land.frame }, land.map, lut,
            ].map((resource, binding) => ({ binding, resource })) });
        }
    }

    draw(pass) {
        if (!this.ready || !this._drawGroup) return;
        pass.setBindGroup(0, this._drawGroup);
        pass.setIndexBuffer(this._indices, 'uint32');
        let current = null;
        for (const L of this.levels) {
            if (!L.visible) continue;
            const pipeline = L.k < CANOPY_SPLAT_LEVELS ? this._pipeline : this._statPipeline;
            if (pipeline !== current) { pass.setPipeline(pipeline); current = pipeline; }
            pass.setBindGroup(1, L.group);
            pass.drawIndexedIndirect(L.args, 0);
        }
    }

    /** A level's heights read back as a 32x32 map ('N' no ground, '#' canopy, '.' bare), for tools. */
    async debugLevel(k) {
        const d = this.device, n = CANOPY_SIZE;
        const buf = d.createBuffer({ size: n * n * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const e = d.createCommandEncoder();
        e.copyTextureToBuffer({ texture: this.heights, origin: { x: 0, y: 0, z: k } }, { buffer: buf, bytesPerRow: n * 8, rowsPerImage: n }, [n, n, 1]);
        d.queue.submit([e.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const f = new Float32Array(buf.getMappedRange().slice(0));
        buf.destroy();
        let none = 0, canopy = 0;
        const rows = [];
        for (let y = 0; y < 32; y++) {
            let row = '';
            for (let x = 0; x < 32; x++) {
                let nn = 0, cc = 0;
                for (let yy = 0; yy < 32; yy += 4) for (let xx = 0; xx < 32; xx += 4) {
                    const i = ((y * 32 + yy) * n + x * 32 + xx) * 2;
                    if (f[i] < -1e8) nn++; else if (f[i + 1] > 0.5) cc++;
                }
                row += nn > 32 ? 'N' : cc > 16 ? '#' : cc > 0 ? '+' : '.';
            }
            rows.push(row);
        }
        for (let i = 0; i < n * n; i++) { if (f[i * 2] < -1e8) none++; else if (f[i * 2 + 1] > 0.5) canopy++; }
        const L = this.levels[k];
        return { none, canopy, map: rows.join('\n'), anchor: L.anchor, span: L.span };
    }

    stats() {
        return this.levels.map(L => ({ level: L.k, texel: L.texel, span: L.span, blocks: L.visible, triangles: L.visible * BLOCK * BLOCK * 2 }));
    }

    destroy() {
        for (const x of [this.heights, this.looks, this.shades, this.groundNow, this._top, this._ground, this._crowns, this._indices, this._frameBuffer,
            ...this.levels.flatMap(L => [L.uniform, L.blocks, L.culled, L.args, ...(L.buildFrames ?? [])])]) x?.destroy();
    }
}

function A_plus(A, E, N, x, z) { return [A[0] + E[0] * x + N[0] * z, A[1] + E[1] * x + N[1] * z, A[2] + E[2] * x + N[2] * z]; }

export { buildBuildWGSL as buildCanopyBuildWGSL, buildDrawWGSL as buildCanopyDrawWGSL, buildGroundNowWGSL as buildCanopyGroundWGSL, buildCullWGSL as buildCanopyCullWGSL };
