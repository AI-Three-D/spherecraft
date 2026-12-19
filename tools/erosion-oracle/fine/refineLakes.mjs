// The lakes of a game export on the ground the game draws (lakeSpill.mjs), and their rivers led to them on it.
//
//   node tools/erosion-oracle/fine/refineLakes.mjs SRC DST [STEP_M]
//
// SRC: an export as fineExport.mjs wrote it (its lakes and rivers as the solve left them); DST: written new (its
// terrain files linked from SRC, its lakes.json, rivers.json, refine.json this tool's), so a run never starts from its
// own output.
//
// The solve finds its lakes on 25 m nodes; the ground the game draws between them (the relief, the meso gullies) is
// finer, and at 2 m a lake's water ran on past its sill: the game drew it as a wall of water over lower ground (owner
// 2026-12-17: 43 of 62 lakes round o15). Per lake, on cells of STEP_M (default 2, the river field's texel):
//  - its extent: its frames (fineExport.mjs splits a large lake into parts, one mask each, all at its level: refined
//    as one) and the ends of its rivers within REACH_M, MARGIN_M round them: a dip at the mask's edge with higher
//    ground just past it is no way out (the o01 lake fell 0.66 m by one); the extent's edge is;
//  - its level: the solve's, or under the lowest way out from its water by EPS_M;
//  - its water: every basin under that level the ground holds that held the solve's water (bodySolve, else its mask
//    less its rings), each of MIN_POOL_M2 at least (lakeSpill.mjs refineLakeLevel); its mask now the texels over that
//    water, its body those not over other water too;
//  - its rivers: a river into it whose end no longer reaches its water goes on down the ground to it (the lowest way,
//    lakeSpill.mjs waterPaths), its level falling to the lake's; a river out of it starts at its water and goes the
//    same way out to where it went on, and so does one whose way out from the water crosses a higher crest than the
//    lowest way past the lake's sill (CREST_TOL_M). Dry ends were dead ends: a river into the grass short of its lowered lake
//    (owner o01), or a river from nowhere above it.
// The necks (fineExport.mjs: a lake's own flow drawn as a channel from the lake to itself, through cells the drawn
// ground left dry) are dropped: they stood for the solve's water on ground that holds less (o15).
// Cells are the lowest of k x k samples STEP_M apart where a lake's grid would pass MAX_CELLS.
import { readFile, writeFile, mkdir, link, copyFile, readdir, stat } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../../neural-terrain/browser.mjs';
import { refineLakeLevel, traceToWater, waterPaths } from './lakeSpill.mjs';
import { RIVER_FIELD } from '../../../core/world/water/riverField.js';

