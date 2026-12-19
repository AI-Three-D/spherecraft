// Which cubes and which tiles around a hole are drawn, and at what depth.
//
// Two trees are cut together: the octree of cubes inside the hole, and the
// quadtree tiles that touch the hole. A cut says which nodes are split. It
// keeps two rules:
//
//   balance   cubes that touch, even at a corner, differ by one depth at most;
//   rim       a cube on the rim has the depth of the tile it stands in, and so
//             does the tile on the other side where the rim runs along a tile
//             edge. The rim then has the same vertices on both sides.
//
// Away from the rim a cube goes by its own distance.
//
// Changes are made in batches. A batch is a new cut that follows both rules,
// a limited number of changes closer to what the camera wants. It is drawn
// only when all of its tiles and pieces are there, then all at once. So a
// seam never waits for one of its sides.

import { countCells, rectTouchesHole } from '../hole.js';
import { cubeColumn, listCubes } from './insertCubes.js';
import { SEGMENT } from './insertMesh.wgsl.js';

const NEIGHBOURS = [];
for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) if (x || y || z) NEIGHBOURS.push([x, y, z, (z + 1) * 9 + (y + 1) * 3 + x + 1]);

const cubeKey = (d, x, y, z) => `${d}/${x}/${y}/${z}`;

/** The split nodes of one cut. Cubes at the carve depth and tiles there are always present. */
class Cut {
    constructor(from = null) {
        this.cubes = new Set(from?.cubes);
        this.tiles = new Set(from?.tiles);
    }
    get size() { return this.cubes.size + this.tiles.size; }
    equals(o) { return this.cubes.size === o.cubes.size && this.tiles.size === o.tiles.size && [...this.cubes].every(k => o.cubes.has(k)) && [...this.tiles].every(k => o.tiles.has(k)); }
}

export class SegmentCut {
    /**
     * @param {import('../carvedFeature.js').CarvedFeature} feature   prepared (its ground is known)
     * @param {import('../patchTree.js').PatchTree} tree
     */
    constructor(feature, tree) {
        this.feature = feature;
        this.tree = tree;
        const { hole } = feature;
        this.carveDepth = Math.max(tree.carveDepth(hole.latticeFine), tree.rootDepth);
        this.maxDepth = tree.maxDepth;
        this.drawn = null;          // the cut being drawn
        this.batch = null;          // the cut being prepared
        this.settled = false;       // the drawn cut is the wanted one
        this._rimCells = rimCellTable(hole);
        const b = hole.bounds;
        this.whole = this.box(b.x0, b.y0, b.x1, b.y1, ...feature.heightRange(b.x0, b.y0, b.x1, b.y1));
        // Nodes are made when something first asks for them, so their number
        // follows what is split, not the size of the feature.
        this.cubes = new Map();     // key -> cube, or null where no surface can be
        this.tiles = new Map();     // key -> tile, or null where it doesn't touch the hole
        this._columns = new Map();
        this._heights = (x0, y0, x1, y1) => feature.heightRange(x0, y0, x1, y1);
        this.rootTiles = tree.touchingAt(hole, this.carveDepth).map(t => this.tileAt(t.depth, t.x, t.y));
        this.rootCubes = feature.hasMesh ? listCubes(hole, tree, this.carveDepth, this._heights).map(c => this.cubeAt(this.carveDepth, c.x, c.y, c.z)) : [];
    }

    /** The cube at an address, or null if it can't hold surface (or is coarser than the carve depth). */
    cubeAt(depth, x, y, z) {
        if (depth < this.carveDepth || !this.feature.hasMesh) return null;
        const key = cubeKey(depth, x, y, z);
        let cube = this.cubes.get(key);
        if (cube !== undefined) return cube;
        cube = null;
        const column = this._column(depth, x, y);
        if (column && z >= column.z0 && z <= column.z1) {
            const { tree } = this, side = tree.span(depth) / 2, size = side * tree.fineMeters, x0 = x * side, y0 = y * side;
            cube = { x, y, z, cornerX: column.cornerX, cornerY: column.cornerY, depth, key, tile: tree.key(depth, x >> 1, y >> 1), rim: false, box: this.box(x0, y0, x0 + side, y0 + side, z * size, (z + 1) * size) };
            if (column.rim) {
                const m = tree.cellFine(depth) * tree.fineMeters * 2;
                cube.rim = cube.box.z0 <= column.rim[1] + m && cube.box.z1 >= column.rim[0] - m;
            }
        }
        this.cubes.set(key, cube);
        return cube;
    }

