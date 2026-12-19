// Bake the ground the game draws into a fine window: the game's own height function (calculateTerrainHeight: the
// oracle's spline, its meso gullies and the ground relief, through the game's GPU sampler), sampled at the nodes of a
// window of the cube grid at N per face edge.
//
//   node tools/erosion-oracle/fine/bakeGround.mjs OUT_DIR ORACLE_EXPORT_NAME POSE_JSON POSE_NAME [N] [CELLS] [AHEAD_M]
//
// The window is CELLS x CELLS cells of the face grid N (nodes CELLS + 1 a side), centred AHEAD_M ahead of the pose
// (POSE_JSON as renderPoses.mjs reads it). Writes OUT_DIR/ground.f32 (row-major, (CELLS + 1)^2, metres) and
// OUT_DIR/window.json (face, N, i0, j0, nx, ny, radius, export).
// SUB=k (default 1): each node the lowest of k x k samples spread over its cell (offsets (a + 0.5) / k - 0.5 cells),
// for a water solve coarser than the drawn ground: a rim it sees is never higher than the drawn rim's lowest point, so
// no lake it finds stands above ground the game draws lower (where the lake's mask would cut the water off straight).
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../../neural-terrain/browser.mjs';
import { dirToFaceUV, faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';

const [outDir, oracle, poseFile, poseName, NArg = '32768', cellsArg = '2048', aheadArg = '2500'] = process.argv.slice(2);
if (!poseName) { console.error('usage: bakeGround.mjs OUT_DIR ORACLE POSE_JSON POSE_NAME [N] [CELLS] [AHEAD_M]'); process.exit(2); }
const WIN0 = process.env.WINDOW?.split(',').map(Number);
const N = WIN0 ? WIN0[1] : Number(NArg), cells = WIN0 ? WIN0[4] : Number(cellsArg), ahead = Number(aheadArg), SUB = Number(process.env.SUB ?? 1);
const set = JSON.parse(await readFile(poseFile, 'utf8')), pose = set.poses.find(p => p.name === poseName);
const R = set.radius, unit = v => { const l = Math.hypot(...v); return v.map(x => x / l); };
const up = unit(pose.pos), f0 = pose.look.map((x, i) => x - pose.pos[i]);
const fd = f0.reduce((m, x, i) => m + x * up[i], 0), fwd = unit(f0.map((x, i) => x - fd * up[i]));
const centre = unit(pose.pos.map((x, i) => x + fwd[i] * ahead));
const { face, u, v } = WIN0 ? { face: WIN0[0], u: 0, v: 0 } : (() => { const r = dirToFaceUV(centre); return { face: r.face ?? r[0], u: r.u ?? r[1], v: r.v ?? r[2] }; })();
// CENTRE_IJ="i,j" (cells of the face grid N on the pose's face): centre the window there instead of ahead of the pose
const cij = process.env.CENTRE_IJ?.split(',').map(Number);
// WINDOW="face,N,i0,j0,cells": exactly that window of the face grid (an oracle level's window, to compare the drawn
// ground with it cell for cell); the pose then only gives the planet's radius.
const win = process.env.WINDOW?.split(',').map(Number);
const i0 = win ? win[2] : (cij ? cij[0] : Math.round(u * N)) - cells / 2, j0 = win ? win[3] : (cij ? cij[1] : Math.round(v * N)) - cells / 2;
const n = cells + 1;
console.log('window', { face, N, i0, j0, cells, cellM: (Math.PI / 2 * R / N).toFixed(2) });

const dirs = new Float32Array(n * n * 4);
for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const d = faceUVToDir(face, (i0 + x) / N, (j0 + y) / N);
    dirs.set([d[0], d[1], d[2], 0], (y * n + x) * 4);
}
await mkdir(outDir, { recursive: true });
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, protocolTimeout: 1800000,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'],
});
const t0 = Date.now(), log = m => console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${m}`);
const ground = new Float32Array(n * n);
const argmin = new Uint8Array(n * n);
try {
    const page = await browser.newPage();
    page.on('pageerror', e => console.error('page:', e.message));
    page.on('console', m => { if (m.type() === 'error') console.error('console:', m.text().slice(0, 300)); });
    await page.setViewport({ width: 640, height: 400, deviceScaleFactor: 1 });
    await page.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${oracle}${process.env.QUERY_EXTRA ?? ''}`, labUrl), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
    log('streamer');
    await page.waitForFunction(() => window.gameEngine.getLoadingStatus()?.complete, { timeout: 300000, polling: 1000 });
    log('loaded');
    await page.waitForFunction(() => !!window.gameEngine?.waterService?.terrainGenerator, { timeout: 300000, polling: 1000 });
    // the game's own sampler (WaterService builds one only when it has water to place)
    await page.evaluate(async () => {
        const { createHydrologySampler } = await import('/core/world/hydrology/HydrologyGrid.js');
        const w = window.gameEngine.waterService;
        window.__bakeSampler = w._sampler ?? await createHydrologySampler({ device: w.device, terrainGenerator: w.terrainGenerator, eagerCarved: false });
    });
    log('sampler');
    const chunk = 1 << 16;
    if (SUB > 1) {
        // the directions made in the page (SUB^2 a node), the lowest sample a node returned
        await page.evaluate(async () => { window.__wg = await import('/core/world/hydrology/waterGraph.js'); });
        const per = Math.max(1, Math.floor(chunk / (SUB * SUB)));
        for (let s = 0; s < n * n; s += per) {
            const count = Math.min(per, n * n - s);
            const out = await page.evaluate(async (s, count, n, N, face, i0, j0, SUB) => {
                const dirs = new Float32Array(count * SUB * SUB * 4);
                let k = 0;
                for (let c = s; c < s + count; c++) {
                    const x = c % n, y = (c - x) / n;
                    for (let b = 0; b < SUB; b++) for (let a = 0; a < SUB; a++) {
                        const d = window.__wg.faceUVToDir(face, (i0 + x + (a + 0.5) / SUB - 0.5) / N, (j0 + y + (b + 0.5) / SUB - 0.5) / N);
                        dirs[k++] = d[0]; dirs[k++] = d[1]; dirs[k++] = d[2]; dirs[k++] = 0;
                    }
                }
                const h = await window.__bakeSampler.sampleDirsNatural(dirs), arr = h.heights ?? h;
                // the lowest sample and which it was (a + b SUB)
                const lo = new Float32Array(2 * count);
                for (let c = 0; c < count; c++) {
                    let m = Infinity, at = 0;
                    for (let q = 0; q < SUB * SUB; q++) if (arr[c * SUB * SUB + q] < m) { m = arr[c * SUB * SUB + q]; at = q; }
                    lo[c] = m; lo[count + c] = at;
                }
                const ob = new Uint8Array(lo.buffer);
                let str = '';
                for (let i = 0; i < ob.length; i += 32768) str += String.fromCharCode.apply(null, ob.subarray(i, i + 32768));
                return btoa(str);
            }, s, count, n, N, face, i0, j0, SUB);
            const got = new Float32Array(Uint8Array.from(Buffer.from(out, 'base64')).buffer);
            ground.set(got.subarray(0, count), s);
            for (let c = 0; c < count; c++) argmin[s + c] = got[count + c];
            process.stdout.write(`\r${Math.min(n * n, s + count)} / ${n * n}`);
        }
    } else for (let s = 0; s < n * n; s += chunk) {
        const count = Math.min(chunk, n * n - s);
        const b64 = Buffer.from(dirs.buffer, s * 16, count * 16).toString('base64');
        const out = await page.evaluate(async b64 => {
            const bin = atob(b64), bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const h = await window.__bakeSampler.sampleDirsNatural(new Float32Array(bytes.buffer));
            const arr = h.heights ?? h, ob = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
            let str = '';
            for (let i = 0; i < ob.length; i += 32768) str += String.fromCharCode.apply(null, ob.subarray(i, i + 32768));
            return btoa(str);
        }, b64);
        ground.set(new Float32Array(Uint8Array.from(Buffer.from(out, 'base64')).buffer), s);
        process.stdout.write(`\r${Math.min(n * n, s + count)} / ${n * n}`);
    }
    console.log();
} finally { await browser.close(); }
let lo = Infinity, hi = -Infinity;
for (const h of ground) { lo = Math.min(lo, h); hi = Math.max(hi, h); }
await writeFile(join(outDir, 'ground.f32'), Buffer.from(ground.buffer));
// SUB > 1: argmin.u8, the sample each node's height came from (a + b SUB: offsets (a + 0.5) / SUB - 0.5 cells along x, b along y)
if (SUB > 1) await writeFile(join(outDir, 'argmin.u8'), argmin);
await writeFile(join(outDir, 'window.json'), JSON.stringify({ face, N, i0, j0, nx: cells, ny: cells, radius: R, export: oracle,
    pose: poseName, ahead, cellM: Math.PI / 2 * R / N, sub: SUB, minM: lo, maxM: hi }, null, 1));
console.log('ground', lo.toFixed(1), '..', hi.toFixed(1), 'm');
// (puppeteer can leave the event loop alive after the browser closed: the batch scripts waited on it)
process.exit(0);
