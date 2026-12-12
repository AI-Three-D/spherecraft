// @ts-nocheck
// The ecology field for shaders (ECOLOGY_FOUNDATION_PLAN.md F3, F4, F6; EcologyField.js). Readers see quantities, never
// the storage: buildEcologyReadWGSL declares the bindings and EcologySample / ecologyAtLayer / ecologyAtPatch.
//
// Habitat (made from climate, terrain and water, always): suitability (how much forest the place could carry, 0..1)
// and standHint (the stand the registry's rules prefer). Realized (made by the forest producer; empty until one exists,
// or by the mock forest when asked for): cover (share of the footprint under crowns), crownLAI (leaf area per unit of
// crown-projected area, inside crowns), top (cover-weighted crown tops over the stable ground, m), stand (categorical).
// A sample describes one texel's footprint at its tile's level. Stand ids are never filtered.

import { ECO_TURN_WGSL } from './ecologyNeighbours.js';

export const ECO_MISSING = 0;
export const ECO_PENDING = 1;
export const ECO_READY = 2;
/** Stand id of open ground, and of unknown. */
export const ECO_STAND_OPEN = 0;
export const ECO_STAND_UNKNOWN = 65535;
/** Storage scales: crownLAI / 8 and top / 64 m in rgba8unorm (EcologyField.js). */
export const ECO_LAI_SCALE = 8;
export const ECO_TOP_SCALE = 64;

