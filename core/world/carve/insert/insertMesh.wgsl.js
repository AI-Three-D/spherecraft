// The insert mesher: Surface Nets in cubes of SEGMENT³ cells, at mixed depths.
//
// The cubes form a fixed octree: in plan they line up with the quadtree (a
// tile is 2 × 2 of them), in height they count from the planet's radius. The
// cubes drawn at any time are its leaves (segmentCut.js), and cubes that touch
// differ by one depth at most. Each is built as two pieces:
//
//   core   everything that only involves cells 1..62. It depends on nothing
//          outside the cube.
//   shell  the rest, with the seams to the neighbours. It depends on which of
//          the 26 neighbours are coarser, equal or finer.
//
// Seams. Three rules close them, whatever the depths:
//
//   1. A sample that touches a coarser cube takes the coarser field: its value
//      where the coarse grid has a sample, the average of the coarse samples
//      around it otherwise. (The field differs by depth: each leaves out
//      detail it can't carry.) So wherever the fine side has surface on a
//      shared face, the coarse cell behind it has a vertex.
//   2. Every grid edge the surface crosses gives one polygon through the
//      cells around it. The finest cubes around the edge are the candidates,
//      and the last of them in a fixed order emits it. Nobody else does.
//   3. A piece computes the neighbours' vertices it needs itself, the coarser
//      ones on the coarser grid. They come from the same numbers through the
//      same code as the neighbour's own, and all are stored on a fixed grid
//      of 1/512 cell (two steps of which are one of the coarser cube's), so
//      the copies are identical.
//
// The join to the terrain. The rim's vertices are the terrain's, by
// reference. Columns on the rim carry the plain ground. A polygon around an
// edge on the rim has insert cells on one side only, and the rim vertex
// stands in for the others. That leaves one triangle per rim edge, between
// the terrain's edge and the insert (see connect).
//
// The surface itself is a generator's (features/index.js).

import { SAMPLE_HEIGHT_WGSL } from '../../../renderer/terrain/shaders/webgpu/terrainChunkVertexShaderBuilder.js';
import { FEATURE_NOISE_WGSL } from '../features/noise.wgsl.js';
import { ROCK_BAKE_WGSL } from '../features/rockPieces.js';
import { FRAME_WGSL } from '../patchFrame.js';

/** Cells along a cube's edge. */
export const SEGMENT = 64;
/** Samples per cube edge, from -1 to SEGMENT + 1, and cells, from -1 to SEGMENT: one ring all around. */
export const CUBE_SAMPLES = SEGMENT + 3;
export const CUBE_CELLS = SEGMENT + 2;
/** The same on the parent's grid, over the cube and the ring. */
export const PARENT_SAMPLES = SEGMENT / 2 + 3;
export const PARENT_CELLS = SEGMENT / 2 + 2;
/** Columns of ground heights per side, from -2, on both grids: gradients reach a little past the ring. */
export const CUBE_COLUMNS = SEGMENT + 6;
export const PARENT_COLUMNS = SEGMENT / 2 + 6;
export const COLUMNS = CUBE_COLUMNS ** 2 + PARENT_COLUMNS ** 2;
/** Words of the cell scratch buffer: vertices per cell on both grids, the list of crossed cells, rim vertices. */
export const CELL_WORDS = 2 * (CUBE_CELLS ** 3 + PARENT_CELLS ** 3) + (SEGMENT + 1) ** 2;
export const FIELD_WORDS = CUBE_SAMPLES ** 3 + PARENT_SAMPLES ** 3;
/** Steps per cell of stored vertex positions. */
export const STEPS = 512;
/** Bytes per vertex: three words, packed by packVertex/packRim below. */
export const VERTEX_BYTES = 12;
/** Bytes of InsertSegment. */
export const SEGMENT_BYTES = 32;
export const BUILD_BYTES = 304;
/** Words per piece of its vertices' bounds in the counters: highest x, y, z, then BOUNDS_BIAS minus the lowest. Steps, plus BOUNDS_BIAS. */
export const BOUNDS_WORDS = 6;
export const BOUNDS_BIAS = 2 ** 24;
/** Bytes of the counters before the bounds. */
export const COUNTERS_BYTES = 16;

