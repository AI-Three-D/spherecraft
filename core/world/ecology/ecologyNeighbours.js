// @ts-nocheck
// The ecology field's tiles across each edge and corner (EcologyField.js keeps a table of them; ecologyField.wgsl.js
// ecologyTexelRef reads it). Each texel of the field is its own tile's alone, at its middle, so a reader blending
// between texels past a tile's edge must take the next ones from the tile across it: on the same face, or on the next
// one, whose texels may run turned or mirrored against these.
//
// A turn (0..7) takes a vector in this tile's texel frame to the neighbour's: bit 2 swaps x and y, then bits 0-1 turn
// it by a quarter that many times (x, y) -> (-y, x). The same in WGSL: ECO_TURN_WGSL.

import { ECO_FACES, directionToFace, faceDirection } from './ecologyLattice.js';

/** The eight directions (sx, sy) of a tile's neighbours, in the table's slot order. */
export const ECO_NEIGHBOUR_DIRS = Object.freeze([[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]);
/** Words per layer in the table: two per direction (entry, the neighbour's key lo). */
export const ECO_NEIGHBOUR_WORDS = 16;

/** A direction's slot in the table: its place in the 3 x 3 block around the tile, the middle left out. */
export function neighbourSlot(sx, sy) {
    const k = (sx + 1) + 3 * (sy + 1);
    return k > 4 ? k - 1 : k;
}

export function ecoTurn([x, y], code) {
    let w = (code & 4) ? [y, x] : [x, y];
    for (let k = 0; k < (code & 3); k++) w = [-w[1], w[0]];
    return w;
}

export const ECO_TURN_WGSL = /* wgsl */`
fn ecoTurn(v: vec2<f32>, code: u32) -> vec2<f32> {
    let w = select(v, v.yx, (code & 4u) != 0u);
    // k quarter turns at once (no loop: shaders read it per texel): cos and sin of k * 90 degrees.
    let k = code & 3u;
    let c = select(select(0.0, -1.0, k == 2u), 1.0, k == 0u);
    let s = select(select(0.0, -1.0, k == 3u), 1.0, k == 1u);
    return vec2<f32>(c * w.x - s * w.y, s * w.x + c * w.y);
}
`;

/**
 * The tile across a tile's edge or corner (sx, sy in -1..1) at the same depth: { face, x, y, turn }, or null where
 * none is (past a face's corner: three faces meet at the cube's corner).
 */
export function neighbourTile(face, depth, x, y, sx, sy) {
    const n = 2 ** depth;
    const nx = x + sx, ny = y + sy;
    const inX = nx >= 0 && nx < n, inY = ny >= 0 && ny < n;
    if (inX && inY) return { face, x: nx, y: ny, turn: 0 };
    if (!inX && !inY) return null;
    if (sx !== 0 && sy !== 0) {
        // Past a corner by one face edge: the tile across that edge, moved along it.
        const edge = inX ? neighbourTile(face, depth, x, y, 0, sy) : neighbourTile(face, depth, x, y, sx, 0);
        if (!edge) return null;
        const t = ecoTurn(inX ? [sx, 0] : [0, sy], edge.turn);
        return { face: edge.face, x: edge.x + t[0], y: edge.y + t[1], turn: edge.turn };
    }
    // Across a face edge. The faces' (u, v) are lengths on the cube, so unfolded about the edge the next face's run on
    // from these, turned or mirrored: the edge itself (two of its points, on both faces) gives the direction along it,
    // and out of this tile is into that one, off the edge it lies on.
    const along = sx ? [0, 1] : [1, 0];
    const edgeAt = t => sx ? [(sx > 0 ? x + 1 : x) / n, (y + t) / n] : [(x + t) / n, (sy > 0 ? y + 1 : y) / n];
    const [mu, mv] = edgeAt(0.5);
    const next = directionToFace(faceDirection(face, mu + sx * 1e-3 / n, mv + sy * 1e-3 / n)).face;
    const on = t => { const [u, v] = edgeAt(t); const q = uvOnFace(next, faceDirection(face, u, v)); return [q[0] * n, q[1] * n]; };
    const a = on(0.25), b = on(0.75);
    const alongNext = [Math.round((b[0] - a[0]) * 2), Math.round((b[1] - a[1]) * 2)];
    const tol = 1e-6 * n;
    const inward = Math.abs(a[0]) < tol ? [1, 0] : Math.abs(a[0] - n) < tol ? [-1, 0]
        : Math.abs(a[1]) < tol ? [0, 1] : Math.abs(a[1] - n) < tol ? [0, -1] : null;
    if (!inward) return null;
    for (let code = 0; code < 8; code++) {
        const o = ecoTurn([sx, sy], code), l = ecoTurn(along, code);
        if (o[0] === inward[0] && o[1] === inward[1] && l[0] === alongNext[0] && l[1] === alongNext[1]) {
            const mid = [(a[0] + b[0]) / 2 + inward[0] * 0.5, (a[1] + b[1]) / 2 + inward[1] * 0.5];
            return { face: next, x: Math.floor(mid[0]), y: Math.floor(mid[1]), turn: code };
        }
    }
    return null;
}

// A direction's (u, v) on a given face's plane (past 0..1 when it falls on another face): ecologyLattice.wgsl.js
// ecoUvOnFace.
function uvOnFace(face, dir) {
    const F = ECO_FACES[face];
    const k = dir[0] * F.axis[0] + dir[1] * F.axis[1] + dir[2] * F.axis[2];
    const c = dir.map(v => v / k);
    return [(c[0] * F.u[0] + c[1] * F.u[1] + c[2] * F.u[2] + 1) / 2, (c[0] * F.v[0] + c[1] * F.v[1] + c[2] * F.v[2] + 1) / 2];
}

/** A tile's key in the field's records (as the terrain's tables: lo x | y << 16, hi depth | face << 16). */
export function tileKeyLo(x, y) { return ((x & 0xFFFF) | ((y & 0xFFFF) << 16)) >>> 0; }
export function tileKeyHi(face, depth) { return ((depth & 0xFFFF) | ((face & 0xFFFF) << 16)) >>> 0; }

/**
 * A layer's table entries into words (ECO_NEIGHBOUR_WORDS, at offset o): per direction, bit 31 set when layerOf names a
 * layer for the tile across, bits 0-11 that layer, 12-14 the turn, 16-18 the neighbour's face; then the neighbour's key
 * lo. layerOf(face, depth, x, y): the layer to read for that tile (EcologyField: only one whose field is made), or
 * undefined. The readers trust it: the table is rewritten, with the records, whenever a tile's layer or state changes.
 */
export function writeNeighbourEntries(words, o, tile, layerOf) {
    for (const [sx, sy] of ECO_NEIGHBOUR_DIRS) {
        const s = o + 2 * neighbourSlot(sx, sy);
        const nb = neighbourTile(tile.face, tile.depth, tile.x, tile.y, sx, sy);
        const layer = nb ? layerOf(nb.face, tile.depth, nb.x, nb.y) : undefined;
        if (layer === undefined) { words[s] = 0; words[s + 1] = 0; continue; }
        words[s] = ((1 << 31) | (layer & 0xFFF) | ((nb.turn & 7) << 12) | ((nb.face & 7) << 16)) >>> 0;
        words[s + 1] = tileKeyLo(nb.x, nb.y);
    }
}
