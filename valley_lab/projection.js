import { compile, upload } from '../neural_terrain_lab/gpu.js';
import { INPUT_FLOATS } from './guide.js';

const BIN_METRES = 256;
const ENTRY_FLOATS = 12;
export function reachIndex(flow) {
    const start = performance.now();
    const side = Math.ceil(flow.offsetM * 2 / BIN_METRES) + 1;
    const bins = Array.from({ length: side ** 2 }, () => []);
    const geometry = new Float32Array(Math.max(1, flow.paths.length) * ENTRY_FLOATS);
    for (const [i, p] of flow.paths.entries()) {
        const r = Math.min(1350, 300 + 220 * Math.sqrt(p.q));
        const sigma = 42 + 8 * Math.sqrt(p.q);
        geometry.set([p.ax, p.ay, p.bx, p.by, p.q, p.startBed, p.endBed, p.slope,
            p.fan, r * r, sigma * sigma, Math.hypot(p.bx - p.ax, p.by - p.ay)], i * ENTRY_FLOATS);
        const x0 = Math.max(0, Math.floor((Math.min(p.ax, p.bx) - r) / BIN_METRES));
        const y0 = Math.max(0, Math.floor((Math.min(p.ay, p.by) - r) / BIN_METRES));
        const x1 = Math.min(side - 1, Math.floor((Math.max(p.ax, p.bx) + r) / BIN_METRES));
        const y1 = Math.min(side - 1, Math.floor((Math.max(p.ay, p.by) + r) / BIN_METRES));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) bins[y * side + x].push(i);
        }
    }
    const offsets = new Uint32Array(bins.length + 1);
    for (let i = 0; i < bins.length; i++) offsets[i + 1] = offsets[i] + bins[i].length;
    const members = new Uint32Array(Math.max(1, offsets.at(-1)));
    for (let i = 0; i < bins.length; i++) members.set(bins[i], offsets[i]);
    return { side, geometry, offsets, members, prepareMs: performance.now() - start,
        bytes: geometry.byteLength + offsets.byteLength + members.byteLength };
}

export const projectWGSL = /* wgsl */ `
struct Params { grid: vec4u, metres: vec4f }
struct Sample { surface: vec4f, geology: vec4f, reach: vec4f, climate: vec4f }
struct Segment { bounds: vec4f, reach: vec4f, weight: vec4f }
@group(0) @binding(0) var<uniform> u: Params;
@group(0) @binding(1) var<storage, read> source: array<Sample>;
@group(0) @binding(2) var<storage, read> segments: array<Segment>;
@group(0) @binding(3) var<storage, read> offsets: array<u32>;
@group(0) @binding(4) var<storage, read> members: array<u32>;
@group(0) @binding(5) var<storage, read_write> result: array<Sample>;

@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= u.grid.xx)) { return; }
    let i = id.y * u.grid.x + id.x;
    var a = source[i];
    if (a.surface.z > -1.0e9) { result[i] = a; return; }
    let p = vec2f(id.xy + u.grid.zw) * u.metres.x + u.metres.y;
    let bin = clamp(vec2i(floor(p / u.metres.z)), vec2i(0), vec2i(i32(u.grid.y) - 1));
    let k = u32(bin.y) * u.grid.y + u32(bin.x);
    var closest = 9999.0;
    var data = vec4f(0.0);
    var total = 0.0;
    for (var j = offsets[k]; j < offsets[k + 1u]; j++) {
        let s = segments[members[j]];
        let v = s.bounds.zw - s.bounds.xy;
        let away = p - s.bounds.xy;
        let progress = clamp(dot(away, v) / dot(v,v), 0.0, 1.0);
        let delta = away - progress * v;
        let d2 = dot(delta, delta);
        if (d2 > s.weight.y) { continue; }
        closest = min(closest, sqrt(d2));
        let q = d2 / s.weight.z;
        let weight = (1.0 - smoothstep(0.0, 1.0, d2 / s.weight.y)) * s.weight.w / (1.0 + q * q);
        data += weight * vec4f(mix(s.reach.y, s.reach.z, progress), s.reach.w, s.reach.x, s.weight.x);
        total += weight;
    }
    if (total > 0.0) {
        a.reach = vec4f(a.reach.x, closest, data.xy / total);
        a.climate.x = data.z / total;
        a.climate.w = data.w / total;
    }
    result[i] = a;
}
`;

export async function createReachProjector(device) {
    const pipeline = await compile(device, projectWGSL, 'main', 'Project regional river reaches');
    return function prepare(index) {
        const stored = [index.geometry, index.offsets, index.members].map(data => upload(device, data, GPUBufferUsage.STORAGE));
        return {
            destroy() { stored.forEach(b => b.destroy()); },
            async project(input, repeats = 1) {
                const start = performance.now();
                const settings = new ArrayBuffer(32);
                new Uint32Array(settings, 0, 4).set([input.size, index.side, input.x ?? 0, input.y ?? 0]);
                new Float32Array(settings, 16).set([input.spacing, input.originM, BIN_METRES]);
                const uniform = upload(device, new Uint8Array(settings), GPUBufferUsage.UNIFORM);
                const source = upload(device, input.values, GPUBufferUsage.STORAGE);
                const buffer = device.createBuffer({
                    size: input.size ** 2 * INPUT_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
                });
                const timed = device.features.has('timestamp-query');
                const query = timed ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null;
                const stamp = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
                const read = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null;
                try {
                    const bind = device.createBindGroup({
                        layout: pipeline.getBindGroupLayout(0), entries: [uniform, source, ...stored, buffer].map((b, binding) => (
                            { binding, resource: { buffer: b } }
                        )),
                    });
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass(timed ? { timestampWrites: {
                        querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1,
                    } } : {});
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, bind);
                    const n = Math.ceil(input.size / 8);
                    for (let i = 0; i < repeats; i++) pass.dispatchWorkgroups(n, n);
                    pass.end();
                    if (timed) {
                        encoder.resolveQuerySet(query, 0, 2, stamp, 0);
                        encoder.copyBufferToBuffer(stamp, 0, read, 0, 16);
                    }
                    device.queue.submit([encoder.finish()]);
                    if (timed) await read.mapAsync(GPUMapMode.READ);
                    else await device.queue.onSubmittedWorkDone();
                    const marks = read && new BigUint64Array(read.getMappedRange());
                    return {
                        ...input, buffer, gpuMs: marks ? Number(marks[1] - marks[0]) / 1e6 / repeats : null,
                        wallMs: performance.now() - start, destroy() { buffer.destroy(); },
                    };
                } catch (error) {
                    buffer.destroy();
                    throw error;
                } finally {
                    for (const b of [uniform, source, query, stamp, read]) b?.destroy();
                }
            },
        };
    };
}
