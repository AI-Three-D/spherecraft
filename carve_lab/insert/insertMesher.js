// Runs the insert mesher (insertMesh.wgsl.js): one build at a time, a few
// blocks per frame, into shared scratch buffers. A finished mesh is copied
// into buffers of its exact size.

import { countCells } from '../hole.js';
import { packFrame } from '../patchFrame.js';
import { buildInsertHeightsWGSL, buildInsertMeshWGSL, INSERT_ARGS_WGSL, BLOCK, BLOCK_SAMPLES, BLOCK_CELLS, VERTEX_BYTES, BUILD_BYTES, VERTEX_IS_RIM } from './insertMesh.wgsl.js';
import { buildRim } from './insertRim.js';

const UNIFORM_STEP = 256;
const FEATURE_BYTES = 1024;
/** Smallest vertical cell count above the plain ground's level. */
const HEADROOM = 2;

export class InsertMesher {
    constructor(device, { pool, segments = 128 }) {
        Object.assign(this, { device, pool, segments });
        this.programs = new Map();          // generator id -> { layout, pipelines }
        this.job = null;
        this.scratch = { vertexCapacity: 0, indexCapacity: 0, fieldBytes: 0 };
        this.stats = { builds: 0, retries: 0 };
        const C = GPUShaderStage.COMPUTE;
        this.heightsLayout = device.createBindGroupLayout({
            label: 'lab insert heights',
            entries: [
                { binding: 0, visibility: C, buffer: { type: 'uniform' } },
                { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
                { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
                { binding: 3, visibility: C, buffer: { type: 'storage' } },
            ],
        });
        this.heights = device.createComputePipeline({
            label: 'lab insert heights',
            layout: device.createPipelineLayout({ bindGroupLayouts: [this.heightsLayout] }),
            compute: { module: device.createShaderModule({ label: 'lab insert heights', code: buildInsertHeightsWGSL({ segments }) }), entryPoint: 'main' },
        });
        this.counters = device.createBuffer({ label: 'lab insert counters', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
        this.dispatchArgs = device.createBuffer({ label: 'lab insert dispatch args', size: 12, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT });
        this.args = device.createComputePipeline({
            label: 'lab insert args', layout: 'auto',
            compute: { module: device.createShaderModule({ label: 'lab insert args', code: INSERT_ARGS_WGSL }), entryPoint: 'main' },
        });
        this.argsGroup = device.createBindGroup({
            layout: this.args.getBindGroupLayout(0),
            entries: [this.counters, this.dispatchArgs].map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
    }

    get busy() { return this.job !== null; }

    /** Compile a generator's pipelines ahead of its first build. */
    prepare(generator) {
        let program = this.programs.get(generator.id);
        if (program) return program;
        const { device } = this;
        const C = GPUShaderStage.COMPUTE;
        const layout = device.createBindGroupLayout({
            label: `lab insert mesh (${generator.id})`,
            entries: [
                { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: BUILD_BYTES } },
                { binding: 1, visibility: C, buffer: { type: 'uniform' } },
                ...[2, 3, 4].map(binding => ({ binding, visibility: C, buffer: { type: 'read-only-storage' } })),
                ...[5, 6, 7, 8, 9].map(binding => ({ binding, visibility: C, buffer: { type: 'storage' } })),
            ],
        });
        const module = device.createShaderModule({ label: `lab insert mesh (${generator.id})`, code: buildInsertMeshWGSL(generator) });
        const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
        program = { layout, pipelines: null, ready: null };
        program.ready = Promise.all(['sampleField', 'findCells', 'placeVertices', 'connect'].map(entryPoint => device.createComputePipelineAsync({
            label: `lab insert ${entryPoint} (${generator.id})`, layout: pipelineLayout, compute: { module, entryPoint },
        }))).then((pipelines) => { program.pipelines = pipelines; });
        this.programs.set(generator.id, program);
        return program;
    }

    /**
     * Start meshing `feature` (carvedFeature.js) at `depth`. The tiles around
     * the hole at that depth must be in the pool until the first pump().
     * @returns {Promise<object|null>} the mesh, or null when cancelled
     */
    build(feature, depth, tree) {
        if (this.job) throw new Error('insert: a build is already running');
        const program = this.prepare(feature.generator);
        let resolve, reject;
        const done = new Promise((a, b) => { resolve = a; reject = b; });
        const job = this.job = { feature, depth, tree, program, resolve, reject, cancelled: false, next: 0, startedAt: performance.now(), buffers: [], attempts: 0 };
        this._setUp(job);
        return done;
    }

    /** Drop the running build (its promise resolves to null). */
    cancel(feature = null) {
        const job = this.job;
        if (!job || (feature && job.feature !== feature)) return;
        job.cancelled = true;
        this._finish(job, null);
    }

    _finish(job, result) {
        for (const b of job.buffers) b.destroy();
        job.buffers = [];
        if (this.job === job) this.job = null;
        job.resolve(result);
    }

    _buffer(job, label, data, usage) {
        const buffer = this.device.createBuffer({ label: `lab insert ${label}`, size: Math.max(16, typeof data === 'number' ? data : data.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
        if (typeof data !== 'number') this.device.queue.writeBuffer(buffer, 0, data);
        job.buffers.push(buffer);
        return buffer;
    }

    _setUp(job) {
        const { feature, depth, tree } = job;
        const { hole, generator, values } = feature;
        const U = GPUBufferUsage;
        const cellFine = tree.cellFine(depth), cell = cellFine * tree.fineMeters;
        const rim = job.rim = buildRim(hole, tree, depth);
        const cellsX = rim.columnsX - 1, cellsY = rim.columnsY - 1;
        const extent = generator.extent(values);
        // Room for the drawn ground standing off the smoothed ground the feature is measured from.
        const slackM = feature.groundSlackM;
        const zero = Math.ceil((extent.below + slackM) / cell) + 1;
        const levels = zero + 1 + Math.max(HEADROOM, Math.ceil((extent.above + slackM) / cell));
        job.grid = { cellsX, cellsY, levels, zero, cell };

        const blocks = [];
        const per = hole.latticeFine / cellFine;
        for (let y = 0; y < rim.columnsY; y += BLOCK) {
            for (let x = 0; x < rim.columnsX; x += BLOCK) {
                // Skip blocks with no insert cell (trimmed patches).
                if (countCells(hole, Math.floor((x - 1) / per), Math.floor((y - 1) / per), Math.floor((x + BLOCK - 1) / per), Math.floor((y + BLOCK - 1) / per)) > 0) blocks.push([x, y]);
            }
        }
        job.blocks = blocks;

        // First guess at the mesh's size: the plan area plus walls; a build that overflows is repeated.
        const wallCells = 2 * Math.max(cellsX, cellsY) * zero * 2;
        job.estimate = Math.ceil((cellsX * cellsY + wallCells) * 1.25) + rim.rimCount + 4096;

        job.columnInfo = this._buffer(job, 'column info', rim.info, U.STORAGE);
        job.columns = this._buffer(job, 'columns', rim.info.length * 4, U.STORAGE);
        const featureData = new Float32Array(feature.packed.table.length + feature.ground.data.length);
        featureData.set(feature.packed.table, 0);
        featureData.set(feature.ground.data, feature.packed.table.length);
        job.featureData = this._buffer(job, 'feature data', featureData, U.STORAGE);
        const fields = new Float32Array(FEATURE_BYTES / 4);
        generator.uniforms.forEach((name, i) => {
            const value = feature.packed.uniforms[name];
            if (!Number.isFinite(value)) throw new Error(`${generator.id}: uniform ${name} is ${value}`);
            fields[i] = value;
        });
        job.featureUniforms = this._buffer(job, 'feature uniforms', fields, U.UNIFORM);
        job.buildUniforms = this._buffer(job, 'build uniforms', UNIFORM_STEP * blocks.length, U.UNIFORM);

        const { table } = rim, span = tree.span(depth);
        const layers = new Int32Array(table.width * table.height).fill(-1);
        for (const t of tree.touchingAt(hole, depth)) layers[(t.y - table.y0) * table.width + t.x - table.x0] = this.pool.layerOf(t.key);
        job.layers = this._buffer(job, 'tile layers', layers, U.STORAGE);
        const p = new ArrayBuffer(48), i32 = new Int32Array(p), f32 = new Float32Array(p);
        i32.set([hole.originX - table.x0 * span, hole.originY - table.y0 * span, cellFine, span, rim.columnsX, rim.columnsY, table.width, table.height]);
        f32.set([feature.heightScale, feature.frame.heightM, 1, 0], 8);
        job.heightsUniforms = this._buffer(job, 'heights uniforms', new Uint8Array(p), U.UNIFORM);
    }

    _ensureScratch(job, vertexCapacity) {
        const { device, scratch } = this;
        const U = GPUBufferUsage;
        const fieldBytes = BLOCK_SAMPLES * BLOCK_SAMPLES * (job.grid.levels + 1) * 4;
        if (scratch.fieldBytes < fieldBytes) {
            scratch.field?.destroy(); scratch.cells?.destroy();
            scratch.fieldBytes = fieldBytes;
            scratch.field = device.createBuffer({ label: 'lab insert field', size: fieldBytes, usage: U.STORAGE });
            scratch.cells = device.createBuffer({ label: 'lab insert cell vertices', size: 2 * BLOCK_CELLS * BLOCK_CELLS * (job.grid.levels + 1) * 4, usage: U.STORAGE });
        }
        if (scratch.vertexCapacity < vertexCapacity) {
            scratch.vertices?.destroy(); scratch.indices?.destroy();
            scratch.vertexCapacity = vertexCapacity;
            // A closed quad mesh has about two triangles per vertex.
            scratch.indexCapacity = Math.ceil(vertexCapacity * 6.2);
            if (Math.max(vertexCapacity * VERTEX_BYTES, scratch.indexCapacity * 4) > device.limits.maxStorageBufferBindingSize) {
                throw new Error(`insert: ${vertexCapacity} vertices do not fit this device's storage buffers`);
            }
            scratch.vertices = device.createBuffer({ label: 'lab insert vertices (scratch)', size: vertexCapacity * VERTEX_BYTES, usage: U.STORAGE | U.COPY_SRC });
            scratch.indices = device.createBuffer({ label: 'lab insert indices (scratch)', size: scratch.indexCapacity * 4, usage: U.STORAGE | U.COPY_SRC });
        }
    }

    _bind(job, vertexCapacity) {
        this._ensureScratch(job, vertexCapacity);
        const { feature, rim, grid, tree, depth } = job;
        const { scratch, device } = this;
        const { ground, frame, hole } = feature;
        const all = new ArrayBuffer(UNIFORM_STEP * job.blocks.length);
        job.blocks.forEach(([x, y], n) => {
            const i32 = new Int32Array(all, n * UNIFORM_STEP, BUILD_BYTES / 4), f32 = new Float32Array(all, n * UNIFORM_STEP, BUILD_BYTES / 4);
            i32.set([x, y, grid.cellsX, grid.cellsY, grid.levels, grid.zero], 0);
            f32.set([tree.cellFine(depth), grid.cell], 6);
            i32.set([scratch.vertexCapacity, scratch.indexCapacity, feature.packed.table.length, 0, ground.width, ground.height], 8);
            f32.set([ground.step, frame.heightM, ground.x, ground.y, frame.x - hole.originX, frame.y - hole.originY], 14);
            f32.set(packFrame(frame), 20);
        });
        device.queue.writeBuffer(job.buildUniforms, 0, all);
        device.queue.writeBuffer(this.counters, 0, new Uint32Array([rim.rimCount, 0, 0, 0]));
        const entry = (binding, buffer, size) => ({ binding, resource: { buffer, ...(size ? { size } : {}) } });
        job.group = device.createBindGroup({
            layout: job.program.layout,
            entries: [entry(0, job.buildUniforms, BUILD_BYTES), entry(1, job.featureUniforms), entry(2, job.featureData), entry(3, job.columns), entry(4, job.columnInfo),
                entry(5, scratch.field), entry(6, scratch.cells), entry(7, this.counters), entry(8, scratch.vertices), entry(9, scratch.indices)],
        });
    }

    /** Record up to `maxBlocks` blocks of the running build. Call afterSubmit() once the encoder is submitted. */
    pump(encoder, maxBlocks = 16) {
        const job = this.job;
        if (!job || job.reading || !job.program.pipelines) return;
        try {
            if (!job.group) this._bind(job, Math.max(job.estimate, this.scratch.vertexCapacity));
        } catch (error) { this._fail(job, error); return; }
        const pass = encoder.beginComputePass({ label: `lab insert mesh d${job.depth}` });
        if (!job.heightsDone) {
            pass.setPipeline(this.heights);
            pass.setBindGroup(0, this.device.createBindGroup({
                layout: this.heightsLayout,
                entries: [{ binding: 0, resource: { buffer: job.heightsUniforms } }, { binding: 1, resource: this.pool.views.get('height') },
                    { binding: 2, resource: { buffer: job.layers } }, { binding: 3, resource: { buffer: job.columns } }],
            }));
            pass.dispatchWorkgroups(Math.ceil(job.rim.columnsX / 8), Math.ceil(job.rim.columnsY / 8));
            job.heightsDone = true;
        }
        const [sample, find, place, connect] = job.program.pipelines;
        const groups = (n) => Math.ceil(n / 4);
        const { levels } = job.grid;
        for (let n = 0; n < maxBlocks && job.next < job.blocks.length; n++, job.next++) {
            pass.setBindGroup(0, job.group, [job.next * UNIFORM_STEP]);
            pass.setPipeline(sample);
            pass.dispatchWorkgroups(groups(BLOCK_SAMPLES), groups(BLOCK_SAMPLES), groups(levels + 1));
            pass.setPipeline(find);
            pass.dispatchWorkgroups(groups(BLOCK_CELLS), groups(BLOCK_CELLS), groups(levels));
            pass.setPipeline(this.args);
            pass.setBindGroup(0, this.argsGroup);
            pass.dispatchWorkgroups(1);
            pass.setBindGroup(0, job.group, [job.next * UNIFORM_STEP]);
            pass.setPipeline(place);
            pass.dispatchWorkgroupsIndirect(this.dispatchArgs, 0);
            pass.setPipeline(connect);
            pass.dispatchWorkgroups(groups(BLOCK), groups(BLOCK), groups(levels));
        }
        pass.end();
        if (job.next >= job.blocks.length) {
            job.reading = this.device.createBuffer({ label: 'lab insert counters (read)', size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            job.buffers.push(job.reading);
            encoder.copyBufferToBuffer(this.counters, 0, job.reading, 0, 8);
            job.collect = true;
        }
    }

    afterSubmit() {
        const job = this.job;
        if (!job?.collect) return;
        job.collect = false;
        this._collect(job).catch((error) => { if (!job.cancelled) this._fail(job, error); });
    }

    _fail(job, error) {
        for (const b of job.buffers) b.destroy();
        job.buffers = [];
        if (this.job === job) this.job = null;
        job.reject(error);
    }

    async _collect(job) {
        await job.reading.mapAsync(GPUMapMode.READ);
        if (job.cancelled) return;
        const [vertexCount, indexCount] = new Uint32Array(job.reading.getMappedRange().slice(0));
        job.reading.unmap();
        const { scratch, device } = this;
        if (vertexCount > scratch.vertexCapacity || indexCount > scratch.indexCapacity) {
            // Start over with room for what was counted.
            if (++job.attempts > 3) throw new Error(`insert: ${vertexCount} vertices, ${indexCount} indices overflow`);
            this.stats.retries++;
            job.reading = null;
            job.group = null;
            job.next = 0;
            job.estimate = Math.ceil(Math.max(vertexCount, indexCount / 6) * 1.1);
            return;
        }
        const U = GPUBufferUsage;
        const { rim, depth, feature } = job;
        const vertices = device.createBuffer({ label: `lab insert vertices d${depth}`, size: Math.max(VERTEX_BYTES, vertexCount * VERTEX_BYTES), usage: U.STORAGE | U.COPY_DST | U.COPY_SRC });
        const indices = device.createBuffer({ label: `lab insert indices d${depth}`, size: Math.max(12, indexCount * 4), usage: U.INDEX | U.STORAGE | U.COPY_DST | U.COPY_SRC });
        const encoder = device.createCommandEncoder({ label: 'lab insert copy' });
        const from = rim.rimCount * VERTEX_BYTES;
        encoder.copyBufferToBuffer(scratch.vertices, from, vertices, from, (vertexCount - rim.rimCount) * VERTEX_BYTES);
        encoder.copyBufferToBuffer(scratch.indices, 0, indices, 0, indexCount * 4);
        device.queue.submit([encoder.finish()]);
        device.queue.writeBuffer(vertices, 0, rimVertices(rim, job.tree.cellFine(depth)));
        this.stats.builds++;
        const { hole } = feature, span = job.tree.span(depth);
        this._finish(job, {
            depth, vertices, indices, vertexCount, indexCount, rimCount: rim.rimCount, table: rim.table,
            originX: hole.originX - rim.table.x0 * span, originY: hole.originY - rim.table.y0 * span, spanFine: span,
            bytes: vertices.size + indices.size, grid: job.grid, blocks: job.blocks.length, buildMs: performance.now() - job.startedAt,
            destroy() { vertices.destroy(); indices.destroy(); },
        });
    }

    get scratchBytes() {
        const s = this.scratch;
        return (s.vertices?.size ?? 0) + (s.indices?.size ?? 0) + (s.field?.size ?? 0) + (s.cells?.size ?? 0);
    }
}

/** Rim vertices as InsertVertex records. */
function rimVertices(rim, cellFine) {
    const out = new ArrayBuffer(Math.max(1, rim.rimCount) * VERTEX_BYTES), u = new Uint32Array(out), f = new Float32Array(out);
    for (let i = 0; i < rim.rimCount; i++) {
        const o = i * VERTEX_BYTES / 4;
        u[o] = rim.rim[i * 4];
        u[o + 1] = rim.rim[i * 4 + 1];
        f[o + 4] = rim.rim[i * 4 + 2] * cellFine;
        f[o + 5] = rim.rim[i * 4 + 3] * cellFine;
        u[o + 7] = (VERTEX_IS_RIM | 0xff) >>> 0;        // wholly original ground
    }
    return out;
}