    /** A column of cubes, with the heights of the ground there if the rim runs through it. */
    _column(depth, x, y) {
        const key = `${depth}/${x}/${y}`;
        let c = this._columns.get(key);
        if (c !== undefined) return c;
        const { tree, feature } = this, { hole } = feature;
        c = cubeColumn(hole, tree, depth, x, y, this._heights);
        if (c) {
            const side = tree.span(depth) / 2, L = hole.latticeFine, cx = (x * side - hole.originX) / L, cy = (y * side - hole.originY) / L, n = side / L;
            c.rim = countCells(this._rimCells, cx, cy, cx + n - 1, cy + n - 1) ? feature.groundRange(x * side, y * side, (x + 1) * side, (y + 1) * side) : null;
        }
        this._columns.set(key, c);
        return c;
    }

    /** The tile at an address, or null if it doesn't touch the hole. */
    tileAt(depth, x, y) {
        const { tree, feature } = this, key = tree.key(depth, x, y);
        let tile = this.tiles.get(key);
        if (tile !== undefined) return tile;
        tile = null;
        const t = tree.tile(depth, x, y);
        if (depth >= this.carveDepth && tree.contains(depth, x, y) && rectTouchesHole(feature.hole, t.x0, t.y0, t.x1, t.y1)) {
            tile = { ...t, links: null, rim: null, box: this.box(t.x0, t.y0, t.x1, t.y1, ...feature.heightRange(t.x0, t.y0, t.x1, t.y1)) };
        }
        this.tiles.set(key, tile);
        return tile;
    }

    /** Tiles across an edge that the rim runs along. */
    linksOf(t) {
        if (t.links) return t.links;
        const { hole } = this.feature, L = hole.latticeFine, n = (t.x1 - t.x0) / L, cx = (t.x0 - hole.originX) / L, cy = (t.y0 - hole.originY) / L;
        const at = (x, y) => x >= 0 && y >= 0 && x < hole.width && y < hole.height && hole.mask[y * hole.width + x] === 1;
        const differs = (ax, ay, bx, by, sx, sy) => { for (let i = 0; i < n; i++) if (at(ax + i * sx, ay + i * sy) !== at(bx + i * sx, by + i * sy)) return true; return false; };
        t.links = [];
        const link = (dx, dy) => { const o = this.tileAt(t.depth, t.x + dx, t.y + dy); if (o) t.links.push(o); };
        if (differs(cx, cy, cx - 1, cy, 0, 1)) link(-1, 0);
        if (differs(cx + n - 1, cy, cx + n, cy, 0, 1)) link(1, 0);
        if (differs(cx, cy, cx, cy - 1, 1, 0)) link(0, -1);
        if (differs(cx, cy + n - 1, cx, cy + n, 1, 0)) link(0, 1);
        return t.links;
    }

    /** Cubes on the rim that stand in a tile. */
    rimOf(t) {
        if (t.rim) return t.rim;
        t.rim = [];
        if (!this.feature.hasMesh) return t.rim;
        for (let i = 0; i < 4; i++) {
            const x = t.x * 2 + (i & 1), y = t.y * 2 + (i >> 1), column = this._column(t.depth, x, y);
            if (!column?.rim) continue;
            for (let z = column.z0; z <= column.z1; z++) { const c = this.cubeAt(t.depth, x, y, z); if (c.rim) t.rim.push(c); }
        }
        return t.rim;
    }

    /** A box in metres from the feature's centre, heights above the planet's radius. */
    box(x0, y0, x1, y1, z0, z1) {
        const { centre } = this.feature, m = this.tree.fineMeters;
        return { x0: (x0 - centre.x) * m, y0: (y0 - centre.y) * m, x1: (x1 - centre.x) * m, y1: (y1 - centre.y) * m, z0, z1 };
    }

    parentOf(c) { return this.cubeAt(c.depth - 1, c.x >> 1, c.y >> 1, c.z >> 1); }
    childrenOf(c) {
        if (c.children) return c.children;
        const out = [];
        for (let i = 0; i < 8; i++) {
            const k = this.cubeAt(c.depth + 1, c.x * 2 + (i & 1), c.y * 2 + ((i >> 1) & 1), c.z * 2 + (i >> 2));
            if (k) out.push(k);
        }
        return (c.children = out);
    }
    tileChildren(t) { return t.children ??= [0, 1, 2, 3].map(i => this.tileAt(t.depth + 1, t.x * 2 + (i & 1), t.y * 2 + (i >> 1))).filter(Boolean); }
    exists(cut, c) { return c.depth === this.carveDepth || cut.cubes.has(cubeKey(c.depth - 1, c.x >> 1, c.y >> 1, c.z >> 1)); }

