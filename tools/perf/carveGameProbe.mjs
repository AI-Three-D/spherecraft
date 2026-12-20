// A carved feature in the game: places the camera at it, waits, screenshots, prints the carve system's state.
//   node tools/perf/carveGameProbe.mjs OUT.jpg FACE,U,V [GENERATOR=gorge] [EXTRA_QUERY] (env: ORACLE, UP_M, BACK_M, WAIT_MS, SUN_UP: the sun's height, the sine of its elevation, default 0.62; below 0 night; AZ: degrees around the site, from another side)
/* global process */
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';
const [out, at, gen = 'gorge', extra = ''] = process.argv.slice(2);
const [face, u, v] = at.split(',').map(Number);
const dir = Array.from(faceUVToDir(face, u, v));
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
p.on('console', m => { if (m.type() === 'error' && !m.text().includes('404')) console.log('CONSOLE', m.text().slice(0, 400)); });
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}&carve=${gen}&carveAt=${at}${extra}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.evaluate(async (dir, up, back, sunUp, az0) => {
    const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
    const s = await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
    let t = [-dir[1], dir[0], 0]; const tl = Math.hypot(...t) || 1; t = t.map(x => x / tl);
    // AZ degrees around the site's up: from another side.
    const az = az0 * Math.PI / 180, bt = [dir[1] * t[2] - dir[2] * t[1], dir[2] * t[0] - dir[0] * t[2], dir[0] * t[1] - dir[1] * t[0]];
    t = t.map((x, k) => x * Math.cos(az) + bt[k] * Math.sin(az));
    // Above the ground at the site and under the camera, whichever is higher.
    const camDir = (() => { const c = dir.map((x, k) => x - t[k] * back / R), l = Math.hypot(...c); return c.map(x => x / l); })();
    const hs = await s.sampleDirsNatural(new Float32Array([...dir, 0, ...camDir, 0]));
    const [g, gc] = hs.heights ?? hs;
    const r = R + Math.max(g, gc) + up;
    const pos = { x: o.x + camDir[0] * r, y: o.y + camDir[1] * r, z: o.z + camDir[2] * r };
    // the planet turned so the sun stands at the asked height over the site (daylight by default, as pose.mjs)
    ge.setDayNightFrozen(true);
    const stars = ge.starSystem, body = stars.currentBody;
    stars.paused = true; stars.useGameTimeRotation = false;
    let rotation = body.currentRotation, best = Infinity;
    for (let i = 0; i < 360; i++) {
        body.currentRotation = i * Math.PI / 180;
        const sd = body.getStarDirection(stars.primaryStar).direction;
        const err = Math.abs(sd.x * dir[0] + sd.y * dir[1] + sd.z * dir[2] - sunUp);
        if (err < best) { best = err; rotation = body.currentRotation; }
    }
    body.currentRotation = rotation;
    window.qtDiag.regional.useCamera({ position: pos, target: { x: o.x + dir[0] * (R + g), y: o.y + dir[1] * (R + g), z: o.z + dir[2] * (R + g) },
        up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
}, dir, Number(process.env.UP_M ?? 120), Number(process.env.BACK_M ?? 220), Number(process.env.SUN_UP ?? 0.62), Number(process.env.AZ ?? 0));
await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 40000)));
const state = await p.evaluate(() => {
    const ge = window.gameEngine;
    const terrain = ge.renderer?.terrainModule ?? null;
    const c = terrain?.carve;
    if (!c) return { carve: null, terrain: !!terrain, search: location.search };
    return c ? { stats: c.stats, error: c.lastError, feature: c.features.map(e => ({ ground: !!e.feature.ground, error: String(e.feature.error ?? ''),
        distance: e.feature.distanceM, drawn: !!e.feature.cut?.drawn, pieces: e.feature.pieces.size, segments: e.feature.segments.length })) } : { carve: null };
});
console.log(JSON.stringify(state));
await p.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui, .settings-panel, #settings { display: none !important; }' });
await (await p.$('#gameCanvas')).screenshot({ path: out, type: 'jpeg', quality: 88 });
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
