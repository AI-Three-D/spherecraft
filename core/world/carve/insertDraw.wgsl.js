// core/world/carve/insertDraw.wgsl.js
//
// The inserts that fill carved features' holes, drawn in the game's terrain pass (TerrainPass.js draws them after the
// tiles, carveSystem.js gives them). Built on production's terrain vertex module (terrainPass.wgsl.js), so a rim
// vertex goes through the terrain's own placement (terrainVertexPlace) with the same tile instance the terrain drew:
// both sides of the rim land on the same point. Inner vertices are placed in the feature's local frame (patchFrame.js)
// relative to the camera.
//
// Groups: 0 the terrain's frame, 1 its ground (heights), 2 the insert (below), 3 its tiles (instances, stitching).
// Shading: the carve lab's rock (layer tints, loose ground, fine relief in the feature's frame) under the terrain's sun
// and sky light. Not yet: aerial perspective (inserts are drawn within about 2 km), the tile's ground colour at the rim.

import { buildTerrainPassVertexWGSL } from '../../renderer/terrain/shaders/webgpu/terrainPass.wgsl.js';
import { INSERT_VERTEX_WGSL } from './insert/insertMesh.wgsl.js';
import { FRAME_WGSL as PATCH_FRAME_WGSL, FRAME_BYTES } from './patchFrame.js';
import { FEATURE_NOISE_WGSL } from './features/noise.wgsl.js';

/** Byte size of the InsertDraw uniform block. */
export const INSERT_DRAW_BYTES = 64 + FRAME_BYTES;

