// Forest draws: mesh LODs (indexed, from the archetype buffers) and octahedral impostors (two triangles a tree,
// hemi-octahedral atlas of N x N views baked from the meshes: ForestImpostors.js). The same entry points draw the
// shadow cascades with the light's frame. A draw reads its list base and mesh box from its 256-byte slot
// (dynamic offset), the tree from the frame's packed list (forestPlace.wgsl.js).
import { TREE_SHADE_WGSL, TREE_VERTEX_WGSL, TREE_WIND_WGSL } from './forestShading.wgsl.js';
import { FOREST_COMMON_WGSL } from './forestPlace.wgsl.js';
import { buildForestShadowWGSL } from './forestShadow.wgsl.js';

export const DRAW_FRAME_FLOATS = 48;
/** Holes in the foliage's shadows: cells of about 15 cm (at least a texel), counted in tiles of HOLE_TILE cells. */
export const HOLE_METRES = 0.15;
export const HOLE_TILE = 256;
export const IMPOSTOR_GRID = 8;
export const IMPOSTOR_FRAME_PX = 64;
export const IMPOSTOR_MIPS = 5;

export const IMPOSTOR_OCT_WGSL = /* wgsl */`
const IMPOSTOR_N: f32 = ${IMPOSTOR_GRID}.0;
// Upper hemisphere <-> square (hemi-octahedral).
fn hemiOctEncode(d: vec3<f32>) -> vec2<f32> {
    let p = d / (abs(d.x) + abs(d.y) + abs(d.z));
    return vec2<f32>(p.x + p.z, p.x - p.z);
}
fn hemiOctDecode(e: vec2<f32>) -> vec3<f32> {
    let x = (e.x + e.y) * 0.5; let z = (e.x - e.y) * 0.5;
    return normalize(vec3<f32>(x, max(1.0 - abs(x) - abs(z), 0.0), z));
}
fn impostorFrameDir(cell: vec2<f32>) -> vec3<f32> { return hemiOctDecode(cell / (IMPOSTOR_N - 1.0) * 2.0 - 1.0); }
struct FrameBasis { x: vec3<f32>, y: vec3<f32>, z: vec3<f32> };
fn impostorBasis(z: vec3<f32>) -> FrameBasis {
    var x = cross(vec3<f32>(0.0, 1.0, 0.0), z);
    if (length(x) < 1e-4) { x = vec3<f32>(1.0, 0.0, 0.0); }
    x = normalize(x);
    return FrameBasis(x, cross(z, x), z);
}
fn octEncodeNormal(n: vec3<f32>) -> vec2<f32> {
    var p = n.xz / (abs(n.x) + abs(n.y) + abs(n.z));
    if (n.y < 0.0) { p = (1.0 - abs(p.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), p >= vec2<f32>(0.0)); }
    return p * 0.5 + 0.5;
}
fn octDecodeNormal(e: vec2<f32>) -> vec3<f32> {
    let f = e * 2.0 - 1.0;
    var n = vec3<f32>(f.x, 1.0 - abs(f.x) - abs(f.y), f.y);
    let t = saturate(-n.y);
    n.x += select(t, -t, n.x >= 0.0);
    n.z += select(t, -t, n.z >= 0.0);
    return normalize(n);
}
`;

