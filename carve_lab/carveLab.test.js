import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { createHole, holeAt, rectTouchesHole, rectOverlapsHole, nearestHolePoint, tileHoleCells, rasterizeShape, HOLE_SHAPES } from './hole.js';
import { PatchTree, EDGE_STITCH_FLAG } from './patchTree.js';
import { buildHoleIndexWGSL, holeIndicesCPU, stripSlot } from './holeIndex.js';
import { buildLabTerrainWGSL } from './labTerrain.wgsl.js';
import { FEATURES, allParams, defaultParams, featureById } from './features/index.js';
import { gorgePlan, MAX_BRIDGE_SPAN, STATIONS } from './features/gorge.js';
import { buildInsertColumnsWGSL, buildInsertMeshWGSL, INSERT_CONTROL_WGSL, BUILD_BYTES, SEGMENT, STEPS } from './insert/insertMesh.wgsl.js';
import { cubePoint, framePosition, packFrame, patchFrame, FRAME_BYTES } from './patchFrame.js';
import { CarvedFeature } from './carvedFeature.js';
import { RangeAllocator } from './insert/segmentPool.js';
import { listCubes } from './insert/insertCubes.js';
import { buildApplyDeltaWGSL, buildFeatureDeltaWGSL, buildLandformDeltaWGSL } from './tileShaper.js';
import { createLandform, createLayers, layeredDrop, maxShift, LANDFORM_PARAMS } from './landform.js';
import { checkEdges, checkSegments } from './insert/insertCheck.js';
import { rimEdges } from './insert/segmentCut.js';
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
        valid(buildInsertColumnsWGSL());
        valid(INSERT_CONTROL_WGSL);
        valid(buildLandformDeltaWGSL());
        valid(buildApplyDeltaWGSL());
        for (const g of FEATURES) if (g.wgsl) valid(buildFeatureDeltaWGSL(g));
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
    it('leaves the tiles at a hole to the cut, and partitions the patch', () => {
        const tree = patch(), s = tree.span(7), centre = { x: 64 * s + s * 0.37, y: 70 * s + s * 0.61 };
        const hole = holeAt({ shape: 'rect', sizeXm: 400, sizeYm: 320, latticeMeters: 8, fineMeters: tree.fineMeters, cx: centre.x, cy: centre.y });
        const opts = { resident: () => true, distanceTo: () => 1500, lodFactor: 704, threshold: 512, hole };
        const uncut = tree.select(opts);
        expect(uncut.drawn.some(t => t.touchesHole || t.cutsHole)).toBe(false);
        const r = tree.select({ ...opts, splitsAtHole: t => t.depth < 12 });
        expect(new Set(r.drawn.filter(t => t.touchesHole).map(t => t.depth))).toEqual(new Set([12]));
        expect(r.drawn.reduce((a, t) => a + (t.x1 - t.x0) * (t.y1 - t.y0), 0)).toBe(tree.span(7) ** 2);
        // Tiles with no cell left are marked: they are not drawn.
        const gone = r.drawn.filter(t => t.gone);
        expect(gone.length).toBeGreaterThan(0);
        for (const t of gone) expect(tileHoleCells(hole, t.x0, t.y0, tree.cellFine(t.depth)).every(Boolean)).toBe(true);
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
        expect(BUILD_BYTES).toBe(160 + FRAME_BYTES + 64);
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
});

describe('closed-mesh check', () => {
    it('tells open edges from rim edges', () => {
        // A square fan around vertex 4; 0-3 are the rim.
        const fan = new Uint32Array([0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4]), keys = [0, 1, 2, 3, 4];
        expect(checkEdges(fan, keys, v => v < 4)).toMatchObject({ open: 0, rimEdges: 4, degenerate: 0 });
        expect(checkEdges(fan.subarray(0, 9), keys, v => v < 4).open).toBe(2);
        // Repeated vertices match by key.
        expect(checkEdges(new Uint32Array([0, 1, 4, 1, 2, 5, 2, 3, 4, 3, 0, 5]), [0, 1, 2, 3, 4, 4], v => v < 4).open).toBe(0);
    });

    it('matches vertices between segments of different depths', () => {
        // The same three points, stored by a cube with cells of 1 fine unit and by one with cells of 2.
        const word = (cellFine, origin, p) => { const q = p.map((v, i) => ((v - origin[i]) / cellFine + 2) * STEPS); return [q[0] | (q[1] << 16), q[2], 0]; };
        const a = [64, 10, 6], b = [64, 12, 6], c = [63, 11, 6], d = [66, 11, 6];
        const fine = { originX: 0, originY: 0, level: 0, cellFine: 1, words: Uint32Array.from([a, b, c].flatMap(p => word(1, [0, 0, 0], p))), indices: Uint16Array.of(0, 1, 2) };
        const coarse = { originX: 64, originY: 0, level: 0, cellFine: 2, words: Uint32Array.from([b, a, d].flatMap(p => word(2, [64, 0, 0], p))), indices: Uint16Array.of(0, 1, 2) };
        expect(checkSegments([fine, coarse])).toMatchObject({ shared: 2, open: 4 });
    });
});

