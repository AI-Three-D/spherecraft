// @ts-nocheck
// The ecology field for shaders (ECOLOGY_FOUNDATION_PLAN.md F3, F4, F6; EcologyField.js). Readers see quantities, never
// the storage: buildEcologyReadWGSL declares the bindings and EcologySample / ecologyAtLayer / ecologyAtPatch.
//
// Habitat (made from climate, terrain and water, always): suitability (how much forest the place could carry, 0..1)
// and standHint (the stand the registry's rules prefer). Realized (made by the forest producer; empty until one exists,
// or by the mock forest when asked for): cover (share of the footprint under crowns), crownLAI (leaf area per unit of
// crown-projected area, inside crowns), top (cover-weighted crown tops over the stable ground, m), stand (categorical).
// A sample describes one texel's footprint at its tile's level. Stand ids are never filtered.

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

// Sun flecks and trunk shadows near the camera (the forest's near shadows: a correction of mean 1 over each broad
// texel, so the canopy's mean extinction is applied once). 1 until the forest provides it.
fn nearShadowAt(rel: vec3<f32>) -> f32 { return 1.0; }
`;

/**
 * a, b, layers: [group, binding] of the field's two textures and its layer records. withPatch: also ecologyAtPatch,
 * which needs drawnGround.wgsl.js (groundLookupLayer, groundTileKey, groundInTile, ground).
 */
export function buildEcologyReadWGSL({ a = [0, 0], b = [0, 1], layers = [0, 2], withPatch = false } = {}) {
    const at = ([g, k]) => `@group(${g}) @binding(${k})`;
    return /* wgsl */`${ECOLOGY_SAMPLE_WGSL}
${at(a)} var ecologyA: texture_2d_array<f32>;
${at(b)} var ecologyB: texture_2d_array<u32>;
// Per pool layer: the owner tile's key (lo, hi), state (0 missing, 1 pending, 2 ready) | version << 2, the pool's
// layer version it was made from.
${at(layers)} var<storage, read> ecologyLayers: array<vec4<u32>>;

fn ecologyReadyLayer(layer: i32) -> bool {
    return layer >= 0 && (ecologyLayers[layer].z & 3u) == ${ECO_READY}u;
}
// The field at a point of a pool layer (0..1 across its tile): ECO_READY, or ECO_UNKNOWN when the layer's field is not
// made (or belongs to another tile). The quantities between texels, the stands at the nearest.
fn ecologyAtLayer(layer: i32, local: vec2<f32>) -> EcologySample {
    if (!ecologyReadyLayer(layer)) { return ecologyUnknown(); }
    let size = vec2<i32>(textureDimensions(ecologyA));
    let at = clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(size) - 0.5;
    let i = clamp(vec2<i32>(floor(at)), vec2<i32>(0), size - 1);
    let j = min(i + 1, size - 1);
    let f = saturate(at - vec2<f32>(i));
    let q = mix(mix(textureLoad(ecologyA, i, layer, 0), textureLoad(ecologyA, vec2<i32>(j.x, i.y), layer, 0), f.x),
        mix(textureLoad(ecologyA, vec2<i32>(i.x, j.y), layer, 0), textureLoad(ecologyA, j, layer, 0), f.x), f.y);
    let nearest = clamp(vec2<i32>(round(at)), vec2<i32>(0), size - 1);
    let s = textureLoad(ecologyB, nearest, layer, 0).r;
    return EcologySample(ECO_READY, q.x, s >> 16u, q.y, q.z * ${ECO_LAI_SCALE}.0, q.w * ${ECO_TOP_SCALE}.0, s & 0xFFFFu);
}
// Only the stand at a point of a pool layer (its nearest texel), 0 when the layer's field is not made: for a lookup moved
// off the point to break the texels' edges between stands.
fn ecologyStandAt(layer: i32, local: vec2<f32>) -> u32 {
    if (!ecologyReadyLayer(layer)) { return 0u; }
    let size = vec2<i32>(textureDimensions(ecologyB));
    let nearest = clamp(vec2<i32>(round(clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(size) - 0.5)), vec2<i32>(0), size - 1);
    return textureLoad(ecologyB, nearest, layer, 0).r >> 16u;
}
${withPatch ? `
// The field at a point of patch p (f within it): the finest loaded tile whose field is made for it; an ancestor's when a
// finer loaded tile's is not made yet (ECO_FALLBACK); else ECO_UNKNOWN. A layer counts only if its record names that
// tile.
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
