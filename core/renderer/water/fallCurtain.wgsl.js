// core/renderer/water/fallCurtain.wgsl.js
//
// A river's falls (core/world/hydrology/riverFeatures.js: a cascade's steps) as falling water: the river's surface
// draws a step's face as a steep slope; the curtain is the water leaving the lip and falling free in front of it.
// Each fall an instanced sheet: it leaves the lip at the river's speed along its course and falls under gravity
// (x = v0 t, z = -g t^2 / 2), spreading a little; glassy just over the lip, then white, aerated water pouring down in
// streaks at the speed it has gained, its edges ragged. At its foot, mist billows (soft billboards). Data per fall:
// FALL_FLOATS, written by NearWaterRenderer.setFalls (from WaterService.cascadesNear).

import { NEAR_WATER_U_WGSL } from './nearWaterSurface.wgsl.js';
import { WHITE_UNIFORMS_WGSL } from './whitewaterLook.wgsl.js';

/** Floats per fall: lip direction (unit, planet frame) and the lip's level (m over the radius); the course's
 * direction at the lip and the half width there; the drop, the speed over the lip (m/s), a seed, a fade. */
export const FALL_FLOATS = 12;
/** The curtain's grid: across and down. Mist puffs a fall. */
export const FALL_GRID = [12, 24];
export const FALL_MIST = 10;
export const FALL_DRAW_M = [900, 1400];

const HEAD = /* wgsl */`
${NEAR_WATER_U_WGSL}
@group(0) @binding(0) var<uniform> U: NearWaterU;
${WHITE_UNIFORMS_WGSL}
@group(1) @binding(0) var<uniform> W: WhiteU;
struct Fall { a: vec4<f32>, b: vec4<f32>, c: vec4<f32> };
@group(1) @binding(1) var<storage, read> FALLS: array<Fall>;
// Integer hash and value noise periodic along the fall (y, FALL_PERIOD cells): the flow's offset wraps seamlessly
// and every coordinate stays small. (A sin hash fed time x speed lost precision as the game ran: blotches, not
// streaks, owner 2026-12-21.)
const FALL_PERIOD: i32 = 64;
fn fallHashI(i: vec2<i32>) -> f32 {
    var h = (u32(i.x) * 0x8da6b343u) ^ (u32(i.y) * 0xd8163841u);
    h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
    h = (h ^ (h >> 12u)) * 0x297a2d39u;
    h = h ^ (h >> 15u);
    return f32(h) * (1.0 / 4294967295.0);
}
fn fallHash(p: vec2<f32>) -> f32 { return fallHashI(vec2<i32>(floor(p))); }
// A ridge: bright along the noise's middle (thin lines where the plain noise has soft blobs).
fn fallenRidge(p: vec2<f32>) -> f32 { return pow(1.0 - abs(2.0 * fallNoise(p) - 1.0), 3.0); }
fn fallNoise(p: vec2<f32>) -> f32 {
    let i = vec2<i32>(floor(p));
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let y0 = ((i.y % FALL_PERIOD) + FALL_PERIOD) % FALL_PERIOD;
    let y1 = (y0 + 1) % FALL_PERIOD;
    return mix(mix(fallHashI(vec2<i32>(i.x, y0)), fallHashI(vec2<i32>(i.x + 1, y0)), u.x),
               mix(fallHashI(vec2<i32>(i.x, y1)), fallHashI(vec2<i32>(i.x + 1, y1)), u.x), u.y);
}
// The flow's offset along the fall in noise cells, wrapped to the noise's period (k: cells per metre fallen per second).
fn fallFlow(k: f32) -> f32 { return fract(W.time * k / f32(FALL_PERIOD)) * f32(FALL_PERIOD); }
// The fall's frame: up at the lip, downstream along the course (level), across.
struct FallFrame { lip: vec3<f32>, up: vec3<f32>, down: vec3<f32>, across: vec3<f32> }
fn fallFrame(f: Fall) -> FallFrame {
    let up = normalize(f.a.xyz);
    let down = normalize(f.b.xyz - up * dot(f.b.xyz, up) + vec3<f32>(1.0e-6, 0.0, 0.0));
    return FallFrame(U.origin + up * (U.R + f.a.w), up, down, normalize(cross(up, down)));
}
`;

const CURTAIN_VOUT = /* wgsl */`
struct FallVOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) wp: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) sheet: vec4<f32>,          // across (0..1), down (0..1), metres across, metres fallen
    @location(3) @interpolate(flat) info: vec4<f32>,   // seed, drop, fade, unused
};
`;

