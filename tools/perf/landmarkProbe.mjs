// A landmark in the game (?landmarks=1, core/world/carve/carveSystem.js): the camera taken to it, the feature waited
// for (surveyed, placed, measured), then screenshots of its carved reach from far and near, and the carve state.
//   node tools/perf/landmarkProbe.mjs LANDMARK_NUMBER OUT_PREFIX   (the number: position in the export's landmarks.json)
//   env: ORACLE (t18kcu9s), POSES (metres back,up[,1 to look across the valley], ";"-separated, default "1800,500;350,90"),
//   WAIT_MS (35000), SUN_UP, BASELINE=1: the same poses (from OUT_PREFIX.reach.json of a run with the landmark)
//   without landmarks, to compare against.
/* global process */
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';

const [numberArg, outPrefix] = process.argv.slice(2);
const oracle = process.env.ORACLE ?? 't18kcu9s';
const landmarks = JSON.parse(fs.readFileSync(new URL(`../erosion-oracle/game-data/${oracle}/landmarks.json`, import.meta.url), 'utf8')).landmarks;
const landmark = landmarks[Number(numberArg)];
const key = `${landmark.kind}/${landmark.index}`;
const pts = landmark.record.pts ?? [landmark.record.centre ?? landmark.record.dir];
const mid = pts[Math.floor(pts.length / 2)];
const poses = (process.env.POSES ?? '1800,500;350,90').split(';').map(p => p.split(',').map(Number));

const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
p.on('console', m => { if (m.type() === 'error' && !m.text().includes('404')) console.log('CONSOLE', m.text().slice(0, 400)); });
const baseline = process.env.BASELINE === '1';
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${oracle}${baseline ? '' : '&landmarks=1'}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui, .settings-panel, #settings { display: none !important; }' });