// Vertex words:
//   0  x | y << 16          steps from two cells below the cube's corner; x = 0xffff marks a rim vertex
//   1  z | ground << 16 | loose << 24          (original ground or land, and loose ground, unorm8)
//   2  normal, octahedral 2 × 12 bits | rock tint << 24
// Rim vertex (a reference to a terrain vertex):
//   0  0xffff | column x << 16 | column y << 24          columns from the cube's corner
//   1  which quarter around it holds a cell the terrain keeps: bit 0 towards +x, bit 1 towards +y
export const INSERT_VERTEX_WGSL = /* wgsl */`
struct InsertSegment {
    origin: vec2<i32>,          // the cube's corner, fine units from the hole's origin
    level: i32,                 // its lowest level, cells above the planet's radius
    firstVertex: u32,
    cellFine: f32,              // one cell, fine units and metres
    cell: f32,
    depth: u32,
    pad: u32,
}
struct InsertVertex {
    isRim: bool,
    cells: vec3<f32>,           // from the cube's corner, in cells (a rim vertex has no z)
    material: vec3<f32>,        // original ground, loose ground, rock tint
    normal: vec3<f32>,
    kept: u32,                  // rim only: the quarter the terrain keeps
    rimHeight: f32,             // rim only: the drawn ground there when meshed, above the anchor (where its tile is not drawn)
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
fn packRim(column: vec2<u32>, kept: u32, height: f32) -> vec3<u32> {
    return vec3<u32>(0xffffu | (column.x << 16u) | (column.y << 24u), kept, bitcast<u32>(height));
}
fn unpackVertex(w: vec3<u32>) -> InsertVertex {
    var v: InsertVertex;
    v.isRim = (w.x & 0xffffu) == 0xffffu;
    if (v.isRim) {
        v.cells = vec3<f32>(f32((w.x >> 16u) & 255u), f32(w.x >> 24u), 0.0);
        v.kept = w.y;
        v.rimHeight = bitcast<f32>(w.z);
        v.material = vec3<f32>(1.0, 0.0, 0.5);
        return v;
    }
    v.cells = vec3<f32>(f32(w.x & 0xffffu), f32(w.x >> 16u), f32(w.y & 0xffffu)) / ${STEPS}.0 - 2.0;
    v.material = vec3<f32>(f32((w.y >> 16u) & 255u), f32(w.y >> 24u), f32(w.z >> 24u)) / 255.0;
    v.normal = octDecode(vec2<f32>(f32(w.z & 4095u), f32((w.z >> 12u) & 4095u)) / 4095.0 * 2.0 - 1.0);
    return v;
}
`;

// Is the cell cut? p in cells from the hole's corner.
const INSIDE_WGSL = /* wgsl */`
fn cellInside(p: vec2<i32>, per: i32) -> bool {
    if (any(p < vec2<i32>(0)) || p.x >= build.maskW * per || p.y >= build.maskH * per) { return false; }
    return holeMask[(p.y / per) * build.maskW + p.x / per] != 0u;
}
`;

// Build: what one piece needs. The same block is the uniform of every pass.
const BUILD_WGSL = /* wgsl */`
// One of the two grids a piece works on: 0 the cube's own, 1 its parent's.
struct Grid {
    corner: vec3<i32>,              // the cube's corner: columns from the hole's, level from the planet's radius
    columns: i32,                   // start in columns
    cellFine: f32, cell: f32,       // cell size in fine units and metres
    side: i32,                      // columns per row
    perLattice: i32,                // cells per lattice cell
}
struct Build {
    grids: array<Grid, 2>,
    coarser: u32, finer: u32, equal: u32,   // bit per neighbour: (z + 1) * 9 + (y + 1) * 3 + x + 1
    shell: u32,                     // 0 core, 1 shell
    vertexCapacity: u32, indexCapacity: u32,
    piece: u32,                     // number in the build
    groundOffset: u32,              // where the original ground's grid starts in featureData
    groundW: i32, groundH: i32, groundStep: f32,
    anchorHeight: f32,
    groundX: f32, groundY: f32,     // first point of that grid, metres from the patch centre
    anchorX: f32, anchorY: f32,     // the frame's anchor, fine units from the hole's origin
    maskW: i32, maskH: i32,         // the hole, lattice cells
    latticeFine: f32, heightScale: f32,
    halfX: f32, halfY: f32,         // half the hole's size, metres
    pad0: f32, pad1: f32,
    frame: PatchFrame,
    tileLayers: array<vec4<i32>, 2>,    // per grid: pool layers of 2 × 2 tiles
    tileBase: array<vec4<i32>, 2>,      // per grid: the first tile's corner in columns from the hole's, tiles (x, y) there are
}
`;

