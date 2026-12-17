/* global process */
// Forest visual + GPU-cost review at fixed poses, forest on against forest off in the same session.
// Start the game server, then: node tools/perf/forest/bench.mjs OUTPUT_DIR [poseNames,comma,separated]
// FOREST_REVIEW_URL (default http://127.0.0.1:8780), CHROME_PATH, FOREST_QUERY (extra query, e.g. "biome=earth").
// Timings are fenced frames (tools/perf/terrainDetail/scene.js): one frame alone on the GPU, first pass begin to
// last pass end. "forestMs" is the on-off difference of the median spans; per-pass medians of the forest's own
// labelled passes are listed too.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const [out, only] = process.argv.slice(2);
if (!out) throw new Error('Provide an output directory');
await mkdir(out, { recursive: true });
const url = new URL('/wizard_game/standalone.html', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8780');
url.searchParams.set('forest', '1');
for (const [k, v] of new URLSearchParams(process.env.FOREST_QUERY ?? '')) url.searchParams.set(k, v);
const dir = JSON.parse(process.env.FOREST_DIR ?? '[-0.47547777,0.08958277,-0.87515474]');
const sun = Number(process.env.FOREST_SUN ?? 0.55);
// toSun: bearing relative to the sun's azimuth (0 looks into the sun, 180 away from it).
const POSES = [
    { name: 'floor-backlit', dir, eye: 1.7, down: -0.05, toSun: 25, sun },
    { name: 'floor-side', dir, eye: 1.7, down: 0.02, toSun: 100, sun },
    { name: 'low-aerial', dir, eye: 70, down: 0.55, toSun: 150, sun },
    { name: 'aircraft', dir, eye: 600, down: 0.45, toSun: 150, sun },
    { name: 'high', dir, eye: 4000, down: 0.7, toSun: 150, sun },
    { name: 'orbit', dir, eye: 40000, down: 2.5, toSun: 150, sun },
    // The user's views (2026-11-29 screenshots): river meadow at about 300 m, lower, and the hills.
    { name: 'user-aerial', position: [-122857.3, -20014.7, 43592.7], target: [-122762.8, -20164.4, 43307.8], sun },
    { name: 'user-low', position: [-122794.2, -20077.8, 43458.5], target: [-122699.6, -20227.5, 43173.6], sun },
    { name: 'user-hills', position: [-124150.9, -20299.7, 43938.6], target: [-123953.5, -20510.6, 43768.3], sun },
    { name: 'user-floor', position: [-122794.2, -20077.8, 43458.5], target: [-122699.6, -20227.5, 43173.6], ground: 1.7, sun },
    // The user's shore forest (2026-11-29 14:13): far (a section went missing) and near.
    { name: 'shore-far', position: [-128529.5, -14743.3, 30316.0], target: [-128523.7, -14744.1, 30312.1], sun },
    { name: 'shore-near', position: [-128076.9, -14691.4, 30209.3], target: [-128071.0, -14692.2, 30205.4], sun },
    // Climbing over the hills: the canopy mesh into the baked canopy.
    { name: 'climb-5k', dirFrom: [-124150.9, -20299.7, 43938.6], eye: 5000, down: 0.6, toSun: 150, sun },
    { name: 'climb-15k', dirFrom: [-124150.9, -20299.7, 43938.6], eye: 15000, down: 0.7, toSun: 150, sun },
    { name: 'climb-30k', dirFrom: [-124150.9, -20299.7, 43938.6], eye: 30000, down: 0.8, toSun: 150, sun },
    { name: 'climb-60k', dirFrom: [-124150.9, -20299.7, 43938.6], eye: 60000, down: 1.2, toSun: 150, sun },
    // The user's boxes (2026-11-29 19:05): near trees seen across a meadow.
    { name: 'user-meadow', position: [-122969.8, -18107.5, 43634.5], target: [-122972.1, -18102.0, 43630.6], sun },
    // Low over the meadow toward the stands 300-600 m off (the trees' hand-over to the canopy mesh), and from 20 m.
    { name: 'meadow-far', position: [-122969.8, -18107.5, 43634.5], target: [-122972.1, -18102.0, 43630.6], toSun: 200, sun },
    { name: 'meadow-20m', dirFrom: [-122969.8, -18107.5, 43634.5], eye: 20, down: 0.05, toSun: 60, sun },
    // On the floor of the large shore forest: deep inside, toward the sun and across it (the forest air's thickness).
    { name: 'deep-floor', dirFrom: [-128300, -14720, 30260], eye: 1.7, down: -0.08, toSun: 25, sun },
    { name: 'deep-floor-side', dirFrom: [-128300, -14720, 30260], eye: 1.7, down: -0.08, toSun: 110, sun },
    // A descent over the shore forest, same bearing: every LOD hand-over in one series.
    ...[3000, 1500, 800, 450, 250, 120, 50].map(eye => ({ name: `descent-${eye}`, dirFrom: [-128300, -14720, 30260], eye, down: 0.75, toSun: 150, sun })),
    ...[25000, 35000, 42000, 52000].map(eye => ({ name: `ascent-${eye}`, dirFrom: [-128300, -14720, 30260], eye, down: 1.0, toSun: 150, sun })),
    // Into the nearest stand along the user's low view: the first place with trees all about (forest floor).
    { name: 'user-stand', position: [-122794.2, -20077.8, 43458.5], target: [-122699.6, -20227.5, 43173.6], ground: 1.7, walk: true, toSun: 20, sun },
    { name: 'user-stand-side', position: [-122794.2, -20077.8, 43458.5], target: [-122699.6, -20227.5, 43173.6], ground: 1.7, walk: true, toSun: 110, sun },
];
const poses = only ? POSES.filter(p => only.split(',').includes(p.name)) : POSES;
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
const report = { url: url.href, cases: [], errors: [] };
try {
    const page = await browser.newPage();
    page.on('pageerror', e => report.errors.push(String(e)));
    page.on('console', m => {
        const s = m.text();
        if ((m.type() === 'error' && !s.startsWith('Failed to load resource:')) || /forest unavailable|device lost/i.test(s)) report.errors.push(s);
        if (/\[forest\]/i.test(s)) console.log('page:', s);
    });
    await page.setViewport({ width: 1280, height: 760, deviceScaleFactor: 1 });
    for (const file of ['../lakeRecovery/pageInstrument.js', '../terrainDetail/gpuTimer.js']) {
        await page.evaluateOnNewDocument(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete, { timeout: 480000, polling: 500 });
    report.setup = await page.evaluate(() => {
        const g = window.gameEngine, a = g.renderer.backend.adapter?.info;
        return { error: g.getLoadingStatus().error, forest: !!g.renderer.quadtreeTerrainRenderer?.forest,
            gpu: { vendor: a?.vendor, architecture: a?.architecture }, timestamps: window.__gpuTimer.supported };
    });
    if (report.setup.error || !report.setup.forest) throw new Error(`Game or forest failed: ${JSON.stringify(report.setup)}`);
    await page.addStyleTag({ content: 'body > *:not(#gameCanvas){visibility:hidden !important}' });
    await page.evaluate(() => {
        const g = window.gameEngine, w = g.renderer.weatherController;
        w._pickNewWeatherTarget = () => {};
        w.setWeather('clear', true);
        g.gameTime.setFrozen(true);
        Object.assign(g.adaptiveQuality.rendering.adaptive, { stationaryPixelRatio: 1, motionPixelRatio: 1, fastMotionPixelRatio: 1 });
    });
    for (const pose of poses) {
        console.log('pose', pose.name);
        const scene = await page.evaluate(async pose => {
            const { setPose } = await import('/tools/perf/biomeLandscape/scene.js');
            if (pose.dirFrom) {
                const o = window.gameEngine.planetConfig.origin;
                const v = pose.dirFrom.map((x, i) => x - [o.x, o.y, o.z][i]); const l = Math.hypot(...v);
                pose = { ...pose, dir: v.map(x => x / l) };
            }
            if (pose.walk) {
                // Step along the view on the ground until trees stand all about (the placement's near count).
                const g = window.gameEngine, o = g.planetConfig.origin;
                const up0 = pose.position.map((v, i) => v - [o.x, o.y, o.z][i]); const l0 = Math.hypot(...up0);
                const d0 = up0.map(x => x / l0);
                const fwd0 = pose.target.map((v, i) => v - pose.position[i]); const f0 = fwd0.reduce((a, x, i) => a + x * d0[i], 0);
                const lv = fwd0.map((x, i) => x - d0[i] * f0); const ll = Math.hypot(...lv);
                for (let step = 1; step <= 24; step++) {
                    const at = pose.position.map((v, i) => v + lv[i] / ll * step * 40);
                    window.__forestWalk = { at, step };
                    const p2 = { ...pose, position: at, target: at.map((v, i) => v + lv[i] / ll * 50), walk: false };
                    const up = at.map((v, i) => v - [o.x, o.y, o.z][i]); const l = Math.hypot(...up); const dir = up.map(x => x / l);
                    const [h] = await g.waterService._sampler.sampleDirsNatural(new Float32Array([...dir, 0]));
                    const pos = dir.map((x, i) => [o.x, o.y, o.z][i] + x * (g.planetConfig.radius + h + pose.ground));
                    window.qtDiag.regional.useCamera({ position: { x: pos[0], y: pos[1], z: pos[2] }, target: { x: pos[0] + lv[0], y: pos[1] + lv[1], z: pos[2] + lv[2] }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 68 });
                    await new Promise(r => setTimeout(r, 900));
                    const st = await g.renderer.quadtreeTerrainRenderer.forest.stats();
                    if ((st?.near ?? 0) >= 28) { pose = { ...p2, position: at }; break; }
                }
            }
            if (pose.ground && pose.position) {
                const g = window.gameEngine, o = g.planetConfig.origin;
                const up = pose.position.map((v, i) => v - [o.x, o.y, o.z][i]); const l = Math.hypot(...up);
                const dir = up.map(x => x / l);
                const fwd = pose.target.map((v, i) => v - pose.position[i]); const fl = fwd.reduce((a, x, i) => a + x * dir[i], 0);
                const level = fwd.map((x, i) => x - dir[i] * fl);
                const [h] = await g.waterService._sampler.sampleDirsNatural(new Float32Array([...dir, 0]));
                const pos = dir.map((x, i) => [o.x, o.y, o.z][i] + x * (g.planetConfig.radius + h + pose.ground));
                pose = { ...pose, position: pos, target: pos.map((v, i) => v + level[i] * 3 + dir[i] * 15) };
            }
            let result = await setPose(pose);
            if (pose.toSun !== undefined) {
                const g = window.gameEngine, o = g.planetConfig.origin;
                const s = g.renderer.quadtreeTerrainRenderer.uniformManager.uniforms.sunLightDirection.value;
                const up = result.position.map((v, i) => v - [o.x, o.y, o.z][i]);
                const ul = Math.hypot(...up); for (let i = 0; i < 3; i++) up[i] /= ul;
                const ex = [up[2], 0, -up[0]], el = Math.hypot(...ex); for (let i = 0; i < 3; i++) ex[i] /= el;
                const north = [up[1] * ex[2] - up[2] * ex[1], up[2] * ex[0] - up[0] * ex[2], up[0] * ex[1] - up[1] * ex[0]];
                const sv = [s.x, s.y, s.z];
                const bearing = Math.atan2(sv.reduce((a, x, i) => a + x * ex[i], 0), sv.reduce((a, x, i) => a + x * north[i], 0)) * 180 / Math.PI;
                result = await setPose({ ...pose, bearing: bearing + pose.toSun });
            }
            await new Promise(r => setTimeout(r, 2500));
            return result;
        }, pose);
        await page.screenshot({ path: path.join(out, `${pose.name}.png`) });
        // FOREST_ECO_DEBUG=2 (realized cover), 1 (suitability), 7 (status): the ecology field's debug view as well.
        if (process.env.FOREST_ECO_DEBUG) {
            await page.evaluate(m => { window.gameEngine.renderer.quadtreeTerrainRenderer.pass.ecologyDebug = m; }, Number(process.env.FOREST_ECO_DEBUG));
            await new Promise(r => setTimeout(r, 600));
            await page.screenshot({ path: path.join(out, `${pose.name}-eco${process.env.FOREST_ECO_DEBUG}.png`) });
            await page.evaluate(() => { window.gameEngine.renderer.quadtreeTerrainRenderer.pass.ecologyDebug = 0; });
        }
        const measure = () => page.evaluate(async () => {
            const { fencedFrames } = await import('/tools/perf/terrainDetail/scene.js');
            return fencedFrames(16, 6);
        });
        const setForest = on => page.evaluate(on => {
            const f = window.gameEngine.renderer.quadtreeTerrainRenderer.forest;
            if (f.setEnabled) f.setEnabled(on); else f.enabled = on;
        }, on);
        if (process.env.FOREST_COMPARE) {
            // Trees alone against the canopy mesh alone over the same ground: their mean colours where both show forest.
            const mode = async m => {
                await page.evaluate(m => {
                    const f = window.gameEngine.renderer.quadtreeTerrainRenderer.forest;
                    f._saved ??= { layer: f.canopyLayer, drawTrees: f._drawTrees, fadeStart: f.config.fadeStart, reach: f.config.reach };
                    const S = f._saved;
                    f.canopyLayer = S.layer; f._drawTrees = S.drawTrees; f.config.fadeStart = S.fadeStart; f.config.reach = S.reach; f.setEnabled(true);
                    if (m === 'off') f.setEnabled(false);
                    if (m === 'trees') { f.canopyLayer = null; f.config.fadeStart = S.reach - 0.1; }
                    if (m === 'canopy') { f._drawTrees = () => {}; f.config.fadeStart = -2; f.config.reach = -1; }
                }, m);
                await new Promise(r => setTimeout(r, 1200));
                const file = path.join(out, `${pose.name}-${m}.png`);
                await page.screenshot({ path: file });
                return file;
            };
            const files = { off: await mode('off'), trees: await mode('trees'), canopy: await mode('canopy') };
            await mode('normal');
            const { readFile: rf } = await import('node:fs/promises');
            const b64 = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([k, f]) => [k, (await rf(f)).toString('base64')])));
            const cmp = await page.evaluate(async b64 => {
                const load = src => new Promise(res => { const im = new Image(); im.onload = () => res(im); im.src = 'data:image/png;base64,' + src; });
                const ims = {}; for (const k of Object.keys(b64)) ims[k] = await load(b64[k]);
                const w = ims.off.width, h = ims.off.height, c = document.createElement('canvas'); c.width = w; c.height = h;
                const ctx = c.getContext('2d');
                const px = k => { ctx.drawImage(ims[k], 0, 0); return ctx.getImageData(0, 0, w, h).data; };
                const off = px('off'), trees = px('trees'), canopy = px('canopy');
                const diff = (a, i) => Math.abs(a[i] - off[i]) + Math.abs(a[i + 1] - off[i + 1]) + Math.abs(a[i + 2] - off[i + 2]);
                const sum = { trees: [0, 0, 0], canopy: [0, 0, 0] }; let n = 0;
                for (let i = 0; i < off.length; i += 4) {
                    if (diff(trees, i) < 24 || diff(canopy, i) < 24) continue;
                    n++; for (let j = 0; j < 3; j++) { sum.trees[j] += trees[i + j]; sum.canopy[j] += canopy[i + j]; }
                }
                return { pixels: n, trees: sum.trees.map(x => +(x / Math.max(n, 1)).toFixed(1)), canopy: sum.canopy.map(x => +(x / Math.max(n, 1)).toFixed(1)) };
            }, b64);
            console.log(JSON.stringify({ pose: pose.name, compare: cmp }));
            continue;
        }
        if (process.env.FOREST_SHOTS_ONLY) { console.log(JSON.stringify({ pose: pose.name, settled: scene.settled, shotOnly: true })); continue; }
        // Alternate on and off three times; medians of the per-run median spans (other GPU work drifts).
        const ons = [], offs = [];
        let on, off;
        for (let r = 0; r < 3; r++) {
            const a = await measure(); ons.push(a.gpuSpanMs?.median); on ??= a;
            await setForest(false);
            const b = await measure(); offs.push(b.gpuSpanMs?.median); off ??= b;
            await setForest(true);
        }
        const med = a => a.filter(Number.isFinite).sort((x, y) => x - y)[1] ?? a[0];
        on = { ...on, gpuSpanMs: { median: med(ons), runs: ons } };
        off = { ...off, gpuSpanMs: { median: med(offs), runs: offs } };
        if (process.env.FOREST_SHOT_OFF) {
            await setForest(false);
            await new Promise(r => setTimeout(r, 400));
            await page.screenshot({ path: path.join(out, `${pose.name}-off.png`) });
            await setForest(true);
        }
        if (process.env.FOREST_CANOPY_DEBUG) {
            const dbg = await page.evaluate(async k => window.gameEngine.renderer.quadtreeTerrainRenderer.forest.canopyLayer.debugLevel(k), Number(process.env.FOREST_CANOPY_DEBUG));
            console.log(`canopy level ${process.env.FOREST_CANOPY_DEBUG}: none ${dbg.none} canopy ${dbg.canopy} span ${dbg.span}\n${dbg.map}`);
        }
        if (process.env.FOREST_PARTS) {
            // Forest on with one part left out at a time: what each costs (fenced spans, medians).
            const parts = {};
            for (const part of ['impostors', 'meshes', 'canopy', 'air', 'shadows']) {
                await page.evaluate(part => {
                    const f = window.gameEngine.renderer.quadtreeTerrainRenderer.forest;
                    f._partsSaved ??= { drawBucket: f._drawBucket.bind(f), layer: f.canopyLayer, air: f.atmosphere, cascades: f._cascades.bind(f) };
                    const S = f._partsSaved;
                    f._drawBucket = S.drawBucket; f.canopyLayer = S.layer; f.atmosphere = S.air;
                    if (part === 'impostors') f._drawBucket = (p, b, k) => { if (!f._bucketKinds[b].impostor || b >= 4 * f.archetypeCount) S.drawBucket(p, b, k); };
                    if (part === 'meshes') f._drawBucket = (p, b, k) => { if (f._bucketKinds[b].impostor || b >= 4 * f.archetypeCount) S.drawBucket(p, b, k); };
                    if (part === 'canopy') f.canopyLayer = null;
                    if (part === 'air') f.atmosphere = null;
                    if (part === 'shadows') f._drawBucket = (p, b, k) => { if (b < 4 * f.archetypeCount) S.drawBucket(p, b, k); };
                }, part);
                const m = await measure();
                parts[part] = +(on.gpuSpanMs.median - m.gpuSpanMs.median).toFixed(2);
            }
            await page.evaluate(() => {
                const f = window.gameEngine.renderer.quadtreeTerrainRenderer.forest, S = f._partsSaved;
                f._drawBucket = S.drawBucket; f.canopyLayer = S.layer; f.atmosphere = S.air;
            });
            console.log(JSON.stringify({ pose: pose.name, partsMs: parts }));
        }
        const stats = await page.evaluate(async () => {
            const q = window.gameEngine.renderer.quadtreeTerrainRenderer;
            const s = await q.forest.stats?.() ?? null;
            const cells = q._obstacles ? await q._obstacles.readBack() : [];
            const discs = cells.flatMap(c => c.discs ?? []);
            const kinds = {}; for (const d of discs) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
            return s && { ...s, obstacles: { cells: cells.length, discs: discs.length, kinds, sample: discs.slice(0, 2), overflow: cells.reduce((a, c) => a + (c.overflow ?? 0), 0) } };
        });
        const forestPasses = Object.fromEntries(Object.entries(on.passGpuMs).filter(([k]) => /forest|hi-?z/i.test(k)).map(([k, v]) => [k, v.median]));
        const row = { pose: pose.name, settled: scene.settled, onMs: on.gpuSpanMs?.median, offMs: off.gpuSpanMs?.median,
            forestMs: on.gpuSpanMs && off.gpuSpanMs ? +(on.gpuSpanMs.median - off.gpuSpanMs.median).toFixed(2) : null, forestPasses, stats };
        report.cases.push({ ...row, scene, on, off });
        console.log(JSON.stringify(row));
    }
    report.gpuErrors = await page.evaluate(() => window.__lr.gpuErrors);
    if (report.gpuErrors.length) console.log('gpu errors', report.gpuErrors.slice(0, 5));
} catch (error) {
    report.errors.push(String(error?.stack ?? error));
    process.exitCode = 1;
} finally {
    await writeFile(path.join(out, 'bench.json'), JSON.stringify(report, null, 2));
    if (report.errors.length) console.log('errors', report.errors.slice(0, 8));
    await browser.close();
}
