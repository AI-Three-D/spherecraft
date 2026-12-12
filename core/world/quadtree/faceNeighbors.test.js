import { describe, expect, it } from 'vitest';
import { TileAddress } from './tileAddress.js';
import { wrapNeighborGridJS } from './gpuQuadtreeDiagnosticHelpers.js';
import { buildInstanceBuilderShaderSource } from './instanceBufferBuilder.wgsl.js';

// The tiles are drawn with getCubePoint's mapping; the tile across a face edge must be the one that holds
// the points just beyond that edge.
const cube = (f, x, y) => [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][f];
function faceUV(d) {
    const a = d.map(Math.abs);
    if (a[0] >= a[1] && a[0] >= a[2]) return d[0] > 0 ? [0, -d[2] / a[0], d[1] / a[0]] : [1, d[2] / a[0], d[1] / a[0]];
    if (a[1] >= a[2]) return d[1] > 0 ? [2, d[0] / a[1], -d[2] / a[1]] : [3, d[0] / a[1], d[2] / a[1]];
    return d[2] > 0 ? [4, d[0] / a[2], d[1] / a[2]] : [5, -d[0] / a[2], d[1] / a[2]];
}
function* crossings() {
    for (const depth of [1, 3, 5]) {
        const gs = 1 << depth, max = gs - 1;
        for (let face = 0; face < 6; face++) for (let dir = 0; dir < 4; dir++) for (let k = 0; k < gs; k++) {
            const [x, y] = [[-1, k], [gs, k], [k, -1], [k, gs]][dir];
            const px = dir === 0 ? -1e-6 : dir === 1 ? 1 + 1e-6 : (k + 0.5) / gs;
            const py = dir === 2 ? -1e-6 : dir === 3 ? 1 + 1e-6 : (k + 0.5) / gs;
            const [f, u, v] = faceUV(cube(face, px * 2 - 1, py * 2 - 1));
            const cell = (s) => Math.min(max, Math.floor((s + 1) / 2 * gs));
            yield { face, depth, dir, x, y, want: [f, cell(u), cell(v)] };
        }
    }
}

// wrapNeighbor's face table, read from the shader source: one return per face and direction.
function shaderTable() {
    const code = buildInstanceBuilderShaderSource();
    const body = code.slice(code.indexOf('fn wrapNeighbor('));
    const table = {};
    for (const m of body.slice(0, body.indexOf('\n}')).matchAll(/if \(face == (\d)u\) \{([\s\S]*?)\n\s*\}/g)) {
        for (const r of m[2].matchAll(/dir == (\d)\) \{ return vec3<u32>\((\d)u, ([^,]+), ([^)]+)\)/g)) {
            const expr = (e) => new Function('maxu', 'cux', 'cuy', `return ${e.replace(/(\d)u\b/g, '$1')};`);
            table[`${m[1]},${r[1]}`] = [Number(r[2]), expr(r[3]), expr(r[4])];
        }
    }
    return table;
}

describe('cube face neighbours', () => {
    it('TileAddress wraps across every face edge onto the adjacent tile', () => {
        for (const c of crossings()) {
            const n = TileAddress._wrapFaceEdge(c.face, c.x, c.y, c.depth);
            expect([n.face, n.x, n.y], JSON.stringify(c)).toEqual(c.want);
        }
    });

    it('the diagnostics helper wraps the same way', () => {
        for (const c of crossings()) {
            const n = wrapNeighborGridJS(c.face, c.depth, c.x, c.y);
            expect([n.face, n.x, n.y], JSON.stringify(c)).toEqual(c.want);
        }
    });

    it('the instance builder shader wraps the same way', () => {
        const table = shaderTable();
        expect(Object.keys(table)).toHaveLength(24);
        for (const c of crossings()) {
            const max = (1 << c.depth) - 1, cl = (s) => Math.max(0, Math.min(max, s));
            const [f, fx, fy] = table[`${c.face},${c.dir}`];
            const args = [max, cl(c.x), cl(c.y)];
            expect([f, fx(...args), fy(...args)], JSON.stringify(c)).toEqual(c.want);
        }
    });
});
