// core/world/terrain-generator/groundRelief.js
//
// The low relief of gentle ground on the erosion oracle's terrain (planet-cut mode 4): knolls, hummocks and the
// hollows between them, a few metres high and 40-640 m across, on the plains, valley floors and gentle uplands
// between the oracle's planet nodes (~200 m). The oracle's spline draws such ground perfectly smooth; the meso
// gullies (oracleDetail.wgsl.js) are on slopes only. A lake's shore is where its level meets the ground, so on
// smooth ground it was the spline's own contour: blobs, straight sides, smooth edges (owner 2026-12-14). With this
// relief the shore wanders round knolls and into hollows, low knolls stand as islands, and small hollows hold ponds.
//
// It is part of the ground the water is computed on: the export's water (tools/erosion-oracle/game/flowWater.mjs,
// levelGrid.mjs openAtlas drawn) adds groundRelief() to the ground it solves on, and the game adds groundRelief_d
// (groundReliefWgsl) to the ground it draws (planetCutPreview.wgsl.js oracleHeight_d): one ground for both, so the
// lakes the export finds lie in the game's hollows and their shores follow the game's knolls.
//
// Its height (m) at a point: AMPLITUDE x gentle x rock x patch x n, where
//   n      an fbm of WAVE_M first wavelength (Hurst ~0.7: the larger knolls higher, as such ground is), divided by
//          its standard deviation (so AMPLITUDE is the relief's spread where everything is full);
//   gentle 1 on ground gentler than SLOPE[0], 0 steeper than SLOPE[1] (the spline's slope), by the same smoothstep
//          as the gullies come in over (oracleDetail.wgsl.js ORACLE_GULLY_SLOPES): the relief is the ground's detail
//          where the gullies are not, so every slope has its share of one or the other. (Version 1 faded it out over
//          2-10 %, while the gullies came in over 4-35 %: valley sides of 7-15 %, where most lake shores lie, had
//          neither, and their shores were the spline's contours: blobs, and straight sides along the oracle's
//          straight valleys. On a slope its own gradient, 0.03-0.07, is gentler than the ground's: there it makes no
//          hollows, it moves the contours by its height over the slope, a shore's bays and points.)
//   rock   ROCK[0] on the softest rock .. ROCK[1] on the hardest (the export's hardness; knobs on hard rock, smoother
//          drift on soft);
//   patch  PATCH[0] .. 1 in patches of PATCH_KM: some plains smooth, others hummocky;
//   peat   1 - smoothstep(PEAT[0], PEAT[1], wet), wet the export's placed ground wetness there (oracleWetness.js,
//          planetCutPreview.wgsl.js terrainWetness: 0.5 at the wet ground's edge, 1 deep in it): a mire's surface is
//          peat, which fills the hollows of the ground under it, so the relief gives way where the ground is wet
//          through. Without it the relief made the flattest ground less flat and the drainage found it drier (land
//          wet share 0.147 to 0.090). An export with peat ships as its wetness the share of the ground wet through
//          before the relief, not counting open water (tools/erosion-oracle/game/peatWetness.mjs), so the relief
//          and the ground it is drawn on do not depend on each other; the old lakes' basins keep their relief.
//          Optional: an export without it draws its relief everywhere.
// The planet's radius does not enter: wavelengths and heights are metres on any planet (planetScale.js).
//
// An export built with it records its parameters in its oracle.json (relief: GROUND_RELIEF as it was), and the game
// draws that export's relief from them; an export without them (built before it) gets none, so its water still fits.

import { fbmMetricSphere3D } from '../shaders/webgpu/noiseLibraryJs.js';
import { ORACLE_FIELDS, ORACLE_GULLY_SLOPES } from './oracleDetail.wgsl.js';

export const GROUND_RELIEF = Object.freeze({
    format: 'ground-relief-v1',
    amplitudeM: 3.0,
    waveM: 640,
    octaves: 5,
    gain: 0.62,
    std: 0.143,           // the fbm's standard deviation (measured over the sphere: groundRelief.test.js)
    slope: [...ORACLE_GULLY_SLOPES],
    rock: [0.6, 1.25],
    patchKm: 4,
    patch: [0.25, 1],
    seed: 7321,
    peat: [0.45, 0.8],
});
// Parameters an export's relief may leave out (it was built before them): peat.
const OPTIONAL = new Set(['peat']);

const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** The rock's style 0 (soft) .. 1 (hard) from the export's hardness (oracleDetail.wgsl.js does the same). */
export const rockStyle = hard => smoothstep(-0.6, 0.9, hard);

/** An export's relief parameters (its oracle.json relief), checked; null where it has none. */
export function reliefParams(relief) {
    if (relief == null) return null;
    if (relief.format !== GROUND_RELIEF.format) throw new Error(`ground relief: format ${relief.format}, this code draws ${GROUND_RELIEF.format}`);
    for (const k of Object.keys(GROUND_RELIEF)) if (!(k in relief) && !OPTIONAL.has(k)) throw new Error(`ground relief: no ${k}`);
    return relief;
}

/** The share of the relief peat leaves at placed wetness wet (-1: none known, all of it). */
export const reliefPeat = (wet, R = GROUND_RELIEF) => (R.peat && wet >= 0 ? 1 - smoothstep(R.peat[0], R.peat[1], wet) : 1);

/**
 * The relief (m) at unit direction d on a planet of radius radiusM, where the spline's slope is slope (m/m), the
 * rock's hardness hard (the export's, 0 where none) and the placed wetness wet (oracleWetnessAt, -1 where none); R:
 * the parameters (an export's, by default these).
 */