describe('segment cut', () => {
    const tree = patch(), s = tree.span(7), gorge = featureById('gorge');
    // Hills, so that the rim spans several cubes in height.
    const hills = (x, y) => 800 + 25 * Math.sin(x / 130) + 18 * Math.cos(y / 90);
    const place = (params, centre, latticeMeters = 8) => {
        const f = new CarvedFeature({ generator: gorge, params: { ...defaultParams(gorge), ...params }, centre, latticeMeters, tree, world: { radius: 262144, heightScale: 1 } });
        expect(f.prepare(hills)).toBe(true);
        return f;
    };
    const features = () => [
        place({}, { x: 64.5 * s + 77, y: 70.5 * s - 310 }),
        place({ trim: true, patchLength: 320, patchWidth: 160, diagonal: 0.8 }, { x: 64.5 * s + 900, y: 70.4 * s }),
        // Its rim runs along tile edges on every side.
        place({ patchLength: 128, patchWidth: 128 }, { x: 64.5 * s, y: 70.5 * s }),
    ];
    const random = (seed) => { let a = seed; return () => { a = Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; return ((a ^ (a >>> 13)) >>> 0) / 2 ** 32; }; };
    const byChance = (seed, share) => { const memo = new Map(), r = random(seed); return (n) => { if (!memo.has(n.key)) memo.set(n.key, r() < share); return memo.get(n.key); }; };

    function checkRules(cut, state) {
        const leaves = cut.leaves(state), side = c => 2 ** (tree.maxDepth - c.depth);
        // Cubes that touch differ by one depth at most, and no two overlap.
        for (let i = 0; i < leaves.length; i++) {
            for (let j = i + 1; j < leaves.length; j++) {
                const a = leaves[i], b = leaves[j], sa = side(a), sb = side(b);
                const gap = ['x', 'y', 'z'].map(k => Math.max(a[k] * sa - (b[k] + 1) * sb, b[k] * sb - (a[k] + 1) * sa));
                expect(Math.max(...gap)).toBeGreaterThanOrEqual(0);
                if (Math.max(...gap) === 0) expect(Math.abs(a.depth - b.depth)).toBeLessThanOrEqual(1);
            }
        }
        // The rim: cube, its tile and the tile across the rim have one depth.
        const tileDepth = (x, y) => { for (let d = cut.carveDepth; ; d++) if (!state.tiles.has(tree.key(d, Math.floor(x / tree.span(d)), Math.floor(y / tree.span(d))))) return d; };
        for (const c of leaves) if (c.rim) expect(tileDepth(c.x * tree.span(c.depth) / 2 + 1, c.y * tree.span(c.depth) / 2 + 1)).toBe(c.depth);
        for (const e of rimEdges(cut.feature.hole)) {
            const m = (e.from + e.to) / 2, at = o => (e.axis ? tileDepth(m, e.at + o) : tileDepth(e.at + o, m));
            expect(at(0.5)).toBe(at(-0.5));
        }
        return leaves;
    }

    it('keeps its rules for any wishes', () => {
        for (const f of features()) {
            for (const share of [0, 0.25, 0.5, 1]) checkRules(f.cut, f.cut.cutFor(byChance(7 + share * 10, share)));
            const all = f.cut.leaves(f.cut.cutFor(() => true));
            expect(new Set(all.map(c => c.depth))).toEqual(new Set([13]));
        }
    });

    it('keeps its rules on the way between any two wishes, and gets there', () => {
        for (const f of features()) {
            let state = f.cut.cutFor(() => false);
            for (const [seed, share] of [[1, 0.5], [2, 0.3], [3, 1], [4, 0.4], [5, 0]]) {
                const wanted = f.cut.cutFor(byChance(seed, share));
                let steps = 0;
                for (; !state.equals(wanted) && steps < 300; steps++) {
                    const next = f.cut.stepTowards(state, wanted, 8, () => 1);
                    expect(next.equals(state)).toBe(false);
                    state = next;
                    if (steps % 7 === 0) checkRules(f.cut, state);
                }
                expect(state.equals(wanted)).toBe(true);
                checkRules(f.cut, state);
            }
        }
    });

    it('describes each neighbour the same way from both sides', () => {
        let mixed = 0;
        for (const f of features()) for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const pieces = f.cut.pieces(f.cut.cutFor(byChance(seed, 0.3))).filter(p => p.shell);
            const shells = new Map(pieces.map(p => [p.cube.key, p]));
            for (const p of pieces) {
                expect(p.coarser & p.finer || p.coarser & p.equal || p.finer & p.equal).toBe(0);
                if (p.coarser) mixed++;
                for (let bit = 0; bit < 27; bit++) {
                    const { depth, x, y, z } = p.cube, [dx, dy, dz] = [bit % 3 - 1, Math.floor(bit / 3) % 3 - 1, Math.floor(bit / 9) - 1];
                    if ((p.equal >> bit) & 1) expect((shells.get(`${depth}/${x + dx}/${y + dy}/${z + dz}`).equal >> (26 - bit)) & 1).toBe(1);
                    if ((p.coarser >> bit) & 1) expect(shells.get(`${depth - 1}/${(x + dx) >> 1}/${(y + dy) >> 1}/${(z + dz) >> 1}`).finer).not.toBe(0);
                }
            }
        }
        expect(mixed).toBeGreaterThan(20);
    });

    it('draws a batch only when all its tiles and pieces are there', () => {
        const f = features()[0], pieces = new Map(), resident = new Set();
        const step = (wants) => f.cut.update({ wants, distance: () => 1, active: true, resident: k => resident.has(k), pieces });
        const first = step(() => true);
        expect(f.cut.drawn).toBe(null);
        // Nothing is loaded: the coarsest version comes first.
        expect(new Set(first.missing.map(p => p.cube.depth))).toEqual(new Set([f.cut.carveDepth]));
        for (const k of first.tiles.keys()) resident.add(k);
        for (const p of first.missing.slice(1)) pieces.set(p.key, {});
        expect(step(() => true).changed).toBe(false);
        pieces.set(first.missing[0].key, {});
        expect(step(() => true).changed).toBe(true);
        expect(f.cut.drawn.size).toBe(0);
        for (let i = 0; i < 200 && !f.cut.settled; i++) {
            const r = step(() => true);
            for (const k of r.tiles.keys()) resident.add(k);
            for (const p of r.missing) pieces.set(p.key, {});
        }
        expect(f.cut.settled).toBe(true);
        expect(new Set(f.cut.leaves(f.cut.drawn).map(c => c.depth))).toEqual(new Set([13]));
        f.cut.update({ active: false });
        expect(f.cut.drawn).toBe(null);
    });

    it('builds pieces from tiles that touch the hole', () => {
        for (const f of features()) {
            for (const p of f.cut.pieces(f.cut.cutFor(byChance(11, 0.5)))) {
                const grids = f.cut.tilesFor(p);
                expect(grids.length).toBe(p.coarser ? 2 : 1);
                for (const g of grids) {
                    expect(g.width * g.height).toBeLessThanOrEqual(4);
                    for (const t of g.tiles) expect(rectTouchesHole(f.hole, t.x0, t.y0, t.x1, t.y1) || f.values.trim).toBeTruthy();
                }
            }
        }
    });
});

