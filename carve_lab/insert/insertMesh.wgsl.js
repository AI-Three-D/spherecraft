// The insert mesher: Surface Nets in cubes of SEGMENT³ cells.
//
// The cubes form a fixed grid: in plan they line up with the quadtree (a
// tile is 2 × 2 of them), in height they count from the planet's radius. So a
// cube's content depends only on where it is, and cubes of one depth nest in
// those of the next coarser one. Each becomes one segment.
//
// A cube repeats the vertices of the cells just outside its lower faces.
// Both copies come from the same grid coordinates and the same data, and are
// stored on the same fixed grid of 1/512 cell, so they are identical and
// cubes join without any stitching.
//
// The join to the terrain. The rim's vertices are the terrain's, by
// reference. Columns on the rim carry the plain ground, so between two
// neighbouring rim columns the surface runs through one chain of cells,
// longer on steep ground. Fans from the rim vertices tie the chain to the
// terrain's edge (see connect).
//
// The surface itself is a generator's (features/index.js).

import { SAMPLE_HEIGHT_WGSL } from '../../core/renderer/terrain/shaders/webgpu/terrainChunkVertexShaderBuilder.js';
import { FEATURE_NOISE_WGSL } from '../features/noise.wgsl.js';
import { FRAME_WGSL } from '../patchFrame.js';
import { CELL_INSIDE, COLUMN_PLAIN, NO_RIM } from './insertRim.js';

/** Cells along a cube's edge. */
export const SEGMENT = 64;
/** Samples per cube edge: one ring of cells below, one sample past the end. */
export const CUBE_SAMPLES = SEGMENT + 2;
export const CUBE_CELLS = SEGMENT + 1;
/** Steps per cell of stored vertex positions. */
export const STEPS = 512;
/** Bytes per vertex: three words, packed by packVertex/packRim below. */
export const VERTEX_BYTES = 12;
/** Bytes of InsertSegment. */
export const SEGMENT_BYTES = 16;
export const BUILD_BYTES = 160;

