// Flat ground near a place: the game's natural heights on a grid round FACE,U,V, each cell's relief (max - min over
// a patch of PATCH_M), the flattest few printed (for placing features that want plains: buttes, mesas).
//   node tools/perf/flatScan.mjs FACE,U,V [SPAN_M=12000] [STEP_M=300] [PATCH_M=600]   (env ORACLE)
/* global process */
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';
const [at, span = 12000, step = 300, patch = 600] = process.argv.slice(2);
const [face, u, v] = at.split(',').map(Number);
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis'] });
const p = await b.newPage();
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete, { timeout: 300000, polling: 1000 });
const out = await p.evaluate(async (face, u, v, span, step, patch) => {
    const { faceUVToDir } = await import('/core/world/hydrology/waterGraph.js');
    const ge = window.gameEngine, R = ge.planetConfig.radius;
    const s = await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
    const du = step / (2 * R), n = Math.round(span / step), sub = 5, dirs = [], keys = [];
    for (let j = -n / 2; j <= n / 2; j++) for (let i = -n / 2; i <= n / 2; i++) for (let b = 0; b < sub; b++) for (let a = 0; a < sub; a++) {
        const uu = u + (i + (a / (sub - 1) - 0.5) * patch / step) * du, vv = v + (j + (b / (sub - 1) - 0.5) * patch / step) * du;
        dirs.push(...faceUVToDir(face, uu, vv), 0); keys.push([i, j, uu, vv]);
    }
    const h = await s.sampleDirsNatural(new Float32Array(dirs)), hs = h.heights ?? h, cells = [];
    for (let k = 0; k < keys.length; k += sub * sub) {
        let lo = Infinity, hi = -Infinity;
        for (let q = 0; q < sub * sub; q++) { lo = Math.min(lo, hs[k + q]); hi = Math.max(hi, hs[k + q]); }
        const c = keys[k + Math.floor(sub * sub / 2)];
        cells.push({ u: c[2], v: c[3], relief: hi - lo, height: hs[k + Math.floor(sub * sub / 2)] });
    }
    return cells;
}, face, u, v, Number(span), Number(step), Number(patch));
out.sort((a, b) => a.relief - b.relief);
console.log(JSON.stringify(out.slice(0, 12).map(c => ({ at: `${face},${c.u.toFixed(5)},${c.v.toFixed(5)}`, relief: +c.relief.toFixed(1), height: +c.height.toFixed(0) }))));
const r = out.map(c => c.relief).sort((a, b) => a - b);
console.log(JSON.stringify({ cells: out.length, medianRelief: r[Math.floor(r.length / 2)] }));
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
