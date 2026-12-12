// Is an insert closed? Reads its segments as the draw shader does and checks
// them as one mesh.

import { SEGMENT, STEPS } from './insertMesh.wgsl.js';
import { checkEdges } from './insertRim.js';

/**
 * @param {Array<{ x: number, y: number, z: number, words: Uint32Array, indices: Uint16Array }>} segments
 *   cube addresses, vertex words (three per vertex) and indices from the segment's first vertex
 * @returns {ReturnType<typeof checkEdges>} with `shared`: vertices that more than one segment holds
 */
export function checkSegments(segments) {
    const keys = [], rim = [], indices = new Uint32Array(segments.reduce((a, s) => a + s.indices.length, 0));
    let at = 0;
    for (const s of segments) {
        const first = keys.length;
        for (let i = 0; i < s.indices.length; i++) indices[at + i] = first + s.indices[i];
        at += s.indices.length;
        for (let v = 0; v < s.words.length; v += 3) {
            const a = s.words[v], b = s.words[v + 1];
            const isRim = (a & 0xffff) === 0xffff;
            rim.push(isRim);
            // Rim vertices by column, the others by position on the grid the whole depth shares.
            keys.push(isRim ? `r${s.x * SEGMENT + ((a >>> 16) & 255)},${s.y * SEGMENT + (a >>> 24)}`
                : `${(s.x * SEGMENT - 1) * STEPS + (a & 0xffff)},${(s.y * SEGMENT - 1) * STEPS + (a >>> 16)},${(s.z * SEGMENT - 1) * STEPS + (b & 0xffff)}`);
        }
    }
    const distinct = new Set(keys).size;
    return { ...checkEdges(indices, v => keys[v], v => rim[v]), shared: keys.length - distinct };
}