// Vertex words:
//   0  x | y << 16          steps from one cell below the cube's corner; x = 0xffff marks a rim vertex
//   1  z | ground << 16 | loose << 24          (original ground and loose ground, unorm8)
//   2  normal, octahedral 2 × 12 bits | rock tint << 24
// Rim vertex (a reference to a terrain vertex):
//   0  0xffff | column x << 16 | column y << 24          columns from the cube's corner
//   1  vertex in the tile's grid | tile in the region table << 16
export const INSERT_VERTEX_WGSL = /* wgsl */`
struct InsertSegment {
    origin: vec2<i32>,          // the cube's corner, fine units from the hole's origin
    level: i32,                 // its lowest level, cells above the planet's radius
    firstVertex: u32,
}
struct InsertVertex {
    isRim: bool,
    cells: vec3<f32>,           // from the cube's corner, in cells (a rim vertex has no z)
    material: vec3<f32>,        // original ground, loose ground, rock tint
    normal: vec3<f32>,
    tile: u32,                  // rim only
    gridVertex: u32,
}
fn octEncode(n: vec3<f32>) -> vec2<f32> {
    let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
    let folded = (1.0 - abs(p.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), p >= vec2<f32>(0.0));
    return select(p, folded, n.z < 0.0);
}
fn octDecode(e: vec2<f32>) -> vec3<f32> {
    var n = vec3<f32>(e, 1.0 - abs(e.x) - abs(e.y));
    let t = max(-n.z, 0.0);
    n.x += select(t, -t, n.x >= 0.0);
    n.y += select(t, -t, n.y >= 0.0);
    return normalize(n);
}
fn packVertex(steps: vec3<u32>, normal: vec3<f32>, material: vec3<f32>) -> vec3<u32> {
    let m = vec3<u32>(clamp(material, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0 + 0.5);
    let o = vec2<u32>(clamp(octEncode(normal) * 0.5 + 0.5, vec2<f32>(0.0), vec2<f32>(1.0)) * 4095.0 + 0.5);
    return vec3<u32>(steps.x | (steps.y << 16u), steps.z | (m.x << 16u) | (m.y << 24u), o.x | (o.y << 12u) | (m.z << 24u));
}
fn packRim(column: vec2<u32>, tile: u32, gridVertex: u32) -> vec3<u32> {
    return vec3<u32>(0xffffu | (column.x << 16u) | (column.y << 24u), gridVertex | (tile << 16u), 0u);
}
fn unpackVertex(w: vec3<u32>) -> InsertVertex {
    var v: InsertVertex;
    v.isRim = (w.x & 0xffffu) == 0xffffu;
    if (v.isRim) {
        v.cells = vec3<f32>(f32((w.x >> 16u) & 255u), f32(w.x >> 24u), 0.0);
        v.gridVertex = w.y & 0xffffu;
        v.tile = w.y >> 16u;
        v.material = vec3<f32>(1.0, 0.0, 0.5);
        return v;
    }
    v.cells = vec3<f32>(f32(w.x & 0xffffu), f32(w.x >> 16u), f32(w.y & 0xffffu)) / ${STEPS}.0 - 1.0;
    v.material = vec3<f32>(f32((w.y >> 16u) & 255u), f32(w.y >> 24u), f32(w.z >> 24u)) / 255.0;
    v.normal = octDecode(vec2<f32>(f32(w.z & 4095u), f32((w.z >> 12u) & 4095u)) / 4095.0 * 2.0 - 1.0);
    return v;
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

/** Bookkeeping between a cube's passes: entry points beginCube (notes where its output starts) and sizePlacing (an indirect dispatch over the cells the surface crosses). */
export const INSERT_CONTROL_WGSL = /* wgsl */`
struct Counters { vertices: u32, indices: u32, crossed: u32, firstVertex: u32 }
@group(0) @binding(0) var<uniform> build: array<vec4<u32>, 2>;         // the start of Build
@group(0) @binding(1) var<storage, read_write> counters: Counters;
@group(0) @binding(2) var<storage, read_write> dispatchArgs: array<u32, 3>;
@group(0) @binding(3) var<storage, read_write> starts: array<vec2<u32>>;   // per cube: first vertex, first index
@compute @workgroup_size(1)
fn beginCube() {
    starts[build[1].z] = vec2<u32>(counters.vertices, counters.indices);
    counters.firstVertex = counters.vertices;
    counters.crossed = 0u;
}
@compute @workgroup_size(1)
fn sizePlacing() {
    dispatchArgs[0] = (counters.crossed + 63u) / 64u;
    dispatchArgs[1] = 1u;
    dispatchArgs[2] = 1u;
}
`;

/** The mesher for one generator: entry points sampleField, findCells, placeVertices (indirect), placeRim and connect. */
export function buildInsertMeshWGSL(generator) {
    return /* wgsl */`
struct Build {
    cornerX: i32, cornerY: i32,     // the cube's first column, counted from the hole's
    level: i32,                     // its first level, cells above the planet's radius
    anchorHeight: f32,
    cellsX: i32, cellsY: i32,       // the hole's size in cells
    cube: u32,                      // number of this cube in the build
    rimStart: i32,                  // where the rim's references start in columnInfo
    cellFine: f32, cell: f32,       // cell size in fine units and metres
    vertexCapacity: u32, indexCapacity: u32,
    groundOffset: u32,              // where the original ground's grid starts in featureData
    groundW: i32, groundH: i32, groundStep: f32,
    groundX: f32, groundY: f32,     // first point of that grid, metres from the patch centre
    anchorX: f32, anchorY: f32,     // the frame's anchor, fine units from the hole's origin
    frame: PatchFrame,
}
struct FeatureParams {
${generator.uniforms.map(name => `    ${name}: f32,`).join('\n')}
}
struct Counters { vertices: atomic<u32>, indices: atomic<u32>, crossed: atomic<u32>, firstVertex: u32 }