// Camera at a pose looking at a direction on the ground; the sun at SUN_UP over it.
const pose = (target, along, back, up) => p.evaluate(async (dir, along, back, up, sunUp) => {
    const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
    window._probeSampler ??= await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
    const n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
    dir = n(dir);
    let t = along ? n(along.map((x, k) => x - (along[0] * dir[0] + along[1] * dir[1] + along[2] * dir[2]) * dir[k])) : n([-dir[1], dir[0], 0]);
    const camDir = n(dir.map((x, k) => x - t[k] * back / R));
    const hs = await window._probeSampler.sampleDirsNatural(new Float32Array([...dir, 0, ...camDir, 0]));
    const [g, gc] = hs.heights ?? hs;
    const rc = R + Math.max(g, gc) + up;
    ge.setDayNightFrozen(true);
    const stars = ge.starSystem, body = stars.currentBody;
    stars.paused = true; stars.useGameTimeRotation = false;
    let rotation = body.currentRotation, best = Infinity;
    for (let k = 0; k < 360; k++) {
        body.currentRotation = k * Math.PI / 180;
        const sd = body.getStarDirection(stars.primaryStar).direction;
        const err = Math.abs(sd.x * dir[0] + sd.y * dir[1] + sd.z * dir[2] - sunUp);
        if (err < best) { best = err; rotation = body.currentRotation; }
    }
    body.currentRotation = rotation;
    window.qtDiag.regional.useCamera({ position: { x: o.x + camDir[0] * rc, y: o.y + camDir[1] * rc, z: o.z + camDir[2] * rc },
        target: { x: o.x + dir[0] * (R + g), y: o.y + dir[1] * (R + g), z: o.z + dir[2] * (R + g) }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
}, target, along, back, up, Number(process.env.SUN_UP ?? 0.62));

const state = () => p.evaluate(() => {
    const c = window.gameEngine.renderer?.terrainModule?.carve;
    if (!c) return { carve: null };
    return { stats: c.stats, error: c.lastError, landmarks: Object.fromEntries(c._landmarkState), features: c.features.map(e => {
        const f = e.feature, v = f.values;
        return { landmark: e.landmark, empty: !!e.empty, ground: !!f.ground, cut: !!f.cut, error: String(f.error ?? ''), distance: f.distanceM, drawn: !!f.cut?.drawn,
            segments: f.segments.length, root: e.tree.rootDepth, hole: [f.hole.width, f.hole.height], depth: v.depth, length: v.patchLength, sideRise: v.sideRise,
            height: v.height, rise: v.rise, walls: v.table ? [64, 128, 192].map(i => [v.table[i * 8 + 2], v.table[i * 8 + 3]].map(x => Math.round(x))) : undefined };
    }) };
});

let reach = null;
if (baseline) reach = JSON.parse(fs.readFileSync(`${outPrefix.replace(/-base$/, '')}.reach.json`, 'utf8'));
else {
// Above the record's middle: the landmark is placed within 8 km.
await pose(mid, null, 600, 1500);
await p.waitForFunction((key) => {
    const c = window.gameEngine.renderer?.terrainModule?.carve, state = c?._landmarkState.get(key);
    return c && (c.features.some(e => e.landmark === key && (e.feature.cut || e.feature.error)) || state === 'none' || state === 'failed');
}, { timeout: 120000, polling: 1000 }, key).catch(() => console.log('no feature placed in 120 s'));
const placed = await state();
console.log(JSON.stringify(placed));
if (!placed.features) { await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]); process.exit(1); }
// The carved reach: its centre and the direction it runs, from the feature itself.
reach = await p.evaluate((key) => {
    const c = window.gameEngine.renderer.terrainModule?.carve, e = c?.features.find(x => x.landmark === key && x.feature.cut);
    if (!e) return null;
    const { feature: f, tree } = e, v = f.values, g = tree.fineGrid;
    const n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
    const cube = (u, w) => { const s = u * 2 - 1, t = w * 2 - 1; return [[1, t, -s], [-1, t, s], [s, 1, -t], [s, -1, t], [s, t, 1], [-s, t, -1]][tree.face]; };
    const heading = v.heading ?? 0;
    const at = (sM, lM) => { const c0 = Math.cos(heading), s0 = Math.sin(heading), m = tree.fineMeters;
        return n(cube((f.centre.x + (c0 * sM - s0 * lM) / m) / g, (f.centre.y + (s0 * sM + c0 * lM) / m) / g)); };
    // Along its centre line, or across its patch where it has none (a cliff's).
    const lAt = sM => { if (!v.path) return 0; const k = Math.min(254.999, Math.max(0, (sM / v.patchLength + 0.5) * 255)), i = Math.floor(k); return v.path[i] + (v.path[i + 1] - v.path[i]) * (k - i); };
    // A wall's (a bluff's): its middle height on the ground within its hole, nearest the patch's centre; and downhill
    // there, where to look up at it from. Else the patch's centre and downhill over it.
    let wx = 0, wy = 0;
    if (v.top !== undefined && v.cells) {
        const n = f.hole.width, cellM = f.hole.latticeFine * tree.fineMeters, want = v.top - (v.anchorM ?? 0) - 0.5 * v.height - f.frame.heightM + (v.anchorM ?? 0);
        let best = Infinity;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            if (!v.cells[j * n + i]) continue;
            const x = (i + 0.5 - n / 2) * cellM, y = (j + 0.5 - n / 2) * cellM, miss = Math.abs(f.groundAt(x, y) - f.frame.heightM - want);
            const score = miss + 0.02 * Math.hypot(x, y);
            if (miss < 6 && score < best) { best = score; wx = x; wy = y; }
        }
    }
    const gx = f.groundAt(wx + 30, wy) - f.groundAt(wx - 30, wy), gy = f.groundAt(wx, wy + 30) - f.groundAt(wx, wy - 30), gl = Math.hypot(gx, gy) || 1;
    const pt = (sM, lM) => at(sM + wx, lM + wy);
    return { centre: pt(0, lAt(0)), ahead: pt(100, lAt(100)), side: pt(0, lAt(0) + 40), down: pt(-gx / gl * 100, -gy / gl * 100),
        contour: pt(-gy / gl * 100, gx / gl * 100) };
}, key);
if (reach) fs.writeFileSync(`${outPrefix}.reach.json`, JSON.stringify(reach));
}
if (reach) {
    const along = reach.ahead.map((x, k) => x - reach.centre[k]), across = reach.side.map((x, k) => x - reach.centre[k]);
    const down = reach.down ? reach.down.map((x, k) => reach.centre[k] - x) : along;
    // Along the wall, a little out from it (downhill): its overhang and hollows in profile.
    const contour = reach.contour ? reach.contour.map((x, k) => x - reach.centre[k] - 0.35 * (reach.down[k] - reach.centre[k])) : along;
    // A pose "back,up,side": side 1 looking across the valley at the wall on its left (from the right), side 2 up the
    // slope from below it (a wall's face), side 3 along the wall from beside it; else along.
    for (const [i, [back, up, side]] of poses.entries()) {
        await pose(reach.centre, side === 3 ? contour : side === 2 ? down : side ? across.map(x => -x) : along, back, up);
        await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 35000)));
        await (await p.$('#gameCanvas')).screenshot({ path: `${outPrefix}-${i}.jpg`, type: 'jpeg', quality: 88 });
        console.log(JSON.stringify({ pose: [back, up], ...(await state()) }));
    }
}
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
