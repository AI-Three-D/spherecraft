// Outcrops in the game (?outcrops=1, core/world/carve/outcrops.js): the camera at a site, the outcrops around it waited
// for, then the K nearest drawn ones looked at from downhill, close; and the carve state.
//   node tools/perf/outcropProbe.mjs FACE,U,V OUT_PREFIX [K=3]   env: ORACLE, DIST_M (120), UP_M (20), WAIT_MS (30000), BASELINE=1,
//   SITES (the URL's switches, default "&outcrops=1"; "&arches=1" looks through each arch along its opening)
/* global process */
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';
import fs from 'node:fs';

const [at, outPrefix, kArg = '3'] = process.argv.slice(2);
const [face, u, v] = at.split(',').map(Number);
const site = Array.from(faceUVToDir(face, u, v));
const baseline = process.env.BASELINE === '1';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}${baseline ? '' : (process.env.SITES ?? '&outcrops=1')}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui, .settings-panel, #settings { display: none !important; }' });

// Camera `dist` from a target direction, from `from` (a unit vector across the ground), `up` metres over the ground.
const pose = (target, from, dist, up) => p.evaluate(async (dir, from, dist, up) => {
    const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
    window._probeSampler ??= await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
    const n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
    dir = n(dir);
    const cam = n(dir.map((x, k) => x + from[k] * dist / R));
    const hs = await window._probeSampler.sampleDirsNatural(new Float32Array([...dir, 0, ...cam, 0]));
    const [g, gc] = hs.heights ?? hs;
    ge.setDayNightFrozen(true);
    const stars = ge.starSystem, body = stars.currentBody;
    stars.paused = true; stars.useGameTimeRotation = false;
    let rotation = body.currentRotation, best = Infinity;
    for (let k = 0; k < 360; k++) {
        body.currentRotation = k * Math.PI / 180;
        const sd = body.getStarDirection(stars.primaryStar).direction;
        const err = Math.abs(sd.x * dir[0] + sd.y * dir[1] + sd.z * dir[2] - 0.62);
        if (err < best) { best = err; rotation = body.currentRotation; }
    }
    body.currentRotation = rotation;
    // UP_M over the target's ground (below it for an arch's opening), never under the ground beneath the camera.
    const rc = R + Math.max(gc + 4, g + up);
    window.qtDiag.regional.useCamera({ position: { x: o.x + cam[0] * rc, y: o.y + cam[1] * rc, z: o.z + cam[2] * rc },
        target: { x: o.x + dir[0] * (R + g), y: o.y + dir[1] * (R + g), z: o.z + dir[2] * (R + g) }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
}, target, from, dist, up);

const state = () => p.evaluate(() => {
    const c = window.gameEngine.renderer?.terrainModule?.carve;
    return c ? { stats: c.stats, error: c.lastError, sites: c.features.filter(e => e.site).length, empty: c.features.filter(e => e.empty).length } : { carve: null };
});

await pose(site, [0, 0, 1], 300, 200);
let targets;
if (baseline) targets = JSON.parse(fs.readFileSync(`${outPrefix.replace(/-base$/, '')}.targets.json`, 'utf8'));
else {
    await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 30000) * 2));
    console.log(JSON.stringify(await state()));
    // The nearest drawn outcrops: their centre, and the way down their slope (from where to look up at them).
    targets = await p.evaluate(async (site, k) => {
        const c = window.gameEngine.renderer.terrainModule.carve, n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
        const drawn = new Set(c._drawn);
        const out = [];
        for (const e of c.features) {
            // Drawn or not yet (held while far): the camera going there draws it.
            if (!e.site || e.empty || !e.feature.ground) continue;
            const { feature: f, tree } = e, g = tree.fineGrid;
            const cube = (uu, vv) => { const s = uu * 2 - 1, t = vv * 2 - 1; return [[1, t, -s], [-1, t, s], [s, 1, -t], [s, -1, t], [s, t, 1], [-s, t, -1]][tree.face]; };
            const dirAt = (dx, dy) => n(cube((f.centre.x + dx / tree.fineMeters) / g, (f.centre.y + dy / tree.fineMeters) / g));
            // A field of knobs: its biggest knob.
            const big = f.values.knobs?.length ? f.values.knobs.reduce((a, b) => (b.height * b.along > a.height * a.along ? b : a)) : { x: 0, y: 0 };
            if (f.values.knobs && !f.values.knobs.length) continue;
            const centre = dirAt(big.x, big.y);
            // Downhill: the ground's slope over the patch (its measured ground).
            const gx = f.groundAt(big.x + 30, big.y) - f.groundAt(big.x - 30, big.y), gy = f.groundAt(big.x, big.y + 30) - f.groundAt(big.x, big.y - 30), l = Math.hypot(gx, gy) || 1;
            const down = dirAt(big.x - gx / l * 100, big.y - gy / l * 100).map((x, i) => x - centre[i]);
            // An arch: from one side along its opening, to see through it.
            const h = f.values.headingRad, through = h !== undefined ? dirAt(-Math.cos(h) * 100, -Math.sin(h) * 100).map((x, i) => x - centre[i]) : null;
            // A few of its measured values, to read with its picture.
            const info = Object.fromEntries(['kind', 'size', 'height', 'slopeS', 'bandD', 'proud', 'frontH', 'width', 'knobCount'].filter(key => typeof f.values[key] === 'number' || typeof f.values[key] === 'string')
                .map(key => [key, typeof f.values[key] === 'number' ? Math.round(f.values[key] * 100) / 100 : f.values[key]]));
            out.push({ centre, from: n(through ?? down), d: Math.acos(Math.min(1, centre[0] * site[0] + centre[1] * site[1] + centre[2] * site[2])), info });
        }
        return out.sort((a, b) => a.d - b.d).slice(0, k);
    }, site, Number(kArg));
    fs.writeFileSync(`${outPrefix}.targets.json`, JSON.stringify(targets));
}
for (const [i, t] of targets.entries()) {
    await pose(t.centre, t.from, Number(process.env.DIST_M ?? 120), Number(process.env.UP_M ?? 20));
    await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 30000)));
    await (await p.$('#gameCanvas')).screenshot({ path: `${outPrefix}-${i}.jpg`, type: 'jpeg', quality: 88 });
    console.log(JSON.stringify({ target: i, ...t.info, ...(await state()).stats }));
}
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