const [srcName, dstName, stepArg = '2'] = process.argv.slice(2);
if (!srcName || !dstName || srcName === dstName) { console.error('usage: refineLakes.mjs SRC DST [STEP_M]   (DST written new)'); process.exit(2); }
const STEP = Number(stepArg), EPS = Number(process.env.EPS_M ?? 0.05), MAX_CELLS = Number(process.env.MAX_CELLS ?? 4e7);
// CREST_TOL_M: an outlet over a crest this much higher than its lake's lowest way out (m) goes the lowest way.
const CREST_TOL_M = Number(process.env.CREST_TOL_M ?? 0.25);
const RINGS = 2, MIN_POOL_M2 = Number(process.env.MIN_POOL_M2 ?? 400), MARGIN_M = Number(process.env.MARGIN_M ?? 75), REACH_M = Number(process.env.REACH_M ?? 2000), ONLY = process.env.ONLY_LABELS ? new Set(process.env.ONLY_LABELS.split(',').map(Number)) : null;
const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '../game-data', srcName), dst = resolve(here, '../game-data', dstName);
const data = JSON.parse(await readFile(join(src, 'lakes.json'), 'utf8'));
if (data.format !== 'erosion-oracle-lakes-v1') throw new Error('unknown lakes format');
if (data.refined) throw new Error(`${srcName} is refined already: give the export fineExport.mjs wrote`);
const rv = JSON.parse(await readFile(join(src, 'rivers.json'), 'utf8'));
if (rv.stride !== 8 || rv.fields?.[7] !== 'inWater') throw new Error('unknown rivers format');
const R = JSON.parse(await readFile(join(src, 'oracle.json'), 'utf8')).radius;
if (!(R > 0)) throw new Error('oracle.json has no radius');
const lakes = data.lakes;
for (const l of lakes) { l.levelSolveM = l.levelM; l.maskSolve = l.mask; if (l.body) l.bodySolve = l.body; }
const bits = b64 => new Uint8Array(Buffer.from(b64, 'base64'));
const has = (b, t) => (b[t >> 3] >> (t & 7)) & 1;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const toPlane = (d, f) => { const k = dot(d, f.c); return k > 0 ? [dot(d, f.e1) / k * R, dot(d, f.e2) / k * R] : null; };
const fromPlane = (x, y, f) => { const p = [0, 1, 2].map(a => f.c[a] + (x * f.e1[a] + y * f.e2[a]) / R), l = Math.hypot(...p); return p.map(v => v / l); };
const f32 = b64 => { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
const b64f = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

// the lakes by body: window and label (a lake with neither is its own)
const groups = new Map(), groupOf = new Map();
lakes.forEach((l, id) => {
    const key = l.label != null ? `${l.window ?? ''}:${l.label}` : `#${id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(id); groupOf.set(id, key);
});
// The necks (from a lake to itself, any of its parts) dropped; a river into one now ends in the neck's lake.
const isNeck = r => r.dest?.kind === 'lake' && r.fromLake >= 0 && groupOf.get(r.dest.id) === groupOf.get(r.fromLake);
const rivers = [], newId = new Int32Array(rv.rivers.length).fill(-1);
rv.rivers.forEach((r, i) => { if (!isNeck(r)) { newId[i] = rivers.length; rivers.push({ ...r }); } });
for (const r of rivers) {
    if (r.dest?.kind !== 'river') continue;
    const to = rv.rivers[r.dest.id];
    r.dest = newId[r.dest.id] >= 0 ? { kind: 'river', id: newId[r.dest.id] } : { kind: 'lake', id: to.fromLake };
}
const intoLake = new Map(), outOfLake = new Map();
rivers.forEach((r, i) => {
    if (r.dest?.kind === 'lake') { if (!intoLake.has(r.dest.id)) intoLake.set(r.dest.id, []); intoLake.get(r.dest.id).push(i); }
    if (r.fromLake >= 0) { if (!outOfLake.has(r.fromLake)) outOfLake.set(r.fromLake, []); outOfLake.get(r.fromLake).push(i); }
});

const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, protocolTimeout: 3600000,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'],
});
const t0 = Date.now(), log = m => console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${m}`);
const report = [];
try {
    const page = await browser.newPage();
    page.on('pageerror', e => console.error('page:', e.message));
    page.on('console', m => { if (m.type() === 'error') console.error('console:', m.text().slice(0, 300)); });
    await page.setViewport({ width: 640, height: 400, deviceScaleFactor: 1 });
    await page.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${srcName}`, labUrl), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && !!window.gameEngine?.waterService?.terrainGenerator, { timeout: 600000, polling: 1000 });
    await page.evaluate(async () => {
        const { createHydrologySampler } = await import('/core/world/hydrology/HydrologyGrid.js');
        const w = window.gameEngine.waterService;
        window.__refSampler = w._sampler ?? await createHydrologySampler({ device: w.device, terrainGenerator: w.terrainGenerator, eagerCarved: false });
    });
    log(`sampler; ${lakes.length} records, ${groups.size} lakes, ${rivers.length} rivers (${rv.rivers.length - rivers.length} necks dropped), step ${STEP} m`);
    // the lowest of k x k samples in each listed cell of a grid on frame f (cell (i, j) from x0 + i * cs, y0 + j * cs)
    const sampleCells = async (f, x0, y0, cs, k, nx, cells) => {
        const out = new Float32Array(cells.length), per = Math.max(1, Math.floor((1 << 20) / (k * k)));
        for (let s = 0; s < cells.length; s += per) {
            const part = cells.subarray(s, Math.min(cells.length, s + per));
            const b64 = await page.evaluate(async (f, x0, y0, cs, k, nx, R, cellsB64) => {
                const cells = new Int32Array(Uint8Array.from(atob(cellsB64), c => c.charCodeAt(0)).buffer);
                const kk = k * k, dirs = new Float32Array(cells.length * kk * 4);
                for (let n = 0; n < cells.length; n++) {
                    const c = cells[n], i = c % nx, j = (c - i) / nx;
                    for (let b = 0; b < k; b++) for (let a = 0; a < k; a++) {
                        const x = x0 + (i + (a + 0.5) / k) * cs, y = y0 + (j + (b + 0.5) / k) * cs;
                        const p0 = f.c[0] + (x * f.e1[0] + y * f.e2[0]) / R, p1 = f.c[1] + (x * f.e1[1] + y * f.e2[1]) / R, p2 = f.c[2] + (x * f.e1[2] + y * f.e2[2]) / R;
                        const l = Math.hypot(p0, p1, p2), o = (n * kk + b * k + a) * 4;
                        dirs[o] = p0 / l; dirs[o + 1] = p1 / l; dirs[o + 2] = p2 / l;
                    }
                }
                const h = await window.__refSampler.sampleDirsNatural(dirs), hv = h.heights ?? h, mins = new Float32Array(cells.length);
                for (let n = 0; n < cells.length; n++) { let m = Infinity; for (let q = 0; q < kk; q++) m = Math.min(m, hv[n * kk + q]); mins[n] = m; }
                const u8 = new Uint8Array(mins.buffer); let s = '';
                for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
                return btoa(s);
            }, { c: f.c, e1: f.e1, e2: f.e2 }, x0, y0, cs, k, nx, R, Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString('base64'));
            out.set(new Float32Array(new Uint8Array(Buffer.from(b64, 'base64')).buffer), s);
        }
        return out;
    };
    let done = 0;
    for (const ids of groups.values()) {
        const parts = ids.map(id => ({ id, l: lakes[id], mask: bits(lakes[id].maskSolve), body: lakes[id].bodySolve ? bits(lakes[id].bodySolve) : null }));
        if (ONLY && !ONLY.has(parts[0].l.label)) continue;
        const level = parts[0].l.levelSolveM;
        // the grid on the largest part's plane: over all the parts' frames and the ends of the lake's rivers (an end
        // can lie hundreds of metres off its lake's mask: its way to the water is found on this grid), MARGIN_M
        // round them; every cell of it the extent (its edge the way out: a dip at the mask's edge with higher ground
        // past it is none)
        const F = parts.reduce((a, b) => (b.l.frame.nx * b.l.frame.ny > a.l.frame.nx * a.l.frame.ny ? b : a)).l.frame;
        let xa = Infinity, ya = Infinity, xb = -Infinity, yb = -Infinity;
        for (const { l: { frame: f } } of parts) {
            for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0, 0.5], [1, 0.5], [0.5, 1]]) {
                const p = toPlane(fromPlane(f.x0 + u * f.nx * f.spacing, f.y0 + v * f.ny * f.spacing, f), F);
                if (!p) continue;
                xa = Math.min(xa, p[0]); xb = Math.max(xb, p[0]); ya = Math.min(ya, p[1]); yb = Math.max(yb, p[1]);
            }
        }
        const fx = [xa, xb, ya, yb];
        let farEnds = 0;
        for (const id of ids) for (const [list, last] of [[intoLake.get(id) ?? [], true], [outOfLake.get(id) ?? [], false]]) for (const ri of list) {
            const p = f32(rivers[ri].pts), m = p.length / 8, e = last ? m - 1 : 0, q = toPlane([p[e * 8], p[e * 8 + 1], p[e * 8 + 2]], F);
            if (!q) continue;
            if (Math.max(fx[0] - q[0], q[0] - fx[1], fx[2] - q[1], q[1] - fx[3]) > REACH_M) { farEnds++; continue; }
            xa = Math.min(xa, q[0]); xb = Math.max(xb, q[0]); ya = Math.min(ya, q[1]); yb = Math.max(yb, q[1]);
        }
        xa -= MARGIN_M; ya -= MARGIN_M; xb += MARGIN_M; yb += MARGIN_M;
        const k = Math.max(1, Math.ceil(Math.sqrt((xb - xa) * (yb - ya) / (STEP * STEP) / MAX_CELLS))), cs = STEP * k;
        const nx = Math.ceil((xb - xa) / cs), ny = Math.ceil((yb - ya) / cs), n = nx * ny;
        // each cell: the part whose mask (else frame) covers its centre, and the texel there (none past the frames)
        // seeds: the solve's body, else its mask (the lake's own cells: the extent may hold lower ground, a valley
        // or a lake below it, and the deepest of those is no water of this lake's)
        const partOf = new Int16Array(n).fill(-1), texOf = new Int32Array(n).fill(-1), seeds = new Uint8Array(n), bodied = parts.some(p => p.body);
        // without the solve's body: its mask less the two rings fineExport.mjs grew round it (8 neighbours a ring),
        // so a hollow in a ring is no seed
        if (!bodied) for (const p of parts) {
            const f = p.l.frame, core = new Uint8Array(f.nx * f.ny);
            for (let j = 0; j < f.ny; j++) for (let i = 0; i < f.nx; i++) {
                let all = has(p.mask, j * f.nx + i);
                for (let b = j - RINGS; b <= j + RINGS && all; b++) for (let a = i - RINGS; a <= i + RINGS; a++) {
                    if (a < 0 || b < 0 || a >= f.nx || b >= f.ny || !has(p.mask, b * f.nx + a)) { all = false; break; }
                }
                core[j * f.nx + i] = all ? 1 : 0;
            }
            p.core = core;
        }
        const inside = new Uint8Array(n).fill(1), list = new Int32Array(n), inMask = new Uint8Array(n);
        for (let c = 0; c < n; c++) list[c] = c;
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
            const d = fromPlane(xa + (i + 0.5) * cs, ya + (j + 0.5) * cs, F), c = j * nx + i;
            for (let pi = 0; pi < parts.length; pi++) {
                const f = parts[pi].l.frame, p = toPlane(d, f);
                if (!p) continue;
                const mi = Math.floor((p[0] - f.x0) / f.spacing), mj = Math.floor((p[1] - f.y0) / f.spacing);
                if (mi < 0 || mj < 0 || mi >= f.nx || mj >= f.ny) continue;
                const t = mj * f.nx + mi;
                if (has(parts[pi].mask, t)) {
                    partOf[c] = pi; texOf[c] = t; inMask[c] = 1;
                    if (bodied ? parts[pi].body && has(parts[pi].body, t) : parts[pi].core[t]) seeds[c] = 1;
                    break;
                }
                if (partOf[c] < 0) { partOf[c] = pi; texOf[c] = t; }
            }
        }
        const cells = list, mins = await sampleCells(F, xa, ya, cs, k, nx, cells);
        const nat = new Float32Array(n).fill(Infinity);
        cells.forEach((c, q) => { nat[c] = mins[q]; });
        for (const c of cells) if (!(nat[c] < level)) seeds[c] = 0;
        // a lake with an outlet stands at its sill (risen or fallen to it); one without never over the solve's level
        const outlet = ids.some(id => (outOfLake.get(id) ?? []).some(ri => !(rivers[ri].dest?.kind === 'lake' && ids.includes(rivers[ri].dest.id))));
        const r = refineLakeLevel({ nx, ny, inside, nat, level, seeds: seeds.some(v => v) ? seeds : null, eps: EPS, minCells: Math.ceil(MIN_POOL_M2 / (cs * cs)), fill: outlet });
        // per part: its mask the texels over the lake's water, its body those not over other water too (the river
        // field starts the lake's water at any texel of its body)
        const marks = parts.map(p => ({ main: new Uint8Array(p.l.frame.nx * p.l.frame.ny), other: new Uint8Array(p.l.frame.nx * p.l.frame.ny) }));
        let under = 0, main = 0;
        for (const c of cells) {
            if (inMask[c] && nat[c] < level) under++;
            if (partOf[c] < 0) continue;
            const m = marks[partOf[c]];
            if (r.main[c]) { m.main[texOf[c]] = 1; main++; } else if (nat[c] < r.level) m.other[texOf[c]] = 1;
        }
        parts.forEach((p, pi) => {
            const T = p.l.frame.nx * p.l.frame.ny, mask = new Uint8Array(Math.ceil(T / 8)), body = new Uint8Array(Math.ceil(T / 8)), { main: hm, other: ho } = marks[pi];
            let maskN = 0, bodyN = 0;
            for (let t = 0; t < T; t++) {
                if (!hm[t]) continue;
                mask[t >> 3] |= 1 << (t & 7); maskN++;
                if (!ho[t]) { body[t >> 3] |= 1 << (t & 7); bodyN++; }
            }
            if (!bodyN) body.set(mask);
            p.l.levelM = r.level; p.l.mask = Buffer.from(mask).toString('base64'); p.l.body = Buffer.from(body).toString('base64');
            p.maskN = maskN; p.bodyN = bodyN;
        });
        // its rivers, led to its water
        const water = r.main, paths = waterPaths({ nx, ny, inside, nat, water });
        // the lowest way out of the extent from the water (its highest ground): the lake's sill
        let spill = Infinity;
        for (let i = 0; i < nx; i++) spill = Math.min(spill, paths.height[i], paths.height[(ny - 1) * nx + i]);
        for (let j = 0; j < ny; j++) spill = Math.min(spill, paths.height[j * nx], paths.height[j * nx + nx - 1]);
        const cellAt = d => {
            const p = toPlane(d, F);
            if (!p) return -1;
            const i = Math.floor((p[0] - xa) / cs), j = Math.floor((p[1] - ya) / cs);
            return i < 0 || j < 0 || i >= nx || j >= ny || !inside[j * nx + i] ? -1 : j * nx + i;
        };
        const cellDir = c => { const i = c % nx, j = (c - i) / nx; return fromPlane(xa + (i + 0.5) * cs, ya + (j + 0.5) * cs, F); };
        // a path of cells as river points about spacing apart (its first cell's left out: the river's own point),
        // the 2 m staircase smoothed
        const pathPoints = (path, spacing) => {
            const xy = path.map(c => { const i = c % nx, j = (c - i) / nx; return [xa + (i + 0.5) * cs, ya + (j + 0.5) * cs, c]; });
            for (let pass = 0; pass < 3; pass++) for (let q = 1; q < xy.length - 1; q++) {
                xy[q][0] = (xy[q - 1][0] + 2 * xy[q][0] + xy[q + 1][0]) / 4; xy[q][1] = (xy[q - 1][1] + 2 * xy[q][1] + xy[q + 1][1]) / 4;
            }
            const out = [];
            let acc = 0;
            for (let q = 1; q < xy.length; q++) {
                acc += Math.hypot(xy[q][0] - xy[q - 1][0], xy[q][1] - xy[q - 1][1]);
                if (acc >= spacing || q === xy.length - 1) { out.push(xy[q]); acc = 0; }
            }
            return out.map(([x, y, c]) => ({ d: fromPlane(x, y, F), c }));
        };
        const stats = { into: 0, out: 0, led: 0, ledM: 0, climbM: 0, unreached: 0, rerouted: 0, reroutedM: 0, overM: 0, heldM: 0, heldN: 0, dipped: 0, dipM: 0, toLake: 0, keptOwn: 0 }, why = [];
        // How far the way from a cell to the water (traceToWater: the cell first) dips on the cell's side of its crest:
        // 0 where water from the crest runs down to the cell all the way.
        const dipOf = (path) => {
            if (!path) return Infinity;
            let crestK = -1;
            for (let k = 0; k < path.length && !water[path[k]]; k++) if (crestK < 0 || nat[path[k]] >= nat[path[crestK]]) crestK = k;
            let hi = -Infinity, dip = 0;
            for (let k = 0; k < crestK; k++) { hi = Math.max(hi, nat[path[k]]); dip = Math.max(dip, hi - nat[path[k]]); }
            return dip;
        };
        const tell = (ri, kind, pts, cellOf, extra) => why.push({ ri, kind, m: pts.length, inDomain: cellOf.filter(c => c >= 0).length,
            reached: cellOf.filter(c => c >= 0 && Number.isFinite(paths.height[c])).length, wet: pts.filter(q => q[7] > 0.5).length, ...extra });
        const L = r.level, myIds = new Set(ids);
        const recordOf = (ri) => {
            const p = f32(rivers[ri].pts), m = p.length / 8, pts = [];
            for (let i = 0; i < m; i++) pts.push(Array.from(p.subarray(i * 8, i * 8 + 8)));
            return pts;
        };
        const spacingOf = pts => {
            const s = [];
            for (let i = 1; i < pts.length; i++) s.push(Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]) * R);
            s.sort((a, b) => a - b);
            return Math.max(4, Math.min(20, s[Math.floor(s.length / 2)] ?? 8));
        };
        const write = (ri, pts) => {
            const out = new Float32Array(pts.length * 8);
            pts.forEach((q, i) => out.set(q, i * 8));
            rivers[ri].pts = b64f(out); rivers[ri].n = pts.length;
        };
        for (const id of ids) for (const ri of intoLake.get(id) ?? []) {
            if (rivers[ri].fromLake >= 0 && myIds.has(rivers[ri].fromLake)) continue;
            stats.into++;
            const pts = recordOf(ri), m = pts.length, cellOf = pts.map(q => cellAt(q));
            const reach = cellOf.findIndex(c => c >= 0 && water[c]);
            // where it came into the solve's water: its last run in water (a first run is its source's lake)
            let firstIn = m;
            while (firstIn > 0 && pts[firstIn - 1][7] > 0.5) firstIn--;
            let keep, tail = [];
            if (reach >= 0) keep = Math.min(m, reach + 2);
            else {
                let s = Math.min(firstIn, m) - 1;
                while (s >= 0 && !(cellOf[s] >= 0 && Number.isFinite(paths.height[cellOf[s]]))) s--;
                const path = s >= 0 ? traceToWater(paths.parent, nx, cellOf[s], water) : null;
                if (!path) { stats.unreached++; tell(ri, 'into', pts, cellOf, { firstIn, s }); continue; }
                keep = s + 1;
                const last = pts[s];
                for (const { d, c } of pathPoints(path, spacingOf(pts))) tail.push([d[0], d[1], d[2], last[3], last[4], last[5], last[6], 0]);
                stats.led++; stats.ledM += path.length * cs;
                stats.climbM = Math.max(stats.climbM, paths.height[cellOf[s]] - Math.max(L, Math.min(...path.map(c => nat[c]))));
            }
            const out = pts.slice(0, keep).concat(tail);
            // the level falls to the lake's from where the river came to the solve's water (on the ground there)
            const from = Math.min(firstIn, keep);
            for (let i = Math.max(1, from); i < out.length; i++) {
                const c = i < keep ? cellOf[i] : cellAt(out[i]);
                const g = c >= 0 ? nat[c] : out[i][3];
                out[i][3] = Math.max(L, Math.min(out[i - 1][3], g));
                out[i][7] = c >= 0 && water[c] ? 1 : 0;
            }
            write(ri, out);
        }
        for (const id of ids) for (const ri of outOfLake.get(id) ?? []) {
            if (rivers[ri].dest?.kind === 'lake' && myIds.has(rivers[ri].dest.id)) continue;
            stats.out++;
            const pts = recordOf(ri), m = pts.length, cellOf = pts.map(q => cellAt(q));
            // the last point of its head in the lake's water (before it leaves the lake's extent)
            let lastIn = -1;
            for (let i = 0; i < m && cellOf[i] >= 0; i++) if (water[cellOf[i]]) lastIn = i;
            // Where it is past its lake's sill: its first point after the water on ground under the lake's level that
            // is not the lake's (a lake's water ends at ground over its level all round), and that the water reaches
            // over no higher crest than its lowest way out of the extent (spill: past the sill, not in a hollow behind
            // a higher crest). Over a higher crest (the trace on the solve's 25 m ground) the river cut a trench to the
            // lake's level through land, a flooded pit at the outlet (owner o10, 2026-12-18): it goes the lowest way.
            // And the first such point the water from the sill comes to going down: the lowest way from a point to the
            // water can go through lower ground (another lake's basin) and climb out of it again to the point; rejoined
            // there the river came out of the basin uphill, held at its lake's level over the falling ground and left
            // standing over the lake it ran into (3.7 m, t18kcu6r river 10).
            let past = -1, bestPast = -1, bestDip = Infinity;
            for (let i = lastIn + 1; i < m && cellOf[i] >= 0; i++) {
                const c = cellOf[i];
                if (water[c] || !(nat[c] < L) || !(paths.height[c] <= spill + CREST_TOL_M)) continue;
                const dip = dipOf(traceToWater(paths.parent, nx, c, water));
                if (dip <= CREST_TOL_M) { past = i; break; }
                if (dip < bestDip) { bestDip = dip; bestPast = i; }
            }
            // None: the water over the sill runs down somewhere else than the river's own course (its course beyond is
            // behind a higher crest); where that is its lake (the lowest way comes under the lake's level) it ends there
            const dipped = past < 0 && bestPast >= 0;
            if (dipped) past = bestPast;
            const destL = rivers[ri].dest?.kind === 'lake' ? Math.min(lakes[rivers[ri].dest.id].levelM, L) : null;
            let crest = -Infinity;
            for (let i = Math.max(0, lastIn); i <= past; i++) if (cellOf[i] >= 0 && !water[cellOf[i]]) crest = Math.max(crest, nat[cellOf[i]]);
            const over = past >= 0 ? crest - paths.height[cellOf[past]] : 0;
            let out;
            // Rerouted, unless the way down climbs out of a hollow on its way to the river's course without coming
            // under its lake on the way (it would cut through the rise behind the hollow): then the less cut through
            // land of the two, that rise's or the crest the river's own course crosses.
            const path = past >= 0 ? traceToWater(paths.parent, nx, cellOf[past], water) : null;
            const reaches = dipped && destL !== null && path.some(c => !water[c] && nat[c] < destL);
            if (dipped && !reaches && bestDip >= over) stats.keptOwn++;
            if (lastIn >= 0 && past >= 0 && over > CREST_TOL_M && (!dipped || reaches || bestDip < over)) {
                let rev = path.slice().reverse();
                const first = pts[past], head = [];
                const wd = cellDir(rev[0]);
                head.push([wd[0], wd[1], wd[2], L, first[4], first[5], first[6], 1]);
                // Ending in its lake: the way down from the sill to its first ground under the lake's level.
                const ends = reaches ? rev.findIndex(c => !water[c] && nat[c] < destL) : -1;
                if (ends >= 0) rev = rev.slice(0, ends + 1);
                else if (dipped) { stats.dipped++; stats.dipM = Math.max(stats.dipM, bestDip); }
                const along = pathPoints(rev, spacingOf(pts));
                if (ends < 0) along.pop();   // its last point is the river's own
                let top = 0;
                along.forEach(({ c }, k) => { if (nat[c] >= nat[along[top].c]) top = k; });
                // the lake's level to its sill (the path's highest ground), then the river's own (or its lake's where it
                // ends in it): the level pass below brings it down the drawn ground to it
                const to = ends >= 0 ? destL : Math.min(first[3], L);
                along.forEach(({ d, c }, k) => {
                    const lv = k <= top ? L : to;
                    head.push([d[0], d[1], d[2], lv, first[4], first[5], first[6], water[c] ? 1 : 0]);
                });
                out = ends >= 0 ? head : head.concat(pts.slice(past));
                if (ends >= 0) stats.toLake++;
                stats.rerouted++; stats.reroutedM += path.length * cs; stats.overM = Math.max(stats.overM, over);
            } else if (lastIn >= 0) out = pts.slice(Math.max(0, lastIn - 1));
            else {
                let h = pts.findIndex(q => q[7] < 0.5);
                if (h < 0) h = 0;
                while (h < m && !(cellOf[h] >= 0 && Number.isFinite(paths.height[cellOf[h]]))) h++;
                const path = h < m ? traceToWater(paths.parent, nx, cellOf[h], water) : null;
                if (!path) { stats.unreached++; tell(ri, 'out', pts, cellOf, { h }); continue; }
                const first = pts[h], head = [];
                const rev = path.slice().reverse();
                const wd = cellDir(rev[0]);
                head.push([wd[0], wd[1], wd[2], L, first[4], first[5], first[6], 1]);
                const along = pathPoints(rev, spacingOf(pts));
                along.pop();   // its last point is the river's own
                for (const { d, c } of along) head.push([d[0], d[1], d[2], L, first[4], first[5], first[6], water[c] ? 1 : 0]);
                out = head.concat(pts.slice(h));
                stats.led++; stats.ledM += path.length * cs;
                stats.climbM = Math.max(stats.climbM, paths.height[cellOf[h]] - L);
            }
            // Its level: the lake's on the lake's water, then falling with the drawn ground past it to its own (the
            // solve's) level, never over the lake's. Its own alone stood under a lake raised to its sill (fill): the
            // game's channel left the lake as a trench under the lake's level, and the lake ran out into it (o10).
            const cells = out.map(q => cellAt(q));
            let lastW = -1;
            for (let i = 0; i < out.length && cells[i] >= 0; i++) if (water[cells[i]]) lastW = i;
            let lev = L, own = false, held = 0;
            for (let i = 0; i < out.length; i++) {
                const solve = Math.min(out[i][3], L), c = cells[i];
                if (i <= lastW) lev = L;
                else if (own) lev = solve;
                // past the extent (no drawn ground) on down to its own level no faster than the game lets a river's level
                // fall (riverField.js riverLevelProfile, levelSlopeMin): dropped there at once it was a step at the
                // extent's edge (up to 1.3 m)
                else if (c < 0) lev = i === 0 ? solve : Math.max(solve, lev - RIVER_FIELD.levelSlopeMin * R * Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1], out[i][2] - out[i - 1][2]));
                else lev = Math.min(lev, Math.max(solve, nat[c]));
                if (!own && i > lastW && solve < L && lev <= solve) { lev = solve; own = true; }
                out[i][3] = lev; held = own ? 0 : lev - solve;
            }
            // still over its own level at its last point
            stats.heldM = Math.max(stats.heldM, held); if (held > 0.1) stats.heldN++;
            write(ri, out);
        }
        const cellM2 = cs * cs;
        report.push({ ids, label: parts[0].l.label, levelSolveM: level, levelM: r.level, drop: +r.drop.toFixed(3), cellM: cs, seeded: bodied ? 'body' : 'mask', basins: r.parts,
            underM2: under * cellM2, mainM2: main * cellM2, leakyM2: r.leaky * cellM2, maskTexels: parts.reduce((a, p) => a + p.maskN, 0),
            bodyTexels: parts.reduce((a, p) => a + p.bodyN, 0), farEnds, rivers: { ...stats, ledM: Math.round(stats.ledM), climbM: +stats.climbM.toFixed(2), reroutedM: Math.round(stats.reroutedM), overM: +stats.overM.toFixed(2), dipM: +stats.dipM.toFixed(2) }, ...(why.length ? { unreached: why } : {}) });
        if (++done % 100 === 0) log(`${done} / ${groups.size}`);
    }
} finally {
    await browser.close();
}
await mkdir(dst, { recursive: true });
for (const f of await readdir(src)) {
    if (['lakes.json', 'rivers.json', 'refine.json'].includes(f) || !(await stat(join(src, f))).isFile()) continue;
    // linked (the same file as SRC's already: kept; never copied onto itself, which would empty it)
    const there = await stat(join(dst, f)).catch(() => null), from = await stat(join(src, f));
    if (there && there.ino === from.ino && there.dev === from.dev) continue;
    if (there) throw new Error(`${dstName}/${f} is not ${srcName}'s: remove ${dstName} first`);
    await link(join(src, f), join(dst, f)).catch(() => copyFile(join(src, f), join(dst, f)));
}
await writeFile(join(dst, 'lakes.json'), JSON.stringify({ ...data, refined: { from: srcName, by: 'tools/erosion-oracle/fine/refineLakes.mjs', stepM: STEP, epsM: EPS, marginM: MARGIN_M }, lakes }));
await writeFile(join(dst, 'rivers.json'), JSON.stringify({ ...rv, necksDropped: rv.rivers.length - rivers.length, refined: srcName, rivers }));
await writeFile(join(dst, 'refine.json'), JSON.stringify(report));
const drops = report.map(r => r.drop).sort((a, b) => a - b), q = f => drops[Math.floor(f * (drops.length - 1))];
const sum = key => report.reduce((a, r) => a + r[key], 0), rs = key => report.reduce((a, r) => a + r.rivers[key], 0);
const rises = drops.filter(d => d < -0.005).map(d => -d), rq = f => rises[Math.floor(f * (rises.length - 1))] ?? 0;
rises.sort((a, b) => a - b);
log(`raised ${rises.length} lakes to their sills: rise median ${rq(0.5).toFixed(3)} p90 ${rq(0.9).toFixed(3)} max ${rq(1).toFixed(3)} m; `
    + `outlets rerouted over their sills ${rs('rerouted')} (${(rs('reroutedM') / 1000).toFixed(1)} km, crest over the sill max ${Math.max(0, ...report.map(r => r.rivers.overM)).toFixed(2)} m); `
    + `outlets still over their own level at their ends ${rs('heldN')} by > 0.1 m (max ${Math.max(0, ...report.map(r => r.rivers.heldM)).toFixed(2)} m); `
    + `rerouted down to their lake past their own course ${rs('toLake')}; kept on their own course (less cut than the way down) ${rs('keptOwn')}; rerouted with no point of their own the water comes down to ${rs('dipped')} (dip max ${Math.max(0, ...report.map(r => r.rivers.dipM)).toFixed(2)} m)`);
log(`lowered ${drops.filter(d => d > 0.005).length} of ${report.length} lakes: drop median ${q(0.5).toFixed(3)} p90 ${q(0.9).toFixed(3)} max ${q(1).toFixed(3)} m; `
    + `water ${(sum('mainM2') / 1e6).toFixed(2)} of ${(sum('underM2') / 1e6).toFixed(2)} km2 under the solve's levels; leaky ${(sum('leakyM2') / 1e6).toFixed(3)} km2; `
    + `rivers in ${rs('into')} out ${rs('out')}: ${rs('led')} led to their lake's water (${(rs('ledM') / 1000).toFixed(1)} km), ${rs('unreached')} unreached`);
