// core/world/carve/carveSystem.js
//
// Carved features in the game (docs/terrain-geometry-plan.md, docs/erosion_review/INTEGRATION_PLAN_2026-12-19.md B1):
// the carve lab's machinery (this folder) driven by production's terrain instead of the lab's.
//
// Per feature, as in the lab: a patch tree over the patch it stands in (patchTree.js), its hole and generator
// (carvedFeature.js), measured from the ground the hydrology sampler gives (the game's height function), and its
// cut (insert/segmentCut.js), which decides together the depths of the tiles at the hole and of the insert's
// segments. Each frame, before the terrain's traversal:
//   - the tiles the cut needs are requested from the tile streamer and kept (setCarveTiles);
//   - pieces whose tiles are in the pool are meshed (insert/insertMesher.js, into insert/segmentPool.js);
//   - once a batch is complete, the cut is drawn: its tiles at the hole are pinned in the GPU traversal
//     (QuadtreeGPU.setCarvePins: ancestors split, they stay leaves), the ones with hole cells get index lists
//     (holeIndex.js) the draw list routes them to (TerrainPass.setCarveCuts), and the insert's segments are drawn in
//     the terrain pass (insertDraw.wgsl.js), their rims through the terrain's own vertices.
// Pins, cuts and inserts are written before the traversal is encoded, so all three are of the same frame.
//
// Farther away, where the traversal stops short of the carve depth, the tiles show the feature's uppermost surface:
// tiles coarser than the carve depth on the feature are shaped as they are generated (TileGenerator.tileShapers,
// tileShaper.js shapeGenerated), and the resident ones are made again once the feature is measured. The finer tiles
// stay the plain ground the mesher reads. The hole is cut while its nearest point wants the carve depth (the lab's
// rule); until its cut is drawn, the tiles at the hole are held one depth coarser (pinned), where they are shaped.
//
// Placement: for now one feature from the URL, ?carve=gorge&carveAt=FACE,U,V (face UV of its centre), with the
// generator's controls by key as the lab takes them (features/index.js readParams); later the oracle's
// landform-feature records (tools/erosion-oracle/features/placement.py).

import { PatchTree } from './patchTree.js';
import { CarvedFeature } from './carvedFeature.js';
import { featureById, defaultParams } from './features/index.js';
import { rectTouchesHole, rectOverlapsHole } from './hole.js';
import { cubePoint } from './patchFrame.js';
import { HoleIndexBuilder } from './holeIndex.js';
import { SegmentPool } from './insert/segmentPool.js';
import { InsertMesher } from './insert/insertMesher.js';
import { buildInsertVertexWGSL, buildInsertFragmentWGSL, INSERT_DRAW_BYTES } from './insertDraw.wgsl.js';
import { packFrame } from './patchFrame.js';
import { createHydrologySampler } from '../hydrology/HydrologyGrid.js';
import { TileShaper } from './tileShaper.js';
import { PIN_SLOTS, TILE_KIND } from '../../renderer/terrain/draw/terrainDrawList.wgsl.js';

const PIECES_PER_BUILD = 48, PIECES_KEPT = 600, PIECES_PER_FRAME = 10;
/** Patch root depth: the patch a feature's cut works in (3.2 km on the 131 km planet). */
const ROOT_DEPTH = 6;
/** Until a feature's cut is drawn, its hole's tiles are held one depth coarser than the carve depth from where that depth is wanted at this share of the distance. */
const HOLD_REACH = 0.7;