/** Ground heights and flags of a piece's columns, from the tiles' own height textures. */
export function buildInsertColumnsWGSL({ segments = 128 } = {}) {
    return /* wgsl */`
${FRAME_WGSL}
${BUILD_WGSL}
struct HeightUniforms { useAtlasMode: f32 }
const uniforms = HeightUniforms(1.0);
@group(0) @binding(0) var<uniform> build: Build;
@group(0) @binding(1) var heightTexture: texture_2d_array<f32>;
@group(0) @binding(2) var<storage, read> holeMask: array<u32>;
@group(0) @binding(3) var<storage, read_write> columns: array<u32>;

fn loadHeightTex(coord: vec2<i32>, layer: i32) -> f32 {
    return textureLoad(heightTexture, coord, layer, 0).r;
}
${SAMPLE_HEIGHT_WGSL}
${INSIDE_WGSL}

// On the rim: some of the four cells around the column are cut, some not.
fn onRim(p: vec2<i32>, per: i32) -> bool {
    let n = i32(cellInside(p, per)) + i32(cellInside(p - vec2<i32>(1, 0), per)) + i32(cellInside(p - vec2<i32>(0, 1), per)) + i32(cellInside(p - 1, per));
    return n > 0 && n < 4;
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let g = i32(id.z);
    let grid = build.grids[g];
    if (i32(id.x) >= grid.side || i32(id.y) >= grid.side) { return; }
    let p = grid.corner.xy + vec2<i32>(id.xy) - 2;
    // Outside the hole's rectangle the border repeats: nothing there is meshed.
    let size = vec2<i32>(build.maskW, build.maskH) * grid.perLattice;
    let q = clamp(p, vec2<i32>(0), size);
    // A column on a tile's edge is read from the tile that starts there.
    let base = build.tileBase[g];
    let t = clamp((q - base.xy) / ${segments}, vec2<i32>(0), base.zw - 1);
    let uv = vec2<f32>(q - base.xy - t * ${segments}) / ${segments}.0;
    let height = sampleHeightChunkLocal(uv, vec2<f32>(0.0), 1.0, build.tileLayers[g][t.y * 2 + t.x]) * build.heightScale - build.anchorHeight;

    // Plain ground: the rim, the columns next to it, and everything outside.
    let per = grid.perLattice;
    var plain = !(cellInside(p, per) || cellInside(p - vec2<i32>(1, 0), per) || cellInside(p - vec2<i32>(0, 1), per) || cellInside(p - 1, per));
    for (var k = 0; k < 9; k++) {
        plain = plain || onRim(p + vec2<i32>(k % 3, k / 3) - 1, per);
    }
    let at = grid.columns + i32(id.y) * grid.side + i32(id.x);
    columns[at] = bitcast<u32>(height);
    columns[at + ${COLUMNS}] = u32(plain);
}
`;
}

/** Bookkeeping between a piece's passes: entry points beginPiece (notes where its output starts) and sizePlacing (an indirect dispatch over the cells the surface crosses). */
export const INSERT_CONTROL_WGSL = /* wgsl */`
${FRAME_WGSL}
${BUILD_WGSL}
struct Counters { vertices: u32, indices: u32, crossed: u32, firstVertex: u32 }
@group(0) @binding(0) var<uniform> build: Build;
@group(0) @binding(1) var<storage, read_write> counters: Counters;
@group(0) @binding(2) var<storage, read_write> dispatchArgs: array<u32, 3>;
@group(0) @binding(3) var<storage, read_write> starts: array<vec2<u32>>;   // per piece: first vertex, first index
@compute @workgroup_size(1)
fn beginPiece() {
    starts[build.piece] = vec2<u32>(counters.vertices, counters.indices);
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

/** What a generator's WGSL is wrapped in. Needs `feature` (FeatureParams) and `featureData` bound. */
export function buildFeatureWGSL(generator) {
    return /* wgsl */`
struct FeatureParams {
${generator.uniforms.map(name => `    ${name}: f32,`).join('\n')}
}
// A point to evaluate, in metres. 'ground' is the smoothed original ground,
// the same at every depth; 'above' is measured from the ground as drawn at
// this depth, with its fine detail.
struct FeaturePoint {
    pos: vec3<f32>,             // x, y from the patch centre; z above the anchor
    ground: f32,
    above: f32,
    bed: f32,                   // place in the rock's layers, metres down
    cell: f32,
}
fn featureTable(i: u32) -> f32 { return featureData[i]; }

${FEATURE_NOISE_WGSL}
${generator.wgsl}
`;
}

/** The smoothed original ground. Needs `featureData` and `build` with the ground* fields. */
export const ORIGINAL_GROUND_WGSL = /* wgsl */`
fn groundGrid(p: vec2<f32>, offset: u32) -> f32 {
    let last = vec2<f32>(f32(build.groundW), f32(build.groundH)) - 1.001;
    let g = clamp((p - vec2<f32>(build.groundX, build.groundY)) / build.groundStep, vec2<f32>(0.0), last);
    let i = vec2<u32>(g);
    let f = g - vec2<f32>(i);
    let a = offset + i.y * u32(build.groundW) + i.x;
    let b = a + u32(build.groundW);
    return mix(mix(featureData[a], featureData[a + 1u], f.x), mix(featureData[b], featureData[b + 1u], f.x), f.y);
}
fn originalGround(p: vec2<f32>) -> f32 { return groundGrid(p, build.groundOffset); }
// Stored pieces of wall (features/rockPieces.js) come last in the data.
fn rockPieceWord(i: u32) -> f32 { return featureData[build.groundOffset + 2u * u32(build.groundW * build.groundH) + i]; }
fn bedZero(p: vec2<f32>) -> f32 { return groundGrid(p, build.groundOffset + u32(build.groundW * build.groundH)); }
`;

/** Computes a generator's stored pieces of wall: entry point bakeRock, bindings 0 (RockBake), 1 (the feature) and 3 (output). */
export function buildRockBakeWGSL(generator) {
    return /* wgsl */`
