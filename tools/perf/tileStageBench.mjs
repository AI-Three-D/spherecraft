// Tile generation time by stage, in the game (?planetCut=4, an erosion oracle export), with GPU timestamp queries on
// every compute/render pass the tile generator records (no source change: the bench wraps the WebGPU entry points).
//
//   node tools/perf/tileStageBench.mjs SITES_JSON OUT_JSON [ARM ...]
//
// SITES_JSON: [{name, cls, face, u, v}] (tools/erosion-oracle/codec/pick_sites.py). Per site the camera is placed
// 400 m over the ground, the water around it streams in (river field idle, tiles carved), the frame loop stops, and
// tiles at four depths (max, max-2, max-4, max-7) through the site are generated REPS times (after one warm-up):
// once with the streamer's geometry types and once with all its types (the full tile, heights computed once).
// ARMs (each a page load; default all): full, nomeso (?oracleDetail=0), norelief (the export's relief removed),
// bare (both). In-page sub-arms per page: as loaded, then water carve off (setTerrainFeatures waterCarve false), then
// as loaded again (the control). The 'full' arm runs first and last: compare stages only when the two agree.
// Env: ORACLE (default t18kcu9s), REPS (3), SETTLE_MS (4000), QUERY_EXTRA, ARMS_ONLY_SITES=n (first n sites).
/* global process */
import { readFile, writeFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';

const [sitesFile, outFile, ...armArgs] = process.argv.slice(2);
const ORACLE = process.env.ORACLE ?? 't18kcu9s', REPS = Number(process.env.REPS ?? 3);
const SETTLE = Number(process.env.SETTLE_MS ?? 4000);
let sites = JSON.parse(await readFile(sitesFile, 'utf8'));
if (process.env.ARMS_ONLY_SITES) sites = sites.slice(0, Number(process.env.ARMS_ONLY_SITES));
for (const s of sites) s.dir = Array.from(faceUVToDir(s.face, s.u, s.v));
const ARMS = {
    full: { query: '' },
    nomeso: { query: '&oracleDetail=0' },
    norelief: { query: '', noRelief: true },
    bare: { query: '&oracleDetail=0', noRelief: true },
    // a stored level below L1 in place of the meso gullies (STORED_ORACLE: an export with detail.json, codec/)
    stored: { query: '', oracle: process.env.STORED_ORACLE ?? 'cdx2-benchfill' },
    storedbare: { query: '', oracle: process.env.STORED_ORACLE ?? 'cdx2-benchfill', noRelief: true },
};
const order = armArgs.length ? armArgs : ['full', 'nomeso', 'norelief', 'bare', 'full'];

// Installed before any page script: timestamps on every pass while __prof.on, submits / readbacks counted.
const HOOK = () => {
    const P = window.__prof = { on: false, n: 0, cap: 2048, passes: [], dev: null, qs: null, submits: 0, maps: [], copies: 0 };
    const rd = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (desc = {}) {
        const f = new Set(desc.requiredFeatures ?? []);
        if (this.features.has('timestamp-query')) f.add('timestamp-query');
        const dev = await rd.call(this, { ...desc, requiredFeatures: [...f] });
        if (!P.dev && dev.features.has('timestamp-query')) {
            P.dev = dev;
            P.qs = dev.createQuerySet({ type: 'timestamp', count: P.cap });
            P.rb = dev.createBuffer({ size: P.cap * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
            P.st = dev.createBuffer({ size: P.cap * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        }
        return dev;
    };
    const wrap = (proto, name) => {
        const orig = proto[name];
        proto[name] = function (desc = {}) {
            if (P.on && P.qs && !desc.timestampWrites && P.n + 2 <= P.cap) {
                const i = P.n; P.n += 2;
                P.passes.push({ label: desc.label ?? '?', i, kind: name === 'beginComputePass' ? 'c' : 'r' });
                desc = { ...desc, timestampWrites: { querySet: P.qs, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1 } };
            }
            return orig.call(this, desc);
        };
    };
    wrap(GPUCommandEncoder.prototype, 'beginComputePass');
    wrap(GPUCommandEncoder.prototype, 'beginRenderPass');
    const sub = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (b) { if (P.on) P.submits++; return sub.call(this, b); };
    const map = GPUBuffer.prototype.mapAsync;
    GPUBuffer.prototype.mapAsync = function (...a) {
        if (!P.on) return map.apply(this, a);
        const t = performance.now(), rec = { t, ms: null, bytes: this.size };
        P.maps.push(rec);
        return map.apply(this, a).then(v => { rec.ms = performance.now() - t; return v; });
    };
    for (const k of ['copyTextureToTexture', 'copyTextureToBuffer', 'copyBufferToBuffer', 'copyBufferToTexture']) {
        const o = GPUCommandEncoder.prototype[k];
        GPUCommandEncoder.prototype[k] = function (...a) { if (P.on) P.copies++; return o.apply(this, a); };
    }
};

async function runArm(armName, arm) {
    const browser = await puppeteer.launch({
        executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true, protocolTimeout: 3600000,
        args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--enable-webgpu-developer-features',
            '--disable-background-timer-throttling'],
    });
    const t0 = Date.now(), log = m => console.log(`[${armName} ${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`);
    try {
        const page = await browser.newPage();
        page.on('pageerror', e => console.error('page:', e.message));
        page.on('console', m => { if (m.type() === 'error') console.error('console:', m.text().slice(0, 200)); });
        await page.setViewport({ width: 800, height: 500, deviceScaleFactor: 1 });
        await page.evaluateOnNewDocument(HOOK);
        if (arm.noRelief) {
            await page.setRequestInterception(true);
            page.on('request', async req => {
                if (!req.url().endsWith(`/game-data/${arm.oracle ?? ORACLE}/oracle.json`)) return req.continue();
                const meta = JSON.parse(await readFile(new URL(`../erosion-oracle/game-data/${arm.oracle ?? ORACLE}/oracle.json`, import.meta.url), 'utf8'));
                delete meta.relief;
                req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(meta) });
            });
        }
        await page.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${arm.oracle ?? ORACLE}${arm.query}${process.env.QUERY_EXTRA ?? ''}`, labUrl),
            { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
        await page.waitForFunction(() => window.gameEngine.getLoadingStatus()?.complete, { timeout: 300000, polling: 1000 });
        const info = await page.evaluate(() => {
            const st = window.gameEngine.renderer.quadtreeTileManager.tileStreamer, tg = st.tileGenerator;
            return { ts: !!window.__prof.qs, maxDepth: tg.quadtreeMaxDepth, texture: tg.textureSize, geometry: st._geometryTypes,
                refinement: st._refinementTypes, lakeTable: !!tg.terrainGen.lakeTable, waterCarve: !!tg.terrainGen.waterCarve,
                adapter: window.__prof.dev?.adapterInfo?.description ?? '' };
        });
        log(JSON.stringify(info));
        if (!info.ts) throw new Error('no timestamp-query');
        const out = { arm: armName, info, sites: [] };
        for (const s of sites) {
            // the camera 400 m over the site, looking along the face's u axis; the water around it streams in
            await page.evaluate(async (dir) => {
                const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
                if (!ge.frameLoop._running) ge.frameLoop.start();
                const s = window.__bakeSampler ??= await (await import('/core/world/hydrology/HydrologyGrid.js'))
                    .createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
                const h = await s.sampleDirsNatural(new Float32Array([dir[0], dir[1], dir[2], 0]));
                const g = (h.heights ?? h)[0], r = R + g + 400;
                const up = { x: dir[0], y: dir[1], z: dir[2] };
                let t = [-dir[1], dir[0], 0]; const tl = Math.hypot(...t) || 1; t = t.map(x => x / tl);
                window.qtDiag.regional.useCamera({ position: { x: o.x + dir[0] * r, y: o.y + dir[1] * r, z: o.z + dir[2] * r },
                    target: { x: o.x + dir[0] * (r - 300) + t[0] * 2000, y: o.y + dir[1] * (r - 300) + t[1] * 2000, z: o.z + dir[2] * (r - 300) + t[2] * 2000 },
                    up, fov: 60 });
            }, s.dir);
            await page.waitForFunction(() => { const st = window.gameEngine?.renderer?.getInitialLoadStatus(); return st?.visibleTiles > 0 && st?.residentVisibleRatio >= .95; }, { timeout: 90000, polling: 500 }).catch(() => {});
            await page.waitForFunction(() => { const f = window.gameEngine.riverFieldService; return !f || (!f.busy && f.isIdle); }, { timeout: 60000, polling: 500 }).catch(() => {});
            await new Promise(r => setTimeout(r, SETTLE));
            const res = await page.evaluate(async (site, REPS) => {
                const ge = window.gameEngine, P = window.__prof, st = ge.renderer.quadtreeTileManager.tileStreamer, tg = st.tileGenerator;
                const dev = P.dev, tgen = tg.terrainGen;
                ge.frameLoop.stop();
                await dev.queue.onSubmittedWorkDone();
                await new Promise(r => setTimeout(r, 200));
                const { TileAddress } = await import('/core/world/quadtree/tileAddress.js');
                const all = [...new Set([...st._geometryTypes, ...st._refinementTypes])];
                const D = tg.quadtreeMaxDepth, depths = [D, D - 2, D - 4, D - 7];
                // the clock reference: a fixed ALU kernel timed just before each tile (Apple GPUs clock down when idle)
                P.ref ??= dev.createComputePipeline({ layout: 'auto', compute: { entryPoint: 'main', module: dev.createShaderModule({ code: `
@group(0) @binding(0) var<storage, read_write> o: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    var x = f32(id.x) * 0.001;
    for (var i = 0u; i < 4000u; i++) { x = fract(x * 1.0001 + 0.37); }
    o[id.x] = x;
}` }) } });
                P.refBuf ??= dev.createBuffer({ size: 16384 * 4, usage: GPUBufferUsage.STORAGE });
                P.refBg ??= dev.createBindGroup({ layout: P.ref.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: P.refBuf } }] });
                const refPass = () => {
                    const e = dev.createCommandEncoder(), p = e.beginComputePass({ label: '__ref' });
                    p.setPipeline(P.ref); p.setBindGroup(0, P.refBg); p.dispatchWorkgroups(256); p.end();
                    dev.queue.submit([e.finish()]);
                };
                const one = async (addr, types) => {
                    P.n = 0; P.passes = []; P.submits = 0; P.maps = []; P.copies = 0; P.on = true;
                    refPass(); P.submits = 0;
                    const t = performance.now();
                    const tex = await tg.generateTile(addr, null, types);
                    const cpu = performance.now() - t;
                    await dev.queue.onSubmittedWorkDone();
                    const wall = performance.now() - t;
                    P.on = false;
                    const enc = dev.createCommandEncoder();
                    enc.resolveQuerySet(P.qs, 0, P.n, P.rb, 0);
                    enc.copyBufferToBuffer(P.rb, 0, P.st, 0, P.n * 8);
                    dev.queue.submit([enc.finish()]);
                    await P.st.mapAsync(GPUMapMode.READ, 0, P.n * 8);
                    const ts = new BigUint64Array(P.st.getMappedRange(0, P.n * 8).slice(0));
                    P.st.unmap();
                    const passes = {};
                    let lo = null, hi = 0n;
                    let ref = null;
                    for (const p of P.passes) {
                        const a = ts[p.i], b = ts[p.i + 1];
                        if (!(b >= a) || a === 0n) continue;
                        if (p.label === '__ref') { ref = Number(b - a) / 1e6; continue; }
                        if (lo === null || a < lo) lo = a;
                        if (b > hi) hi = b;
                        passes[p.label] = (passes[p.label] ?? 0) + Number(b - a) / 1e6;
                    }
                    for (const t2 of new Set(Object.values(tex ?? {}).map(x => x?._gpuTexture?.texture).filter(Boolean))) t2.destroy();
                    return { ref, cpu, wall, gpuSpan: lo === null ? 0 : Number(hi - lo) / 1e6, passes, submits: P.submits, copies: P.copies,
                        maps: P.maps.map(m => ({ ms: m.ms, bytes: m.bytes })) };
                };
                const runSet = async (tag) => {
                    const rows = [];
                    // burn: keep the GPU busy about a second so it clocks up, as it is while the game renders
                    const n0 = 1 << depths[0], a0 = new TileAddress(site.face, depths[0], Math.floor(site.u * n0), Math.floor(site.v * n0));
                    for (const tb = performance.now(); performance.now() - tb < 1200;) await one(a0, all);
                    for (const depth of depths) {
                        const n = 1 << depth, addr = new TileAddress(site.face, depth, Math.min(n - 1, Math.floor(site.u * n)), Math.min(n - 1, Math.floor(site.v * n)));
                        for (const [kind, types] of [['geometry', st._geometryTypes], ['full', all]]) {
                            await one(addr, types);   // warm-up (pipelines, lake records)
                            const reps = [];
                            for (let r = 0; r < REPS; r++) reps.push(await one(addr, types));
                            rows.push({ tag, depth, kind, reps });
                        }
                    }
                    return rows;
                };
                const rows = await runSet('as-loaded');
                if (tgen.setTerrainFeatures && tgen.waterCarve) {
                    
                    tgen.setTerrainFeatures({ waterCarve: false });
                    rows.push(...await runSet('nocarve'));
                    tgen.setTerrainFeatures({ waterCarve: true });
                    rows.push(...await runSet('control'));
                }
                return rows;
            }, s, REPS);
            out.sites.push({ name: s.name, cls: s.cls, rows: res });
            const med = k => { const v = res.filter(r => r.tag === 'as-loaded' && r.kind === k).map(r => r.reps.map(x => x.wall)).flat().sort((a, b) => a - b); return v[v.length >> 1]?.toFixed(2); };
            log(`${s.name} geometry ${med('geometry')} ms full ${med('full')} ms`);
        }
        return out;
    } finally {
        await Promise.race([browser.close().catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
    }
}

const results = [];
for (const a of order) {
    results.push(await runArm(a, ARMS[a]));
    await writeFile(outFile, JSON.stringify({ oracle: ORACLE, reps: REPS, order, results }, null, 0));
}
console.log('done', outFile);
process.exit(0);
