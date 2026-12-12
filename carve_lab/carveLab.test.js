import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { createHole, holeAt, rectTouchesHole, rectOverlapsHole, nearestHolePoint, tileHoleCells, rasterizeShape, HOLE_SHAPES } from './hole.js';
import { PatchTree, EDGE_STITCH_FLAG } from './patchTree.js';
import { buildHoleIndexWGSL, holeIndicesCPU, stripSlot } from './holeIndex.js';
import { buildLabTerrainWGSL } from './labTerrain.wgsl.js';
import { stripGridIndices } from '../core/renderer/terrain/draw/TerrainPass.js';

const valid = code => expect(() => validate(parseWgsl(code))).not.toThrow();

// The current planet: radius 262144 m, 128-segment tiles, 64 m leaves at depth 13.
const MAX_DEPTH = 13;
const FACE_SIZE = 2 * 262144;
const patch = () => new PatchTree({ face: 4, rootDepth: 7, rootX: 64, rootY: 70, maxDepth: MAX_DEPTH, faceSizeM: FACE_SIZE });

describe('carve lab shaders', () => {
    it('validates the terrain draw and the hole index build', () => {
        valid(buildLabTerrainWGSL());
        valid(buildHoleIndexWGSL());
    });
});

describe('hole index lists', () => {
    it('keeps production\'s grid order and only blanks removed cells', () => {
        const n = 128;
        const none = holeIndicesCPU(new Uint8Array(n * n), n);
        expect(Array.from(none)).toEqual(Array.from(stripGridIndices(n)));
        const cells = new Uint8Array(n * n);
        cells[5 * n + 20] = 1;
        const kept = holeIndicesCPU(cells, n);
        const removed = holeIndicesCPU(cells, n, true);
        const slot = stripSlot(20, 5, n) * 6;
        expect(Array.from(kept.subarray(slot, slot + 6))).toEqual([0, 0, 0, 0, 0, 0]);
        expect(Array.from(removed.subarray(slot, slot + 6))).toEqual(Array.from(none.subarray(slot, slot + 6)));
        expect(kept.filter(Boolean).length + removed.filter(Boolean).length).toBe(none.filter(Boolean).length);
    });
});

describe('holes on the lattice', () => {
    it('rasterizes every shape to at least one cell', () => {
        for (const shape of HOLE_SHAPES) {
            for (const size of [1, 2, 7, 32]) expect(rasterizeShape(shape, size, size, 3).mask.some(Boolean)).toBe(true);
        }
    });

    it('rejects origins off the lattice and spacings that are not powers of two', () => {
        const mask = new Uint8Array([1]);
        expect(() => createHole({ latticeFine: 16, originX: 8, originY: 0, width: 1, height: 1, mask })).toThrow();
        expect(() => createHole({ latticeFine: 12, originX: 0, originY: 0, width: 1, height: 1, mask })).toThrow();
    });

    it('tells touching (closed) from overlapping (open) rectangles', () => {
        const hole = createHole({ latticeFine: 16, originX: 160, originY: 160, width: 2, height: 2, mask: new Uint8Array([1, 1, 1, 1]) });
        expect(rectTouchesHole(hole, 0, 0, 160, 160)).toBe(true);      // shares a corner
        expect(rectOverlapsHole(hole, 0, 0, 160, 160)).toBe(false);
        expect(rectTouchesHole(hole, 192, 160, 300, 170)).toBe(true);  // shares an edge
        expect(rectOverlapsHole(hole, 192, 160, 300, 170)).toBe(false);
        expect(rectOverlapsHole(hole, 170, 170, 175, 175)).toBe(true);
        expect(rectTouchesHole(hole, 0, 0, 159, 300)).toBe(false);
    });

    it('finds the nearest point on the hole', () => {
        const hole = createHole({ latticeFine: 16, originX: 160, originY: 160, width: 2, height: 2, mask: new Uint8Array([1, 1, 1, 1]) });
        expect(nearestHolePoint(hole, 100, 170)).toEqual({ x: 160, y: 170 });
        expect(nearestHolePoint(hole, 170, 175)).toEqual({ x: 170, y: 175 });
        expect(nearestHolePoint(hole, 300, 300)).toEqual({ x: 192, y: 192 });
    });

    it('cuts whole cells at every depth from the carve depth down', () => {
        const tree = patch();
        const span = tree.span(7);
        const hole = holeAt({ shape: 'blob', sizeXm: 100, sizeYm: 70, latticeMeters: 8, fineMeters: tree.fineMeters, cx: 64 * span + span / 2, cy: 70 * span + span / 3, seed: 9 });
        const carve = tree.carveDepth(hole.latticeFine);
        expect(carve).toBe(9);   // 8 m lattice = 1 km tiles of 8 m cells
        for (let d = carve; d <= MAX_DEPTH; d++) {
            const removed = tree.touchingAt(hole, d).reduce((sum, t) => sum + tileHoleCells(hole, t.x0, t.y0, tree.cellFine(d)).reduce((a, b) => a + b, 0), 0);
            // Lattice cells are 2^(d - carve) tile cells on a side.
            expect(removed).toBe(hole.cellCount * 4 ** (d - carve));
        }
        expect(() => tileHoleCells(hole, 0, 0, tree.cellFine(carve - 1))).toThrow();
    });
});

