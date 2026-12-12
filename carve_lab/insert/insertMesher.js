// Runs the insert mesher (insertMesh.wgsl.js): one build at a time, a few
// cubes per frame, into shared scratch buffers. When all cubes are done, each
// one that holds surface is copied into the segment pool.

import { packFrame } from '../patchFrame.js';
import { buildInsertHeightsWGSL, buildInsertMeshWGSL, INSERT_CONTROL_WGSL, SEGMENT, CUBE_SAMPLES, CUBE_CELLS, VERTEX_BYTES, BUILD_BYTES } from './insertMesh.wgsl.js';
import { buildRim } from './insertRim.js';
import { listCubes } from './insertCubes.js';

const UNIFORM_STEP = 256;
const FEATURE_BYTES = 1024;
/** Vertices a cube can number with 16-bit indices. */
const MAX_CUBE_VERTICES = 65536;

export class InsertMesher {
    constructor(device, { pool, segmentPool, segments = 128 }) {
        Object.assign(this, { device, pool, segmentPool, segments });
        this.programs = new Map();          // generator id -> { layout, pipelines }
        this.job = null;
        this.scratch = { vertexCapacity: 0, indexCapacity: 0, startCapacity: 0 };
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
        this.controlLayout = device.createBindGroupLayout({
            label: 'lab insert control',
            entries: [
                { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 } },
                ...[1, 2, 3].map(binding => ({ binding, visibility: C, buffer: { type: 'storage' } })),
            ],
        });
        const controlModule = device.createShaderModule({ label: 'lab insert control', code: INSERT_CONTROL_WGSL });
        const control = entryPoint => device.createComputePipeline({
            label: `lab insert ${entryPoint}`, layout: device.createPipelineLayout({ bindGroupLayouts: [this.controlLayout] }), compute: { module: controlModule, entryPoint },
        });
        this.beginCube = control('beginCube');
        this.sizePlacing = control('sizePlacing');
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
        program.ready = Promise.all(['sampleField', 'findCells', 'placeVertices', 'placeRim', 'connect'].map(entryPoint => device.createComputePipelineAsync({
            label: `lab insert ${entryPoint} (${generator.id})`, layout: pipelineLayout, compute: { module, entryPoint },
        }))).then((pipelines) => { program.pipelines = pipelines; });
        this.programs.set(generator.id, program);
        return program;
    }

    /**
     * Start meshing `feature` (carvedFeature.js) at `depth`. The tiles around
     * the hole at that depth must be in the pool until the first pump().
     * @returns {Promise<object|null>} the mesh (all its segments), or null when cancelled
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
        const { hole, generator } = feature;
        const U = GPUBufferUsage;
        const cellFine = tree.cellFine(depth), cell = cellFine * tree.fineMeters;
        const rim = job.rim = buildRim(hole, tree, depth);
        const cellsX = rim.columnsX - 1, cellsY = rim.columnsY - 1;
        job.grid = { cellsX, cellsY, cell };
        job.cubes = listCubes(hole, tree, depth, (x0, y0, x1, y1) => feature.heightRange(x0, y0, x1, y1));
        if (!job.cubes.length) throw new Error('insert: the feature has no cubes');

        // First guess at the mesh's size: the plan area plus walls; a build that overflows is repeated.
        const wallCells = 4 * Math.max(cellsX, cellsY) * feature.extent.below / cell;
        job.estimate = Math.ceil((cellsX * cellsY + wallCells) * 1.4) + 2 * rim.rimCount + 8192;

        const info = new Uint32Array(rim.info.length + rim.rim.length / 2);
        info.set(rim.info);
        for (let i = 0; i < rim.rimCount; i++) info.set(rim.rim.subarray(i * 4, i * 4 + 2), rim.info.length + i * 2);
        job.columnInfo = this._buffer(job, 'column info', info, U.STORAGE);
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
        job.buildUniforms = this._buffer(job, 'build uniforms', UNIFORM_STEP * job.cubes.length, U.UNIFORM);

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
        if (!scratch.field) {
            scratch.field = device.createBuffer({ label: 'lab insert field', size: CUBE_SAMPLES ** 3 * 4, usage: U.STORAGE });
            scratch.cells = device.createBuffer({ label: 'lab insert cell vertices', size: (2 * CUBE_CELLS ** 3 + CUBE_CELLS ** 2) * 4, usage: U.STORAGE });
        }
        if (scratch.startCapacity < job.cubes.length) {
            scratch.starts?.destroy();
            scratch.startCapacity = Math.max(256, job.cubes.length);
            scratch.starts = device.createBuffer({ label: 'lab insert cube starts', size: scratch.startCapacity * 8, usage: U.STORAGE | U.COPY_SRC });
        }
        if (scratch.vertexCapacity < vertexCapacity) {
            scratch.vertices?.destroy(); scratch.indices?.destroy();
            scratch.vertexCapacity = vertexCapacity;
            // A closed quad mesh has about two triangles per vertex. Indices come six at a time.
            scratch.indexCapacity = Math.ceil(vertexCapacity * 1.1) * 6;
            if (Math.max(vertexCapacity * VERTEX_BYTES, scratch.indexCapacity * 2) > device.limits.maxStorageBufferBindingSize) {
                throw new Error(`insert: ${vertexCapacity} vertices do not fit this device's storage buffers`);
            }
            scratch.vertices = device.createBuffer({ label: 'lab insert vertices (scratch)', size: vertexCapacity * VERTEX_BYTES, usage: U.STORAGE | U.COPY_SRC });
            scratch.indices = device.createBuffer({ label: 'lab insert indices (scratch)', size: scratch.indexCapacity * 2, usage: U.STORAGE | U.COPY_SRC });
        }
    }

    _bind(job, vertexCapacity) {
        this._ensureScratch(job, vertexCapacity);
        const { feature, rim, grid, tree, depth } = job;
        const { scratch, device } = this;
        const { ground, frame, hole } = feature;
        const all = new ArrayBuffer(UNIFORM_STEP * job.cubes.length);
        job.cubes.forEach((c, n) => {
            const i32 = new Int32Array(all, n * UNIFORM_STEP, BUILD_BYTES / 4), f32 = new Float32Array(all, n * UNIFORM_STEP, BUILD_BYTES / 4);
            i32.set([c.cornerX, c.cornerY, c.z * SEGMENT], 0);
            f32[3] = frame.heightM;
            i32.set([grid.cellsX, grid.cellsY, n, rim.info.length], 4);
            f32.set([tree.cellFine(depth), grid.cell], 8);
            i32.set([scratch.vertexCapacity, scratch.indexCapacity, feature.packed.table.length, ground.width, ground.height], 10);
            f32.set([ground.step, ground.x, ground.y, frame.x - hole.originX, frame.y - hole.originY], 15);
            f32.set(packFrame(frame), 20);
        });
        device.queue.writeBuffer(job.buildUniforms, 0, all);
        device.queue.writeBuffer(this.counters, 0, new Uint32Array(4));
        const entry = (binding, buffer, size) => ({ binding, resource: { buffer, ...(size ? { size } : {}) } });
        job.group = device.createBindGroup({
            layout: job.program.layout,
            entries: [entry(0, job.buildUniforms, BUILD_BYTES), entry(1, job.featureUniforms), entry(2, job.featureData), entry(3, job.columns), entry(4, job.columnInfo),
                entry(5, scratch.field), entry(6, scratch.cells), entry(7, this.counters), entry(8, scratch.vertices), entry(9, scratch.indices)],
        });
        job.controlGroup = device.createBindGroup({
            layout: this.controlLayout,
            entries: [entry(0, job.buildUniforms, 32), entry(1, this.counters), entry(2, this.dispatchArgs), entry(3, scratch.starts)],
        });
    }

    /** Record up to `maxCubes` cubes of the running build. Call afterSubmit() once the encoder is submitted. */
    pump(encoder, maxCubes = 8) {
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
        const [sample, find, place, placeRim, connect] = job.program.pipelines;
        const groups = (n) => Math.ceil(n / 4);
        const cubeOf = (pipeline, size) => { pass.setPipeline(pipeline); pass.dispatchWorkgroups(groups(size), groups(size), groups(size)); };
        for (let n = 0; n < maxCubes && job.next < job.cubes.length; n++, job.next++) {
            const offset = [job.next * UNIFORM_STEP];
            pass.setBindGroup(0, job.controlGroup, offset);
            pass.setPipeline(this.beginCube);
            pass.dispatchWorkgroups(1);
            pass.setBindGroup(0, job.group, offset);
            cubeOf(sample, CUBE_SAMPLES);
            cubeOf(find, CUBE_CELLS);
            pass.setBindGroup(0, job.controlGroup, offset);
            pass.setPipeline(this.sizePlacing);
            pass.dispatchWorkgroups(1);
            pass.setBindGroup(0, job.group, offset);
            pass.setPipeline(place);
            pass.dispatchWorkgroupsIndirect(this.dispatchArgs, 0);
            pass.setPipeline(placeRim);
            pass.dispatchWorkgroups(Math.ceil(CUBE_CELLS / 8), Math.ceil(CUBE_CELLS / 8));
            cubeOf(connect, SEGMENT);
        }
        pass.end();
        if (job.next >= job.cubes.length) {
            job.reading = this.device.createBuffer({ label: 'lab insert counters (read)', size: 8 * (job.cubes.length + 1), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            job.buffers.push(job.reading);
            encoder.copyBufferToBuffer(this.counters, 0, job.reading, 8 * job.cubes.length, 8);
            encoder.copyBufferToBuffer(this.scratch.starts, 0, job.reading, 0, 8 * job.cubes.length);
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
        const starts = new Uint32Array(job.reading.getMappedRange().slice(0));       // per cube, then the totals
        const [vertexCount, indexCount] = starts.subarray(job.cubes.length * 2);
        job.reading.unmap();
        const { scratch, device, segmentPool } = this;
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
        const { rim, depth, feature, tree } = job;
        const cellFine = tree.cellFine(depth), segments = [], copies = [];
        try {
            job.cubes.forEach((c, n) => {
                const [firstVertex, firstIndex, endVertex, endIndex] = starts.subarray(n * 2, n * 2 + 4);
                if (endIndex === firstIndex) return;        // no surface in this cube
                if (endVertex - firstVertex > MAX_CUBE_VERTICES) throw new Error(`insert: a cube has ${endVertex - firstVertex} vertices`);
                const segment = segmentPool.add({
                    x: c.x, y: c.y, z: c.z, vertexCount: endVertex - firstVertex, indexCount: endIndex - firstIndex,
                    originX: c.cornerX * cellFine, originY: c.cornerY * cellFine, level: c.z * SEGMENT,
                });
                segments.push(segment);
                copies.push([firstVertex, firstIndex]);
            });
        } catch (error) {
            for (const g of segments) segmentPool.remove(g);
            throw error;
        }
        const encoder = device.createCommandEncoder({ label: 'lab insert copy' });
        segments.forEach((g, n) => {
            encoder.copyBufferToBuffer(scratch.vertices, copies[n][0] * VERTEX_BYTES, segmentPool.vertices, g.firstVertex * VERTEX_BYTES, g.vertexCount * VERTEX_BYTES);
            encoder.copyBufferToBuffer(scratch.indices, copies[n][1] * 2, segmentPool.indices, g.firstIndex * 2, g.indexCount * 2);
        });
        device.queue.submit([encoder.finish()]);
        this.stats.builds++;
        const { hole } = feature, span = tree.span(depth);
        const sum = (key) => segments.reduce((a, g) => a + g[key], 0);
        this._finish(job, {
            depth, segments, vertexCount: sum('vertexCount'), indexCount: sum('indexCount'), bytes: sum('bytes'), table: rim.table,
            originX: hole.originX - rim.table.x0 * span, originY: hole.originY - rim.table.y0 * span, spanFine: span,
            grid: job.grid, cubes: job.cubes.length, buildMs: performance.now() - job.startedAt,
            destroy() { for (const g of segments.splice(0)) segmentPool.remove(g); },
        });
    }

    get scratchBytes() {
        const s = this.scratch;
        return (s.vertices?.size ?? 0) + (s.indices?.size ?? 0) + (s.field?.size ?? 0) + (s.cells?.size ?? 0);
    }
}
