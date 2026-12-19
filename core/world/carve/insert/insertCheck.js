// Is an insert closed? Reads its segments as the draw shader does and checks
// them as one mesh, whatever mix of depths they are at.

import { STEPS } from './insertMesh.wgsl.js';

/**
 * Every edge must be used once in each direction, except the rim's, which the
 * terrain completes.
 *
 * @param {Uint32Array} indices
 * @param {Array<string|number>} keys    per vertex, equal for coincident vertices
 * @param {(vertex: number) => boolean} isRim
 * @returns {{ triangles: number, degenerate: number, open: number, rimEdges: number, openVertices: number[] }}
 *   `open` counts unmatched edges that are not rim edges: cracks. `openVertices` holds an example vertex of each, up to 20.
 */
export function checkEdges(indices, keys, isRim) {
    const ids = new Map(), idOf = new Uint32Array(keys.length), example = [];
    keys.forEach((k, v) => { let i = ids.get(k); if (i === undefined) { ids.set(k, (i = ids.size)); example.push(v); } idOf[v] = i; });
    const balance = new Map();
    const add = (a, b) => { const key = a < b ? a * 2 ** 26 + b : b * 2 ** 26 + a; balance.set(key, (balance.get(key) ?? 0) + (a < b ? 1 : -1)); };
    let degenerate = 0;
    for (let t = 0; t < indices.length; t += 3) {
        const a = idOf[indices[t]], b = idOf[indices[t + 1]], c = idOf[indices[t + 2]];
        if (a === b || b === c || c === a) { degenerate++; continue; }
        add(a, b); add(b, c); add(c, a);
    }
    let open = 0, rimEdges = 0;
    const openVertices = [];
    for (const [key, n] of balance) {
        if (n === 0) continue;
        const a = example[Math.floor(key / 2 ** 26)], b = example[key % 2 ** 26];
        if (isRim(a) && isRim(b)) rimEdges += Math.abs(n);
        else { open += Math.abs(n); if (openVertices.length < 20) openVertices.push(a); }
    }
    return { triangles: indices.length / 3 - degenerate, degenerate, open, rimEdges, openVertices };
}

/**
 * @param {Array<{ originX: number, originY: number, level: number, cellFine: number, words: Uint32Array, indices: Uint16Array }>} segments
 *   records as in the segment pool, vertex words (three per vertex) and indices from the segment's first vertex
 * @returns {ReturnType<typeof checkEdges>} with `shared`: vertices that more than one segment holds, and `openAt`: where
 *   open edges are, fine units from the hole's origin and above the planet's radius
 */
export function checkSegments(segments) {
    const keys = [], rim = [], at = [], indices = new Uint32Array(segments.reduce((a, s) => a + s.indices.length, 0));
    let next = 0;
    for (const s of segments) {
        const first = keys.length, scale = s.cellFine / STEPS;
        for (let i = 0; i < s.indices.length; i++) indices[next++] = first + s.indices[i];
        for (let v = 0; v < s.words.length; v += 3) {
            const a = s.words[v], b = s.words[v + 1], isRim = (a & 0xffff) === 0xffff;
            // Fine units are whole steps at every depth: positions compare exactly.
            const p = isRim ? [s.originX + ((a >>> 16) & 255) * s.cellFine, s.originY + (a >>> 24) * s.cellFine, NaN]
                : [s.originX + (a & 0xffff) * scale - 2 * s.cellFine, s.originY + (a >>> 16) * scale - 2 * s.cellFine, s.level * s.cellFine + (b & 0xffff) * scale - 2 * s.cellFine];
            rim.push(isRim);
            at.push(p);
            keys.push(p.join());
        }
    }
    const result = checkEdges(indices, keys, v => rim[v]);
    return { ...result, shared: keys.length - new Set(keys).size, openAt: result.openVertices.map(v => at[v]) };
}
