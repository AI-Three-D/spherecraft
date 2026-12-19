// Screenshots of the game at the validation sites (valley_lab/sites.json), as it is (mode 0) and with the
// erosion oracle's terrain (?planetCut=4): an aerial view and a ground-level view of each site.
//
//   node tools/erosion-oracle/game/preview.mjs OUT_DIR LEVEL_DIR GAME_SAMPLES_JSON [modes=0,4] [sites=all]
//
// Needs `python3 server.py` on port 8000, Chrome, and tools/erosion-oracle/game-data/current (exportAtlas.mjs).
// Cameras are placed on the oracle terrain the game draws (game-data/current: the planet and the site windows),
// so a view is the same pose in both modes, only lifted to clear each terrain (the game's own: LEVEL_DIR's
// samples of it).
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchTerrainLab, labUrl } from '../../neural-terrain/browser.mjs';
import { openLevel, openAtlas, sampleField } from './levelGrid.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const [out, levelDir, samplesJson, modesArg = '0,4', sitesArg = 'all'] = process.argv.slice(2);
if (!samplesJson) throw new Error('Usage: preview.mjs OUT_DIR LEVEL_DIR GAME_SAMPLES_JSON [modes] [sites]');
const modes = modesArg.split(',').map(Number);
// SITES_JSON: another site list of the same form (a spot to inspect); the validation sites by default
const allSites = JSON.parse(await readFile(process.env.SITES_JSON ?? join(here, '../../../valley_lab/sites.json'), 'utf8'));
const sites = sitesArg === 'all' ? allSites : allSites.filter(s => sitesArg.split(',').includes(s.id));
const { seaLevel, radius: R } = JSON.parse(await readFile(samplesJson, "utf8"));
const level = await openLevel(levelDir, seaLevel);
const atlas = await openAtlas(join(here, '../game-data/current'));
// mode 4: the oracle's ground as the game draws it, or the oracle lake's surface over it
const groundOf = mode => (mode === 4 ? d => Math.max(atlas.drawn(d), atlas.water(d)) : d => sampleField(level.hGame, d, level.N));

const add = (a, b, k = 1) => a.map((v, i) => v + b[i] * k);
const norm = a => { const l = Math.hypot(...a); return a.map(v => v / l); };
// Views, placed on the oracle's ground as the game draws it (atlas.drawn) so both modes share the pose (each mode lifts the camera to clear its
// own ground). aerial: `back` m behind the site centre, `rise` m above the ground, looking at the centre.
// ground: `rise` m above a slope within `reach` m of the centre, looking at a point 1.2-4 km away that the
// camera sees over the ground between them, chosen for the steepest drop: a look down into a valley.
// river: over the largest river within `reach` m of the centre (the oracle's rivers.json), `back` m upstream and
// `side` m beside it, `rise` m above the ground, looking `ahead` m downstream; bank: the same at walking height.
const VIEWS = [
    { name: 'aerial', back: 7000, rise: 3200, fov: 55 },
    { name: 'ground', reach: 3000, rise: 20, fov: 62 },
    { name: 'river', reach: 8000, back: 450, side: 160, rise: 140, ahead: 350, fov: 60 },
    { name: 'bank', reach: 8000, back: 120, side: 35, rise: 6, ahead: 400, fov: 70 },
];
const riverData = await readFile(join(here, '../game-data/current/rivers.json'), 'utf8').then(JSON.parse).catch(() => null);
const riverPoints = (riverData?.rivers ?? []).map(r => {
    const b = Buffer.from(r.pts, 'base64');
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
});

function frame(site) {
    const a = site.lat * Math.PI / 180, b = site.lon * Math.PI / 180, yaw = (site.yaw ?? 0) * Math.PI / 180;
    const up = [Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)];
    const east = [-Math.sin(b), 0, Math.cos(b)];
    const north = [-Math.sin(a) * Math.cos(b), Math.cos(a), -Math.sin(a) * Math.sin(b)];
    const heading = add(north.map(v => v * Math.cos(yaw)), east, Math.sin(yaw));
    const side = add(north.map(v => v * -Math.sin(yaw)), east, Math.cos(yaw));
    // the direction x m along the heading and y m to the side of the centre
    return { up, at: (x, y = 0) => norm(add(add(up, heading, x / R), side, y / R)) };
}