describe('landform', () => {
    const values = (over = {}) => ({ ...Object.fromEntries(LANDFORM_PARAMS.map(p => [p.key, p.value])), landShape: 1, ...over });

    it('is off by default and shares no control with a feature', () => {
        expect(createLandform(values({ landShape: 0 }), 4096)).toBe(null);
        const keys = new Set(LANDFORM_PARAMS.map(p => p.key));
        for (const g of FEATURES) for (const p of allParams(g)) if (p.key !== 'seed') expect(keys.has(p.key)).toBe(false);
    });

    it('turns slopes into benches without moving the old surface or the floor', () => {
        for (const depth of [80, 300, 600]) for (const benches of [0, 0.7, 1]) for (const shift of [-1, 0, 0.7].map(k => k * maxShift(depth))) {
            const layers = createLayers(depth, benches);
            expect(layeredDrop(layers, depth, 0, shift)).toBeCloseTo(0, 0);
            expect(Math.abs(layeredDrop(layers, depth, depth, shift) - depth)).toBeLessThan(0.5);
            let previous = 0, steepest = 0, flattest = Infinity;
            for (let i = 1; i <= 100; i++) {
                const y = layeredDrop(layers, depth, depth * i / 100, shift), slope = (y - previous) / (depth / 100);
                expect(y).toBeGreaterThanOrEqual(previous - 1e-3);
                steepest = Math.max(steepest, slope); flattest = Math.min(flattest, slope);
                previous = y;
            }
            if (benches === 0) expect(steepest).toBeLessThan(1.1);
            else expect(steepest / flattest).toBeGreaterThan(3);
            // Deeper than the floor (the river's bed) is passed on.
            expect(layeredDrop(layers, depth, depth + 4, shift) - layeredDrop(layers, depth, depth, shift)).toBeCloseTo(4, 3);
        }
    });

    it('stores a smooth valley on the coarse grid and the side canyons as lines', () => {
        const l = createLandform(values({ landCell: 256 }), 4096), drops = Array.from({ length: l.grid.length / 2 }, (_, i) => l.grid[i * 2]);
        expect(l.width).toBe(4096 / 256 + 1 + 6);
        expect(Math.min(...drops)).toBe(0);
        expect(Math.max(...drops)).toBeCloseTo(300, 0);
        expect(Math.max(...l.grid.filter((_, i) => i % 2).map(Math.abs))).toBeLessThanOrEqual(maxShift(300));
        expect(l.rivers.length % 8).toBe(0);
        expect(createLandform(values({ landSides: 0 }), 4096).rivers.length).toBeLessThan(l.rivers.length);
    });
});