@group(0) @binding(1) var<uniform> feature: FeatureParams;
@group(0) @binding(2) var<storage, read> featureData: array<f32>;
${buildFeatureWGSL(generator)}
fn rockPieceWord(i: u32) -> f32 { return 0.0; }
// The bake reads only the rock: a generator's solid may read the ground, which is not here.
fn originalGround(p: vec2<f32>) -> f32 { return 0.0; }
${ROCK_BAKE_WGSL}
`;
}

/** The mesher for one generator: entry points sampleField, conform, findCells, placeVertices (indirect), placeRim and connect. */
export function buildInsertMeshWGSL(generator) {
    return /* wgsl */`
${FRAME_WGSL}
${BUILD_WGSL}
struct Counters { vertices: atomic<u32>, indices: atomic<u32>, crossed: atomic<u32>, firstVertex: u32, bounds: array<atomic<u32>> }   // bounds: BOUNDS_WORDS per piece, see extend

${INSERT_VERTEX_WGSL}

@group(0) @binding(0) var<uniform> build: Build;
@group(0) @binding(1) var<uniform> feature: FeatureParams;
@group(0) @binding(2) var<storage, read> featureData: array<f32>;      // the generator's table, the original ground, the layers' zero, stored pieces of wall
@group(0) @binding(3) var<storage, read> columns: array<u32>;          // per grid: drawn ground (f32 bits, metres above the anchor); then the same of flags
@group(0) @binding(4) var<storage, read> holeMask: array<u32>;
@group(0) @binding(5) var<storage, read_write> field: array<f32>;
@group(0) @binding(6) var<storage, read_write> cellVertex: array<u32>;   // per cell of both grids; the list of crossed cells; rim vertices per column
@group(0) @binding(7) var<storage, read_write> counters: Counters;
@group(0) @binding(8) var<storage, read_write> vertices: array<u32>;         // three words each
@group(0) @binding(9) var<storage, read_write> indices: array<u32>;          // two 16-bit indices per word, from the piece's first vertex

const NONE: u32 = 0xffffffffu;
const LAST: i32 = ${SEGMENT - 1};
const SELF: u32 = 13u;                  // this cube's own bit among its neighbours'

${buildFeatureWGSL(generator)}
${INSIDE_WGSL}

// Drawn ground between a grid's columns (p in its cells, from the hole's corner).
fn drawnGround(g: i32, p: vec2<f32>) -> f32 {
    let grid = build.grids[g];
    // The fraction comes from p itself: subtracting the corner first would
    // round differently in every cube that computes the same point.
    let low = floor(p);
    let f = p - low;
    let i = clamp(vec2<i32>(low) - grid.corner.xy + 2, vec2<i32>(0), vec2<i32>(grid.side - 2));
    let a = grid.columns + i.y * grid.side + i.x;
    let b = a + grid.side;
    return mix(mix(bitcast<f32>(columns[a]), bitcast<f32>(columns[a + 1]), f.x), mix(bitcast<f32>(columns[b]), bitcast<f32>(columns[b + 1]), f.x), f.y);
}
// c: column from the cube's corner.
fn columnAt(g: i32, c: vec2<i32>) -> i32 { return build.grids[g].columns + (c.y + 2) * build.grids[g].side + c.x + 2; }
fn columnPlain(g: i32, c: vec2<i32>) -> bool { return columns[columnAt(g, c) + ${COLUMNS}] != 0u; }
fn columnGround(g: i32, c: vec2<i32>) -> f32 { return bitcast<f32>(columns[columnAt(g, c)]); }

${ORIGINAL_GROUND_WGSL}
// p: cells of grid g from the hole's corner; z: metres above the anchor.
fn pointAt(g: i32, p: vec2<f32>, z: f32) -> FeaturePoint {
    var f: FeaturePoint;
    let xy = p * build.grids[g].cell - vec2<f32>(build.halfX, build.halfY);
    f.pos = vec3<f32>(xy, z);
    f.ground = originalGround(xy);
    f.bed = bedZero(xy) - z;
    f.above = z - drawnGround(g, p);
    f.cell = build.grids[g].cell;
    return f;
}
fn solidAt(g: i32, p: vec2<f32>, z: f32) -> f32 { return featureSolid(pointAt(g, p, z)); }

// Height of a level (counted from the cube's corner) above the anchor.
fn levelZ(g: i32, k: i32) -> f32 { return f32(build.grids[g].corner.z + k) * build.grids[g].cell - build.anchorHeight; }

// Samples and cells of both grids, from -1 (the ring).
fn fieldIndex(g: i32, c: vec3<i32>) -> i32 {
    let n = select(${CUBE_SAMPLES}, ${PARENT_SAMPLES}, g == 1);
    return select(0, ${CUBE_SAMPLES ** 3}, g == 1) + ((c.z + 1) * n + c.y + 1) * n + c.x + 1;
}
fn cellIndex(g: i32, c: vec3<i32>) -> i32 {
    let n = select(${CUBE_CELLS}, ${PARENT_CELLS}, g == 1);
    return select(0, ${CUBE_CELLS ** 3}, g == 1) + ((c.z + 1) * n + c.y + 1) * n + c.x + 1;
}

