// A hole in the heightfield: a set of cells on one coarse lattice.
//
// Positions are integers in "fine units": one unit is the vertex spacing of
// the finest quadtree depth (0.5 m on the current planet), counted from the
// face's (0, 0) corner. A tile at depth d spans `segments << (maxDepth - d)`
// units and its cells are `1 << (maxDepth - d)` units wide. The lattice
// spacing is a power of two in the same units, so at every depth where a
// tile's cell is no wider than a lattice cell, the hole is an exact union of
// that tile's cells and its rim runs along that tile's grid lines.

export const HOLE_SHAPES = Object.freeze(['rect', 'ellipse', 'blob']);

/**
 * @param {object} o
 * @param {number} o.latticeFine   lattice spacing in fine units (power of two)
 * @param {number} o.originX       fine-unit x of the mask's (0, 0) cell; a multiple of latticeFine
 * @param {number} o.originY
 * @param {number} o.width         mask width in lattice cells
 * @param {number} o.height
 * @param {Uint8Array} o.mask      width*height, 1 = removed
 */
export function createHole({ latticeFine, originX, originY, width, height, mask }) {
    if (!Number.isInteger(latticeFine) || latticeFine < 1 || (latticeFine & (latticeFine - 1)) !== 0) {
        throw new Error(`hole: lattice spacing must be a power of two in fine units, got ${latticeFine}`);
    }
    if (originX % latticeFine !== 0 || originY % latticeFine !== 0) {
        throw new Error('hole: origin must lie on the lattice');
    }
    if (mask.length !== width * height) throw new Error('hole: mask size mismatch');
    // Summed-area table for O(1) "any removed cell in this lattice range" queries.
    const sat = new Uint32Array((width + 1) * (height + 1));
    for (let y = 0; y < height; y++) {
        let row = 0;
        for (let x = 0; x < width; x++) {
            row += mask[y * width + x] ? 1 : 0;
            sat[(y + 1) * (width + 1) + x + 1] = sat[y * (width + 1) + x + 1] + row;
        }
    }
    // Removed cells with a kept (or outside) neighbour: the nearest point of
    // the hole to any outside point lies on one of them.
    const boundary = [];
    let count = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (!mask[y * width + x]) continue;
            count++;
            const at = (cx, cy) => cx >= 0 && cy >= 0 && cx < width && cy < height && mask[cy * width + cx] === 1;
            if (!at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1)) boundary.push(x, y);
        }
    }
    return {
        latticeFine, originX, originY, width, height, mask, sat,
        boundary: Int32Array.from(boundary), cellCount: count,
        bounds: { x0: originX, y0: originY, x1: originX + width * latticeFine, y1: originY + height * latticeFine },
    };
}

/** Removed cells in the inclusive lattice-cell range, clamped to the mask. */
export function countCells(hole, lx0, ly0, lx1, ly1) {
    const x0 = Math.max(0, lx0), y0 = Math.max(0, ly0);
    const x1 = Math.min(hole.width - 1, lx1), y1 = Math.min(hole.height - 1, ly1);
    if (x0 > x1 || y0 > y1) return 0;
    const w = hole.width + 1, s = hole.sat;
    return s[(y1 + 1) * w + x1 + 1] - s[y0 * w + x1 + 1] - s[(y1 + 1) * w + x0] + s[y0 * w + x0];
}

/**
 * Does the closed rectangle [x0, x1] × [y0, y1] (fine units) touch the closed hole?
 * Tiles that share only an edge or a corner with the hole count: the rim runs
 * along that edge, so both sides must be drawn at the hole's depth.
 */
export function rectTouchesHole(hole, x0, y0, x1, y1) {
    const L = hole.latticeFine;
    return countCells(hole,
        Math.ceil((x0 - hole.originX) / L) - 1, Math.ceil((y0 - hole.originY) / L) - 1,
        Math.floor((x1 - hole.originX) / L), Math.floor((y1 - hole.originY) / L)) > 0;
}

/** Does the open rectangle overlap a removed cell (so the tile has cells to cut)? */
export function rectOverlapsHole(hole, x0, y0, x1, y1) {
    const L = hole.latticeFine;
    return countCells(hole,
        Math.floor((x0 - hole.originX) / L), Math.floor((y0 - hole.originY) / L),
        Math.ceil((x1 - hole.originX) / L) - 1, Math.ceil((y1 - hole.originY) / L) - 1) > 0;
}

