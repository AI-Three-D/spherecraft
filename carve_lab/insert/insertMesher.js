// Runs the insert mesher (insertMesh.wgsl.js): one build of several pieces
// (cores and shells, segmentCut.js) at a time, a few per frame, into shared
// scratch buffers. When all are done, each one that holds surface is copied
// into the segment pool.

import { packFrame } from '../patchFrame.js';
import {
    buildInsertColumnsWGSL, buildInsertMeshWGSL, INSERT_CONTROL_WGSL, SEGMENT, CUBE_SAMPLES, CUBE_CELLS, CUBE_COLUMNS, PARENT_SAMPLES, PARENT_CELLS, PARENT_COLUMNS,
    COLUMNS, CELL_WORDS, FIELD_WORDS, VERTEX_BYTES, BUILD_BYTES,
} from './insertMesh.wgsl.js';

const UNIFORM_STEP = 512;
const FEATURE_BYTES = 1024;
/** Vertices a piece can number with 16-bit indices. */
const MAX_PIECE_VERTICES = 65536;
/** First guess at a piece's vertices; a build that overflows is repeated with more room. */
const PIECE_VERTICES = 7000;
const ENTRY_POINTS = ['sampleField', 'conform', 'findCells', 'placeVertices', 'placeRim', 'connect'];