export const ECOLOGY_SAMPLE_WGSL = /* wgsl */`
const ECO_READY: u32 = 0u;
const ECO_FALLBACK: u32 = 1u;
const ECO_UNKNOWN: u32 = 2u;
const ECO_STAND_OPEN: u32 = ${ECO_STAND_OPEN}u;
const ECO_STAND_UNKNOWN: u32 = ${ECO_STAND_UNKNOWN}u;
struct EcologySample {
    status: u32,          // ECO_READY, ECO_FALLBACK (from an ancestor tile), ECO_UNKNOWN (neutral: no forest)
    suitability: f32,
    standHint: u32,
    cover: f32,
    crownLAI: f32,
    top: f32,
    stand: u32,
};
fn ecologyUnknown() -> EcologySample { return EcologySample(ECO_UNKNOWN, 0.0, ECO_STAND_UNKNOWN, 0.0, 0.0, 0.0, ECO_STAND_UNKNOWN); }

// ---- light under the canopy (F6): broad, at the texel's footprint. Direct sun through the realized canopy at the sun's
// height (sunUp: its cosine to the vertical): gaps pass it whole, crowns as Beer-Lambert of their own leaf area
// (G = 0.5). The sky as the share not under crowns, a little through them. A receiver above the ground leaves the
// canopy's shade by the crown tops. A first approximation, to be fitted once there is a forest to fit it against.
fn canopyTransmission(e: EcologySample, sunUp: f32) -> f32 {
    if (e.status == ECO_UNKNOWN || e.cover <= 0.0) { return 1.0; }
    return (1.0 - e.cover) + e.cover * exp(-0.5 * e.crownLAI / max(sunUp, 0.1));
}
fn canopySky(e: EcologySample) -> f32 {
    if (e.status == ECO_UNKNOWN) { return 1.0; }
    return 1.0 - 0.7 * e.cover;
}
fn canopyShare(heightAboveGround: f32, top: f32) -> f32 {
    return 1.0 - smoothstep(0.6 * max(top, 0.5), max(top, 0.5), heightAboveGround);
}
// The land light's (sun, sky) factors under the canopy for a receiver so high over the ground (m).
fn canopyLight(e: EcologySample, sunUp: f32, heightAboveGround: f32) -> vec2<f32> {
    let s = canopyShare(heightAboveGround, e.top);
    return vec2<f32>(mix(1.0, canopyTransmission(e, sunUp), s), mix(1.0, canopySky(e), s));
}
// ---- sun flecks (F6): until the forest provides its near shadows (nearShadowAt), a first approximation from the
// realized canopy. Its gaps are a dapple of sun on what lies under it, their share its gap fraction (the noise's
// threshold for a share, fitted to within 1 %); crowns pass their own transmission between. The dapple's mean is the
// broad transmission (canopyTransmission). The pattern is the canopy's seen along the sun from some 18 m under it, so it
// moves as the sun does. Readers fade it to its mean far off (canopyDappleFar).
fn ecoDappleHash(c: vec3<i32>) -> f32 {
    var h = (bitcast<u32>(c.x) * 0x8DA6B343u) ^ (bitcast<u32>(c.y) * 0xD8163841u) ^ (bitcast<u32>(c.z) * 0xCB1AB31Fu);
    h = (h ^ (h >> 16u)) * 0x7FEB352Du;
    h = (h ^ (h >> 15u)) * 0x846CA68Bu;
    h = h ^ (h >> 16u);
    return f32(h >> 8u) / 16777216.0;
}
fn ecoDappleNoise(p: vec3<f32>) -> f32 {
    let i = vec3<i32>(floor(p));
    let f = p - floor(p);
    let w = f * f * (3.0 - 2.0 * f);
    let a = mix(ecoDappleHash(i), ecoDappleHash(i + vec3<i32>(1, 0, 0)), w.x);
    let b = mix(ecoDappleHash(i + vec3<i32>(0, 1, 0)), ecoDappleHash(i + vec3<i32>(1, 1, 0)), w.x);
    let c = mix(ecoDappleHash(i + vec3<i32>(0, 0, 1)), ecoDappleHash(i + vec3<i32>(1, 0, 1)), w.x);
    let d = mix(ecoDappleHash(i + vec3<i32>(0, 1, 1)), ecoDappleHash(i + vec3<i32>(1, 1, 1)), w.x);
    return mix(mix(a, b, w.y), mix(c, d, w.y), w.z);
}
// A sample's gap fraction, and its crowns' own transmission at the sun's height (sunUp: its cosine to the vertical).
fn canopyGap(e: EcologySample) -> f32 { return select(1.0 - e.cover, 1.0, e.status == ECO_UNKNOWN || e.cover <= 0.0); }
fn canopyCrownTransmission(e: EcologySample, sunUp: f32) -> f32 { return exp(-0.5 * e.crownLAI / max(sunUp, 0.1)); }
// The direct sun's share at a place (dir: its direction from the planet's centre; radius: the planet's, m).
fn canopyDapple(gap: f32, crownT: f32, dir: vec3<f32>, radius: f32, sunDir: vec3<f32>) -> f32 {
    if (gap >= 0.999) { return 1.0; }
    let p = (dir * radius + sunDir * (18.0 / max(dot(sunDir, dir), 0.15))) / 3.0;
    // Pools some 3 m across, ragged with flecks of a metre and less.
    let n = 0.55 * ecoDappleNoise(p) + 0.3 * ecoDappleNoise(p * 2.7 + vec3<f32>(17.3, 5.1, 9.7))
        + 0.15 * ecoDappleNoise(p * 7.3 + vec3<f32>(3.7, 11.9, 2.3));
    let g = saturate(gap);
    let threshold = 0.73753 + g * (-0.86700 + g * (1.17592 - 0.78389 * g));
    return crownT + (1.0 - crownT) * smoothstep(threshold - 0.02, threshold + 0.02, n);
}
// The same faded to its mean (the broad transmission) by far (0..1), where its metre-wide flecks are under a few pixels:
// by distance for what stands up (canopyDappleFar), by the pixel's footprint on the ground (canopyDappleBlur).
fn canopyDappleMix(gap: f32, crownT: f32, dir: vec3<f32>, radius: f32, sunDir: vec3<f32>, far: f32) -> f32 {
    let mean = gap + (1.0 - gap) * crownT;
    if (far >= 1.0) { return mean; }
    return mix(canopyDapple(gap, crownT, dir, radius, sunDir), mean, far);
}
fn canopyDappleFar(gap: f32, crownT: f32, dir: vec3<f32>, radius: f32, sunDir: vec3<f32>, distance: f32) -> f32 {
    return canopyDappleMix(gap, crownT, dir, radius, sunDir, smoothstep(80.0, 200.0, distance));
}
// footprint: metres of ground a pixel spans (on a slope seen at a slant, far more along it).
fn canopyDappleBlur(gap: f32, crownT: f32, dir: vec3<f32>, radius: f32, sunDir: vec3<f32>, footprint: f32) -> f32 {
    return canopyDappleMix(gap, crownT, dir, radius, sunDir, smoothstep(0.12, 0.35, footprint));
}
// Debug views of the field (a terrain debug mode): 1 suitability, 2 realized cover, 3 stand hint, 4 realized stand,
// 5 crownLAI (0..8), 6 crown tops (0..40 m), 7 status (green ready, amber from an ancestor, red unknown).
fn ecologyStandColour(stand: u32) -> vec3<f32> {
    if (stand == ECO_STAND_OPEN) { return vec3<f32>(0.85, 0.80, 0.55); }
    if (stand == ECO_STAND_UNKNOWN) { return vec3<f32>(0.6, 0.0, 0.6); }
    let h = stand * 2654435761u;
    return vec3<f32>(f32(h & 255u), f32((h >> 8u) & 255u), f32((h >> 16u) & 255u)) / 255.0 * 0.8 + 0.1;
}
fn ecologyDebugColour(e: EcologySample, mode: u32) -> vec3<f32> {
    switch (mode) {
        case 1u: { return mix(vec3<f32>(0.35, 0.3, 0.25), vec3<f32>(0.1, 0.6, 0.15), e.suitability); }
        case 2u: { return mix(vec3<f32>(0.85, 0.85, 0.75), vec3<f32>(0.05, 0.3, 0.08), e.cover); }
        case 3u: { return ecologyStandColour(e.standHint); }
        case 4u: { return ecologyStandColour(e.stand); }
        case 5u: { return vec3<f32>(e.crownLAI / 8.0); }
        case 6u: { return vec3<f32>(e.top / 40.0); }
        default: {
            if (e.status == ECO_READY) { return vec3<f32>(0.2, 0.7, 0.2); }
            if (e.status == ECO_FALLBACK) { return vec3<f32>(0.9, 0.6, 0.1); }
            return vec3<f32>(0.8, 0.1, 0.1);
        }
    }
}

`;