// The cubes a sample of the own grid touches, as neighbour bits.
fn touching(c: vec3<i32>) -> u32 {
    // Per axis: bit 0 the neighbour below, 1 this cube, 2 the one above.
    let low = select(select(vec3<u32>(2u), vec3<u32>(3u), c == vec3<i32>(0)), vec3<u32>(1u), c < vec3<i32>(0));
    let a = select(select(low, vec3<u32>(6u), c == vec3<i32>(${SEGMENT})), vec3<u32>(4u), c > vec3<i32>(${SEGMENT}));
    let row = select(0u, a.x, (a.y & 1u) != 0u) | (select(0u, a.x, (a.y & 2u) != 0u) << 3u) | (select(0u, a.x, (a.y & 4u) != 0u) << 6u);
    return select(0u, row, (a.z & 1u) != 0u) | (select(0u, row, (a.z & 2u) != 0u) << 9u) | (select(0u, row, (a.z & 4u) != 0u) << 18u);
}
fn conformed(c: vec3<i32>) -> bool { return (touching(c) & build.coarser) != 0u; }

// The cube a cell of the own grid is in, as a neighbour bit's number.
fn cubeOf(c: vec3<i32>) -> u32 {
    let o = vec3<u32>(select(select(vec3<i32>(1), vec3<i32>(0), c < vec3<i32>(0)), vec3<i32>(2), c > vec3<i32>(LAST)));
    return o.z * 9u + o.y * 3u + o.x;
}

// Both grids' samples, through the same code: a value must not depend on
// whether a cube computes it for itself or for a finer neighbour.
@compute @workgroup_size(4, 4, 4)
fn sampleField(@builtin(global_invocation_id) id: vec3<u32>) {
    let g = select(0, 1, id.z >= ${CUBE_SAMPLES}u);
    let n = select(${CUBE_SAMPLES}, ${PARENT_SAMPLES}, g == 1);
    let at = vec3<i32>(id) - vec3<i32>(0, 0, select(0, ${CUBE_SAMPLES}, g == 1));
    if (any(at >= vec3<i32>(n))) { return; }
    let c = at - 1;
    if (g == 0) {
        let inner = all(c >= vec3<i32>(3)) && all(c <= vec3<i32>(${SEGMENT - 3}));
        if (build.shell == 0u) {
            if (any(c < vec3<i32>(1)) || any(c > vec3<i32>(LAST))) { return; }
        } else if (inner || conformed(c)) { return; }
    } else {
        // Only near the cube's surface, and only next to a coarser neighbour.
        if (build.shell == 0u || build.coarser == 0u || (all(c > vec3<i32>(0)) && all(c < vec3<i32>(${SEGMENT / 2})))) { return; }
    }
    let z = levelZ(g, c.z);
    var d = 0.0;
    if (columnPlain(g, c.xy)) {
        d = z - columnGround(g, c.xy);
    } else {
        d = solidAt(g, vec2<f32>(build.grids[g].corner.xy + c.xy), z);
    }
    // Never exactly zero: a sample is in rock or in air.
    field[fieldIndex(g, c)] = select(d, 1.0e-5, abs(d) < 1.0e-5);
}

// Rule 1: samples that touch a coarser cube take the coarser field.
@compute @workgroup_size(4, 4, 4)
fn conform(@builtin(global_invocation_id) id: vec3<u32>) {
    let at = vec3<i32>(id);
    if (any(at >= vec3<i32>(${CUBE_SAMPLES}))) { return; }
    let c = at - 1;
    if (!conformed(c)) { return; }
    let a = c >> vec3<u32>(1u);
    let b = (c + 1) >> vec3<u32>(1u);
    var sum = 0.0;
    for (var k = 0; k < 8; k++) {
        sum += field[fieldIndex(1, vec3<i32>(select(a.x, b.x, (k & 1) != 0), select(a.y, b.y, (k & 2) != 0), select(a.z, b.z, (k & 4) != 0)))];
    }
    let d = sum / 8.0;
    field[fieldIndex(0, c)] = select(d, 1.0e-5, abs(d) < 1.0e-5);
}

fn sampleOf(g: i32, c: vec3<i32>, corner: i32) -> f32 {
    return field[fieldIndex(g, c + vec3<i32>(corner & 1, (corner >> 1u) & 1, corner >> 2u))];
}