    // ── Splitting and merging, with what the rules demand ───────────────

    splitCube(cut, c) {
        if (!c || cut.cubes.has(c.key) || c.depth >= this.maxDepth) return;
        this._needCube(cut, c);
        cut.cubes.add(c.key);
        for (const [x, y, z] of NEIGHBOURS) {
            // A neighbour may only be one depth coarser than the new children.
            this._needCubeAt(cut, c.depth, c.x + x, c.y + y, c.z + z);
        }
        if (c.rim) this.splitTile(cut, this.tileAt(c.depth, c.x >> 1, c.y >> 1));
    }

    _needCube(cut, c) { if (c.depth > this.carveDepth) this.splitCube(cut, this.parentOf(c)); }
    _needCubeAt(cut, depth, x, y, z) {
        // The place can be empty at this depth and still have a coarser cube around it.
        if (depth > this.carveDepth) this.splitCube(cut, this.cubeAt(depth - 1, x >> 1, y >> 1, z >> 1));
    }

    splitTile(cut, t) {
        if (!t || cut.tiles.has(t.key) || t.depth >= this.maxDepth) return;
        if (t.depth > this.carveDepth) this.splitTile(cut, this.tileAt(t.depth - 1, t.x >> 1, t.y >> 1));
        cut.tiles.add(t.key);
        for (const l of this.linksOf(t)) this.splitTile(cut, l);
        for (const c of this.rimOf(t)) this.splitCube(cut, c);
    }

    _canMergeCube(cut, c) {
        if (this.childrenOf(c).some(k => cut.cubes.has(k.key))) return false;
        for (const [x, y, z] of NEIGHBOURS) {
            const n = this.cubeAt(c.depth, c.x + x, c.y + y, c.z + z);
            if (!n || !cut.cubes.has(n.key)) continue;
            // Its children next to this cube must not be split themselves.
            for (const k of this.childrenOf(n)) {
                if (!cut.cubes.has(k.key)) continue;
                const touches = (a, b) => a >= 2 * b - 1 && a <= 2 * b + 2;
                if (touches(k.x, c.x) && touches(k.y, c.y) && touches(k.z, c.z)) return false;
            }
        }
        return true;
    }

    /** Merge a tile with everything the rim ties to it, if nothing stands against it. Returns the number of nodes merged. */
    _mergeTile(cut, t, wanted) {
        const group = new Set([t]);
        for (const g of group) for (const l of this.linksOf(g)) if (cut.tiles.has(l.key)) group.add(l);
        const cubes = [];
        for (const g of group) {
            if (wanted.tiles.has(g.key)) return 0;
            for (let i = 0; i < 4; i++) if (cut.tiles.has(this.tree.key(g.depth + 1, g.x * 2 + (i & 1), g.y * 2 + (i >> 1)))) return 0;
            for (const c of this.rimOf(g)) if (cut.cubes.has(c.key)) { if (!this._canMergeCube(cut, c)) return 0; cubes.push(c); }
        }
        for (const g of group) cut.tiles.delete(g.key);
        for (const c of cubes) cut.cubes.delete(c.key);
        return group.size + cubes.length;
    }

    // ── What the camera wants ───────────────────────────────────────────

    /** The cut where every node that `wants(node)` is split, with the rules' consequences. */
    cutFor(wants) {
        const cut = new Cut(), wish = new Map();
        const wanted = (n) => { let w = wish.get(n); if (w === undefined) wish.set(n, (w = n.depth < this.maxDepth && wants(n))); return w; };
        const tile = (t) => {
            if (!cut.tiles.has(t.key)) { if (!wanted(t)) return; this.splitTile(cut, t); }
            if (t.depth < this.maxDepth) this.tileChildren(t).forEach(tile);
        };
        const cube = (c) => {
            // On the rim it goes with its tile.
            if (!cut.cubes.has(c.key)) { if (c.rim || !wanted(c)) return; this.splitCube(cut, c); }
            this.childrenOf(c).forEach(cube);
        };
        // A split can bring others with it whose children were passed over: again until nothing changes.
        for (let before = -1; before !== cut.size;) {
            before = cut.size;
            this.rootTiles.forEach(tile);
            this.rootCubes.forEach(cube);
        }
        return cut;
    }