/**
 * a, b, layers: [group, binding] of the field's two textures and its layer records. withPatch: also ecologyAtPatch,
 * which needs drawnGround.wgsl.js (groundLookupLayer, groundTileKey, groundInTile, ground).
 */
export function buildEcologyReadWGSL({ a = [0, 0], b = [0, 1], layers = [0, 2], withPatch = false, nearShadowCode = null } = {}) {
    const at = ([g, k]) => `@group(${g}) @binding(${k})`;
    return /* wgsl */`${ECOLOGY_SAMPLE_WGSL}
${nearShadowCode ?? 'fn nearShadowAt(rel: vec3<f32>) -> f32 { return 1.0; }\nfn nearShadowCoverage(rel: vec3<f32>) -> f32 { return 0.0; }'}
${at(a)} var ecologyA: texture_2d_array<f32>;
${at(b)} var ecologyB: texture_2d_array<u32>;
// Per pool layer: the owner tile's key (lo, hi), state (0 missing, 1 pending, 2 ready) | version << 2, the pool's
// layer version it was made from. After the records (as many as layers), four per layer: its neighbours' table
// (ecologyNeighbours.js), two words a direction, naming only neighbours whose field is made (EcologyField.js keeps it
// so, written with the records).
${at(layers)} var<storage, read> ecologyLayers: array<vec4<u32>>;

fn ecologyReadyLayer(layer: i32) -> bool {
    return layer >= 0 && (ecologyLayers[layer].z & 3u) == ${ECO_READY}u;
}
${ECO_TURN_WGSL}
// The texel t of a layer's tile (texel middles at (t + 0.5) / size across it): past the tile's edges the texel of the
// tile across, of the same depth, where its field is made (the table names no other; each texel is one tile's alone, so a blend between texels
// runs on across the edge, a cube face's included: its texels may run turned there); else this tile's nearest.
// (layer, texel x, texel y). Without branches, so that the reads of several go out together.
fn ecologyTexelRef(layer: i32, t: vec2<i32>, size: i32) -> vec3<i32> {
    let s = vec2<i32>(select(select(0, 1, t.x >= size), -1, t.x < 0), select(select(0, 1, t.y >= size), -1, t.y < 0));
    let own = vec3<i32>(layer, clamp(t, vec2<i32>(0), vec2<i32>(size - 1)));
    let raw = u32((s.x + 1) + 3 * (s.y + 1));
    let slot = select(raw, raw - 1u, raw > 4u);
    let layers = arrayLength(&ecologyLayers) / 5u;
    let pair = ecologyLayers[layers + u32(layer) * 4u + slot / 2u];
    let e = select(pair.xy, pair.zw, (slot & 1u) == 1u);
    let next = e.x & 0xFFFu;
    let across = (s.x != 0 || s.y != 0) & ((e.x >> 31u) != 0u);
    let p = vec2<f32>(t) + 0.5 - (vec2<f32>(s) + 0.5) * f32(size);
    let q = ecoTurn(p, (e.x >> 12u) & 7u) + 0.5 * f32(size);
    return select(own, vec3<i32>(i32(next), clamp(vec2<i32>(floor(q)), vec2<i32>(0), vec2<i32>(size - 1))), across);
}
// The four texels from i: i, i + (1, 0), i + (0, 1), i + (1, 1), as ecologyTexelRef finds them. Inside the tile (nearly
// everywhere) they are this layer's own, by one test; only a square across an edge looks up the tiles across. All four
// are found before any is read, so the four reads go out together.
struct EcologyQuad { a: vec3<i32>, b: vec3<i32>, c: vec3<i32>, d: vec3<i32> };
fn ecologyQuadRefs(layer: i32, i: vec2<i32>, size: i32) -> EcologyQuad {
    if (all(i >= vec2<i32>(0)) && all(i < vec2<i32>(size - 1))) {
        return EcologyQuad(vec3<i32>(layer, i), vec3<i32>(layer, i.x + 1, i.y), vec3<i32>(layer, i.x, i.y + 1),
            vec3<i32>(layer, i + 1));
    }
    return EcologyQuad(ecologyTexelRef(layer, i, size), ecologyTexelRef(layer, i + vec2<i32>(1, 0), size),
        ecologyTexelRef(layer, i + vec2<i32>(0, 1), size), ecologyTexelRef(layer, i + vec2<i32>(1, 1), size));
}
// The field at a point of a pool layer (0..1 across its tile): ECO_READY, or ECO_UNKNOWN when the layer's field is not
// made (or belongs to another tile). The quantities between texels, the stands at the nearest.
fn ecologyAtLayer(layer: i32, local: vec2<f32>) -> EcologySample {
    if (!ecologyReadyLayer(layer)) { return ecologyUnknown(); }
    let size = i32(textureDimensions(ecologyA).x);
    let at = clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * f32(size) - 0.5;
    let i = vec2<i32>(floor(at));
    let f = at - floor(at);
    let r = ecologyQuadRefs(layer, i, size);
    let a0 = textureLoad(ecologyA, r.a.yz, r.a.x, 0);
    let a1 = textureLoad(ecologyA, r.b.yz, r.b.x, 0);
    let a2 = textureLoad(ecologyA, r.c.yz, r.c.x, 0);
    let a3 = textureLoad(ecologyA, r.d.yz, r.d.x, 0);
    // The nearest of the four.
    let n = select(select(r.a, r.b, f.x >= 0.5), select(r.c, r.d, f.x >= 0.5), f.y >= 0.5);
    let s = textureLoad(ecologyB, n.yz, n.x, 0).r;
    let q = mix(mix(a0, a1, f.x), mix(a2, a3, f.x), f.y);
    return EcologySample(ECO_READY, q.x, s >> 16u, q.y, q.z * ${ECO_LAI_SCALE}.0, q.w * ${ECO_TOP_SCALE}.0, s & 0xFFFFu);
}
// Only the stand at a point of a pool layer (its nearest texel), 0 when the layer's field is not made: for a lookup moved
// off the point to break the texels' edges between stands.
fn ecologyStandAt(layer: i32, local: vec2<f32>) -> u32 {
    if (!ecologyReadyLayer(layer)) { return 0u; }
    let size = i32(textureDimensions(ecologyB).x);
    let r = ecologyTexelRef(layer, vec2<i32>(round(clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * f32(size) - 0.5)), size);
    return textureLoad(ecologyB, r.yz, r.x, 0).r >> 16u;
}

// The stands and pools around a point, for every reader of them (the terrain's floor and pools, the grass, the props):
// read through these, they agree at every point, and no stand or pool takes the texels' square outlines.
// - ecologyTexelsAt: the four texels around the point and their bilinear weights, at the point moved by a world-anchored
//   warp (up to 0.6 texel, over two texels), and the pool share there (the texels' stored shares, between them).
// - ecologyStandChoice: the stand that grows there, of the four's: each takes its weight plus a smooth world noise of
//   its own and the most wins, so a boundary is a wiggly curve within about half a texel of where the weights cross.
// The warp and the noise scale with the layer's texel (2 R / 2^depth / size), anchored in the world, and past a tile's
// edge the texels are the tile's across it (ecologyTexelRef), so tiles of one depth agree across their edges, a cube
// face's included.
struct EcologyTexels { stand: vec4<u32>, w: vec4<f32>, pool: f32, texelM: f32 };
fn ecoEdgeHash(p: vec3<i32>, seed: u32) -> f32 {
    var v = bitcast<vec3<u32>>(p) * 1664525u + vec3<u32>(1013904223u + seed * 2654435761u);
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    v ^= v >> vec3<u32>(16u);
    v.x += v.y * v.z;
    return f32(v.x >> 8u) / 16777216.0;
}
// Value noise 0..1 (smooth, trilinear between lattice points a unit apart).
fn ecoEdgeNoise(p: vec3<f32>, seed: u32) -> f32 {
    let i = vec3<i32>(floor(p));
    let f = p - floor(p);
    let u = f * f * (3.0 - 2.0 * f);
    let x00 = mix(ecoEdgeHash(i, seed), ecoEdgeHash(i + vec3<i32>(1, 0, 0), seed), u.x);
    let x10 = mix(ecoEdgeHash(i + vec3<i32>(0, 1, 0), seed), ecoEdgeHash(i + vec3<i32>(1, 1, 0), seed), u.x);
    let x01 = mix(ecoEdgeHash(i + vec3<i32>(0, 0, 1), seed), ecoEdgeHash(i + vec3<i32>(1, 0, 1), seed), u.x);
    let x11 = mix(ecoEdgeHash(i + vec3<i32>(0, 1, 1), seed), ecoEdgeHash(i + vec3<i32>(1, 1, 1), seed), u.x);
    return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}
// world: the point (m, from the planet's centre). hint: the habitats' stands (the high half), else the realized ones.
// All 0 where the layer's field is not made.
fn ecologyTexelsAt(layer: i32, local: vec2<f32>, world: vec3<f32>, hint: bool) -> EcologyTexels {
    var r = EcologyTexels(vec4<u32>(0u), vec4<f32>(0.0), 0.0, 1.0);
    if (!ecologyReadyLayer(layer)) { return r; }
    let size = vec2<i32>(textureDimensions(ecologyB));
    let depth = min(ecologyLayers[layer].y & 0xFFFFu, 30u);
    r.texelM = 2.0 * length(world) / (f32(1u << depth) * f32(size.x));
    let q = world / (2.0 * r.texelM);
    let warp = (vec2<f32>(ecoEdgeNoise(q, 11u), ecoEdgeNoise(q, 12u)) - 0.5) * 1.2;
    let at = clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(size) - 0.5 + warp;
    let i = vec2<i32>(floor(at));
    let f = at - floor(at);
    let refs = ecologyQuadRefs(layer, i, size.x);
    let t0 = textureLoad(ecologyB, refs.a.yz, refs.a.x, 0).rg;
    let t1 = textureLoad(ecologyB, refs.b.yz, refs.b.x, 0).rg;
    let t2 = textureLoad(ecologyB, refs.c.yz, refs.c.x, 0).rg;
    let t3 = textureLoad(ecologyB, refs.d.yz, refs.d.x, 0).rg;
    let words = vec4<u32>(t0.x, t1.x, t2.x, t3.x);
    r.stand = select(words & vec4<u32>(0xFFFFu), words >> vec4<u32>(16u), hint);
    r.w = vec4<f32>((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
    r.pool = dot(r.w, bitcast<vec4<f32>>(vec4<u32>(t0.y, t1.y, t2.y, t3.y)));
    return r;
}
// footprint: metres a pixel (or a patch) spans; the noise fades out as it nears the texel, so far off it never
// shimmers (the plain weights decide there).
fn ecologyStandChoice(t: EcologyTexels, world: vec3<f32>, footprint: f32) -> u32 {
    let amp = 0.7 * (1.0 - smoothstep(0.15, 0.5, footprint / t.texelM));
    let q = world / (0.7 * t.texelM);
    var best = t.stand.x;
    var most = -1e9;
    for (var k = 0; k < 4; k++) {
        let s = t.stand[k];
        var seen = false;
        for (var m = 0; m < k; m++) { if (t.stand[m] == s) { seen = true; } }
        if (seen) { continue; }
        var w = 0.0;
        for (var m = 0; m < 4; m++) { if (t.stand[m] == s) { w += t.w[m]; } }
        var score = w;
        if (amp > 0.0) {
            score += amp * (0.65 * ecoEdgeNoise(q, 101u + s * 7u) + 0.35 * ecoEdgeNoise(q * 2.7, 211u + s * 13u) - 0.5);
        }
        if (score > most) { most = score; best = s; }
    }
    return best;
}
${withPatch ? `
// The field at a point of patch p (f within it): the finest loaded tile whose field is made for it; an ancestor's when a
// finer loaded tile's is not made yet (ECO_FALLBACK); else ECO_UNKNOWN. A layer counts only if its record names that
// tile.
// The pool layer whose field serves patch p, as ecologyAtPatch finds it (the finest loaded tile whose field is made
// for it): (its layer, the shift from patches to its tile), or (-1, 0).
fn ecologyLayerAtPatch(face: u32, p: vec2<u32>) -> vec2<i32> {
    for (var k = 0u; k < 8u && k <= ground.tables.y; k++) {
        let depth = ground.tables.y - k;
        let shift = GROUND_LEVELS + k;
        let t = p >> vec2<u32>(shift);
        let layer = groundLookupLayer(face, depth, t.x, t.y);
        if (layer < 0) { continue; }
        let l = layer & 4095;
        let record = ecologyLayers[l];
        let key = groundTileKey(face, depth, t.x, t.y);
        if (record.x != key.x || record.y != key.y || (record.z & 3u) != ${ECO_READY}u) { continue; }
        return vec2<i32>(l, i32(shift));
    }
    return vec2<i32>(-1, 0);
}
// ecologyTexelsAt at a point of patch p (f within it; world: the point, m from the planet's centre).
fn ecologyTexelsAtPatch(face: u32, p: vec2<u32>, f: vec2<f32>, world: vec3<f32>, hint: bool) -> EcologyTexels {
    let at = ecologyLayerAtPatch(face, p);
    if (at.x < 0) { return EcologyTexels(vec4<u32>(0u), vec4<f32>(0.0), 0.0, 1.0); }
    return ecologyTexelsAt(at.x, groundInTile(p, u32(at.y), f), world, hint);
}
fn ecologyAtPatch(face: u32, p: vec2<u32>, f: vec2<f32>) -> EcologySample {
    var skipped = false;
    for (var k = 0u; k < 8u && k <= ground.tables.y; k++) {
        let depth = ground.tables.y - k;
        let shift = GROUND_LEVELS + k;
        let t = p >> vec2<u32>(shift);
        let layer = groundLookupLayer(face, depth, t.x, t.y);
        if (layer < 0) { continue; }
        let l = layer & 4095;
        let record = ecologyLayers[l];
        let key = groundTileKey(face, depth, t.x, t.y);
        if (record.x != key.x || record.y != key.y || (record.z & 3u) != ${ECO_READY}u) { skipped = true; continue; }
        var e = ecologyAtLayer(l, groundInTile(p, shift, f));
        if (skipped) { e.status = ECO_FALLBACK; }
        return e;
    }
    return ecologyUnknown();
}` : ''}
`;
}
