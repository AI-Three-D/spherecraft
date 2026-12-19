// Draws the selected tiles: uncut tiles in one instanced draw with the shared
// grid indices, each cut tile with its own index list (holeIndex.js), the
// hole's removed cells optionally as a translucent ghost, the insert that
// fills the hole, and a sky behind.

import { buildLabTerrainWGSL, UNIFORM_BYTES, INSERT_UNIFORM_BYTES, MAX_INSERT_TILES, TILE_BYTES } from './labTerrain.wgsl.js';
import { holeIndicesCPU } from '../core/world/carve/holeIndex.js';
import { packFrame } from '../core/world/carve/patchFrame.js';

export class LabTerrainRenderer {
    constructor(device, format, { pool, segmentPool, holeBuilder, segments = 128, maxTiles = 4096, extraWGSL = '' }) {
        this.device = device;
        this.segments = segments;
        this.maxTiles = maxTiles;
        this.indexCount = segments * segments * 6;
        this.holeBuilder = holeBuilder;
        this.segmentPool = segmentPool;
        const U = GPUBufferUsage;
        this.uniforms = device.createBuffer({ label: 'lab uniforms', size: UNIFORM_BYTES, usage: U.UNIFORM | U.COPY_DST });
        this.tiles = device.createBuffer({ label: 'lab tiles', size: TILE_BYTES * maxTiles, usage: U.STORAGE | U.COPY_DST });
        this.stitch = device.createBuffer({ label: 'lab edge stitch', size: 32 * maxTiles, usage: U.STORAGE | U.COPY_DST });
        // Production's grid: holeIndicesCPU with no hole is stripGridIndices (tested).
        const grid = holeIndicesCPU(new Uint8Array(segments * segments), segments);
        this.grid = device.createBuffer({ label: 'lab grid indices', size: grid.byteLength, usage: U.INDEX | U.COPY_DST });
        device.queue.writeBuffer(this.grid, 0, grid);

        const module = device.createShaderModule({ label: 'lab terrain', code: buildLabTerrainWGSL({ segments, extra: extraWGSL }) });
        this.module = module;
        const V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT;
        const layout = device.createBindGroupLayout({
            label: 'lab terrain',
            entries: [
                { binding: 0, visibility: V | F, buffer: { type: 'uniform' } },
                { binding: 1, visibility: V | F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
                { binding: 2, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
                { binding: 3, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
                { binding: 4, visibility: F, sampler: { type: 'filtering' } },
                { binding: 5, visibility: V | F, buffer: { type: 'read-only-storage' } },
                { binding: 6, visibility: V, buffer: { type: 'read-only-storage' } },
                { binding: 7, visibility: F, buffer: { type: 'read-only-storage' } },
                { binding: 8, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
                { binding: 9, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
            ],
        });
        this.layout = layout;
        const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
        this.insertLayout = device.createBindGroupLayout({
            label: 'lab insert',
            entries: [
                { binding: 0, visibility: V | F, buffer: { type: 'uniform' } },
                { binding: 1, visibility: V, buffer: { type: 'read-only-storage' } },
                { binding: 2, visibility: V, buffer: { type: 'read-only-storage' } },
                { binding: 3, visibility: V | F, buffer: { type: 'read-only-storage' } },
                { binding: 4, visibility: V, buffer: { type: 'read-only-storage' } },
            ],
        });
        const insertPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, this.insertLayout] });
        const depth = (write, compare) => ({ format: 'depth32float', depthWriteEnabled: write, depthCompare: compare });
        const terrain = (cullMode) => device.createRenderPipeline({
            label: `lab terrain (cull ${cullMode})`,
            layout: pipelineLayout,
            vertex: { module, entryPoint: 'vs' },
            fragment: { module, entryPoint: 'fs', targets: [{ format }] },
            // Production: cullMode 'front', frontFace 'ccw' (TerrainPass.js).
            primitive: { topology: 'triangle-list', cullMode, frontFace: 'ccw' },
            depthStencil: depth(true, 'greater'),
        });
        this.pipelines = { front: terrain('front'), none: terrain('none') };
        const insert = (entryPoint, cullMode) => device.createRenderPipeline({
            label: `lab insert (${entryPoint}, cull ${cullMode})`,
            layout: insertPipelineLayout,
            vertex: { module, entryPoint },
            fragment: { module, entryPoint: 'fsInsert', targets: [{ format }] },
            primitive: { topology: 'triangle-list', cullMode, frontFace: 'ccw' },
            depthStencil: depth(true, 'greater'),
        });
        this.insertPipelines = {
            front: insert('vsInsert', 'front'), none: insert('vsInsert', 'none'),
            wireFront: insert('vsInsertWire', 'front'), wireNone: insert('vsInsertWire', 'none'),
        };
        this.insertUniforms = device.createBuffer({ label: 'lab insert uniforms', size: INSERT_UNIFORM_BYTES, usage: U.UNIFORM | U.COPY_DST });
        this.insertTiles = device.createBuffer({ label: 'lab insert tiles', size: 4 * MAX_INSERT_TILES, usage: U.STORAGE | U.COPY_DST });
        this._insertGroup = null;
        this._insertVersion = -1;
        this.ghost = device.createRenderPipeline({
            label: 'lab hole ghost',
            layout: pipelineLayout,
            vertex: { module, entryPoint: 'vs' },
            fragment: {
                module, entryPoint: 'fsGhost',
                targets: [{ format, blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }],
            },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: depth(false, 'greater-equal'),
        });
        this.sky = device.createRenderPipeline({
            label: 'lab sky',
            layout: pipelineLayout,
            vertex: { module, entryPoint: 'vsSky' },
            fragment: { module, entryPoint: 'fsSky', targets: [{ format }] },
            primitive: { topology: 'triangle-list' },
            depthStencil: depth(false, 'always'),
        });
        const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
        this.bindGroup = device.createBindGroup({
            layout,
            entries: [
                { binding: 0, resource: { buffer: this.uniforms } },
                { binding: 1, resource: pool.views.get('height') },
                { binding: 2, resource: pool.views.get('normal') },
                { binding: 3, resource: pool.views.get('tile') },
                { binding: 4, resource: sampler },
                { binding: 5, resource: { buffer: this.tiles } },
                { binding: 6, resource: { buffer: this.stitch } },
                { binding: 7, resource: { buffer: holeBuilder.mask } },
                { binding: 8, resource: pool.views.get('ground') },
                { binding: 9, resource: pool.views.get('groundNormal') },
            ],
        });
        this._tileData = new ArrayBuffer(TILE_BYTES * maxTiles);
        this._uniformData = new ArrayBuffer(UNIFORM_BYTES);
    }

    /**
     * @param {object} f
     * @param {{hi:number[], low:number[]}} f.camera
     * @param {Float32Array} f.view
     * @param {Float32Array} f.projection
     */
    writeUniforms(f) {
        const fl = new Float32Array(this._uniformData), u = new Uint32Array(this._uniformData);
        fl.set(f.view, 0);
        fl.set(f.projection, 16);
        fl.set([...f.camera.hi, f.planetRadius], 32);
        fl.set([...f.camera.low, f.heightScale], 36);
        fl.set([0, 0, 0, 1], 40);                       // planet origin, atlas mode on (offset 0, scale 1)
        fl.set([...f.sunDir, f.exposure], 44);
        const hole = f.hole;
        fl.set([hole?.originX ?? 0, hole?.originY ?? 0, hole?.latticeFine ?? 1, f.fineGrid], 48);
        u.set([hole?.width ?? 0, hole?.height ?? 0, hole ? 1 : 0, f.face], 52);
        u.set([f.mode, f.overlay, f.markUnderside ? 1 : 0, f.theme ?? 0], 56);
        fl.set([f.fogDensity, 0, 0, 0], 60);
        fl.set([1 / f.projection[0], 1 / f.projection[5], 0, 0], 64);
        this.device.queue.writeBuffer(this.uniforms, 0, this._uniformData);
    }

    /** Upload instances in draw order and their stitch records. */
    writeTiles(ordered, layerOf, face, stitch) {
        const n = Math.min(ordered.length, this.maxTiles);
        const fl = new Float32Array(this._tileData), u = new Uint32Array(this._tileData);
        for (let i = 0; i < n; i++) {
            const t = ordered[i], grid = 2 ** t.depth, o = i * 8;
            fl[o] = t.x / grid;
            fl[o + 1] = t.y / grid;
            fl[o + 2] = 1 / grid;
            u[o + 3] = face;
            u[o + 4] = layerOf(t.key);
            u[o + 5] = t.depth;
            u[o + 6] = (t.touchesHole ? 1 : 0) | (t.cutsHole ? 2 : 0);
            u[o + 7] = 0;
        }
        this.device.queue.writeBuffer(this.tiles, 0, this._tileData, 0, n * TILE_BYTES);
        this.device.queue.writeBuffer(this.stitch, 0, stitch.buffer, stitch.byteOffset, Math.min(stitch.byteLength, n * 32));
        return n;
    }

    /**
     * Upload what the insert needs this frame: its place relative to the
     * camera and which drawn instance covers each bit of ground around it.
     * @param {import('../core/world/carve/carvedFeature.js').CarvedFeature} feature
     * @param {number[]} camera       planet-centred metres, float64
     * @param {object[]} ordered      drawn tiles in instance order
     */
    writeInsert(feature, camera, ordered) {
        const { hole, frame, tree } = feature, b = hole.bounds, span = tree.span(tree.maxDepth);
        const x0 = Math.ceil(b.x0 / span) - 1, y0 = Math.ceil(b.y0 / span) - 1, width = Math.floor(b.x1 / span) - x0 + 1, height = Math.floor(b.y1 / span) - y0 + 1;
        if (width * height > MAX_INSERT_TILES) throw new Error(`insert: ${width} × ${height} tiles around the hole`);
        const data = new ArrayBuffer(INSERT_UNIFORM_BYTES), f = new Float32Array(data), i = new Int32Array(data);
        f.set([...frame.anchor.map((a, k) => a - camera[k]), hole.latticeFine], 0);
        i.set([hole.originX, hole.originY, x0 * span - hole.originX, y0 * span - hole.originY, width, height, span], 4);
        f.set([tree.fineMeters, frame.x - hole.originX, frame.y - hole.originY, frame.heightM], 11);
        f.set(packFrame(frame), 16);
        this.device.queue.writeBuffer(this.insertUniforms, 0, data);
        const instances = new Uint32Array(width * height);
        ordered.forEach((t, n) => {
            for (let y = Math.max(t.y0 / span, y0); y < Math.min(t.y1 / span, y0 + height); y++) {
                for (let x = Math.max(t.x0 / span, x0); x < Math.min(t.x1 / span, x0 + width); x++) instances[(y - y0) * width + x - x0] = n;
            }
        });
        this.device.queue.writeBuffer(this.insertTiles, 0, instances);
    }

    _bindInsert() {
        const p = this.segmentPool;
        if (this._insertVersion !== p.version) {
            this._insertVersion = p.version;
            this._insertGroup = this.device.createBindGroup({
                layout: this.insertLayout,
                entries: [this.insertUniforms, p.vertices, p.indices, this.insertTiles, p.records].map((buffer, binding) => ({ binding, resource: { buffer } })),
            });
        }
        return this._insertGroup;
    }

    /**
     * @param {GPURenderPassEncoder} pass
     * @param {object} d  uncut (count, first instances 0..uncut-1), cut [{instance, offset}], cull, ghost, insert (segments or null), wire
     */
    draw(pass, { uncut, cut, cull = 'front', ghost = false, insert = null, wire = false }) {
        pass.setBindGroup(0, this.bindGroup);
        pass.setPipeline(this.sky);
        pass.draw(3);
        pass.setPipeline(this.pipelines[cull] ?? this.pipelines.front);
        if (uncut > 0) {
            pass.setIndexBuffer(this.grid, 'uint16');
            pass.drawIndexed(this.indexCount, uncut, 0, 0, 0);
        }
        const bytes = this.holeBuilder.tileBytes;
        for (const c of cut) {
            if (c.offset == null) {
                pass.setIndexBuffer(this.grid, 'uint16');      // over capacity: drawn uncut
            } else {
                pass.setIndexBuffer(this.holeBuilder.kept, 'uint16', c.offset, bytes);
            }
            pass.drawIndexed(this.indexCount, 1, 0, 0, c.instance);
        }
        if (insert) {
            pass.setBindGroup(1, this._bindInsert());
            if (wire) {
                pass.setPipeline(cull === 'none' ? this.insertPipelines.wireNone : this.insertPipelines.wireFront);
                for (const g of insert) pass.draw(g.indexCount, 1, g.firstIndex, g.slot);
            } else {
                pass.setPipeline(cull === 'none' ? this.insertPipelines.none : this.insertPipelines.front);
                pass.setIndexBuffer(this.segmentPool.indices, 'uint16');
                for (const g of insert) this.segmentPool.draw(pass, g);
            }
        }
        if (ghost) {
            pass.setPipeline(this.ghost);
            for (const c of cut) {
                if (c.offset == null) continue;
                pass.setIndexBuffer(this.holeBuilder.removed, 'uint16', c.offset, bytes);
                pass.drawIndexed(this.indexCount, 1, 0, 0, c.instance);
            }
        }
    }

    destroy() {
        for (const b of [this.uniforms, this.tiles, this.stitch, this.grid, this.insertUniforms, this.insertTiles]) b.destroy();
    }
}
