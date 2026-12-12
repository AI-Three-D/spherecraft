// The insert mesher: Surface Nets on a grid that follows the ground.
//
// The grid's columns are the terrain's own vertices at the mesh's depth, and
// its levels are heights above the ground of each column. Where nothing is
// carved the surface is therefore level in the grid: exactly one vertex per
// cell, at a known level ("zero"). That is what makes the join simple. The
// rim's vertices are the terrain's, by reference, and a triangle fan ties
// each to the one vertex of every insert cell around it.
//
// The grid is meshed in blocks of BLOCK × BLOCK columns that append to shared
// buffers. A block repeats the vertices of the cells just outside its lower
// edges. They come from the same grid coordinates and the same data, so both
// copies are identical and blocks join without any stitching.
//
// The surface itself is a generator's (features/index.js).

import { SAMPLE_HEIGHT_WGSL } from '../../core/renderer/terrain/shaders/webgpu/terrainChunkVertexShaderBuilder.js';
import { FEATURE_NOISE_WGSL } from '../features/noise.wgsl.js';
import { FRAME_WGSL } from '../patchFrame.js';
import { CELL_INSIDE, COLUMN_PLAIN, NO_RIM } from './insertRim.js';

export const BLOCK = 64;
/** Samples per block side: one ring of cells below, one sample past the end. */
export const BLOCK_SAMPLES = BLOCK + 2;
export const BLOCK_CELLS = BLOCK + 1;
/** Bytes per vertex (InsertVertex). */
export const VERTEX_BYTES = 32;
export const BUILD_BYTES = 160;
/** Set in InsertVertex.material: this is a rim vertex, a reference to a terrain vertex. */
export const VERTEX_IS_RIM = 0x80000000;

export const INSERT_VERTEX_WGSL = /* wgsl */`
// A mesh vertex, or (material bit 31) a reference to a terrain vertex: then
// position holds the bits of the tile's index in the region table and the
// vertex in that tile's grid.
struct InsertVertex {
    position: vec3<f32>,        // relative to the patch frame's anchor, metres
    normal: u32,                // octahedral, snorm 2x16
    fine: vec2<f32>,            // fine units from the hole's origin
    height: f32,                // above the planet radius, metres
    material: u32,              // unorm 4x8: original ground, loose ground, rock tint; bit 31 = rim
}
`;

/** Heights of the terrain's vertices under the patch, from the tiles' own height textures. */
export function buildInsertHeightsWGSL({ segments = 128 } = {}) {
    return /* wgsl */`
struct Params {
    originX: i32, originY: i32,     // the first column, fine units from the tile table's corner
    cellFine: i32, spanFine: i32,   // at this depth
    columnsX: u32, columnsY: u32,
    tableW: i32, tableH: i32,
    heightScale: f32, anchorHeight: f32,
    useAtlasMode: f32, pad: f32,
}
@group(0) @binding(0) var<uniform> uniforms: Params;
@group(0) @binding(1) var heightTexture: texture_2d_array<f32>;
@group(0) @binding(2) var<storage, read> tileLayers: array<i32>;   // -1: not part of the region
@group(0) @binding(3) var<storage, read_write> columns: array<f32>;

fn loadHeightTex(coord: vec2<i32>, layer: i32) -> f32 {
    return textureLoad(heightTexture, coord, layer, 0).r;
}
${SAMPLE_HEIGHT_WGSL}

fn layerOf(t: vec2<i32>) -> i32 {
    if (t.x < 0 || t.y < 0 || t.x >= uniforms.tableW || t.y >= uniforms.tableH) { return -1; }
    return tileLayers[t.y * uniforms.tableW + t.x];
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= uniforms.columnsX || id.y >= uniforms.columnsY) { return; }
    let p = vec2<i32>(uniforms.originX, uniforms.originY) + vec2<i32>(id.xy) * uniforms.cellFine;
    // A vertex on a tile's edge belongs to several tiles: take the first that is there.
    let t = p / uniforms.spanFine;
    let on = p % uniforms.spanFine == vec2<i32>(0);
    var height = 0.0;
    for (var k = 0; k < 4; k++) {
        let back = vec2<i32>(k & 1, k >> 1u);
        if ((back.x == 1 && !on.x) || (back.y == 1 && !on.y)) { continue; }
        let tile = t - back;
        let layer = layerOf(tile);
        if (layer < 0) { continue; }
        let uv = vec2<f32>((p - tile * uniforms.spanFine) / uniforms.cellFine) / ${segments}.0;
        height = sampleHeightChunkLocal(uv, vec2<f32>(0.0), 1.0, layer) * uniforms.heightScale - uniforms.anchorHeight;
        break;
    }
    columns[id.y * uniforms.columnsX + id.x] = height;
}
`;
}