    /** One step from `from` towards `wanted`: a cut that follows the rules, with about `budget` changed nodes. */
    stepTowards(from, wanted, budget, distance) {
        const next = new Cut(from);
        const nodes = (set, map) => [...set].map(k => map.get(k));
        const splits = [
            ...nodes(wanted.tiles, this.tiles).filter(t => !from.tiles.has(t.key)).map(t => [t, true]),
            ...nodes(wanted.cubes, this.cubes).filter(c => !from.cubes.has(c.key)).map(c => [c, false]),
        ].map(([n, isTile]) => ({ n, isTile, d: distance(n.box) })).sort((a, b) => a.n.depth - b.n.depth || a.d - b.d);
        for (const { n, isTile } of splits) {
            if (next.size - from.size >= budget) break;
            if (isTile) this.splitTile(next, n); else this.splitCube(next, n);
        }
        let merged = 0;
        const finest = (a, b) => b.depth - a.depth;
        for (const t of nodes(from.tiles, this.tiles).filter(n => !wanted.tiles.has(n.key)).sort(finest)) {
            if (merged >= budget) break;
            if (next.tiles.has(t.key)) merged += this._mergeTile(next, t, wanted);
        }
        for (const c of nodes(from.cubes, this.cubes).filter(n => !n.rim && !wanted.cubes.has(n.key)).sort(finest)) {
            if (merged >= budget) break;
            if (next.cubes.has(c.key) && this._canMergeCube(next, c)) { next.cubes.delete(c.key); merged++; }
        }
        return next;
    }

    // ── Pieces ──────────────────────────────────────────────────────────

    leaves(cut) {
        const out = [], visit = (c) => { if (cut.cubes.has(c.key)) this.childrenOf(c).forEach(visit); else out.push(c); };
        this.rootCubes.forEach(visit);
        return out;
    }

    /** The core and the shell of every leaf, with what the shell depends on. */
    pieces(cut) {
        const out = [];
        for (const c of this.leaves(cut)) {
            let coarser = 0, finer = 0, equal = 0;
            for (const [x, y, z, bit] of NEIGHBOURS) {
                const n = this.cubeAt(c.depth, c.x + x, c.y + y, c.z + z);
                if (n && this.exists(cut, n)) {
                    if (cut.cubes.has(n.key)) finer |= 1 << bit; else equal |= 1 << bit;
                } else if (c.depth > this.carveDepth) {
                    const p = this.cubeAt(c.depth - 1, (c.x + x) >> 1, (c.y + y) >> 1, (c.z + z) >> 1);
                    if (p && !cut.cubes.has(p.key) && this.exists(cut, p)) coarser |= 1 << bit;
                }
            }
            out.push({ key: `${c.key} core`, cube: c, shell: 0, coarser: 0, finer: 0, equal: 0 });
            out.push({ key: `${c.key} ${coarser.toString(36)},${finer.toString(36)},${equal.toString(36)}`, cube: c, shell: 1, coarser, finer, equal });
        }
        return out;
    }