export function buildFallVertexShader() {
    return HEAD + CURTAIN_VOUT + /* wgsl */`
@vertex
fn main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> FallVOut {
    let f = FALLS[ii];
    let fr = fallFrame(f);
    let gu = vi % ${FALL_GRID[0] + 1}u;
    let gv = vi / ${FALL_GRID[0] + 1}u;
    let u = f32(gu) / ${FALL_GRID[0]}.0;
    let v = f32(gv) / ${FALL_GRID[1]}.0;
    let g = 9.81;
    let drop = max(f.c.x, 0.5);
    let v0 = max(f.c.y, 0.6);
    let seed = f.c.z;
    // falling time to the pool; a little past it, into the pool's foam
    let t = v * sqrt(2.0 * (drop + 0.4) / g);
    let fallen = 0.5 * g * t * t;
    // it spreads a little as it falls (its ragged edges are the fragment's: per row of vertices they drew a sawtooth)
    // (the river's whole width at its lip: the gorge's walls stand back from it now, falls.js; narrower, the water's
    // own surface showed beside it as blue slivers, 2026-12-21)
    let hw = f.b.w * (1.02 + 0.012 * fallen);
    let across = (u * 2.0 - 1.0) * hw;
    // the sheet's middle hangs a little further out than its edges (it is thickest there)
    let out = v0 * t * (1.0 + 0.1 * (1.0 - abs(u * 2.0 - 1.0)));
    // It begins a little upstream of the brink, just over the river's surface, and rolls over it (begun at the brink
    // itself, a band of the step's rock showed between the river and the sheet: "the water starts from solid rock",
    // owner 2026-12-21).
    let roll = exp(-t * 9.0);
    // the lip is uneven: along it the sheet leaves a little lower or higher, bulging out where more water goes over
    // (a straight glassy bar along the top read as a box's edge, 2026-12-21)
    let lipN = fallNoise(vec2<f32>(u * 3.1 + seed, 7.3)) - 0.5 + 0.5 * (fallNoise(vec2<f32>(u * 9.0 + seed * 2.0, 3.1)) - 0.5);
    // Churning: the sheet bulges and hollows as lumps of water carried down with it (its age), more as it falls (a
    // plane of streaks read as a flat curtain, 2026-12-21)
    let churn = (fallNoise(vec2<f32>(u * 3.7 + seed * 1.3, t * 2.2 - fallFlow(2.2))) - 0.5) * (0.12 + 0.06 * fallen)
        + (fallNoise(vec2<f32>(u * 9.0 + seed * 2.9, t * 5.0 - fallFlow(5.0))) - 0.5) * (0.05 + 0.02 * fallen);
    // (0.35 m back over the brink only: from 1.5 m it was a flat glassy plate at the river's level, seen from below
    // as water starting in the air, owner 2026-12-21)
    let wp = fr.lip + fr.down * (out * (1.0 + 0.5 * lipN) + 0.05 - 0.35 * roll + 0.6 * lipN * (1.0 - roll) + churn) + fr.across * across - fr.up * (fallen - 0.04 * roll + 0.35 * lipN * roll);
    var o: FallVOut;
    o.pos = U.projectionMatrix * (U.viewMatrix * vec4<f32>(wp, 1.0));
    o.wp = wp;
    o.normal = normalize(cross(fr.across, fr.down * v0 - fr.up * g * t));
    o.sheet = vec4<f32>(u, v, across, fallen);
    let dist = distance(U.cameraPos, wp);
    o.info = vec4<f32>(seed, drop, f.c.w * (1.0 - smoothstep(${FALL_DRAW_M[0]}.0, ${FALL_DRAW_M[1]}.0, dist)), 0.0);
    return o;
}
`;
}

