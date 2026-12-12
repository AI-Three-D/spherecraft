// The lab's terrain draw. Vertex placement is production's: the same WGSL
// for the cube point, the height between texels and the LOD seam stitching
// (terrainChunkVertexShaderBuilder.js), and a main that follows
// terrainPass.wgsl.js step by step (camera-relative position, rotation-only
// view). Shading is the lab's own: plain lighting and inspection overlays.

import { CUBE_POINT_WGSL, SAMPLE_HEIGHT_WGSL, buildEdgeStitchWGSL } from '../core/renderer/terrain/shaders/webgpu/terrainChunkVertexShaderBuilder.js';

/** Byte size of the uniform block below. */
export const UNIFORM_BYTES = 272;
/** Bytes per tile instance (LabTile). */
export const TILE_BYTES = 32;

export const SHADE_MODES = Object.freeze(['Lit', 'Tile IDs', 'Faceted', 'Tile depth', 'Height']);
export const OVERLAY = Object.freeze({ wire: 1, tileEdges: 2, lattice: 4, rim: 8, region: 16 });

export function buildLabTerrainWGSL({ segments = 128 } = {}) {
    return /* wgsl */`
struct Uniforms {
    view: mat4x4<f32>,          // rotation only
    projection: mat4x4<f32>,
    camera: vec3<f32>,          // float32 part of the camera position
    planetRadius: f32,
    cameraLow: vec3<f32>,       // the rest
    heightScale: f32,
    planetOrigin: vec3<f32>,
    useAtlasMode: f32,
    sunDir: vec3<f32>,
    exposure: f32,
    hole: vec4<f32>,            // mask origin x, y (fine units), lattice spacing (fine units), fine units per face
    holeDims: vec4<u32>,        // mask width, height (lattice cells), active, face
    debug: vec4<u32>,           // shade mode, overlay bits, mark undersides, unused
    fog: vec4<f32>,             // density (1/m), max depth for colours, unused, unused
    sky: vec4<f32>,             // 1/P00, 1/P11 (view rays for the sky), unused, unused
}

struct LabTile {
    chunkLocation: vec2<f32>,
    chunkSizeUV: f32,
    face: u32,
    layer: u32,
    depth: u32,
    flags: u32,                 // 1 touches the hole, 2 is cut
    _pad: u32,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var heightTexture: texture_2d_array<f32>;
@group(0) @binding(2) var normalTexture: texture_2d_array<f32>;
@group(0) @binding(3) var tileTexture: texture_2d_array<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<storage, read> tiles: array<LabTile>;
@group(0) @binding(6) var<storage, read> edgeStitch: array<vec4<u32>>;
@group(0) @binding(7) var<storage, read> holeMask: array<u32>;

fn loadHeightTex(coord: vec2<i32>, layer: i32) -> f32 {
    return textureLoad(heightTexture, coord, layer, 0).r;
}

${CUBE_POINT_WGSL}
${SAMPLE_HEIGHT_WGSL}
${buildEdgeStitchWGSL(segments)}

struct VOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) up: vec3<f32>,
    @location(2) local: vec2<f32>,
    @location(3) faceUV: vec2<f32>,
    @location(4) height: f32,
    @location(5) @interpolate(flat) info: vec4<u32>,   // layer, depth, flags, face
}

@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> VOut {
    let chunk = tiles[instance];
    let face = i32(chunk.face);
    let layer = i32(chunk.layer);
    var uv = vec2<f32>(f32(vertex % ${segments + 1}u), f32(vertex / ${segments + 1}u)) / ${segments}.0;
    let gridUV = uv;
    let edge = any(uv == vec2<f32>(0.0)) || any(uv == vec2<f32>(1.0));
    if (edge) { uv = snapToStitchedVertex(uv, instance); }
    let heightMultiplier = max(uniforms.heightScale, 0.0001);
    var height = sampleHeightChunkLocal(uv, vec2<f32>(0.0), 1.0, layer);
    let faceUV = chunk.chunkLocation + uv * chunk.chunkSizeUV;
    let cubePoint = getCubePoint(face, faceUV);
    var sphereDir = normalize(cubePoint);
    var worldPosition = uniforms.planetOrigin + sphereDir * (uniforms.planetRadius + (height * heightMultiplier));
    if (edge) {
        let sewn = stitchEdgeVertex(uv, instance, face, chunk.chunkLocation, chunk.chunkSizeUV, heightMultiplier);
        if (sewn.applied) {
            height = sewn.height;
            worldPosition = sewn.worldPosition;
            sphereDir = normalize(worldPosition - uniforms.planetOrigin);
        }
    }
    let fromCamera = (worldPosition - uniforms.camera) - uniforms.cameraLow;
    let viewPos = vec4<f32>(mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz) * fromCamera, 1.0);
    var out: VOut;
    out.clip = uniforms.projection * viewPos;
    out.rel = fromCamera;
    out.up = sphereDir;
    out.local = gridUV;
    out.faceUV = faceUV;
    out.height = height * heightMultiplier;
    out.info = vec4<u32>(chunk.layer, chunk.depth, chunk.flags, chunk.face);
    return out;
}

// ── Shading ──────────────────────────────────────────────────────────

fn hemiOctDecode(e: vec2<f32>) -> vec3<f32> {
    let z = 1.0 - abs(e.x) - abs(e.y);
    return normalize(vec3<f32>(e, z));
}

fn buildSphericalTBN(sphereDir: vec3<f32>) -> mat3x3<f32> {
    let up = normalize(sphereDir);
    var reference = vec3<f32>(0.0, 1.0, 0.0);
    if (abs(dot(up, reference)) > 0.99) {
        reference = vec3<f32>(1.0, 0.0, 0.0);
    }
    let tangent = normalize(cross(up, reference));
    let bitangent = normalize(cross(up, tangent));
    return mat3x3<f32>(tangent, bitangent, up);
}

fn hash3(n: u32) -> vec3<f32> {
    var x = n * 747796405u + 2891336453u;
    x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
    x = (x >> 22u) ^ x;
    return vec3<f32>(f32(x & 255u), f32((x >> 8u) & 255u), f32((x >> 16u) & 255u)) / 255.0;
}

fn depthColor(depth: u32) -> vec3<f32> {
    let t = f32(depth % 7u) / 7.0;
    return 0.5 + 0.45 * cos(6.2831 * (vec3<f32>(t) + vec3<f32>(0.0, 0.33, 0.67)));
}

// Sky above the horizon; below it a dark "void", so a hole reads as empty.
fn skyColor(dir: vec3<f32>, up: vec3<f32>) -> vec3<f32> {
    let h = dot(dir, up);
    let sun = max(dot(dir, uniforms.sunDir), 0.0);
    let zenith = vec3<f32>(0.18, 0.36, 0.72);
    let horizon = vec3<f32>(0.62, 0.72, 0.84);
    var c = mix(horizon, zenith, pow(clamp(h, 0.0, 1.0), 0.45));
    c += vec3<f32>(1.0, 0.85, 0.6) * (pow(sun, 600.0) * 30.0 + pow(sun, 8.0) * 0.25);
    let below = mix(vec3<f32>(0.20, 0.17, 0.20), vec3<f32>(0.05, 0.03, 0.06), clamp(-h * 4.0, 0.0, 1.0));
    return select(c, below, h < 0.0);
}

fn tonemap(c: vec3<f32>) -> vec3<f32> {
    let x = c * uniforms.exposure;
    let mapped = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0));
    return pow(mapped, vec3<f32>(1.0 / 2.2));
}

fn inHole(cell: vec2<i32>) -> bool {
    if (cell.x < 0 || cell.y < 0 || cell.x >= i32(uniforms.holeDims.x) || cell.y >= i32(uniforms.holeDims.y)) {
        return false;
    }
    return holeMask[u32(cell.y) * uniforms.holeDims.x + u32(cell.x)] != 0u;
}

// Distance in pixels to the nearest line of a unit grid in coordinate g,
// given g's screen derivative (computed up front, in uniform control flow).
fn gridLine(g: vec2<f32>, fw: vec2<f32>) -> vec2<f32> {
    let f = fract(g);
    return min(f, 1.0 - f) / max(fw, vec2<f32>(1.0e-6));
}

fn surfaceNormal(v: VOut) -> vec3<f32> {
    let layer = i32(v.info.x);
    let size = vec2<f32>(textureDimensions(normalTexture));
    let uv = (clamp(v.local, vec2<f32>(0.0), vec2<f32>(1.0)) * (size - 1.0) + 0.5) / size;
    let s = textureSampleLevel(normalTexture, linearSampler, uv, layer, 0.0);
    var n = normalize(buildSphericalTBN(v.up) * hemiOctDecode(s.rg * 2.0 - 1.0));
    if (dot(n, v.up) < 0.0) {
        n = -n;
    }
    return n;
}

fn shade(v: VOut) -> vec3<f32> {
    // Every derivative first: later branches depend on per-tile values.
    let geometric = normalize(cross(dpdy(v.rel), dpdx(v.rel)));
    let g = v.local * ${segments}.0;
    let fwG = fwidth(g);
    let fwLocal = fwidth(v.local);
    let lc = (v.faceUV * uniforms.hole.w - uniforms.hole.xy) / uniforms.hole.z;
    let fwLc = fwidth(lc);

    let up = normalize(v.up);
    let mode = uniforms.debug.x;
    let overlay = uniforms.debug.y;
    var n = surfaceNormal(v);
    if (mode == 2u) {
        n = select(-geometric, geometric, dot(geometric, up) >= 0.0);
    }
    let layer = i32(v.info.x);
    let size = vec2<i32>(textureDimensions(tileTexture));
    let texel = clamp(vec2<i32>(v.local * vec2<f32>(size - vec2<i32>(1)) + 0.5), vec2<i32>(0), size - vec2<i32>(1));
    let tileId = u32(round(textureLoad(tileTexture, texel, layer, 0).r * 255.0));
    let slope = 1.0 - clamp(dot(n, up), 0.0, 1.0);

    var albedo = mix(vec3<f32>(0.20, 0.26, 0.12), vec3<f32>(0.36, 0.33, 0.29), smoothstep(0.12, 0.35, slope));
    albedo = mix(albedo, vec3<f32>(0.80, 0.82, 0.86), smoothstep(2600.0, 3000.0, v.height) * (1.0 - smoothstep(0.3, 0.5, slope)));
    albedo = mix(albedo, vec3<f32>(0.55, 0.50, 0.38), 1.0 - smoothstep(2.0, 6.0, v.height));
    if (mode == 1u) {
        albedo = 0.25 + 0.55 * hash3(tileId);
    } else if (mode == 3u) {
        albedo = depthColor(v.info.y) * 0.6;
    } else if (mode == 4u) {
        albedo = mix(vec3<f32>(0.05, 0.10, 0.30), vec3<f32>(0.95, 0.90, 0.80), clamp(v.height / 3500.0, 0.0, 1.0));
    }

    let sun = uniforms.sunDir;
    let diffuse = max(dot(n, sun), 0.0) * smoothstep(-0.05, 0.05, dot(up, sun));
    let sky = 0.5 + 0.5 * dot(n, up);
    var color = albedo * (vec3<f32>(1.0, 0.95, 0.88) * 2.6 * diffuse + vec3<f32>(0.32, 0.40, 0.55) * sky);
    // The underside, seen through the hole: the camera is below the surface
    // here. (Decided from the geometry: production's winding makes the top
    // side the back face, so front_facing says nothing about up or down.)
    let upward = select(-geometric, geometric, dot(geometric, up) >= 0.0);
    if (dot(upward, normalize(v.rel)) > 0.02 && uniforms.debug.z == 1u) {
        color = vec3<f32>(0.35, 0.05, 0.25);
    }

    // Overlays (pixel-width lines).
    if ((overlay & ${OVERLAY.region}u) != 0u && (v.info.z & 1u) != 0u) {
        color = mix(color, vec3<f32>(1.0, 0.75, 0.15), select(0.18, 0.32, (v.info.z & 2u) != 0u));
    }
    if ((overlay & ${OVERLAY.wire}u) != 0u) {
        let d = gridLine(g, fwG);
        let f = fract(g);
        let diag = abs(f.x + f.y - 1.0) / max(fwG.x + fwG.y, 1.0e-6);
        let w = min(min(d.x, d.y), diag);
        color = mix(color, vec3<f32>(0.0), (1.0 - smoothstep(0.4, 1.1, w)) * 0.55);
    }
    if ((overlay & ${OVERLAY.tileEdges}u) != 0u) {
        let d = min(v.local, 1.0 - v.local) / max(fwLocal, vec2<f32>(1.0e-6));
        color = mix(color, depthColor(v.info.y) * 1.6, 1.0 - smoothstep(1.0, 2.0, min(d.x, d.y)));
    }
    let holeOn = uniforms.holeDims.z != 0u && v.info.w == uniforms.holeDims.w;
    if (holeOn && (overlay & ${OVERLAY.lattice}u) != 0u) {
        let d = gridLine(lc, fwLc);
        color = mix(color, vec3<f32>(0.2, 0.9, 1.0), (1.0 - smoothstep(0.5, 1.2, min(d.x, d.y))) * 0.6);
    }
    if (holeOn && (overlay & ${OVERLAY.rim}u) != 0u) {
        // The rim: a lattice line with the hole on one side.
        let cell = vec2<i32>(floor(lc));
        let f = fract(lc);
        let inside = inHole(cell);
        let w = max(fwLc, vec2<f32>(1.0e-6));
        var rim = 1.0e9;
        if (inside != inHole(cell - vec2<i32>(1, 0))) { rim = min(rim, f.x / w.x); }
        if (inside != inHole(cell + vec2<i32>(1, 0))) { rim = min(rim, (1.0 - f.x) / w.x); }
        if (inside != inHole(cell - vec2<i32>(0, 1))) { rim = min(rim, f.y / w.y); }
        if (inside != inHole(cell + vec2<i32>(0, 1))) { rim = min(rim, (1.0 - f.y) / w.y); }
        color = mix(color, vec3<f32>(1.0, 0.15, 0.1) * 2.0, 1.0 - smoothstep(1.0, 2.5, rim));
    }

    // Distance fog towards the sky colour.
    let dist = length(v.rel);
    let dir = v.rel / max(dist, 1.0e-3);
    let fogged = 1.0 - exp(-dist * uniforms.fog.x);
    color = mix(color, skyColor(dir, normalize(uniforms.camera)), fogged);
    return color;
}

@fragment
fn fs(v: VOut) -> @location(0) vec4<f32> {
    return vec4<f32>(tonemap(shade(v)), 1.0);
}

// The hole's cells (drawn from the "removed" index lists), translucent.
@fragment
fn fsGhost(v: VOut) -> @location(0) vec4<f32> {
    let g = v.local * ${segments}.0;
    let d = gridLine(g, fwidth(g));
    let line = 1.0 - smoothstep(0.4, 1.1, min(d.x, d.y));
    return vec4<f32>(mix(vec3<f32>(0.9, 0.15, 0.35), vec3<f32>(1.0, 0.8, 0.85), line) * 0.35, 0.35 + 0.3 * line);
}

// ── Sky (fullscreen triangle, behind everything) ─────────────────────

struct SkyOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) ndc: vec2<f32>,
}

@vertex
fn vsSky(@builtin(vertex_index) i: u32) -> SkyOut {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
    var out: SkyOut;
    out.clip = vec4<f32>(p, 0.0, 1.0);
    out.ndc = p;
    return out;
}

@fragment
fn fsSky(v: SkyOut) -> @location(0) vec4<f32> {
    let rot = mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz);
    let viewDir = normalize(vec3<f32>(v.ndc.x * uniforms.sky.x, v.ndc.y * uniforms.sky.y, -1.0));
    let dir = transpose(rot) * viewDir;
    return vec4<f32>(tonemap(skyColor(normalize(dir), normalize(uniforms.camera))), 1.0);
}
`;
}
