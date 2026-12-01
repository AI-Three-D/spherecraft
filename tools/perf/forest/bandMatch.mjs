/* global process, Buffer */
// Do the forest's levels agree where one hands over to the next? For each hand-over (canopy level k to k + 1; -1: the
// individual trees to level 0) the camera is put where that hand-over is seen: straight down from 0.9 of the hand-over
// distance, and 50 degrees down with the rows at 0.75-1.0 of it (the trees: 50 degrees down, the rows at 200-300 m,
// where every tree is still drawn). Both are drawn alone over the same ground (ForestCanopyLayer.soloLevel) and the
// forest's share of the pixels (coverage) and their mean colour are compared, with no forest as the reference for which
// pixels are forest. A difference of more than a few percent in either shows as a seam that moves with the camera.
//   node tools/perf/forest/bandMatch.mjs [OUT_DIR]      (FOREST_REVIEW_URL, default http://127.0.0.1:8780;
//   BAND_SITES='[[x,y,z],...]' points on the ground (world), BAND_LEVELS='-1,0,1' the hand-overs from those levels,
//   BAND_DENSITY=0.5 the forest's density)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';

const out = process.argv[2];
const url = new URL('/wizard_game/standalone.html?forest=1', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8780');
// Boreal woods near the forest tour's first place (HUD positions over them): conifers, birch-alder, a sparse pine heath.
const sites = JSON.parse(process.env.BAND_SITES ?? '[[-130930,-20814,18786],[-133162,17511,-38121],[-125876.5,19610.6,-38667.4]]');
const levels = (process.env.BAND_LEVELS ?? '-1,0,1,2,3,4,5').split(',').map(Number);
const SIZE = 900, FOV = 60, PITCH = 50;
if (out) await mkdir(out, { recursive: true });

const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const decode = buf => PNG.sync.read(Buffer.from(buf));
try {
    const page = await browser.newPage();
    await page.setViewport({ width: SIZE, height: SIZE, deviceScaleFactor: 1 });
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
        const C = () => g.renderer.quadtreeTerrainRenderer.forest.canopyLayer;
        // Tiles loaded and no canopy level rebuilt for a second (a level rebuilds 1.5 s and more after the ecology changed).
        window.__bandSettle = async () => {
            const t0 = performance.now();
            const streamer = g.renderer.quadtreeTileManager.tileStreamer;
            let stable = 0;
            await sleep(2500);
            while (performance.now() - t0 < 45000) {
                const r = window.__lr.residency();
                const idle = r?.exactVisibleRatio === 1 && !r.pendingGenerations && !r.activeGenerations && !r.pendingCopies && !streamer._refinementQueue.queue.length;
                const quiet = performance.now() - Math.max(...C().levels.map(L => L.built)) > 1200;
                stable = idle && quiet ? stable + 1 : 0;
                if (stable >= 6) break;
                await sleep(250);
            }
            return Math.round(performance.now() - t0);
        };
        window.__bandPose = async ({ point, height, pitch, fov }) => {
            const o = g.planetConfig.origin, O = [o.x, o.y, o.z], R = g.planetConfig.radius;
            const v = point.map((x, i) => x - O[i]); const l = Math.hypot(...v); const up = v.map(x => x / l);
            window.__lr.daylightAt(up, 0.55);
            await sleep(80);
            const [h] = await g.waterService._sampler.sampleDirsNatural(new Float32Array([...up, 0]));
            const east = [up[2], 0, -up[0]].map((x, _, a) => x / Math.hypot(...a));
            const north = [up[1] * east[2] - up[2] * east[1], up[2] * east[0] - up[0] * east[2], up[0] * east[1] - up[1] * east[0]];
            const p = pitch * Math.PI / 180;
            // Oblique views look north at the point from the south; straight down, north is up.
            const back = pitch < 89 ? height / Math.tan(p) : 0;
            const pos = up.map((x, i) => O[i] + x * (R + h + height) - north[i] * back);
            const look = north.map((x, i) => x * Math.cos(p) - up[i] * Math.sin(p));
            const target = pos.map((x, i) => x + look[i] * 100);
            const camUp = pitch < 89 ? up : north;
            window.qtDiag.regional.useCamera({ position: { x: pos[0], y: pos[1], z: pos[2] }, target: { x: target[0], y: target[1], z: target[2] }, up: { x: camUp[0], y: camUp[1], z: camUp[2] }, fov });
            return { ground: h };
        };
        window.__bandEnds = () => C().stats().map(s => s.span?.[1]);
        // BAND_DENSITY: the forest's density (ForestPass.setDensity) for the whole run.
        window.__bandDensity = async k => { if (k) { g.renderer.quadtreeTerrainRenderer.forest.setDensity(k); await sleep(6000); } };
        window.__bandSolo = async k => { C().soloLevel = k; await sleep(700); };
        window.__bandOff = async off => {
            const f = g.renderer.quadtreeTerrainRenderer.forest;
            f.__canopy ??= f.canopyLayer;
            f.canopyLayer = off ? null : f.__canopy;
            await sleep(700);
        };
        window.__bandTrees = async on => {
            const f = g.renderer.quadtreeTerrainRenderer.forest;
            f.__drawTrees ??= f._drawTrees;
            f._drawTrees = on ? f.__drawTrees : () => {};
            await sleep(700);
        };
    });
    const shot = async () => decode(await page.screenshot({ type: 'png' }));
    const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    // Grain: how far a pixel's luminance stands from its 3 x 3 neighbourhood's, on average (the forest's texture at the
    // pixel scale: crowns against the ground between them, lit sides against shaded ones).
    const grainOf = (img, y, x) => {
        const L = (yy, xx) => { const i = (yy * img.width + xx) * 4; return 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2]; };
        let s = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += L(y + dy, x + dx);
        return Math.abs(L(y, x) - s / 9);
    };
    // Coverage and mean colours over the rows `rows` (a predicate on the row).
    const compare = (A, B, O, rows) => {
        const acc = { n: 0, a: [0, 0, 0], b: [0, 0, 0], o: [0, 0, 0], ca: 0, cb: 0, fa: [0, 0, 0], fb: [0, 0, 0], ga: 0, gb: 0, gn: 0 };
        for (let y = 1; y < O.height - 1; y++) {
            if (!rows(y)) continue;
            for (let x = 1; x < O.width - 1; x++) {
                const i = (y * O.width + x) * 4;
                const inA = Math.max(...[0, 1, 2].map(c => Math.abs(A.data[i + c] - O.data[i + c]))) > 8;
                const inB = Math.max(...[0, 1, 2].map(c => Math.abs(B.data[i + c] - O.data[i + c]))) > 8;
                acc.n++;
                for (let c = 0; c < 3; c++) {
                    acc.a[c] += A.data[i + c]; acc.b[c] += B.data[i + c]; acc.o[c] += O.data[i + c];
                    if (inA) acc.fa[c] += A.data[i + c];
                    if (inB) acc.fb[c] += B.data[i + c];
                }
                acc.ca += inA; acc.cb += inB;
                if (inA || inB) { acc.ga += grainOf(A, y, x); acc.gb += grainOf(B, y, x); acc.gn++; }
            }
        }
        const mean = (s, n) => s.map(x => +(x / Math.max(n, 1)).toFixed(1));
        const a = mean(acc.a, acc.n), b = mean(acc.b, acc.n), fa = mean(acc.fa, acc.ca), fb = mean(acc.fb, acc.cb);
        return {
            rows: acc.n / O.width, coverage: [+(acc.ca / acc.n).toFixed(3), +(acc.cb / acc.n).toFixed(3)],
            mean: [a, b], ground: mean(acc.o, acc.n), meanDiff: +((lum(a) - lum(b)) / Math.max(lum(b), 1) * 100).toFixed(1),
            forest: [fa, fb], forestDiff: +((lum(fa) - lum(fb)) / Math.max(lum(fb), 1) * 100).toFixed(1),
            // Over the pixels where either draws forest.
            grain: [+(acc.ga / Math.max(acc.gn, 1)).toFixed(2), +(acc.gb / Math.max(acc.gn, 1)).toFixed(2)],
            grainDiff: +((acc.ga - acc.gb) / Math.max(acc.gb, 1e-6) * 100).toFixed(1),
        };
    };
    await page.evaluate(k => window.__bandDensity(k), Number(process.env.BAND_DENSITY ?? 0));
    const report = [];
    for (const [s, point] of sites.entries()) {
        await page.evaluate(p => window.__bandPose(p), { point, height: 3000, pitch: 90, fov: FOV });
        await page.evaluate(() => window.__bandSettle());
        const ends = await page.evaluate(() => window.__bandEnds());
        for (const k of levels) {
            const trees = k < 0;
            const end = trees ? 300 : ends[k];
            if (!end || k + 1 >= ends.length) continue;
            for (const pitch of [90, PITCH]) {
                // (Straight down over the trees: from 240 m, so the view's corners stay nearer than where they fade.)
                const height = pitch === 90 ? (trees ? 240 : 0.9 * end) : (trees ? 250 : 0.9 * end) * Math.sin(PITCH * Math.PI / 180);
                await page.evaluate(p => window.__bandPose(p), { point, height, pitch, fov: FOV });
                const settled = await page.evaluate(() => window.__bandSettle());
                // The reference: no forest at all (no trees either, when they are compared).
                await page.evaluate(() => window.__bandOff(true));
                if (trees) await page.evaluate(() => window.__bandTrees(false));
                const O = await shot();
                // A: level k alone, or the trees alone; B: level k + 1 alone.
                if (trees) await page.evaluate(() => window.__bandTrees(true));
                else { await page.evaluate(() => window.__bandOff(false)); await page.evaluate(k => window.__bandSolo(k), k); }
                const A = await shot();
                if (trees) { await page.evaluate(() => window.__bandTrees(false)); await page.evaluate(() => window.__bandOff(false)); }
                await page.evaluate(k => window.__bandSolo(k), k + 1);
                const B = await shot();
                await page.evaluate(() => window.__bandSolo(-1));
                await page.evaluate(() => window.__bandTrees(true));
                const N = await shot();
                // Rows by their distance over flat ground: the hand-over band (0.75-1.0 of the end) when oblique; for
                // the trees 200-300 m.
                const t = Math.tan(FOV * Math.PI / 360);
                const rowDistance = y => height / Math.sin(PITCH * Math.PI / 180 + Math.atan(((y + 0.5) / SIZE * 2 - 1) * t));
                const near = trees ? 200 / 300 : 0.75;
                const rows = pitch === 90 ? () => true : y => { const d = rowDistance(y); return d >= near * end && d <= end; };
                const r = { site: s, level: k, pitch, end: Math.round(end), height: Math.round(height), settled, ...compare(A, B, O, rows) };
                report.push(r);
                console.log(JSON.stringify(r));
                if (out) for (const [name, img] of [['off', O], [trees ? 'trees' : `L${k}`, A], [`L${k + 1}`, B], ['all', N]]) {
                    await writeFile(path.join(out, `s${s}-h${k}-p${pitch}-${name}.png`), PNG.sync.write(img));
                }
            }
        }
    }
    // Coverage only between opaque representations (the trees, the crown levels): a statistical level blends its crowns
    // over the ground, so its faint pixels count as forest too; there the mean colour is the measure.
    const worst = report.reduce((m, r) => Math.max(m, Math.abs(r.meanDiff), r.level + 1 < 3 ? 100 * Math.abs(r.coverage[0] - r.coverage[1]) : 0), 0);
    const grainWorst = report.reduce((m, r) => Math.max(m, Math.abs(r.grainDiff)), 0);
    console.log(`worst: ${worst.toFixed(1)} % (mean luminance, or coverage points between opaque levels); grain ${grainWorst.toFixed(1)} %`);
    if (out) await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
} finally { await browser.close(); }