export function buildFallFragmentShader() {
    return HEAD + CURTAIN_VOUT + /* wgsl */`
@fragment
fn main(in: FallVOut) -> @location(0) vec4<f32> {
    let u = in.sheet.x;
    let v = in.sheet.y;
    let seed = in.info.x;
    let fallen = in.sheet.w;
    if (in.info.z <= 0.001) { return vec4<f32>(0.0); }
    // The water as it falls: a glassy roll over the lip, then an aerated white body cut by thin bright ridges that
    // pour down at the speed it has gained (long along the fall, narrow across it), its edges thinner, its foot
    // dissolving into spray. Octaves faded before their features reach a pixel (finer ones aliased into speckles).
    let px = distance(U.cameraPos, in.wp) * 0.0011;
    let o2 = 1.0 - smoothstep(0.04, 0.12, px);
    let o3 = 1.0 - smoothstep(0.015, 0.045, px);
    let speed = sqrt(2.0 * 9.81 * max(fallen, 0.2));
    // The pattern rides down with the water: each octave by the time since the lip (a parcel's age), less the clock
    // (wrapped to the noise's period). By fallen x speed x clock the streaks were squeezed more the longer the game ran.
    let age = sqrt(2.0 * max(fallen, 0.0) / 9.81);
    let across = in.sheet.z;
    // streaks: plain noise stretched far down the fall (ridged, it drew crackled ice), changing slowly as they pour
    let n1 = fallNoise(vec2<f32>(across * 2.2 + seed, age * 0.35 - fallFlow(0.35)));
    let n2 = fallNoise(vec2<f32>(across * 6.5 + seed * 1.7, age * 1.0 - fallFlow(1.0)));
    let n3 = fallNoise(vec2<f32>(across * 17.0 + seed * 2.3, age * 2.6 - fallFlow(2.6)));
    let ridge = smoothstep(0.35, 0.75, (n1 + 0.6 * o2 * n2 + 0.35 * o3 * n3) / (1.0 + 0.6 * o2 + 0.35 * o3));
    let body = fallNoise(vec2<f32>(across * 0.9 + seed * 4.1, age * 1.1 - fallFlow(1.1)));
    // Tongues: the lip is uneven, so the water leaves it in a few strands that spread and join as they fall.
    let tongues = (fallNoise(vec2<f32>(across * 0.55 + seed * 3.1, fallen * 0.05 + fallFlow(0.05)))
        + 0.5 * fallNoise(vec2<f32>(across * 1.3 + seed * 5.7, fallen * 0.1))) / 1.5;
    // whole across the brink, splitting into strands as it falls (strands from the lip let the rock behind show)
    // (both scaled to its drop: a small step's sheet stayed glassy and whole over most of its height, a glass box)
    let joined = 1.0 - smoothstep(min(0.6, 0.12 * in.info.y), min(2.5 + 0.08 * in.info.y, 0.3 * in.info.y + 0.3), fallen);
    let strand = max(smoothstep(0.22 - 0.015 * fallen, 0.36 - 0.015 * fallen, tongues), joined);
    // glassy for the first half metre or so, aerated below
    let aerated = smoothstep(min(0.25, 0.06 * in.info.y), min(1.4, 0.25 * in.info.y + 0.2), fallen);
    // thinner towards its edges (ragged), its foot into spray
    let e = abs(u * 2.0 - 1.0);
    let edge = 1.0 - smoothstep(mix(0.94, 0.62 + 0.25 * fallNoise(vec2<f32>(fallen * 0.6, seed)), 1.0 - joined), 1.0, e);
    let foot = 1.0 - smoothstep(0.82, 1.0, v);
    let thick = strand * edge * foot;
    // white where aerated, brighter along the ridges; between strands and at the edges the rock shows through
    let whiteness = aerated * clamp(0.2 + 1.1 * ridge + 0.25 * body, 0.0, 1.0);
    // the glassy sheet over the brink is water a decimetre or more thick: opaque, the sky in it
    // aerated water is opaque white; translucent only at its edges and in thin streaks (ribbons of 30-60 % read as
    // glass, not a fall: owner's references, 2026-12-21). A fine grain of foam feathers it, carried down fast.
    let grainO = 1.0 - smoothstep(0.01, 0.03, px);
    let grain = (fallNoise(vec2<f32>(across * 14.0 + seed * 3.3, age * 7.0 - fallFlow(7.0))) - 0.5) * grainO;
    let alpha = clamp(thick * in.info.z * mix(0.92, mix(0.78, 0.99, whiteness) + 0.3 * grain, aerated), 0.0, 1.0);
    if (alpha <= 0.002) { return vec4<f32>(0.0); }
    let L = normalize(U.sunDir);
    let toCam = normalize(U.cameraPos - in.wp);
    var n = normalize(in.normal);
    // (its normal points upstream: seen from behind, over the brink, the glassy part is the river's own surface
    // running off the edge, drawn by the river; only the white water falling away shows: from behind the sheet's
    // glassy top stood as a plate, 2026-12-21)
    let behind = smoothstep(0.0, 0.35, dot(n, toCam));
    if (dot(n, toCam) < 0.0) { n = -n; }
    let sun = U.sunColor * U.sunIntensity;
    let sky = U.ambientColor * U.ambientIntensity;
    // white water scatters the light it gets, lit from either side (it lets light through); the ridges catch the sun
    let lit = sky * 0.95 + sun * (0.3 + 0.5 * abs(dot(n, L)));
    let sparkle = pow(max(dot(reflect(-L, n), toCam), 0.0), 16.0) * ridge;
    let white = vec3<f32>(0.93, 0.96, 0.99) * (lit * (mix(0.34, 0.6, whiteness) + 0.12 * grain) + sun * 0.3 * sparkle);
    // glassy water over the lip: the sky in it, dark beneath
    let fres = 0.08 + 0.6 * pow(1.0 - max(dot(n, toCam), 0.0), 4.0);
    // the river's own water going over (its teal body, the sky in it): a grey-blue glass drew a seam against the river
    let glass = vec3<f32>(0.08, 0.17, 0.17) * (sky * 1.2 + 0.45 * sun) + sky * 0.55 * fres + sun * 0.04;
    let col = mix(glass, white, clamp(aerated * (0.4 + 0.6 * whiteness), 0.0, 1.0));
    // the glassy top seen from above is the river's own surface going over (drawn by the river): only its edge shows
    // (from upstream a small step's sheet stood as a glassy plate, 2026-12-21)
    let fromAbove = smoothstep(0.35, 0.8, dot(toCam, normalize(in.wp - U.origin)));
    let a2 = alpha * (1.0 - (1.0 - aerated) * max(fromAbove * 0.85, behind));
    return vec4<f32>(col * a2, a2);
}
`;
}

