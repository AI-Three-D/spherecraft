// core/world/water/waterWgsl.js
//
// Lakes and rivers for shaders: which water covers a point, at what level,
// and how it looks. Shared WGSL, so the terrain shader draws water in its
// own shading now (owner 2026-10-05: performance first, far water
// simplified) and a water-surface pass can reuse it later.
//
// GPU data (WaterGpuData.js):
// - waterIndex: two halves of one u32 per cell of the water graph's cube
//   grid (6 x N x N cells, cell id = face * N * N + j * N + i):
//   [0, cells): lake slot A + 1 in bits 0..14, slot B + 1 in bits 15..29
//   (0 = none), bit 30 = a graph river cell not traced yet (debug view);
//   [cells, 2 cells): rivers in the cell: its sub-list block + 1 (0 = none);
//   [2 cells, ...): sub-list blocks, one per river cell: for each of its
//   4 x 4 sub-cells, the river segments reaching it: first << 8 | count;
// - waterLakes: per lake, its level and, once refined, its mask layer and
//   tangent-plane frame (lakeRefine.js);
// - waterLakeMasks: r8 layers, 1 where ordinary lake water may show;
//   generation-owned surface fields pack signed bed depth in the same bytes
//   (lakeSurfaceField.js, range in the lake record). They survive coarse LOD;
// - waterRivers: river segments (riverRefine.js), listed per cell;
// - waterParams: switches, grid size, colours, river carve parameters.
// A point is lake water when a lake in its cell has a level above the
// point's height and (refined lakes) the mask allows water there. It is
// river water when it lies below the river's level inside the river's
// channel zone (riverCarve.wgsl.js shapes the terrain there from the same
// segments for its cut-only channel correction).
// Shorelines are exact per pixel: where the terrain height crosses the level.

import { createRiverNoiseWgsl } from '../hydrology/core/riverShapeNoise.js';
import { RIVER_SECTION, createRiverSectionWgsl } from '../hydrology/core/riverSection.js';
import { createRiverFieldWgsl } from './riverField.wgsl.js';

export const WATER_BINDINGS = Object.freeze({ index: 12, lakes: 13, masks: 14, params: 15, rivers: 16 });
// The river field (riverField.wgsl.js) in the terrain shading's water group.
export const WATER_FIELD_BINDINGS = Object.freeze({ table: 17, texels: 18, params: 19, flow: 20 });

// WaterLake: 4 x vec4 (64 bytes). WaterParams: 16 x vec4. WaterRiverSeg: 10 x vec4 (160 bytes).
export const LAKE_RECORD_FLOATS = 16;
export const LAKE_PARAMS_FLOATS = 64;
export const RIVER_SEG_FLOATS = 40;
export const RIVER_MAX_SEGS_PER_CELL = 255;
// River segment lists per 4 x 4 sub-cells of a grid cell (~100 m at gridN
// 512): a terrain point only walks the segments that can reach it.
export const RIVER_SUB = 4;
// Narrow reaches (mountain lakes' streams, 8 m wide; the graph's rivers are
// 30 m or wider): half-width below this. Drawn from their channel profile
// wherever the triangles miss their cut (waterRiverAtView), and listed only
// within NARROW_RIVER_DRAW_M of the camera (WaterGpuData._rebuildRivers).
export const NARROW_RIVER_HW_M = 10;
// Extra apparent depth of far lake water per metre past the near/far switch
// (applyWater): 0.05 adds 20 m by 400 m past it, where the bed's green
// shows through at under 2 %. 0.0125 left 5 m at 2 km altitude: the bed
// still showed through at 40-50 % and blurred (owner 2026-10-12, v20).
export const LAKE_FAR_DEPTH_PER_M = 0.05;
export const NARROW_RIVER_DRAW_M = 12000;
// Water debug view without any water (qtDiag.water.tint, URL water=off): the
// terrain shading returns the ground, near and simulated surfaces are not
// drawn. Beds, banks and their materials stay as generated.
export const WATER_DEBUG_DRY = 10;
// A bed under any water passes this much of its light: wet ground is darker
// than dry and the water's own colour shows from the first centimetres. Pale
// mud under thin water read as a grey shelf at mouths and shores (f9wet A/B).
export const WATER_WET_BED = 0.7;
// Lake sheets and river surfaces hand over across this much (m) of a lake
// mask's edge (waterLakeEdgeCover, waterLakeGiveWay).
const LAKE_EDGE_RAMP_M = 3;

/**
 * WGSL shared by the water lookup and the terrain's rivers: WaterParams,
 * the params / index bindings, waterDirToCell(). segments: the traced
 * rivers' segment lists too (only the water simulation still walks them).
 * @param {number} group
 * @param {{index: number, params: number, rivers: number}} b  binding numbers
 */