function viewPoints(site, view) {
    const f = frame(site);
    if (view.name === 'aerial') return { cam: f.at(-view.back), tgt: f.at(0), sunUp: f.up };
    if (view.name === 'river' || view.name === 'bank') {
        // the largest flow within reach (dry points with a point 3 on downstream)
        const centre = f.at(0), cosReach = Math.cos(view.reach / R);
        let best = null;
        for (const P of riverPoints) for (let k = 0; k + 3 < P.length / 8; k++) {
            const d = [P[k * 8], P[k * 8 + 1], P[k * 8 + 2]];
            if (P[k * 8 + 7] > 0 || d[0] * centre[0] + d[1] * centre[1] + d[2] * centre[2] < cosReach) continue;
            if (!best || P[k * 8 + 6] > best.q) best = { q: P[k * 8 + 6], P, k };
        }
        if (!best) return null;
        const { P, k } = best, at = i => [P[i * 8], P[i * 8 + 1], P[i * 8 + 2]];
        const d = at(k), down = norm(at(k + 3).map((v, i) => v - d[i]));
        const side = norm([d[1] * down[2] - d[2] * down[1], d[2] * down[0] - d[0] * down[2], d[0] * down[1] - d[1] * down[0]]);
        const cam = norm(d.map((v, i) => v + (-view.back * down[i] + view.side * side[i]) / R));
        const tgt = norm(d.map((v, i) => v + view.ahead * down[i] / R));
        return { cam, tgt, sunUp: f.up, river: { q: best.q, halfWidthM: P[k * 8 + 4] } };
    }
    const g = (x, y) => Math.max(seaLevel, atlas.drawn(f.at(x, y)));
    let best = { score: -Infinity, cam: [0, 0], tgt: [3000, 0] };
    for (let x = -view.reach; x <= view.reach; x += 250) for (let y = -view.reach; y <= view.reach; y += 250) {
        if (Math.hypot(x, y) > view.reach) continue;
        const eye = g(x, y) + view.rise;
        for (let r = 1200; r <= 4000; r += 400) for (let k = 0; k < 24; k++) {
            const t = k * Math.PI / 12, tx = x + r * Math.cos(t), ty = y + r * Math.sin(t);
            const low = g(tx, ty), drop = eye - low;
            if (drop / r <= best.score) continue;
            let clear = true;                     // the sight line stays 5 m above the ground
            for (let s = 0.1; s < 0.96 && clear; s += 0.05) clear = g(x + (tx - x) * s, y + (ty - y) * s) < eye - drop * s - 5;
            if (clear) best = { score: drop / r, cam: [x, y], tgt: [tx, ty] };
        }
    }
    return { cam: f.at(...best.cam), tgt: f.at(...best.tgt), sunUp: f.up };
}

function pose(site, view, ground) {
    const points = viewPoints(site, view);
    if (!points) return null;
    const { cam, tgt, sunUp } = points;
    const groundAt = d => Math.max(seaLevel, ground(d));
    // the camera clears the ground along its first 400 m of sight
    let camGround = groundAt(cam);
    for (let s = 50; s <= 400; s += 50) {
        const t = s / (Math.acos(Math.min(1, cam.reduce((m, v, i) => m + v * tgt[i], 0))) * R || 1);
        camGround = Math.max(camGround, groundAt(norm(add(cam.map(v => v * (1 - t)), tgt, t))) - s * 0.05);
    }
    const position = cam.map(v => v * (R + camGround + view.rise));
    const target = tgt.map(v => v * (R + groundAt(tgt)));
    return { position, target, up: cam, fov: view.fov, sunUp, groundM: camGround, river: points.river };
}

await mkdir(out, { recursive: true });
const browser = await launchTerrainLab();
const report = { level: levelDir, atlas: atlas.meta.source, windows: (atlas.meta.windows ?? []).map(w => `${w.site}/${w.level}`),
    views: VIEWS, runs: {} };
