import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { createHole, holeAt, rectTouchesHole, rectOverlapsHole, nearestHolePoint, tileHoleCells, rasterizeShape, HOLE_SHAPES } from './hole.js';
import { PatchTree, EDGE_STITCH_FLAG } from './patchTree.js';
import { buildHoleIndexWGSL, holeIndicesCPU, stripSlot } from './holeIndex.js';
import { buildLabTerrainWGSL } from './labTerrain.wgsl.js';
import { FEATURES, allParams, defaultParams, featureById } from './features/index.js';
import { gorgePlan, MAX_BRIDGE_SPAN, STATIONS } from './features/gorge.js';
import { buildInsertHeightsWGSL, buildInsertMeshWGSL, INSERT_CONTROL_WGSL, BUILD_BYTES, SEGMENT, STEPS } from './insert/insertMesh.wgsl.js';
import { buildRim, checkEdges, CELL_INSIDE, COLUMN_PLAIN, NO_RIM } from './insert/insertRim.js';
import { cubePoint, framePosition, packFrame, patchFrame, FRAME_BYTES } from './patchFrame.js';
import { CarvedFeature } from './carvedFeature.js';
import { RangeAllocator } from './insert/segmentPool.js';
import { listCubes } from './insert/insertCubes.js';
import { checkSegments } from './insert/insertCheck.js';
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

    it('validates the insert mesher for every generator, and for a minimal one', () => {
        valid(buildInsertHeightsWGSL());
        valid(INSERT_CONTROL_WGSL);
        for (const g of FEATURES) if (g.wgsl) valid(buildInsertMeshWGSL(g));
        valid(buildInsertMeshWGSL({
            uniforms: ['radius'],
            wgsl: `fn featureSolid(p: FeaturePoint) -> f32 { return max(p.above, feature.radius - length(p.pos)); }
                fn featureMaterial(p: FeaturePoint, up: f32) -> vec2<f32> { return vec2<f32>(0.0); }`,
        }));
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

describe('insert readiness', () => {
    it('keeps the region at the finest depth whose insert is built, and uncut when none is', () => {
        const tree = patch(), s = tree.span(7);
        const centre = { x: 64 * s + s / 2, y: 70 * s + s / 2 };
        const hole = holeAt({ shape: 'rect', sizeXm: 192, sizeYm: 96, latticeMeters: 8, fineMeters: tree.fineMeters, cx: centre.x, cy: centre.y });
        const select = insertReady => tree.select({
            resident: () => true, distanceTo: (x, y) => Math.hypot((x - centre.x) * 0.5, (y - centre.y) * 0.5, 20), lodFactor: 704, threshold: 512, hole, cameraFine: centre, insertReady,
        });
        expect(select(() => true).hole.readyDepth).toBe(13);
        const partly = select(d => d === 10 || d === 11);
        expect(partly.hole).toMatchObject({ tilesReadyDepth: 13, readyDepth: 11, active: true });
        expect(new Set(partly.drawn.filter(t => t.touchesHole).map(t => t.depth))).toEqual(new Set([11]));
        const none = select(() => false);
        expect(none.hole.active).toBe(false);
        expect(none.drawn.some(t => t.cutsHole)).toBe(false);
    });
});

describe('patch frame', () => {
    it('places points as the planet does, for every face', () => {
        const radius = 262144, fineGrid = 128 * 2 ** 13;
        for (let face = 0; face < 6; face++) {
            const at = { x: 0.71 * fineGrid, y: 0.22 * fineGrid };
            const f = patchFrame({ face, ...at, heightM: 812, fineGrid, radius });
            for (const [dx, dy, dh] of [[0, 0, 0], [500, -300, 12], [-512, 512, -90]]) {
                const c = cubePoint(face, (at.x + dx) / fineGrid, (at.y + dy) / fineGrid), l = Math.hypot(...c);
                const want = c.map((a, i) => a / l * (radius + 812 + dh) - f.anchor[i]);
                framePosition(f, dx, dy, dh).forEach((v, i) => expect(v).toBeCloseTo(want[i], 5));
            }
            expect(packFrame(f).byteLength).toBe(FRAME_BYTES);
        }
        expect(BUILD_BYTES).toBe(80 + FRAME_BYTES);
    });
});

describe('insert rim', () => {
    const tree = patch(), s = tree.span(7);
    const L = 16;
    // An L-shaped hole whose left side lies on a tile edge at depth 13.
    const tileEdge = 64 * s + 10 * tree.span(13);
    const hole = createHole({ latticeFine: L, originX: tileEdge, originY: 70 * s + 10 * tree.span(13) + 3 * L, width: 3, height: 3, mask: new Uint8Array([1, 1, 1, 1, 0, 0, 1, 0, 0]) });

    it('finds every rim vertex once and takes it from a tile that keeps a cell there', () => {
        for (const depth of [9, 11, 13]) {
            const cell = tree.cellFine(depth), span = tree.span(depth), per = L / cell;
            const r = buildRim(hole, tree, depth);
            expect(r.rimCount).toBe(12 * per);        // outline of 12 lattice edges, closed
            for (let i = 0; i < r.rimCount; i++) {
                const [tile, vertex, cx, cy] = r.rim.subarray(i * 4, i * 4 + 4);
                const tx = r.table.x0 + tile % r.table.width, ty = r.table.y0 + Math.floor(tile / r.table.width);
                const gx = vertex % 129, gy = Math.floor(vertex / 129);
                // The referenced grid vertex is at the column.
                expect(tx * span + gx * cell).toBe(hole.originX + cx * cell);
                expect(ty * span + gy * cell).toBe(hole.originY + cy * cell);
                const t = tree.tile(depth, tx, ty);
                expect(rectTouchesHole(hole, t.x0, t.y0, t.x1, t.y1)).toBe(true);
                // At least one of the tile's own cells at that vertex is kept.
                const kept = tileHoleCells(hole, t.x0, t.y0, cell);
                expect([[gx - 1, gy - 1], [gx, gy - 1], [gx - 1, gy], [gx, gy]].some(([x, y]) => x >= 0 && y >= 0 && x < 128 && y < 128 && !kept[y * 128 + x])).toBe(true);
                expect(r.info[cy * r.columnsX + cx] & NO_RIM).toBe(i);
                expect(r.info[cy * r.columnsX + cx] & COLUMN_PLAIN).not.toBe(0);
            }
            expect(r.info.reduce((n, w) => n + ((w & CELL_INSIDE) !== 0 ? 1 : 0), 0)).toBe(hole.cellCount * per * per);
        }
    });

    it('tells open edges from rim edges', () => {
        // A square fan around vertex 4; 0-3 are the rim.
        const fan = new Uint32Array([0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4]);
        expect(checkEdges(fan, v => v, v => v < 4)).toMatchObject({ open: 0, rimEdges: 4, degenerate: 0 });
        expect(checkEdges(fan.subarray(0, 9), v => v, v => v < 4).open).toBe(2);
        // Repeated vertices match by key.
        const split = new Uint32Array([0, 1, 4, 1, 2, 5, 2, 3, 4, 3, 0, 5]);
        expect(checkEdges(split, v => (v === 5 ? 4 : v), v => v < 4).open).toBe(0);
    });
});

describe('gorge generator', () => {
    const gorge = featureById('gorge'), ctx = { latticeMeters: 8 };
    const make = (over = {}) => gorge.resolve({ ...defaultParams(gorge), ...over }, ctx);

    it('gives every control a default in range and every uniform a finite value', () => {
        for (const g of FEATURES) {
            const keys = allParams(g).map(p => p.key);
            expect(new Set(keys).size).toBe(keys.length);
            for (const p of allParams(g)) if (p.min !== undefined) expect(p.value >= p.min && p.value <= p.max).toBe(true);
        }
        for (const over of [{}, { bridge: false }, { topWidth: 140 }, { patchLength: 48, patchWidth: 32, depth: 3 }]) {
            const { uniforms } = gorge.pack(make(over).values);
            for (const name of gorge.uniforms) expect(Number.isFinite(uniforms[name]), name).toBe(true);
        }
    });

    it('allows a land bridge only over a narrow, deep enough gorge', () => {
        expect(make().values.bridge).toBe(true);
        const wide = make({ topWidth: 100, patchWidth: 200, patchLength: 400 });
        expect(wide.values.bridgeSpan).toBeGreaterThan(MAX_BRIDGE_SPAN);
        expect(wide.values.bridge).toBe(false);
        expect(wide.notes.join()).toMatch(/No land bridge/);
        expect(wide.disabled.has('bridgeWidth')).toBe(true);
        expect(wide.disabled.has('bridge')).toBe(false);
        expect(make({ depth: 4 }).values.bridge).toBe(false);
        // A long span gets the thickness it needs.
        const thin = make({ bridgeThickness: 1 }).values;
        expect(thin.bridgeThickness).toBeGreaterThanOrEqual(thin.bridgeSpan * 0.1);
    });

    it('keeps the carving off the rim for every patch shape', () => {
        for (const patchLength of [48, 120, 512]) for (const patchWidth of [32, 96, 256]) for (const topWidth of [4, 30, 140]) {
            for (const over of [{ meander: 1, diagonal: 0.4 }, { diagonal: -1, undercut: 1, floorWidth: 1.3, ruggedness: 2, gullies: 1 }]) {
                const v = make({ patchLength, patchWidth, topWidth, ...over }).values;
                const { table } = gorgePlan(v);
                for (let i = 0; i < STATIONS; i++) {
                    const [centre, , half] = table.subarray(i * 8, i * 8 + 3);
                    if (half > 0) expect(Math.abs(centre) + half + v.reach).toBeLessThanOrEqual(v.patchWidth / 2 - ctx.latticeMeters + 0.01);
                }
            }
        }
    });

    it('cuts whole rectangles, either way round, or only the cells it needs', () => {
        const x = gorge.footprint(make({ patchLength: 160, patchWidth: 64 }).values, ctx);
        expect([x.width, x.height]).toEqual([20, 8]);
        expect(x.mask.every(Boolean)).toBe(true);
        const y = gorge.footprint(make({ patchLength: 160, patchWidth: 64, direction: 1 }).values, ctx);
        expect([y.width, y.height]).toEqual([8, 20]);
        const trimmed = gorge.footprint(make({ patchLength: 256, patchWidth: 256, diagonal: 1, trim: true }).values, ctx);
        const cells = trimmed.mask.reduce((a, b) => a + b, 0);
        expect(cells).toBeGreaterThan(40);
        expect(cells).toBeLessThan(trimmed.mask.length * 0.6);
    });
});

describe('placed feature', () => {
    it('waits for ground heights, then meshes the wanted depth first', () => {
        const tree = patch(), s = tree.span(7), gorge = featureById('gorge');
        const f = new CarvedFeature({ generator: gorge, params: defaultParams(gorge), centre: { x: 64.5 * s, y: 70.5 * s }, latticeMeters: 8, tree, world: { radius: 262144, heightScale: 1 } });
        expect(tree.holeInside(f.hole)).toBe(true);
        expect(f.prepare(() => null)).toBe(false);
        expect(f.nextBuild(9, 13, 13)).toBe(null);
        expect(f.prepare(() => 100)).toBe(true);
        expect(f.groundAt(10, -20)).toBeCloseTo(100);
        expect(f.readyAt(13)).toBe(false);
        const order = [];
        for (let d; (d = f.nextBuild(9, 12, 13)) != null;) { order.push(d); f.meshes.set(d, { destroy() {} }); }
        expect(order).toEqual([12, 11, 10, 9]);
        expect(f.nextBuild(9, 8, 8)).toBe(null);
    });
});

describe('segments', () => {
    it('allocates ranges without overlap and merges what is freed', () => {
        const r = new RangeAllocator(100);
        const a = r.allocate(30), b = r.allocate(30), c = r.allocate(30);
        expect([a, b, c]).toEqual([0, 30, 60]);
        expect(r.allocate(20)).toBe(-1);
        r.release(a, 30); r.release(c, 30); r.release(b, 30);
        expect(r.free).toEqual([[0, 100]]);
        expect(r.used).toBe(0);
        expect(r.allocate(100)).toBe(0);
        r.grow(150);
        expect(r.used).toBe(100);
        expect(r.allocate(50)).toBe(100);
        expect(r.free).toEqual([]);
    });

    it('lists cubes on one grid for the whole face, two to a tile, nested between depths', () => {
        const tree = patch(), s = tree.span(7);
        // Not aligned to tiles.
        const hole = createHole({ latticeFine: 16, originX: 64 * s + 16 * 37, originY: 70 * s + 16 * 11, width: 24, height: 12, mask: new Uint8Array(24 * 12).fill(1) });
        const range = () => [760, 795];
        for (let depth = 10; depth <= 13; depth++) {
            const cellFine = tree.cellFine(depth), side = SEGMENT * cellFine;
            expect(side * 2).toBe(tree.span(depth));
            const cubes = listCubes(hole, tree, depth, range);
            for (const c of cubes) expect(hole.originX + c.cornerX * cellFine).toBe(c.x * side);
            // Every lattice cell is under a cube, and the heights are covered.
            for (const [x, y] of [[0, 0], [23, 0], [0, 11], [23, 11]]) {
                const column = cubes.filter(c => c.x === Math.floor((hole.originX + x * 16) / side) && c.y === Math.floor((hole.originY + y * 16) / side));
                const z = column.map(c => c.z);
                expect(Math.min(...z) * side * tree.fineMeters).toBeLessThanOrEqual(760);
                expect((Math.max(...z) + 1) * side * tree.fineMeters).toBeGreaterThanOrEqual(795);
            }
            const coarse = new Set(listCubes(hole, tree, depth - 1, range).map(c => `${c.x},${c.y},${c.z}`));
            for (const c of cubes) expect(coarse.has(`${c.x >> 1},${c.y >> 1},${c.z >> 1}`)).toBe(true);
        }
    });

    it('skips cubes over the part of a ring that is not cut', () => {
        const tree = patch(), s = tree.span(7), n = 40, mask = new Uint8Array(n * n);
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) mask[y * n + x] = Math.min(x, y, n - 1 - x, n - 1 - y) < 3 ? 1 : 0;
        const hole = createHole({ latticeFine: 16, originX: 64 * s, originY: 70 * s, width: n, height: n, mask });
        const cubes = listCubes(hole, tree, 13, () => [100, 110]), middle = [64 * s + 320, 70 * s + 320].map(v => Math.floor(v / SEGMENT));
        expect(cubes.length).toBeGreaterThan(20);
        expect(cubes.some(c => c.x === middle[0] && c.y === middle[1])).toBe(false);
    });

    it('measures the gorge only where it runs', () => {
        const gorge = featureById('gorge'), v = gorge.resolve({ ...defaultParams(gorge), patchWidth: 256, topWidth: 12, meander: 0, diagonal: 0 }, { latticeMeters: 8 }).values;
        expect(gorge.extent(v, [-5, -5, 5, 5]).below).toBeGreaterThan(v.depth);
        expect(gorge.extent(v, [-5, 100, 5, 120]).below).toBe(0);
    });

    it('matches vertices that two segments share', () => {
        // Two triangles across the face between cubes (0,0,0) and (1,0,0): the shared edge is stored in both.
        const word = (x, y, z) => [x | (y << 16), z, 0];
        const at = (cube, x, y, z) => word((x - cube * SEGMENT + 1) * STEPS, (y + 1) * STEPS, (z + 1) * STEPS);
        const a = [63, 5, 5], b = [63, 6, 5], c = [62, 5, 5], d = [64, 5, 5];
        const left = { x: 0, y: 0, z: 0, words: Uint32Array.from([a, b, c].flatMap(p => at(0, ...p))), indices: Uint16Array.of(0, 1, 2) };
        const right = { x: 1, y: 0, z: 0, words: Uint32Array.from([b, a, d].flatMap(p => at(1, ...p))), indices: Uint16Array.of(0, 1, 2) };
        const r = checkSegments([left, right]);
        expect(r.shared).toBe(2);
        expect(r.open).toBe(4);             // six edges, less the shared one from each side
    });
});