export function groundRelief(d, radiusM, slope, hard, R = GROUND_RELIEF, wet = -1) {
    const gentle = (1 - smoothstep(R.slope[0], R.slope[1], slope)) * reliefPeat(wet, R);
    if (gentle <= 0) return 0;
    const rock = R.rock[0] + (R.rock[1] - R.rock[0]) * rockStyle(hard);
    const p = smoothstep(-0.35, 0.35, fbmMetricSphere3D(d, R.patchKm, 1000, radiusM, 2, R.seed + 1, 2, 0.5));
    const patch = R.patch[0] + (R.patch[1] - R.patch[0]) * p;
    const n = fbmMetricSphere3D(d, R.waveM / 1000, 1000, radiusM, R.octaves, R.seed, 2, R.gain) / R.std;
    return R.amplitudeM * gentle * rock * patch * n;
}

/** The export's hardness at a node from its packed second channel (oracleDetail.wgsl.js oracleFieldTap): [hard, w]. */
export function unpackHardness(v) {
    if (!v) return [0, 0];
    return [(v >>> 11) * (ORACLE_FIELDS.hardSpan / 31) + ORACLE_FIELDS.hardMin, 1];
}

const num = v => {
    const s = String(Number(v));
    return /[.eE]/.test(s) ? s : `${s}.0`;
};

/**
 * WGSL: fn groundRelief_d(dir, base) -> the relief (m, dual: value, d/d dir) where the spline's own ground is base
 * (m, dual). fields: the export's rock fields format (its oracle.json), else medium rock. Needs the noise library
 * (fbmAuto_d), mtnFacePos and planetCutAtlas, and with peat terrainWetness (planetCutPreview.wgsl.js). The planet's radius is noiseReferenceRadiusM(), which the oracle's game
 * sets to the planet's (webgpuTerrainGenerator.js: no noiseReferenceRadiusM configured).
 */
export function groundReliefWgsl({ fields = null, relief = null } = {}) {
    const R = reliefParams(relief);
    if (!R) return /* wgsl */`
fn groundRelief_d(dir: vec3<f32>, base: vec4<f32>) -> vec4<f32> { return vec4<f32>(0.0); }
`;
    const hard = fields === ORACLE_FIELDS.format;
    return /* wgsl */`
// The export's hardness at dir and its weight: bilinear between the planet nodes (oracleDetail.wgsl.js oracleFields).
fn groundReliefHardness(dir: vec3<f32>) -> f32 {
    ${hard ? `let face = mtnFacePos(dir);
    let cells = f32(textureDimensions(planetCutAtlas).x - 1u);
    let pixel = (vec2<f32>(face.x, face.y) * 0.5 + 0.5) * cells;
    let node = vec2<i32>(clamp(floor(pixel), vec2<f32>(0.0), vec2<f32>(cells - 1.0)));
    let t = clamp(pixel - vec2<f32>(node), vec2<f32>(0.0), vec2<f32>(1.0));
    var s = vec2<f32>(0.0);
    for (var k = 0; k < 4; k++) {
        let o = vec2<i32>(k & 1, k >> 1u);
        let v = textureLoad(planetCutAtlas, node + o, face.face, 0).y;
        let w = select(1.0 - t.x, t.x, o.x == 1) * select(1.0 - t.y, t.y, o.y == 1);
        if (v != 0u) { s += vec2<f32>(f32(v >> 11u) * ${num(ORACLE_FIELDS.hardSpan / 31)} + ${num(ORACLE_FIELDS.hardMin)}, 1.0) * w; }
    }
    return select(0.0, s.x / s.y, s.y > 0.001);` : 'return 0.0;'}
}

// The low relief of gentle ground (groundRelief.js): knolls and hollows a few metres high, 40-640 m across.
fn groundRelief_d(dir: vec3<f32>, base: vec4<f32>) -> vec4<f32> {
    let Rm = noiseReferenceRadiusM();
    let slope = length(base.yzw - dir * dot(dir, base.yzw)) / Rm;
    var gentle = 1.0 - smoothstep(${num(R.slope[0])}, ${num(R.slope[1])}, slope);${R.peat ? `
    // peat: none where the ground is wet through (terrainWetness, -1 where the export has none)
    let wet = terrainWetness(dir);
    gentle *= select(1.0, 1.0 - smoothstep(${num(R.peat[0])}, ${num(R.peat[1])}, wet), wet >= 0.0);` : ''}
    if (gentle <= 0.0) { return vec4<f32>(0.0); }
    let style = smoothstep(-0.6, 0.9, groundReliefHardness(dir));
    let rock = mix(${num(R.rock[0])}, ${num(R.rock[1])}, style);
    let p = dSmoothstep(-0.35, 0.35, fbmAuto_d(dir, ${num(R.patchKm)}, 2, ${R.seed + 1}, 2.0, 0.5));
    let patches = vec4<f32>(mix(${num(R.patch[0])}, ${num(R.patch[1])}, p.x), p.yzw * ${num(R.patch[1] - R.patch[0])});
    let n = fbmAuto_d(dir, ${num(R.waveM / 1000)}, ${R.octaves}, ${R.seed}, 2.0, ${num(R.gain)}) * ${num(1 / R.std)};
    // the slope's own change left out of the dual (it changes over the spline's nodes, slowly beside the knolls)
    return dMul(patches, n) * (${num(R.amplitudeM)} * gentle * rock);
}
`;
}