/** Turns the number of crossed cells into an indirect dispatch of placeVertices. */
export const INSERT_ARGS_WGSL = /* wgsl */`
struct Counters { vertices: u32, indices: u32, crossed: u32, pad: u32 }
@group(0) @binding(0) var<storage, read_write> counters: Counters;
@group(0) @binding(1) var<storage, read_write> dispatchArgs: array<u32, 3>;
@compute @workgroup_size(1)
fn main() {
    dispatchArgs[0] = (counters.crossed + 63u) / 64u;
    dispatchArgs[1] = 1u;
    dispatchArgs[2] = 1u;
}
`;

/** The mesher for one generator: entry points sampleField, findCells, placeVertices (indirect) and connect. */
export function buildInsertMeshWGSL(generator) {
    return /* wgsl */`
struct Build {
    blockX: i32, blockY: i32,       // first column of this block
    cellsX: i32, cellsY: i32,       // insert size in cells
    levels: i32, zero: i32,         // cells up the grid; the one the plain ground runs through
    cellFine: f32, cell: f32,       // cell size in fine units and metres
    vertexCapacity: u32, indexCapacity: u32,
    groundOffset: u32, pad0: u32,   // where the original ground's grid starts in featureData
    groundW: i32, groundH: i32,
    groundStep: f32, anchorHeight: f32,
    groundX: f32, groundY: f32,     // first point of that grid, metres from the patch centre
    anchorX: f32, anchorY: f32,     // the frame's anchor, fine units from the hole's origin
    frame: PatchFrame,
}
struct FeatureParams {
${generator.uniforms.map(name => `    ${name}: f32,`).join('\n')}
}
struct Counters { vertices: atomic<u32>, indices: atomic<u32>, crossed: atomic<u32>, pad: u32 }

${FRAME_WGSL}
${INSERT_VERTEX_WGSL}

@group(0) @binding(0) var<uniform> build: Build;
@group(0) @binding(1) var<uniform> feature: FeatureParams;
@group(0) @binding(2) var<storage, read> featureData: array<f32>;      // the generator's table, then the original ground
@group(0) @binding(3) var<storage, read> columns: array<f32>;          // drawn ground, metres above the anchor
@group(0) @binding(4) var<storage, read> columnInfo: array<u32>;       // insertRim.js
@group(0) @binding(5) var<storage, read_write> field: array<f32>;
@group(0) @binding(6) var<storage, read_write> cellVertex: array<u32>;   // per cell; then the block's list of crossed cells
@group(0) @binding(7) var<storage, read_write> counters: Counters;
@group(0) @binding(8) var<storage, read_write> vertices: array<InsertVertex>;
@group(0) @binding(9) var<storage, read_write> indices: array<u32>;

const NONE: u32 = 0xffffffffu;
const SAMPLES: i32 = ${BLOCK_SAMPLES};
const CELLS: i32 = ${BLOCK_CELLS};

// A point to evaluate, in metres. 'ground' is the smoothed original ground,
// the same at every depth; 'above' is measured from the ground as drawn at
// this depth, with its fine detail.
struct FeaturePoint {
    pos: vec3<f32>,             // x, y from the patch centre; z above the anchor
    ground: f32,
    above: f32,
    cell: f32,
}
fn featureTable(i: u32) -> f32 { return featureData[i]; }

${FEATURE_NOISE_WGSL}
${generator.wgsl}

fn columnIndex(i: i32, j: i32) -> i32 { return j * (build.cellsX + 1) + i; }
fn infoAt(i: i32, j: i32) -> u32 {
    if (i < 0 || j < 0 || i > build.cellsX || j > build.cellsY) { return ${NO_RIM}u | ${COLUMN_PLAIN}u; }
    return columnInfo[columnIndex(i, j)];
}
fn cellInside(i: i32, j: i32) -> bool { return (infoAt(i, j) & ${CELL_INSIDE}u) != 0u; }
fn columnPlain(i: i32, j: i32) -> bool { return (infoAt(i, j) & ${COLUMN_PLAIN}u) != 0u; }

// Drawn ground between the columns (g in cells).
fn drawnGround(g: vec2<f32>) -> f32 {
    let last = vec2<i32>(build.cellsX - 1, build.cellsY - 1);
    let i = clamp(vec2<i32>(floor(g)), vec2<i32>(0), last);
    let f = clamp(g - vec2<f32>(i), vec2<f32>(0.0), vec2<f32>(1.0));
    let a = columnIndex(i.x, i.y);
    let b = a + build.cellsX + 1;
    return mix(mix(columns[a], columns[a + 1], f.x), mix(columns[b], columns[b + 1], f.x), f.y);
}
fn originalGround(p: vec2<f32>) -> f32 {
    let last = vec2<f32>(f32(build.groundW), f32(build.groundH)) - 1.001;
    let g = clamp((p - vec2<f32>(build.groundX, build.groundY)) / build.groundStep, vec2<f32>(0.0), last);
    let i = vec2<u32>(g);
    let f = g - vec2<f32>(i);
    let a = build.groundOffset + i.y * u32(build.groundW) + i.x;
    let b = a + u32(build.groundW);
    return mix(mix(featureData[a], featureData[a + 1u], f.x), mix(featureData[b], featureData[b + 1u], f.x), f.y);
}

// g: columns (x, y in cells); above: metres over the drawn ground.
fn pointAt(g: vec2<f32>, above: f32) -> FeaturePoint {
    var p: FeaturePoint;
    let xy = (g - 0.5 * vec2<f32>(f32(build.cellsX), f32(build.cellsY))) * build.cell;
    p.pos = vec3<f32>(xy, drawnGround(g) + above);
    p.ground = originalGround(xy);
    p.above = above;
    p.cell = build.cell;
    return p;
}
fn solidAt(g: vec2<f32>, above: f32) -> f32 { return featureSolid(pointAt(g, above)); }
// The same at a height over the anchor, so steps along x and y stay level.
fn solidAtLevel(g: vec2<f32>, z: f32) -> f32 { return solidAt(g, z - drawnGround(g)); }

fn levelAbove(k: i32) -> f32 { return (f32(k - build.zero) - 0.5) * build.cell; }

// Block-local lookups: i, j from -1 (the ring below the block).
fn fieldIndex(i: i32, j: i32, k: i32) -> i32 { return (k * SAMPLES + j + 1) * SAMPLES + i + 1; }
fn cellIndex(i: i32, j: i32, k: i32) -> i32 { return (k * CELLS + j + 1) * CELLS + i + 1; }

@compute @workgroup_size(4, 4, 4)
fn sampleField(@builtin(global_invocation_id) id: vec3<u32>) {
    let at = vec3<i32>(id);
    if (at.x >= SAMPLES || at.y >= SAMPLES || at.z > build.levels) { return; }
    let i = at.x - 1;
    let j = at.y - 1;
    let gi = build.blockX + i;
    let gj = build.blockY + j;
    var d = levelAbove(at.z);
    let outside = gi < 0 || gj < 0 || gi > build.cellsX || gj > build.cellsY;
    if (!outside && !columnPlain(gi, gj)) {
        d = solidAt(vec2<f32>(f32(gi), f32(gj)), d);
        // The grid ends in rock below and in air above.
        if (at.z == 0) { d = min(d, -0.001); }
        if (at.z == build.levels) { d = max(d, 0.001); }
    }
    // Never exactly zero: a sample is in rock or in air.
    field[fieldIndex(i, j, at.z)] = select(d, 1.0e-5, abs(d) < 1.0e-5);
}

fn sampleOf(c: vec3<i32>, corner: i32) -> f32 {
    return field[fieldIndex(c.x + (corner & 1), c.y + ((corner >> 1u) & 1), c.z + (corner >> 2u))];
}

// Where the surface crosses the edge between two samples, as a fraction. The
// field is not linear between samples (ledges, joints), so the crossing is
// narrowed down on the real field.
fn crossing(a: vec3<i32>, b: vec3<i32>, da: f32, db: f32) -> f32 {
    var lo = 0.0;
    var hi = 1.0;
    var flo = da;
    var fhi = db;
    var t = da / (da - db);
    let ga = vec2<f32>(f32(build.blockX + a.x), f32(build.blockY + a.y));
    let gb = vec2<f32>(f32(build.blockX + b.x), f32(build.blockY + b.y));
    if (columnPlain(i32(ga.x), i32(ga.y)) && columnPlain(i32(gb.x), i32(gb.y))) { return t; }
    let ha = levelAbove(a.z);
    let hb = levelAbove(b.z);
    let za = drawnGround(ga) + ha;
    let zb = drawnGround(gb) + hb;
    for (var n = 0; n < 2; n++) {
        let g = mix(ga, gb, t);
        // Edges along x or y join points at the same height over their own ground.
        let f = solidAt(g, mix(za, zb, t) - drawnGround(g));
        if ((f < 0.0) == (flo < 0.0)) { lo = t; flo = f; } else { hi = t; fhi = f; }
        let s = clamp(flo / (flo - fhi), 0.1, 0.9);
        t = mix(lo, hi, s);
    }
    return t;
}

fn octEncode(n: vec3<f32>) -> vec2<f32> {
    let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
    let folded = (1.0 - abs(p.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), p >= vec2<f32>(0.0));
    return select(p, folded, n.z < 0.0);
}

const EDGES = array<vec2<i32>, 12>(
    vec2<i32>(0, 1), vec2<i32>(2, 3), vec2<i32>(4, 5), vec2<i32>(6, 7),
    vec2<i32>(0, 2), vec2<i32>(1, 3), vec2<i32>(4, 6), vec2<i32>(5, 7),
    vec2<i32>(0, 4), vec2<i32>(1, 5), vec2<i32>(2, 6), vec2<i32>(3, 7));

fn listStart() -> i32 { return CELLS * CELLS * build.levels; }

// The cells the surface passes through. They are few and scattered, and
// placing their vertices is the expensive part, so they are listed first and
// then worked through without gaps.
@compute @workgroup_size(4, 4, 4)
fn findCells(@builtin(global_invocation_id) id: vec3<u32>) {
    let at = vec3<i32>(id);
    if (at.x >= CELLS || at.y >= CELLS || at.z >= build.levels) { return; }
    let c = vec3<i32>(at.x - 1, at.y - 1, at.z);
    let slot = cellIndex(c.x, c.y, c.z);
    cellVertex[slot] = NONE;
    if (!cellInside(build.blockX + c.x, build.blockY + c.y)) { return; }
    var solid = 0;
    for (var k = 0; k < 8; k++) { solid += select(0, 1, sampleOf(c, k) < 0.0); }
    if (solid == 0 || solid == 8) { return; }
    cellVertex[slot] = atomicAdd(&counters.vertices, 1u);
    cellVertex[listStart() + i32(atomicAdd(&counters.crossed, 1u))] = id.x | (id.y << 8u) | (id.z << 16u);
}

@compute @workgroup_size(64)
fn placeVertices(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= atomicLoad(&counters.crossed)) { return; }
    let packed = cellVertex[listStart() + i32(id.x)];
    let c = vec3<i32>(i32(packed & 255u) - 1, i32((packed >> 8u) & 255u) - 1, i32(packed >> 16u));
    let index = cellVertex[cellIndex(c.x, c.y, c.z)];
    if (index >= build.vertexCapacity) { return; }
    let gi = build.blockX + c.x;
    let gj = build.blockY + c.y;
    var d: array<f32, 8>;
    for (var k = 0; k < 8; k++) { d[k] = sampleOf(c, k); }

    var sum = vec3<f32>(0.0);
    var count = 0.0;
    for (var e = 0; e < 12; e++) {
        let pair = EDGES[e];
        let da = d[pair.x];
        let db = d[pair.y];
        if ((da < 0.0) == (db < 0.0)) { continue; }
        let a = vec3<i32>(pair.x & 1, (pair.x >> 1u) & 1, pair.x >> 2u);
        let b = vec3<i32>(pair.y & 1, (pair.y >> 1u) & 1, pair.y >> 2u);
        let t = crossing(c + a, c + b, da, db);
        sum += mix(vec3<f32>(a), vec3<f32>(b), t);
        count += 1.0;
    }
    let local = sum / count;
    let g = vec2<f32>(f32(gi), f32(gj)) + local.xy;
    let above = levelAbove(c.z) + local.z * build.cell;
    let p = pointAt(g, above);

    // Gradient from the corners of a tetrahedron: four evaluations.
    let h = 0.35;                                   // of a cell
    let hm = h * build.cell;
    let d0 = solidAtLevel(g + vec2<f32>(h, -h), p.pos.z - hm);
    let d1 = solidAtLevel(g + vec2<f32>(-h, -h), p.pos.z + hm);
    let d2 = solidAtLevel(g + vec2<f32>(-h, h), p.pos.z - hm);
    let d3 = solidAtLevel(g + vec2<f32>(h, h), p.pos.z + hm);
    let gradient = vec3<f32>(d0 - d1 - d2 + d3, -d0 - d1 + d2 + d3, -d0 + d1 - d2 + d3);
    let n = normalize(gradient + vec3<f32>(0.0, 0.0, 1.0e-6));
    let fine = g * build.cellFine;
    let placed = framePosition(build.frame, fine - vec2<f32>(build.anchorX, build.anchorY), p.pos.z);

    // Still the original ground where the surface has not moved from it, and where it only wore down a little and stayed level.
    let worn = smoothstep(0.75, 0.95, n.z);
    let untouched = 1.0 - smoothstep(mix(0.08, 0.7, worn), mix(0.6, 2.2, worn), abs(above));
    let m = featureMaterial(p, n.z);
    var v: InsertVertex;
    v.position = placed.position;
    v.normal = pack2x16snorm(octEncode(frameNormal(build.frame, placed.up, n)));
    v.fine = fine;
    v.height = p.pos.z + build.anchorHeight;
    v.material = pack4x8unorm(vec4<f32>(untouched, m, 0.0));

    vertices[index] = v;
}

fn vertexOf(i: i32, j: i32, k: i32) -> u32 {
    if (k < 0 || k >= build.levels) { return NONE; }
    return cellVertex[cellIndex(i, j, k)];
}

fn triangle(a: u32, b: u32, c: u32) {
    let at = atomicAdd(&counters.indices, 3u);
    if (at + 3u > build.indexCapacity) { return; }
    indices[at] = a;
    indices[at + 1u] = b;
    indices[at + 2u] = c;
}

// Four cells around a grid edge, counter-clockwise seen from its far end.
// The terrain's triangles wind clockwise seen from above, so an edge leading
// from rock into air is wound backwards.
fn quad(a: u32, b: u32, c: u32, d: u32, outward: bool) {
    if (a == NONE || b == NONE || c == NONE || d == NONE) { return; }
    if (max(max(a, b), max(c, d)) >= build.vertexCapacity) {
        _ = atomicAdd(&counters.indices, 6u);       // keep counting: the build is repeated with more room
        return;
    }
    let ac = vertices[a].position - vertices[c].position;
    let bd = vertices[b].position - vertices[d].position;
    if (dot(ac, ac) <= dot(bd, bd)) {
        if (outward) { triangle(a, c, b); triangle(a, d, c); } else { triangle(a, b, c); triangle(a, c, d); }
    } else {
        if (outward) { triangle(b, a, d); triangle(b, d, c); } else { triangle(b, d, a); triangle(b, c, d); }
    }
}

@compute @workgroup_size(4, 4, 4)
fn connect(@builtin(global_invocation_id) id: vec3<u32>) {
    if (all(id == vec3<u32>(0u))) { atomicStore(&counters.crossed, 0u); }     // for the next block
    let at = vec3<i32>(id);
    if (at.x >= ${BLOCK} || at.y >= ${BLOCK} || at.z >= build.levels) { return; }
    let i = at.x;
    let j = at.y;
    let k = at.z;
    let gi = build.blockX + i;
    let gj = build.blockY + j;
    if (gi > build.cellsX || gj > build.cellsY) { return; }

    let d = field[fieldIndex(i, j, k)] < 0.0;
    let dx = field[fieldIndex(i + 1, j, k)] < 0.0;
    let dy = field[fieldIndex(i, j + 1, k)] < 0.0;
    let dz = field[fieldIndex(i, j, k + 1)] < 0.0;
    if (d != dx) {
        quad(vertexOf(i, j - 1, k - 1), vertexOf(i, j, k - 1), vertexOf(i, j, k), vertexOf(i, j - 1, k), d);
    }
    if (d != dy) {
        quad(vertexOf(i - 1, j, k - 1), vertexOf(i - 1, j, k), vertexOf(i, j, k), vertexOf(i, j, k - 1), d);
    }
    if (d != dz) {
        quad(vertexOf(i - 1, j - 1, k), vertexOf(i, j - 1, k), vertexOf(i, j, k), vertexOf(i - 1, j, k), d);
    }

    // The join: once per column, at the level of the plain ground.
    if (k != build.zero) { return; }
    let rim = infoAt(gi, gj) & ${NO_RIM}u;
    if (rim == ${NO_RIM}u) { return; }
    let around = array<u32, 4>(vertexOf(i - 1, j - 1, k), vertexOf(i, j - 1, k), vertexOf(i, j, k), vertexOf(i - 1, j, k));
    for (var n = 0; n < 4; n++) {
        let a = around[n];
        let b = around[(n + 1) & 3];
        if (a != NONE && b != NONE) { triangle(rim, b, a); }
    }
    // Rim edges towards +x and +y: the terrain is on one side, one insert cell on the other.
    let left = around[3];
    let here = around[2];
    let below = around[1];
    if ((here == NONE) != (below == NONE)) {
        let next = infoAt(gi + 1, gj) & ${NO_RIM}u;
        if (next != ${NO_RIM}u) {
            if (here != NONE) { triangle(rim, here, next); } else { triangle(rim, next, below); }
        }
    }
    if ((here == NONE) != (left == NONE)) {
        let next = infoAt(gi, gj + 1) & ${NO_RIM}u;
        if (next != ${NO_RIM}u) {
            if (here != NONE) { triangle(rim, next, here); } else { triangle(rim, left, next); }
        }
    }
}
`;
}