describe('patch selection', () => {
    // A camera standing at a fine-unit point, `height` metres up; distances on a flat face.
    const flat = (tree, at, height) => (x, y) => Math.hypot((x - at.x) * tree.fineMeters, (y - at.y) * tree.fineMeters, height);
    const everything = () => true;

    function scene(holeShape = 'ellipse') {
        const tree = patch();
        const s = tree.span(7);
        const centre = { x: 64 * s + s * 0.37, y: 70 * s + s * 0.61 };
        const hole = holeAt({ shape: holeShape, sizeXm: 200, sizeYm: 120, latticeMeters: 8, fineMeters: tree.fineMeters, cx: centre.x, cy: centre.y, seed: 4 });
        return { tree, hole, centre };
    }

    it('draws every tile touching the hole at one depth, and partitions the patch', () => {
        const { tree, hole, centre } = scene();
        const camera = { x: centre.x + 400, y: centre.y - 300 };   // off to the side of the hole
        const r = tree.select({ resident: everything, distanceTo: flat(tree, camera, 30), lodFactor: 704, threshold: 512, hole, cameraFine: camera });
        const touching = r.drawn.filter(t => t.touchesHole);
        expect(touching.length).toBeGreaterThan(4);
        expect(new Set(touching.map(t => t.depth)).size).toBe(1);
        expect(touching[0].depth).toBe(r.hole.desiredDepth);
        expect(r.hole.active).toBe(true);
        // The drawn tiles cover the patch exactly once.
        const area = r.drawn.reduce((a, t) => a + (t.x1 - t.x0) * (t.y1 - t.y0), 0);
        expect(area).toBe(tree.span(7) ** 2);
        // Without the rule the region mixes depths (the case the rule exists for).
        const free = tree.select({ resident: everything, distanceTo: flat(tree, camera, 30), lodFactor: 704, threshold: 512, hole, equalDepth: false, cameraFine: camera });
        expect(new Set(free.drawn.filter(t => t.touchesHole).map(t => t.depth)).size).toBeGreaterThan(1);
    });

    it('holds the region at the deepest depth that is fully resident', () => {
        const { tree, hole, centre } = scene();
        const camera = { x: centre.x, y: centre.y + 900 };
        const distanceTo = flat(tree, camera, 20);
        const opts = { distanceTo, lodFactor: 704, threshold: 512, hole, cameraFine: camera };
        const desired = tree.select({ resident: everything, ...opts }).hole.desiredDepth;
        // One missing tile in the hole region at the desired depth keeps the whole region one level up.
        const target = tree.touchingAt(hole, desired)[0];
        const r = tree.select({ resident: key => key !== target.key, ...opts });
        expect(r.hole.readyDepth).toBe(desired - 1);
        expect(new Set(r.drawn.filter(t => t.touchesHole).map(t => t.depth))).toEqual(new Set([desired - 1]));
        expect(r.requests.map(q => q.key)).toContain(target.key);
    });

    it('does not cut the hole while the region is coarser than the lattice', () => {
        const { tree, hole, centre } = scene();
        const camera = { x: centre.x, y: centre.y };
        const r = tree.select({ resident: everything, distanceTo: flat(tree, camera, 20000), lodFactor: 704, threshold: 512, hole, cameraFine: camera });
        expect(r.hole.desiredDepth).toBeLessThan(r.hole.carveDepth);
        expect(r.hole.active).toBe(false);
        expect(r.drawn.some(t => t.cutsHole)).toBe(false);
    });

    it('writes production stitch records towards coarser neighbours only', () => {
        const tree = patch();
        const root = tree.root();
        const [a, b, c, d] = tree.children(root);
        const drawn = [...tree.children(a), b, c, d];   // a split, its siblings not
        const layers = new Map(drawn.map((t, i) => [t.key, 100 + i]));
        const records = tree.edgeStitch(drawn, key => layers.get(key));
        // a's right-hand children (index 1 and 3) face b, one level coarser.
        const right = 1;
        for (const i of [1, 3]) {
            const word = records[i * 8 + right];
            expect(word & EDGE_STITCH_FLAG).not.toBe(0);
            expect(word & 0xFFF).toBe(layers.get(b.key));
            expect((word >>> 12) & 31).toBe(1);
            expect((word >>> 22) & 7).toBe(4);
            expect(records[i * 8 + 4 + right]).toBe((b.x & 0xFFFF) | ((b.y & 0xFFFF) << 16));
        }
        // Same-depth neighbours and finer ones get nothing; the patch edge has no neighbour.
        expect(records[0 * 8 + right]).toBe(0);
        expect(records[4 * 8 + 0]).toBe(0);          // b's left edge faces a's finer children
        expect(records[0 * 8 + 0]).toBe(0);          // outside the patch
    });
});
