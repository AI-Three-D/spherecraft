// core/renderer/water/whitewaterSurface.wgsl.js
//
// The simulated water's surface (WhitewaterSim.js): one grid per stepped block,
// a vertex per cell, moving with the solver: the height, its slope for the
// normal, a chop that follows the turbulence. Mixed by the block weights toward
// the baked level, flow and foam, where the middle tier takes over in the same
// look (whitewaterLook.wgsl.js).
//
// Whitewater drops its dry vertices under the bed, which draws its sawtooth
// waterline. Here a dry cell beside water keeps that water's height, and the
// terrain's depth draws the shoreline wherever the surface meets the ground.

import { commonWgsl, shadeWgsl } from './nearWaterSurface.wgsl.js';
import { WHITE_FLAG_WALLS, WHITE_UNIFORMS_WGSL, whitewaterLookWgsl } from './whitewaterLook.wgsl.js';
import { WHITE_BAKED_WORD_WGSL, WHITE_BLOCK } from '../../world/water/whitewaterSim.wgsl.js';

export const WHITE_GRID = WHITE_BLOCK + 1;
// Baked water is kept this far (m) beyond the field's water, as the middle tier's.
const KEEP_M = 1.5;

const VOUT = /* wgsl */`
struct WhiteVOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) wp: vec3<f32>,
    @location(1) xy: vec2<f32>,
    @location(2) normal: vec3<f32>,
    @location(3) flow: vec4<f32>,   // velocity, foam, turbulence
    @location(4) wet: vec3<f32>,    // depth (m), signed distance (m), simulated share
    @location(5) shear: f32,        // the velocity's gradient (1/s), drawn share
    @location(6) foamBaked: f32,    // the middle tier's foam (its pattern), toward which the drawn share fades
};
@group(2) @binding(0) var<uniform> W: WhiteU;
@group(2) @binding(1) var<storage, read> BLOCKS: array<vec4<i32>>;
@group(2) @binding(2) var<storage, read> GRID: array<vec2<f32>>;
${WHITE_UNIFORMS_WGSL}
`;

