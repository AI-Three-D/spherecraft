// Measure the optional height shader in isolation and verify shared atlas borders.
import process from 'node:process';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';

const atlas = new URL('../../valley_lab/gallery/cascade/', import.meta.url);
const info = JSON.parse(await readFile(new URL('cuts.json', atlas), 'utf8'));
const compressed = await readFile(new URL('cuts.bin.gz', atlas));
const bytes = gunzipSync(compressed);
const samples = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
const edges = new Map();
let compared = 0, maxError = 0;
const { span } = info;
for (let face = 0; face < 6; face++) for (let i = 0; i < span; i++) {
    for (const [x, y] of [[i, 0], [i, span - 1], [0, i], [span - 1, i]]) {
        const dir = faceUVToDir(face, x / (span - 1), y / (span - 1));
        const key = dir.map(v => Math.round(v * 1e9)).join(',');
        const index = 2 * (face * span ** 2 + y * span + x);
        const other = edges.get(key);
        if (other === undefined) {
            edges.set(key, index);
            continue;
        }
        compared++;
        maxError = Math.max(maxError, Math.abs(samples[index] - samples[other]) / info.scale,
            Math.abs(samples[index + 1] - samples[other + 1]) / info.scale);
    }
}
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const results = await page.evaluate(async info => {
        const { createTerrainFeatureMountains } = await import('/templates/terrain-shaders/features/featureMountains.wgsl.js');
        const { planetCutPreviewWgsl } = await import('/core/world/terrain-generator/planetCutPreview.wgsl.js');
        const { loadPlanetCutPreview } = await import('/core/world/terrain-generator/planetCutPreview.js');
        const { patchDirections, upload } = await import('/neural_terrain_lab/gpu.js');
        const adapter = await navigator.gpu.requestAdapter();
        const timestamp = adapter.features.has('timestamp-query');
        const device = await adapter.requestDevice({ requiredFeatures: timestamp ? ['timestamp-query'] : [] });
        const atlas = await loadPlanetCutPreview(device, { planetConfig: { radius: info.radius }, seed: info.seed });
        const samples = 128;
        const points = upload(device, patchDirections({ lat: -7.9, lon: 160.46, size: samples, spacing: 16 }, info.radius),
            GPUBufferUsage.STORAGE);
        const output = device.createBuffer({ size: samples ** 2 * 16, usage: GPUBufferUsage.STORAGE });
        const mounts = createTerrainFeatureMountains();
        const conversions = mounts.slice(mounts.indexOf('struct MtnFacePos'), mounts.indexOf('// Solid angle of the face'));
        if (!conversions.includes('fn mtnCubePoint')) throw new Error('Cube conversion shader functions unavailable.');
        const shared = /* wgsl */ `
struct Constants { waterParams: vec4f }
const uniforms = Constants(vec4f(0.0, -0.0125, 0.0, 0.0));
fn maxTerrainHeightM() -> f32 {return 4000.0;}
fn dConst(x: f32) -> vec4f {return vec4f(x, 0.0, 0.0, 0.0);}
fn dMul(a: vec4f, b: vec4f) -> vec4f {return vec4f(a.x*b.x, a.x*b.yzw + b.x*a.yzw);}
fn dClamp(v: vec4f, a: f32, b: f32) -> vec4f {
    if (v.x <= a) {return dConst(a);} if (v.x >= b) {return dConst(b);} return v;
}
fn dQuintic(v: vec4f) -> vec4f {
    let x = v.x; let t = x * x; let p = 1.0 - x;
    return vec4f(x*t*(10.0+x*(-15.0+6.0*x)), 30.0*t*p*p*v.yzw);
}
@group(0) @binding(0) var<storage, read> points: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4f>;
`;
        const repeats = 36;
        const measured = [];
        for (let mode = 0; mode <= 3; mode++) {
            const source = shared + conversions + planetCutPreviewWgsl(mode) + `
@compute @workgroup_size(64)
fn tile(@builtin(global_invocation_id) id: vec3u) {
    let d = points[id.x].xyz;
    let h = vec4f(0.15 + 0.01 * d.z, 0.0, 0.0, 0.01);
    result[id.x] = ${mode ? 'planetCutApply_d(h, d)' : 'h'};
}
`;
            const module = device.createShaderModule({ code: source });
            const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'tile' } });
            const view = mode && device.createBindGroup({ layout: pipeline.getBindGroupLayout(2),
                entries: [{ binding: 6, resource: atlas.texture.createView({ dimension: '2d-array' }) }] });
            const io = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: points } }, { binding: 1, resource: { buffer: output } },
            ] });
            const timings = [];
            for (let trial = 0; trial < 6; trial++) {
                const enc = device.createCommandEncoder();
                const query = timestamp && device.createQuerySet({ type: 'timestamp', count: 2 });
                const resolve = timestamp && device.createBuffer({ size: 16,
                    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
                const read = timestamp && device.createBuffer({ size: 16,
                    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                const pass = enc.beginComputePass(query ? { timestampWrites: { querySet: query,
                    beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {});
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, io);
                if (view) pass.setBindGroup(2, view);
                for (let i = 0; i < repeats; i++) pass.dispatchWorkgroups(samples ** 2 / 64);
                pass.end();
                if (query) {
                    enc.resolveQuerySet(query, 0, 2, resolve, 0);
                    enc.copyBufferToBuffer(resolve, 0, read, 0, 16);
                }
                const start = performance.now();
                device.queue.submit([enc.finish()]);
                await device.queue.onSubmittedWorkDone();
                let ns = (performance.now() - start) * 1e6;
                if (read) {
                    await read.mapAsync(GPUMapMode.READ);
                    const stamps = new BigUint64Array(read.getMappedRange());
                    ns = Number(stamps[1] - stamps[0]);
                    read.destroy();
                    resolve.destroy();
                    query.destroy();
                }
                if (trial) timings.push(ns / 1e6 / repeats);
            }
            measured.push({ mode, msPerTile: timings.sort((a, b) => a - b)[2] });
        }
        return { timestamp, samples, measured };
    }, info);
    const result = { ...results, sharedBorderSamplesCompared: compared, sharedBorderMaxDifferenceM: maxError,
        compressedBytes: compressed.length, residentBytes: bytes.length, source: 'isolated height evaluation, resident texture' };
    await writeFile(process.argv[2], JSON.stringify(result, null, 2) + '\n');
    console.log(result);
} finally {
    await browser.close();
}