${FRAME_WGSL}
${INSERT_VERTEX_WGSL}

@group(0) @binding(0) var<uniform> build: Build;
@group(0) @binding(1) var<uniform> feature: FeatureParams;
@group(0) @binding(2) var<storage, read> featureData: array<f32>;      // the generator's table, then the original ground
@group(0) @binding(3) var<storage, read> columns: array<f32>;          // drawn ground, metres above the anchor
@group(0) @binding(4) var<storage, read> columnInfo: array<u32>;       // insertRim.js
@group(0) @binding(5) var<storage, read_write> field: array<f32>;
@group(0) @binding(6) var<storage, read_write> cellVertex: array<u32>;   // per cell; the cube's list of crossed cells; its rim vertices per column
@group(0) @binding(7) var<storage, read_write> counters: Counters;
@group(0) @binding(8) var<storage, read_write> vertices: array<u32>;         // three words each
@group(0) @binding(9) var<storage, read_write> indices: array<u32>;          // two 16-bit indices per word, from the cube's first vertex

const NONE: u32 = 0xffffffffu;
const SAMPLES: i32 = ${CUBE_SAMPLES};
const CELLS: i32 = ${CUBE_CELLS};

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

// g: columns, in cells; z: metres above the anchor.
fn pointAt(g: vec2<f32>, z: f32) -> FeaturePoint {
    var p: FeaturePoint;
    let xy = (g - 0.5 * vec2<f32>(f32(build.cellsX), f32(build.cellsY))) * build.cell;
    p.pos = vec3<f32>(xy, z);
    p.ground = originalGround(xy);
    p.above = z - drawnGround(g);
    p.cell = build.cell;
    return p;
}
fn solidAt(g: vec2<f32>, z: f32) -> f32 { return featureSolid(pointAt(g, z)); }

// Height of a level (counted from the cube's first) above the anchor.
fn levelZ(k: i32) -> f32 { return f32(build.level + k) * build.cell - build.anchorHeight; }

// Lookups in the cube: i, j, k from -1 (the ring below it).
fn fieldIndex(c: vec3<i32>) -> i32 { return ((c.z + 1) * SAMPLES + c.y + 1) * SAMPLES + c.x + 1; }
fn cellIndex(c: vec3<i32>) -> i32 { return ((c.z + 1) * CELLS + c.y + 1) * CELLS + c.x + 1; }

@compute @workgroup_size(4, 4, 4)
fn sampleField(@builtin(global_invocation_id) id: vec3<u32>) {
    let at = vec3<i32>(id);
    if (any(at >= vec3<i32>(SAMPLES))) { return; }
    let c = at - 1;
    let gi = build.cornerX + c.x;
    let gj = build.cornerY + c.y;
    var d = 1.0;
    if (gi >= 0 && gj >= 0 && gi <= build.cellsX && gj <= build.cellsY) {
        let z = levelZ(c.z);
        if (columnPlain(gi, gj)) {
            d = z - columns[columnIndex(gi, gj)];
        } else {
            d = solidAt(vec2<f32>(f32(gi), f32(gj)), z);
        }
    }
    // Never exactly zero: a sample is in rock or in air.
    field[fieldIndex(c)] = select(d, 1.0e-5, abs(d) < 1.0e-5);
}

fn sampleOf(c: vec3<i32>, corner: i32) -> f32 {
    return field[fieldIndex(c + vec3<i32>(corner & 1, (corner >> 1u) & 1, corner >> 2u))];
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
    let ga = vec2<f32>(f32(build.cornerX + a.x), f32(build.cornerY + a.y));
    let gb = vec2<f32>(f32(build.cornerX + b.x), f32(build.cornerY + b.y));
    if (columnPlain(i32(ga.x), i32(ga.y)) && columnPlain(i32(gb.x), i32(gb.y))) { return t; }
    let za = levelZ(a.z);
    let zb = levelZ(b.z);
    for (var n = 0; n < 2; n++) {
        let f = solidAt(mix(ga, gb, t), mix(za, zb, t));
        if ((f < 0.0) == (flo < 0.0)) { lo = t; flo = f; } else { hi = t; fhi = f; }
        let s = clamp(flo / (flo - fhi), 0.1, 0.9);
        t = mix(lo, hi, s);
    }
    return t;
}

