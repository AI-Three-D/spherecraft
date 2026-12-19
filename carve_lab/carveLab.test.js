import { describe, expect, it } from 'vitest';
import { parseWgsl, validate } from 'naga-wasm';
import { createHole, holeAt, rectTouchesHole, rectOverlapsHole, nearestHolePoint, tileHoleCells, rasterizeShape, HOLE_SHAPES } from '../core/world/carve/hole.js';
import { PatchTree, EDGE_STITCH_FLAG } from '../core/world/carve/patchTree.js';
import { buildHoleIndexWGSL, holeIndicesCPU, stripSlot } from '../core/world/carve/holeIndex.js';
import { buildLabTerrainWGSL } from './labTerrain.wgsl.js';
import { FEATURES, allParams, defaultParams, featureById } from '../core/world/carve/features/index.js';
import { gorgePlan, MAX_BRIDGE_SPAN, STATIONS } from '../core/world/carve/features/gorge.js';
import { buildInsertColumnsWGSL, buildInsertMeshWGSL, buildRockBakeWGSL, INSERT_CONTROL_WGSL, BUILD_BYTES, SEGMENT, STEPS } from '../core/world/carve/insert/insertMesh.wgsl.js';
import { cubePoint, framePosition, packFrame, patchFrame, FRAME_BYTES } from '../core/world/carve/patchFrame.js';
import { CarvedFeature } from '../core/world/carve/carvedFeature.js';
import { RangeAllocator } from '../core/world/carve/insert/segmentPool.js';
import { listCubes } from '../core/world/carve/insert/insertCubes.js';
import { buildApplyDeltaWGSL, buildFeatureDeltaWGSL, buildLandformDeltaWGSL } from '../core/world/carve/tileShaper.js';
import { createLandform, LANDFORM_PARAMS, NODE, NODE_FLOATS } from '../core/world/carve/landform.js';
import { wallSteps } from '../core/world/carve/features/cliffs.js';
import { traceContours, LINE_REACH } from '../core/world/carve/features/cliffLines.js';
import { BAKES, PIECE_FLOATS } from '../core/world/carve/features/rockPieces.js';
import { noise3 } from '../core/world/carve/features/noise.js';
import { KINDS, makeRock, packBlocks, ROCKS, BLOCK_FLOATS, PLANE_FLOATS } from './additive/rockShapes.js';
import { LODS, ROCK_MESH_WGSL, rockGrid } from './additive/rockMesher.js';
import { gallery, GROUND, scatterCell, seatRock } from './additive/rockPlacement.js';
import { ROCK_DRAW_WGSL } from './additive/rockDraw.js';
import { segmentsInView } from '../core/world/carve/segmentCull.js';
import { MeshBudget } from '../core/world/carve/meshBudget.js';
import { checkEdges, checkSegments } from '../core/world/carve/insert/insertCheck.js';
import { rimEdges } from '../core/world/carve/insert/segmentCut.js';
import { stripGridIndices } from '../core/renderer/terrain/draw/TerrainPass.js';

const valid = code => expect(() => validate(parseWgsl(code))).not.toThrow();

// The current planet: radius 262144 m, 128-segment tiles, 64 m leaves at depth 13.
const MAX_DEPTH = 13;
const FACE_SIZE = 2 * 262144;
const patch = () => new PatchTree({ face: 4, rootDepth: 7, rootX: 64, rootY: 70, maxDepth: MAX_DEPTH, faceSizeM: FACE_SIZE });

