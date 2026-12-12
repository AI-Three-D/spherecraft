// Timestamp every compute and render pass on one device, without touching
// the code that records them.
//
// The terrain generator records its own passes deep inside TileGenerator, so
// instead of threading a timer through it the profiler wraps the WebGPU entry
// points: beginComputePass/beginRenderPass get timestampWrites, finish()
// remembers which passes a command buffer holds, and queue.submit appends a
// command buffer that resolves their queries, then reads them back.
//
// Each sample is one pass's GPU duration (end - begin of that pass), which is
// comparable on every backend. Passes are named by their label, else by
// their first pipeline's label, else by their encoder's label.
//
// Chrome quantizes timestamps to 100 µs unless WebGPU developer features are
// on (chrome://flags/#enable-webgpu-developer-features); `quantized` reports
// whether the samples look quantized.

const QUERY_PAIRS = 2048;              // 4096 queries: the WebGPU maximum per set
const WINDOW_MS = 5000;

export class GpuProfiler {
    /**
     * @param {GPUDevice} device
     * @param {object} [o]
     * @param {(name: string) => string} [o.category]  groups pass names ('generation', 'lab', ...)
     */
    constructor(device, { category = defaultCategory } = {}) {
        this.device = device;
        this.supported = device.features.has('timestamp-query');
        this.enabled = this.supported;
        this.category = category;
        this.samples = [];             // { name, category, ms, at, scope }
        this.invalid = 0;              // passes with no usable timestamps
        this.onSample = null;          // (name, ms) for every pass, in order; ms is NaN where it could not be timed
        this.scope = null;             // tag applied to passes submitted while set
        this._cursor = 0;
        this._inFlight = 0;            // query pairs recorded but not yet read back (diagnostic)
        this._pending = new Set();
        this._readbacks = [];
        this._encoderPasses = new WeakMap();
        this._bufferPasses = new WeakMap();
        this._passRecords = new WeakMap();
        this._resetAt = performance.now();
        if (!this.supported) return;
        this.querySet = device.createQuerySet({ label: 'lab profiler', type: 'timestamp', count: QUERY_PAIRS * 2 });
        this._install();
    }

    // ── Instrumentation ────────────────────────────────────────────────

    _install() {
        const profiler = this;
        const device = this.device;
        const encoderProto = Object.getPrototypeOf(device.createCommandEncoder());
        const computeProto = GPUComputePassEncoder.prototype;
        const renderProto = GPURenderPassEncoder.prototype;
        const original = {
            beginComputePass: encoderProto.beginComputePass,
            beginRenderPass: encoderProto.beginRenderPass,
            finish: encoderProto.finish,
            computeSetPipeline: computeProto.setPipeline,
            renderSetPipeline: renderProto.setPipeline,
            submit: device.queue.submit,
        };
        this._original = original;
        const wrapBegin = (kind, begin) => function (descriptor = {}) {
            if (!profiler.enabled || descriptor.timestampWrites) return begin.call(this, descriptor);
            const pair = profiler._allocate();
            const pass = begin.call(this, {
                ...descriptor,
                timestampWrites: { querySet: profiler.querySet, beginningOfPassWriteIndex: pair * 2, endOfPassWriteIndex: pair * 2 + 1 },
            });
            const record = { pair, kind, name: descriptor.label || '', encoder: this.label || '' };
            let list = profiler._encoderPasses.get(this);
            if (!list) profiler._encoderPasses.set(this, (list = []));
            list.push(record);
            profiler._passRecords.set(pass, record);
            return pass;
        };
        encoderProto.beginComputePass = wrapBegin('compute', original.beginComputePass);
        encoderProto.beginRenderPass = wrapBegin('render', original.beginRenderPass);
        encoderProto.finish = function (descriptor) {
            const buffer = original.finish.call(this, descriptor);
            const list = profiler._encoderPasses.get(this);
            if (list) profiler._bufferPasses.set(buffer, list);
            return buffer;
        };
        const wrapSetPipeline = (setPipeline) => function (pipeline) {
            const record = profiler._passRecords.get(this);
            if (record && !record.name && pipeline?.label) record.name = pipeline.label;
            return setPipeline.call(this, pipeline);
        };
        computeProto.setPipeline = wrapSetPipeline(original.computeSetPipeline);
        renderProto.setPipeline = wrapSetPipeline(original.renderSetPipeline);
        device.queue.submit = function (buffers) {
            const records = [];
            for (const b of buffers) {
                const list = profiler._bufferPasses.get(b);
                if (list) records.push(...list);
            }
            if (!records.length) return original.submit.call(this, buffers);
            const readback = profiler._encodeResolve(records);
            original.submit.call(this, [...buffers, readback.commands]);
            profiler._collect(readback, records, profiler.scope);
        };
    }

    /** Undo the instrumentation (the page keeps working untimed). */
    uninstall() {
        if (!this._original) return;
        const o = this._original;
        const encoderProto = Object.getPrototypeOf(this.device.createCommandEncoder());
        encoderProto.beginComputePass = o.beginComputePass;
        encoderProto.beginRenderPass = o.beginRenderPass;
        encoderProto.finish = o.finish;
        GPUComputePassEncoder.prototype.setPipeline = o.computeSetPipeline;
        GPURenderPassEncoder.prototype.setPipeline = o.renderSetPipeline;
        this.device.queue.submit = o.submit;
        this._original = null;
    }

    // A ring: a pair is reused after QUERY_PAIRS more passes, long after its
    // submit has resolved it (the generator records tens of passes per tile).
    _allocate() {
        const pair = this._cursor;
        this._cursor = (this._cursor + 1) % QUERY_PAIRS;
        this._inFlight++;
        return pair;
    }