const EDGES = array<vec2<i32>, 12>(
    vec2<i32>(0, 1), vec2<i32>(2, 3), vec2<i32>(4, 5), vec2<i32>(6, 7),
    vec2<i32>(0, 2), vec2<i32>(1, 3), vec2<i32>(4, 6), vec2<i32>(5, 7),
    vec2<i32>(0, 4), vec2<i32>(1, 5), vec2<i32>(2, 6), vec2<i32>(3, 7));

fn listStart() -> i32 { return CELLS * CELLS * CELLS; }
fn rimSlot(i: i32, j: i32) -> i32 { return 2 * CELLS * CELLS * CELLS + j * CELLS + i; }

// Vertices are numbered from the cube's first.
fn newVertex() -> u32 { return atomicAdd(&counters.vertices, 1u) - counters.firstVertex; }
fn storeVertex(index: u32, words: vec3<u32>) {
    let at = counters.firstVertex + index;
    if (at >= build.vertexCapacity) { return; }
    vertices[at * 3u] = words.x;
    vertices[at * 3u + 1u] = words.y;
    vertices[at * 3u + 2u] = words.z;
}

// The cells the surface passes through. They are few and scattered, and
// placing their vertices is the expensive part, so they are listed first and
// then worked through without gaps.
@compute @workgroup_size(4, 4, 4)
fn findCells(@builtin(global_invocation_id) id: vec3<u32>) {
    let at = vec3<i32>(id);
    if (any(at >= vec3<i32>(CELLS))) { return; }
    let c = at - 1;
    let slot = cellIndex(c);
    cellVertex[slot] = NONE;
    if (!cellInside(build.cornerX + c.x, build.cornerY + c.y)) { return; }
    var solid = 0;
    for (var k = 0; k < 8; k++) { solid += select(0, 1, sampleOf(c, k) < 0.0); }
    if (solid == 0 || solid == 8) { return; }
    cellVertex[slot] = newVertex();
    cellVertex[listStart() + i32(atomicAdd(&counters.crossed, 1u))] = id.x | (id.y << 8u) | (id.z << 16u);
}

@compute @workgroup_size(64)
fn placeVertices(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= atomicLoad(&counters.crossed)) { return; }
    let packed = cellVertex[listStart() + i32(id.x)];
    let c = vec3<i32>(i32(packed & 255u), i32((packed >> 8u) & 255u), i32(packed >> 16u)) - 1;
    let index = cellVertex[cellIndex(c)];
    let gi = build.cornerX + c.x;
    let gj = build.cornerY + c.y;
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
    var local = sum / count;
    // Where the ground is untouched the vertex belongs exactly on it; the
    // average of the crossings is slightly off on bumpy ground.
    let column = vec2<f32>(f32(gi), f32(gj));
    let groundZ = drawnGround(column + local.xy);
    let z0 = levelZ(c.z);
    if (abs(z0 + local.z * build.cell - groundZ) < 0.5 * build.cell) {
        let plainCell = columnPlain(gi, gj) && columnPlain(gi + 1, gj) && columnPlain(gi, gj + 1) && columnPlain(gi + 1, gj + 1);
        if (plainCell || abs(solidAt(column + local.xy, groundZ)) < 1.0e-4) {
            local.z = clamp((groundZ - z0) / build.cell, 0.0, 1.0);
        }
    }
    let steps = vec3<u32>((c + 1) * ${STEPS}) + vec3<u32>(local * ${STEPS}.0 + 0.5);
    let g = column + local.xy;
    let p = pointAt(g, z0 + local.z * build.cell);

    // Gradient from the corners of a tetrahedron: four evaluations.
    let h = 0.35;                                   // of a cell
    let hm = h * build.cell;
    let d0 = solidAt(g + vec2<f32>(h, -h), p.pos.z - hm);
    let d1 = solidAt(g + vec2<f32>(-h, -h), p.pos.z + hm);
    let d2 = solidAt(g + vec2<f32>(-h, h), p.pos.z - hm);
    let d3 = solidAt(g + vec2<f32>(h, h), p.pos.z + hm);
    let gradient = vec3<f32>(d0 - d1 - d2 + d3, -d0 - d1 + d2 + d3, -d0 + d1 - d2 + d3);
    let n = normalize(gradient + vec3<f32>(0.0, 0.0, 1.0e-6));
    let placed = framePosition(build.frame, g * build.cellFine - vec2<f32>(build.anchorX, build.anchorY), p.pos.z);

    // Still the original ground where the surface has not moved from it, and where it only wore down a little and stayed level.
    let worn = smoothstep(0.75, 0.95, n.z);
    let untouched = 1.0 - smoothstep(mix(0.08, 0.7, worn), mix(0.6, 2.2, worn), abs(p.above));
    storeVertex(index, packVertex(steps, frameNormal(build.frame, placed.up, n), vec3<f32>(untouched, featureMaterial(p, n.z))));
}

