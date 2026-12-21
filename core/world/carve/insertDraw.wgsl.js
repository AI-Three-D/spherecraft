// core/world/carve/insertDraw.wgsl.js
//
// The inserts that fill carved features' holes, drawn in the game's terrain pass (TerrainPass.js draws them after the
// tiles, carveSystem.js gives them).
//
// Vertex stage (buildInsertVertexWGSL): built on production's terrain vertex module (terrainPass.wgsl.js), so a rim
// vertex goes through the terrain's own placement (terrainVertexPlace) with the instance the terrain drew that tile
// as: both sides of the rim land on the same point. Inner vertices are placed in the feature's local frame
// (patchFrame.js) relative to the camera. Each vertex also finds the drawn tile under it, for the ground's colour.
//
// Fragment stage (buildInsertFragmentWGSL, its own module): the terrain's own fragment shading (TerrainPass.fragmentCode,
// its entry point turned into terrainShade), fed what the terrain's vertex stage would give at the point
// (terrainVertexShade over the drawn tile under it), where the insert is still the original ground; elsewhere the
// carve lab's rock (layer tints, loose ground, fine relief in the feature's frame) under the terrain's sun and sky light
// and through its air; the two blended by how much of the original ground is left. Not yet: the moon's light on rock.
//
// Groups: 0 the terrain's frame, 1 its ground (heights, tile colours, air), 2 the insert (below), 3 its tiles.

import { buildTerrainPassVertexWGSL, FRAME_WGSL as TERRAIN_FRAME_WGSL } from '../../renderer/terrain/shaders/webgpu/terrainPass.wgsl.js';
import { AIR_FRAME_WGSL, AIR_READ_WGSL } from '../../renderer/terrain/draw/TerrainAir.js';
import { INSERT_VERTEX_WGSL, SEGMENT } from './insert/insertMesh.wgsl.js';
import { FRAME_WGSL as PATCH_FRAME_WGSL, FRAME_BYTES } from './patchFrame.js';
import { FEATURE_NOISE_WGSL } from './features/noise.wgsl.js';

/** Byte size of the InsertDraw uniform block. */
export const INSERT_DRAW_BYTES = 64 + FRAME_BYTES;

const INSERT_DRAW_WGSL = /* wgsl */`
${PATCH_FRAME_WGSL}
struct InsertDraw {
    anchor: vec3<f32>,          // the feature's anchor, from the camera (m)
    latticeFine: f32,
    holeOrigin: vec2<i32>,      // fine units on the face
    pins: u32,                  // pinned tiles (insertPins, pinInstances)
    theme: u32,                 // the feature's rock theme (features/rock.js)
    fineMeters: f32,
    anchorHeight: f32,
    anchorFine: vec2<f32>,      // the anchor, fine units from the hole's origin
    face: u32,                  // the cube face the feature is on (the pin table holds every drawn feature's tiles)
    rockR: f32, rockG: f32, rockB: f32,   // the feature's own rock colour (a sandstone formation's), or 0: the land's (its province's); scalars: a vec3 would align to 16 bytes
    frame: PatchFrame,
}
@group(2) @binding(0) var<uniform> insertDraw: InsertDraw;
`;

/** What the vertex stage hands the fragment stage: the terrain's (terrainPass.wgsl.js Out / In), then the insert's. */
const insertIo = (position) => /* wgsl */`
    @builtin(position) @invariant ${position}: vec4<f32>,
    @location(0) ground: vec3<f32>,
    @location(1) rel: vec3<f32>,
    @location(2) uv: vec4<f32>,
    @location(3) up: vec3<f32>,
    @location(4) land: vec2<f32>,
    @location(5) ud: vec3<f32>,
    @location(6) vd: vec3<f32>,
    @location(7) @interpolate(flat) face: vec2<f32>,
    @location(8) @interpolate(flat) tile: u32,
    @location(9) sunlight: vec3<f32>,
    @location(10) fine: vec2<f32>,
    @location(11) height: f32,
    @location(12) normal: vec3<f32>,
    @location(13) material: vec3<f32>,  // original ground, loose ground, rock tint
`;

