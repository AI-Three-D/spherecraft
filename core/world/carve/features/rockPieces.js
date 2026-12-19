// Reusable pieces of wall: the rock of rock.js, computed once and stored.
//
// A piece is a map of how far the rock stands back, and its tint: PIECE_LONG
// metres along the wall by PIECE_HIGH metres through the layers, at every mesh
// cell size. A wall is laid out from a few of them. Each stretch picks one,
// mirrored or not, starting at any point of it, and runs into the next over a
// few metres. All pieces hold the same layers at the same heights, so beds run
// on from one to the next, and a cliff of any height shows the layers it cuts
// through: nothing has to be scaled.
//
// Only the shape is shared. The mesh is still built in place (insertMesher.js).

export const PIECES = 4;
export const PIECE_LONG = 128;
export const PIECE_HIGH = 104;
const CELL = 0.5;                       // metres, finest level
const LEVELS = 5;                       // up to cells of 8 m
const STRETCH = 100;                    // metres of wall per piece
const OVERLAP = 5, ROW_OVERLAP = 4;     // metres over which pieces, and rows of them, run into each other
const ROW = PIECE_HIGH - 2 * ROW_OVERLAP;

const size = (level) => [PIECE_LONG / CELL >> level, PIECE_HIGH / CELL >> level];
const levelWords = Array.from({ length: LEVELS }, (_, k) => size(k)[0] * size(k)[1]);
const PIECE_WORDS = levelWords.reduce((a, b) => a + b, 0);
/** Floats of all pieces together. */
export const PIECE_FLOATS = PIECE_WORDS * PIECES;
/** Every level of every piece: what one dispatch of the bake computes. */
export const BAKES = Array.from({ length: PIECES * LEVELS }, (_, n) => {
    const piece = Math.floor(n / LEVELS), level = n % LEVELS, [width, height] = size(level);
    return { piece, level, width, height, cell: CELL * 2 ** level, offset: piece * PIECE_WORDS + levelWords.slice(0, level).reduce((a, b) => a + b, 0) };
});

/** Reading the pieces. Needs rockPieceWord(i) from whoever binds them, and rock.js's `feature` fields. */
export const ROCK_PIECES_WGSL = /* wgsl */`
// How far back (-1..2) and tint (0..1) in one number that a float holds exactly.
fn packPiece(v: vec2<f32>) -> f32 {
    let q = vec2<u32>(clamp(vec2<f32>((v.x + 1.0) / 3.0, v.y), vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(65535.0, 255.0) + 0.5);
    return f32(q.x * 256u + q.y);
}
fn unpackPiece(w: f32) -> vec2<f32> {
    let q = u32(w);
    return vec2<f32>(f32(q >> 8u) / 65535.0 * 3.0 - 1.0, f32(q & 255u) / 255.0);
}
const PIECE_LEVEL_AT = array<u32, ${LEVELS}>(${BAKES.slice(0, LEVELS).map(b => `${b.offset}u`).join(', ')});
// One piece at x metres along and y metres through the layers.
fn pieceAt(piece: u32, at: vec2<f32>, level: u32) -> vec2<f32> {
    let n = vec2<i32>(${size(0)[0]}, ${size(0)[1]}) >> vec2<u32>(level);
    let g = at / (${CELL} * f32(1u << level)) - 0.5;
    let i = clamp(vec2<i32>(floor(g)), vec2<i32>(0), n - 2);
    let f = clamp(g - vec2<f32>(i), vec2<f32>(0.0), vec2<f32>(1.0));
    let start = piece * ${PIECE_WORDS}u + PIECE_LEVEL_AT[level] + u32(i.y * n.x + i.x);
    let a = mix(unpackPiece(rockPieceWord(start)), unpackPiece(rockPieceWord(start + 1u)), f.x);
    let b = mix(unpackPiece(rockPieceWord(start + u32(n.x))), unpackPiece(rockPieceWord(start + u32(n.x) + 1u)), f.x);
    return mix(a, b, f.y);
}
// Stretch j of a row, x metres from its start (a little before and after it too).
fn stretchAt(j: i32, row: i32, x: f32, y: f32, level: u32) -> vec2<f32> {
    let h = hashU(vec3<i32>(j, row, i32(feature.rockSeed) + 91));
    let first = ${OVERLAP}.0 + f32((h >> 8u) & 255u) / 255.0 * ${PIECE_LONG - STRETCH - 2 * OVERLAP}.0;
    let along = first + x;
    return pieceAt(h % ${PIECES}u, vec2<f32>(select(along, ${PIECE_LONG}.0 - along, ((h >> 20u) & 1u) == 1u), y), level);
}
fn rowAt(row: i32, s: f32, y: f32, level: u32) -> vec2<f32> {
    let u = s / ${STRETCH}.0 + 0.37 * f32(row);
    let j = i32(floor(u));
    let x = (u - f32(j)) * ${STRETCH}.0;
    let here = stretchAt(j, row, x, y + ${ROW_OVERLAP}.0, level);
    if (x < ${STRETCH - OVERLAP}.0) { return here; }
    return mix(here, stretchAt(j + 1, row, x - ${STRETCH}.0, y + ${ROW_OVERLAP}.0, level), smoothstep(${STRETCH - OVERLAP}.0, ${STRETCH}.0, x));
}
fn storedRock(bed: f32, s: f32, cell: f32) -> vec2<f32> {
    let level = u32(clamp(round(log2(cell / ${CELL})), 0.0, ${LEVELS - 1}.0));
    let r = bed / ${ROW}.0;
    let row = i32(floor(r));
    let y = (r - f32(row)) * ${ROW}.0;
    let here = rowAt(row, s, y, level);
    if (y < ${ROW - ROW_OVERLAP}.0) { return here; }
    return mix(here, rowAt(row + 1, s, y - ${ROW}.0, level), smoothstep(${ROW - ROW_OVERLAP}.0, ${ROW}.0, y));
}
`;

/** Computes one level of one piece: the rock of a stretch of wall far from all others. Needs the generator's wgsl around it. */
export const ROCK_BAKE_WGSL = /* wgsl */`
struct RockBake { offset: u32, width: u32, height: u32, piece: u32, cell: f32, pad0: f32, pad1: f32, pad2: f32 }
@group(0) @binding(0) var<uniform> bake: RockBake;
@group(0) @binding(3) var<storage, read_write> baked: array<f32>;
@compute @workgroup_size(8, 8)
fn bakeRock(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= bake.width || id.y >= bake.height) { return; }
    let at = (vec2<f32>(id.xy) + 0.5) * bake.cell;
    baked[bake.offset + id.y * bake.width + id.x] = packPiece(computedRock(at.y - ${ROW_OVERLAP}.0, at.x + 5000.0 * f32(bake.piece + 1u), bake.cell));
}
`;
