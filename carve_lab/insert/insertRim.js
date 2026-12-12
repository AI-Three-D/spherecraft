// Where an insert meets the terrain: which of its grid columns lie on the
// rim, and which terrain vertex each of those is.

/** columnInfo bits: the cell whose first corner this column is belongs to the insert. */
export const CELL_INSIDE = 0x80000000;
/** The column keeps the plain terrain surface (the rim and the columns next to it). */
export const COLUMN_PLAIN = 0x40000000;
/** Rim vertex index in the low bits; all ones when the column is not on the rim. */
export const NO_RIM = 0x3fffffff;

/**
 * Columns are the hole's vertices at one depth, row-major, (width + 1) × (height + 1).
 *
 * @param {object} hole             hole.js
 * @param {import('../patchTree.js').PatchTree} tree
 * @param {number} depth            at or below the hole's carve depth
 * @returns {{ columnsX: number, columnsY: number, info: Uint32Array, rimCount: number, rim: Uint32Array,
 *   table: {x0: number, y0: number, width: number, height: number} }}
 *   `rim` holds (tile table index, grid vertex, column x, column y) per rim vertex. The tile is one that keeps
 *   a cell at that vertex, so it draws the vertex. `table` is the rectangle of tiles around the hole.
 */
export function buildRim(hole, tree, depth) {
    const cell = tree.cellFine(depth), span = tree.span(depth), n = tree.segments;
    if (cell > hole.latticeFine) throw new Error(`insert: depth ${depth} is coarser than the lattice`);
    const per = hole.latticeFine / cell;
    const W = hole.width * per, H = hole.height * per, columnsX = W + 1, columnsY = H + 1;
    const b = hole.bounds;
    const table = { x0: Math.ceil(b.x0 / span) - 1, y0: Math.ceil(b.y0 / span) - 1 };
    table.width = Math.floor(b.x1 / span) - table.x0 + 1;
    table.height = Math.floor(b.y1 / span) - table.y0 + 1;

    const inside = (i, j) => i >= 0 && j >= 0 && i < W && j < H
        && hole.mask[Math.floor(j / per) * hole.width + Math.floor(i / per)] === 1;
    const info = new Uint32Array(columnsX * columnsY);
    const rim = [];
    const onRim = [];
    for (let j = 0; j < columnsY; j++) {
        // Rim columns lie on lattice lines, so most columns can skip the test.
        const lineY = j % per === 0;
        for (let i = 0; i < columnsX; i++) {
            let word = NO_RIM;
            const here = inside(i, j);
            if (lineY || i % per === 0) {
                const cells = [[i - 1, j - 1], [i, j - 1], [i - 1, j], [i, j]];
                const kept = cells.filter(([x, y]) => !inside(x, y));
                if (kept.length > 0 && kept.length < 4) {
                    const [kx, ky] = kept[0];
                    const tx = Math.floor((b.x0 + kx * cell) / span), ty = Math.floor((b.y0 + ky * cell) / span);
                    const gx = (b.x0 + i * cell - tx * span) / cell, gy = (b.y0 + j * cell - ty * span) / cell;
                    word = rim.length / 4;
                    rim.push((ty - table.y0) * table.width + tx - table.x0, gy * (n + 1) + gx, i, j);
                    onRim.push(i, j);
                }
            }
            info[j * columnsX + i] = (word | (here ? CELL_INSIDE : 0)) >>> 0;
        }
    }
    for (let k = 0; k < onRim.length; k += 2) {
        for (let y = Math.max(0, onRim[k + 1] - 1); y <= Math.min(H, onRim[k + 1] + 1); y++) {
            for (let x = Math.max(0, onRim[k] - 1); x <= Math.min(W, onRim[k] + 1); x++) {
                info[y * columnsX + x] = (info[y * columnsX + x] | COLUMN_PLAIN) >>> 0;
            }
        }
    }
    return { columnsX, columnsY, info, rimCount: rim.length / 4, rim: Uint32Array.from(rim), table };
}

/**
 * Check an insert's triangles: every edge must be used once in each direction,
 * except the rim's, which the terrain completes. Vertices are matched by
 * `keyOf`, because segments repeat the vertices they share.
 *
 * @param {Uint32Array} indices
 * @param {(vertex: number) => string|number} keyOf   equal for coincident vertices
 * @param {(vertex: number) => boolean} isRim
 * @returns {{ triangles: number, degenerate: number, open: number, rimEdges: number }}
 *   `open` counts unmatched edges that are not rim edges: cracks.
 */
export function checkEdges(indices, keyOf, isRim) {
    const balance = new Map();
    const ids = new Map();
    const id = (v) => { const k = keyOf(v); let i = ids.get(k); if (i === undefined) ids.set(k, (i = ids.size)); return i; };
    const rimIds = new Set();
    let degenerate = 0;
    const add = (a, b) => {
        const key = a < b ? a * 2 ** 26 + b : b * 2 ** 26 + a;
        balance.set(key, (balance.get(key) ?? 0) + (a < b ? 1 : -1));
    };
    for (let t = 0; t < indices.length; t += 3) {
        const v = [indices[t], indices[t + 1], indices[t + 2]];
        const k = v.map(id);
        v.forEach((x, i) => { if (isRim(x)) rimIds.add(k[i]); });
        if (k[0] === k[1] || k[1] === k[2] || k[2] === k[0]) { degenerate++; continue; }
        add(k[0], k[1]); add(k[1], k[2]); add(k[2], k[0]);
    }
    let open = 0, rimEdges = 0;
    for (const [key, n] of balance) {
        if (n === 0) continue;
        const a = Math.floor(key / 2 ** 26), b = key % 2 ** 26;
        if (rimIds.has(a) && rimIds.has(b)) rimEdges += Math.abs(n); else open += Math.abs(n);
    }
    return { triangles: indices.length / 3, degenerate, open, rimEdges };
}
