// CPU quadtree over one patch of a cube face: which tiles to draw, which to
// generate, and how drawn tiles stitch to coarser neighbours.
//
// It follows production's LOD rule (quadtreeTraversal.wgsl.js,
// shouldSubdivideWithCenter) with two additions under test here:
//   - equal depth: every tile whose closed footprint touches the hole decides
//     from the hole's nearest point instead of its own centre, so all of them
//     stop at the same depth D;
//   - readiness gate: the hole region descends to a depth only when every
//     tile it needs there is resident, so it never mixes depths while
//     streaming (production instead falls back tile by tile to ancestors).
//     Where the hole is cut, its insert mesh for that depth must be there too.
// Elsewhere a tile is drawn coarser until its four children are resident.

import { rectTouchesHole, rectOverlapsHole, nearestHolePoint } from './hole.js';

export const EDGE_STITCH_FLAG = 0x80000000;

export class PatchTree {
    /**
     * @param {object} o
     * @param {number} o.face
     * @param {number} o.rootDepth   depth of the patch's root tile
     * @param {number} o.rootX
     * @param {number} o.rootY
     * @param {number} o.maxDepth    finest quadtree depth (production's maxDepth)
     * @param {number} o.faceSizeM   cube face side in metres (2 × planet radius)
     * @param {number} [o.segments=128]
     */
    constructor({ face, rootDepth, rootX, rootY, maxDepth, faceSizeM, segments = 128 }) {
        Object.assign(this, { face, rootDepth, rootX, rootY, maxDepth, faceSizeM, segments });
        this.fineGrid = segments * 2 ** maxDepth;
        this.fineMeters = faceSizeM / this.fineGrid;
        const span = this.span(rootDepth);
        this.bounds = { x0: rootX * span, y0: rootY * span, x1: (rootX + 1) * span, y1: (rootY + 1) * span };
    }

    /** Tile side in fine units. */
    span(depth) { return this.segments * 2 ** (this.maxDepth - depth); }

    /** Cell width in fine units. */
    cellFine(depth) { return 2 ** (this.maxDepth - depth); }

    /** Coarsest depth whose cells are no wider than a lattice cell: the hole is cut at this depth and finer. */
    carveDepth(latticeFine) { return this.maxDepth - Math.log2(latticeFine); }

    key(depth, x, y) { return `${depth}/${x}/${y}`; }

    tile(depth, x, y) {
        const s = this.span(depth);
        return { depth, x, y, key: this.key(depth, x, y), x0: x * s, y0: y * s, x1: (x + 1) * s, y1: (y + 1) * s };
    }

    root() { return this.tile(this.rootDepth, this.rootX, this.rootY); }

    children(t) {
        const d = t.depth + 1, x = t.x * 2, y = t.y * 2;
        return [this.tile(d, x, y), this.tile(d, x + 1, y), this.tile(d, x, y + 1), this.tile(d, x + 1, y + 1)];
    }

    contains(depth, x, y) {
        if (depth < this.rootDepth) return false;
        const l = depth - this.rootDepth;
        return (x >> l) === this.rootX && (y >> l) === this.rootY;
    }

    /** Is the hole inside the patch with terrain on every side (and so usable)? */
    holeInside(hole) {
        const b = hole?.bounds, p = this.bounds;
        return !!b && b.x0 > p.x0 && b.y0 > p.y0 && b.x1 < p.x1 && b.y1 < p.y1;
    }

    /** Production's screen-space error test, quantized to whole steps as there. */
    wantsSplit(depth, distanceM, { lodFactor, threshold, quantize = 4 }) {
        if (depth >= this.maxDepth) return false;
        const error = (this.faceSizeM / 2 ** depth) * lodFactor / Math.max(distanceM, 0.001);
        return Math.round(error / quantize) * quantize > threshold;
    }

    /** Tiles at `depth` whose closed footprint touches the hole. */
    touchingAt(hole, depth) {
        const s = this.span(depth), b = hole.bounds, out = [];
        const tx0 = Math.max(Math.ceil(b.x0 / s) - 1, this.rootX << (depth - this.rootDepth));
        const ty0 = Math.max(Math.ceil(b.y0 / s) - 1, this.rootY << (depth - this.rootDepth));
        const tx1 = Math.min(Math.floor(b.x1 / s), ((this.rootX + 1) << (depth - this.rootDepth)) - 1);
        const ty1 = Math.min(Math.floor(b.y1 / s), ((this.rootY + 1) << (depth - this.rootDepth)) - 1);
        for (let y = ty0; y <= ty1; y++) {
            for (let x = tx0; x <= tx1; x++) {
                const t = this.tile(depth, x, y);
                if (rectTouchesHole(hole, t.x0, t.y0, t.x1, t.y1)) out.push(t);
            }
        }
        return out;
    }