try {
    for (const mode of modes) {
        const page = await browser.newPage();
        const errors = [], failed = [];
        page.on('pageerror', e => errors.push(e.message));
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
        page.on('response', r => { if (r.status() >= 400) failed.push({ status: r.status(), url: r.url() }); });
        await page.evaluateOnNewDocument(() => {
            const original = GPUAdapter.prototype.requestDevice;
            window.previewGpuErrors = [];
            GPUAdapter.prototype.requestDevice = async function (...args) {
                const device = await original.apply(this, args);
                device.addEventListener('uncapturederror', e => {
                    if (window.previewGpuErrors.length < 12) window.previewGpuErrors.push(e.error.message);
                });
                return device;
            };
        });
        await page.setViewport({ width: 1320, height: 820, deviceScaleFactor: 1 });
        const url = new URL('../planet/index.html', labUrl);
        url.searchParams.set('detail', 'high');   // past the start screen (planet/detailLevels.js)
        url.searchParams.set('labNoClouds', '1');
        if (mode) url.searchParams.set('planetCut', String(mode));
        const run = report.runs[mode] = { url: url.href, shots: [] };
        try {
            await page.bringToFront();
            await page.goto(url, { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer
                && window.qtDiag?.regional?.camera?.(), { timeout: 240000 });
            await page.waitForFunction(() => window.gameEngine.getLoadingStatus()?.complete, { timeout: 240000 });
            run.runtimeMode = await page.evaluate(() => window.gameEngine.terrainGenerator.regionalTerrain?.planetCutMode ?? 0);
            await page.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui { display: none !important; }' });
            for (const site of sites) for (const view of VIEWS) {
                const p = pose(site, view, groundOf(mode));
                if (!p) { console.log(mode, site.id, view.name, 'no river within reach'); continue; }
                const t0 = Date.now();
                await page.evaluate((p) => {
                    const engine = window.gameEngine;
                    engine.setDayNightFrozen(true);
                    const stars = engine.starSystem, body = stars.currentBody;
                    stars.paused = true;
                    stars.useGameTimeRotation = false;
                    let rotation = body.currentRotation, best = Infinity;
                    for (let i = 0; i < 360; i++) {
                        body.currentRotation = i * Math.PI / 180;
                        const s = body.getStarDirection(stars.primaryStar).direction;
                        const e = Math.abs(s.x * p.sunUp[0] + s.y * p.sunUp[1] + s.z * p.sunUp[2] - .62);
                        if (e < best) { best = e; rotation = body.currentRotation; }
                    }
                    body.currentRotation = rotation;
                    const o = engine.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
                    const v = (a) => ({ x: o.x + a[0], y: o.y + a[1], z: o.z + a[2] });
                    window.qtDiag.regional.useCamera({ position: v(p.position), target: v(p.target),
                        up: { x: p.up[0], y: p.up[1], z: p.up[2] }, fov: p.fov });
                }, p);
                await new Promise(r => setTimeout(r, 1500));
                const settled = await page.waitForFunction(() => {
                    const s = window.gameEngine?.renderer?.getInitialLoadStatus();
                    return s?.visibleTiles > 0 && s?.residentVisibleRatio >= .98 && s?.exactVisibleRatio >= .98;
                }, { timeout: 90000 }).then(() => true, () => false);
                await new Promise(r => setTimeout(r, 3500));
                const file = `${site.id}-${view.name}-mode${mode}.jpg`;
                await (await page.$('#gameCanvas')).screenshot({ path: join(out, file), type: 'jpeg', quality: 90 });
                run.shots.push({ site: site.id, view: view.name, file, settled, seconds: (Date.now() - t0) / 1000,
                    cameraGroundM: p.groundM, cameraDir: p.up, cameraHeightM: p.groundM + view.rise, river: p.river, gpuErrors: await page.evaluate(() => window.previewGpuErrors.slice()),
                    water: await page.evaluate(() => {
                        const s = window.gameEngine.waterService, f = window.gameEngine.riverFieldService;
                        return s && { state: s.state, lakes: s.lakes?.length, rivers: s.riverRecs?.size, oracle: s._oracleLakes ? (({ lakes, rivers, urls, cap, publishes }) => ({ lakes, rivers, urls, cap, publishes, resident: s.lakes?.length }))(s._oracleLakes) : null,
                            riverField: f ? { stage: f.stage ?? null, error: f.lastError?.message ?? f.lastError ?? null, pages: f.pages?.length ?? null } : null };
                    }) });
                console.log(mode, site.id, view.name, settled ? 'settled' : 'NOT settled', ((Date.now() - t0) / 1000).toFixed(1) + 's');
            }
        } catch (error) {
            run.error = error.message;
            console.error(mode, error.message);
        } finally {
            run.errors = errors.slice(0, 20);
            run.failedRequests = failed.slice(0, 20);
            await writeFile(join(out, 'preview.json'), JSON.stringify(report, null, 2) + '\n');
            await page.close();
        }
    }
} finally {
    await browser.close();
}
