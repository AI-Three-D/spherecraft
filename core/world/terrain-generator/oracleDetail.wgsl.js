// Meso detail on the erosion oracle's ground (planet-cut mode 4): what lies between the oracle's planet nodes
// (256 m) and the per-tile micro detail (metres). The game's erosion filter (featureErosionFilter.wgsl.js,
// RuneVision's stacked faded gullies) runs at the octaves the oracle does not hold, driven by the oracle's own
// rock: hard rock jagged and deeper, soft rock rounded and shallower. Gullies only on slopes: none on valley
// floors, summits or saddles, where the water's levels are set, so the lakes and rivers made from the ground
// without it still fit; a lake's shore gains the bays and spurs of the slope it lies against.
//
// Weathering is uneven, so the slopes are not all combed alike: the gullies' spacing changes across a range
// (closer on soft rock, wider on hard, as drainage density does, wider down a slope where they have gathered, and with
// a kilometre or two of noise), and their depth changes within several hundred metres, so neighbouring gullies differ.
// Nor do they all run from crest to foot: each begins some way below the crest, where enough water has gathered to cut
// one, and dies out some way above the valley floor, where the slope eases and it drops its load, and both lie at
// heights that differ from gully to gully (the topographic position with noise). Without that a flank is a comb of
// equal gullies the same length, ending on one line at the hill's foot.
//
// The rock comes from the export (tools/erosion-oracle/game/exportAtlas.mjs, ground-only exports of a tectonic
// level): the atlas's second channel at the planet nodes holds hardness (5 bits), strata (3 bits) and the
// topographic position (8 bits, valley floor -1 .. crest +1), when its oracle.json says so (fields). An export
// without them gets medium rock at mid slope.
//
// ?oracleDetail=0 draws the oracle's ground without it.

/** Packing of the atlas's second channel (exportAtlas.mjs writes it, oracleFieldTap reads it). */
export const ORACLE_FIELDS = Object.freeze({ format: 'hard5-strata3-pos8', hardMin: -1.5, hardSpan: 4.5 });

export function oracleDetailEnabled(search = globalThis.location?.search ?? '') {
    return new URLSearchParams(search).get('oracleDetail') !== '0';
}

const num = v => {
    const s = String(Number(v));
    return /[.eE]/.test(s) ? s : `${s}.0`;
};

// Calibrated on the oracle's ground: its slopes are those of 256 m nodes (gentler than the ground's own).
const DETAIL = Object.freeze({
    scaleM: [260, 420],   // the first octave's gully spacing, close .. wide: about the oracle's valleys and finer
    octaves: 3,           // e.g. 320, 160, 80 m; finer is the micro detail's
    strength: 0.12,       // x 320 m: gully depth on steep, hard ground about 30-40 m, whatever the spacing
    spacingKm: 1.6,       // where the spacing changes: noise of this wavelength (km), with the rock and the position
    spacingRock: 0.6,     // how much the rock leans it: soft close, hard wide
    spacingDown: 0.35,    // how much lower on a slope leans it wide (position -1 .. 1: the valley floor .. the crest)
    spacingEdge: 0.15,    // half the width of the change, in noise units (both spacings drawn there)
    depthKm: 0.8,         // the depth's noise wavelength (km) ...
    depth: [0.3, 1.5],    // ... and its range (x strength)
    reachKm: 0.6,         // where gullies begin and end: noise of this wavelength (km) on ...
    head: [0.7, 0.35],    // ... the position they begin below (mean, noise amount) ...
    foot: [-0.55, 0.3],   // ... and the one they end above
    reachEdge: 0.2,       // half the width of the beginning and the end, in position
    slopeStart: 0.04,     // no gullies below this slope (floors, summits, saddles) ...
    slopeFull: 0.35,      // ... all of them from this one
    softAmount: [0.6, 1.3],   // strength on the softest .. hardest rock
    // ... and on steep ground less, toward steepEase[2] from slope steepEase[0] to [1]: calibrated on the oracle's own
    // finer levels run from the game's L1 at sites around the planet (tools/erosion-oracle/hierarchy, 2026-12-19; L2
    // 64 m at 12 sites, L3 16 m at 7), whose ground holds 2-3 times less power at 50-400 m than the gullies at full
    // strength gave on mountains, about as much on gentle ground. 0.6: L2 within -0.15 log10 at 100-400 m, L3 within
    // +0.11 at 50-400 m (0.7: L2 -0.02, L3 +0.22). ?mesoSteep= overrides the factor, for comparisons.
    steepEase: [0.15, 0.6, 0.6],
    gentleFactor: 1,          // below steepEase[0]
});
// The gentle end's factor (below steepEase[0]); ?mesoGentle= overrides it, for comparisons.
function gentleFactor(search = globalThis.location?.search ?? '') {
    const q = new URLSearchParams(search), v = Number(q.get('mesoGentle'));
    return q.has('mesoGentle') && Number.isFinite(v) ? v : DETAIL.gentleFactor;
}
// The slope range of the ease (steepEase[0], [1]); ?mesoEase=a,b overrides it, for comparisons.
function easeRange(search = globalThis.location?.search ?? '') {
    const v = (new URLSearchParams(search).get('mesoEase') ?? '').split(',').map(Number);
    return v.length === 2 && v.every(Number.isFinite) ? v : DETAIL.steepEase.slice(0, 2);
}
// The gullies' octaves; ?mesoOct= overrides them, for comparisons.
function octaveCount(search = globalThis.location?.search ?? '') {
    const v = Number(new URLSearchParams(search).get('mesoOct'));
    return Number.isInteger(v) && v > 0 ? v : DETAIL.octaves;
}
function steepEaseFactor(search = globalThis.location?.search ?? '') {
    const v = Number(new URLSearchParams(search).get('mesoSteep'));
    return Number.isFinite(v) && new URLSearchParams(search).has('mesoSteep') ? v : DETAIL.steepEase[2];
}
// The gullies' ridge and crease rounding, [rounded, jagged] style (the erosion filter's own by default); ?mesoRidge=a,b
// and ?mesoCrease=a,b override them, for comparisons.
function roundingPair(key, fallback, search = globalThis.location?.search ?? '') {
    const v = (new URLSearchParams(search).get(key) ?? '').split(',').map(Number);
    return v.length === 2 && v.every(Number.isFinite) ? v : fallback;
}
/** The slopes (m/m) over which the gullies come in, none to all: the ground relief (groundRelief.js) takes the rest. */
export const ORACLE_GULLY_SLOPES = Object.freeze([DETAIL.slopeStart, DETAIL.slopeFull]);