export function buildInsertDrawWGSL({ segments = 128, maxDepth = 11 } = {}) {
    return buildTerrainPassVertexWGSL({ segments }) + /* wgsl */`
${PATCH_FRAME_WGSL}
${INSERT_VERTEX_WGSL}
${FEATURE_NOISE_WGSL}
struct InsertDraw {
    anchor: vec3<f32>,          // the feature's anchor, from the camera (m)
    latticeFine: f32,
    holeOrigin: vec2<i32>,      // fine units on the face
    pins: u32,                  // pinned tiles (insertPins, pinInstances)
    theme: u32,                 // the feature's rock theme (features/rock.js)
    fineMeters: f32,
    anchorHeight: f32,
    anchorFine: vec2<f32>,      // the anchor, fine units from the hole's origin
    pad: vec4<f32>,
    frame: PatchFrame,
}
@group(2) @binding(0) var<uniform> insertDraw: InsertDraw;
@group(2) @binding(1) var<storage, read> insertVertices: array<u32>;      // three words each, every segment's
@group(2) @binding(2) var<storage, read> insertSegments: array<InsertSegment>;
@group(2) @binding(3) var<storage, read> insertPins: array<vec4<u32>>;     // (face, depth, x, y), the pin table's order
@group(2) @binding(4) var<storage, read> pinInstances: array<u32>;         // the instance each was drawn as (TerrainPass)

const FINE_GRID: i32 = ${segments * 2 ** maxDepth};

struct InsertOut {
    @builtin(position) @invariant clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) up: vec3<f32>,
    @location(2) fine: vec2<f32>,
    @location(3) height: f32,
    @location(4) normal: vec3<f32>,
    @location(5) material: vec3<f32>,   // original ground, loose ground, rock tint
}

// The drawn instance of the pinned tile at a point (fine units from the hole's origin); 0xffffffff when none.
struct PinAt { instance: u32, origin: vec2<i32>, span: f32, }
fn pinAt(p: vec2<f32>) -> PinAt {
    var out = PinAt(0xffffffffu, vec2<i32>(0), 1.0);
    let at = vec2<i32>(floor(p)) + insertDraw.holeOrigin;
    for (var k = 0u; k < insertDraw.pins; k++) {
        let t = insertPins[k];
        let span = FINE_GRID >> t.y;
        let o = vec2<i32>(i32(t.z), i32(t.w)) * span;
        if (all(at >= o) && all(at < o + vec2<i32>(span))) {
            out.instance = pinInstances[k];
            out.origin = o - insertDraw.holeOrigin;
            out.span = f32(span);
            return out;
        }
    }
    return out;
}

fn insertClip(fromCamera: vec3<f32>) -> vec4<f32> {
    let viewPos = vec4<f32>(mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz) * fromCamera, 1.0);
    return uniforms.projection * viewPos;
}

@vertex
fn vsInsert(@builtin(vertex_index) index: u32, @builtin(instance_index) segmentIndex: u32) -> InsertOut {
    let m = unpackVertex(vec3<u32>(insertVertices[index * 3u], insertVertices[index * 3u + 1u], insertVertices[index * 3u + 2u]));
    let segment = insertSegments[segmentIndex];
    var out: InsertOut;
    out.fine = vec2<f32>(segment.origin) + m.cells.xy * segment.cellFine;
    out.material = m.material;
    if (m.isRim) {
        // The terrain's own vertex here, in the drawn tile that keeps the quarter beside it.
        let quarter = vec2<f32>(f32(m.kept & 1u), f32(m.kept >> 1u)) - 0.5;
        let tile = pinAt(out.fine + quarter);
        if (tile.instance == 0xffffffffu) {
            out.clip = vec4<f32>(0.0, 0.0, -1.0, 1.0);   // its tile is not drawn this frame (off screen): nor is this
            return out;
        }
        let g = vec2<u32>(round((out.fine - vec2<f32>(tile.origin)) / tile.span * ${segments}.0));
        let t = terrainVertexPlace(g.y * ${segments + 1}u + g.x, tile.instance);
        out.clip = t.clip;
        out.rel = t.fromCamera;
        out.up = t.sphereDir;
        out.height = t.height * max(uniforms.heightScale, 0.0001);
        out.normal = t.sphereDir;
        return out;
    }
    // Both numbers are exact, so a vertex two segments share is placed from the same inputs and lands on one spot.
    let height = (f32(segment.level) + m.cells.z) * segment.cell;
    let p = framePosition(insertDraw.frame, out.fine - insertDraw.anchorFine, height - insertDraw.anchorHeight);
    let fromCamera = insertDraw.anchor + p.position;
    out.clip = insertClip(fromCamera);
    out.rel = fromCamera;
    out.up = p.up;
    out.height = height;
    out.normal = m.normal;
    return out;
}

// Height of the rock's fine relief, metres: thin beds along the layers, then grain (the carve lab's).
fn rockRelief(q: vec3<f32>, up: vec3<f32>, footprint: f32) -> f32 {
    let h = dot(q, up);
    let side = (q - up * h) * 0.22;
    let beds = noise3(side + up * h * 2.6) * bandLimit(0.39, footprint);
    let lumps = noise3(q * 1.3 + 9.0) * bandLimit(0.77, footprint);
    let grain = noise3(q * 6.5) * bandLimit(0.155, footprint);
    return select(0.085, 0.02, (insertDraw.theme & 1u) != 0u) * beds + 0.085 * lumps + 0.014 * grain;
}

@fragment
fn fsInsert(v: InsertOut) -> @location(0) vec4<f32> {
    let p = vec3<f32>(v.fine * insertDraw.fineMeters, v.height);
    let footprint = length(fwidth(p));
    let up = normalize(v.up);
    let ground = smoothstep(0.35, 0.95, v.material.x);
    var n = normalize(v.normal);
    let q = v.rel - insertDraw.anchor;
    let bare = 1.0 - ground;
    if (bare > 0.0) {
        let e = 0.03;
        let d = vec3<f32>(rockRelief(q + vec3<f32>(e, 0.0, 0.0), insertDraw.frame.dir0, footprint),
            rockRelief(q + vec3<f32>(0.0, e, 0.0), insertDraw.frame.dir0, footprint),
            rockRelief(q + vec3<f32>(0.0, 0.0, e), insertDraw.frame.dir0, footprint));
        let slope = (d - rockRelief(q, insertDraw.frame.dir0, footprint)) / e * (1.0 - 0.5 * v.material.y);
        n = normalize(n - bare * (slope - n * dot(slope, n)));
    }
    // Rock: bands of the layers' tints, darker and redder in the soft ones; loose ground paler; soil where the original
    // ground still is.
    let mottle = 0.5 * noise3(p * 0.7) * bandLimit(1.4, footprint) + 0.35 * noise3(p * vec3<f32>(2.1, 2.1, 5.0)) * bandLimit(0.4, footprint);
    var rock = mix(vec3<f32>(0.14, 0.075, 0.05), vec3<f32>(0.38, 0.29, 0.195), v.material.z);
    rock = mix(rock, vec3<f32>(0.235, 0.125, 0.075), 0.5 * (1.0 - abs(v.material.z * 2.0 - 1.0)));
    var scree = vec3<f32>(0.21, 0.165, 0.115) * (1.0 + 0.35 * mottle);
    var soil = vec3<f32>(0.15, 0.13, 0.07);
    if ((insertDraw.theme & 1u) != 0u) {
        rock = mix(vec3<f32>(0.10, 0.10, 0.105), vec3<f32>(0.36, 0.35, 0.33), v.material.z);
        scree = vec3<f32>(0.23, 0.225, 0.215) * (1.0 + 0.35 * mottle);
        soil = scree;
    }
    rock *= 1.0 + 0.28 * mottle;
    let carved = mix(rock, scree, v.material.y);
    let albedo = mix(carved, soil * (1.0 + 0.3 * mottle), smoothstep(0.02, 0.35, v.material.x));
    // The terrain's sun and sky light (its frame's), the sky's share by how open the surface is to it.
    let sunTerm = max(dot(n, uniforms.sunDir), 0.0) * smoothstep(-0.05, 0.05, dot(up, uniforms.sunDir));
    let sky = 0.55 + 0.45 * dot(n, up);
    return vec4<f32>(albedo * (uniforms.sun * sunTerm + uniforms.ambient * sky), 1.0);
}
`;
}