const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Face UV of a direction, projected onto `face` (as the carve lab's). */
function faceUV(face, p) {
    const [x, y, z] = p;
    const st = [[-z / x, y / x], [z / -x, y / -x], [x / y, -z / y], [x / -y, z / -y], [x / z, y / z], [-x / -z, y / -z]][face];
    return [(st[0] + 1) / 2, (st[1] + 1) / 2];
}

/** The features asked for in the URL: [{ generator, face, u, v, read }]. */
export function carveSpecsFromSearch(search = globalThis.location?.search ?? '') {
    const q = new URLSearchParams(search);
    const id = q.get('carve'), at = (q.get('carveAt') ?? '').split(',').map(Number);
    if (!id || at.length !== 3 || !at.every(Number.isFinite)) return [];
    return [{ generator: id, face: at[0], u: at[1], v: at[2], read: key => q.get(key) }];
}

export class CarveSystem {
    constructor({ device, planetConfig, terrainGenerator, tileManager, renderer, engineConfig, specs = carveSpecsFromSearch() }) {
        Object.assign(this, { device, planetConfig, terrainGenerator, tileManager, renderer, engineConfig, specs });
        this.radius = planetConfig.radius;
        this.heightScale = planetConfig.heightScale;
        this.features = [];             // { spec, tree, feature, preparing }
        this.segments = 128;
        this.stats = { pins: 0, cuts: 0, segments: 0, built: 0, errors: 0, shaped: 0, held: 0 };
        this.lastError = null;
        this._sampler = null;
        this._ready = false;
        this._drawn = null;             // { feature, pins } of the last frame
        this._held = [];                // tiles pinned while no cut is drawn
    }

    get enabled() { return this.specs.length > 0; }

    async initialize() {
        if (!this.enabled) return;
        const device = this.device;
        this.maxDepth = this.tileManager.quadtreeGPU?.maxDepth ?? this.engineConfig?.gpuQuadtree?.maxDepth ?? 11;
        this.segmentPool = new SegmentPool(device);
        this.holeBuilder = new HoleIndexBuilder(device, { segments: this.segments });
        const streamer = this.tileManager.tileStreamer;
        // The mesher reads tiles' heights from production's pool (the lab's 'ground': no feature lowers tiles yet).
        this.pool = {
            layerOf: key => { const [d, x, y] = key.split('/').map(Number); return streamer.carveLayerOf(this._face, d, x, y); },
            views: new Map([['ground', streamer.arrayPool.textures.get('height').createView({ dimension: '2d-array' })]]),
        };
        this.mesher = new InsertMesher(device, { pool: this.pool, segmentPool: this.segmentPool, segments: this.segments });
        const generator = streamer.tileGenerator;
        this.shaper = new TileShaper(device, { pool: { formats: { normal: generator.textureFormats?.normal ?? 'rgba8unorm' } }, size: generator.textureSize, groundSine: true });
        generator.tileShapers.add(this);
        this.insertUniforms = device.createBuffer({ label: 'carve insert uniforms', size: INSERT_DRAW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.insertPins = device.createBuffer({ label: 'carve insert pins', size: PIN_SLOTS * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this._sampler = await createHydrologySampler({ device, terrainGenerator: this.terrainGenerator, eagerCarved: false });
        for (const spec of this.specs) this.features.push(this._place(spec));
        this._ready = true;
    }

    _place(spec) {
        const fineGrid = this.segments * 2 ** this.maxDepth;
        const n = 2 ** ROOT_DEPTH;
        const tree = new PatchTree({ face: spec.face, rootDepth: ROOT_DEPTH, rootX: Math.min(n - 1, Math.floor(spec.u * n)),
            rootY: Math.min(n - 1, Math.floor(spec.v * n)), maxDepth: this.maxDepth, faceSizeM: 2 * this.radius, segments: this.segments });
        const generator = featureById(spec.generator);
        // a feature cuts only the cells it needs unless asked otherwise (the lab's 'trim', off there by default)
        const read = key => spec.read?.(key) ?? (key === 'trim' ? '1' : undefined);
        const params = defaultParams(generator, read);
        const feature = new CarvedFeature({ generator, params, centre: { x: spec.u * fineGrid, y: spec.v * fineGrid },
            latticeMeters: Number(spec.read?.('lattice')) || 8, tree, world: { radius: this.radius, heightScale: this.heightScale } });
        return { spec, tree, feature, preparing: null };
    }

    /** The feature's ground from the game's height function, at the points it is measured at. */
    async _prepare(entry) {
        const { feature: f, tree } = entry;
        // the points prepare() reads: collect them in a dry run, then sample them all at once
        const points = [];
        f.prepare((x, y) => { points.push([x, y]); return 0; });
        Object.assign(f, { ground: null, cut: null, frame: null, groundSlackM: undefined });
        const dirs = new Float32Array(points.length * 4);
        points.forEach(([x, y], k) => dirs.set([...norm(cubePoint(tree.face, x / tree.fineGrid, y / tree.fineGrid)), 0], k * 4));
        const h = await this._sampler.sampleDirsNatural(dirs);
        const heights = h.heights ?? h;
        const at = new Map(points.map(([x, y], k) => [`${x},${y}`, heights[k]]));
        f.prepare((x, y) => at.get(`${x},${y}`) ?? null);
        if (!f.cut) throw new Error('carve: the feature does not fit its patch');
        // Tiles from now on are shaped (shapeTile); the ones resident or in flight are made again.
        const streamer = this.tileManager.tileStreamer, shaped = (face, depth, x, y) => face === tree.face && TileShaper.shapes(f, tree.tile(depth, x, y));
        streamer.terrainGenerator?.markTerrainInputChanged?.();
        streamer.markTerrainRegionsChanged(shaped);
        streamer.regenerateTiles(shaped);
    }

    /** A tile just generated (TileGenerator.tileShapers): the features it is coarser than, on it. */
    shapeTile(addr, textures) {
        for (const { feature: f, tree } of this.features) {
            if (f.error || !f.cut || addr.face !== tree.face) continue;
            const t = tree.tile(addr.depth, addr.x, addr.y);
            if (!TileShaper.shapes(f, t)) continue;
            this.shaper.shapeGenerated(f, tree, this.mesher, t, textures, this.heightScale);
            this.stats.shaped++;
        }
    }

    /** Before the terrain's traversal (TerrainModule.compute). */
    update(frame, encoder) {
        if (!this._ready) return;
        const pass = this.renderer.pass;
        const camera = frame?.camera?.position;
        if (!pass || !camera) return;
        const origin = this.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        const cam = [camera.x - origin.x, camera.y - origin.y, camera.z - origin.z];
        let drawn = null;
        const wantTiles = [], held = [];
        for (const entry of this.features) {
            const f = entry.feature;
            if (f.error) continue;
            if (!f.ground) {
                entry.preparing ??= this._prepare(entry).catch(error => { f.error = error; this._fail(error); });
                continue;
            }
            const step = this._step(entry, cam, frame);
            if (!step) continue;
            this._face = entry.tree.face;
            for (const t of step.tiles.values()) wantTiles.push({ face: entry.tree.face, depth: t.depth, x: t.x, y: t.y });
            if (f.cut.drawn) {
                for (const t of f.cut.terrainTiles(f.cut.drawn).values()) wantTiles.push({ face: entry.tree.face, depth: t.depth, x: t.x, y: t.y });
                drawn ??= entry;
            } else if (step.hold) {
                for (const t of step.hold) held.push({ face: entry.tree.face, depth: t.depth, x: t.x, y: t.y });
            }
        }
        wantTiles.push(...held);
        this.tileManager.tileStreamer.setCarveTiles(wantTiles);
        this.mesher.pump(encoder, PIECES_PER_FRAME);
        this._publish(drawn, encoder, cam, drawn ? [] : held);
    }

    _step(entry, cam, frame) {
        const { feature: f, tree } = entry;
        const fine = this._toFine(tree, cam);
        const fov = (frame.camera.fov ?? 60) * Math.PI / 180;
        const height = this.renderer.backend?._viewport?.height ?? this.renderer.backend?.canvas?.height ?? 1080;
        const lod = { lodFactor: height / (2 * Math.tan(fov / 2)), threshold: this.engineConfig?.gpuQuadtree?.lodErrorThreshold ?? 512, quantize: 4 };
        const z = len(cam) - this.radius;
        const distance = fine ? (b => {
            const x = (fine.x - f.centre.x) * tree.fineMeters, y = (fine.y - f.centre.y) * tree.fineMeters;
            const out = (v, a, c) => Math.max(a - v, 0, v - c);
            return Math.hypot(out(x, b.x0, b.x1), out(y, b.y0, b.y1), out(z, b.z0, b.z1));
        }) : () => Infinity;
        f.distanceM = distance(f.cut.whole);
        // The hole is cut while its nearest point wants the carve depth or finer (the lab's rule).
        const carve = f.cut.carveDepth;
        const active = carve === tree.rootDepth || tree.wantsSplit(carve - 1, f.distanceM * (f.cut.drawn ? 0.92 : 1), lod);
        const step = f.cut.update({
            wants: (n, split) => tree.wantsSplit(n.depth, distance(n.box) * (split ? 0.88 : 1), lod),
            distance, active, resident: key => this.pool.layerOf(key) >= 0, pieces: f.pieces, budget: 24,
        });
        // Not drawn yet where the traversal may want the carve depth: the tiles at the hole stay at the shaped depth.
        if (!f.cut.drawn && carve > tree.rootDepth && tree.wantsSplit(carve - 1, f.distanceM * HOLD_REACH, lod)) {
            step.hold = tree.touchingAt(f.hole, carve - 1).filter(t => rectOverlapsHole(f.hole, t.x0, t.y0, t.x1, t.y1));
        }
        if (step.changed) {
            for (const p of f.cut.drawn ? f.cut.drawnPieces : []) f.pieces.get(p.key).used = performance.now();
            f.drawnSegments = f.cut.drawn ? f.cut.drawnPieces.map(p => f.pieces.get(p.key).segment).filter(Boolean) : null;
            this._forget(f);
        }
        if (step.missing.length && !this.mesher.busy) {
            this._face = tree.face;
            const ready = step.missing.filter(p => p.grids.every(g => g.tiles.every(t => this.pool.layerOf(t.key) >= 0))).slice(0, PIECES_PER_BUILD);
            if (ready.length) {
                this.mesher.build(f, ready).then(built => {
                    for (const [key, segment] of built ?? []) f.pieces.set(key, { segment, used: performance.now() });
                    this.stats.built += built?.size ?? 0;
                }).catch(error => { f.error = error; this._fail(error); });
            }
        }
        return step;
    }

    _forget(f) {
        const inUse = new Set([...(f.cut.drawn ? f.cut.drawnPieces : []), ...(f.cut.batch?.pieces ?? [])].map(p => p.key));
        const idle = [...f.pieces].filter(([key]) => !inUse.has(key)).sort((a, b) => a[1].used - b[1].used);
        for (const [key, p] of idle.slice(0, Math.max(0, idle.length - PIECES_KEPT))) {
            if (p.segment) this.segmentPool.remove(p.segment);
            f.pieces.delete(key);
        }
    }

    _toFine(tree, cam) {
        const n = norm(cam), axis = norm(cubePoint(tree.face, 0.5, 0.5));
        if (n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2] < 0.5) return null;
        const [u, v] = faceUV(tree.face, n);
        return { x: u * tree.fineGrid, y: v * tree.fineGrid };
    }

    /** Pins, cut tiles and the insert of the drawn feature (one at a time for now), or nothing. */
    _publish(entry, encoder, cam, held = []) {
        const quadtree = this.tileManager.quadtreeGPU, pass = this.renderer.pass;
        if (!entry) {
            if (this._drawn) { pass.setCarveCuts(null); this.holeBuilder.setHole(null); }
            const key = held.map(t => `${t.face}/${t.depth}/${t.x}/${t.y}`).join();
            if (this._drawn || key !== this._heldKey) quadtree.setCarvePins(held);
            this._heldKey = key;
            this._drawn = null;
            this.stats.pins = this.stats.cuts = this.stats.segments = 0;
            this.stats.held = held.length;
            return;
        }
        this._heldKey = null;
        this.stats.held = 0;
        const { feature: f, tree } = entry, hole = f.hole;
        const split = t => t.depth < f.cut.carveDepth || f.cut.drawn.tiles.has(t.key);
        const pinned = [...f.cut.terrainTiles(f.cut.drawn).values()]
            .filter(t => rectTouchesHole(hole, t.x0, t.y0, t.x1, t.y1) && !split(t));
        const cut = pinned.filter(t => rectOverlapsHole(hole, t.x0, t.y0, t.x1, t.y1));
        if (this._drawn?.feature !== f) this.holeBuilder.setHole(hole);
        const offsets = this.holeBuilder.update(encoder, cut, tree);
        const tiles = pass.setCarveCuts({
            tiles: pinned.map(t => ({ face: tree.face, depth: t.depth, x: t.x, y: t.y, firstIndex: offsets.has(t.key) ? offsets.get(t.key) / 2 : undefined })),
            indexBuffer: this.holeBuilder.kept,
        });
        quadtree.setCarvePins(tiles);
        const pins = new Uint32Array(PIN_SLOTS * 4);
        tiles.forEach((t, k) => pins.set([t.face, t.depth, t.x, t.y], k * 4));
        this.device.queue.writeBuffer(this.insertPins, 0, pins);
        this._writeInsert(f, cam, tiles.length);
        this._drawn = { feature: f, pins: tiles.length };
        this.stats.pins = tiles.length;
        this.stats.cuts = cut.length;
        this.stats.segments = f.segments.length;
    }

    _writeInsert(f, cam, pins) {
        const { hole, frame, tree } = f;
        const data = new ArrayBuffer(INSERT_DRAW_BYTES), fl = new Float32Array(data), i = new Int32Array(data), u = new Uint32Array(data);
        fl.set(frame.anchor.map((a, k) => a - cam[k]), 0);
        fl[3] = hole.latticeFine;
        i.set([hole.originX, hole.originY], 4);
        u[6] = pins;
        u[7] = f.values.theme ?? 0;
        fl[8] = tree.fineMeters;
        fl[9] = frame.heightM;
        fl.set([frame.x - hole.originX, frame.y - hole.originY], 10);
        fl.set(packFrame(frame), 16);
        this.device.queue.writeBuffer(this.insertUniforms, 0, data);
    }

    /** In the terrain pass, after its tiles (TerrainPass.draw): the drawn feature's segments. */
    draw(pass, groups) {
        const f = this._drawn?.feature;
        if (!f || !f.segments.length) return;
        const pipeline = this._pipeline(groups.layouts);
        if (!pipeline) return;
        if (this._groupVersion !== this.segmentPool.version || this._groupPins !== groups.pinInstances) {
            this._groupVersion = this.segmentPool.version;
            this._groupPins = groups.pinInstances;
            this._group = this.device.createBindGroup({ layout: this._insertLayout, entries: [
                ...[this.insertUniforms, this.segmentPool.vertices, this.segmentPool.records, this.insertPins].map((buffer, binding) => ({ binding, resource: { buffer } })),
                { binding: 4, resource: groups.pinInstances }] });
        }
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, groups.frame);
        pass.setBindGroup(1, groups.ground);
        pass.setBindGroup(2, this._group);
        pass.setBindGroup(3, groups.tiles);
        pass.setIndexBuffer(this.segmentPool.indices, 'uint16');
        for (const g of f.segments) this.segmentPool.draw(pass, g);
    }

    _pipeline(layouts) {
        if (this._pipelineReady) return this._pipelineReady;
        if (this._pipelinePending) return null;
        const { device } = this, V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT;
        const stored = { buffer: { type: 'read-only-storage' } };
        this._insertLayout = device.createBindGroupLayout({ label: 'carve insert', entries: [
            { binding: 0, visibility: V | F, buffer: { type: 'uniform' } },
            { binding: 1, visibility: V, ...stored }, { binding: 2, visibility: V, ...stored },
            { binding: 3, visibility: V, ...stored }, { binding: 4, visibility: V, ...stored },
        ] });
        const vertexModule = device.createShaderModule({ label: 'carve insert vertex', code: buildInsertVertexWGSL({ segments: this.segments, maxDepth: this.maxDepth }) });
        // the insert's ground is shaded with the near tiles' own fragment shading (dry, no rain)
        const terrainFragment = this.renderer.pass.fragmentCode(TILE_KIND.NEAR, false, false);
        const fragmentModule = device.createShaderModule({ label: 'carve insert fragment', code: buildInsertFragmentWGSL({ terrainFragment }) });
        const backend = this.renderer.backend;
        this._pipelinePending = device.createRenderPipelineAsync({
            label: 'carve insert',
            layout: device.createPipelineLayout({ bindGroupLayouts: [layouts.frame, layouts.ground, this._insertLayout, layouts.tiles] }),
            vertex: { module: vertexModule, entryPoint: 'vsInsert' },
            fragment: { module: fragmentModule, entryPoint: 'fsInsert', targets: [{ format: backend.sceneFormat || backend.format }] },
            primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
            depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        }).then(p => { this._pipelineReady = p; }).catch(error => this._fail(error));
        return null;
    }

    afterSubmit() { this.mesher?.afterSubmit(); }

    _fail(error) {
        this.stats.errors++;
        this.lastError = String(error?.message ?? error);
        console.error('[carve]', error);
    }

    destroy() {
        this.tileManager.tileStreamer?.tileGenerator?.tileShapers?.delete(this);
        this.segmentPool?.destroy?.();
        this.holeBuilder?.destroy();
        this.insertUniforms?.destroy();
        this.insertPins?.destroy();
    }
}