// References to the terrain's vertices on this cube's part of the rim.
@compute @workgroup_size(8, 8)
fn placeRim(@builtin(global_invocation_id) id: vec3<u32>) {
    if (any(id.xy >= vec2<u32>(u32(CELLS)))) { return; }
    let i = i32(id.x);
    let j = i32(id.y);
    let rim = infoAt(build.cornerX + i, build.cornerY + j) & ${NO_RIM}u;
    if (rim == ${NO_RIM}u) {
        cellVertex[rimSlot(i, j)] = NONE;
        return;
    }
    let at = build.rimStart + i32(rim) * 2;
    let index = newVertex();
    cellVertex[rimSlot(i, j)] = index;
    storeVertex(index, packRim(id.xy, columnInfo[at], columnInfo[at + 1]));
}

fn vertexOf(i: i32, j: i32, k: i32) -> u32 { return cellVertex[cellIndex(vec3<i32>(i, j, k))]; }
fn rock(i: i32, j: i32, k: i32) -> bool { return field[fieldIndex(vec3<i32>(i, j, k))] < 0.0; }

// Two triangles at a time, so that 16-bit indices fill whole words.
fn pair(a: u32, b: u32, c: u32, d: u32, e: u32, f: u32) {
    let at = atomicAdd(&counters.indices, 6u);
    if (at + 6u > build.indexCapacity) { return; }
    let w = at / 2u;
    indices[w] = a | (b << 16u);
    indices[w + 1u] = c | (d << 16u);
    indices[w + 2u] = e | (f << 16u);
}
// Wound counter-clockwise seen from the far end of the grid edge it crosses.
// The terrain's triangles wind clockwise seen from above, so where the edge
// leads from rock into air the winding is reversed.
fn triangle(a: u32, b: u32, c: u32, outward: bool) {
    if (outward) { pair(a, c, b, b, b, b); } else { pair(a, b, c, c, c, c); }
}

fn stepsOf(v: u32) -> vec3<f32> {
    let at = (counters.firstVertex + v) * 3u;
    return vec3<f32>(f32(vertices[at] & 0xffffu), f32(vertices[at] >> 16u), f32(vertices[at + 1u] & 0xffffu));
}

