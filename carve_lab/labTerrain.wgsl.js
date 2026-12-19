// The lab's terrain draw. Vertex placement is production's: the same WGSL
// for the cube point, the height between texels and the LOD seam stitching
// (terrainChunkVertexShaderBuilder.js), and a main that follows
// terrainPass.wgsl.js step by step (camera-relative position, rotation-only
// view). Shading is the lab's own: plain lighting and inspection overlays.
//
// The insert that fills a hole (insert/) is drawn from this module too. Its
// rim vertices go through terrainVertex(), the terrain's own path, so both
// sides of the rim get the same positions.

import { INSERT_VERTEX_WGSL } from '../core/world/carve/insert/insertMesh.wgsl.js';
import { FRAME_WGSL, FRAME_BYTES } from '../core/world/carve/patchFrame.js';
import { FEATURE_NOISE_WGSL } from '../core/world/carve/features/noise.wgsl.js';
import { CUBE_POINT_WGSL, SAMPLE_HEIGHT_WGSL, buildEdgeStitchWGSL } from '../core/renderer/terrain/shaders/webgpu/terrainChunkVertexShaderBuilder.js';

/** Byte size of the uniform block below. */
export const UNIFORM_BYTES = 272;
/** Bytes per tile instance (LabTile). */
export const TILE_BYTES = 32;

/** Byte size of the insert's uniform block (InsertDraw). */
export const INSERT_UNIFORM_BYTES = 64 + FRAME_BYTES;
/** Most tiles of the finest depth around a hole. */
export const MAX_INSERT_TILES = 65536;

/** 'Cracks' paints every surface grey and everything else magenta: from above, magenta is a gap. */
export const SHADE_MODES = Object.freeze(['Lit', 'Tile IDs', 'Faceted', 'Tile depth', 'Height', 'Cracks', 'Insert', 'Segments']);
export const CRACK_MODE = 5;
export const OVERLAY = Object.freeze({ wire: 1, tileEdges: 2, lattice: 4, rim: 8, region: 16 });

/** `extra`: WGSL of other things drawn with the terrain's lighting (additive/rockDraw.js). */
export function buildLabTerrainWGSL({ segments = 128, extra = '' } = {}) {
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
    debug: vec4<u32>,           // shade mode, overlay bits, mark undersides, the feature's rock theme (features/rock.js) | 2 where its level parts are land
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
@group(0) @binding(8) var groundTexture: texture_2d_array<f32>;         // heights without the feature
@group(0) @binding(9) var groundNormalTexture: texture_2d_array<f32>;

${FRAME_WGSL}
struct InsertDraw {
    anchor: vec3<f32>,          // the feature's anchor relative to the camera
    latticeFine: f32,
    holeOrigin: vec2<i32>,      // fine units on the face
    tableOrigin: vec2<i32>,     // insertTiles' first tile: its corner, fine units from the hole's origin
    tableW: i32,
    tableH: i32,
    tableSpan: i32,             // one tile of the finest depth, fine units
    fineMeters: f32,
    anchorFine: vec2<f32>,      // the anchor, fine units from the hole's origin
    anchorHeight: f32,
    pad: f32,
    frame: PatchFrame,
}
${INSERT_VERTEX_WGSL}
@group(1) @binding(0) var<uniform> insertDraw: InsertDraw;
@group(1) @binding(1) var<storage, read> insertVertices: array<u32>;   // three words each, every segment's
@group(1) @binding(2) var<storage, read> insertIndices: array<u32>;    // 16-bit pairs
@group(1) @binding(3) var<storage, read> insertTiles: array<u32>;      // tile of the finest depth -> instance that covers it
@group(1) @binding(4) var<storage, read> insertSegments: array<InsertSegment>;

fn loadHeightTex(coord: vec2<i32>, layer: i32) -> f32 {
    return textureLoad(heightTexture, coord, layer, 0).r;
}

${CUBE_POINT_WGSL}
${SAMPLE_HEIGHT_WGSL}
${buildEdgeStitchWGSL(segments)}

struct VOut {
    @builtin(position) @invariant clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) up: vec3<f32>,
    @location(2) local: vec2<f32>,
    @location(3) faceUV: vec2<f32>,
    @location(4) height: f32,
    @location(5) @interpolate(flat) info: vec4<u32>,   // layer, depth, flags, face
}