export function buildInsertVertexWGSL({ segments = 128, maxDepth = 11 } = {}) {
    return buildTerrainPassVertexWGSL({ segments }) + /* wgsl */`
${INSERT_DRAW_WGSL}
${INSERT_VERTEX_WGSL}
@group(2) @binding(1) var<storage, read> insertVertices: array<u32>;      // three words each, every segment's
@group(2) @binding(2) var<storage, read> insertSegments: array<InsertSegment>;
@group(2) @binding(3) var<storage, read> insertPins: array<vec4<u32>>;     // (face, depth, x, y), the pin table's order
@group(2) @binding(4) var<storage, read> pinInstances: array<u32>;         // the instance each was drawn as (TerrainPass)

const FINE_GRID: i32 = ${segments * 2 ** maxDepth};

// The drawn instance of the pinned tile at a point (fine units from the hole's origin); 0xffffffff when none.
struct PinAt { instance: u32, origin: vec2<i32>, span: f32, }
fn pinAt(p: vec2<f32>) -> PinAt {
    var out = PinAt(0xffffffffu, vec2<i32>(0), 1.0);
    let at = vec2<i32>(floor(p)) + insertDraw.holeOrigin;
    for (var k = 0u; k < insertDraw.pins; k++) {
        let t = insertPins[k];
        if (t.x != insertDraw.face) { continue; }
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

struct InsertOut {${insertIo('clip')}}

@vertex
fn vsInsert(@builtin(vertex_index) index: u32, @builtin(instance_index) segmentIndex: u32) -> InsertOut {
    let m = unpackVertex(vec3<u32>(insertVertices[index * 3u], insertVertices[index * 3u + 1u], insertVertices[index * 3u + 2u]));
    let segment = insertSegments[segmentIndex];
    var out: InsertOut;
    out.fine = vec2<f32>(segment.origin) + m.cells.xy * segment.cellFine;
    out.material = m.material;
    // The drawn tile a vertex is shaded from: on the rim, the one under it that keeps the quarter beside it (its own
    // vertex is the terrain's); elsewhere the tile its segment lies in (a cube is inside one tile), its place in it
    // not clamped. By each vertex's own tile, a triangle across a tile's edge (a cube's shell meets its neighbour's
    // there) had one corner at the far end of one tile and the next at the start of the other: its uv swept the whole
    // tile, a squeezed copy of the tile's ground along every tile edge in an insert (2026-12-21: the white lines and
    // dashes across the falls, the "fin" seen over the water).
    let quarter = select(vec2<f32>(0.0), vec2<f32>(f32(m.kept & 1u), f32(m.kept >> 1u)) - 0.5, m.isRim);
    let own = vec2<f32>(segment.origin) + 0.5 * ${SEGMENT}.0 * segment.cellFine;
    let tile = pinAt(select(own, out.fine + quarter, m.isRim));
    let heightScale = max(uniforms.heightScale, 0.0001);
    var placed: TerrainPlaced;
    if (m.isRim && tile.instance != 0xffffffffu) {
        // The terrain's own vertex here.
        let g = vec2<u32>(round((out.fine - vec2<f32>(tile.origin)) / tile.span * ${segments}.0));
        placed = terrainVertexPlace(g.y * ${segments + 1}u + g.x, tile.instance);
        out.height = placed.height * heightScale;
        out.normal = placed.sphereDir;
    } else {
        // Both numbers are exact, so a vertex two segments share is placed from the same inputs and lands on one spot.
        // A rim vertex whose tile is not drawn this frame (culled: off screen, or behind land) stands at the ground it
        // was meshed on: its triangles reach parts of the insert that may be seen.
        let height = select((f32(segment.level) + m.cells.z) * segment.cell, m.rimHeight + insertDraw.anchorHeight, m.isRim);
        let p = framePosition(insertDraw.frame, out.fine - insertDraw.anchorFine, height - insertDraw.anchorHeight);
        let fromCamera = insertDraw.anchor + p.position;
        let viewPos = vec4<f32>(mat3x3<f32>(uniforms.view[0].xyz, uniforms.view[1].xyz, uniforms.view[2].xyz) * fromCamera, 1.0);
        out.height = height;
        out.normal = select(m.normal, p.up, m.isRim);
        // as the terrain would have it here: its place in the tile under it, at this height
        placed.clip = uniforms.projection * viewPos;
        placed.fromCamera = fromCamera;
        placed.sphereDir = p.up;
        placed.worldPosition = uniforms.camera + uniforms.cameraLow + fromCamera;
        placed.height = height / heightScale;
        if (tile.instance != 0xffffffffu) {
            let chunk = chunks[tile.instance];
            placed.uv = (out.fine - vec2<f32>(tile.origin)) / tile.span;
            placed.faceUV = chunk.chunkLocation + placed.uv * chunk.chunkSizeUV;
            placed.cubePoint = getCubePoint(i32(chunk.face), placed.faceUV);
        }
    }
    let ownClip = placed.clip;
    if (tile.instance != 0xffffffffu) {
        let t = terrainVertexShade(placed, tile.instance);
        out.ground = t.ground; out.uv = t.uv; out.land = t.land; out.ud = t.ud; out.vd = t.vd; out.face = t.face; out.tile = t.tile;
    }
    out.clip = ownClip;
    out.rel = placed.fromCamera;
    out.up = placed.sphereDir;
    out.sunlight = sunOnPath(placed.worldPosition - uniforms.planetOrigin, uniforms.camera - uniforms.planetOrigin, uniforms.sunDir);
    return out;
}
`;
}