export function buildWhitewaterVertexShader() {
    return commonWgsl() + VOUT + /* wgsl */`
@group(2) @binding(3) var<storage, read> ST: array<vec4<f32>>;
@group(2) @binding(4) var<storage, read> S: array<vec4<f32>>;
@group(2) @binding(5) var<storage, read> K: array<f32>;
${WHITE_BAKED_WORD_WGSL}

fn whiteBakedFoam(foam: f32, xy: vec2<f32>) -> f32 {
    return foam * W.foamGain * (0.45 + 1.1 * waterNoise(xy * 0.085 + 3.1));
}
// Chop where the water is turbulent: (height, d/dx, d/dy) at unit amplitude. Three octaves
// of value noise in frames at unrelated angles, drifting at 1.6-2.4 m/s as the waves before
// them. Three fixed sines tiled into a lattice that repeated every few metres (owner
// 2026-11-10). Matched to the sines' spread: height RMS 1.08 (sines 1.09), slope RMS 3.1 (3.3).
fn whiteChopOctave(xy: vec2<f32>, t: f32, f: f32, ang: f32, drift: vec2<f32>, w: f32) -> vec3<f32> {
    let c = cos(ang); let s = sin(ang);
    let q = vec2<f32>(c * xy.x - s * xy.y, s * xy.x + c * xy.y) * f + drift * f * t;
    let g = waterNoiseGrad(q);
    return w * vec3<f32>(waterNoise(q) - 0.5, f * (g.x * c + g.y * s), f * (g.y * c - g.x * s));
}
fn whiteChop(xy: vec2<f32>, t: f32) -> vec3<f32> {
    return 3.9 * (whiteChopOctave(xy, t, 0.66, 0.37, vec2<f32>(2.2, 0.9), 1.0)
        + whiteChopOctave(xy, t + 37.0, 1.17, 1.91, vec2<f32>(-0.7, 1.7), 0.7)
        + whiteChopOctave(xy, t + 71.0, 2.27, 4.13, vec2<f32>(1.1, -1.2), 0.45));
}
fn wrapC(a: i32) -> i32 { let n = i32(W.N); return select(select(a, a - n, a >= n), a + n, a < 0); }
fn ci(i: i32, j: i32) -> u32 { return u32(wrapC(j)) * W.N + u32(wrapC(i)); }
// How much a cell's water is a surface of its own, 0..1, by its depth: none at the solver's hmin, all from a few
// centimetres. The surface is drawn as a continuous function of the solved state. A wet/dry switch at hmin moved a
// waterline vertex 10-40 cm in one frame (to the next cells' level, or under the bed) wherever the thin water at a
// shore crossed hmin, which it does every few frames: a flicker along the waterline (owner n2-n6, 2026-12-18;
// tools/perf/whitewater/burst.mjs SIMREAD: ~100 such jumps a frame within 1.5 m of the baked shore).
const OWN_WATER_M: f32 = 0.06;
fn ownShare(h: f32) -> f32 { return smoothstep(W.hmin, OWN_WATER_M, h); }
// The water's level about a cell: its 3 x 3 cells' levels, each by its own share; with none of them water, out of
// sight (hidden: under the bed and the baked water both), reached continuously as the last share goes. x the level,
// y the largest share there.
fn levelAbout(i: i32, j: i32, hidden: f32) -> vec2<f32> {
    var sum = 0.0; var weight = 0.0; var most = 0.0;
    for (var v = -1; v <= 1; v++) { for (var u = -1; u <= 1; u++) {
        let q = ci(i + u, j + v);
        let h = S[q].x;
        let w = ownShare(h);
        sum += w * (ST[q * 2u].x + h); weight += w; most = max(most, w);
    } }
    let none = 0.05;
    return vec2<f32>((sum + none * hidden) / (weight + none), most);
}
// A neighbour's level for the slope: its own water's, mixed toward this cell's level (eta) as its share goes (two reads,
// continuous in the state as the levels are).
fn etaBeside(i: i32, j: i32, eta: f32) -> f32 {
    let id = ci(i, j);
    let h = S[id].x;
    return mix(eta, ST[id * 2u].x + h, ownShare(h));
}
// Drawn weight of a cell: the blocks' weights, bilinear between block centres.
fn drawnAt(i: i32, j: i32) -> f32 {
    let B = f32(W.blockCells);
    let gx = (f32(i) + 0.5) / B - 0.5; let gy = (f32(j) + 0.5) / B - 0.5;
    let x0 = floor(gx); let y0 = floor(gy); let fx = gx - x0; let fy = gy - y0;
    let G = i32(W.gridBlocks);
    let a = i32(x0); let b = i32(y0);
    let ax = select(select(a, a - G, a >= G), a + G, a < 0); let ax1 = select(ax + 1, 0, ax + 1 >= G);
    let by = select(select(b, b - G, b >= G), b + G, b < 0); let by1 = select(by + 1, 0, by + 1 >= G);
    return mix(mix(GRID[by * G + ax].y, GRID[by * G + ax1].y, fx), mix(GRID[by1 * G + ax].y, GRID[by1 * G + ax1].y, fx), fy);
}

@vertex
fn main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> WhiteVOut {
    let blk = BLOCKS[ii];
    let n = ${WHITE_GRID}u;
    let lx = i32(vi % n); let ly = i32(vi / n);
    let i = blk.z * i32(W.blockCells) + lx; let j = blk.w * i32(W.blockCells) + ly;
    let xy = (vec2<f32>(vec2<i32>(blk.x * i32(W.blockCells) + lx, blk.y * i32(W.blockCells) + ly)) + 0.5) * W.dx;
    let id = ci(i, j);
    let s = S[id];
    let st = ST[id * 2u]; let baked = ST[id * 2u + 1u];
    let bed = st.x; let h = s.x; let dx = W.dx;

    // A cell without water of its own takes the level of the water about it (the terrain's depth then draws the
    // shoreline where that level meets the ground), or stays out of sight: continuously (levelAbout).
    // Out of sight is under the bed and the water: a rock standing in the current is the solver's bed there, and 0.4 m
    // under its top a dry cell's vertex stood over the water, a facet of the surface sticking out of the stone, seen
    // from below, black (owner 2026-12-18).
    let about = levelAbout(i, j, min(bed, baked.x) - 0.4);
    let own = ownShare(h);
    let eta = mix(about.x, bed + h, own);
    let eL = etaBeside(i - 1, j, eta); let eR = etaBeside(i + 1, j, eta);
    let eD = etaBeside(i, j - 1, eta); let eU = etaBeside(i, j + 1, eta);
    // The pattern's velocity, averaged over a few cells for the same reason.
    let sE = S[ci(i + 2, j)]; let sW = S[ci(i - 2, j)]; let sN = S[ci(i, j + 2)]; let sS = S[ci(i, j - 2)];
    let uc = 0.2 * (s.y + sE.y + sW.y + sN.y + sS.y); let vc = 0.2 * (s.z + sE.z + sW.z + sN.z + sS.z);
    // How fast neighbouring water parts (eddies, the wake behind a rock): the
    // carried foam pattern shears by this over its cycle (whitewaterLook.wgsl.js).
    let dU = vec4<f32>(sE.y - sW.y, sN.y - sS.y, sE.z - sW.z, sN.z - sS.z) / (4.0 * dx);
    let k = K[id];
    // Water the bake holds (inside its shoreline) that the solver has lost (a shallow stream drains in it):
    // the baked surface, or the stream was drawn in pieces, bare bed between (owner 2026-12-16). As far as no
    // water is about the cell, and as far inside the baked shoreline as it is, continuously (a switch on the
    // cell's wet state jumped its vertex between the solver's level and the baked one, 0.15-0.3 m apart on rapids).
    let lost = (1.0 - about.y) * smoothstep(0.0, 0.5, st.w);
    let draw = drawnAt(i, j) * (1.0 - lost);

    // Chop on the surface where the water is turbulent (Whitewater's vsWater).
    let camD = distance(xy, W.cameraXY);
    let amp = W.waveAmp * k * smoothstep(0.08, 0.45, k) * smoothstep(0.0, 0.35, h) * draw * (1.0 - smoothstep(0.6 * W.nearFadeM.x, W.nearFadeM.x, camD));
    let cw = whiteChop(xy, W.time);
    let chop = amp * cw.x;
    let gx = (eR - eL) / (2.0 * dx) + amp * cw.y;
    let gy = (eU - eD) / (2.0 * dx) + amp * cw.z;

    let dir = whiteFrameDir(xy);
    let height = mix(baked.x, eta + chop, draw);
    let foam0 = bakedFoam(baked.w);
    let foamBaked = whiteBakedFoam(foam0, xy);
    let wp = U.origin + dir * (U.R + height);
    var o: WhiteVOut;
    o.pos = nearWaterRasterPosition(wp);
    o.wp = wp;
    o.xy = xy;
    o.normal = normalize(dir - (W.e1 * gx + W.e2 * gy) * draw);
    // The solver's foam comes from the Froude number, the far tier's from the fall: on a wide deep
    // reach that fell fast the far tier was white and this one calm, four times less foam on the same
    // spot, with block edges between them (owner 2026-11-05, green star). So the far tier's is a floor.
    o.flow = vec4<f32>(mix(baked.yz, vec2<f32>(uc, vc), draw), mix(foamBaked, max(s.w, foamBaked * W.simFoamFloor), draw), mix(foam0 * 0.6, max(k, foam0 * 0.6), draw));
    // Use the continuous shoreline distance for both tiers. Turning each
    // simulated cell into +/-16 here makes its wet/dry grid visible as a
    // staircase; dry cells still fade by depth and stay beneath the terrain.
    // The free solver may flood beyond the baked shoreline; keep its own
    // wet/dry boundary in that mode.
    let shore = select(mix(st.w, mix(-16.0, 16.0, own), draw), st.w, (W.flags & ${WHITE_FLAG_WALLS}u) != 0u);
    o.wet = vec3<f32>(h, shore, draw);
    o.shear = length(dU) * draw;
    o.foamBaked = foamBaked;
    return o;
}
`;
}