export function buildForestDrawWGSL() {
    return /* wgsl */`
const IMP_FRAME_PX: f32 = ${IMPOSTOR_FRAME_PX}.0;
${TREE_VERTEX_WGSL}
${TREE_WIND_WGSL}
${TREE_SHADE_WGSL}
${IMPOSTOR_OCT_WGSL}
${FOREST_COMMON_WGSL}
struct DrawFrame {
    clip: mat4x4<f32>,
    camPlanet: vec4<f32>,   // the camera from the planet's centre, radius
    sunDir: vec4<f32>, sun: vec4<f32>, ambient: vec4<f32>,
    wind: vec4<f32>,        // world way (xyz), strength
    view: vec4<f32>,        // ortho: (direction toward the light, 1); perspective: (0, 0, 0, 0)
    misc: vec4<f32>,        // time, shadowed (1: sample the cascades), impostor alpha threshold, radians a pixel spans (ortho: metres a texel)
    grid: vec4<f32>,        // ortho: the texels' place on the world (column, row offsets, in tiles of 256 holes), viewport x, texels a hole
};
struct DrawInfo { head: vec4<u32>, boxMin: vec4<f32>, boxSize: vec4<f32>, sphere: vec4<f32> };
@group(0) @binding(0) var<uniform> frame: DrawFrame;
@group(0) @binding(1) var<storage, read> trees: array<Tree>;
@group(0) @binding(2) var<storage, read> lists: array<u32>;
${buildForestShadowWGSL({ frame: [0, 3], map: [0, 4], sampler: [0, 5] })}
@group(0) @binding(6) var impostorColor: texture_2d_array<f32>;
@group(0) @binding(7) var impostorShape: texture_2d_array<f32>;
@group(0) @binding(8) var linearSampler: sampler;
@group(1) @binding(0) var<uniform> draw: DrawInfo;

struct TreeFrame { ax: vec3<f32>, up: vec3<f32>, az: vec3<f32> };
fn treeFrame(t: Tree) -> TreeFrame {
    let up = normalize(frame.camPlanet.xyz + t.p.xyz);
    let pole = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(up.y) > 0.9);
    let east = normalize(cross(pole, up)); let north = cross(up, east);
    let c = cos(t.q.x); let s = sin(t.q.x);
    return TreeFrame(east * c + north * s, up, north * c - east * s);
}
struct Air { through: vec3<f32>, scattered: vec3<f32> };
fn treeAir(t: Tree) -> Air {
    let a = unpack2x16float(t.r.z); let b = unpack2x16float(t.r.w); let c = unpack2x16float(t.s.x);
    return Air(vec3<f32>(a, b.x), vec3<f32>(b.y, c));
}
fn treeLightIn(t: Tree, heightShare: f32) -> TreeLightIn {
    let l = unpack4x8unorm(t.r.y);
    var L: TreeLightIn;
    L.sunDir = frame.sunDir.xyz; L.sun = frame.sun.rgb; L.ambient = frame.ambient.rgb;
    L.up = normalize(frame.camPlanet.xyz + t.p.xyz);
    L.land = l.xy;
    // The stand's canopy takes sky from the lower crown, not from the top.
    L.canopySky = mix(l.z, 1.0, smoothstep(0.35, 1.0, heightShare));
    return L;
}

// ------------------------------------------------------------------------------------------------ meshes
struct MeshOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) rel: vec3<f32>, @location(1) n: vec3<f32>, @location(2) color: vec4<f32>, @location(3) params: vec4<f32>,
    @location(4) uv: vec2<f32>, @location(5) @interpolate(flat) tree: u32, @location(6) height: vec2<f32>,
};
fn meshPlace(v: TreeVertexIn, instance: u32) -> MeshOut {
    let index = lists[draw.head.x + instance];
    let t = trees[index];
    let F = treeFrame(t);
    var local = draw.boxMin.xyz + v.position.xyz * draw.boxSize.xyz;
    let w = vec4<f32>(dot(frame.wind.xyz, F.ax), dot(frame.wind.xyz, F.az), 0.0, frame.wind.w);
    local += treeWind(local, v.normal.xyz, draw.boxSize.w, v.params.y, treeFlutterOf(v.params), v.position.w, w, frame.misc.x, t.q.w, unpack4x8unorm(t.r.y).w);
    let s = t.p.w; let width = t.q.y;
    let rel = t.p.xyz + (F.ax * (local.x * width) + F.up * local.y + F.az * (local.z * width)) * s;
    var o: MeshOut;
    o.clip = frame.clip * vec4<f32>(rel, 1.0);
    o.rel = rel;
    o.n = F.ax * v.normal.x + F.up * v.normal.y + F.az * v.normal.z;
    o.color = v.color; o.params = v.params; o.uv = vec2<f32>(v.uv.x, v.uv.y * 64.0); o.tree = index;
    o.height = vec2<f32>(local.y * s, saturate(local.y / max(draw.boxSize.w, 1.0)));
    return o;
}
@vertex fn meshVS(v: TreeVertexIn, @builtin(instance_index) instance: u32) -> MeshOut { return meshPlace(v, instance); }
// Shadow casters: the position alone (no varyings to carry). Bark draws with no fragment shader; foliage with its holes.
@vertex fn meshDepthVS(v: TreeVertexIn, @builtin(instance_index) instance: u32) -> @builtin(position) vec4<f32> {
    let index = lists[draw.head.x + instance];
    let t = trees[index];
    let F = treeFrame(t);
    var local = draw.boxMin.xyz + v.position.xyz * draw.boxSize.xyz;
    let w = vec4<f32>(dot(frame.wind.xyz, F.ax), dot(frame.wind.xyz, F.az), 0.0, frame.wind.w);
    local += treeWind(local, v.normal.xyz, draw.boxSize.w, v.params.y, treeFlutterOf(v.params), v.position.w, w, frame.misc.x, t.q.w, unpack4x8unorm(t.r.y).w);
    let rel = t.p.xyz + (F.ax * (local.x * t.q.y) + F.up * local.y + F.az * (local.z * t.q.y)) * t.p.w;
    return frame.clip * vec4<f32>(rel, 1.0);
}
@fragment fn foliageShadowFS(@builtin(position) p: vec4<f32>) {
    if (shadowHole(p.xy, 0.66)) { discard; }
}
// Light through the crowns: foliage leaves holes in the shadow map, in cells about 15 cm across (at least a texel) in
// the light's plane, the same for every crown, so the sun comes through all the layers a ray crosses; trunks and
// branches cast whole. The cells are counted from the world (frame.grid: ForestPass._cascades), not from the map:
// the map moves with the camera by whole texels, and cells counted from its corner were dealt anew every few
// centimetres the camera walked (and every frame while the sun turned).
fn shadowHole(p: vec2<f32>, keep: f32) -> bool {
    let size = u32(frame.grid.w);
    let texel = (vec2<u32>(p - vec2<f32>(frame.grid.z, 0.0)) + vec2<u32>(frame.grid.xy)) % vec2<u32>(size * ${HOLE_TILE}u);
    let cell = texel / size;
    var h = (cell.x * 0x8da6b343u) ^ (cell.y * 0xd8163841u);
    h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
    return f32(h >> 8u) / 16777216.0 > keep;
}
fn dither(p: vec2<f32>) -> f32 { return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715)))); }
// Of a tree between two LODs (lodF's fraction), the lower LOD's draw keeps the pixels at or over the fraction, the
// higher's the rest: the two make one tree.
fn lodKeep(t: Tree, lod: u32, p: vec2<f32>) -> bool {
    let lodF = bitcast<f32>(t.s.z);
    let f = fract(lodF);
    if (f <= 0.0) { return true; }
    let d = dither(p);
    if (lod == u32(floor(lodF))) { return d >= f; }
    return d < f;
}
// The three parts of a tree mesh (treeMesh.js pack), each its own pipeline: bark (its patterns and relief), leaves and
// fronds (their faces), needles (cut to their needles: the only part that discards, so the others keep early depth
// testing). Each entry point holds only its own part's code, so the leaves do not carry the bark's registers.
fn treeFinish(i: MeshOut, t: Tree, albedo: vec3<f32>, n: vec3<f32>, kind: u32, ao: f32, thin: f32) -> vec4<f32> {
    let shadow = select(1.0, nearShadowAt(i.rel), frame.misc.y > 0.5);
    let c = treeLight(albedo, n, kind, ao, thin, -normalize(i.rel), shadow, treeLightIn(t, i.height.y));
    let a = treeAir(t);
    return vec4<f32>(c * a.through + a.scattered, 1.0);
}
@fragment fn barkFS(i: MeshOut) -> @location(0) vec4<f32> {
    let t = trees[i.tree];
    let dp1 = dpdx(i.rel); let dp2 = dpdy(i.rel); let duv1 = dpdx(i.uv); let duv2 = dpdy(i.uv);
    let b = treeBarkSurface(barkStyleOf(i.params), pow(i.color.rgb, vec3<f32>(2.2)), i.uv, i.height.x, barkRadiusOf(i.params) * t.p.w, treePixelSize(dp1, dp2));
    let n = treeBarkNormal(normalize(i.n), dp1, dp2, duv1, duv2, b.slope);
    return treeFinish(i, t, b.albedo, n, 0u, i.color.a * b.cavity, 0.0);
}
@fragment fn leafFS(i: MeshOut) -> @location(0) vec4<f32> {
    let t = trees[i.tree];
    let dp1 = dpdx(i.rel); let dp2 = dpdy(i.rel); let duv1 = dpdx(i.uv); let duv2 = dpdy(i.uv);
    let kind = u32(round(i.params.x * 3.0));
    var albedo = pow(i.color.rgb, vec3<f32>(2.2));
    var n = normalize(i.n);
    if (kind == 1u) {
        let lf = treeLeaf(albedo, i.uv.x - 0.5, i.uv.y, 1.0 / max(max(abs(duv1.y), abs(duv2.y)), 1e-4));
        albedo = lf.albedo;
        n = treeBarkNormal(n, dp1, dp2, duv1, duv2, lf.slope);
    }
    return treeFinish(i, t, albedo, n, kind, i.color.a, i.params.w);
}
// (A depth pre-pass for the needles, cut first then shaded once at equal depth, measured 1.5 ms slower on the floor:
// rasterizing their geometry twice cost more than the overdraw it saved.)
@fragment fn needleFS(i: MeshOut) -> @location(0) vec4<f32> {
    let t = trees[i.tree];
    let nf = treeNeedleFace(pow(i.color.rgb, vec3<f32>(2.2)), i.uv, treePixelSize(dpdx(i.rel), dpdy(i.rel)), i.params.w > 0.375);
    if (nf.alpha < 0.5) { discard; }
    return treeFinish(i, t, nf.albedo, normalize(i.n), 2u, i.color.a, i.params.w);
}

// ---------------------------------------------------------------------------------------------- impostors
struct ImpOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) rel: vec3<f32>, @location(1) @interpolate(flat) tree: u32, @location(2) @interpolate(flat) mip: f32,
};
fn impostorCentre(t: Tree, F: TreeFrame) -> vec3<f32> { return t.p.xyz + F.up * (draw.sphere.y * t.p.w); }
@vertex fn impostorVS(@builtin(vertex_index) vi: u32, @builtin(instance_index) instance: u32) -> ImpOut {
    let index = lists[draw.head.x + instance];
    let t = trees[index];
    let F = treeFrame(t);
    let centre = impostorCentre(t, F);
    let radius = draw.sphere.z * t.p.w * max(t.q.y, 1.0);
    let toCam = select(normalize(-centre), frame.view.xyz, frame.view.w > 0.5);
    let bx = normalize(cross(F.up, toCam) + vec3<f32>(1e-6, 0.0, 0.0));
    let by = cross(toCam, bx);
    let corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0));
    let c = corners[vi];
    var o: ImpOut;
    o.rel = centre + (bx * c.x + by * c.y) * radius;
    o.clip = frame.clip * vec4<f32>(o.rel, 1.0);
    o.tree = index;
    // The atlas's level: frame texels over the tree's pixels on screen (or in the shadow map's texels).
    let pixels = 2.0 * radius / max(select(length(centre) * frame.misc.w, frame.misc.w, frame.view.w > 0.5), 1e-5);
    o.mip = clamp(log2(${IMPOSTOR_FRAME_PX}.0 / max(pixels, 1.0)), 0.0, ${IMPOSTOR_MIPS - 1}.0);
    return o;
}
struct ImpSample { color: vec4<f32>, shape: vec4<f32>, depthLocal: vec3<f32> };
fn impostorSample(cell: vec2<f32>, pl: vec3<f32>, R: f32, layer: i32, mip: f32) -> ImpSample {
    let B = impostorBasis(impostorFrameDir(cell));
    let uv = vec2<f32>(dot(pl, B.x), -dot(pl, B.y)) / R * 0.5 + 0.5;
    let at = (cell + clamp(uv, vec2<f32>(0.002), vec2<f32>(0.998))) / IMPOSTOR_N;
    let inside = select(0.0, 1.0, all(uv > vec2<f32>(0.0)) && all(uv < vec2<f32>(1.0)));
    let color = textureSampleLevel(impostorColor, linearSampler, at, layer, mip) * inside;
    let shape = textureSampleLevel(impostorShape, linearSampler, at, layer, mip) * inside;
    return ImpSample(color, shape, B.x * dot(pl, B.x) + B.y * dot(pl, B.y));
}
struct ImpResult { color: vec4<f32>, n: vec3<f32>, ao: f32, depth: f32, rel: vec3<f32> };
fn impostorResolve(i: ImpOut) -> ImpResult {
    let t = trees[i.tree];
    let F = treeFrame(t);
    let centre = impostorCentre(t, F);
    let s = t.p.w; let width = max(t.q.y, 0.2);
    let toCam = select(normalize(-i.rel), frame.view.xyz, frame.view.w > 0.5);
    // The view and the pixel in the archetype's frame.
    var d = vec3<f32>(dot(toCam, F.ax), dot(toCam, F.up), dot(toCam, F.az));
    d.y = max(d.y, 0.0);
    d = normalize(d + vec3<f32>(0.0, 1e-4, 0.0));
    let q = i.rel - centre;
    let pl = vec3<f32>(dot(q, F.ax) / width, dot(q, F.up), dot(q, F.az) / width) / s;
    let R = draw.sphere.z;
    let layer = i32(draw.head.z);
    let g = (hemiOctEncode(d) * 0.5 + 0.5) * (IMPOSTOR_N - 1.0);
    var r: ImpResult;
    // Most of a billboard is empty: one sample of the nearest view, a level coarser, rejects it before the blend.
    let near = impostorSample(clamp(round(g), vec2<f32>(0.0), vec2<f32>(IMPOSTOR_N - 1.0)), pl, R, layer, i.mip + 1.0);
    if (near.color.a < 0.04) { r.color = vec4<f32>(0.0); return r; }
    let c0 = clamp(floor(g), vec2<f32>(0.0), vec2<f32>(IMPOSTOR_N - 2.0));
    let f = g - c0;
    var cells: array<vec2<f32>, 3>; var w: vec3<f32>;
    if (f.x + f.y < 1.0) { cells = array<vec2<f32>, 3>(c0, c0 + vec2<f32>(1.0, 0.0), c0 + vec2<f32>(0.0, 1.0)); w = vec3<f32>(1.0 - f.x - f.y, f.x, f.y); }
    else { cells = array<vec2<f32>, 3>(c0 + vec2<f32>(1.0, 1.0), c0 + vec2<f32>(0.0, 1.0), c0 + vec2<f32>(1.0, 0.0)); w = vec3<f32>(f.x + f.y - 1.0, 1.0 - f.x, 1.0 - f.y); }
    var color = vec4<f32>(0.0); var shape = vec4<f32>(0.0);
    var best = 0; var bestW = -1.0;
    var samples: array<ImpSample, 3>;
    for (var k = 0; k < 3; k++) {
        samples[k] = impostorSample(cells[k], pl, R, layer, i.mip);
        color += samples[k].color * w[k];
        shape += samples[k].shape * w[k];
        if (w[k] * samples[k].color.a > bestW) { bestW = w[k] * samples[k].color.a; best = k; }
    }
    r.color = color;
    let a = max(color.a, 1e-4);
    let nl = octDecodeNormal(shape.xy / a);
    r.n = normalize(F.ax * nl.x + F.up * nl.y + F.az * nl.z);
    r.ao = shape.w / a;
    // Depth: the best frame's depth along its view, back into the world.
    let bs = samples[best];
    let dz = (0.5 - bs.shape.z / max(bs.color.a, 1e-4)) * 2.0 * R;
    let frameDir = impostorBasis(impostorFrameDir(cells[best])).z;
    let pLocal = bs.depthLocal + frameDir * dz;
    r.rel = centre + (F.ax * (pLocal.x * width) + F.up * pLocal.y + F.az * (pLocal.z * width)) * s;
    let clip = frame.clip * vec4<f32>(r.rel, 1.0);
    r.depth = clamp(clip.z / clip.w, 0.0, 1.0);
    return r;
}
// The camera's impostors keep the billboard's depth (no frag_depth: the depth test runs before the shader, so hidden
// impostors cost nothing); the shadow pass writes the reconstructed depth.
@fragment fn impostorFS(i: ImpOut) -> @location(0) vec4<f32> {
    let t = trees[i.tree];

    let r = impostorResolve(i);
    if (r.color.a * (1.0 + IMPOSTOR_MIP_SCALE * i.mip) < frame.misc.z) { discard; }
    let albedo = (r.color.rgb / r.color.a) * (r.color.rgb / r.color.a) * IMPOSTOR_ALBEDO;
    let thin = 0.6 * saturate((albedo.g - albedo.r) * 12.0);
    // Impostors stand past the near cascade: one tap of the shadows does, at the billboard's point moved toward the sun by
    // the crown's radius: out of its own crown's shadow (at the billboard's plane, through the crown's middle, impostors
    // read their own shadow, banded where the plane cut the shadow map's depths), and still in its neighbours'. (At the
    // reconstructed surface the point jumped as the view crossed from one baked frame to the next: patches of a crown
    // flipped between lit and shaded as the camera moved.)
    // The crown's own shade, as the meshes take it from the shadow map: its side away from the sun, by the baked normal.
    let crownR = draw.sphere.z * t.p.w * 0.6;
    let selfShade = mix(IMPOSTOR_SELF_SHADE, 1.0, smoothstep(-0.2, 0.45, dot(r.n, frame.sunDir.xyz)));
    let shadow = select(1.0, forestShadowFast(i.rel + frame.sunDir.xyz * crownR) * selfShade, frame.misc.y > 0.5);
    let c = treeLight(albedo, r.n, 1u, r.ao, thin, toEyeOf(i.rel), shadow, treeLightIn(t, 0.7));
    let a = treeAir(t);
    return vec4<f32>(c * a.through + a.scattered, 1.0);
}
fn toEyeOf(rel: vec3<f32>) -> vec3<f32> { return -normalize(rel); }
// The camera's cut, fixed (a cut by chance reshuffled its texels whenever the view turned: impostors boiled as the camera
// moved). Coarser levels average a crown's leaves with the gaps between them, so its coverage is scaled up with the level
// (coverage-preserving alpha test, after Golus): a tree hides about as much at every distance as the mesh before it.
const IMPOSTOR_MIP_SCALE: f32 = 0.3;
// How much sun reaches a crown's side away from it (its own shadow; matched to the meshes with treeLods.mjs).
const IMPOSTOR_SELF_SHADE: f32 = 0.45;
// The LOD1 mesh they are baked from against the LOD2 mesh they take over from: finer, it bakes a lighter crown.
const IMPOSTOR_ALBEDO: f32 = 0.8;
@fragment fn impostorShadowFS(i: ImpOut) -> @builtin(frag_depth) f32 {
    let r = impostorResolve(i);
    // A crown's thin parts let the sun through: a stricter cut than the camera's, and the same holes as the meshes.
    if (r.color.a < max(frame.misc.z, 0.62) || shadowHole(i.clip.xy, 0.72)) { discard; }
    return r.depth;
}
`;
}