    /**
     * @param {object} o
     * @param {(key: string) => boolean} o.resident
     * @param {(x: number, y: number) => number} o.distanceTo   metres from the camera to the surface at a fine-unit point
     * @param {number} o.lodFactor
     * @param {number} o.threshold
     * @param {number} [o.quantize=4]
     * @param {object|null} o.hole            from hole.js, or null
     * @param {boolean} [o.equalDepth=true]   the hole-region rule (off: every tile decides alone)
     * @param {{x:number,y:number}} [o.cameraFine]  the camera projected onto the face, fine units
     * @param {(depth: number) => boolean} [o.insertReady]   is the mesh that fills the hole at this depth there?
     * @param {(x: number, y: number) => number} [o.holeDistanceTo]  distanceTo for the hole itself, which reaches below the surface
     */
    select({ resident, distanceTo, lodFactor, threshold, quantize = 4, hole = null, equalDepth = true, cameraFine = null,
        insertReady = () => true, holeDistanceTo = distanceTo }) {
        const lod = { lodFactor, threshold, quantize };
        const root = this.root();
        const result = {
            drawn: [], requests: [], retain: new Set([root.key]),
            hole: { inside: false, desiredDepth: -1, tilesReadyDepth: -1, readyDepth: -1, carveDepth: -1, active: false, distanceM: Infinity },
        };
        if (!resident(root.key)) {
            result.requests.push({ ...root, priority: 0 });
            return result;
        }
        const useHole = !!hole && this.holeInside(hole);
        const region = useHole && equalDepth;
        const h = result.hole;
        if (useHole) {
            h.inside = true;
            h.carveDepth = this.carveDepth(hole.latticeFine);
        }

        // Desired depth of the hole region and how far down it is ready.
        if (region) {
            // The hole's nearest point to the camera's projection onto the face.
            const c = cameraFine ?? { x: (hole.bounds.x0 + hole.bounds.x1) / 2, y: (hole.bounds.y0 + hole.bounds.y1) / 2 };
            const p = nearestHolePoint(hole, c.x, c.y);
            h.distanceM = holeDistanceTo(p.x, p.y);
            let d = this.rootDepth;
            while (this.wantsSplit(d, h.distanceM, lod)) d++;
            h.desiredDepth = d;
            // S(k): the children of every touching tile at k - 1. All of them
            // must be resident before the region is drawn at k.
            let ready = this.rootDepth;
            let blocked = false;
            for (let k = this.rootDepth + 1; k <= d; k++) {
                for (const parent of this.touchingAt(hole, k - 1)) {
                    for (const child of this.children(parent)) {
                        result.retain.add(child.key);
                        if (!resident(child.key)) {
                            blocked = true;
                            result.requests.push({ ...child, priority: k * 1e9 + distanceTo((child.x0 + child.x1) / 2, (child.y0 + child.y1) / 2) });
                        }
                    }
                }
                if (!blocked) ready = k;
            }
            h.tilesReadyDepth = ready;
            // The finest depth whose insert is built; uncut above the carve depth if none is.
            while (ready >= h.carveDepth && !insertReady(ready)) ready--;
            h.readyDepth = ready;
            h.active = ready >= h.carveDepth;
        }

        const visit = (t) => {
            const touches = region && rectTouchesHole(hole, t.x0, t.y0, t.x1, t.y1);
            let split;
            if (touches) {
                split = t.depth < h.readyDepth;
            } else {
                const dist = distanceTo((t.x0 + t.x1) / 2, (t.y0 + t.y1) / 2);
                split = this.wantsSplit(t.depth, dist, lod);
                if (split) {
                    const kids = this.children(t);
                    const missing = kids.filter(k => !resident(k.key));
                    for (const k of missing) result.requests.push({ ...k, priority: k.depth * 1e9 + dist });
                    if (missing.length) split = false;
                    for (const k of kids) result.retain.add(k.key);
                }
            }
            if (split) {
                for (const c of this.children(t)) visit(c);
                return;
            }
            const cuts = useHole && t.depth >= h.carveDepth && (region ? h.active : true)
                && rectOverlapsHole(hole, t.x0, t.y0, t.x1, t.y1);
            result.drawn.push({ ...t, touchesHole: touches || (useHole && !region && rectTouchesHole(hole, t.x0, t.y0, t.x1, t.y1)), cutsHole: cuts });
        };
        visit(root);

        for (const t of result.drawn) {
            for (let d = t.depth, x = t.x, y = t.y; d >= this.rootDepth; d--, x >>= 1, y >>= 1) result.retain.add(this.key(d, x, y));
        }
        // Coarse first, then nearest; one request per key.
        const seen = new Set();
        result.requests = result.requests
            .sort((a, b) => a.priority - b.priority)
            .filter(r => !seen.has(r.key) && seen.add(r.key));
        return result;
    }

    /**
     * Production's edge stitch records (instanceBufferBuilder.wgsl.js,
     * edgeStitchFor) for a drawn set: two vec4<u32> per tile. A tile follows
     * a neighbour drawn coarser; same-depth neighbours and finer ones get no
     * record (the finer side follows). All lab tiles draw their own data, so
     * the data levels are always 0.
     * @param {Array<{depth:number,x:number,y:number,key:string}>} drawn
     * @param {(key: string) => number} layerOf
     */
    edgeStitch(drawn, layerOf) {
        const byKey = new Map(drawn.map(t => [t.key, t]));
        const out = new Uint32Array(drawn.length * 8);
        const offsets = [[-1, 0], [1, 0], [0, -1], [0, 1]];
        drawn.forEach((t, i) => {
            offsets.forEach(([ox, oy], e) => {
                let x = t.x + ox, y = t.y + oy;
                if (!this.contains(t.depth, x, y)) return;
                for (let levels = 0, d = t.depth; d >= this.rootDepth; levels++, d--, x >>= 1, y >>= 1) {
                    const n = byKey.get(this.key(d, x, y));
                    if (!n) continue;
                    if (levels > 0) {
                        out[i * 8 + e] = (EDGE_STITCH_FLAG | (layerOf(n.key) & 0xFFF) | (Math.min(levels, 31) << 12) | ((this.face & 7) << 22)) >>> 0;
                        out[i * 8 + 4 + e] = ((x & 0xFFFF) | ((y & 0xFFFF) << 16)) >>> 0;
                    }
                    return;
                }
            });
        });
        return out;
    }
}
