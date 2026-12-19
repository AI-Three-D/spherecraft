// GPU decode time of the stored level's CAE decoder (tools/erosion-oracle/codec/wgslDecoder.js), in the game page on
// the game's device, beside the tile generator: each decoder JSON (export_decoder.py) is checked against its torch
// test vector, then a page decode (P x P cells of 50 m + margin) is timed with timestamp queries, normalised to the
// top clock by the same reference kernel as tileStageBench.mjs.
//
//   node tools/perf/codecDecodeBench.mjs OUT.json DECODER.json [DECODER.json ...]
/* global process */
import { readFile, writeFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';

const [outFile, ...decs] = process.argv.slice(2);
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, protocolTimeout: 3600000,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--enable-webgpu-developer-features'],
});
const results = [];
try {
    const page = await browser.newPage();
    page.on('pageerror', e => console.error('page:', e.message));
    page.on('console', m => { if (m.type() === 'error') console.error('console:', m.text().slice(0, 300)); });
    await page.goto(new URL('../neural_terrain_lab/index.html', labUrl), { waitUntil: 'domcontentloaded' });
    for (const f of decs) {
        const weights = JSON.parse(await readFile(f, 'utf8'));
        const r = await page.evaluate(async (weights) => {
            const adapter = await navigator.gpu.requestAdapter();
            const dev = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] });
            const { WgslDecoder } = await import('/tools/erosion-oracle/codec/wgslDecoder.js');
            const d = new WgslDecoder(dev, weights, { P: weights.P, M: weights.M });
            dev.queue.writeBuffer(d.latent, 0, new Float32Array(weights.test.latent));
            dev.queue.writeBuffer(d.cond, 0, new Float32Array(weights.test.cond));
            const S1 = d.sizes.S1, rb = dev.createBuffer({ size: S1 * S1 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            let e = dev.createCommandEncoder(); d.encode(e); e.copyBufferToBuffer(d.out, 0, rb, 0, S1 * S1 * 4); dev.queue.submit([e.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            const got = new Float32Array(rb.getMappedRange().slice(0)); rb.unmap();
            let maxErr = 0, maxRef = 0;
            for (let i = 0; i < got.length; i++) { maxErr = Math.max(maxErr, Math.abs(got[i] - weights.test.out[i])); maxRef = Math.max(maxRef, Math.abs(weights.test.out[i])); }
            // timing: reference kernel, then the decode, timestamps on every pass
            const qs = dev.createQuerySet({ type: 'timestamp', count: 64 });
            const qb = dev.createBuffer({ size: 512, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
            const qr = dev.createBuffer({ size: 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const ref = dev.createComputePipeline({ layout: 'auto', compute: { entryPoint: 'main', module: dev.createShaderModule({ code: `
@group(0) @binding(0) var<storage, read_write> o: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    var x = f32(id.x) * 0.001;
    for (var i = 0u; i < 4000u; i++) { x = fract(x * 1.0001 + 0.37); }
    o[id.x] = x;
}` }) } });
            const refBuf = dev.createBuffer({ size: 16384 * 4, usage: GPUBufferUsage.STORAGE });
            const refBg = dev.createBindGroup({ layout: ref.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: refBuf } }] });
            const samples = [];
            const t0 = performance.now();
            for (let rep = 0; performance.now() - t0 < 4000; rep++) {
                e = dev.createCommandEncoder();
                let p = e.beginComputePass({ timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
                p.setPipeline(ref); p.setBindGroup(0, refBg); p.dispatchWorkgroups(256); p.end();
                const passes = d.passes;
                passes.forEach((q, i) => {
                    const pp = e.beginComputePass({ timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 2 + 2 * i, endOfPassWriteIndex: 3 + 2 * i } });
                    pp.setPipeline(q.pipeline); pp.setBindGroup(0, q.bg); pp.dispatchWorkgroups(q.n, q.n); pp.end();
                });
                const n = 2 + 2 * passes.length;
                e.resolveQuerySet(qs, 0, n, qb, 0); e.copyBufferToBuffer(qb, 0, qr, 0, n * 8);
                dev.queue.submit([e.finish()]);
                await qr.mapAsync(GPUMapMode.READ, 0, n * 8);
                const ts = new BigUint64Array(qr.getMappedRange(0, n * 8).slice(0)); qr.unmap();
                const per = passes.map((q, i) => Number(ts[3 + 2 * i] - ts[2 + 2 * i]) / 1e6);
                samples.push({ ref: Number(ts[1] - ts[0]) / 1e6, per, total: Number(ts[n - 1] - ts[2]) / 1e6 });
            }
            dev.destroy();
            return { maxErr, maxRef, samples, macs: d.macsPerPage, sizes: d.sizes, names: d.passes.map(p => p.name) };
        }, weights);
        const refs = r.samples.map(s => s.ref).sort((a, b) => a - b), top = refs[Math.floor(refs.length * 0.02)];
        const norm = r.samples.map(s => s.total * 0.171 / s.ref).sort((a, b) => a - b);
        const raw = r.samples.map(s => s.total).sort((a, b) => a - b);
        const perLayer = r.names.map((n, i) => [n, r.samples.map(s => s.per[i] * 0.171 / s.ref).sort((a, b) => a - b)[r.samples.length >> 1]]);
        const row = { file: f, C: weights.C, dec: weights.dec, P: weights.P, M: weights.M, maxErr: r.maxErr, maxRef: r.maxRef,
            macsPerPage: r.macs, samples: r.samples.length, refTopSeen: top,
            pageMsTopClock: norm[norm.length >> 1], pageMsRawMedian: raw[raw.length >> 1], perLayerTopClock: Object.fromEntries(perLayer) };
        console.log(JSON.stringify(row));
        results.push(row);
    }
} finally {
    await Promise.race([browser.close().catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
}
await writeFile(outFile, JSON.stringify(results, null, 1));
process.exit(0);
