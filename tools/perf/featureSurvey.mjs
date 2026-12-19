// The game at landform-feature records (tools/erosion-oracle/features/placement.py): a random sample of one kind, one
// game session, a screenshot per site looking along the feature, plus what the camera saw (ground, water).
//   node tools/perf/featureSurvey.mjs FEATURES_JSON KIND OUT_DIR [COUNT=8] [EXTRA_QUERY]
//   KIND: gorges | cliffs | waterfalls. env: ORACLE, SEED, BACK_M (default 450), UP_M (default 140), WAIT_MS (default 30000),
//   SUN_UP (0.62), MIN_SCORE (cliffs), INDICES (records by index, comma-separated, in place of a sample).
/* global process */
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';

const [file, kind, outDir, countArg = '8', extra = ''] = process.argv.slice(2);
const count = Number(countArg);
const records = JSON.parse(fs.readFileSync(file, 'utf8'))[kind];
const norm = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };
const sub = (a, b) => a.map((x, i) => x - b[i]);

/** Centre and the direction to look along, unit vectors. */
function siteOf(r) {
    if (kind === 'gorges') {
        const p = r.pts, mid = p[Math.floor(p.length / 2)];
        return { centre: norm(mid), along: norm(sub(p[Math.min(p.length - 1, Math.floor(p.length / 2) + 1)], p[Math.max(0, Math.floor(p.length / 2) - 1)])) };
    }
    return { centre: norm(r.centre ?? r.dir), along: null };
}

// A seeded sample, so a survey can be repeated.
let s = Number(process.env.SEED ?? 1) * 7919;
const rand = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
const pool = records.map((r, i) => ({ r, i })).filter(({ r }) => kind !== 'cliffs' || r.score >= Number(process.env.MIN_SCORE ?? 0));
const picked = process.env.INDICES ? process.env.INDICES.split(',').map(Number).map(i => ({ r: records[i], i })) : [];
while (!process.env.INDICES && picked.length < Math.min(count, pool.length)) {
    const k = Math.floor(rand() * pool.length);
    if (!picked.includes(pool[k])) picked.push(pool[k]);
}

fs.mkdirSync(outDir, { recursive: true });
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}${extra}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui, .settings-panel, #settings { display: none !important; }' });

const log = [];
for (const { r, i } of picked) {
    const site = siteOf(r);
    const seen = await p.evaluate(async (site, up, back, sunUp) => {
        const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        window._surveySampler ??= await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
        const dir = site.centre;
        // Look along the feature where it has a direction, else from the side the ground falls away to (downhill).
        let t = site.along;
        const tangent = v => { const d = v[0] * dir[0] + v[1] * dir[1] + v[2] * dir[2]; const w = v.map((x, k) => x - d * dir[k]); const l = Math.hypot(...w) || 1; return w.map(x => x / l); };
        const ring = [];
        if (!t) {
            const a = tangent([-dir[1], dir[0], 0.3]), c = [dir[1] * a[2] - dir[2] * a[1], dir[2] * a[0] - dir[0] * a[2], dir[0] * a[1] - dir[1] * a[0]];
            for (let k = 0; k < 8; k++) { const ang = k * Math.PI / 4, v = a.map((x, j) => x * Math.cos(ang) + c[j] * Math.sin(ang)); ring.push(v); }
            const pts = [dir, ...ring.map(v => dir.map((x, j) => x + v[j] * 150 / R))];
            const hs = await window._surveySampler.sampleDirsNatural(new Float32Array(pts.flatMap(q => { const l = Math.hypot(...q); return [q[0] / l, q[1] / l, q[2] / l, 0]; })));
            const h = hs.heights ?? hs;
            let best = 0; for (let k = 1; k < 8; k++) if (h[k + 1] < h[best + 1]) best = k;
            t = ring[best].map(x => -x);   // stand on the low side, look uphill at the wall
        } else t = tangent(t);
        const hs = await window._surveySampler.sampleDirsNatural(new Float32Array([...dir, 0]));
        const g = (hs.heights ?? hs)[0];
        const camDir = dir.map((x, k) => x - t[k] * back / R);
        const cl = Math.hypot(...camDir);
        const ch = await window._surveySampler.sampleDirsNatural(new Float32Array([camDir[0] / cl, camDir[1] / cl, camDir[2] / cl, 0]));
        const gc = (ch.heights ?? ch)[0];
        const rc = R + Math.max(gc, g) + up;
        const pos = { x: o.x + camDir[0] / cl * rc, y: o.y + camDir[1] / cl * rc, z: o.z + camDir[2] / cl * rc };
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
        window.qtDiag.regional.useCamera({ position: pos, target: { x: o.x + dir[0] * (R + g), y: o.y + dir[1] * (R + g), z: o.z + dir[2] * (R + g) },
            up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
        return { ground: g, cameraGround: gc };
    }, site, Number(process.env.UP_M ?? 140), Number(process.env.BACK_M ?? 450), Number(process.env.SUN_UP ?? 0.62));
    await new Promise(res => setTimeout(res, Number(process.env.WAIT_MS ?? 30000)));
    const out = path.join(outDir, `${kind}-${String(i).padStart(4, '0')}.jpg`);
    await (await p.$('#gameCanvas')).screenshot({ path: out, type: 'jpeg', quality: 85 });
    const entry = { index: i, record: { ...r, pts: r.pts ? r.pts.length : undefined }, ...seen, image: out };
    log.push(entry);
    console.log(JSON.stringify(entry));
}
fs.writeFileSync(path.join(outDir, `${kind}.json`), JSON.stringify(log, null, 1));
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
