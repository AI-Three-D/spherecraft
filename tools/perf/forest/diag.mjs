/* global process */
// Frame time at a pose with forest parts toggled (no settling wait): node tools/perf/forest/diag.mjs DIR_X,DIR_Y,DIR_Z EYE
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
const [dirArg = '-128300,-14720,30260', eyeArg = '3000'] = process.argv.slice(2);
const url = new URL('/wizard_game/standalone.html?forest=1', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8780');
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 600000,
    args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
try {
    const page = await browser.newPage();
    page.on('console', m => { if (/forest|error/i.test(m.text())) console.log('page:', m.text().slice(0, 200)); });
    await page.setViewport({ width: 1280, height: 760, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument(await readFile(new URL('../lakeRecovery/pageInstrument.js', import.meta.url), 'utf8'));
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete, { timeout: 480000, polling: 500 });
    await page.evaluate(levels => { window.__diagLevels = levels; }, (process.env.DIAG_LEVELS ?? '').split(',').filter(Boolean).map(Number));
    const result = await page.evaluate(async (point, eye) => {
        const g = window.gameEngine, o = g.planetConfig.origin, q = g.renderer.quadtreeTerrainRenderer, f = q.forest;
        const v = point.map((x, i) => x - [o.x, o.y, o.z][i]); const l = Math.hypot(...v); const up = v.map(x => x / l);
        const [h] = await g.waterService._sampler.sampleDirsNatural(new Float32Array([...up, 0]));
        const pos = up.map((x, i) => [o.x, o.y, o.z][i] + x * (g.planetConfig.radius + h + eye));
        const east = [up[2], 0, -up[0]]; const el = Math.hypot(...east);
        const tgt = pos.map((x, i) => x + east[i] / el * 100 - up[i] * 75);
        window.qtDiag.regional.useCamera({ position: { x: pos[0], y: pos[1], z: pos[2] }, target: { x: tgt[0], y: tgt[1], z: tgt[2] }, up: { x: up[0], y: up[1], z: up[2] }, fov: 68 });
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const frames = async n => {
            const d = g.renderer.backend.device; const times = [];
            for (let i = 0; i < n; i++) { const t = performance.now(); await g.render(1 / 60); await d.queue.onSubmittedWorkDone(); times.push(performance.now() - t); }
            times.sort((a, b) => a - b); return +times[times.length >> 1].toFixed(1);
        };
        g.frameLoop.stop();
        while (g._renderInFlight) await sleep(10);
        const out = { height: h };
        for (let i = 0; i < 40; i++) await frames(1);
        out.all = await frames(8);
        const layer = f.canopyLayer;
        f.canopyLayer = null; out.noCanopy = await frames(8); f.canopyLayer = layer;
        const upd = layer.update.bind(layer); layer.update = () => {}; out.noCanopyRebuild = await frames(8); layer.update = upd;
        f.setEnabled(false); out.forestOff = await frames(8); f.setEnabled(true);
        q.forestFirst = true; out.forestFirst = await frames(8); q.forestFirst = false; out.terrainFirst = await frames(8);
        q.forestFirst = true; out.forestFirst2 = await frames(8); q.forestFirst = false; out.terrainFirst2 = await frames(8);
        out.levels = layer.stats().map(s => [s.level, s.blocks, s.span && s.span.map(Math.round)]);
        for (const k of (window.__diagLevels ?? [])) { const dbg = await layer.debugLevel(k); out['L' + k] = { none: dbg.none, canopy: dbg.canopy, map: dbg.map }; }
        out.after = await frames(8);
        return out;
    }, dirArg.split(',').map(Number), Number(eyeArg));
    if (process.env.DIAG_SHOT) {
        const shot = async (name, hideTerrain) => {
            await page.evaluate(async hide => {
                const g = window.gameEngine, q = g.renderer.quadtreeTerrainRenderer;
                q.pass._origDraw ??= q.pass.draw;
                q.pass.draw = hide ? () => {} : q.pass._origDraw;
                g.frameLoop.start();
                await new Promise(r => setTimeout(r, 1500));
            }, hideTerrain);
            await page.screenshot({ path: `${process.env.DIAG_SHOT}-${name}.png` });
        };
        await shot('normal', false);
        await shot('noterrain', true);
    }
    for (const [k, v] of Object.entries(result)) if (k.startsWith('L') && v?.map) { console.log(k, 'none', v.none, 'canopy', v.canopy); console.log(v.map); delete result[k]; }
    console.log(JSON.stringify(result));
} finally { await browser.close(); }
