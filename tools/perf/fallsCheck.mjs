// River falls against the drawn water (?falls=1): a random survey of the cascades (WaterService.cascadesNear), the
// camera over each until the river field has baked there, then at every step the field's level (riverField.js
// sampleRiverField: what the game draws) against the record's (what the curtain and the rock are placed from): at
// the lip (a curtain over or under the water) and in the pool below (a pool dry or perched).
//   node tools/perf/fallsCheck.mjs [COUNT=25] [SEED=1]   env: ORACLE, WAIT_MS (30000 at most per cascade)
/* global process */
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';

const count = Number(process.argv[2] ?? 25), seed = Number(process.argv[3] ?? 1);
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 960, height: 540 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 300)));
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&falls=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.gameEngine.waterService?.state === 'ready', { timeout: 300000, polling: 1000 });
const all = await p.evaluate(() => window.gameEngine.waterService.cascadesNear([0, 0, 1], 1e9).length);
// a seeded shuffle of the cascades' indices
const order = Array.from({ length: all }, (_, i) => i);
let h = seed * 2654435761 >>> 0;
for (let i = order.length - 1; i > 0; i--) { h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0; const j = h % (i + 1); [order[i], order[j]] = [order[j], order[i]]; }
const rows = [];
for (const index of order.slice(0, count)) {
    const row = await p.evaluate(async (index, waitMs) => {
        const ge = window.gameEngine, ws = ge.waterService, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        const c = ws.cascadesNear([0, 0, 1], 1e9)[index];
        const step0 = c.steps[0], dir = step0.dir, lvl = step0.lipLevel;
        const n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
        const side = n([dir[1], -dir[0], 0.3]);
        const cam = n(dir.map((x, k) => x + side[k] * 60 / R));
        ge.waterService.update?.({ x: o.x + cam[0] * (R + lvl + 120), y: o.y + cam[1] * (R + lvl + 120), z: o.z + cam[2] * (R + lvl + 120) });
        window.qtDiag.regional.useCamera({ position: { x: o.x + cam[0] * (R + lvl + 120), y: o.y + cam[1] * (R + lvl + 120), z: o.z + cam[2] * (R + lvl + 120) },
            target: { x: o.x + dir[0] * (R + lvl), y: o.y + dir[1] * (R + lvl), z: o.z + dir[2] * (R + lvl) }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
        const { sampleRiverField } = await import('/core/world/water/riverField.js');
        const field = () => ge.riverFieldService;
        const t0 = performance.now();
        while (performance.now() - t0 < waitMs) {
            const f = field();
            if (f?.pages?.size && c.steps.every(st => sampleRiverField(f.pages, f.layout, st.dir).found)) break;
            await new Promise(r => setTimeout(r, 500));
        }
        const f = field();
        const courseAt = (s) => {
            const k = Math.max(0, Math.min(c.course.length - 2, Math.floor((s - c.course[0].s) / 4)));
            const a = c.course[k], b2 = c.course[k + 1], t = Math.max(0, Math.min(1, (s - a.s) / (b2.s - a.s)));
            return { dir: n(a.dir.map((x, j) => x + (b2.dir[j] - x) * t)), level: a.level + (b2.level - a.level) * t };
        };
        // the course's own samples (every 4 m: a step lies inside one interval, so no interpolating across it)
        const before = (s) => c.course.filter(q => q.s <= s).at(-1) ?? c.course[0];
        const after = (s) => c.course.find(q => q.s >= s) ?? c.course.at(-1);
        const steps = c.steps.map(st => {
            // the last sample above the lip, the first in the pool below its foot
            const lip = before(st.s - 0.5), pool = after(st.s + st.length + 1.5);
            const fl = sampleRiverField(f.pages, f.layout, lip.dir), fp = sampleRiverField(f.pages, f.layout, pool.dir);
            return { drop: st.drop, found: fl.found && fp.found, lip: fl.W - lip.level, pool: fp.W - pool.level };
        });
        return { key: c.key, steps };
    }, index, Number(process.env.WAIT_MS ?? 30000));
    rows.push(row);
    console.log(JSON.stringify({ key: row.key, steps: row.steps.map(s => `${s.drop.toFixed(1)}m lip ${s.found ? s.lip.toFixed(2) : '-'} pool ${s.found ? s.pool.toFixed(2) : '-'}`) }));
}
const steps = rows.flatMap(r => r.steps).filter(s => s.found);
const stat = (xs) => { const a = xs.map(Math.abs).sort((x, y) => x - y); return { median: +a[a.length >> 1]?.toFixed(2), p90: +a[Math.floor(0.9 * (a.length - 1))]?.toFixed(2), max: +a[a.length - 1]?.toFixed(2), over05: a.filter(x => x > 0.5).length }; };
console.log(JSON.stringify({ cascades: rows.length, steps: steps.length, unbaked: rows.flatMap(r => r.steps).length - steps.length, lip: stat(steps.map(s => s.lip)), pool: stat(steps.map(s => s.pool)) }));
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
