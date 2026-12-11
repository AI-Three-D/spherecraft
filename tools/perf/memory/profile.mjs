// Usage: node tools/perf/memory/profile.mjs [URL] [output.json]
// Set PUPPETEER_ROOT to a checkout containing node_modules if needed.
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(`${process.env.PUPPETEER_ROOT ?? process.cwd()}/package.json`);
const puppeteer = require('puppeteer-core');
const url = process.argv[2] ?? 'http://127.0.0.1:18765/wizard_game/standalone.html';
const output = process.argv[3] ?? '/tmp/spherecraft-memory-profile.json';
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-gpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'],
    defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
await page.evaluateOnNewDocument(() => {
    const records = new Map(), objects = new WeakMap();
    let next = 0, nominalBytes = 0, peakNominalBytes = 0, peakAtMs = 0, peakCause = '';
    const finalized = new FinalizationRegistry(id => { const r = records.get(id); if (r) r.finalized = true; });
    const formats = { r8unorm:1, r8snorm:1, r8uint:1, r8sint:1, r16uint:2, r16sint:2, r16float:2,
        rg8unorm:2, rg8snorm:2, rg8uint:2, rg8sint:2, r32uint:4, r32sint:4, r32float:4,
        rg16uint:4, rg16sint:4, rg16float:4, rgba8unorm:4, 'rgba8unorm-srgb':4, rgba8snorm:4,
        rgba8uint:4, rgba8sint:4, bgra8unorm:4, 'bgra8unorm-srgb':4, rgb10a2unorm:4,
        rg11b10ufloat:4, rgb9e5ufloat:4, rg32uint:8, rg32sint:8, rg32float:8,
        rgba16uint:8, rgba16sint:8, rgba16float:8, rgba32uint:16, rgba32sint:16, rgba32float:16,
        depth16unorm:2, depth24plus:4, 'depth24plus-stencil8':4, depth32float:4, 'depth32float-stencil8':8,
        stencil8:1 };
    function textureBytes(d) {
        const s = d.size, w = s.width ?? s[0], h = s.height ?? s[1] ?? 1, layers = s.depthOrArrayLayers ?? s[2] ?? 1;
        const bpp = formats[d.format];
        if (!bpp) return null;
        let total = 0;
        for (let i=0; i<(d.mipLevelCount ?? 1); i++) {
            total += Math.max(1, Math.floor(w / 2**i)) * Math.max(1, Math.floor(h / 2**i)) *
                (d.dimension === '3d' ? Math.max(1, Math.floor(layers / 2**i)) : layers) * bpp * (d.sampleCount ?? 1);
        }
        return total;
    }
    function wrapCreate(name, kind, sizeOf) {
        const original = GPUDevice.prototype[name];
        GPUDevice.prototype[name] = function(desc) {
            const object = original.call(this, desc), id = ++next;
            const stack = new Error().stack?.split('\n').slice(2).filter(line => /\/(core|wizard_game|shared|templates)\//.test(line)).slice(0, 4).map(line => line.trim()).join(' <- ') ?? 'unknown';
            const bytes = sizeOf(desc);
            records.set(id, { kind, bytes, label: desc.label ?? '', stack, format: desc.format ?? '', size: desc.size, mipLevelCount: desc.mipLevelCount, destroyed: false, finalized: false });
            nominalBytes += bytes ?? 0;
            if (nominalBytes > peakNominalBytes) {
                peakNominalBytes = nominalBytes;
                peakAtMs = performance.now();
                peakCause = `${desc.label ?? kind}: ${stack}`;
            }
            objects.set(object, id); finalized.register(object, id);
            return object;
        };
    }
    wrapCreate('createBuffer', 'buffer', d => d.size);
    wrapCreate('createTexture', 'texture', textureBytes);
    for (const proto of [GPUBuffer.prototype, GPUTexture.prototype]) {
        const original = proto.destroy;
        proto.destroy = function() {
            const r = records.get(objects.get(this));
            if (r && !r.destroyed) { r.destroyed = true; nominalBytes -= r.bytes ?? 0; }
            return original.call(this);
        };
    }
    window.__memoryProfile = () => ({ records: [...records.values()], canvas: { width: document.querySelector('canvas')?.width, height: document.querySelector('canvas')?.height },
        heap: performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null,
        ready: !!window.gameEngine?.renderer?.quadtreeTileManager, userAgent: navigator.userAgent,
        terrain: window.gameEngine?.renderer?.quadtreeTileManager?.getInitialLoadStatus?.(),
        water: window.gameEngine?.waterGpuData ? { riverSegCount: window.gameEngine.waterGpuData.riverSegCount,
            maxRiverSegs: window.gameEngine.waterGpuData.maxRiverSegs, maxRiverCells: window.gameEngine.waterGpuData.maxRiverCells } : null,
        peak: { nominalBytes: peakNominalBytes, atMsSinceNavigation: peakAtMs, cause: peakCause } });
});
const errors = [];
page.on('pageerror', e => errors.push(`page: ${e.message}`));
page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()} ${JSON.stringify(m.location())}`); });
try {
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__memoryProfile?.().ready, { timeout: 240000, polling: 1000 });
    const cloudDetail = process.env.PROFILE_CLOUD_DETAIL;
    if (cloudDetail) {
        await page.evaluate(value => {
            const select = document.querySelector('#detail-preset');
            if (!select || select.disabled) throw new Error('Detail selector is unavailable');
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            if (select.value !== value) throw new Error(`Detail selection failed: ${select.value}`);
        }, cloudDetail);
    }
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const snapshots = [];
    const sampleTimes = (process.env.PROFILE_SECONDS ?? '15,60').split(',').map(Number);
    for (const seconds of sampleTimes) {
        await sleep((seconds - (snapshots.at(-1)?.seconds ?? 0)) * 1000);
        const cdp = await page.createCDPSession();
        await cdp.send('HeapProfiler.collectGarbage');
        await sleep(1000);
        const data = await page.evaluate(() => window.__memoryProfile());
        data.heapUsage = await cdp.send('Runtime.getHeapUsage');
        data.seconds = seconds;
        snapshots.push(data);
        console.log(`Captured ${seconds}s: ${data.records.length} resources`);
        await cdp.detach();
    }
    fs.writeFileSync(output, JSON.stringify({ url, cloudDetail: cloudDetail ?? 'default', viewport: { width:1280, height:720 }, snapshots, errors }, null, 2));
    console.log(`Wrote ${output}`);
} finally { await browser.close(); }
