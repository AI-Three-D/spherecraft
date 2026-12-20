// River falls in the game (?falls=1, core/world/hydrology/riverFeatures.js baked into the oracle's river records): the
// camera downstream of each fall, looking up at it; and the same without the falls (BASELINE=1).
//   node tools/perf/fallProbe.mjs FALLS_JSON OUT_PREFIX [INDICES=0,1,2]   FALLS_JSON: [{ dir, down }] (unit direction of
//   the lip, a vector downstream);  env: ORACLE, DIST_M (45), UP_M (6), WAIT_MS (25000), BASELINE=1, EXTRA (URL switches),
//   SIDE=1 (from beside the river, square to it), DEBUG_MODES=12,11 (the water's debug views too)
/* global process */
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import fs from 'node:fs';

const [file, outPrefix, idx = '0,1,2'] = process.argv.slice(2);
const falls = JSON.parse(fs.readFileSync(file, 'utf8'));
const baseline = process.env.BASELINE === '1';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}${baseline ? '' : '&falls=1'}${process.env.EXTRA ?? ''}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui, .settings-panel, #settings { display: none !important; }' });
for (const i of idx.split(',').map(Number)) {
    const f = falls[i];
    await p.evaluate(async (dir, down, dist, up, side) => {
        const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        window._probeSampler ??= await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
        const n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
        dir = n(dir);
        if (side) down = [dir[1] * down[2] - dir[2] * down[1], dir[2] * down[0] - dir[0] * down[2], dir[0] * down[1] - dir[1] * down[0]];
        const dl = Math.hypot(...down), cam = n(dir.map((x, k) => x + down[k] / dl * dist / R));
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
        const rc = R + gc + up;
        window.qtDiag.regional.useCamera({ position: { x: o.x + cam[0] * rc, y: o.y + cam[1] * rc, z: o.z + cam[2] * rc },
            target: { x: o.x + dir[0] * (R + g - 4), y: o.y + dir[1] * (R + g - 4), z: o.z + dir[2] * (R + g - 4) }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
    }, f.dir, f.down, Number(process.env.DIST_M ?? 45), Number(process.env.UP_M ?? 6), process.env.SIDE === '1');
    await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 25000)));
    await (await p.$('#gameCanvas')).screenshot({ path: `${outPrefix}-${i}.jpg`, type: 'jpeg', quality: 88 });
    // DEBUG_MODES=12,11: also the water's debug views (gameEngine.setWaterDebugMode: 11 speed, 12 foam, 13 turbulence)
    for (const mode of (process.env.DEBUG_MODES ?? '').split(',').filter(Boolean).map(Number)) {
        await p.evaluate(m => window.gameEngine.setWaterDebugMode(m), mode);
        await new Promise(r => setTimeout(r, 1500));
        await (await p.$('#gameCanvas')).screenshot({ path: `${outPrefix}-${i}-d${mode}.jpg`, type: 'jpeg', quality: 88 });
        await p.evaluate(() => window.gameEngine.setWaterDebugMode(0));
    }
    const carve = await p.evaluate(() => { const c = window.gameEngine.renderer?.terrainModule?.carve; return c ? { ...c.stats, error: c.lastError ? String(c.lastError.message ?? c.lastError).slice(0, 200) : null, falls: c.features.filter(e => e.fall).length } : null; });
    const white = await p.evaluate(() => window.gameEngine.whitewater?.summary?.() ?? null);
    console.log(JSON.stringify({ fall: i, drop: f.drop, q: f.q, hw: f.hw, carve, white }));
}
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
