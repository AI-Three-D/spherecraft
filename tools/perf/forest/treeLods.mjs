/* global process, Buffer */
// Does a tree look the same at each of its levels of detail? The same view (50 degrees down, rows at 150-290 m, where
// meshes hand over to impostors) with every tree forced to one level: LOD1 meshes, LOD2 meshes, impostors; the canopy
// mesh off, and the bare ground as the reference for which pixels are trees. Where a level differs from the next in
// coverage or colour, each tree changes look when it crosses that threshold, and rising or sinking sweeps a band of
// trees across it: trees that seem to vanish or change.
//   node tools/perf/forest/treeLods.mjs [OUT_DIR]   (FOREST_REVIEW_URL, default http://127.0.0.1:8780;
//   TREE_SITES='[[x,y,z],...]' points on the ground (world); VIEW=WxH)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';

const out = process.argv[2];
const url = new URL('/wizard_game/standalone.html?forest=1', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8780');
// A sparse pine heath and a boreal conifer wood.
const sites = JSON.parse(process.env.TREE_SITES ?? '[[-125876.5,19610.6,-38667.4],[-130930,-20814,18786]]');
const [W, H] = (process.env.VIEW ?? '1600x1040').split('x').map(Number);
const FOV = 60, PITCH = 50, HEIGHT = 170;
if (out) await mkdir(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
try {
    const page = await browser.newPage();
    await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument(await readFile(new URL('../lakeRecovery/pageInstrument.js', import.meta.url), 'utf8'));
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete, { timeout: 480000, polling: 500 });
    await page.evaluate(() => {
        const g = window.gameEngine;
        const st = document.createElement('style');
        st.textContent = 'body > *:not(#gameCanvas){visibility:hidden !important}';
        document.head.appendChild(st);
        const w = g.renderer.weatherController;
        w._pickNewWeatherTarget = () => {};
        w.setWeather('clear', true);
        g.gameTime.setFrozen(true);
        Object.assign(g.adaptiveQuality.rendering.adaptive, { stationaryPixelRatio: 1, motionPixelRatio: 1, fastMotionPixelRatio: 1 });
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const F = () => g.renderer.quadtreeTerrainRenderer.forest;
        window.__tl = {
            async pose(point, height, pitch, fov) {
                const o = g.planetConfig.origin, O = [o.x, o.y, o.z], R = g.planetConfig.radius;
                const v = point.map((x, i) => x - O[i]); const l = Math.hypot(...v); const up = v.map(x => x / l);
                window.__lr.daylightAt(up, 0.55);
                await sleep(80);
                const [h] = await g.waterService._sampler.sampleDirsNatural(new Float32Array([...up, 0]));
                const east = [up[2], 0, -up[0]].map((x, _, a) => x / Math.hypot(...a));
                const north = [up[1] * east[2] - up[2] * east[1], up[2] * east[0] - up[0] * east[2], up[0] * east[1] - up[1] * east[0]];
                const p = pitch * Math.PI / 180, back = height / Math.tan(p);
                const pos = up.map((x, i) => O[i] + x * (R + h + height) - north[i] * back);
                const look = north.map((x, i) => x * Math.cos(p) - up[i] * Math.sin(p));
                const target = pos.map((x, i) => x + look[i] * 100);
                window.qtDiag.regional.useCamera({ position: { x: pos[0], y: pos[1], z: pos[2] }, target: { x: target[0], y: target[1], z: target[2] }, up: { x: up[0], y: up[1], z: up[2] }, fov });
            },
            async settle() {
                const t0 = performance.now(), streamer = g.renderer.quadtreeTileManager.tileStreamer;
                let stable = 0;
                await sleep(2500);
                while (performance.now() - t0 < 40000) {
                    const r = window.__lr.residency();
                    stable = r?.exactVisibleRatio === 1 && !r.pendingGenerations && !r.activeGenerations && !r.pendingCopies && !streamer._refinementQueue.queue.length ? stable + 1 : 0;
                    if (stable >= 4) break;
                    await sleep(250);
                }
            },
            // mode: off (no trees, no canopy), lod1, lod2, impostor, normal (trees as the game draws them, no canopy).
            async mode(m) {
                const f = F();
                f.__canopy ??= f.canopyLayer; f.canopyLayer = null;
                f.__drawTrees ??= f._drawTrees;
                f.__cfg ??= { lodPixels: [...f.config.lodPixels], geometryEnd: f.config.geometryEnd };
                f._drawTrees = m === 'off' ? () => {} : f.__drawTrees;
                const far = 1e6;
                const lodPixels = { lod1: [far, 0, 0], lod2: [far, far, 0], impostor: [far, far, far] }[m] ?? f.__cfg.lodPixels;
                f.config.lodPixels = lodPixels;
                f.config.geometryEnd = m === 'lod1' || m === 'lod2' ? 1e5 : f.__cfg.geometryEnd;
                await sleep(900);
            },
            restore() { const f = F(); f.canopyLayer = f.__canopy; f._drawTrees = f.__drawTrees; Object.assign(f.config, f.__cfg); },
        };
    });
    const shot = async () => PNG.sync.read(Buffer.from(await page.screenshot({ type: 'png' })));
    const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const t = Math.tan(FOV * Math.PI / 360);
    const rowDistance = y => HEIGHT / Math.sin(PITCH * Math.PI / 180 + Math.atan(((y + 0.5) / H * 2 - 1) * t));
    const rows = y => { const d = rowDistance(y); return d >= 150 && d <= 290; };
    const measure = (A, O) => {
        let n = 0, covered = 0; const sum = [0, 0, 0], fsum = [0, 0, 0];
        for (let y = 0; y < H; y++) {
            if (!rows(y)) continue;
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4;
                const tree = Math.max(...[0, 1, 2].map(c => Math.abs(A.data[i + c] - O.data[i + c]))) > 8;
                n++;
                for (let c = 0; c < 3; c++) { sum[c] += A.data[i + c]; if (tree) fsum[c] += A.data[i + c]; }
                covered += tree;
            }
        }
        const mean = sum.map(v => v / n), fmean = fsum.map(v => v / Math.max(covered, 1));
        return { coverage: +(covered / n).toFixed(3), mean: +lum(mean).toFixed(1), trees: fmean.map(v => +v.toFixed(1)), treeLum: +lum(fmean).toFixed(1) };
    };
    const report = [];
    for (const [s, point] of sites.entries()) {
        await page.evaluate((p, h, pitch, fov) => window.__tl.pose(p, h, pitch, fov), point, HEIGHT, PITCH, FOV);
        await page.evaluate(() => window.__tl.settle());
        const imgs = {};
        for (const m of ['off', 'lod1', 'lod2', 'impostor', 'normal']) {
            await page.evaluate(m => window.__tl.mode(m), m);
            imgs[m] = await shot();
            if (out) await writeFile(path.join(out, `s${s}-${m}.png`), PNG.sync.write(imgs[m]));
        }
        await page.evaluate(() => window.__tl.restore());
        const r = { site: s };
        for (const m of ['lod1', 'lod2', 'impostor', 'normal']) r[m] = measure(imgs[m], imgs.off);
        const d = (a, b) => +((r[a].mean - r[b].mean) / r[b].mean * 100).toFixed(1);
        r.steps = { lod1to2: d('lod1', 'lod2'), lod2toImpostor: d('lod2', 'impostor'),
            coverage: [r.lod1.coverage, r.lod2.coverage, r.impostor.coverage] };
        report.push(r);
        console.log(JSON.stringify(r));
    }
    if (out) await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
} finally { await browser.close(); }
