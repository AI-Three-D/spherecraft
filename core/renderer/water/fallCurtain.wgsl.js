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
fn fallHash(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453); }
fn fallNoise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    return mix(mix(fallHash(i), fallHash(i + vec2<f32>(1.0, 0.0)), u.x), mix(fallHash(i + vec2<f32>(0.0, 1.0)), fallHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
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
    // it spreads as it falls, and its edges are ragged (each its own way, moving)
    let rag = 0.12 * (fallNoise(vec2<f32>(fallen * 0.5 - W.time * 1.5, seed + u * 3.0)) - 0.5);
    let hw = f.b.w * (0.85 + 0.012 * fallen) * (1.0 + rag * (abs(u * 2.0 - 1.0)));
    let across = (u * 2.0 - 1.0) * hw;
    // the sheet's middle hangs a little further out than its edges (it is thickest there)
    let out = v0 * t * (1.0 + 0.1 * (1.0 - abs(u * 2.0 - 1.0)));
    let wp = fr.lip + fr.down * (out + 0.05) + fr.across * across - fr.up * fallen;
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
    // Streaks pouring down at the speed the water has gained (the pattern moves with it), two scales.
    let speed = sqrt(2.0 * 9.81 * max(fallen, 0.2));
    let flow = W.time * speed * 0.35;
    let s1 = fallNoise(vec2<f32>(in.sheet.z * 2.6 + seed, fallen * 0.09 - flow * 0.3));
    let s2 = fallNoise(vec2<f32>(in.sheet.z * 7.0 + seed * 1.7, fallen * 0.25 - flow * 0.8));
    let s3 = fallNoise(vec2<f32>(in.sheet.z * 19.0 + seed * 2.3, fallen * 0.7 - flow * 2.0));
    // octaves faded before their features reach a pixel (at 35 m the finest aliased into speckles)
    let px = distance(U.cameraPos, in.wp) * 0.0011;
    let o2 = 1.0 - smoothstep(0.03, 0.08, px);
    let o3 = 1.0 - smoothstep(0.01, 0.03, px);
    let streak = (0.5 * s1 + 0.32 * o2 * s2 + 0.18 * o3 * s3) / (0.5 + 0.32 * o2 + 0.18 * o3);
    // Tongues: the lip is uneven, so the water leaves it in a few strands, which spread and join as they fall;
    // between them the rock shows (each fall its own, slowly shifting).
    let across = in.sheet.z;
    let tongues = (fallNoise(vec2<f32>(across * 0.55 + seed * 3.1, fallen * 0.05 + W.time * 0.05))
        + 0.5 * fallNoise(vec2<f32>(across * 1.3 + seed * 5.7, fallen * 0.1))) / 1.5;
    // a quarter or so open near the lip, joining as they spread down the fall
    let strand = smoothstep(0.3 - 0.02 * fallen, 0.48 - 0.02 * fallen, tongues);
    // glassy over the lip, aerated within a metre or two
    let aerated = smoothstep(0.1, 1.6, fallen);
    let cover = smoothstep(0.38 - 0.12 * aerated, 0.58 - 0.08 * aerated, streak);
    // ragged edges, thinning
    let edge = smoothstep(0.0, 0.14 + 0.1 * fallNoise(vec2<f32>(fallen * 0.7, seed)), u) * smoothstep(1.0, 0.86 - 0.1 * fallNoise(vec2<f32>(fallen * 0.7, seed + 9.0)), u);
    let foot = 1.0 - smoothstep(0.9, 1.0, v);
    // see-through threads between the white strands; the strands themselves nearly opaque
    let alpha = clamp(edge * foot * strand * in.info.z * mix(0.35, 0.97, aerated * cover) * mix(0.45, 1.0, cover), 0.0, 1.0);
    if (alpha <= 0.002) { return vec4<f32>(0.0); }
    let L = normalize(U.sunDir);
    let toCam = normalize(U.cameraPos - in.wp);
    var n = normalize(in.normal);
    if (dot(n, toCam) < 0.0) { n = -n; }
    let sun = U.sunColor * U.sunIntensity;
    let sky = U.ambientColor * U.ambientIntensity;
    // white water scatters the light it gets (lit from either side: it lets light through)
    let lit = sky * 0.9 + sun * (0.25 + 0.55 * abs(dot(n, L)));
    // brighter crests of the strands where they face the sun or the eye
    let crest = pow(max(dot(reflect(-L, n), toCam), 0.0), 12.0) * 0.25 * cover;
    let white = vec3<f32>(0.92, 0.95, 0.98) * (lit * mix(0.18, 0.5, cover * (0.75 + 0.25 * s2)) + sun * crest);
    // glassy water: the sky and the dark behind it
    let glass = sky * vec3<f32>(0.10, 0.14, 0.15) + sun * 0.02;
    let col = mix(glass, white, clamp(aerated * (0.35 + 0.65 * cover), 0.0, 1.0));
    return vec4<f32>(col * alpha, alpha);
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