export class InsertMesher {
    /**
     * @param {GPUDevice} device
     * @param {object} o
     * @param {object} o.pool          tile heights (tileSource.js)
     * @param {object} o.segmentPool
     * @param {number} [o.segments]    cells along a tile
     */
    constructor(device, { pool, segmentPool, segments = 128 }) {
        Object.assign(this, { device, pool, segmentPool, segments });
        this.programs = new Map();          // generator id -> { layout, pipelines }
        this.job = null;
        this.stats = { builds: 0, pieces: 0, retries: 0 };
        const C = GPUShaderStage.COMPUTE, U = GPUBufferUsage;
        const uniform = { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: BUILD_BYTES } };
        const storage = (binding) => ({ binding, visibility: C, buffer: { type: 'storage' } });
        const readOnly = (binding) => ({ binding, visibility: C, buffer: { type: 'read-only-storage' } });
        this.columnsLayout = device.createBindGroupLayout({
            label: 'lab insert columns',
            entries: [uniform, { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } }, readOnly(2), storage(3)],
        });
        this.controlLayout = device.createBindGroupLayout({ label: 'lab insert control', entries: [uniform, storage(1), storage(2), storage(3)] });
        this.meshLayout = device.createBindGroupLayout({
            label: 'lab insert mesh',
            entries: [uniform, { binding: 1, visibility: C, buffer: { type: 'uniform' } }, readOnly(2), readOnly(3), readOnly(4), ...[5, 6, 7, 8, 9].map(storage)],
        });
        const pipeline = (label, layout, code, entryPoint) => device.createComputePipeline({
            label: `lab insert ${label}`, layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module: device.createShaderModule({ label: `lab insert ${label}`, code }), entryPoint },
        });
        this.columnsPipeline = pipeline('columns', this.columnsLayout, buildInsertColumnsWGSL({ segments }), 'main');
        this.beginPiece = pipeline('begin', this.controlLayout, INSERT_CONTROL_WGSL, 'beginPiece');
        this.sizePlacing = pipeline('size placing', this.controlLayout, INSERT_CONTROL_WGSL, 'sizePlacing');
        const buffer = (label, size, usage = 0) => device.createBuffer({ label: `lab insert ${label}`, size, usage: U.STORAGE | usage });
        this.counters = buffer('counters', 16, U.COPY_DST | U.COPY_SRC);
        this.dispatchArgs = buffer('dispatch args', 12, U.INDIRECT);
        this.scratch = {
            vertexCapacity: 0, indexCapacity: 0, startCapacity: 0,
            columns: buffer('columns', COLUMNS * 2 * 4), field: buffer('field', FIELD_WORDS * 4), cells: buffer('cell vertices', CELL_WORDS * 4),
        };
    }

    get busy() { return this.job !== null; }

    /** Compile a generator's pipelines ahead of its first build. */
    prepare(generator) {
        let program = this.programs.get(generator.id);
        if (program) return program;
        const { device } = this;
        const module = device.createShaderModule({ label: `lab insert mesh (${generator.id})`, code: buildInsertMeshWGSL(generator) });
        const layout = device.createPipelineLayout({ bindGroupLayouts: [this.meshLayout] });
        program = { pipelines: null, ready: null };
        program.ready = Promise.all(ENTRY_POINTS.map(entryPoint => device.createComputePipelineAsync({
            label: `lab insert ${entryPoint} (${generator.id})`, layout, compute: { module, entryPoint },
        }))).then((pipelines) => { program.pipelines = Object.fromEntries(ENTRY_POINTS.map((name, i) => [name, pipelines[i]])); });
        this.programs.set(generator.id, program);
        return program;
    }

    /**
     * Start building pieces of one feature. Their tiles (`piece.grids`) must
     * stay in the pool until the build is done.
     * @returns {Promise<Map<string, object|null>|null>} segment per piece key (null: no surface), or null when cancelled
     */
    build(feature, pieces) {
        if (this.job) throw new Error('insert: a build is already running');
        let resolve, reject;
        const done = new Promise((a, b) => { resolve = a; reject = b; });
        this.job = {
            feature, pieces, program: this.prepare(feature.generator), resolve, reject, cancelled: false, next: 0, attempts: 0, buffers: [],
            estimate: Math.max(60000, pieces.length * PIECE_VERTICES), layers: pieces.map(p => p.grids.map(g => g.tiles.map(t => this.pool.layerOf(t.key)))),
        };
        const missing = this.job.layers.flat(2).some(l => l < 0);
        if (missing) { this._fail(this.job, new Error('insert: a tile the build needs is not in the pool')); return done; }
        return done;
    }

    /** Drop the running build (its promise resolves to null). */
    cancel(feature = null) {
        const job = this.job;
        if (!job || (feature && job.feature !== feature)) return;
        job.cancelled = true;
        this._release(job);
        job.resolve(null);
    }

    _release(job) {
        for (const b of job.buffers.splice(0)) b.destroy();
        if (this.job === job) this.job = null;
    }

    _fail(job, error) { this._release(job); job.reject(error); }

    /** Buffers that every build of a feature shares. */
    _featureBuffers(feature) {
        if (feature.gpu) return feature.gpu;
        const { device } = this, U = GPUBufferUsage;
        const upload = (label, data, usage) => {
            const buffer = device.createBuffer({ label: `lab insert ${label}`, size: Math.max(16, data.byteLength), usage: usage | U.COPY_DST });
            device.queue.writeBuffer(buffer, 0, data);
            return buffer;
        };
        const { generator, packed, ground, hole } = feature;
        const data = new Float32Array(packed.table.length + ground.data.length);
        data.set(packed.table, 0);
        data.set(ground.data, packed.table.length);
        const fields = new Float32Array(FEATURE_BYTES / 4);
        generator.uniforms.forEach((name, i) => {
            const value = packed.uniforms[name];
            if (!Number.isFinite(value)) throw new Error(`${generator.id}: uniform ${name} is ${value}`);
            fields[i] = value;
        });
        feature.gpu = { data: upload('feature data', data, U.STORAGE), uniforms: upload('feature uniforms', fields, U.UNIFORM), mask: upload('hole mask', Uint32Array.from(hole.mask), U.STORAGE) };
        return feature.gpu;
    }

    _ensureScratch(job) {
        const { device, scratch } = this, U = GPUBufferUsage;
        if (scratch.startCapacity < job.pieces.length) {
            scratch.starts?.destroy();
            scratch.startCapacity = Math.max(256, job.pieces.length);
            scratch.starts = device.createBuffer({ label: 'lab insert piece starts', size: scratch.startCapacity * 8, usage: U.STORAGE | U.COPY_SRC });
        }
        if (scratch.vertexCapacity < job.estimate) {
            scratch.vertices?.destroy(); scratch.indices?.destroy();
            scratch.vertexCapacity = job.estimate;
            // A closed quad mesh has about two triangles per vertex. Indices come six at a time.
            scratch.indexCapacity = Math.ceil(job.estimate * 1.1) * 6;
            if (Math.max(scratch.vertexCapacity * VERTEX_BYTES, scratch.indexCapacity * 2) > device.limits.maxStorageBufferBindingSize) {
                throw new Error(`insert: ${job.estimate} vertices do not fit this device's storage buffers`);
            }
            scratch.vertices = device.createBuffer({ label: 'lab insert vertices (scratch)', size: scratch.vertexCapacity * VERTEX_BYTES, usage: U.STORAGE | U.COPY_SRC });
            scratch.indices = device.createBuffer({ label: 'lab insert indices (scratch)', size: scratch.indexCapacity * 2, usage: U.STORAGE | U.COPY_SRC });
        }
    }

    _bind(job) {
        this._ensureScratch(job);
        const { device, scratch } = this, { feature } = job, { tree, hole, frame, ground, packed } = feature;
        const gpu = this._featureBuffers(feature);
        const all = new ArrayBuffer(UNIFORM_STEP * job.pieces.length);
        job.pieces.forEach((p, n) => {
            const i32 = new Int32Array(all, n * UNIFORM_STEP, BUILD_BYTES / 4), f32 = new Float32Array(all, n * UNIFORM_STEP, BUILD_BYTES / 4);
            for (let g = 0; g < 2; g++) {
                const cellFine = tree.cellFine(p.cube.depth) << g, o = g * 8;
                i32.set([p.cube.cornerX >> g, p.cube.cornerY >> g, (p.cube.z * SEGMENT) >> g, g * CUBE_COLUMNS ** 2], o);
                f32.set([cellFine, cellFine * tree.fineMeters], o + 4);
                i32.set([g ? PARENT_COLUMNS : CUBE_COLUMNS, Math.max(1, hole.latticeFine / cellFine)], o + 6);
                const tiles = p.grids[g];
                if (!tiles) continue;
                for (let y = 0; y < tiles.height; y++) for (let x = 0; x < tiles.width; x++) i32[60 + g * 4 + y * 2 + x] = job.layers[n][g][y * tiles.width + x];
                i32.set([tiles.baseX, tiles.baseY, tiles.width, tiles.height], 68 + g * 4);
            }
            i32.set([p.coarser, p.finer, p.equal, p.shell, scratch.vertexCapacity, scratch.indexCapacity, n, packed.table.length, ground.width, ground.height], 16);
            f32.set([ground.step, frame.heightM, ground.x, ground.y, frame.x - hole.originX, frame.y - hole.originY], 26);
            i32.set([hole.width, hole.height], 32);
            const lattice = hole.latticeFine * tree.fineMeters;
            f32.set([hole.latticeFine, feature.heightScale, hole.width * lattice / 2, hole.height * lattice / 2, 0, 0], 34);
            f32.set(packFrame(frame), 40);
        });
        const uniforms = device.createBuffer({ label: 'lab insert build', size: all.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        job.buffers.push(uniforms);
        device.queue.writeBuffer(uniforms, 0, all);
        device.queue.writeBuffer(this.counters, 0, new Uint32Array(4));
        const group = (layout, resources) => device.createBindGroup({
            layout, entries: resources.map((r, binding) => ({ binding, resource: r instanceof GPUBuffer ? { buffer: r, ...(binding === 0 ? { size: BUILD_BYTES } : {}) } : r })),
        });
        job.groups = {
            columns: group(this.columnsLayout, [uniforms, this.pool.views.get('height'), gpu.mask, scratch.columns]),
            control: group(this.controlLayout, [uniforms, this.counters, this.dispatchArgs, scratch.starts]),
            mesh: group(this.meshLayout, [uniforms, gpu.uniforms, gpu.data, scratch.columns, gpu.mask, scratch.field, scratch.cells, this.counters, scratch.vertices, scratch.indices]),
        };
    }

    /** Record up to `maxPieces` pieces of the running build. Call afterSubmit() once the encoder is submitted. */
    pump(encoder, maxPieces = 8) {
        const job = this.job;
        if (!job || job.reading || !job.program.pipelines) return;
        try {
            if (!job.groups) this._bind(job);
        } catch (error) { this._fail(job, error); return; }
        const pass = encoder.beginComputePass({ label: 'lab insert mesh' });
        const p = job.program.pipelines, groups = (n) => Math.ceil(n / 4);
        for (let n = 0; n < maxPieces && job.next < job.pieces.length; n++, job.next++) {
            const { shell, coarser } = job.pieces[job.next], offset = [job.next * UNIFORM_STEP];
            const run = (pipeline, x, y = 1, z = 1) => { pass.setPipeline(pipeline); pass.dispatchWorkgroups(x, y, z); };
            const cells = (pipeline, size, extra = 0) => run(pipeline, groups(size), groups(size), groups(size + extra));
            const parent = shell && coarser;
            pass.setBindGroup(0, job.groups.columns, offset);
            run(this.columnsPipeline, Math.ceil(CUBE_COLUMNS / 8), Math.ceil(CUBE_COLUMNS / 8), parent ? 2 : 1);
            pass.setBindGroup(0, job.groups.control, offset);
            run(this.beginPiece, 1);
            pass.setBindGroup(0, job.groups.mesh, offset);
            cells(p.sampleField, CUBE_SAMPLES, parent ? PARENT_SAMPLES : 0);
            if (parent) cells(p.conform, CUBE_SAMPLES);
            cells(p.findCells, CUBE_CELLS, parent ? PARENT_CELLS : 0);
            pass.setBindGroup(0, job.groups.control, offset);
            run(this.sizePlacing, 1);
            pass.setBindGroup(0, job.groups.mesh, offset);
            pass.setPipeline(p.placeVertices);
            pass.dispatchWorkgroupsIndirect(this.dispatchArgs, 0);
            run(p.placeRim, Math.ceil((SEGMENT + 1) / 8), Math.ceil((SEGMENT + 1) / 8));
            cells(p.connect, SEGMENT + 1);
        }
        pass.end();
        if (job.next >= job.pieces.length) {
            const bytes = 8 * job.pieces.length;
            job.reading = this.device.createBuffer({ label: 'lab insert counters (read)', size: bytes + 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            job.buffers.push(job.reading);
            encoder.copyBufferToBuffer(this.scratch.starts, 0, job.reading, 0, bytes);
            encoder.copyBufferToBuffer(this.counters, 0, job.reading, bytes, 8);
            job.collect = true;
        }
    }

    afterSubmit() {
        const job = this.job;
        if (!job?.collect) return;
        job.collect = false;
        this._collect(job).catch((error) => { if (!job.cancelled) this._fail(job, error); });
    }

    async _collect(job) {
        await job.reading.mapAsync(GPUMapMode.READ);
        if (job.cancelled) return;
        const starts = new Uint32Array(job.reading.getMappedRange().slice(0));       // per piece, then the totals
        const [vertexCount, indexCount] = starts.subarray(job.pieces.length * 2);
        const { scratch, device, segmentPool } = this;
        if (vertexCount > scratch.vertexCapacity || indexCount > scratch.indexCapacity) {
            // Start over with room for what was counted.
            if (++job.attempts > 3) throw new Error(`insert: ${vertexCount} vertices, ${indexCount} indices overflow`);
            this.stats.retries++;
            for (const b of job.buffers.splice(0)) b.destroy();
            job.reading = job.groups = null;
            job.next = 0;
            job.estimate = Math.ceil(Math.max(vertexCount, indexCount / 6) * 1.1);
            return;
        }
        const result = new Map(), copies = [], { tree } = job.feature;
        try {
            job.pieces.forEach((p, n) => {
                const [firstVertex, firstIndex, endVertex, endIndex] = starts.subarray(n * 2, n * 2 + 4);
                if (endIndex === firstIndex) { result.set(p.key, null); return; }
                if (endVertex - firstVertex > MAX_PIECE_VERTICES) throw new Error(`insert: a piece has ${endVertex - firstVertex} vertices`);
                const { cube } = p, cellFine = tree.cellFine(cube.depth);
                const segment = segmentPool.add({
                    cube, shell: p.shell, vertexCount: endVertex - firstVertex, indexCount: endIndex - firstIndex,
                    originX: cube.cornerX * cellFine, originY: cube.cornerY * cellFine, level: cube.z * SEGMENT, cellFine, cell: cellFine * tree.fineMeters, depth: cube.depth,
                });
                result.set(p.key, segment);
                copies.push([segment, firstVertex, firstIndex]);
            });
        } catch (error) {
            for (const [g] of copies) segmentPool.remove(g);
            throw error;
        }
        const encoder = device.createCommandEncoder({ label: 'lab insert copy' });
        for (const [g, firstVertex, firstIndex] of copies) {
            encoder.copyBufferToBuffer(scratch.vertices, firstVertex * VERTEX_BYTES, segmentPool.vertices, g.firstVertex * VERTEX_BYTES, g.vertexCount * VERTEX_BYTES);
            encoder.copyBufferToBuffer(scratch.indices, firstIndex * 2, segmentPool.indices, g.firstIndex * 2, g.indexCount * 2);
        }
        device.queue.submit([encoder.finish()]);
        this.stats.builds++;
        this.stats.pieces += job.pieces.length;
        this._release(job);
        job.resolve(result);
    }

    get scratchBytes() { return Object.values(this.scratch).reduce((a, b) => a + (b?.size ?? 0), 0); }
}
