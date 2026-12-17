import { describe, expect, it } from 'vitest';
import { floodFieldWater } from './riverField.js';

// A W x H grid of texels; nbr by 4 sides (riverField.js order: +i, -i, +j, -j).
function grid(W, H, cell) {
    const n = W * H, ground = new Float32Array(n), level = new Float32Array(n), lakeLevel = new Float32Array(n).fill(NaN);
    const owner = new Int32Array(n), edgeOf = new Float32Array(n);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
        const c = cell(i, j), g = j * W + i;
        ground[g] = c.ground; level[g] = c.level; owner[g] = c.owner ?? 0; edgeOf[g] = c.edge;
        if (c.lake !== undefined) lakeLevel[g] = c.lake;
    }
    const nbr = (g, side) => {
        const i = g % W, j = (g - i) / W, a = i + (side === 0) - (side === 1), b = j + (side === 2) - (side === 3);
        return a < 0 || b < 0 || a >= W || b >= H ? -1 : b * W + a;
    };
    return { count: n, nbr, ground, level, lakeLevel, owner, edgeOf, spillM: 3, at: (i, j) => j * W + i };
}

describe('floodFieldWater', () => {
    it('gives ground beside a river the level of the water that reaches it, not its station\'s', () => {
        // A channel along j = 0 falling from 101 (i < 5) to 98 (i >= 5); beside it at j = 1..3, i >= 5, ground
        // at 99.5 whose nearest station is the upper reach (level 101, as round a bend): it borders only the
        // lower water and stays dry, as the river beside it leaves it.
        const F = grid(10, 4, (i, j) => j === 0
            ? { ground: 96, level: i < 5 ? 101 : 98, edge: -2 }
            : i >= 5 ? { ground: 99.5, level: 101, edge: 1 } : { ground: 102, level: 101, edge: 1 });
        const wet = floodFieldWater(F);
        for (let i = 0; i < 10; i++) expect(wet[F.at(i, 0)]).toBe(1);
        for (let i = 5; i < 10; i++) for (let j = 1; j < 4; j++) expect(wet[F.at(i, j)]).toBe(0);
    });

    it('floods low ground beside a river at the level it is reached from, the highest one', () => {
        // The same, ground at 97.5 beside the lower reach: under the water (98) that reaches it.
        const F = grid(10, 3, (i, j) => j === 0
            ? { ground: 96, level: i < 5 ? 101 : 98, edge: -2 }
            : i >= 5 ? { ground: 97.5, level: 101, edge: 1 } : { ground: 102, level: 101, edge: 1 });
        const wet = floodFieldWater(F);
        for (let i = 5; i < 10; i++) {
            expect(wet[F.at(i, 1)]).toBe(1);
            expect(F.level[F.at(i, 1)]).toBeCloseTo(98, 4);
        }
        // Reached from the upper reach too (at its level, 101: under its own), it takes that one.
        const G = grid(10, 3, (i, j) => j === 0
            ? { ground: 96, level: i < 5 ? 101 : 98, edge: -2 }
            : { ground: 97.5, level: 100, edge: 1 });
        const wet2 = floodFieldWater(G);
        for (let i = 0; i < 10; i++) {
            expect(wet2[G.at(i, 2)]).toBe(1);
            expect(G.level[G.at(i, 2)]).toBeCloseTo(100, 4);
        }
    });

    it('keeps a lake\'s level and the channel\'s own', () => {
        const F = grid(6, 3, (i, j) => j === 0 ? { ground: 96, level: 98, edge: -2 }
            : { ground: 97, level: 99, edge: 1, owner: -1, lake: 99 });
        const wet = floodFieldWater(F);
        for (let i = 0; i < 6; i++) {
            expect(F.level[F.at(i, 0)]).toBe(98);
            expect(wet[F.at(i, 2)]).toBe(1);
            expect(F.level[F.at(i, 2)]).toBe(99);
        }
    });

    it('does not reach past spillM beyond the channel', () => {
        const F = grid(3, 6, (i, j) => ({ ground: j === 0 ? 96 : 97, level: 98, edge: j === 0 ? -2 : 2 * j }));
        const wet = floodFieldWater(F);
        expect(wet[F.at(1, 1)]).toBe(1);
        expect(wet[F.at(1, 2)]).toBe(0);
    });
});
