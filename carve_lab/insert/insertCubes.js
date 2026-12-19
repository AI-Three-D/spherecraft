// Which cubes of the segment grid a feature can have surface in at a depth.

import { countCells } from '../hole.js';
import { SEGMENT } from './insertMesh.wgsl.js';

/**
 * One column of cubes: which of them can hold surface, or null for none.
 * @param {object} hole        hole.js
 * @param {import('../patchTree.js').PatchTree} tree
 * @param {number} depth
 * @param {number} x           the column's address at this depth
 * @param {number} y
 * @param {(x0: number, y0: number, x1: number, y1: number) => [number, number]} heightRange
 *   lowest and highest surface (metres above the planet's radius) over a rectangle in fine units
 * @returns {{ cornerX: number, cornerY: number, z0: number, z1: number } | null}
 *   corner: its first column of samples counted from the hole's; z0..z1: the cubes' addresses in height, inclusive
 */
export function cubeColumn(hole, tree, depth, x, y, heightRange) {
    const cellFine = tree.cellFine(depth), cell = cellFine * tree.fineMeters, per = hole.latticeFine / cellFine, side = SEGMENT * cellFine;
    const cornerX = x * SEGMENT - hole.originX / cellFine, cornerY = y * SEGMENT - hole.originY / cellFine;
    if (!countCells(hole, Math.floor(cornerX / per), Math.floor(cornerY / per),
        Math.floor((cornerX + SEGMENT - 1) / per), Math.floor((cornerY + SEGMENT - 1) / per))) return null;
    const [lo, hi] = heightRange(x * side, y * side, (x + 1) * side, (y + 1) * side);
    return { cornerX, cornerY, z0: Math.floor((lo / cell - 1) / SEGMENT), z1: Math.floor((hi / cell + 1) / SEGMENT) };
}

/** Every cube of a depth that can hold surface: { x, y, z, cornerX, cornerY }. */
export function listCubes(hole, tree, depth, heightRange) {
    const side = SEGMENT * tree.cellFine(depth), b = hole.bounds, cubes = [];
    for (let y = Math.floor(b.y0 / side); y <= Math.floor((b.y1 - 1) / side); y++) {
        for (let x = Math.floor(b.x0 / side); x <= Math.floor((b.x1 - 1) / side); x++) {
            const c = cubeColumn(hole, tree, depth, x, y, heightRange);
            if (c) for (let z = c.z0; z <= c.z1; z++) cubes.push({ x, y, z, cornerX: c.cornerX, cornerY: c.cornerY });
        }
    }
    return cubes;
}
