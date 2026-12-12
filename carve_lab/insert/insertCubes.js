// Which cubes of the segment grid a feature can have surface in at a depth.

import { countCells } from '../hole.js';
import { SEGMENT } from './insertMesh.wgsl.js';

/**
 * @param {object} hole        hole.js
 * @param {import('../patchTree.js').PatchTree} tree
 * @param {number} depth
 * @param {(x0: number, y0: number, x1: number, y1: number) => [number, number]} heightRange
 *   lowest and highest surface (metres above the planet's radius) over a rectangle in fine units
 * @returns {Array<{ x: number, y: number, z: number, cornerX: number, cornerY: number }>}
 *   x, y, z: the cube's address at this depth; corner: its first column counted from the hole's
 */
export function listCubes(hole, tree, depth, heightRange) {
    const cellFine = tree.cellFine(depth), cell = cellFine * tree.fineMeters, per = hole.latticeFine / cellFine;
    const holeX = hole.originX / cellFine, holeY = hole.originY / cellFine;
    const cubes = [];
    for (let y = Math.floor(holeY / SEGMENT); y <= Math.floor((holeY + hole.height * per) / SEGMENT); y++) {
        for (let x = Math.floor(holeX / SEGMENT); x <= Math.floor((holeX + hole.width * per) / SEGMENT); x++) {
            const cornerX = x * SEGMENT - holeX, cornerY = y * SEGMENT - holeY;
            // Cells of the cube and of the ring below it.
            if (!countCells(hole, Math.floor((cornerX - 1) / per), Math.floor((cornerY - 1) / per),
                Math.floor((cornerX + SEGMENT - 1) / per), Math.floor((cornerY + SEGMENT - 1) / per))) continue;
            const [lo, hi] = heightRange((x * SEGMENT - 1) * cellFine, (y * SEGMENT - 1) * cellFine, (x + 1) * SEGMENT * cellFine, (y + 1) * SEGMENT * cellFine);
            for (let z = Math.floor((lo / cell - 1) / SEGMENT); z <= Math.floor((hi / cell + 1) / SEGMENT); z++) cubes.push({ x, y, z, cornerX, cornerY });
        }
    }
    return cubes;
}