/** Is the fine-unit point inside a removed cell? */
export function pointInHole(hole, x, y) {
    const lx = Math.floor((x - hole.originX) / hole.latticeFine);
    const ly = Math.floor((y - hole.originY) / hole.latticeFine);
    return lx >= 0 && ly >= 0 && lx < hole.width && ly < hole.height && hole.mask[ly * hole.width + lx] === 1;
}

/** The hole's nearest point to (x, y), in fine units (the point itself when inside). */
export function nearestHolePoint(hole, x, y) {
    if (pointInHole(hole, x, y)) return { x, y };
    const L = hole.latticeFine, b = hole.boundary;
    let best = Infinity, bx = x, by = y;
    for (let i = 0; i < b.length; i += 2) {
        const cx0 = hole.originX + b[i] * L, cy0 = hole.originY + b[i + 1] * L;
        const px = Math.min(Math.max(x, cx0), cx0 + L);
        const py = Math.min(Math.max(y, cy0), cy0 + L);
        const d = (px - x) * (px - x) + (py - y) * (py - y);
        if (d < best) { best = d; bx = px; by = py; }
    }
    return { x: bx, y: by };
}

/**
 * Removed cells of one tile at depth `depth` whose fine-unit origin is (x0, y0):
 * segments² flags, row-major (cell x fastest). Matches the GPU index build.
 */
export function tileHoleCells(hole, x0, y0, cellFine, segments = 128) {
    if (cellFine > hole.latticeFine) throw new Error('tile cells are wider than the lattice: the hole is not cut at this depth');
    const out = new Uint8Array(segments * segments);
    for (let cy = 0; cy < segments; cy++) {
        for (let cx = 0; cx < segments; cx++) {
            out[cy * segments + cx] = pointInHole(hole, x0 + cx * cellFine, y0 + cy * cellFine) ? 1 : 0;
        }
    }
    return out;
}

// Small deterministic hash noise for blob outlines.
function hash(n) {
    let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
    x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
}

/**
 * Rasterize a shape onto the lattice. Sizes are in lattice cells (at least 1).
 * 'rect' fills the box, 'ellipse' the inscribed ellipse, 'blob' an ellipse
 * whose radius wobbles with angle (star-shaped, so always one piece).
 */
export function rasterizeShape(shape, width, height, seed = 1) {
    const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
    const mask = new Uint8Array(w * h);
    const harmonics = [2, 3, 5, 7].map((k, i) => ({ k, amp: 0.16 / (i + 1), phase: hash(seed * 31 + i) * Math.PI * 2 }));
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (shape === 'rect') { mask[y * w + x] = 1; continue; }
            const dx = (x + 0.5) / w * 2 - 1, dy = (y + 0.5) / h * 2 - 1;
            let r = 1;
            if (shape === 'blob') {
                const a = Math.atan2(dy, dx);
                r = 0.78 + harmonics.reduce((s, m) => s + m.amp * Math.sin(m.k * a + m.phase), 0);
            }
            mask[y * w + x] = dx * dx + dy * dy <= r * r ? 1 : 0;
        }
    }
    // Small ellipses can rasterize to nothing; keep at least the centre cell.
    if (!mask.some(Boolean)) mask[Math.floor(h / 2) * w + Math.floor(w / 2)] = 1;
    return { width: w, height: h, mask };
}

/**
 * A hole of the given shape and size (metres), centred as near as the lattice
 * allows on the fine-unit point (cx, cy).
 */
export function holeAt({ shape = 'ellipse', sizeXm, sizeYm, latticeMeters, fineMeters, cx, cy, seed = 1 }) {
    const latticeFine = Math.round(latticeMeters / fineMeters);
    const cellsX = Math.max(1, Math.round(sizeXm / latticeMeters));
    const cellsY = Math.max(1, Math.round(sizeYm / latticeMeters));
    const { width, height, mask } = rasterizeShape(shape, cellsX, cellsY, seed);
    const originX = Math.round(cx / latticeFine - width / 2) * latticeFine;
    const originY = Math.round(cy / latticeFine - height / 2) * latticeFine;
    return createHole({ latticeFine, originX, originY, width, height, mask });
}
