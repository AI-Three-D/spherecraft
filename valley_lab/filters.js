import { upload } from '../neural_terrain_lab/gpu.js';
import { INPUT_FLOATS } from './guide.js';
import { PRESETS } from './presets.js';
import { valleyFiltersWGSL } from './filters.wgsl.js';

const LEVEL_DEPTH = 3;
const WORKGROUP = 8;
const NAMES = ['initialise', 'profile', 'route', 'erode', 'droplets', 'applyDroplets', 'finest', 'softenResidual', 'finishValley'];

export function filterPlan({ method, spacing, years = 96000, steps = 12, depth = 3, finest = 0,
    dropletSteps = 14, polish = 2, knobs = PRESETS.mapped }) {
    const events = [{ kind: 'initialise', stage: 0 }];
    let halo = 0;
    const grid = method === 'single' || method === 'split' || method === 'hybrid';
    const profiles = method === 'profile' || method === 'hybrid' || method === 'screened';
    if (profiles) {
        for (let stage = 0; stage < Math.min(LEVEL_DEPTH, depth); stage++) events.push({ kind: 'profile', stage });
    }
    if (grid) {
        const duration = years * (method === 'hybrid' ? 0.36 : 1);
        // The positive central-weight bound for the nine-point stencil is
        // 3/10. A lower target leaves room for float rounding.
        const stableYears = 0.24 * spacing ** 2 / Math.max(1e-8, 0.0012 * knobs.creep);
        const n = Math.max(steps, Math.ceil(duration / stableYears));
        for (let i = 0; i < n; i++) {
            const params = { years: duration / n, strength: method === 'hybrid' ? 0.70 : 1, stage: i };
            events.push({ kind: 'route', ...params }, { kind: 'erode', ...params });
        }
        halo += 2 * n;
    }
    if (method === 'droplets') {
        const duration = years * 0.62;
        const stableYears = 0.22 * spacing ** 2 / Math.max(1e-8, 0.00065 * knobs.creep);
        const n = Math.max(steps, Math.ceil(duration / stableYears));
        for (let i = 0; i < n; i++) {
            const params = { years: duration / n, stage: i };
            events.push({ kind: 'droplets', ...params }, { kind: 'applyDroplets', ...params });
        }
        halo += n * (2 * Math.ceil(dropletSteps * 0.78) + 4);
    }
    if (profiles) {
        for (let i = 0; i < polish; i++) events.push({ kind: 'softenResidual', stage: 0 });
        halo += polish;
    }
    if (finest > 0) {
        events.push({ kind: 'finest', stage: 0 });
        halo += Math.max(1, Math.round(49 / spacing));
    }
    events.push({ kind: 'finishValley', stage: 0 });
    return { events, halo, dropletSteps, finest };
}