    // Resolve each run of consecutive pairs to a 256-byte-aligned spot, then copy to a mappable buffer.
    _encodeResolve(records) {
        const pairs = [...new Set(records.map(r => r.pair))].sort((a, b) => a - b);
        const runs = [];
        for (const p of pairs) {
            const last = runs[runs.length - 1];
            if (last && last.first + last.count === p) last.count++;
            else runs.push({ first: p, count: 1 });
        }
        let size = 0;
        for (const run of runs) { run.offset = size; size += Math.ceil(run.count * 16 / 256) * 256; }
        const { resolve, read } = this._buffers(size);
        const encoder = this.device.createCommandEncoder({ label: 'lab profiler resolve' });
        for (const run of runs) encoder.resolveQuerySet(this.querySet, run.first * 2, run.count * 2, resolve, run.offset);
        encoder.copyBufferToBuffer(resolve, 0, read, 0, size);
        const offsetOf = new Map();
        for (const run of runs) for (let i = 0; i < run.count; i++) offsetOf.set(run.first + i, run.offset + i * 16);
        return { commands: encoder.finish(), resolve, read, size, offsetOf };
    }

    _buffers(size) {
        const i = this._readbacks.findIndex(b => b.size >= size);
        if (i >= 0) return this._readbacks.splice(i, 1)[0];
        const bytes = Math.max(4096, 2 ** Math.ceil(Math.log2(size)));
        return {
            size: bytes,
            resolve: this.device.createBuffer({ label: 'lab profiler resolve', size: bytes, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
            read: this.device.createBuffer({ label: 'lab profiler read', size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
        };
    }

    _collect(readback, records, scope) {
        const pairs = new Set(records.map(r => r.pair)).size;
        const promise = readback.read.mapAsync(GPUMapMode.READ, 0, readback.size).then(() => {
            const data = new BigInt64Array(readback.read.getMappedRange(0, readback.size));
            const now = performance.now();
            for (const r of records) {
                const at = readback.offsetOf.get(r.pair) / 8;
                const begin = data[at], end = data[at + 1];
                const name = r.name || (r.encoder ? `${r.encoder} (unlabeled ${r.kind})` : `unlabeled ${r.kind}`);
                const timed = end > begin && begin !== 0n;
                this.onSample?.(name, timed ? Number(end - begin) / 1e6 : NaN);
                if (!timed) { this.invalid++; continue; }
                this.samples.push({ name, category: this.category(name), ms: Number(end - begin) / 1e6, at: now, scope });
            }
            readback.read.unmap();
        }).catch(() => { this.invalid += records.length; }).finally(() => {
            this._inFlight -= pairs;
            this._pending.delete(promise);
            this._readbacks.push(readback);
            this._trim();
        });
        this._pending.add(promise);
    }

    _trim() {
        // Keep the live window plus anything tagged with a scope (benchmarks read those).
        const cutoff = performance.now() - WINDOW_MS * 4;
        if (this.samples.length > 20000) this.samples = this.samples.filter(s => s.at >= cutoff || s.scope);
    }

    // ── Queries ────────────────────────────────────────────────────────

    /** Wait until every submitted pass has been read back. */
    async flush() {
        await this.device.queue.onSubmittedWorkDone();
        while (this._pending.size) await Promise.all([...this._pending]);
    }

    reset() {
        this.samples = [];
        this.invalid = 0;
        this._resetAt = performance.now();
    }

    /**
     * Per-name statistics. `windowMs` limits to recent samples (default 5 s);
     * pass windowMs: Infinity for everything since reset, or `scope` for one benchmark scope.
     */
    stats({ windowMs = WINDOW_MS, scope = undefined, category = undefined } = {}) {
        const now = performance.now();
        const since = Math.max(this._resetAt, now - windowMs);
        const span = Math.max(1, now - since);
        const groups = new Map();
        for (const s of this.samples) {
            if (scope !== undefined ? s.scope !== scope : s.at < since) continue;
            if (category && s.category !== category) continue;
            let g = groups.get(s.name);
            if (!g) groups.set(s.name, (g = { name: s.name, category: s.category, values: [] }));
            g.values.push(s.ms);
        }
        return [...groups.values()].map(g => {
            const v = g.values.sort((a, b) => a - b);
            const total = v.reduce((a, b) => a + b, 0);
            return {
                name: g.name, category: g.category, count: v.length,
                avgMs: total / v.length, p50Ms: pick(v, 0.5), p95Ms: pick(v, 0.95), maxMs: v[v.length - 1],
                totalMs: total, msPerSecond: scope !== undefined ? undefined : total / span * 1000,
            };
        }).sort((a, b) => b.totalMs - a.totalMs);
    }

    /** GPU milliseconds per category over the recent window, per second of wall time. */
    rates(windowMs = 1000) {
        const now = performance.now();
        const since = Math.max(this._resetAt, now - windowMs);
        const span = Math.max(1, now - since);
        const out = {};
        for (const s of this.samples) {
            if (s.at < since) continue;
            out[s.category] = (out[s.category] ?? 0) + s.ms;
        }
        for (const k of Object.keys(out)) out[k] = out[k] / span * 1000;
        return out;
    }

    /** True when every recent duration is a multiple of 0.1 ms (Chrome's default quantization). */
    get quantized() {
        const recent = this.samples.slice(-200);
        if (recent.length < 20) return false;
        return recent.every(s => Math.abs(s.ms * 10 - Math.round(s.ms * 10)) < 1e-6);
    }
}

function pick(sorted, q) {
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function defaultCategory(name) {
    if (name.startsWith('lab draw')) return 'draw';
    if (name.startsWith('lab ')) return 'lab';
    return 'generation';
}