export function createWaterCommonWgsl(group, b, { segments = false } = {}) {
    return createRiverNoiseWgsl() + (segments ? createRiverSectionWgsl() : '') + /* wgsl */`
struct WaterParams {
    gridN: u32, enabled: u32, debugMode: u32, riverCount: u32,
    planetRadius: f32, time: f32, lakeDetailM: f32, shoreSoftM: f32,
    deepColor: vec4<f32>,      // rgb; a = reflection strength
    absorption: vec4<f32>,     // rgb per metre of water path; a: lace on close still water, 0..1
    // rgb: the sky the water reflects, at full day (the sky pass draws this; the
    // lighting's ambient colour is neither its colour nor its level); a: wind.
    sky: vec4<f32>,
    simFade: vec4<f32>,        // xy: distant motion altitude fade (m); z: dry-bank cut cap; w: shallow tint depth (m)
    // x: 1 whitewater look on; y: shallow tint fade distance; z: far water from here (m); w: unsolved
    // lakes are not drawn closer than this (m) (their grid-cell outline and coarse
    // level look wrong up close).
    riverLook: vec4<f32>,
    // River cross-section (waterRiverProfile, riverCarve.wgsl.js), x = metres
    // beyond the channel's edge: carve = (on 0/1, bankW: the terrain is the
    // cross-section for x < bankW, blendW: then blends into the natural
    // terrain, waterFrac: water fills this part of the bank-full depth);
    // bank = (bankH: rise beyond the edge, bankSoftM: over ~2x this,
    // bankGrade: further rise per metre, w: bounded bank detail 0..1). These describe a
    // cut ceiling; lower natural terrain is never raised to this profile.
    // shape = (widthVar, wobble, bankVar: riverShapeNoise.js, island height).
    carve: vec4<f32>,
    bank: vec4<f32>,
    shape: vec4<f32>,
    // Near water (WaterGpuData.near): closer than near.y (m) a mesh draws
    // the lakes' surface (core/renderer/water/NearWaterRenderer.js) and the
    // terrain shading keeps only the water's body, faded in from near.x;
    // z = 1 on, 0 off (the terrain shading draws all of the water); w: weather wind, 0..1.
    near: vec4<f32>,
    open: vec4<f32>,           // rgb: albedo of open water, where no bed shows; a: how ruffled close still water is, 0..1
    // The sea (WaterGpuData.sea): x its level (m above the sphere), y 1 on; z metres
    // per unit of the tiles' height texture (0 unknown); w 1: past the near meshes,
    // which ground is under water is read from that texture, not the triangles.
    sea: vec4<f32>,
    moon: vec4<f32>,           // xyz: direction to moon; w: weather-attenuated intensity
    weather: vec4<f32>,        // x: cloud coverage; y: moon gain; zw: clear/cloudy night sky floors
    glints: vec4<f32>,         // x: sun reflection gain
};
${segments ? `// A piece of a traced river between two points (unit directions); values
// interpolate along it: design level (the channel's waterline) and thalweg
// (m above the sphere), half-width (channel edge), pool (< 0 = in a lake:
// no fill), thalweg skew toward the outer bank (+ = left of the flow), mean
// flow speed, foam hint, arc length along the river (m), the river's id,
// and the water's level (normal depth of the river's discharge: what is
// drawn and simulated; at or below the design level); the lake rims of the
// left and right banks (riverSection.js riverBankRim).
struct WaterRiverSeg {
    p0: vec3<f32>, eta0: f32,
    p1: vec3<f32>, eta1: f32,
    hw0: f32, hw1: f32, bed0: f32, bed1: f32,
    pool0: f32, pool1: f32, skew0: f32, skew1: f32,
    speed0: f32, speed1: f32, foam0: f32, foam1: f32,
    s0: f32, s1: f32, river: f32, _pad: f32,
    wl0: f32, wl1: f32, lakeGuard0: f32, lakeGuard1: f32,
    island0: f32, island1: f32, kappa0: f32, kappa1: f32,
    rimL0: f32, rimL1: f32, rimR0: f32, rimR1: f32,
    mouth: vec4<f32>, // shore station, lake level, signed shore half-width, land reach
};
` : ''}@group(${group}) @binding(${b.index}) var<storage, read> waterIndex: array<u32>;
@group(${group}) @binding(${b.params}) var<uniform> waterParams: WaterParams;
${segments ? `@group(${group}) @binding(${b.rivers}) var<storage, read> waterRivers: array<WaterRiverSeg>;` : ''}

const WATER_RIVER_SUB: u32 = ${RIVER_SUB}u;

// Cube-grid cell of a unit direction and its sub-cell (0 .. SUB^2 - 1);
// same mapping as waterGraph.js dirToCell / dirToCellSub.
fn waterDirToCellSub(d: vec3<f32>, n: u32) -> vec2<u32> {
    let a = abs(d);
    var face = 0u;
    var x = 0.0;
    var y = 0.0;
    if (a.x >= a.y && a.x >= a.z) {
        if (d.x > 0.0) { face = 0u; x = -d.z / d.x; y = d.y / d.x; }
        else { face = 1u; x = d.z / -d.x; y = d.y / -d.x; }
    } else if (a.y >= a.z) {
        if (d.y > 0.0) { face = 2u; x = d.x / d.y; y = -d.z / d.y; }
        else { face = 3u; x = d.x / -d.y; y = d.z / -d.y; }
    } else if (d.z > 0.0) {
        face = 4u; x = d.x / d.z; y = d.y / d.z;
    } else {
        face = 5u; x = -d.x / -d.z; y = d.y / -d.z;
    }
    let fn_ = f32(n);
    let fx = (x + 1.0) * 0.5 * fn_;
    let fy = (y + 1.0) * 0.5 * fn_;
    let i = u32(clamp(floor(fx), 0.0, fn_ - 1.0));
    let j = u32(clamp(floor(fy), 0.0, fn_ - 1.0));
    let sub = f32(WATER_RIVER_SUB);
    let si = u32(clamp(floor((fx - f32(i)) * sub), 0.0, sub - 1.0));
    let sj = u32(clamp(floor((fy - f32(j)) * sub), 0.0, sub - 1.0));
    return vec2<u32>(face * n * n + j * n + i, sj * WATER_RIVER_SUB + si);
}

fn waterDirToCell(d: vec3<f32>, n: u32) -> u32 {
    return waterDirToCellSub(d, n).x;
}

${segments ? `// The nearest point of a river segment to a unit direction, and the
// segment's values there. The half-width varies along a river in the trace
// (riverSection.js riverWidthFactor); here only the channel's centre wanders
// a little off the traced line (the wobble, riverShapeNoise.js), and the
// bend's curvature picks each side's bank (riverSection.js riverBankType).
struct WaterRiverPt {
    d: f32,          // distance from the channel's centre (m)
    n: f32,          // signed offset from it, + left of the flow
    nSign: f32,      // side of the traced line (+1 left, -1 right)
    dLine: f32,      // distance from the traced line (m)
    t: f32,          // position along the segment (0..1)
    tRaw: f32,       // unclamped
    v: vec3<f32>,    // the direction minus the nearest point of the line
    eta: f32, bed: f32, hw: f32, pool: f32, skew: f32, speed: f32, foam: f32,
    wl: f32,         // the water's level (m)
    s: f32,          // arc length along the river (m)
    river: f32,      // the river's id
    dOff: f32,       // d(centre offset)/ds
    dHw: f32,        // d(half-width)/ds
    dEta: f32, dBed: f32, dWl: f32,  // d(design level, thalweg, water level)/ds
    kappa: f32,      // the bend's signed curvature (1/m, + turning left)
    lakeGuard: f32,  // nearby lake level: terrain below it must not be filled
    guardW: f32,     // how much the guard applies, 0..1 along the segment (an end without one: 0)
    island: f32, dIsland: f32,
    rimL: f32, rimR: f32,  // lake rims of the banks (riverBankRim)
    mouth: vec4<f32>,
    mouthArc: f32,
};

fn waterRiverPoint(s: WaterRiverSeg, dir: vec3<f32>) -> WaterRiverPt {
    return waterRiverPointOn(s, dir, false);
}
// extend: on the segment's line past its ends, its values extrapolated (the
// river carve's blend across a joint; riverCarve.wgsl.js riverCarveJoint),
// instead of a rounded cap with the end's values.
fn waterRiverPointOn(s: WaterRiverSeg, dir: vec3<f32>, extend: bool) -> WaterRiverPt {
    var p: WaterRiverPt;
    let ab = s.p1 - s.p0;
    p.tRaw = dot(dir - s.p0, ab) / max(dot(ab, ab), 1.0e-20);
    p.t = select(clamp(p.tRaw, 0.0, 1.0), p.tRaw, extend);
    p.v = dir - (s.p0 + ab * p.t);
    p.dLine = length(p.v) * waterParams.planetRadius;
    let left = cross(dir, ab);
    p.nSign = select(-1.0, 1.0, dot(p.v, left) >= 0.0);
    p.eta = mix(s.eta0, s.eta1, p.t);
    p.bed = mix(s.bed0, s.bed1, p.t);
    p.pool = mix(s.pool0, s.pool1, p.t);
    p.skew = mix(s.skew0, s.skew1, p.t);
    p.speed = mix(s.speed0, s.speed1, p.t);
    p.foam = mix(s.foam0, s.foam1, p.t);
    p.wl = mix(s.wl0, s.wl1, p.t);
    p.kappa = mix(s.kappa0, s.kappa1, p.t);
    p.rimL = mix(s.rimL0, s.rimL1, p.t);
    p.rimR = mix(s.rimR0, s.rimR1, p.t);
    p.mouth = s.mouth;
    p.lakeGuard = max(s.lakeGuard0, s.lakeGuard1);
    // Per segment the guard switched on where the nearest segment changes:
    // a step in the banks across the river (owner 2026-10-26).
    p.guardW = mix(select(0.0, 1.0, s.lakeGuard0 > -1.0e10), select(0.0, 1.0, s.lakeGuard1 > -1.0e10), clamp(p.t, 0.0, 1.0));
    p.island = mix(s.island0, s.island1, p.t);
    p.dIsland = (s.island1 - s.island0) / max(s.s1 - s.s0, 0.001);
    p.s = mix(s.s0, s.s1, p.t);
    p.river = s.river;
    p.hw = max(mix(s.hw0, s.hw1, p.t), 0.5);
    let m = waterRiverSlopes(s);
    p.dWl = m.x; p.dEta = m.y; p.dBed = m.z; p.dHw = m.w;
    waterRiverWobble(&p);
    p.mouthArc = mix(s.s0,s.s1,p.tRaw);
    return p;
}

// The channel's centre off the traced line (the wobble, riverShapeNoise.js)
// for the point's half-width.
fn waterRiverWobble(p: ptr<function, WaterRiverPt>) {
    let on = waterRiverNoise((*p).s, (*p).river, 1u);
    (*p).dOff = waterParams.shape.y * ((*p).dHw * on.x + (*p).hw * on.y);
    (*p).n = (*p).nSign * (*p).dLine - waterParams.shape.y * (*p).hw * on.x;
    (*p).d = abs((*p).n);
}

// Per metre along a segment: water level, design level, thalweg, half-width.
fn waterRiverSlopes(s: WaterRiverSeg) -> vec4<f32> {
    return vec4<f32>(s.wl1 - s.wl0, s.eta1 - s.eta0, s.bed1 - s.bed0, s.hw1 - s.hw0) / max(s.s1 - s.s0, 0.001);
}
// Segment a runs on into segment b (same river, adjacent arc).
fn waterRiverRunsInto(a: WaterRiverSeg, b: WaterRiverSeg) -> bool {
    return a.river == b.river && abs(a.s1 - b.s0) <= 0.5;
}

// waterRiverPointOn of segment k of the list [listStart, listEnd), its
// levels, thalweg and half-width the trace's piecewise-linear values
// averaged over a window of half the shorter segment at each joint
// (a river's values are C1 at its joints): their slopes change linearly from one
// segment's to the next's. Through the trace's points instead, a C1 curve
// overshoots in slope every segment: bands across steep beds, banks bulging
// once a segment (owner 2026-10-26, "stairs"). On an extended line past the
// segment's end the neighbour's values hold, so both sides of a joint agree.
struct WaterRiverValues { v: vec4<f32>, m: vec4<f32>, };
// Shared one-dimensional filter, also used by the near surface's implicit
// plane. It avoids evaluating width/wobble noise for a level-only query.
fn waterRiverValuesAt(k:u32,listStart:u32,listEnd:u32,u:f32)->WaterRiverValues {
    var g = k;
    var sg = waterRivers[k];
    if (u < sg.s0 && g > listStart && waterRiverRunsInto(waterRivers[g - 1u], sg)) { g = g - 1u; sg = waterRivers[g]; }
    else if (u > sg.s1 && g + 1u < listEnd && waterRiverRunsInto(sg, waterRivers[g + 1u])) { g = g + 1u; sg = waterRivers[g]; }
    let L = max(sg.s1 - sg.s0, 0.001);
    let t = (u - sg.s0) / L;
    var v = vec4<f32>(mix(sg.wl0, sg.wl1, t), mix(sg.eta0, sg.eta1, t), mix(sg.bed0, sg.bed1, t), mix(sg.hw0, sg.hw1, t));
    var m = waterRiverSlopes(sg);
    if (sg.s1 - u < u - sg.s0) {
        if (g + 1u < listEnd && waterRiverRunsInto(sg, waterRivers[g + 1u])) {
            let o = waterRivers[g + 1u];
            let b = 0.5 * min(L, o.s1 - o.s0);
            let a = max(sg.s1 - u, 0.0);
            if (a < b) {
                let dm = waterRiverSlopes(o) - m;
                v += dm * ((b - a) * (b - a) / (4.0 * b));
                m += dm * ((b - a) / (2.0 * b));
            }
        }
    } else if (g > listStart && waterRiverRunsInto(waterRivers[g - 1u], sg)) {
        let o = waterRivers[g - 1u];
        let b = 0.5 * min(L, o.s1 - o.s0);
        let a = max(u - sg.s0, 0.0);
        if (a < b) {
            let dm = m - waterRiverSlopes(o);
            v += dm * ((b - a) * (b - a) / (4.0 * b));
            m -= dm * ((b - a) / (2.0 * b));
        }
    }
    return WaterRiverValues(v,m);
}
fn waterRiverPointAt(k: u32, listStart: u32, listEnd: u32, dir: vec3<f32>, extend: bool) -> WaterRiverPt {
    var p = waterRiverPointOn(waterRivers[k], dir, extend);
    let values=waterRiverValuesAt(k,listStart,listEnd,p.s);
    let v=values.v;
    let m=values.m;
    p.wl = v.x; p.eta = v.y; p.bed = v.z; p.hw = max(v.w, 0.5);
    p.dWl = m.x; p.dEta = m.y; p.dBed = m.z; p.dHw = m.w;
    waterRiverWobble(&p);
    return p;
}

// The segments across segment k's joints (its neighbours in the list
// [listStart, listEnd): same river, adjacent arc), each with its weight and
// the weight's gradient (d/d dir): by the signed distance a from the
// joint's bisector plane into segment k's side, 1/2 on the plane, 0 from
// a = b (half the shorter segment) and 1 at a = -b, so either segment's
// weight gives the same mix wherever the nearest segment switches. Each
// segment's section alone changed the banks' slope at every joint: bands
// across the river (owner 2026-10-26, "scales", "stairs"). Measured along
// the segment instead, the weights did not add up to 1 where the nearest
// segment switches on the inner side of bends: the banks jogged there; with
// one neighbour by the half of the segment, the mix jumped at mid-segment
// deep inside tight bends. All are taken on their lines extended past the
// joints
// (waterRiverPointOn): a rounded cap there is shallower.
struct WaterRiverJoint { k: u32, w: f32, dw: vec3<f32>, };
// The neighbour across the joint at segment k's end (next) or start, weight 0
// when there is none or the point is past b on k's side.
fn waterRiverJointAt(k: u32, listStart: u32, listEnd: u32, s: WaterRiverSeg, dir: vec3<f32>, next: bool) -> WaterRiverJoint {
    var j = WaterRiverJoint(k, 0.0, vec3<f32>(0.0));
    if ((next && k + 1u >= listEnd) || (!next && k <= listStart)) { return j; }
    let ko = select(k - 1u, k + 1u, next);
    let o = waterRivers[ko];
    if (o.river != s.river || abs(select(o.s1 - s.s0, o.s0 - s.s1, next)) > 0.5) { return j; }
    let band = 0.5 * min(s.s1 - s.s0, o.s1 - o.s0);
    if (band <= 0.0) { return j; }
    // Bisector plane through the joint: normal along the mean direction.
    let joint = select(s.p0, s.p1, next);
    let us = normalize(s.p1 - s.p0);
    let uo = normalize(o.p1 - o.p0);
    // Off at joints that barely turn (a third turn under 1 degree): no
    // crease to hide there, and each blend evaluates another section
    // (tile generation 3.0 -> 3.35 ms a tile with every joint blended).
    // 1 - cos: 0.3 degrees 1.4e-5, 1 degree 1.5e-4.
    let turnW = smoothstep(1.4e-5, 1.5e-4, 1.0 - dot(us, uo));
    if (turnW <= 0.0) { return j; }
    let nb = normalize(us + uo) * select(1.0, -1.0, next);
    let R = waterParams.planetRadius;
    let a = dot(dir - joint, nb) * R;
    let x = clamp(a / band, -1.0, 1.0);
    // 1/2 - (3 x |x| - 2 x^3) / 2: C1, odd about the plane.
    j.k = ko;
    j.w = turnW * (0.5 - 0.5 * (3.0 * x * abs(x) - 2.0 * x * x * x));
    j.dw = turnW * select(vec3<f32>(0.0), nb * (R / band) * (-0.5 * (6.0 * abs(x) - 6.0 * x * x)), abs(a) < band);
    return j;
}
// Both joints of segment k: upstream (.x) and downstream (.y).
struct WaterRiverJoints { up: WaterRiverJoint, down: WaterRiverJoint, };
fn waterRiverJoints(k: u32, listStart: u32, listEnd: u32, s: WaterRiverSeg, dir: vec3<f32>) -> WaterRiverJoints {
    return WaterRiverJoints(waterRiverJointAt(k, listStart, listEnd, s, dir, false), waterRiverJointAt(k, listStart, listEnd, s, dir, true));
}

// A point plus w times (b - a), field by field (waterRiverJoints' blend; a's
// side and lake guard).
fn waterRiverPtAdd(p0: WaterRiverPt, a: WaterRiverPt, b: WaterRiverPt, w: f32) -> WaterRiverPt {
    var p = p0;
    let q = waterRiverPtMix(a, b, w);
    p.n += q.n - a.n; p.dLine += q.dLine - a.dLine; p.eta += q.eta - a.eta; p.bed += q.bed - a.bed;
    p.hw += q.hw - a.hw; p.pool += q.pool - a.pool; p.skew += q.skew - a.skew; p.speed += q.speed - a.speed;
    p.foam += q.foam - a.foam; p.wl += q.wl - a.wl; p.kappa += q.kappa - a.kappa; p.rimL += q.rimL - a.rimL;
    p.rimR += q.rimR - a.rimR; p.island += q.island - a.island; p.s += q.s - a.s; p.dHw += q.dHw - a.dHw;
    p.dEta += q.dEta - a.dEta; p.dBed += q.dBed - a.dBed; p.dWl += q.dWl - a.dWl;
    p.guardW += q.guardW - a.guardW;
    p.lakeGuard = max(p.lakeGuard, select(-1.0e20, b.lakeGuard, w > 0.0));
    p.d = abs(p.n);
    return p;
}
// Segment k's point (waterRiverPointAt) blended into its neighbours' across
// its joints (waterRiverJoints), as the carve blends their sections.
fn waterRiverBlended(k: u32, listStart: u32, listEnd: u32, dir: vec3<f32>) -> WaterRiverPt {
    let joints = waterRiverJoints(k, listStart, listEnd, waterRivers[k], dir);
    if (joints.up.w <= 0.0 && joints.down.w <= 0.0) { return waterRiverPointAt(k, listStart, listEnd, dir, false); }
    let own = waterRiverPointAt(k, listStart, listEnd, dir, true);
    var p = own;
    if (joints.up.w > 0.0) { p = waterRiverPtAdd(p, own, waterRiverPointAt(joints.up.k, listStart, listEnd, dir, true), joints.up.w); }
    if (joints.down.w > 0.0) { p = waterRiverPtAdd(p, own, waterRiverPointAt(joints.down.k, listStart, listEnd, dir, true), joints.down.w); }
    return p;
}
fn waterRiverPtMix(a: WaterRiverPt, b: WaterRiverPt, w: f32) -> WaterRiverPt {
    var p = a;
    p.n = mix(a.n, b.n, w);
    p.d = abs(p.n);
    p.dLine = mix(a.dLine, b.dLine, w);
    p.eta = mix(a.eta, b.eta, w);
    p.bed = mix(a.bed, b.bed, w);
    p.hw = mix(a.hw, b.hw, w);
    p.pool = mix(a.pool, b.pool, w);
    p.skew = mix(a.skew, b.skew, w);
    p.speed = mix(a.speed, b.speed, w);
    p.foam = mix(a.foam, b.foam, w);
    p.wl = mix(a.wl, b.wl, w);
    p.kappa = mix(a.kappa, b.kappa, w);
    p.rimL = mix(a.rimL, b.rimL, w);
    p.rimR = mix(a.rimR, b.rimR, w);
    p.island = mix(a.island, b.island, w);
    p.s = mix(a.s, b.s, w);
    p.dHw = mix(a.dHw, b.dHw, w);
    p.dEta = mix(a.dEta, b.dEta, w);
    p.dBed = mix(a.dBed, b.dBed, w);
    p.dWl = mix(a.dWl, b.dWl, w);
    p.guardW = mix(a.guardW, b.guardW, w);
    p.lakeGuard = max(a.lakeGuard, select(-1.0e20, b.lakeGuard, w > 0.0));
    return p;
}

// Each side's bank (riverSection.js): left, then right. Toward a lake beside
// the river (guardW) it lowers to the type without a step: a cut bank's wall
// ran on to the lake's shore and turned along it in a corner (owner
// 2026-10-26, a notch at a mouth). The lake's rim still holds it up where
// the lake would spill into the channel (riverBankRim).
fn waterRiverBank(p: WaterRiverPt, left: bool) -> RiverBank {
    let b = riverBankParams(riverBankType(p.s, p.river, left, p.kappa), p.river);
    return riverBankMix(b, riverBankParams(0.0, p.river), clamp(p.guardW, 0.0, 1.0));
}

// Same fan as riverMouth.js and the terrain's dual-number field.
// x grows toward the lake, regardless of the river's flow direction.
fn waterRiverMouthShape(m: vec4<f32>, arc: f32, hw: f32) -> vec4<f32> {
    if (m.z == 0.0) { return vec4<f32>(hw, 0.0, 0.0, -1.0e20); }
    let land = max(m.w, 1.0);
    let x = (arc - m.x) * sign(m.z);
    if(x<=-land) {return vec4<f32>(hw,0.0,0.0,x);}
    let width = hw + (abs(m.z) * ${RIVER_SECTION.mouth.widthScale.toFixed(2)} + ${RIVER_SECTION.mouth.widthExtraM.toFixed(2)}) * smoothstep(-land, ${(RIVER_SECTION.mouth.lakeM*.65).toFixed(2)}, x);
    return vec4<f32>(width, smoothstep(-land, -0.15 * land, x), smoothstep(0.0, ${RIVER_SECTION.mouth.lakeM.toFixed(2)}, x), x);
}

// Height (m) of the river's channel at a point inside it (d < hw): the
// section's bed (riverSection.js riverChannel), the side of the thalweg
// with its bank's freeboard. D = (level - thalweg) / waterFrac.
fn waterRiverProfile(p: WaterRiverPt) -> f32 {
    let D = (p.eta - p.bed) / max(waterParams.carve.w, 0.05);
    let side = p.n >= p.skew * p.hw;
    let depth = riverSideDepth(D, waterRiverBank(p, side).freeboard);
    return riverChannel(p.n, p.hw, p.bed, depth, depth, p.skew);
}

// River segments listed at a unit direction: first << 8 | count (0: none).
fn waterRiverList(d: vec3<f32>) -> u32 {
    let n = waterParams.gridN;
    let cs = waterDirToCellSub(d, n);
    // The cell's second word: its river block (+1) below bit 17, a third lake above.
    let block = waterIndex[6u * n * n + cs.x] & 0x1ffffu;
    if (block == 0u) { return 0u; }
    return waterIndex[12u * n * n + (block - 1u) * WATER_RIVER_SUB * WATER_RIVER_SUB + cs.y];
}


` : ''}
`;
}