export function buildWhitewaterFragmentShader() {
    return commonWgsl() + VOUT + shadeWgsl() + whitewaterLookWgsl() + /* wgsl */`
@group(2) @binding(4) var<storage, read> S: array<vec4<f32>>;
fn whiteCellAt(i: i32, j: i32) -> u32 {
    let n = i32(W.N);
    return u32(((j % n) + n) % n) * W.N + u32(((i % n) + n) % n);
}
// The solver's foam at a point of the frame (m), bilinear between its cells at the pixel. Through the mesh it came per
// vertex, one a cell (0.5 m), and linear over each triangle: blurred, its edges stepped in diamonds (owner 2026-12-18:
// "pixellated"). (Catmull-Rom here, as the solver carries it, cost 0.8 ms over 475k pixels; bilinear a quarter of
// the reads.)
// Catmull-Rom over 4 x 4 cells, held within its middle four (no ringing round a plume). Bilinear, the foam's
// contours (the look thresholds them steeply) were the 0.5 m cells' diamonds and steps: the owner's "blurred
// pixellated" foam (2026-12-21).
fn whiteCatmull(f: f32) -> vec4<f32> {
    let f2 = f * f; let f3 = f2 * f;
    return vec4<f32>(-0.5 * f3 + f2 - 0.5 * f, 1.5 * f3 - 2.5 * f2 + 1.0, -1.5 * f3 + 2.0 * f2 + 0.5 * f, 0.5 * f3 - 0.5 * f2);
}
fn whiteFoamAt(xy: vec2<f32>) -> f32 {
    let g = xy / W.dx - 0.5;
    let x0 = floor(g.x); let y0 = floor(g.y); let f = g - vec2<f32>(x0, y0);
    let i0 = i32(x0); let j0 = i32(y0);
    let wx = whiteCatmull(f.x); let wy = whiteCatmull(f.y);
    var sum = 0.0;
    var lo = 1.0e9; var hi = -1.0e9;
    for (var j = 0; j < 4; j++) {
        var row = 0.0;
        for (var i = 0; i < 4; i++) {
            let v = S[whiteCellAt(i0 - 1 + i, j0 - 1 + j)].w;
            row += v * wx[i];
            if ((i == 1 || i == 2) && (j == 1 || j == 2)) { lo = min(lo, v); hi = max(hi, v); }
        }
        sum += row * wy[j];
    }
    return clamp(sum, lo, hi);
}
@fragment
fn main(in: WhiteVOut) -> @location(0) vec4<f32> {
    if (nearWaterBehind(in.wp, in.pos.xy) <= 0.0) { return vec4<f32>(0.0); }
    if (in.wet.y < -${KEEP_M.toFixed(2)}) { return vec4<f32>(0.0); }
    if (waterParams.debugMode == 6u) { return vec4<f32>(WATER_OWNER_ON, 0.0, WATER_OWNER_ON, 0.0); }
    if (waterParams.debugMode == 7u) { return vec4<f32>(0.0, 0.0, WATER_OWNER_ON, 0.0); }
    if (waterParams.debugMode >= 11u && waterParams.debugMode <= 15u) {
        return whiteDebug(waterParams.debugMode, in.flow.xy, in.flow.z, in.flow.w, max(in.wet.x, 0.02), vec3<f32>(1.0, 0.2, 0.85));
    }
    let dir = normalize(in.wp - U.origin);
    let N = normalize(in.normal);
    // A fall's face: the falling water is its curtain's (fallCurtain.wgsl.js), not this surface's. From ~46 degrees:
    // the solver smooths a step over a few cells into a 45-60 degree face, which drew the reach's foam pattern over
    // the whole fall as a blotched sheet, and blue slivers beside the curtain (owner 2026-12-21). No river runs that
    // steep; water that does is falling.
    if (1.0 - abs(dot(N, dir)) > 0.3) { return vec4<f32>(0.0); }
    // The solver's foam at the pixel where it draws, the middle tier's toward its edge; shallow water at the edges
    // carries little foam.
    let draw = saturate(in.wet.z);
    var foamHere = in.flow.z;
    if (draw > 0.001) { foamHere = mix(in.foamBaked, whiteFoamAt(in.xy), draw); }
    nearWaterFoamResolved = draw;
    let foam = foamHere * smoothstep(0.03, 0.4, in.wet.x);
    nearWaterShear = in.shear;
    let c = nearWaterCompose(in.wp, dir, whiteSurface(in.wp, N, in.xy, in.flow.xy, foam, in.flow.w, in.pos.xy), in.pos.xy, N);
    if (c.a <= 0.0) { return vec4<f32>(0.0); }
    // Thin water fades by its own depth, as Whitewater's does: the solver's bed
    // is not the rendered ground to the centimetre, and without this the surface
    // ended on a hard, stepped line along the banks. Only there: inside the baked
    // shoreline a shallow stream faded whole and was drawn in pieces.
    return c * mix(1.0, smoothstep(0.0, 0.14, in.wet.x), in.wet.z * (1.0 - smoothstep(0.5, 1.5, in.wet.y)));
}
`;
}