export async function createValleyFilters(device) {
    const layout = device.createBindGroupLayout({
        entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 } },
            ...['read-only-storage', 'read-only-storage', 'storage', 'storage', 'storage'].map((type, i) => ({
                binding: i + 1, visibility: GPUShaderStage.COMPUTE, buffer: { type },
            })),
        ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const module = device.createShaderModule({ label: 'Valley filters', code: valleyFiltersWGSL });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(message => message.type === 'error');
    if (errors.length) throw new Error(errors.map(e => `Valley filters ${e.lineNum} ${e.message}`).join('\n'));
    const pipelines = Object.fromEntries(await Promise.all(NAMES.map(async name => [
        name, await device.createComputePipelineAsync({ layout: pipelineLayout, compute: { module, entryPoint: name }, label: name }),
    ])));
    return async function solve(input, { method = 'hybrid', years, steps, depth, dropletSteps, finest, seaLevel, polish,
        knobs = PRESETS.mapped, repeats = 1 } = {}) {
        const start = performance.now();
        const count = input.size ** 2;
        if (input.values.length !== count * INPUT_FLOATS) throw new Error('Incomplete valley tile.');
        if (method === 'raw' || method === 'runev') {
            const heights = Float32Array.from({ length: count }, (_, i) => input.values[i * INPUT_FLOATS + Number(method === 'runev')]);
            return { heights, halo: 0, gpuMs: 0, passes: 0, wallMs: performance.now() - start };
        }
        const plan = filterPlan({ method, spacing: input.spacing, years, steps, depth, dropletSteps, finest, polish, knobs });
        const align = device.limits.minUniformBufferOffsetAlignment;
        const stride = Math.ceil(80 / align) * align;
        const settings = new ArrayBuffer(plan.events.length * stride);
        const x = input.x ?? 0, y = input.y ?? 0;
        for (const [i, event] of plan.events.entries()) {
            const at = i * stride;
            const mode = method === 'screened' ? 2 : Number(method !== 'single');
            new Uint32Array(settings, at, 4).set([input.size, mode, event.stage, plan.dropletSteps]);
            new Int32Array(settings, at + 16, 4).set([x, y, event.stage, 0]);
            new Float32Array(settings, at + 32, 12).set([
                input.spacing, event.years ?? 0, seaLevel, event.strength ?? 1,
                knobs.incision, knobs.creep, knobs.walls, knobs.sediment,
                knobs.floor, knobs.terraces, knobs.uplift, plan.finest,
            ]);
        }
        const source = input.buffer ?? upload(device, input.values, GPUBufferUsage.STORAGE);
        const uniforms = upload(device, new Uint8Array(settings), GPUBufferUsage.UNIFORM);
        const storage = (size, copy = false) => device.createBuffer({
            size, usage: GPUBufferUsage.STORAGE | (copy ? GPUBufferUsage.COPY_SRC : 0),
        });
        const first = storage(count * 16, true), second = storage(count * 16, true);
        const directions = storage(count * 48), sediment = storage(count * 4);
        const readback = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const timed = device.features.has('timestamp-query');
        const query = timed ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null;
        const stamp = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
        const readTime = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null;
        try {
            const bind = (src, dst) => device.createBindGroup({
                layout, entries: [uniforms, source, src, dst, directions, sediment].map((buffer, binding) => (
                    { binding, resource: binding === 0 ? { buffer, size: 80 } : { buffer } }
                )),
            });
            const groups = [bind(first, second), bind(second, first)];
            const side = Math.ceil(input.size / WORKGROUP);
            const run = pass => {
                let ping = 0;
                for (const [i, { kind }] of plan.events.entries()) {
                    pass.setPipeline(pipelines[kind]);
                    pass.setBindGroup(0, groups[ping], [i * stride]);
                    pass.dispatchWorkgroups(side, side);
                    if (kind !== 'route' && kind !== 'droplets') ping = 1 - ping;
                }
                return ping ? second : first;
            };
            const encoder = device.createCommandEncoder();
            if (repeats > 1) {
                const warm = encoder.beginComputePass();
                run(warm);
                warm.end();
            }
            const pass = encoder.beginComputePass(timed ? {
                timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
            } : {});
            let final;
            for (let r = 0; r < repeats; r++) final = run(pass);
            pass.end();
            encoder.copyBufferToBuffer(final, 0, readback, 0, readback.size);
            if (timed) {
                encoder.resolveQuerySet(query, 0, 2, stamp, 0);
                encoder.copyBufferToBuffer(stamp, 0, readTime, 0, 16);
            }
            const submit = performance.now();
            device.queue.submit([encoder.finish()]);
            await Promise.all([readback.mapAsync(GPUMapMode.READ), readTime?.mapAsync(GPUMapMode.READ)]);
            const view = new Float32Array(readback.getMappedRange());
            const heights = Float32Array.from({ length: count }, (_, i) => view[i * 4]);
            const times = readTime && new BigUint64Array(readTime.getMappedRange());
            const gpuMs = times ? Number(times[1] - times[0]) / 1e6 / repeats : null;
            return {
                heights, halo: plan.halo, gpuMs, passes: plan.events.length,
                uploadAndEncodeMs: submit - start, wallMs: performance.now() - start,
            };
        } finally {
            for (const b of [input.buffer ? null : source, uniforms, first, second, directions, sediment, readback, query, stamp, readTime]) b?.destroy();
        }
    };
}