/**
 * Lake and river lookups (waterLakeLevelAt, waterLakeHitView, waterRiverAt):
 * the lake table and masks, on the bindings of createWaterCommonWgsl (which
 * the caller includes). The water rendering (createWaterWgsl) and the terrain
 * generator's lake beds (riverCarve.wgsl.js) share them.
 * @param {number} group
 * @param {{lakes: number, masks: number}} b  binding numbers
 */
export function createWaterLookupWgsl(group, b, { segments = false } = {}) {
    return /* wgsl */`
struct WaterLake {
    level: f32, maskLayer: i32, sizeX: f32, sizeY: f32,
    c: vec3<f32>, x0: f32,
    e1: vec3<f32>, y0: f32,
    e2: vec3<f32>, surfaceDepthRangeM: f32,
};
@group(${group}) @binding(${b.lakes}) var<storage, read> waterLakes: array<WaterLake>;
@group(${group}) @binding(${b.masks}) var waterLakeMasks: texture_2d_array<f32>;

const WATER_NO_LAKE: f32 = -1.0e30;
// cover: how far inside its mask's edge the point is, 0..1 over its last
// metres (signed-distance masks, waterLakeEdgeCover; 1 otherwise): river surfaces hand over to the
// lake's by it (nearWaterSurface.wgsl.js). insideM: metres inside that edge
// (signed-distance masks; 1000 otherwise, 0 for none).
struct WaterLakeHit { level: f32, depthM: f32, cover: f32, insideM: f32, }

fn waterLakeCandidateCount(cell: u32) -> u32 {
    let e = waterIndex[cell];
    if ((e & 0x80000000u) != 0u) { return waterIndex[e & 0x3fffffffu]; }
    return 3u;
}
fn waterLakeCandidate(cell: u32, k: u32) -> u32 {
    let e = waterIndex[cell];
    if ((e & 0x80000000u) != 0u) { return waterIndex[(e & 0x3fffffffu) + 1u + k]; }
    if (k == 0u) { return e & 0x7fffu; }
    if (k == 1u) { return (e >> 15u) & 0x7fffu; }
    return waterIndex[6u * waterParams.gridN * waterParams.gridN + cell] >> 17u;
}

// Structured planets keep every immutable lake mask resident. Several masks
// share an array layer; clamp to texel centres to prevent adjacent-tile bleed.
fn waterLakeMaskSample(lake: WaterLake, uv: vec2<f32>, samp: sampler) -> f32 {
    let code=u32(lake.maskLayer);let tiles=max(1u,code>>16u);
    let tile=vec2<f32>(f32((code>>8u)&15u),f32((code>>12u)&15u));
    let size=vec2<f32>(textureDimensions(waterLakeMasks))/f32(tiles);
    let local=clamp(uv,0.5/size,vec2<f32>(1.0)-0.5/size);
    return textureSampleLevel(waterLakeMasks,samp,(tile+local)/f32(tiles),i32(code&255u),0.0).r;
}

// The same, with a cubic B-spline (4 bilinear taps), for the signed-distance
// masks: their shore as a smooth curve. Bilinear between texels (32 m on the
// big lakes) drew it in scallops, one per texel (owner 2026-10-14, the
// "sine-wave" bank; water-look v104).
fn waterLakeMaskSampleSmooth(lake: WaterLake, uv: vec2<f32>, samp: sampler) -> f32 {
    let code=u32(lake.maskLayer);let tiles=max(1u,code>>16u);
    let tile=vec2<f32>(f32((code>>8u)&15u),f32((code>>12u)&15u));
    let size=vec2<f32>(textureDimensions(waterLakeMasks))/f32(tiles);
    let p=clamp(uv,0.5/size,vec2<f32>(1.0)-0.5/size)*size-0.5;
    let i=floor(p);let f=p-i;let f2=f*f;let f3=f2*f;
    let w0=(1.0-3.0*f+3.0*f2-f3)/6.0;let w1=(4.0-6.0*f2+3.0*f3)/6.0;
    let w2=(1.0+3.0*f+3.0*f2-3.0*f3)/6.0;let w3=f3/6.0;
    let g0=w0+w1;let g1=w2+w3;
    let lo=clamp((i+0.5-1.0+w1/g0)/size,0.5/size,vec2<f32>(1.0)-0.5/size);
    let hi=clamp((i+0.5+1.0+w3/g1)/size,0.5/size,vec2<f32>(1.0)-0.5/size);
    let L=i32(code&255u);let T=f32(tiles);
    let a=textureSampleLevel(waterLakeMasks,samp,(tile+lo)/T,L,0.0).r;
    let b=textureSampleLevel(waterLakeMasks,samp,(tile+vec2<f32>(hi.x,lo.y))/T,L,0.0).r;
    let c=textureSampleLevel(waterLakeMasks,samp,(tile+vec2<f32>(lo.x,hi.y))/T,L,0.0).r;
    let d=textureSampleLevel(waterLakeMasks,samp,(tile+hi)/T,L,0.0).r;
    return g0.y*(g0.x*a+g1.x*b)+g1.y*(g0.x*c+g1.x*d);
}

// A signed-distance mask's edge (F, m): the share of it covering the point
// over its last ${LAKE_EDGE_RAMP_M} m.
fn waterLakeEdgeCover(lake: WaterLake, F: f32) -> f32 {
    return smoothstep(lake.surfaceDepthRangeM, lake.surfaceDepthRangeM + ${LAKE_EDGE_RAMP_M.toFixed(1)}, F);
}

// Level of lake slot s (1-based, 0 = none) if it covers dir at heightM.
// levelOnly: lakes without a solved shore (no mask layer) count too.
fn waterLakeHitIn(slot: u32, dir: vec3<f32>, heightM: f32, samp: sampler, levelOnly: bool) -> WaterLakeHit {
    let miss=WaterLakeHit(WATER_NO_LAKE,0.0,0.0,0.0);
    if (slot == 0u) { return miss; }
    let lake = waterLakes[slot - 1u];
    if (lake.surfaceDepthRangeM<=0.0 && heightM >= lake.level) { return miss; }
    if (lake.maskLayer < 0) {
        if(levelOnly && heightM<lake.level) { return WaterLakeHit(lake.level,lake.level-heightM,1.0,1000.0); }
        return miss;
    }
    let k = dot(dir, lake.c);
    if (k <= 0.0) { return miss; }
    let px = dot(dir, lake.e1) / k * waterParams.planetRadius;
    let py = dot(dir, lake.e2) / k * waterParams.planetRadius;
    let uv = vec2<f32>((px - lake.x0) / lake.sizeX, (py - lake.y0) / lake.sizeY);
    if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { return miss; }
    let m = select(waterLakeMaskSample(lake,uv,samp),waterLakeMaskSampleSmooth(lake,uv,samp),lake.surfaceDepthRangeM<0.0);
    if(lake.surfaceDepthRangeM>0.0) {
        // The generation-owned bed field keeps small lakes visible when
        // coarse render triangles miss their depression. Real water level
        // remains unchanged; sampled depth affects only coverage/shading.
        let depth=(m*255.0-128.0)*(lake.surfaceDepthRangeM/127.0);
        if(depth<=0.0) { return miss; }
        return WaterLakeHit(lake.level,depth,1.0,1000.0);
    }
    // Signed-distance masks (lakeMaskSdf.js): water within -range metres of
    // the solved water, and the rendered ground below the level (above).
    if(lake.surfaceDepthRangeM<0.0) {
        let F=m*255.0-128.0;
        if(F<=lake.surfaceDepthRangeM) { return miss; }
        let cover = waterLakeEdgeCover(lake, F);
        if(cover <= 0.0) { return miss; }
        return WaterLakeHit(lake.level,lake.level-heightM,cover,F-lake.surfaceDepthRangeM);
    }
    if(m>=0.5) { return WaterLakeHit(lake.level,lake.level-heightM,1.0,1000.0); }
    return miss;
}

// Water level over a point (unit direction, height above the sphere), or
// WATER_NO_LAKE.
fn waterLakeLevelAt(dir: vec3<f32>, heightM: f32, samp: sampler) -> f32 {
    return waterLakeLevelView(dir, heightM, samp, true);
}
fn waterLakeLevelView(dir: vec3<f32>, heightM: f32, samp: sampler, levelOnly: bool) -> f32 {
    return waterLakeHitView(dir,heightM,samp,levelOnly).level;
}
fn waterLakeHitView(dir: vec3<f32>, heightM: f32, samp: sampler, levelOnly: bool) -> WaterLakeHit {
    let n = waterParams.gridN;
    let cell = waterDirToCell(dir, n);
    let e = waterIndex[cell];
    // Crowded cells keep every candidate in a sparse overflow list. The
    // lake renderer draws these sheets too; silently dropping a fourth
    // candidate left an overlapping river surface visible through them.
    if ((e & 0x80000000u) != 0u) {
        let at = e & 0x3fffffffu;
        let count = waterIndex[at];
        for (var k = 0u; k < count; k++) {
            let h = waterLakeHitIn(waterIndex[at + 1u + k], dir, heightM, samp, levelOnly);
            if (h.level > WATER_NO_LAKE) { return h; }
        }
        return WaterLakeHit(WATER_NO_LAKE, 0.0, 0.0, 0.0);
    }
    let a = waterLakeHitIn(e & 0x7fffu, dir, heightM, samp, levelOnly);
    if (a.level > WATER_NO_LAKE) { return a; }
    let b = waterLakeHitIn((e >> 15u) & 0x7fffu, dir, heightM, samp, levelOnly);
    if (b.level > WATER_NO_LAKE) { return b; }
    // A third lake in the cell (in its second word, above the river block).
    return waterLakeHitIn(waterIndex[6u * n * n + cell] >> 17u, dir, heightM, samp, levelOnly);
}

${segments ? `struct WaterRiverHit {
    found: bool,          // water at the point
    near: bool,           // within the channel zone (channel + bankW) of a river
    constructedSurface: bool, // coarse cut contract supplies coverage, not a sampled bed
    opaqueBody: bool,     // structured or narrow reach: shade the body without the coarse ground below
    depthM: f32,          // water depth at the point
    distM: f32,           // distance from the river line
    halfWidthM: f32,
    profileM: f32,        // the carved channel's height at the point (in the channel; 1e30 beyond)
    etaM: f32,            // the water's level there
    flow: vec3<f32>,      // flow direction (unit, along the line)
    speed: f32,
    foam: f32,
    sM: f32,              // arc length along the river (m)
    nM: f32,              // offset across (m, + left of the flow)
    river: f32,           // the river's id
    pool: f32,            // < 0 inside a lake
    seg: f32,             // index of the nearest traced segment (debug view 5)
    slope: f32,           // descending water-surface slope, including waterfall lips
    lakeGuard: f32,       // level of a lake beside the river (WaterRiverPt.lakeGuard)
    lakeGuardW: f32,      // how much it applies (WaterRiverPt.guardW)
};

// Close queries use actual terrain. A flagged, island-free structured segment
// also defines a cut-only bed upper bound inside its full-cut channel core.
// The distant renderer may use that field when coarse triangles miss the cut.
fn waterRiverAt(dir: vec3<f32>, heightM: f32) -> WaterRiverHit {
    return waterRiverAtView(dir,heightM,false);
}
fn waterRiverNearest(dir:vec3<f32>)->vec3<u32> {
    let e = waterRiverList(dir);
    let count = min(e & 0xffu, ${RIVER_MAX_SEGS_PER_CELL}u);
    if (count == 0u) { return vec3<u32>(0u); }
    let first = e >> 8u;
    // Nearest by the traced line (cheap); its shape only for that one.
    var bestK = first;
    var bestD = 1.0e30;
    for (var k = 0u; k < count; k++) {
        let sg = waterRivers[first + k];
        let ab = sg.p1 - sg.p0;
        let t = clamp(dot(dir - sg.p0, ab) / max(dot(ab, ab), 1.0e-20), 0.0, 1.0);
        let delta = dir - (sg.p0 + ab * t);
        let dd = dot(delta, delta);
        if (dd < bestD) { bestD = dd; bestK = first + k; }
    }
    return vec3<u32>(bestK,first,first+count);
}

// A compact footprint result for surface rasterization and lake handover.
// Keeping this separate avoids carrying the bed/profile/flow query through
// every surface pixel.
struct WaterRiverSurface {
    near:bool, hasLake:bool, seg:u32, listFirst:u32, listEnd:u32,
    etaM:f32, halfWidthM:f32, distM:f32, sM:f32, river:f32,
    lakeGuard:f32, lakeGuardW:f32,
};
fn waterRiverSurfaceAt(dir:vec3<f32>)->WaterRiverSurface {
    var hit:WaterRiverSurface;
    let q=waterRiverNearest(dir);
    if(q.z==q.y) {return hit;}
    let s=waterRivers[q.x];let ab=s.p1-s.p0;
    let raw=dot(dir-s.p0,ab)/max(dot(ab,ab),1.0e-20);
    let t=clamp(raw,0.0,1.0);
    let v=dir-(s.p0+ab*t);
    let d=length(v)*waterParams.planetRadius;
    let side=select(-1.0,1.0,dot(v,cross(dir,ab))>=0.0);
    let arc=mix(s.s0,s.s1,t);
    let hw=max(mix(s.hw0,s.hw1,t),.5);
    let offset=waterParams.shape.y*hw*waterRiverNoise(arc,s.river,1u).x;
    let mouthArc=mix(s.s0,s.s1,raw);
    let m=waterRiverMouthShape(s.mouth,mouthArc,hw);
    var width=hw;var distance=abs(side*d-offset);
    if(m.y>0.0) {
        let depth=max(mix(s.eta0-s.bed0,s.eta1-s.bed1,t),.6);
        width=m.x*sqrt(1.0+${(RIVER_SECTION.mouth.bankSoftM*.5).toFixed(2)}/depth);
        let n=dot(dir-s.p0,normalize(cross(s.p0,ab)))*waterParams.planetRadius-offset;
        distance=mix(distance,abs(n),m.y);
    }
    if(distance>width+waterParams.carve.y) {return hit;}
    hit.near=true;hit.seg=q.x;hit.listFirst=q.y;hit.listEnd=q.z;
    // Ownership must follow the bed's smoothed level too. A raw segment
    // level changed the lake share at joints and exposed a cyan wedge.
    hit.distM=distance;hit.halfWidthM=width;hit.etaM=waterRiverValuesAt(q.x,q.y,q.z,arc).v.x;
    hit.sM=arc;hit.river=s.river;hit.lakeGuard=max(s.lakeGuard0,s.lakeGuard1);
    hit.lakeGuardW=mix(select(0.0,1.0,s.lakeGuard0>-1.0e10),select(0.0,1.0,s.lakeGuard1>-1.0e10),t);
    hit.hasLake=hit.lakeGuardW>0.0 || m.y>0.0 || s.mouth.z==0.0;
    return hit;
}

fn waterRiverAtView(dir: vec3<f32>, heightM: f32, coarseSurface: bool) -> WaterRiverHit {
    var hit:WaterRiverHit;
    let q=waterRiverNearest(dir);
    if(q.z==q.y) {return hit;}
    let bestK=q.x;let first=q.y;let count=q.z-q.y;
    let s = waterRivers[bestK];
    // Per frame the nearest segment alone (the carve, made once per tile,
    // blends across joints and filters the values: waterRiverBlended). The
    // blend here cost 3-8 ms a frame; the near surfaces draw the water's
    // level from their own (filtered) rows.
    let best = waterRiverPoint(s, dir);
    let mouthShape = waterRiverMouthShape(best.mouth, best.mouthArc, best.hw);
    var wetBound=best.hw;
    if(mouthShape.y>0.0) {wetBound=mouthShape.x*sqrt(1.0+${(RIVER_SECTION.mouth.bankSoftM*.5).toFixed(2)}/max(best.eta-best.bed,0.6));}
    let zone = wetBound + waterParams.carve.y;
    var surfaceDistance = best.d;
    if (mouthShape.y > 0.0) {
        let abM = s.p1-s.p0;
        let nM = dot(dir-s.p0,normalize(cross(s.p0,abM)))*waterParams.planetRadius-(best.nSign*best.dLine-best.n);
        surfaceDistance = mix(best.d,abs(nM),mouthShape.y);
    }
    if (surfaceDistance > zone) { return hit; }
    hit.near = true;
    hit.sM = best.s;
    hit.lakeGuard = best.lakeGuard;
    hit.lakeGuardW = best.guardW;
    hit.nM = best.n;
    hit.river = best.river;
    hit.pool = best.pool;
    hit.seg = f32(bestK);
    hit.distM = surfaceDistance;
    hit.halfWidthM = wetBound;
    hit.etaM = best.wl;
    hit.speed = best.speed;
    hit.foam = best.foam;
    hit.profileM = select(1.0e30, waterRiverProfile(best), best.d < best.hw);
    // Waterline of the channel profile at the water's depth h (of the
    // bank-full D): 1 - (1 - u^2)^1.5 = h / D. Only in the channel: carved
    // banks rise above the level beyond it, and terrain not carved yet must
    // not flood out to the zone's straight edge (owner 2026-10-05).
    // The actual terrain is authoritative: painting an assumed parabola
    // over dry terrain hid islands and flooded banks before regeneration.
    var depthM = select(0.0, max(best.wl - heightM, 0.0), best.d < best.hw);
    let flagged=s._pad>0.5 && waterParams.carve.x>0.5;
    // Narrow reaches (NARROW_RIVER_HW_M) take their water from the carved
    // channel's profile at every distance, not from the triangles: an 8 m
    // channel is finer than them. Drawn from the triangles, the stream read
    // as a dry trench from ~0.5 km (lake-recovery run 22), and with banks
    // only 0.2 m above the water the triangles dipped under it in flakes
    // near the camera (owner 2026-10-12, "shards"; water-look v38, v53).
    // Wider rivers keep the terrain authoritative near the camera.
    let narrow=flagged && best.hw<${NARROW_RIVER_HW_M.toFixed(1)};
    hit.constructedSurface=(coarseSurface && flagged) || narrow;
    // Structured reaches (flag 2) and narrow ones shade an opaque body at
    // every distance it is drawn from the profile; other traced reaches
    // (flag 1) blend into it from their near colour model (applyWater),
    // since an opaque body right at the switch made a step.
    hit.opaqueBody=hit.constructedSurface && (s._pad>1.5 || narrow);
    if(hit.constructedSurface) {
        depthM=0.0;
        // Below .85*width the terrain cut has full weight, and final micro
        // is suppressed. No island endpoints are flagged. Preserve the
        // first point's backward cap exclusion and allow scalar error.
        if(best.d<best.hw*0.85 && !(s.s0<=0.0 && best.tRaw<0.0)) {
            depthM=max(best.wl-hit.profileM-0.25,0.0);
        }
    }
    hit.found = depthM > 0.0;
    hit.depthM = depthM;
    // The water level's fall per metre along the flow, as the carve's (smooth across joints).
    hit.slope = max(0.0, -best.dWl);
    let ab = s.p1 - s.p0;
    let along = ab - dir * dot(ab, dir);
    let left = normalize(cross(dir, ab));
    let split = left * select(-1.0, 1.0, best.n >= 0.0) * best.dIsland * best.hw * 0.35;
    hit.flow = select(normalize(cross(dir, vec3<f32>(0.0, 1.0, 0.0001))), normalize(along + split * length(along)), dot(along, along) > 1.0e-24);
    return hit;
}
` : ''}
`;
}