const MIST_VOUT = /* wgsl */`
struct MistVOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) wp: vec3<f32>,
    @location(2) a: f32,
};
`;

export function buildFallMistVertexShader() {
    return HEAD + MIST_VOUT + /* wgsl */`
@vertex
fn main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> MistVOut {
    var corners = array<vec2<f32>, 4>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, 1.0));
    let k = ii % ${FALL_MIST}u;
    let f = FALLS[ii / ${FALL_MIST}u];
    let fr = fallFrame(f);
    let drop = max(f.c.x, 0.5);
    let v0 = max(f.c.y, 0.6);
    let reach = v0 * sqrt(2.0 * drop / 9.81);
    // each puff rises and drifts down the pool over its own cycle, swelling as it goes
    let h = fract(sin(f32(k) * 12.9898 + f.c.z) * 43758.5453);
    let h2 = fract(sin(f32(k) * 78.233 + f.c.z) * 43758.5453);
    let cycle = fract(W.time / (3.0 + 2.0 * h) + h2);
    let size = (0.5 + 0.25 * drop) * (0.6 + 0.9 * cycle) * (0.7 + 0.6 * h);
    let centre = fr.lip + fr.down * (reach + 0.5 + 3.0 * cycle * (0.5 + h)) + fr.across * ((h2 - 0.5) * 2.2 * f.b.w)
        - fr.up * (drop - 0.3 - (0.4 + 0.25 * drop) * cycle);
    let V = normalize(U.cameraPos - centre);
    let right = normalize(cross(fr.up, V));
    let upv = cross(V, right);
    let c = corners[vi];
    let wp = centre + (right * c.x + upv * c.y) * size;
    var o: MistVOut;
    o.pos = U.projectionMatrix * (U.viewMatrix * vec4<f32>(wp, 1.0));
    o.uv = c;
    o.wp = wp;
    let dist = distance(U.cameraPos, centre);
    // the drop makes the mist: a small step's little; faded close to the eye
    o.a = f.c.w * sin(3.14159 * cycle) * smoothstep(1.0, 6.0, drop) * smoothstep(2.0 * size, 6.0 * size, dist) * (1.0 - smoothstep(${FALL_DRAW_M[0]}.0, ${FALL_DRAW_M[1]}.0, dist));
    return o;
}
`;
}

export function buildFallMistFragmentShader() {
    return HEAD + MIST_VOUT + /* wgsl */`
@fragment
fn main(in: MistVOut) -> @location(0) vec4<f32> {
    let d2 = dot(in.uv, in.uv);
    if (d2 > 1.0 || in.a <= 0.001) { return vec4<f32>(0.0); }
    let a = in.a * exp(-d2 * 3.0) * (1.0 - d2) * 0.22;
    let L = normalize(U.sunDir);
    let up = normalize(in.wp - U.origin);
    let col = vec3<f32>(0.95, 0.97, 1.0) * 0.5 * (U.ambientColor * U.ambientIntensity * 0.9 + U.sunColor * U.sunIntensity * (0.4 + 0.4 * max(dot(up, L), 0.0)));
    return vec4<f32>(col * a, a);
}
`;
}