describe('carve lab shaders', () => {
    it('validates the terrain draw and the hole index build', () => {
        valid(buildLabTerrainWGSL());
        valid(buildLabTerrainWGSL({ extra: ROCK_DRAW_WGSL }));
        valid(ROCK_MESH_WGSL);
        valid(buildHoleIndexWGSL());
        valid(buildHoleIndexWGSL({ removed: false }));
    });

    it('validates the insert mesher for every generator, and for a minimal one', () => {
        valid(buildInsertColumnsWGSL());
        valid(INSERT_CONTROL_WGSL);
        valid(buildLandformDeltaWGSL());
        valid(buildApplyDeltaWGSL());
        valid(buildApplyDeltaWGSL(128, 'rgba8unorm', { groundSine: true }));
        for (const g of FEATURES) if (g.wgsl) valid(buildFeatureDeltaWGSL(g));
        for (const g of FEATURES) if (g.wgsl) valid(buildInsertMeshWGSL(g));
        for (const g of FEATURES) if (g.uniforms?.includes('stored')) valid(buildRockBakeWGSL(g));
        valid(buildInsertMeshWGSL({
            uniforms: ['radius'],
            wgsl: `fn featureSolid(p: FeaturePoint) -> f32 { return max(p.above, feature.radius - length(p.pos)); }
                fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> { return vec4<f32>(0.0); }`,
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

const landValues = (over = {}) => ({ ...Object.fromEntries(LANDFORM_PARAMS.map(p => [p.key, p.value])), landShape: 1, ...over });

describe('landform', () => {
    const l = createLandform(landValues(), 4096), { n, step, nodes, walls } = l.survey, field = (i, f) => nodes[i * NODE_FLOATS + f];

    it('is off by default and shares no control with a feature', () => {
        expect(createLandform(landValues({ landShape: 0 }), 4096)).toBe(null);
        const keys = new Set(LANDFORM_PARAMS.map(p => p.key));
        for (const g of FEATURES) for (const p of allParams(g)) if (p.key !== 'seed') expect(keys.has(p.key)).toBe(false);
    });

    it('never slopes deeper than its floor, and the upper wall stands before the lower', () => {
        for (let i = 0; i < n * n; i += 7) {
            expect(field(i, NODE.slope)).toBeLessThanOrEqual(field(i, NODE.floor) + 1e-3);
            expect(walls[0].distance[i]).toBeGreaterThanOrEqual(walls[1].distance[i] - 2 * step);
            expect(walls[0].height[i] + walls[1].height[i]).toBeLessThanOrEqual(field(i, NODE.floor) + 1e-2);
            expect(l.survey.top[i]).toBeLessThanOrEqual(l.survey.bottom[i] + 1e-3);
        }
    });

    it('has single walls down to the floor, benches of different widths and heights, and slopes', () => {
        let single = 0, stepped = 0, slope = 0;
        const shares = [];
        for (const { points } of walls[1].lines) for (const p of points) {
            const i = Math.round(Math.min(Math.max(p.y / step, 0), n - 1)) * n + Math.round(Math.min(Math.max(p.x / step, 0), n - 1));
            if (field(i, NODE.cliff) < 0.1) slope++; else if (field(i, NODE.cliff) > 0.9) { if (walls[0].distance[i] < 12) single++; else if (walls[0].distance[i] > 40) { stepped++; shares.push(field(i, NODE.bench)); } }
        }
        for (const k of [single, stepped, slope]) expect(k).toBeGreaterThan(40);
        expect(Math.max(...shares) - Math.min(...shares)).toBeGreaterThan(0.15);
    });

    it('has streams and lakes, or none', () => {
        const deepest = (land) => { let d = 0; for (let i = NODE.stream; i < land.survey.nodes.length; i += NODE_FLOATS) d = Math.max(d, land.survey.nodes[i]); return d; };
        expect(deepest(l)).toBeGreaterThan(5.5);
        expect(deepest(createLandform(landValues({ landStreams: 0 }), 4096))).toBeLessThanOrEqual(5);
    });
});

describe('cliffs', () => {
    const generator = featureById('cliffs'), landform = createLandform(landValues(), 4096), ctx = { latticeMeters: 8, site: { landform, sizeM: 4096 } };
    const resolve = (over = {}, context = ctx) => generator.resolve({ ...defaultParams(generator), ...over }, context);

    it('traces contours with the low side on the left, whole', () => {
        const n = 40, f = Float32Array.from({ length: n * n }, (_, i) => Math.hypot(i % n - 19.3, Math.floor(i / n) - 20.1));
        const [ring, ...rest] = traceContours(f, n, 11);
        expect(rest).toEqual([]);
        expect(ring.closed).toBe(true);
        let area = 0;
        ring.points.forEach((p, i) => { const q = ring.points[(i + 1) % ring.points.length]; area += (p[0] * q[1] - q[0] * p[1]) / 2; expect(Math.hypot(p[0] - 19.3, p[1] - 20.1)).toBeCloseTo(11, 1); });
        // Low inside, on the left: counter-clockwise.
        expect(area).toBeGreaterThan(0);
        expect(area).toBeCloseTo(Math.PI * 121, -1);
        // A slope that leaves the grid on both sides gives one open line.
        const slope = traceContours(Float32Array.from({ length: n * n }, (_, i) => i % n), n, 17.5);
        expect(slope.length).toBe(1);
        expect(slope[0].closed).toBe(false);
        expect(slope[0].points.length).toBe(n);
    });

    it('measures distances from the lines, negative on the plateau', () => {
        const { n, step, walls } = landform.survey;
        for (const { lines, distance } of walls) {
            expect(lines.length).toBeGreaterThan(0);
            for (const { points } of lines) for (let i = 3; i < points.length - 3; i += 5) {
                const p = points[i], at = (d) => { const x = Math.round((p.x + p.nx * d) / step), y = Math.round((p.y + p.ny * d) / step); return x < 0 || y < 0 || x >= n || y >= n ? null : distance[y * n + x]; };
                if (at(0) !== null) expect(Math.abs(at(0))).toBeLessThan(step);
            }
            expect(distance.every(d => Math.abs(d) <= LINE_REACH)).toBe(true);
        }
    });

    it('cuts strips along the walls, and is the plain ground on their rim', () => {
        const { n } = landform.survey;
        for (const latticeMeters of [8, 16]) {
            const v = resolve({}, { ...ctx, latticeMeters }).values, { width, height, mask } = generator.footprint(v, { latticeMeters }), { table } = generator.pack(v), k = latticeMeters / 8;
            const share = mask.reduce((a, b) => a + b, 0) / mask.length;
            expect(share).toBeGreaterThan(0.02);
            expect(share).toBeLessThan(0.2);
            const cut = (x, y) => x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 1;
            // Wherever the feature has any weight at a node, every lattice cell around it is cut.
            for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (table[(j * n + i) * NODE_FLOATS + NODE.cut] > 0) {
                for (const a of [Math.ceil(i / k) - 2, Math.floor(i / k) - 1]) for (const b of [Math.ceil(j / k) - 2, Math.floor(j / k) - 1]) expect(cut(a, b)).toBe(true);
            }
            const { uniforms } = generator.pack(v);
            for (const name of generator.uniforms) expect(Number.isFinite(uniforms[name]), name).toBe(true);
        }
    });

    it('leaves the land alone without a landform or cliffs in it', () => {
        for (const context of [{ latticeMeters: 8, site: { landform: null, sizeM: 4096 } }, { latticeMeters: 8, site: { landform: createLandform(landValues({ landCliffs: 0 }), 4096), sizeM: 4096 } }]) {
            const r = resolve({}, context);
            expect(r.notes.length).toBeGreaterThan(0);
            expect(generator.footprint(r.values, context).mask.some(Boolean)).toBe(false);
        }
    });

    it('steps outwards all the way down, by different amounts at uneven heights', () => {
        const s = wallSteps(3), breaks = [];
        for (let i = 1; i < s.length; i++) { expect(s[i]).toBeGreaterThanOrEqual(s[i - 1]); if (s[i] > s[i - 1] && s[i - 1] === s[Math.max(i - 2, 0)]) breaks.push(i); }
        const gaps = breaks.slice(1).map((b, i) => b - breaks[i]);
        expect(Math.max(...gaps) / Math.min(...gaps)).toBeGreaterThan(4);
    });

    it('stores pieces of wall without overlap', () => {
        let end = 0;
        for (const b of BAKES) { expect(b.offset).toBe(end); end += b.width * b.height; }
        expect(end).toBe(PIECE_FLOATS);
        expect(PIECE_FLOATS * 4).toBeLessThan(2 ** 20 * 1.5);
    });

    it('has smooth, centred noise on the CPU', () => {
        let sum = 0, most = 0;
        for (let i = 0; i < 4000; i++) { const v = noise3(i * 0.37, i * 0.11, 2.5); sum += v; most = Math.max(most, Math.abs(v)); expect(Math.abs(noise3(i * 0.37 + 1e-4, i * 0.11, 2.5) - v)).toBeLessThan(1e-3); }
        expect(Math.abs(sum / 4000)).toBeLessThan(0.1);
        expect(most).toBeLessThan(1.5);
    });
});

describe('per-frame work', () => {
    it('draws only segments in view, nearest first', () => {
        const frame = patchFrame({ face: 4, x: 5e5, y: 5e5, heightM: 100, fineGrid: 128 * 2 ** 13, radius: 262144 }), feature = { frame, hole: { originX: 5e5, originY: 5e5 } };
        const box = (x, y) => ({ originX: x, originY: y, level: 200, cellFine: 1, cell: 0.5, bounds: [[0, 64], [0, 64], [0, 64]] });
        const up = frame.dir0, norm = a => { const l = Math.hypot(...a); return a.map(v => v / l); }, cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const right = norm(frame.ev), forward = norm(frame.eu), camera = { position: frame.anchor.map((a, i) => a + up[i] * 10), forward, right, up: cross(right, forward), projection: new Float32Array(16) };
        camera.projection[0] = camera.projection[5] = 1;
        const near = box(100, 0), far = box(900, 0), behind = box(-400, 0), beside = box(0, 900), around = box(-32, -32);
        expect(segmentsInView([far, behind, near, beside, around], feature, camera)).toEqual([around, near, far]);
    });

    it('keeps meshing near its budget', () => {
        const b = new MeshBudget({ msPerPiece: 1.5 });
        expect(b.pieces(0.1, 16)).toBe(1);
        for (let i = 0; i < 60; i++) { const n = b.pieces(6, 16); b.recorded(n); b.timed(n * 0.75); }
        expect(b.pieces(6, 16)).toBeGreaterThanOrEqual(7);
        b.recorded(4); b.timed(20);
        expect(b.pieces(6, 16)).toBeLessThanOrEqual(2);
        b.recorded(4); b.timed(NaN);
        expect(b.passes.length).toBe(0);
    });
});

describe('rocks', () => {
    const pieces = ROCKS.map((rock, index) => { const shape = makeRock(rock); return { ...rock, index, shape, size: shape.hi[0] - shape.lo[0] }; });
    const options = (land, over = {}) => ({ land, seed: 1, outcrops: 0.6, slabs: 0.5, rubble: 0.6, size: 1, pieces, ...over });

    it('makes every piece the same way each time, inside its box', () => {
        expect(new Set(ROCKS.map(r => r.kind))).toEqual(new Set(KINDS));
        for (const rock of ROCKS) {
            const a = makeRock(rock), table = packBlocks(a);
            expect(packBlocks(makeRock(rock))).toEqual(table);
            expect(table.every(Number.isFinite)).toBe(true);
            expect(table.length).toBe(a.blocks.length * BLOCK_FLOATS + a.blocks.reduce((s, b) => s + b.planes.length, 0) * PLANE_FLOATS);
            // Points of the blocks (inside all planes) are inside the box, sideways and upwards.
            const r = (() => { let i = 0; return () => { i++; const x = Math.sin(i * 12.9898) * 43758.5453; return (x - Math.floor(x)) * 2 - 1; }; })();
            for (const b of a.blocks) for (let k = 0; k < 300; k++) {
                const q = [r(), r(), r()].map(v => v * b.radius);
                if (!b.planes.every(p => p.n[0] * q[0] + p.n[1] * q[1] + p.n[2] * q[2] < p.d)) continue;
                q.forEach((v, i) => { expect(b.centre[i] + v).toBeLessThan(a.hi[i]); if (i < 2) expect(b.centre[i] + v).toBeGreaterThan(a.lo[i]); });
            }
            LODS.forEach((n, lod) => { const g = rockGrid(a, lod); expect(Math.max(...g.cells)).toBeLessThanOrEqual(n + 2); });
        }
    });

    it('leaves no block hanging in the air', () => {
        for (const { shape, kind, seed } of pieces) {
            const box = shape.blocks.map(b => [0, 1, 2].map(i => [b.centre[i] + b.lo[i], b.centre[i] + b.hi[i]])), held = new Set(box.flatMap((b, i) => (b[2][0] < 0.3 ? [i] : [])));
            for (let before = -1; before !== held.size;) {
                before = held.size;
                box.forEach((b, i) => { if ([...held].some(j => b.every((r, k) => r[0] < box[j][k][1] && r[1] > box[j][k][0]))) held.add(i); });
            }
            expect(held.size, `${kind} ${seed}`).toBe(shape.blocks.length);
        }
    });

    it('has slabs from level to uneven', () => {
        const spread = pieces.filter(p => p.kind === 'slab').map(({ shape }) => { const tops = shape.blocks.map(b => b.centre[2] + b.hi[2]); return Math.max(...tops) - Math.min(...tops); });
        expect(spread[0]).toBeLessThan(0.8);
        expect(Math.max(...spread)).toBeGreaterThan(2);
    });

    it('scatters the same rocks every time: outcrops on slopes, slabs on gentle ground', () => {
        const count = (slope) => {
            const land = (x, y) => 500 + slope * x + 0.02 * slope * y, kinds = {};
            for (let y = 0; y < 30; y++) for (let x = 0; x < 30; x++) {
                const a = scatterCell(x, y, options(land));
                expect(scatterCell(x, y, options(land))).toEqual(a);
                for (const r of a) kinds[pieces[r.piece].kind] = (kinds[pieces[r.piece].kind] ?? 0) + 1;
            }
            return kinds;
        };
        const gentle = count(0.08), steep = count(0.6);
        expect(gentle.slab).toBeGreaterThan(60);
        expect(steep.slab ?? 0).toBe(0);
        expect(steep.crag + steep.ledges).toBeGreaterThan(2 * ((gentle.crag ?? 0) + (gentle.ledges ?? 0)));
        expect(scatterCell(3, 3, options(() => null))).toBe(null);
    });

    it('seats a rock on a slope: square axes, and the ground where it is', () => {
        const land = (x, y) => 500 + 0.4 * x - 0.2 * y;
        for (const p of pieces) {
            const s = seatRock({ piece: p.index, x: 100, y: 80, turn: 0.7, scale: 1.3 }, p, land), [x, y, up] = s.axes, dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
            for (const [a, b, want] of [[x, x, 1], [y, y, 1], [up, up, 1], [x, y, 0], [y, up, 0], [up, x, 0]]) expect(dot(a, b)).toBeCloseTo(want, 6);
            // Right-handed, and upright enough.
            expect(x[0] * y[1] - x[1] * y[0]).toBeCloseTo(up[2], 6);
            expect(up[2]).toBeGreaterThan(0.85);
            // A point at the stored ground height lies on the land.
            for (const k of [0, 9, 27, GROUND * GROUND - 1]) {
                const a = ((k % GROUND) / (GROUND - 1) * 2 - 1) * s.reach[0], b = (Math.floor(k / GROUND) / (GROUND - 1) * 2 - 1) * s.reach[1], q = [0, 1, 2].map(i => s.scale * (x[i] * a + y[i] * b + up[i] * s.ground[k]));
                expect(s.h + q[2]).toBeCloseTo(land(100 + q[0], 80 + q[1]), 1);
            }
            expect(seatRock({ piece: p.index, x: 0, y: 0, turn: 0, scale: 1 }, p, () => null)).toBe(null);
        }
    });

    it('shows every piece once in the gallery, without overlap', () => {
        const g = gallery(pieces, 0, 0, { size: 1 });
        expect(g.map(r => r.piece).sort((a, b) => a - b)).toEqual(pieces.map(p => p.index));
        for (const a of g) for (const b of g) if (a !== b) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(2);
    });
});