// The four cells around a grid edge, wound as above.
fn quad(a: u32, b: u32, c: u32, d: u32, outward: bool) {
    if (a == NONE || b == NONE || c == NONE || d == NONE) { return; }
    var shortAC = true;
    if (counters.firstVertex + max(max(a, b), max(c, d)) < build.vertexCapacity) {
        let ac = stepsOf(a) - stepsOf(c);
        let bd = stepsOf(b) - stepsOf(d);
        shortAC = dot(ac, ac) <= dot(bd, bd);
    }
    if (shortAC) {
        if (outward) { pair(a, c, b, a, d, c); } else { pair(a, b, c, a, c, d); }
    } else {
        if (outward) { pair(b, a, d, b, d, c); } else { pair(b, d, a, b, c, d); }
    }
}

@compute @workgroup_size(4, 4, 4)
fn connect(@builtin(global_invocation_id) id: vec3<u32>) {
    let at = vec3<i32>(id);
    if (any(at >= vec3<i32>(${SEGMENT}))) { return; }
    let i = at.x;
    let j = at.y;
    let k = at.z;
    if (build.cornerX + i > build.cellsX || build.cornerY + j > build.cellsY) { return; }

    let d = rock(i, j, k);
    let dx = rock(i + 1, j, k);
    let dy = rock(i, j + 1, k);
    let dz = rock(i, j, k + 1);
    if (d != dx) {
        quad(vertexOf(i, j - 1, k - 1), vertexOf(i, j, k - 1), vertexOf(i, j, k), vertexOf(i, j - 1, k), d);
    }
    if (d != dy) {
        quad(vertexOf(i - 1, j, k - 1), vertexOf(i - 1, j, k), vertexOf(i, j, k), vertexOf(i, j, k - 1), d);
    }
    if (d != dz) {
        quad(vertexOf(i - 1, j - 1, k), vertexOf(i, j - 1, k), vertexOf(i, j, k), vertexOf(i - 1, j, k), d);
    }

    // The join. Between two neighbouring rim columns A and B the surface runs
    // through a chain of cells on the insert's side: the cell A's ground lies
    // in, and from there up or down to the cell of B's ground. The polygon
    // A, chain, B is filled from A. Each grid edge adds its own part:
    let rim = cellVertex[rimSlot(i, j)];
    if (rim == NONE) { return; }
    // around A, between insert cells that share its column;
    if (d != dz) {
        let around = array<u32, 4>(vertexOf(i - 1, j - 1, k), vertexOf(i, j - 1, k), vertexOf(i, j, k), vertexOf(i - 1, j, k));
        for (var n = 0; n < 4; n++) {
            let a = around[n];
            let b = around[(n + 1) & 3];
            if (a != NONE && b != NONE) { triangle(rim, a, b, d); }
        }
    }
    // along the chain, where the level k lies between the two grounds;
    // and at its end, the triangle that holds the terrain's edge A, B.
    let gi = build.cornerX + i;
    let gj = build.cornerY + j;
    let here = cellInside(gi, gj);
    let below = cellInside(gi, gj - 1);
    let left = cellInside(gi - 1, gj);
    if (here != below) {
        let y = select(j - 1, j, here);
        if (d != dx) {
            let low = vertexOf(i, y, k - 1);
            let high = vertexOf(i, y, k);
            if (here) { triangle(rim, low, high, d); } else { triangle(rim, high, low, d); }
        }
        let up = rock(i + 1, j, k + 1);
        if (dx != up) {
            let next = cellVertex[rimSlot(i + 1, j)];
            let end = vertexOf(i, y, k);
            if (here) { triangle(rim, next, end, dx); } else { triangle(rim, end, next, dx); }
        }
    }
    if (here != left) {
        let x = select(i - 1, i, here);
        if (d != dy) {
            let low = vertexOf(x, j, k - 1);
            let high = vertexOf(x, j, k);
            if (here) { triangle(rim, high, low, d); } else { triangle(rim, low, high, d); }
        }
        let up = rock(i, j + 1, k + 1);
        if (dy != up) {
            let next = cellVertex[rimSlot(i, j + 1)];
            let end = vertexOf(x, j, k);
            if (here) { triangle(rim, end, next, dy); } else { triangle(rim, next, end, dy); }
        }
    }
}
`;
}