@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> VOut {
    return terrainVertex(vertex, instance);
}

fn toClip(fromCamera: vec3<f32>) -> vec4<f32> {
    let viewPos = vec4<f32>(mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz) * fromCamera, 1.0);
    return uniforms.projection * viewPos;
}

fn terrainVertex(vertex: u32, instance: u32) -> VOut {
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
    var out: VOut;
    out.clip = toClip(fromCamera);
    out.rel = fromCamera;
    out.up = sphereDir;
    out.local = gridUV;
    out.faceUV = faceUV;
    out.height = height * heightMultiplier;
    out.info = vec4<u32>(chunk.layer, chunk.depth, chunk.flags, chunk.face);
    return out;
}

// ── Shading ──────────────────────────────────────────────────────────

${FEATURE_NOISE_WGSL}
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

fn hash3u(n: u32) -> vec3<f32> {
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

fn normalUV(local: vec2<f32>) -> vec2<f32> {
    let size = vec2<f32>(textureDimensions(normalTexture));
    return (clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * (size - 1.0) + 0.5) / size;
}
fn storedNormal(s: vec4<f32>, up: vec3<f32>) -> vec3<f32> {
    let n = normalize(buildSphericalTBN(up) * hemiOctDecode(s.rg * 2.0 - 1.0));
    return select(n, -n, dot(n, up) < 0.0);
}
fn drawnNormal(local: vec2<f32>, layer: i32, up: vec3<f32>) -> vec3<f32> {
    return storedNormal(textureSampleLevel(normalTexture, linearSampler, normalUV(local), layer, 0.0), up);
}
// Of the ground as it was before the feature.
fn groundNormal(local: vec2<f32>, layer: i32, up: vec3<f32>) -> vec3<f32> {
    return storedNormal(textureSampleLevel(groundNormalTexture, linearSampler, normalUV(local), layer, 0.0), up);
}

fn groundHeight(local: vec2<f32>, layer: i32) -> f32 {
    let size = vec2<f32>(textureDimensions(groundTexture)) - 1.0;
    let g = clamp(local, vec2<f32>(0.0), vec2<f32>(1.0)) * size;
    let i = vec2<i32>(min(floor(g), size - 1.0));
    let f = g - vec2<f32>(i);
    let a = mix(textureLoad(groundTexture, i, layer, 0).r, textureLoad(groundTexture, i + vec2<i32>(1, 0), layer, 0).r, f.x);
    let b = mix(textureLoad(groundTexture, i + vec2<i32>(0, 1), layer, 0).r, textureLoad(groundTexture, i + 1, layer, 0).r, f.x);
    return mix(a, b, f.y) * uniforms.heightScale;
}

fn tileIdAt(local: vec2<f32>, layer: i32) -> u32 {
    let size = vec2<i32>(textureDimensions(tileTexture));
    let texel = clamp(vec2<i32>(local * vec2<f32>(size - vec2<i32>(1)) + 0.5), vec2<i32>(0), size - vec2<i32>(1));
    return u32(round(textureLoad(tileTexture, texel, layer, 0).r * 255.0));
}

// face: position on the cube's face, metres (good to a few centimetres).
fn groundAlbedo(n: vec3<f32>, up: vec3<f32>, height: f32, face: vec2<f32>) -> vec3<f32> {
    let slope = 1.0 - clamp(dot(n, up), 0.0, 1.0);
    let q = face - floor(face / 4096.0) * 4096.0;
    let patches = 0.6 * noise3(vec3<f32>(q / 61.0, 0.5)) + 0.5 * noise3(vec3<f32>(q / 17.0, 2.5)) + 0.35 * noise3(vec3<f32>(q / 4.3, 4.5));
    var albedo = mix(vec3<f32>(0.20, 0.26, 0.12), vec3<f32>(0.36, 0.33, 0.29), smoothstep(0.12, 0.35, slope));
    if ((uniforms.debug.w & 2u) != 0u) {
        // Grass that dries out in patches, and bare rubble in the theme's colour on talus and slopes.
        let grass = mix(vec3<f32>(0.135, 0.165, 0.075), vec3<f32>(0.27, 0.235, 0.135), smoothstep(-0.35, 0.75, patches));
        let rubble = select(vec3<f32>(0.265, 0.185, 0.125), vec3<f32>(0.215, 0.208, 0.195), (uniforms.debug.w & 1u) != 0u) * (1.0 + 0.3 * patches);
        albedo = mix(grass, rubble, smoothstep(0.07, 0.17, slope + 0.045 * patches));
    }
    albedo = mix(albedo, vec3<f32>(0.80, 0.82, 0.86), smoothstep(2600.0, 3000.0, height) * (1.0 - smoothstep(0.3, 0.5, slope)));
    return mix(albedo, vec3<f32>(0.55, 0.50, 0.38), 1.0 - smoothstep(2.0, 6.0, height));
}

fn lit(albedo: vec3<f32>, n: vec3<f32>, up: vec3<f32>) -> vec3<f32> { return litOpen(albedo, n, up, 1.0); }
// open: share of the sky that isn't hidden by what is close by.
fn litOpen(albedo: vec3<f32>, n: vec3<f32>, up: vec3<f32>, open: f32) -> vec3<f32> {
    let sun = uniforms.sunDir;
    let diffuse = max(dot(n, sun), 0.0) * smoothstep(-0.05, 0.05, dot(up, sun));
    let sky = 0.5 + 0.5 * dot(n, up);
    // Light thrown back by sunlit ground, on what faces it: shaded walls are not black.
    let bounce = (0.5 - 0.5 * dot(n, up)) * max(dot(up, sun), 0.0) + 0.12;
    return albedo * (vec3<f32>(1.0, 0.95, 0.88) * 2.6 * diffuse * smoothstep(0.0, 0.45, open) + open * (vec3<f32>(0.32, 0.40, 0.55) * sky + vec3<f32>(0.62, 0.50, 0.38) * bounce));
}

fn heightColor(height: f32) -> vec3<f32> {
    return mix(vec3<f32>(0.05, 0.10, 0.30), vec3<f32>(0.95, 0.90, 0.80), clamp(height / 3500.0, 0.0, 1.0));
}

fn latticeOverlay(base: vec3<f32>, lc: vec2<f32>, fwLc: vec2<f32>, overlay: u32) -> vec3<f32> {
    var color = base;
    if ((overlay & ${OVERLAY.lattice}u) != 0u) {
        let d = gridLine(lc, fwLc);
        color = mix(color, vec3<f32>(0.2, 0.9, 1.0), (1.0 - smoothstep(0.5, 1.2, min(d.x, d.y))) * 0.6);
    }
    if ((overlay & ${OVERLAY.rim}u) != 0u) {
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
    return color;
}

fn foggedColor(color: vec3<f32>, rel: vec3<f32>) -> vec3<f32> {
    let dist = length(rel);
    let fogged = 1.0 - exp(-dist * uniforms.fog.x);
    return mix(color, skyColor(rel / max(dist, 1.0e-3), normalize(uniforms.camera)), fogged);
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
    let layer = i32(v.info.x);
    var n = drawnNormal(v.local, layer, v.up);
    if (mode == 2u) {
        n = select(-geometric, geometric, dot(geometric, up) >= 0.0);
    }
    var albedo = groundAlbedo(n, up, v.height, v.faceUV * 2.0 * uniforms.planetRadius);
    // Where the heightfield stands in for the feature, its rock's average colour; a landform's walls by their steepness.
    let size = vec2<f32>(textureDimensions(heightTexture)) - 1.0;
    let texel = vec2<i32>(clamp(v.local, vec2<f32>(0.0), vec2<f32>(1.0)) * size + 0.5);
    let carved = (textureLoad(groundTexture, texel, layer, 0).r - textureLoad(heightTexture, texel, layer, 0).r) * uniforms.heightScale;
    let bare = select(smoothstep(0.7, 3.0, carved), smoothstep(0.35, 0.6, 1.0 - dot(n, up)), (uniforms.debug.w & 2u) != 0u);
    albedo = mix(albedo, select(vec3<f32>(0.25, 0.175, 0.115), vec3<f32>(0.25, 0.245, 0.235), (uniforms.debug.w & 1u) != 0u), bare);
    if (mode == 1u) {
        albedo = 0.25 + 0.55 * hash3u(tileIdAt(v.local, layer));
    } else if (mode == 3u) {
        albedo = depthColor(v.info.y) * 0.6;
    } else if (mode == 4u) {
        albedo = heightColor(v.height);
    }
    var color = lit(albedo, n, up);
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
    if (uniforms.holeDims.z != 0u && v.info.w == uniforms.holeDims.w) { color = latticeOverlay(color, lc, fwLc, overlay); }
    return foggedColor(color, v.rel);
}

@fragment
fn fs(v: VOut) -> @location(0) vec4<f32> {
    let color = shade(v);
    if (uniforms.debug.x == ${CRACK_MODE}u) { return vec4<f32>(0.5, 0.5, 0.5, 1.0); }
    return vec4<f32>(tonemap(color), 1.0);
}

// ── The insert ───────────────────────────────────────────────────────

struct InsertOut {
    @builtin(position) @invariant clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) up: vec3<f32>,
    @location(2) fine: vec2<f32>,
    @location(3) height: f32,
    @location(4) normal: vec3<f32>,
    @location(5) material: vec3<f32>,   // original ground, loose ground, rock tint
    @location(6) corner: vec3<f32>,     // barycentric (wireframe only)
    @location(7) @interpolate(flat) info: vec2<u32>,    // segment, its depth
}

// The drawn terrain tile at a point, fine units from the hole's origin.
struct TileAt {
    instance: u32,
    origin: vec2<i32>,          // its corner, fine units from the hole's origin
    span: f32,                  // its side
}
fn tileAt(p: vec2<f32>) -> TileAt {
    let at = clamp(vec2<i32>(floor((p - vec2<f32>(insertDraw.tableOrigin)) / f32(insertDraw.tableSpan))), vec2<i32>(0), vec2<i32>(insertDraw.tableW, insertDraw.tableH) - 1);
    var t: TileAt;
    t.instance = insertTiles[at.y * insertDraw.tableW + at.x];
    let tile = tiles[t.instance];
    t.origin = vec2<i32>(round(tile.chunkLocation * uniforms.hole.w)) - insertDraw.holeOrigin;
    t.span = round(tile.chunkSizeUV * uniforms.hole.w);
    return t;
}

fn insertVertex(index: u32, segmentIndex: u32) -> InsertOut {
    let m = unpackVertex(vec3<u32>(insertVertices[index * 3u], insertVertices[index * 3u + 1u], insertVertices[index * 3u + 2u]));
    let segment = insertSegments[segmentIndex];
    var out: InsertOut;
    out.fine = vec2<f32>(segment.origin) + m.cells.xy * segment.cellFine;
    out.corner = vec3<f32>(1.0);
    out.info = vec2<u32>(segmentIndex, segment.depth);
    out.material = m.material;
    if (m.isRim) {
        // The terrain's own vertex here, in the tile that keeps the quarter beside it.
        let quarter = vec2<f32>(f32(m.kept & 1u), f32(m.kept >> 1u)) - 0.5;
        let tile = tileAt(out.fine + quarter);
        let g = vec2<u32>(round((out.fine - vec2<f32>(tile.origin)) / tile.span * ${segments}.0));
        let t = terrainVertex(g.y * ${segments + 1}u + g.x, tile.instance);
        out.clip = t.clip;
        out.rel = t.rel;
        out.up = t.up;
        out.height = t.height;
        out.normal = t.up;              // unused: the ground's own normals apply here
        return out;
    }
    // Both numbers are exact, so a vertex that two segments share is placed
    // from the same inputs and lands on the same spot.
    let height = (f32(segment.level) + m.cells.z) * segment.cell;
    let p = framePosition(insertDraw.frame, out.fine - insertDraw.anchorFine, height - insertDraw.anchorHeight);
    let fromCamera = insertDraw.anchor + p.position;
    out.clip = toClip(fromCamera);
    out.rel = fromCamera;
    out.up = p.up;
    out.height = height;
    out.normal = m.normal;
    return out;
}

@vertex
fn vsInsert(@builtin(vertex_index) index: u32, @builtin(instance_index) segment: u32) -> InsertOut {
    return insertVertex(index, segment);
}

// Reads the index buffer itself, so each corner of a triangle is known.
@vertex
fn vsInsertWire(@builtin(vertex_index) corner: u32, @builtin(instance_index) segment: u32) -> InsertOut {
    let index = (insertIndices[corner / 2u] >> ((corner & 1u) * 16u)) & 0xffffu;
    var out = insertVertex(insertSegments[segment].firstVertex + index, segment);
    let c = corner % 3u;
    out.corner = vec3<f32>(f32(c == 0u), f32(c == 1u), f32(c == 2u));
    return out;
}

// Height of the rock's fine relief, metres: thin beds along the layers, then grain.
fn rockRelief(q: vec3<f32>, up: vec3<f32>, footprint: f32) -> f32 {
    let h = dot(q, up);
    let side = (q - up * h) * 0.22;
    let beds = noise3(side + up * h * 2.6) * bandLimit(0.39, footprint);
    let lumps = noise3(q * 1.3 + 9.0) * bandLimit(0.77, footprint);
    let grain = noise3(q * 6.5) * bandLimit(0.155, footprint);
    return select(0.085, 0.02, (uniforms.debug.w & 1u) != 0u) * beds + 0.085 * lumps + 0.014 * grain;
}

fn shadeInsert(v: InsertOut) -> vec3<f32> {
    let geometric = normalize(cross(dpdy(v.rel), dpdx(v.rel)));
    let lc = v.fine / insertDraw.latticeFine;
    let fwLc = fwidth(lc);
    let fwCorner = fwidth(v.corner);
    let p = vec3<f32>(v.fine * insertDraw.fineMeters, v.height);
    let footprint = length(fwidth(p));

    let up = normalize(v.up);
    let mode = uniforms.debug.x;
    let overlay = uniforms.debug.y;

    // The terrain tile under this point, for the ground's normal and tile id.
    let tile = tileAt(v.fine);
    let local = clamp((v.fine - vec2<f32>(tile.origin)) / tile.span, vec2<f32>(0.0), vec2<f32>(1.0));
    let layer = i32(tiles[tile.instance].layer);
    let ground = smoothstep(0.35, 0.95, v.material.x);

    let meshNormal = normalize(v.normal);
    // The ground's own normal, finer than the mesh's, as long as the surface is still at the ground.
    let onGround = ground * (1.0 - smoothstep(0.4, 1.6, abs(v.height - groundHeight(local, layer))));
    // A ramp that stands in for a wall passes through the mesh: its normal is not the mesh's.
    let below = groundNormal(local, layer, up);
    var n = normalize(mix(meshNormal, below, onGround * smoothstep(0.90, 0.98, dot(meshNormal, below))));
    if (mode == 2u) { n = select(-geometric, geometric, dot(geometric, v.rel) < 0.0); }

    // Relief finer than the mesh, on rock and loose ground (in anchor space, so it stays put).
    let q = v.rel - insertDraw.anchor;
    let bare = 1.0 - ground;
    if (bare > 0.0 && mode != 2u) {
        let e = 0.03;
        let d = vec3<f32>(rockRelief(q + vec3<f32>(e, 0.0, 0.0), insertDraw.frame.dir0, footprint), rockRelief(q + vec3<f32>(0.0, e, 0.0), insertDraw.frame.dir0, footprint), rockRelief(q + vec3<f32>(0.0, 0.0, e), insertDraw.frame.dir0, footprint));
        let slope = (d - rockRelief(q, insertDraw.frame.dir0, footprint)) / e * (1.0 - 0.5 * v.material.y);
        n = normalize(n - bare * (slope - n * dot(slope, n)));
    }

    // Rock: bands of the layers' tints, darker and redder in the soft ones; loose ground is paler.
    let mottle = 0.5 * noise3(p * 0.7) * bandLimit(1.4, footprint) + 0.35 * noise3(p * vec3<f32>(2.1, 2.1, 5.0)) * bandLimit(0.4, footprint);
    var rock = mix(vec3<f32>(0.14, 0.075, 0.05), vec3<f32>(0.38, 0.29, 0.195), v.material.z);
    rock = mix(rock, vec3<f32>(0.235, 0.125, 0.075), 0.5 * (1.0 - abs(v.material.z * 2.0 - 1.0)));
    var scree = vec3<f32>(0.21, 0.165, 0.115) * (1.0 + 0.35 * mottle);
    var soil = vec3<f32>(0.15, 0.115, 0.07);
    if ((uniforms.debug.w & 1u) != 0u) {
        rock = mix(vec3<f32>(0.10, 0.10, 0.105), vec3<f32>(0.36, 0.35, 0.33), v.material.z);
        scree = vec3<f32>(0.23, 0.225, 0.215) * (1.0 + 0.35 * mottle);
        soil = scree;
    }
    rock *= 1.0 + 0.28 * mottle;
    let carved = mix(rock, scree, v.material.y);
    var albedo = mix(carved, soil * (1.0 + 0.3 * mottle), smoothstep(0.02, 0.35, v.material.x));
    albedo = mix(albedo, groundAlbedo(n, up, v.height, (v.fine + vec2<f32>(insertDraw.holeOrigin)) * insertDraw.fineMeters), ground);
    if (mode == 1u) { albedo = 0.25 + 0.55 * hash3u(tileIdAt(local, layer)); }
    if (mode == 3u) { albedo = depthColor(v.info.y) * 0.6; }
    if (mode == 4u) { albedo = heightColor(v.height); }
    if (mode == 6u) { albedo = mix(vec3<f32>(0.85, 0.45, 0.15), vec3<f32>(0.2, 0.55, 0.3), v.material.x) * 0.8; }
    if (mode == 7u) { albedo = 0.15 + 0.6 * hash3u(v.info.x); }

    var color = lit(albedo, n, up);
    if ((overlay & ${OVERLAY.region}u) != 0u) { color = mix(color, vec3<f32>(1.0, 0.75, 0.15), 0.18); }
    if ((overlay & ${OVERLAY.wire}u) != 0u) {
        let w = v.corner / max(fwCorner, vec3<f32>(1.0e-6));
        color = mix(color, vec3<f32>(0.0), (1.0 - smoothstep(0.4, 1.1, min(w.x, min(w.y, w.z)))) * 0.55);
    }
    if ((overlay & ${OVERLAY.tileEdges}u) != 0u) {
        let d = min(local, 1.0 - local) * tile.span / insertDraw.latticeFine / max(fwLc, vec2<f32>(1.0e-6));
        color = mix(color, depthColor(v.info.y) * 1.6, 1.0 - smoothstep(1.0, 2.0, min(d.x, d.y)));
    }
    color = latticeOverlay(color, lc, fwLc, overlay);
    return foggedColor(color, v.rel);
}

@fragment
fn fsInsert(v: InsertOut) -> @location(0) vec4<f32> {
    let color = shadeInsert(v);
    if (uniforms.debug.x == ${CRACK_MODE}u) { return vec4<f32>(0.5, 0.5, 0.5, 1.0); }
    return vec4<f32>(tonemap(color), 1.0);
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
    if (uniforms.debug.x == ${CRACK_MODE}u) { return vec4<f32>(1.0, 0.0, 1.0, 1.0); }
    let rot = mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz);
    let viewDir = normalize(vec3<f32>(v.ndc.x * uniforms.sky.x, v.ndc.y * uniforms.sky.y, -1.0));
    let dir = transpose(rot) * viewDir;
    return vec4<f32>(tonemap(skyColor(normalize(dir), normalize(uniforms.camera))), 1.0);
}
${extra}
`;
}