/**
 * @param {object} [o]
 * @param {number} [o.group=3]   bind group of the water bindings
 * @returns {string} WGSL: structs, bindings, waterLakeLevelAt(), waterRiverAt(), applyWater()
 */
export function createWaterWgsl({ group = 3, riverField = false, segments = false } = {}) {
    const B = WATER_BINDINGS;
    return /* wgsl */`
// ==================== Water (core/world/water/waterWgsl.js) ====
${createWaterCommonWgsl(group, B, { segments })}
${createWaterLookupWgsl(group, B, { segments })}
${riverField ? createRiverFieldWgsl({ group, b: WATER_FIELD_BINDINGS }) : ''}
// Debug views 6 and 7 (applyWater): a channel that is on; tone mapping saturates it.
const WATER_OWNER_ON: f32 = 64.0;

// Debug view 9: why a signed-distance lake draws or not here (the terms of
// waterLakeHitIn, terrain shading only): white the ground is above the
// level, red outside the band (F <= range), magenta drawn in the band, cyan
// drawn in the solved water.
fn waterLakeDebugWhy(slot: u32, dir: vec3<f32>, heightM: f32, samp: sampler) -> vec4<f32> {
    if (slot == 0u) { return vec4<f32>(0.0); }
    let lake = waterLakes[slot - 1u];
    if (lake.surfaceDepthRangeM >= 0.0 || lake.maskLayer < 0) { return vec4<f32>(0.0); }
    let k = dot(dir, lake.c);
    if (k <= 0.0) { return vec4<f32>(0.0); }
    let px = dot(dir, lake.e1) / k * waterParams.planetRadius;
    let py = dot(dir, lake.e2) / k * waterParams.planetRadius;
    let uv = vec2<f32>((px - lake.x0) / lake.sizeX, (py - lake.y0) / lake.sizeY);
    if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { return vec4<f32>(0.0); }
    let F = waterLakeMaskSampleSmooth(lake, uv, samp) * 255.0 - 128.0;
    if (heightM >= lake.level) { return vec4<f32>(1.0, 1.0, 1.0, 1.0); }
    if (F <= lake.surfaceDepthRangeM) { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }
    if (F < 0.0) { return vec4<f32>(1.0, 0.0, 1.0, 1.0); }
    return vec4<f32>(0.0, 1.0, 1.0, 1.0);
}

fn waterHash(p: vec2<f32>) -> f32 {
    var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
fn waterNoise(p: vec2<f32>) -> f32 {
    let i = floor(p); let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    return mix(mix(waterHash(i), waterHash(i + vec2<f32>(1.0, 0.0)), u.x),
               mix(waterHash(i + vec2<f32>(0.0, 1.0)), waterHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
fn waterNoiseGrad(p: vec2<f32>) -> vec2<f32> {
    let i=floor(p);let f=p-i;let u=f*f*(3.0-2.0*f);let du=6.0*f*(1.0-f);
    let a=waterHash(i);let b=waterHash(i+vec2<f32>(1.0,0.0));
    let c=waterHash(i+vec2<f32>(0.0,1.0));let d=waterHash(i+vec2<f32>(1.0));
    return du*vec2<f32>(mix(b-a,d-c,u.y),mix(c-a,d-b,u.x));
}

// Wind at the last surface point shaded: 0 calm, 1 ruffled (waterSurfaceTerms).
var<private> waterWindNow: f32 = 0.5;
// Sub-pixel wave relief for the distant water body, set by its surface terms.
var<private> waterDistantRelief: f32 = 1.0;

// Continuous 3D value noise avoids both periodic wave lattices and cube-face
// seams. Coordinates are in world space so every water pass sees the same field.
fn waterWindNoise(p: vec3<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let a = waterNoise(i.xy + vec2<f32>(37.0, 113.0) * i.z + f.xy);
    let b = waterNoise(i.xy + vec2<f32>(37.0, 113.0) * (i.z + 1.0) + f.xy);
    return mix(a, b, u.z);
}

// Broad, stationary variation remains at orbital height; a finer field drifts
// at intermediate heights. Fade its contribution, not its clock, so changing
// altitude never rewinds or speeds up the animation. Filter each scale before
// it becomes smaller than a pixel.
fn waterWind(p: vec3<f32>, footM: f32, cameraHeight: f32) -> f32 {
    let broad = waterWindNoise(p / 1100.0) - 0.5;
    var v = 0.5 + 0.48 * broad * (1.0 - smoothstep(280.0, 660.0, footM));
    let motion = 1.0 - smoothstep(waterParams.simFade.x, waterParams.simFade.y, cameraHeight);
    if (footM < 230.0 && motion > 0.0) {
        let drift = vec3<f32>(0.75, 0.23, -0.58) * waterParams.time;
        let gust = waterWindNoise((p + drift) / 380.0) - 0.5;
        v += 0.42 * gust * motion * (1.0 - smoothstep(95.0, 230.0, footM));
    }
    return smoothstep(0.24, 0.76, v);
}

// The sky a surface reflects. elevation: of the reflected ray, 0 horizon .. 1
// zenith. Follows the sky pass, measured on screen by sun height: day's level
// 1, 0.98, 0.81, 0.50 at 0.75, 0.4, 0.15, 0.03. At twilight use a restrained
// cool sky fill: an omnidirectional orange sky made the entire lake brown.
fn waterSkyColor(up: vec3<f32>, elevation: f32, lightDir: vec3<f32>, skyRadiance: vec3<f32>) -> vec3<f32> {
    let sunUp = dot(up, lightDir);
    let day = smoothstep(-0.25, 0.3, sunUp);
    let dusk = (1.0 - smoothstep(-0.15, 0.05, sunUp)) * smoothstep(-0.5, -0.33, sunUp);
    let low = 1.0 - clamp(elevation, 0.0, 1.0);
    let horizon = low * low * low;
    let ambientLevel = dot(skyRadiance, vec3<f32>(0.2126, 0.7152, 0.0722));
    // A clear night sky is visible even when the terrain's ambient irradiance
    // is very low. Moon contribution still follows the host lighting.
    let skyFloor = mix(waterParams.weather.z, waterParams.weather.w, waterParams.weather.x);
    let nightSky = max(ambientLevel, skyFloor) * vec3<f32>(0.62, 0.85, 1.25);
    return waterParams.sky.rgb * day * (1.0 + 0.5 * (1.0 - day) * horizon)
        + vec3<f32>(0.025, 0.045, 0.075) * dusk * (0.45 + 0.55 * horizon)
        // Ambient light tracks moonlight and the host's night-sky fill. The
        // daylight sky is already represented above; after sunset this term
        // supplies the cool sky that is still visible over the landscape.
        + mix(nightSky * (1.0 + 0.5 * horizon), skyRadiance * 0.1, day);
}

// The light the water's column sends back: the deep colour over shallows, the
// darker colour of open water where no bed shows. Far away the depth comes from
// coarse triangles, so distance alone decides (see applyWater).
fn waterBodyLight(
    depthM: f32, dist: f32, up: vec3<f32>,
    lightDir: vec3<f32>, sunRadiance: vec3<f32>, skyRadiance: vec3<f32>,
) -> vec3<f32> {
    let open = max(smoothstep(1.0, 7.0, depthM), smoothstep(400.0, 1000.0, dist));
    let shore = (1.0 - smoothstep(0.0, waterParams.simFade.w, depthM)) *
        (1.0 - smoothstep(0.5 * waterParams.riverLook.y, waterParams.riverLook.y, dist));
    let albedo = mix(mix(waterParams.deepColor.rgb, waterParams.open.rgb, open),
        vec3<f32>(0.095, 0.14, 0.105), shore * 0.18);
    return albedo * (skyRadiance + sunRadiance * max(dot(up, lightDir), 0.0)) * (0.84 + 0.32 * waterWindNow) * waterDistantRelief;
}

// The water's body over a bed, without its surface: the bed seen through
// the water column along the view ray (V: toward the camera), toward the
// deep water's colour.
fn waterBodyColor(
    bedColor: vec3<f32>, depthM: f32, dist: f32, V: vec3<f32>, up: vec3<f32>,
    lightDir: vec3<f32>, sunRadiance: vec3<f32>, skyRadiance: vec3<f32>,
) -> vec3<f32> {
    let cosV = max(dot(V, up), 0.02);
    let transmit = exp(-(depthM / cosV) * waterParams.absorption.rgb) * ${WATER_WET_BED};
    return mix(waterBodyLight(depthM, dist, up, lightDir, sunRadiance, skyRadiance), bedColor, transmit);
}

// How much of a river's foam shows at a distance: white threads from high up drew
// every river as a sharp line. All tiers take it, or they would step at the handover.
fn waterFoamFar(dist: f32) -> f32 {
    return 1.0 - 0.9 * smoothstep(250.0, 1400.0, dist);
}

// Sun glitter: how much of the surface has the slope that mirrors the sun (a
// Gaussian in slope, sigma their RMS), times the sun's radiance. Every tier adds it:
// where only the lake's surface did, the glare stopped on the river's flow lines.
fn waterGlitter(V: vec3<f32>, up: vec3<f32>, N: vec3<f32>, lightDir: vec3<f32>, sigma: f32) -> f32 {
    let H = normalize(V + lightDir);
    let cosH = max(dot(H, N), 0.05);
    let s = sigma + 0.012;
    let tan2 = (1.0 - cosH * cosH) / (cosH * cosH);
    let slopes = exp(-tan2 / (2.0 * s * s)) / (6.2832 * s * s * cosH * cosH * cosH * cosH);
    let fresSun = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
    return 0.16 * slopes * fresSun / (4.0 * max(abs(dot(N, V)), 0.1)) * smoothstep(0.0, 0.08, dot(up, lightDir));
}

fn waterMoonGlitter(V: vec3<f32>, up: vec3<f32>, N: vec3<f32>, sigma: f32) -> vec3<f32> {
    if (waterParams.moon.w <= 0.0) { return vec3<f32>(0.0); }
    return vec3<f32>(0.72, 0.82, 1.0) * (waterParams.weather.y * waterParams.moon.w) *
        waterGlitter(V, up, N, normalize(waterParams.moon.xyz), sigma);
}

// Share of still water that has the close surface at a camera distance (m), 1 near
// (whitewaterLook.wgsl.js); the rest is the distant one below.
fn waterCloseShare(dist: f32) -> f32 {
    return 1.0 - smoothstep(0.55 * waterParams.lakeDetailM, waterParams.lakeDetailM, dist);
}

// Continuous triplanar slopes avoid a seam between cube faces. The noise
// travels in one direction; the field never alternates between two frames.
// Its contribution is filtered when a wave is smaller than the pixel.
fn waterDistantWaveNormal(p: vec3<f32>, face: vec3<f32>, footM: f32) -> vec3<f32> {
    let visible = 1.0 - smoothstep(2.0, 10.0, footM);
    let broadVisible = 1.0 - smoothstep(8.0, 28.0, footM);
    if (broadVisible <= 0.0) { return face; }
    let drift = vec2<f32>(0.025, -0.012) * waterParams.time;
    let weight = face * face;
    let ba = waterNoiseGrad(p.zy / 55.0 + drift * 0.35);
    let bb = waterNoiseGrad(p.xz / 55.0 + drift * 0.35);
    let bc = waterNoiseGrad(p.xy / 55.0 + drift * 0.35);
    var slope = (weight.x * vec3<f32>(0.0, ba.y, ba.x) +
        weight.y * vec3<f32>(bb.x, 0.0, bb.y) +
        weight.z * vec3<f32>(bc.x, bc.y, 0.0)) * (0.32 * broadVisible);
    if (visible > 0.0) {
        let a = waterNoiseGrad(p.zy / 14.0 + drift);
        let b = waterNoiseGrad(p.xz / 14.0 + drift);
        let c = waterNoiseGrad(p.xy / 14.0 + drift);
        slope += (weight.x * vec3<f32>(0.0, a.y, a.x) +
            weight.y * vec3<f32>(b.x, 0.0, b.y) +
            weight.z * vec3<f32>(c.x, c.y, 0.0)) * visible;
    }
    let tangent = slope - face * dot(slope, face);
    let strength = 0.07 + 0.12 * waterParams.near.w;
    return normalize(face - tangent * strength);
}

// The distant water's surface over its body: sky reflection and sun glitter,
// lakes and rivers alike. Past a few hundred metres no wave is a pixel, so the
// surface is its slopes' statistics: sigma, their RMS, set by the wind. A flat mirror's Fresnel reaches 0.6 at 300 m
// from 30 m up and one colour takes the lake; slopes keep it from saturating,
// and their change from gust to gust is what shows.
// rgb is added over the body, a (the Fresnel term) is how much of the body
// it hides: colour = body (1 - a) + rgb. Also drawn by the near water
// meshes past lakeDetailM (core/renderer/water/whitewaterLook.wgsl.js).
fn waterSurfaceTerms(
    worldPos: vec3<f32>, up: vec3<f32>, cameraPos: vec3<f32>,
    lightDir: vec3<f32>, sunRadiance: vec3<f32>, skyRadiance: vec3<f32>,
) -> vec4<f32> {
    let toCam = cameraPos - worldPos;
    let dist = length(toCam);
    let V = toCam / dist;
    // A pixel's length on the water (m), as whitewaterLook.wgsl.js has it.
    let footM = dist * 0.0011 / max(abs(dot(V, up)), 0.03);
    // up is the planet's. Seen from under its plane (the eye below water falling
    // toward it, or diving) the surface turns over; the sky and the sun do not. With a
    // flipped up the sky read as night, a dark river above a line at eye height.
    let face = up * select(-1.0, 1.0, dot(V, up) >= 0.0);
    // Recover the planet centre from the local up vector; a lake's elevation
    // only changes this altitude estimate by its height above the reference sphere.
    let cameraHeight = length(cameraPos - (worldPos - up * waterParams.planetRadius)) - waterParams.planetRadius;
    waterWindNow = waterWind(worldPos, footM, cameraHeight);
    let sigma = (0.05 + 0.09 * waterWindNow) * waterParams.sky.a;
    let waveFace = waterDistantWaveNormal(worldPos, face, footM);
    waterDistantRelief = 1.0 + clamp(dot(waveFace - face, lightDir + V) * 1.2, -0.15, 0.15);
    let cosN = max(dot(waveFace, V), 0.0);
    let cosRough = min(sqrt(cosN * cosN + 2.56 * sigma * sigma), 1.0);
    let fresnel = 0.02 + 0.98 * pow(1.0 - cosRough, 5.0);
    // At a distance many unresolved facets contribute to each pixel. Retain
    // some sky reflection even from above, fading it in after the detailed
    // water, so lakes and rivers do not become featureless dark silhouettes.
    let farShare = smoothstep(0.55 * waterParams.lakeDetailM, waterParams.lakeDetailM, dist);
    let night = 1.0 - smoothstep(-0.15, 0.2, dot(up, lightDir));
    let fres = mix(fresnel, max(fresnel, mix(0.16, 0.42, night)), farShare);
    // Rough water shows a higher sky than its mirror direction does.
    let elevation = sqrt(pow(max(dot(reflect(-V, waveFace), face), 0.0), 2.0) + 4.0 * sigma * sigma);
    let reflectedSky = waterSkyColor(up, elevation, lightDir, skyRadiance) * (0.8 + 0.4 * waterWindNow);
    let glintSigma = sigma * 0.7;
    return vec4<f32>(reflectedSky * waterParams.deepColor.a * fres + sunRadiance * (waterParams.glints.x * waterGlitter(V, up, waveFace, lightDir, glintSigma)) + waterMoonGlitter(V, up, waveFace, glintSigma), fres);
}

// Water colour over a bed: its body (the bed seen through the water column
// along the view ray) under its surface.
fn waterSurfaceColor(
    bedColor: vec3<f32>, depthM: f32, worldPos: vec3<f32>, up: vec3<f32>, cameraPos: vec3<f32>,
    lightDir: vec3<f32>, sunRadiance: vec3<f32>, skyRadiance: vec3<f32>,
) -> vec3<f32> {
    let s = waterSurfaceTerms(worldPos, up, cameraPos, lightDir, sunRadiance, skyRadiance);
    let body = waterBodyColor(bedColor, depthM, length(cameraPos - worldPos), normalize(cameraPos - worldPos), up, lightDir, sunRadiance, skyRadiance);
    let col = body * (1.0 - s.a) + s.rgb;
    // Soft waterline: the first centimetres of depth fade in.
    return mix(bedColor, col, smoothstep(0.0, waterParams.shoreSoftM, depthM));
}

fn waterTint(id: f32) -> vec3<f32> {
    return fract(vec3<f32>(id * 0.618034, id * 0.381966 + 0.3, id * 0.7548777 + 0.6));
}


// Share of a lake's surface the near mesh draws at a camera distance (m):
// 1 closer than near.x, 0 beyond near.y, 0 with the near mesh off.
fn waterNearWeight(dist: f32) -> f32 {
    if (waterParams.near.z < 0.5) { return 0.0; }
    return 1.0 - smoothstep(waterParams.near.x, max(waterParams.near.y, waterParams.near.x + 1.0), dist);
}

// Water over a bed at a camera distance: far, the whole water; near, only
// its body (the near meshes draw the surface over it), blended by nearW.
fn waterNearFarColor(
    bedColor: vec3<f32>, depthM: f32, worldPos: vec3<f32>, up: vec3<f32>, cameraPos: vec3<f32>, dist: f32, nearW: f32,
    lightDir: vec3<f32>, sunRadiance: vec3<f32>, skyRadiance: vec3<f32>,
) -> vec3<f32> {
    var col = bedColor;
    if (nearW < 1.0) {
        col = waterSurfaceColor(bedColor, depthM, worldPos, up, cameraPos, lightDir, sunRadiance, skyRadiance);
    }
    if (nearW > 0.0) {
        col = mix(col, bedColor, nearW);
    }
    return col;
}

// Debug view 4: who draws the surface, cyan the terrain shading, magenta the near meshes.
fn waterOwnerTint(nearW: f32, depthM: f32) -> vec3<f32> {
    return mix(vec3<f32>(0.1, 0.75, 1.0), vec3<f32>(1.0, 0.2, 0.85), nearW) * mix(1.0, 0.4, clamp(depthM / 20.0, 0.0, 1.0));
}

// Height (m) that decides which ground is under water. Far tiles have a few
// triangles over a hundred texels: their interpolated height misses whole lake
// beds and shallows, whose mud the texels paint, so lakes and coasts read as mud
// from high up. Past the near meshes' handover (which meet the ground by its
// triangles, through depth) it is the tile's height texture there.
// texHeight: that texture at the fragment (its units), or below -1e29: none.
fn waterCoverHeight(heightM: f32, texHeight: f32, dist: f32) -> f32 {
    if (waterParams.sea.w < 0.5 || waterParams.sea.z <= 0.0 || texHeight < -1.0e29) { return heightM; }
    let t = smoothstep(max(waterParams.near.x, 1.0), max(waterParams.near.y, waterParams.near.x + 1.0), dist);
    return mix(heightM, texHeight * waterParams.sea.z, t);
}

// Shades a terrain fragment under lake, river or sea water; unchanged elsewhere.
// texHeight: see waterCoverHeight.
fn applyWater(
    bedColor: vec3<f32>, worldPos: vec3<f32>, cameraPos: vec3<f32>, planetCenter: vec3<f32>,
    lightDir: vec3<f32>, sunRadiance: vec3<f32>, skyRadiance: vec3<f32>, samp: sampler, texHeight: f32,
) -> vec3<f32> {
    if (waterParams.enabled == 0u || waterParams.debugMode == ${WATER_DEBUG_DRY}u) { return bedColor; }
    let rel = worldPos - planetCenter;
    let r = length(rel);
    let up = rel / r;
    let heightM = r - waterParams.planetRadius;
    let dbg = waterParams.debugMode;

    let dist = length(cameraPos - worldPos);
    let hW = waterCoverHeight(heightM, texHeight, dist);
    // Under sea level: the sea (WaterGpuData.sea), below lakes and rivers.
    let seaHere = waterParams.sea.y > 0.5 && hW < waterParams.sea.x;
    // Close water is drawn at its surface, with transmission from scene depth.
    // The bed stays terrain, including when the camera is underwater.
    if (dbg == 0u && waterNearWeight(dist) >= 1.0) { return bedColor; }
    ${riverField ? `// The river field's pages (riverField.js): its connected water under its
    // level W, the same rule its near surface uses (fieldWaterSurface.wgsl.js).
    let fieldHit = riverFieldWater(up);
    if (fieldHit.x > 0.5) {
        // At distance, coarse terrain triangles can cross above the river's
        // baked surface even though the fine field says this point is wet.
        // Shade those connected wet texels as water rather than exposing the
        // muddy bed; keep the actual geometry test for nearby water. With the
        // near meshes from where they hand over (near.x): they cover such
        // triangles in their share (fieldWaterSurface.wgsl.js), and from
        // 1600 m only the terrain's share left teeth at 1-1.6 km.
        let coarseStart = select(max(max(waterParams.near.y, waterParams.riverLook.z), 1.0), max(waterParams.near.x, 1.0), waterParams.near.z > 0.5);
        let coarseDepth = smoothstep(coarseStart, coarseStart * 1.5, dist) * smoothstep(0.0, 1.0, fieldHit.z);
        let wetF = fieldHit.z > -1.5 && (heightM < fieldHit.y || coarseDepth > 0.01);
        if (dbg == 6u) { return vec3<f32>(select(0.0, WATER_OWNER_ON, wetF), 0.0, 0.0); }
        if (dbg == 7u) { return vec3<f32>(0.0, select(0.0, WATER_OWNER_ON, wetF), 0.0); }
        // The field holds rivers and lakes, not the sea: past its water the sea's below.
        if (!wetF && !seaHere) { return bedColor; }
        if (wetF) {
            let depthF = max(fieldHit.y - heightM, coarseDepth);
            let nearF = waterNearWeight(dist);
            let switchF = max(waterParams.near.y, waterParams.riverLook.z);
            let farStartF = select(switchF, waterParams.near.x, waterParams.near.z > 0.5);
            let wFarF = smoothstep(farStartF, mix(farStartF, switchF * 1.5, 0.15), dist);
            var colF = bedColor;
            if (wFarF < 1.0) { colF = waterNearFarColor(bedColor, depthF + max(dist - farStartF, 0.0) * ${LAKE_FAR_DEPTH_PER_M}, worldPos, up, cameraPos, dist, nearF, lightDir, sunRadiance, skyRadiance); }
            if (wFarF > 0.0) {
                let surfaceF = waterSurfaceTerms(worldPos, up, cameraPos, lightDir, sunRadiance, skyRadiance);
                let bodyF = waterBodyLight(depthF, dist, up, lightDir, sunRadiance, skyRadiance);
                colF = mix(colF, mix(bedColor, bodyF * (1.0 - surfaceF.a) + surfaceF.rgb, smoothstep(0.0, waterParams.shoreSoftM, depthF)), wFarF);
            }
            // Whitewater far away: the foam the fall of the water makes
            // (riverFlow.js), still, broken by slow noise so it is not painted on.
            // Near meshes draw their own over their share.
            if (waterParams.riverLook.x > 0.5) {
                let foamF = riverFlowAt(up).z * (1.0 - nearF);
                if (foamF > 0.004) {
                    let q = vec2<f32>(worldPos.x + worldPos.y, worldPos.z - worldPos.y);
                    let broken = 0.6 * waterNoise(q * 0.07) + 0.4 * waterNoise(q * 0.21);
                    // Far off a rapid is a pale streak: at full strength a few pixels of it
                    // read as a sharp white dot on the landscape (owner 2026-11-05).
                    let cover = smoothstep(0.03, 0.55, foamF * (0.55 + 0.9 * broken)) * waterFoamFar(dist);
                    let litF = skyRadiance * 0.9 + sunRadiance * (0.35 + 0.65 * max(dot(up, lightDir), 0.0));
                    colF = mix(colF, vec3<f32>(0.90, 0.94, 0.97) * litF * 0.22, cover * smoothstep(0.0, waterParams.shoreSoftM, depthF));
                }
            }
            return colF;
        }
    }` : ''}
    if (dbg == 9u) {
        let c9 = waterDirToCell(up, waterParams.gridN);
        var w9 = vec4<f32>(0.0);
        for (var k9 = 0u; k9 < waterLakeCandidateCount(c9); k9++) {
            w9 = waterLakeDebugWhy(waterLakeCandidate(c9, k9), up, hW, samp);
            if (w9.a >= 0.5) { break; }
        }
        if (w9.a < 0.5) { return bedColor * 0.25; }
        return w9.rgb * 0.85;
    }
    let lakeHit=waterLakeHitView(up,hW,samp,dist>waterParams.riverLook.w);
    let level = lakeHit.level;
    // Debug views 6 and 7: who draws the water, in flat colours, before aerial
    // perspective; the near meshes keep drawing and add theirs
    // (fieldWaterSurface.wgsl.js, nearWaterSurface.wgsl.js). Outside the river
    // field's pages: blue lake water (this shading or a lake sheet).
    if (dbg == 6u) { return vec3<f32>(0.0); }
    if (dbg == 7u) { return vec3<f32>(0.0, 0.0, select(0.0, WATER_OWNER_ON, level > WATER_NO_LAKE || seaHere)); }
    if (level > WATER_NO_LAKE) {
        let depthM = lakeHit.depthM;
        if (dbg == 1u || dbg == 2u) {
            let slot = waterLakeCandidate(waterDirToCell(up, waterParams.gridN), 0u);
            return mix(waterTint(f32(slot)), vec3<f32>(0.0, 0.1, 0.6), clamp(depthM / 40.0, 0.0, 0.8));
        }
        if (dbg == 3u) { return mix(vec3<f32>(0.6, 1.0, 1.0), vec3<f32>(0.0, 0.0, 0.3), clamp(depthM / 50.0, 0.0, 1.0)); }
        // Near the camera the near mesh draws the surface (reflection, glint,
        // ripples) over this; here only the water's body, the same maths.
        let nearW = waterNearWeight(dist);
        if (dbg == 4u) { return waterOwnerTint(nearW, depthM); }
        // Far away the depth comes from coarse triangles interpolated over
        // hundreds of metres: a see-through body showed their facets and
        // shoals as blurred shores, islands and dirty spots (owner
        // 2026-10-12, depth tint water-look v2). Past the near/far switch the
        // water reads as deeper than those triangles by LAKE_FAR_DEPTH_PER_M
        // per metre, so the bed fades out within a few hundred metres (a 2.5x
        // blend alone left the shores blurred at 2.5 km, v15), and the body
        // turns opaque soon after the near mesh starts fading: this colour shows
        // through the share it gives up, and a bed in it left a brown band
        // across lakes at 1-1.6 km.
        // Both start where the near mesh starts handing over (near.x), not at
        // the end of the switch: from 1.2-1.9 km neither the
        // mesh nor this fade covered the coarse depth, and the islands and
        // shores blurred there (owner 2026-10-12, camera ~1.55 km above the
        // lake, v20/v21).
        let switchM=max(waterParams.near.y,waterParams.riverLook.z);
        let farStartM=select(switchM,waterParams.near.x,waterParams.near.z>0.5);
        let farDepthM=depthM+max(dist-farStartM,0.0)*${LAKE_FAR_DEPTH_PER_M};
        let wFar=smoothstep(farStartM,mix(farStartM,switchM*1.5,0.15),dist);
        var lakeCol=bedColor;
        if(wFar<1.0) {lakeCol=waterNearFarColor(bedColor,farDepthM,worldPos,up,cameraPos,dist,nearW,lightDir,sunRadiance,skyRadiance);}
        if(wFar>0.0) {
            let surface=waterSurfaceTerms(worldPos,up,cameraPos,lightDir,sunRadiance,skyRadiance);
            let body=waterBodyLight(depthM,dist,up,lightDir,sunRadiance,skyRadiance);
            let opaque=mix(bedColor,body*(1.0-surface.a)+surface.rgb,smoothstep(0.0,waterParams.shoreSoftM,depthM));
            lakeCol=mix(lakeCol,opaque,wFar);
        }
        return lakeCol;
    }

    // The sea (WaterGpuData.sea): all ground under sea level is ocean, inland
    // too (waterGraph.js). Drawn as a lake's water is: close by, the surface pass
    // (seaSurface.wgsl.js) draws it from the surface itself, as the lake sheets
    // do; farther, this shading, where only the ground's own height can place a
    // shore; the pass adds water that is clearly deep, or has no ground behind it.
    if (seaHere) {
        let seaDepthM = waterParams.sea.x - hW;
        if (dbg == 1u || dbg == 2u || dbg == 3u) { return mix(vec3<f32>(0.6, 1.0, 1.0), vec3<f32>(0.0, 0.0, 0.3), clamp(seaDepthM / 50.0, 0.0, 1.0)); }
        // The surface on this pixel's ray: wind, sky and sun are taken there,
        // where the surface pass takes them, so the two meet without a seam.
        let V = (cameraPos - worldPos) / max(dist, 0.001);
        let pathM = min(max(waterParams.sea.x - heightM, 0.0) / max(dot(V, up), 0.02), dist * 0.999);
        let wpS = worldPos + V * pathM;
        let distS = dist - pathM;
        let upS = normalize(wpS - planetCenter);
        let nearW = waterNearWeight(distS);
        if (dbg == 4u) { return waterOwnerTint(nearW, seaDepthM); }
        let switchM=max(waterParams.near.y,waterParams.riverLook.z);
        let farStartM=select(switchM,waterParams.near.x,waterParams.near.z>0.5);
        let farDepthM=seaDepthM+max(distS-farStartM,0.0)*${LAKE_FAR_DEPTH_PER_M};
        let wFar=smoothstep(farStartM,mix(farStartM,switchM*1.5,0.15),distS);
        var seaCol=bedColor;
        if(wFar<1.0) {seaCol=waterNearFarColor(bedColor,farDepthM,wpS,upS,cameraPos,distS,nearW,lightDir,sunRadiance,skyRadiance);}
        if(wFar>0.0) {
            let surface=waterSurfaceTerms(wpS,upS,cameraPos,lightDir,sunRadiance,skyRadiance);
            let body=waterBodyLight(seaDepthM,distS,upS,lightDir,sunRadiance,skyRadiance);
            let opaque=mix(bedColor,body*(1.0-surface.a)+surface.rgb,smoothstep(0.0,waterParams.shoreSoftM,seaDepthM));
            seaCol=mix(seaCol,opaque,wFar);
        }
        return seaCol;
    }

    if (dbg == 2u) {
        let cell = waterDirToCell(up, waterParams.gridN);
        let e = waterIndex[cell];
        let n = waterParams.gridN;
        if (waterLakeCandidate(cell, 0u) != 0u) { return mix(bedColor, vec3<f32>(0.1, 0.4, 1.0), 0.35); }
        if (((e >> 30u) & 1u) != 0u) { return mix(bedColor, vec3<f32>(1.0, 0.6, 0.0), 0.45); }
    }
    return bedColor;
}
`;
}
