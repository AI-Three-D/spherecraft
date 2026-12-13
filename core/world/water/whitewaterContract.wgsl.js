// core/world/water/whitewaterContract.wgsl.js
//
// Buffers the near whitewater simulation (WhitewaterSim.js) owns and the
// renderer reads: the WhiteU uniforms and their flags (drawn by every near
// water surface, whitewaterLook.wgsl.js) and the spray particles (simulated
// here, drawn by whitewaterProps.wgsl.js).

// Keep in step with WhitewaterSim.js whitewaterUniforms.
export const WHITE_UNIFORM_FLOATS = 32;
export const WHITE_FLAG_LOOK = 1;
export const WHITE_FLAG_NEAR = 2;
export const WHITE_FLAG_WALLS = 4;

export const WHITE_UNIFORMS_WGSL = /* wgsl */`
// Frame of the near simulation (a tangent plane; also the coordinates the
// surface pattern is laid out in, at any distance).
struct WhiteU {
    c: vec3<f32>, R: f32,
    e1: vec3<f32>, time: f32,
    e2: vec3<f32>, dx: f32,
    N: u32, flags: u32, blockCells: u32, gridBlocks: u32,
    originBlock: vec2<i32>, hmin: f32, waveAmp: f32,
    cameraXY: vec2<f32>, nearFadeM: vec2<f32>,
    foamGain: f32, rockDrawM: f32, frameS: f32, simFoamFloor: f32,   // share of the baked foam kept under the solver's
    pad3: vec4<f32>,
};
fn whiteFrameXY(dir: vec3<f32>) -> vec2<f32> {
    let k = W.R / max(dot(dir, W.c), 1.0e-6);
    return vec2<f32>(dot(dir, W.e1), dot(dir, W.e2)) * k;
}
fn whiteFrameDir(xy: vec2<f32>) -> vec3<f32> {
    return normalize(W.c + (W.e1 * xy.x + W.e2 * xy.y) / W.R);
}
`;

export const WHITE_SPRAY_PARTICLES = 8192;
const SPRAY_SEC = 32;   // bytes a particle

// Spray. Particle: position (frame x, y, height), life; velocity, size.
export const WHITE_SPRAY_WGSL = (block) => /* wgsl */`
struct Particle { pos: vec3f, life: f32, vel: vec3f, size: f32 };
struct SprayU { time: f32, dt: f32, dx: f32, N: i32, count: u32, hmin: f32, rate: f32, pad: f32 };
@group(0) @binding(0) var<uniform> P: SprayU;
@group(0) @binding(1) var<storage, read> ST: array<vec4f>;
@group(0) @binding(2) var<storage, read> S: array<vec4f>;
@group(0) @binding(3) var<storage, read> BLOCKS: array<vec4i>;
@group(0) @binding(4) var<storage, read_write> PT: array<Particle>;
fn wrapC(a: i32) -> i32 { return select(select(a, a - P.N, a >= P.N), a + P.N, a < 0); }
fn ci(i: i32, j: i32) -> u32 { return u32(wrapC(j)) * u32(P.N) + u32(wrapC(i)); }
fn hash31(p: vec3f) -> f32 {
    var p3 = fract(p * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
}
fn rnd(i: u32, k: f32) -> f32 { return hash31(vec3f(f32(i) * 0.0137 + k * 7.13, P.time * 2.17 + k * 1.91, k * 3.77 + 0.5)); }
@compute @workgroup_size(64)
fn spray(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x;
    if (i >= arrayLength(&PT)) { return; }
    var p = PT[i];
    let dt = P.dt;
    if (p.life > 0.0) {
        p.life -= dt;
        p.vel.z -= 9.81 * dt * select(1.0, 0.25, p.size > 0.25);
        p.vel *= exp(-select(1.8, 3.6, p.size > 0.25) * dt);
        p.pos += p.vel * dt;
        p.size *= 1.0 + dt * select(0.2, 0.9, p.size > 0.25);
    } else if (P.count > 0u && rnd(i, 11.0) < P.rate) {
        // A random cell of a random stepped block; spawns only where it foams.
        let blk = BLOCKS[min(u32(rnd(i, 12.0) * f32(P.count)), P.count - 1u)];
        let lx = i32(rnd(i, 13.0) * ${block}.0); let ly = i32(rnd(i, 14.0) * ${block}.0);
        let id = ci(blk.z * ${block} + lx, blk.w * ${block} + ly);
        let s = S[id];
        if (s.x > 0.08 && s.w > 0.45) {
            let x = (f32(blk.x * ${block} + lx) + 0.5) * P.dx; let y = (f32(blk.y * ${block} + ly) + 0.5) * P.dx;
            let mist = rnd(i, 19.0) < 0.22;
            let burst = 0.6 + 2.4 * min(s.w, 1.3) * rnd(i, 15.0);
            p.pos = vec3f(x, y, ST[id * 2u].x + s.x + 0.05);
            p.vel = vec3f(s.y * 0.8 + (rnd(i, 16.0) - 0.5) * 1.4, s.z * 0.8 + (rnd(i, 17.0) - 0.5) * 1.4, burst);
            p.life = select(0.35 + 0.85 * rnd(i, 18.0), 0.9 + 1.4 * rnd(i, 18.0), mist);
            p.size = select(0.035 + 0.1 * rnd(i, 20.0), 0.3 + 0.55 * rnd(i, 20.0), mist);
        }
    }
    PT[i] = p;
}
`;

export const WHITE_SPRAY_BYTES = WHITE_SPRAY_PARTICLES * SPRAY_SEC;