/**
 * fn oracleDetail_d(h, dir) -> h with the meso detail: h in metres, a dual (value, d/d dir).
 * erosion: the erosion filter's configuration (TerrainGenerationConfig.erosionFilter) when the filter is compiled
 * into the shader, else null (no detail). fields: the export's rock fields format (oracle.json fields).
 */
export function oracleDetailWgsl({ erosion = null, fields = null, enabled = oracleDetailEnabled() } = {}) {
    if (!erosion || !enabled) return /* wgsl */`
fn oracleDetail_d(h: vec4<f32>, dir: vec3<f32>) -> vec4<f32> { return h; }
`;
    const c = erosion;
    const ridge = roundingPair('mesoRidge', c.styleRidgeRounding), crease = roundingPair('mesoCrease', c.styleCreaseRounding);
    return /* wgsl */`
// The oracle's rock at a planet node: (hardness, strata 0..1, topographic position -1..1, 1); 0 where none.
fn oracleFieldTap(p: vec2<i32>, face: i32) -> vec4<f32> {
    let v = ${fields === ORACLE_FIELDS.format ? 'textureLoad(planetCutAtlas, p, face, 0).y' : '0u'};
    if (v == 0u) { return vec4<f32>(0.0); }
    return vec4<f32>(f32(v >> 11u) * ${num(ORACLE_FIELDS.hardSpan / 31)} + ${num(ORACLE_FIELDS.hardMin)},
        f32((v >> 8u) & 7u) / 7.0, f32(max(v & 255u, 1u) - 1u) / 127.0 - 1.0, 1.0);
}

// The rock at dir: bilinear between the planet nodes.
fn oracleFields(dir: vec3<f32>) -> vec4<f32> {
    let face = mtnFacePos(dir);
    let cells = f32(textureDimensions(planetCutAtlas).x - 1u);
    let pixel = (vec2<f32>(face.x, face.y) * 0.5 + 0.5) * cells;
    let node = vec2<i32>(clamp(floor(pixel), vec2<f32>(0.0), vec2<f32>(cells - 1.0)));
    let t = clamp(pixel - vec2<f32>(node), vec2<f32>(0.0), vec2<f32>(1.0));
    let a = oracleFieldTap(node, face.face);
    let b = oracleFieldTap(node + vec2<i32>(1, 0), face.face);
    let c = oracleFieldTap(node + vec2<i32>(0, 1), face.face);
    let d = oracleFieldTap(node + vec2<i32>(1, 1), face.face);
    return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}

// The gully structure alone at one spacing (metres, dual: value, d/d dir); the fade target's own offset removed, so
// the ground keeps its height.
fn oracleGullies_d(dir: vec3<f32>, R: f32, h: f32, slope: vec3<f32>, position: f32, prm0: ErosionParams, scale: f32) -> vec4<f32> {
    var prm = prm0;
    prm.scale = scale;
    prm.strength = prm0.strength * (320.0 / scale);
    let e = erosionFilterSphere(dir * R, dir, h, slope, position, prm);
    return vec4<f32>(e.heightDelta - position * e.initialFadeWeight, e.slopeDelta * R);
}

// The oracle's ground h (metres, dual) with its meso detail.
fn oracleDetail_d(h: vec4<f32>, dir: vec3<f32>) -> vec4<f32> {
    let R = noiseReferenceRadiusM();
    let slope = (h.yzw - dir * dot(dir, h.yzw)) / R;   // tangent, metres per metre
    let steep = smoothstep(${num(DETAIL.slopeStart)}, ${num(DETAIL.slopeFull)}, length(slope));
    if (steep <= 0.0) { return h; }
    let f = oracleFields(dir);
    let known = f.w > 0.001;
    let hard = select(0.0, f.x / max(f.w, 0.001), known);
    let position = select(0.0, clamp(f.z / max(f.w, 0.001), -1.0, 1.0), known);
    // style: 0 rounded (soft rock) .. 1 jagged (hard rock)
    let style = smoothstep(-0.6, 0.9, hard);
    let amount = steep * mix(${num(DETAIL.softAmount[0])}, ${num(DETAIL.softAmount[1])}, style)
        * mix(${num(gentleFactor())}, ${num(steepEaseFactor())}, smoothstep(${num(easeRange()[0])}, ${num(easeRange()[1])}, length(slope)));
    var prm = erosionConfiguredParams();
    prm.octaves = ${octaveCount()};
    prm.strength = ${num(DETAIL.strength)} * amount;
    // light detail rounded (soft undulation, not etched lines), as on the game's own land
    let soft = 1.0 - smoothstep(${num(c.softAmountFull)}, ${num(c.softAmountNone)}, amount);
    let inputBase = mix(${num(c.rounding[1])}, ${num(c.rounding[0])}, clamp(position + 0.5, 0.0, 1.0));
    prm.inputRounding = mix(inputBase, ${num(c.lowAmountRounding)}, soft) * ${num(c.rounding[2])};
    prm.rounding.x = mix(mix(${num(ridge[0])}, ${num(ridge[1])}, style), ${num(c.lowAmountRounding)}, soft);
    prm.rounding.y = mix(mix(${num(crease[0])}, ${num(crease[1])}, style), ${num(c.lowAmountRounding)}, soft);
    // spacing: close (soft rock) .. wide (hard), both drawn where it changes
    var lean = fbmAuto_d(dir, ${num(DETAIL.spacingKm)}, 2, prm.seed + 7301, 2.0, 0.5);
    lean.x += ${num(DETAIL.spacingRock)} * (style - 0.5) - ${num(DETAIL.spacingDown)} * position;
    let wide = dSmoothstep(-${num(DETAIL.spacingEdge)}, ${num(DETAIL.spacingEdge)}, lean);
    var g = vec4<f32>(0.0);
    if (wide.x < 1.0) { g = oracleGullies_d(dir, R, h.x, slope, position, prm, ${num(DETAIL.scaleM[0])}); }
    if (wide.x > 0.0) {
        let w = oracleGullies_d(dir, R, h.x, slope, position, prm, ${num(DETAIL.scaleM[1])});
        g = dMix(g, w, wide);
    }
    // depth: deeper and shallower gullies, flanks
    let d = dSmoothstep(-0.5, 0.5, fbmAuto_d(dir, ${num(DETAIL.depthKm)}, 2, prm.seed + 7302, 2.0, 0.5));
    let depth = vec4<f32>(mix(${num(DETAIL.depth[0])}, ${num(DETAIL.depth[1])}, d.x), d.yzw * ${num(DETAIL.depth[1] - DETAIL.depth[0])});
    // reach: from below its head to above its foot, each at a position of its own (the position's own gradient left
    // out of the dual: it changes over the atlas's nodes, slowly beside the gullies)
    let headAt = fbmAuto_d(dir, ${num(DETAIL.reachKm)}, 2, prm.seed + 7303, 2.0, 0.5) * ${num(DETAIL.head[1])} + dConst(${num(DETAIL.head[0])} - position);
    let footAt = fbmAuto_d(dir, ${num(DETAIL.reachKm)}, 2, prm.seed + 7304, 2.0, 0.5) * ${num(DETAIL.foot[1])} + dConst(position - ${num(DETAIL.foot[0])});
    let reach = dMul(dSmoothstep(-${num(DETAIL.reachEdge)}, ${num(DETAIL.reachEdge)}, headAt),
        dSmoothstep(-${num(DETAIL.reachEdge)}, ${num(DETAIL.reachEdge)}, footAt));
    let dh = dMul(dMul(g, depth), reach);
    // beside a river the detail stops short of its water (the micro detail's rule)
    let held = riverCarveMicroAt(dir, h.x, dh.x);
    let k = select(1.0, held / dh.x, abs(dh.x) > 1.0e-4);
    return h + vec4<f32>(held, dh.yzw * k);
}
`;
}