/** terrainFragment: TerrainPass.fragmentCode(kind, wet, rain) of the tiles the inserts stand in (near, dry). */
export function buildInsertFragmentWGSL({ terrainFragment }) {
    const entry = /@fragment\s*\nfn main\(in: In\) -> @location\(0\) vec4<f32> \{/;
    // The land's rock from the tile's climate (its province), where the terrain has the landscape's biomes.
    const biome = /fn biomeLithology\(/.test(terrainFragment) && /\bclimateMap\b/.test(terrainFragment);
    if (!entry.test(terrainFragment)) throw new Error('insertDraw: the terrain fragment entry point has changed');
    return terrainFragment.replace(entry, 'fn terrainShade(in: In) -> vec4<f32> {') + /* wgsl */`
${INSERT_DRAW_WGSL}
${FEATURE_NOISE_WGSL}
struct InsertIn {${insertIo('pos')}}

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
fn fsInsert(v: InsertIn) -> @location(0) vec4<f32> {
    // the terrain's own shading, as its vertex stage would have fed it here
    var tin: In;
    tin.pos = v.pos; tin.ground = v.ground; tin.rel = v.rel; tin.uv = v.uv; tin.up = v.up; tin.land = v.land;
    tin.ud = v.ud; tin.vd = v.vd; tin.face = v.face; tin.tile = v.tile; tin.sunlight = v.sunlight;
    let terrain = terrainShade(tin).rgb;

    let p = vec3<f32>(v.fine * insertDraw.fineMeters, v.height);
    let footprint = length(fwidth(p));
    let up = normalize(v.up);
    var n = normalize(v.normal);
    let q = v.rel - insertDraw.anchor;
    let e = 0.03;
    let d = vec3<f32>(rockRelief(q + vec3<f32>(e, 0.0, 0.0), insertDraw.frame.dir0, footprint),
        rockRelief(q + vec3<f32>(0.0, e, 0.0), insertDraw.frame.dir0, footprint),
        rockRelief(q + vec3<f32>(0.0, 0.0, e), insertDraw.frame.dir0, footprint));
    let slope = (d - rockRelief(q, insertDraw.frame.dir0, footprint)) / e * (1.0 - 0.5 * v.material.y);
    n = normalize(n - (slope - n * dot(slope, n)));
    // The land's own rock, as the terrain's (terrainPass.wgsl.js grainTone and rockTone): its province's mix of basalt,
    // granite and sandstone, banded by the feature's beds (as the terrain's cliffs by their tint); loose ground paler.
    let mottle = 0.5 * noise3(p * 0.7) * bandLimit(1.4, footprint) + 0.35 * noise3(p * vec3<f32>(2.1, 2.1, 5.0)) * bandLimit(0.4, footprint);
    ${biome ? `let climate = textureSampleLevel(climateMap, clampSampler, v.uv.xy, i32(v.tile & 4095u), 0.0);
    let lithology = vec3<f32>(biomeLithology(h(climate.a)));` : `let lithology = vec3<f32>(0.0, 1.0, 0.0);`}
    let mineral = clamp(0.5 + 0.6 * noise3(p * 0.013), 0.0, 1.0);
    var grain = lithology.x * vec3<f32>(0.103, 0.107, 0.111) + lithology.y * vec3<f32>(0.158, 0.158, 0.156)
        + lithology.z * mix(vec3<f32>(0.150, 0.123, 0.099), vec3<f32>(0.204, 0.168, 0.134), mineral);
    let own = vec3<f32>(insertDraw.rockR, insertDraw.rockG, insertDraw.rockB);
    if (dot(own, vec3<f32>(1.0)) > 0.0) { grain = own * (0.85 + 0.3 * mineral); }
    // The terrain's own rock surface (terrainPass.wgsl.js cliffAt): its cliff texture projected from the side the face
    // looks to most, as the terrain's rock faces have it; its tint and its relief. The same rock as the slopes beside.
    let distance = length(v.rel);
    let dg = dpdx(v.ground);
    let eg = dpdy(v.ground);
    let qg = vec3<f32>(v.ground.xy + v.face, v.ground.z);
    let facing = abs(vec3<f32>(dot(n, normalize(v.ud)), dot(n, normalize(v.vd)), 0.8 * dot(n, up)));
    // All three projections, blended by how squarely the face looks along each (one chosen by the largest stretched
    // the texture on faces between two axes and drew seams where the choice switched: "smeared textures", 2026-12-21).
    // A projection's weight under 3 % is skipped.
    var wts = facing * facing;
    wts = wts * wts;
    wts = wts / max(wts.x + wts.y + wts.z, 1.0e-6);
    var tint = 0.0;
    var grad = vec3<f32>(0.0);
    if (wts.z > 0.03) { let c = cliffAt(Side(v.ground.xy, qg.xy, dg.xy, eg.xy, h3(v.ud), h3(v.vd), 91.0), distance); tint += wts.z * f32(c.tint); grad += wts.z * vec3<f32>(c.gradient); }
    if (wts.x > 0.03) { let c = cliffAt(Side(v.ground.yz, qg.yz, dg.yz, eg.yz, h3(v.vd), h3(up), 0.0), distance); tint += wts.x * f32(c.tint); grad += wts.x * vec3<f32>(c.gradient); }
    if (wts.y > 0.03) { let c = cliffAt(Side(v.ground.xz, qg.xz, dg.xz, eg.xz, h3(v.ud), h3(up), 517.0), distance); tint += wts.y * f32(c.tint); grad += wts.y * vec3<f32>(c.gradient); }
    let kept = select(0.0, wts.z, wts.z > 0.03) + select(0.0, wts.x, wts.x > 0.03) + select(0.0, wts.y, wts.y > 0.03);
    tint /= max(kept, 1.0e-6);
    grad /= max(kept, 1.0e-6);
    n = normalize(n - 0.6 * grad);
    let rock = grain * (0.66 + 0.76 * tint) * (0.75 + 0.5 * v.material.z) * (1.0 + 0.15 * mottle);
    let scree = grain * 1.15 * (1.0 + 0.35 * mottle);
    let albedo = mix(rock, scree, v.material.y);
    // Lit as the terrain is (lightAt: sun, sky, bounce and the night's floor; and the moon), under its shadows here.
    let light = vec3<f32>(lightAt(h3(n), h3(n), h3(up), h3(frame.sunDir), h3(frame.sun), h3(frame.ambient), h(1.0), h(0.0), h2(v.land)));
    var carved = albedo * (light + frame.moonColor * frame.moonIntensity * max(dot(n, frame.moonDir), 0.0));
    if (distance > air.sun.x) { carved = throughAir(carved, v.height, distance, -v.rel / max(distance, 0.01), frame.sunDir, v.sunlight); }
    // the original ground where it is left: the terrain's look, so the two meet unseen. Where the feature decides
    // its land share (crispLand: turf lying on rock), its edge sharp at the half share, antialiased: over a metre's
    // triangle the soft ramp drew the turf's edge as a blur (low knobs read as decals).
    let soft = smoothstep(0.35, 0.95, v.material.x);
    let fw = max(fwidth(v.material.x), 0.02);
    let land = select(soft, smoothstep(0.5 - fw, 0.5 + fw, v.material.x), (insertDraw.theme & 256u) != 0u);
    return vec4<f32>(mix(carved, terrain, land), 1.0);
}
`;
}