// Where the surface crosses the edge between two samples, as a fraction. The
// field is not linear between samples (ledges, joints), so the crossing is
// narrowed down on the real field. Where a sample was conformed the real
// field no longer fits, and the crossing stays linear.
fn crossing(g: i32, a: vec3<i32>, b: vec3<i32>, da: f32, db: f32) -> f32 {
    var lo = 0.0;
    var hi = 1.0;
    var flo = da;
    var fhi = db;
    var t = da / (da - db);
    if (g == 0 && (conformed(a) || conformed(b))) { return t; }
    if (columnPlain(g, a.xy) && columnPlain(g, b.xy)) { return t; }
    let pa = vec2<f32>(build.grids[g].corner.xy + a.xy);
    let pb = vec2<f32>(build.grids[g].corner.xy + b.xy);
    let za = levelZ(g, a.z);
    let zb = levelZ(g, b.z);
    for (var n = 0; n < 2; n++) {
        let f = solidAt(g, mix(pa, pb, t), mix(za, zb, t));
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

const CELL_COUNT: i32 = ${CUBE_CELLS ** 3 + PARENT_CELLS ** 3};
const COLUMNS_OF_CUBE: i32 = ${SEGMENT + 1};
fn rimSlot(c: vec2<i32>) -> i32 { return 2 * CELL_COUNT + c.y * COLUMNS_OF_CUBE + c.x; }

// Vertices are numbered from the piece's first.
fn newVertex() -> u32 { return atomicAdd(&counters.vertices, 1u) - counters.firstVertex; }
fn storeVertex(index: u32, words: vec3<u32>) {
    let at = counters.firstVertex + index;
    if (at >= build.vertexCapacity) { return; }
    vertices[at * 3u] = words.x;
    vertices[at * 3u + 1u] = words.y;
    vertices[at * 3u + 2u] = words.z;
}

// Grow the piece's bounds to a point, in steps as stored (they start at zero: nothing).
fn extend(steps: vec3<i32>) {
    let at = build.piece * ${BOUNDS_WORDS}u;
    for (var a = 0u; a < 3u; a++) {
        atomicMax(&counters.bounds[at + a], u32(${BOUNDS_BIAS} + steps[a]));
        atomicMax(&counters.bounds[at + a + 3u], u32(${BOUNDS_BIAS} - steps[a]));
    }
}
// The same for a rim vertex, when a triangle uses it: at the drawn ground of its column.
fn extendToRim(c: vec2<i32>) {
    let z = (columnGround(0, c) - levelZ(0, 0)) / build.grids[0].cell;
    extend(vec3<i32>((c + 2) * ${STEPS}, i32(clamp(z + 2.0, -8192.0, 8192.0) * ${STEPS}.0)));
}

fn inCore(c: vec3<i32>) -> bool { return all(c >= vec3<i32>(1)) && all(c <= vec3<i32>(LAST - 1)); }

// The cells the surface passes through, on the own grid in this cube and its
// equals, on the parent's grid in coarser neighbours. They are few and
// scattered, and placing their vertices is the expensive part, so they are
// listed first and then worked through without gaps.
@compute @workgroup_size(4, 4, 4)
fn findCells(@builtin(global_invocation_id) id: vec3<u32>) {
    let g = select(0, 1, id.z >= ${CUBE_CELLS}u);
    let n = select(${CUBE_CELLS}, ${PARENT_CELLS}, g == 1);
    let at = vec3<i32>(id) - vec3<i32>(0, 0, select(0, ${CUBE_CELLS}, g == 1));
    if (any(at >= vec3<i32>(n))) { return; }
    let c = at - 1;
    let slot = cellIndex(g, c);
    cellVertex[slot] = NONE;
    if (g == 0) {
        let cube = cubeOf(c);
        if (cube != SELF && (build.shell == 0u || ((build.equal >> cube) & 1u) == 0u)) { return; }
        let deep = all(c >= vec3<i32>(2)) && all(c <= vec3<i32>(LAST - 2));
        if ((build.shell == 0u && !inCore(c)) || (build.shell == 1u && deep)) { return; }
    } else {
        if (build.shell == 0u || build.coarser == 0u) { return; }
        // The cube this parent cell is in: the first own cell of it tells.
        if (((build.coarser >> cubeOf(c * 2)) & 1u) == 0u) { return; }
    }
    if (!cellInside(build.grids[g].corner.xy + c.xy, build.grids[g].perLattice)) { return; }
    var solid = 0;
    for (var k = 0; k < 8; k++) { solid += select(0, 1, sampleOf(g, c, k) < 0.0); }
    if (solid == 0 || solid == 8) { return; }
    cellVertex[slot] = newVertex();
    let entry = u32(at.x) | (u32(at.y) << 8u) | (u32(at.z) << 16u) | (u32(g) << 24u);
    cellVertex[CELL_COUNT + i32(atomicAdd(&counters.crossed, 1u))] = entry;
}

@compute @workgroup_size(64)
fn placeVertices(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= atomicLoad(&counters.crossed)) { return; }
    let entry = cellVertex[CELL_COUNT + i32(id.x)];
    let g = i32(entry >> 24u);
    let c = vec3<i32>(i32(entry & 255u), i32((entry >> 8u) & 255u), i32((entry >> 16u) & 255u)) - 1;
    let index = cellVertex[cellIndex(g, c)];
    var d: array<f32, 8>;
    for (var k = 0; k < 8; k++) { d[k] = sampleOf(g, c, k); }

    var sum = vec3<f32>(0.0);
    var count = 0.0;
    for (var e = 0; e < 12; e++) {
        let pair = EDGES[e];
        let da = d[pair.x];
        let db = d[pair.y];
        if ((da < 0.0) == (db < 0.0)) { continue; }
        let a = vec3<i32>(pair.x & 1, (pair.x >> 1u) & 1, pair.x >> 2u);
        let b = vec3<i32>(pair.y & 1, (pair.y >> 1u) & 1, pair.y >> 2u);
        let t = crossing(g, c + a, c + b, da, db);
        sum += mix(vec3<f32>(a), vec3<f32>(b), t);
        count += 1.0;
    }
    var local = sum / count;
    let cell = build.grids[g].cell;
    // Where the ground is untouched the vertex belongs exactly on it; the
    // average of the crossings is slightly off on bumpy ground.
    let column = vec2<f32>(build.grids[g].corner.xy + c.xy);
    let groundZ = drawnGround(g, column + local.xy);
    let z0 = levelZ(g, c.z);
    if (abs(z0 + local.z * cell - groundZ) < 0.5 * cell) {
        let plainCell = columnPlain(g, c.xy) && columnPlain(g, c.xy + vec2<i32>(1, 0)) && columnPlain(g, c.xy + vec2<i32>(0, 1)) && columnPlain(g, c.xy + 1);
        if (plainCell || abs(solidAt(g, column + local.xy, groundZ)) < 1.0e-4) {
            local.z = clamp((groundZ - z0) / cell, 0.0, 1.0);
        }
    }
    // Steps of the own grid, from two of its cells below the corner.
    let scale = 1 << u32(g);
    let steps = vec3<u32>((c * scale + 2) * ${STEPS} + vec3<i32>(local * ${STEPS}.0 + 0.5) * scale);
    extend(vec3<i32>(steps));
    let p = column + local.xy;
    let f = pointAt(g, p, z0 + local.z * cell);

    // Gradient from the corners of a tetrahedron: four evaluations.
    let h = 0.5;                                    // of a cell: less picks up bends that the mesh between the vertices doesn't have
    let hm = h * cell;
    let d0 = solidAt(g, p + vec2<f32>(h, -h), f.pos.z - hm);
    let d1 = solidAt(g, p + vec2<f32>(-h, -h), f.pos.z + hm);
    let d2 = solidAt(g, p + vec2<f32>(-h, h), f.pos.z - hm);
    let d3 = solidAt(g, p + vec2<f32>(h, h), f.pos.z + hm);
    let gradient = vec3<f32>(d0 - d1 - d2 + d3, -d0 - d1 + d2 + d3, -d0 + d1 - d2 + d3);
    let n = normalize(gradient + vec3<f32>(0.0, 0.0, 1.0e-6));
    let placed = framePosition(build.frame, p * build.grids[g].cellFine - vec2<f32>(build.anchorX, build.anchorY), f.pos.z);

    // Still the original ground where the surface has not moved from it, and where it only wore down a little and stayed level.
    let worn = smoothstep(0.75, 0.95, n.z);
    let untouched = 1.0 - smoothstep(mix(0.08, 0.7, worn), mix(0.6, 2.2, worn), abs(f.above));
    let material = featureMaterial(f, n.z);
    storeVertex(index, packVertex(steps, frameNormal(build.frame, placed.up, n), vec3<f32>(mix(untouched, material.z, material.w), material.xy)));
}

// References to the terrain's vertices on this cube's part of the rim.
@compute @workgroup_size(8, 8)
fn placeRim(@builtin(global_invocation_id) id: vec3<u32>) {
    let c = vec2<i32>(id.xy);
    if (any(c >= vec2<i32>(COLUMNS_OF_CUBE))) { return; }
    let p = build.grids[0].corner.xy + c;
    let per = build.grids[0].perLattice;
    // The four cells around the column, by quarter: bit 0 towards +x, bit 1 towards +y.
    var cut: array<bool, 4>;
    var n = 0;
    for (var q = 0; q < 4; q++) {
        cut[q] = cellInside(p - 1 + vec2<i32>(q & 1, q >> 1u), per);
        n += i32(cut[q]);
    }
    cellVertex[rimSlot(c)] = NONE;
    if (n == 0 || n == 4) { return; }
    // A kept quarter beside a cut one. The choice depends only on the hole, so
    // every segment resolves the vertex through the same tile.
    var kept = 0;
    for (var q = 3; q >= 0; q--) {
        if (!cut[q] && (cut[q ^ 1] || cut[q ^ 2])) { kept = q; }
    }
    let index = newVertex();
    cellVertex[rimSlot(c)] = index;
    // Its height too: where its tile is not drawn (culled), the insert places the vertex itself (insertDraw.wgsl.js).
    storeVertex(index, packRim(id.xy, u32(kept), columnGround(0, c)));
}

fn rock(c: vec3<i32>) -> bool { return field[fieldIndex(0, c)] < 0.0; }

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
// leads from rock into air the winding is reversed. Next to a coarser cube
// two corners can be the same vertex.
fn triangle(a: u32, b: u32, c: u32, outward: bool) {
    if (a == NONE || b == NONE || c == NONE || a == b || b == c || c == a) { return; }
    if (outward) { pair(a, c, b, b, b, b); } else { pair(a, b, c, c, c, c); }
}

fn stepsOf(v: u32) -> vec3<f32> {
    let at = (counters.firstVertex + v) * 3u;
    return vec3<f32>(f32(vertices[at] & 0xffffu), f32(vertices[at] >> 16u), f32(vertices[at + 1u] & 0xffffu));
}

// The four cells around a grid edge, wound as above.
fn quad(v: array<u32, 4>, outward: bool) {
    let a = v[0];
    let b = v[1];
    let c = v[2];
    let d = v[3];
    if (a == NONE || b == NONE || c == NONE || d == NONE) { return; }
    if (a == b || c == d) { triangle(b, c, select(d, a, c == d), outward); return; }
    if (b == c || d == a) { triangle(a, b, select(c, d, b == c), outward); return; }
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

// The vertex of the cell around an own-grid edge: its own, or the coarser cell's it lies in.
fn vertexOf(c: vec3<i32>) -> u32 {
    if (((build.coarser >> cubeOf(c)) & 1u) != 0u) { return cellVertex[cellIndex(1, c >> vec3<u32>(1u))]; }
    return cellVertex[cellIndex(0, c)];
}

// The four cells around the edge from sample c along an axis, counter-clockwise seen from its far end.
fn cellAround(c: vec3<i32>, axis: i32, n: i32) -> vec3<i32> {
    let u = select(-1, 0, n == 1 || n == 2);
    let v = select(-1, 0, n >= 2);
    if (axis == 0) { return c + vec3<i32>(0, u, v); }
    if (axis == 1) { return c + vec3<i32>(v, 0, u); }
    return c + vec3<i32>(u, v, 0);
}

@compute @workgroup_size(4, 4, 4)
fn connect(@builtin(global_invocation_id) id: vec3<u32>) {
    let c = vec3<i32>(id);
    if (any(c > vec3<i32>(${SEGMENT}))) { return; }
    let corner = build.grids[0].corner.xy;
    let per = build.grids[0].perLattice;
    let onSurface = any(c < vec3<i32>(2)) || any(c > vec3<i32>(LAST - 1));
    if (build.shell == 1u && !onSurface && all(c >= vec3<i32>(3)) && all(c <= vec3<i32>(LAST - 3))) { return; }

    for (var axis = 0; axis < 3; axis++) {
        if (c[axis] > LAST) { continue; }
        // Rule 2: is this edge ours, and does it belong to this piece?
        var cells: array<vec3<i32>, 4>;
        var cut: array<bool, 4>;
        var core = true;
        var ours = false;
        var others = false;
        var all4 = true;
        for (var n = 0; n < 4; n++) {
            cells[n] = cellAround(c, axis, n);
            cut[n] = cellInside(corner + cells[n].xy, per);
            all4 = all4 && cut[n];
            if (!cut[n]) { continue; }
            core = core && inCore(cells[n]);
            let cube = cubeOf(cells[n]);
            ours = ours || cube == SELF;
            others = others || ((build.finer >> cube) & 1u) != 0u || (cube > SELF && ((build.equal >> cube) & 1u) != 0u);
        }
        if (!ours || others || core != (build.shell == 0u)) { continue; }
        var step = vec3<i32>(0);
        step[axis] = 1;
        let d = rock(c);
        if (d == rock(c + step)) { continue; }
        var v: array<u32, 4>;
        for (var n = 0; n < 4; n++) {
            v[n] = NONE;
            if (cut[n]) { v[n] = vertexOf(cells[n]); }
        }
        if (all4) { quad(v, d); continue; }
        // On the rim: the rim vertex stands in for the cells the terrain keeps.
        let rim = cellVertex[rimSlot(c.xy)];
        extendToRim(c.xy);
        for (var n = 0; n < 4; n++) {
            if (cut[n] && cut[(n + 1) & 3]) { triangle(rim, v[n], v[(n + 1) & 3], d); }
        }
    }

    // One triangle per rim edge is left, between the terrain's edge A, B and
    // the insert cell at B's ground. It belongs to the cube of that cell.
    if (c.z > LAST) { return; }
    let rim = select(NONE, cellVertex[rimSlot(c.xy)], all(c.xy <= vec2<i32>(${SEGMENT})));
    if (rim == NONE) { return; }
    for (var axis = 0; axis < 2; axis++) {
        if (c[axis] > LAST) { continue; }
        var back = vec3<i32>(0);
        back[1 - axis] = -1;
        let here = cellInside(corner + c.xy, per);
        if (here == cellInside(corner + c.xy + back.xy, per)) { continue; }
        let cell = select(c + back, c, here);
        if (cubeOf(cell) != SELF || inCore(cell) != (build.shell == 0u)) { continue; }
        var step = vec3<i32>(0);
        step[axis] = 1;
        let d = rock(c + step);
        if (d == rock(c + step + vec3<i32>(0, 0, 1))) { continue; }
        let next = cellVertex[rimSlot((c + step).xy)];
        let end = cellVertex[cellIndex(0, cell)];
        extendToRim(c.xy);
        extendToRim((c + step).xy);
        if (here == (axis == 0)) { triangle(rim, next, end, d); } else { triangle(rim, end, next, d); }
    }
}
`;
}