    /**
     * Tiles whose heights a piece is built from, per grid: the cube's depth,
     * and its parent's when a neighbour is coarser.
     */
    tilesFor(piece) {
        const { tree, feature: { hole } } = this;
        return [0, piece.coarser ? 1 : 0].slice(0, piece.coarser ? 2 : 1).map((up) => {
            const depth = piece.cube.depth - up, cellFine = tree.cellFine(depth), span = tree.span(depth);
            const side = SEGMENT >> up, per = hole.latticeFine / cellFine;
            const range = (corner, origin, size) => {
                const a = Math.min(Math.max((corner >> up) - 2, 0), size), b = Math.min(Math.max((corner >> up) + side + 3, 0), size);
                return [Math.floor((origin + a * cellFine) / span), Math.floor((origin + b * cellFine) / span)];
            };
            const [x0, x1] = range(piece.cube.cornerX, hole.originX, hole.width * per), [y0, y1] = range(piece.cube.cornerY, hole.originY, hole.height * per);
            const tiles = [];
            for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) tiles.push(tree.tile(depth, x, y));
            return { depth, x0, y0, width: x1 - x0 + 1, height: y1 - y0 + 1, tiles, baseX: (x0 * span - hole.originX) / cellFine, baseY: (y0 * span - hole.originY) / cellFine };
        });
    }

    /** Every tile a cut needs resident to be drawn: the tiles around the hole down to its leaves. */
    terrainTiles(cut) {
        const { tree, feature: { hole } } = this, out = new Map();
        const add = (t) => { for (const c of tree.children(t)) out.set(c.key, c); };
        for (let d = tree.rootDepth; d < this.carveDepth; d++) tree.touchingAt(hole, d).forEach(add);
        for (const k of cut.tiles) add(this.tiles.get(k));
        return out;
    }

    // ── Over time ───────────────────────────────────────────────────────

    /**
     * Call every frame. Prepares the next batch when there is none, and
     * draws it once it is complete.
     *
     * @param {object} o
     * @param {(node: object, split: boolean) => boolean} o.wants   should this cube or tile be split? (`split`: it is now)
     * @param {(box: object) => number} o.distance     metres from the camera to a box
     * @param {boolean} o.active                       close enough to be cut at all
     * @param {(key: string) => boolean} o.resident    is the tile in the pool?
     * @param {Map<string, object>} o.pieces           built pieces
     * @param {number} [o.budget]                      nodes changed per batch
     * @returns {{ tiles: Map<string, object>, missing: object[], changed: boolean }}
     *   tiles the batch needs, pieces to build (their tiles may still be missing), and whether the drawn cut changed
     */
    update({ wants, distance, active, resident, pieces, budget = 24 }) {
        const none = { tiles: new Map(), missing: [], changed: false };
        if (!active) {
            const changed = this.drawn !== null;
            this.drawn = this.batch = null;
            this.settled = true;
            return { ...none, changed };
        }
        if (!this.batch) {
            const wanted = this.cutFor(n => wants(n, !!(this.drawn?.cubes.has(n.key) || this.drawn?.tiles.has(n.key))));
            this.settled = !!this.drawn && this.drawn.equals(wanted);
            if (this.settled) return none;
            let cut;
            if (this.drawn) {
                cut = this.stepTowards(this.drawn, wanted, budget, distance);
                if (cut.equals(this.drawn)) { this.settled = true; return none; }
            } else {
                // First appearance: everything at once if its tiles are there, else the coarsest version.
                cut = wanted;
                const ready = [...this.terrainTiles(cut).keys()].every(resident) && this.pieces(cut).every(p => this.tilesFor(p).every(g => g.tiles.every(t => resident(t.key))));
                if (!ready) cut = new Cut();
            }
            this._prepare(cut);
        }
        const b = this.batch;
        const missing = b.pieces.filter(p => !pieces.has(p.key));
        if (!missing.length && [...b.tiles.keys()].every(resident)) {
            this.drawn = b.cut;
            this.drawnPieces = b.pieces;
            this.batch = null;
            return { ...none, changed: true };
        }
        return { tiles: b.tiles, missing, changed: false };
    }

    _prepare(cut) {
        const pieces = this.pieces(cut), tiles = this.terrainTiles(cut);
        for (const p of pieces) {
            p.grids = this.tilesFor(p);
            for (const g of p.grids) for (const t of g.tiles) tiles.set(t.key, t);
        }
        this.batch = { cut, pieces, tiles };
    }
}

/** The rim as lattice edges: `axis` 0 for edges along y at x = `at`, 1 for edges along x at y = `at`; `inside` -1 or 1, the side that is cut. */
export function rimEdges(hole) {
    const { width: w, height: h, mask, latticeFine: L, originX, originY } = hole, out = [];
    const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] === 1;
    for (let y = 0; y <= h; y++) {
        for (let x = 0; x <= w; x++) {
            if (at(x, y) !== at(x - 1, y)) out.push({ axis: 0, at: originX + x * L, from: originY + y * L, to: originY + (y + 1) * L, inside: at(x, y) ? 1 : -1 });
            if (at(x, y) !== at(x, y - 1)) out.push({ axis: 1, at: originY + y * L, from: originX + x * L, to: originX + (x + 1) * L, inside: at(x, y) ? 1 : -1 });
        }
    }
    return out;
}

/** Cut cells on the rim, as a summed-area table that hole.js countCells reads. */
function rimCellTable({ width, height, mask, boundary }) {
    const sat = new Uint32Array((width + 1) * (height + 1)), rim = new Uint8Array(mask.length);
    for (let i = 0; i < boundary.length; i += 2) rim[boundary[i + 1] * width + boundary[i]] = 1;
    for (let y = 0; y < height; y++) {
        for (let x = 0, row = 0; x < width; x++) {
            row += rim[y * width + x];
            sat[(y + 1) * (width + 1) + x + 1] = sat[y * (width + 1) + x + 1] + row;
        }
    }
    return { width, height, sat };
}
