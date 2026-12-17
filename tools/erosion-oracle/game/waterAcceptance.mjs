// tools/erosion-oracle/game/waterAcceptance.mjs
//
// The owner's water verdict (2026-12-14) as numbers, measured on the water the game draws from an export:
//   node tools/erosion-oracle/game/waterAcceptance.mjs DATA/game/NAME [SPLICED_LEVEL_DIR] [> out.json]
// With a spliced level (splice_windows.py) only the windows' cores are measured; otherwise the whole planet (lakes:
// the LAKES largest, default 150).
//
//  A shores     lake outlines (the drawn ground under the lake level, the body around the lake's deepest point near
//               its centre, traced by marching squares at 25 m): shore development P/(2 sqrt(pi A)); the divider
//               dimension of the outline (perimeter at 25..400 m steps; a smooth blob is 1.0, natural shores ~1.1-1.3);
//               straight runs (>= 600 m turning under 6 degrees, share of the perimeter); sharp corners (turns over 70
//               degrees within 75 m, per 10 km of shore); and the node ripple (the outline's offset from its own 1 km
//               smoothing, the power share at the drawn nodes' period 256 m +- 20 % against 150-600 m).
//  B outlets    lakes by height band (< 500, 500-1000, >= 1000 m): share with an outlet river, and with a steep outlet
//               (its first 2 km falls >= 40 m: 2 %, whitewater).
//  C mire pools lakes within 150 m of a river (its outline) that the river neither leaves nor enters; and along
//               rivers in wet ground (wetness >= 0.6 at 60 m out), the share of banks standing as a dry strip (the
//               ground 1x-2x the half width + 10 m out over 1 m above the water and the ground at 60 m lower than it).
//               (The mire's own pools are a ground cover the game draws from its habitat, not lakes: their joining
//               the river is judged on screenshots.)
//  D monotony   reaches >= 5 km: the coefficient of variation of the half width over 500 m bins (width over Q^0.5, so
//               growth downstream is not counted), wide spots per 10 km (a bin 1.5x its 3 km running median, or a lake
//               the reach passes), and the spread of sinuosity over 1 km bins.
//  E mountains  river length by height (>= 500, >= 1000 m) and by gradient over 200 m (>= 1 %, >= 3 %, >= 8 %).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openAtlas } from './levelGrid.mjs';
import { oracleWetnessAt } from '../../../core/world/terrain-generator/oracleWetness.js';
import { planeToDir } from '../../../core/world/hydrology/lakeRefine.js';

const [dir, levelDir] = process.argv.slice(2);
if (!dir) throw new Error('Usage: waterAcceptance.mjs EXPORT_DIR [SPLICED_LEVEL_DIR]');
const atlas = await openAtlas(dir), R = atlas.meta.radius;
const rivers = JSON.parse(await readFile(join(dir, 'rivers.json'), 'utf8')).rivers;
let lakes = JSON.parse(await readFile(join(dir, 'lakes.json'), 'utf8')).lakes.map((l, idx) => ({ ...l, idx }));
const STRIDE = 8;
// the export's wetness as the game places it (its wetness.bin), whether or not the ground relief reads it
const wetBytes = await readFile(join(dir, 'wetness.bin.gz')).then(b => gunzipSync(b)).catch(() => null);
const wetAt = d => (wetBytes ? oracleWetnessAt(d, wetBytes, atlas.meta.span, R) : -1);
const pts = rivers.map(r => { const b = Buffer.from(r.pts, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); });
const unit = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * R;
const pctl = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const r3 = x => (x == null || !Number.isFinite(x) ? x : +x.toFixed(3));

// ---- the region measured: the windows' cores of a spliced level, or everywhere
let inRegion = () => true, region = 'planet';
if (levelDir) {
    const meta = JSON.parse(await readFile(join(levelDir, 'meta.json'), 'utf8'));
    const wins = meta.spliced?.windows;
    if (!wins?.length) throw new Error(`${levelDir}: not a spliced level`);
    const N = meta.N;
    const cube = (face, x, y) => [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][face];
    const plane = (face, d) => {
        const n = cube(face, 0, 0), u = cube(face, 1, 0).map((a, i) => a - n[i]), w = cube(face, 0, 1).map((a, i) => a - n[i]);
        const dn = dot(d, n);
        return [dot(d, u) / dn, dot(d, w) / dn, dn];
    };
    inRegion = d => wins.some(w => {
        const [x, y, dn] = plane(w.face, d);
        if (dn <= 0.5) return false;
        const i = (x * 0.5 + 0.5) * N - w.i0, j = (y * 0.5 + 0.5) * N - w.j0;
        return i >= w.halo && j >= w.halo && i < w.nx - w.halo && j < w.ny - w.halo;
    });
    region = wins.map(w => w.site).join(',');
}
const riverIn = rivers.map((r, i) => { const n = pts[i].length / STRIDE; return inRegion([pts[i][0], pts[i][1], pts[i][2]]) || inRegion([pts[i][(n - 1) * STRIDE], pts[i][(n - 1) * STRIDE + 1], pts[i][(n - 1) * STRIDE + 2]]); });
lakes = lakes.filter(l => inRegion(unit(l.centre)));
lakes.sort((a, b) => b.areaKm2 - a.areaKm2);
const LAKES = Number(process.env.LAKES ?? 150);
const shoreLakes = lakes.filter(l => l.areaKm2 >= 0.05).slice(0, levelDir ? 1e9 : LAKES);

// ---- A: the drawn outline of each lake
const tangent = c => {
    const a = Math.abs(c[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], k = dot(a, c);
    const e1 = unit([a[0] - c[0] * k, a[1] - c[1] * k, a[2] - c[2] * k]);
    const e2 = [c[1] * e1[2] - c[2] * e1[1], c[2] * e1[0] - c[0] * e1[2], c[0] * e1[1] - c[1] * e1[0]];
    return (x, y) => unit([c[0] + (e1[0] * x + e2[0] * y) / R, c[1] + (e1[1] * x + e2[1] * y) / R, c[2] + (e1[2] * x + e2[2] * y) / R]);
};
const SP = 25;
function outline(l) {
    // a lake with a mask (the oracle's own lakes) is drawn in its frame and only inside its mask, as the game does
    // (oracleWater.js); a lake without one (flowWater.mjs) wherever its ground is under its level
    const fr = l.frame && l.mask ? l.frame : null;
    const bits = fr ? Buffer.from(l.mask, 'base64') : null;
    const inMask = (x, y) => {
        if (!fr) return true;
        const i = Math.floor((x - fr.x0) / fr.spacing), j = Math.floor((y - fr.y0) / fr.spacing);
        if (i < 0 || j < 0 || i >= fr.nx || j >= fr.ny) return false;
        const t = j * fr.nx + i;
        return (bits[t >> 3] >> (t & 7)) & 1;
    };
    const c = unit(l.centre), at = fr ? (x, y) => planeToDir(x, y, fr, R) : tangent(c);
    const half = fr ? Math.max(-fr.x0, -fr.y0) : Math.min(12000, Math.sqrt(l.areaKm2 * 1e6) * 1.6 + 600), n = Math.ceil(2 * half / SP) + 1;
    const f = new Float32Array(n * n);   // ground minus level: < 0 under water
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = -half + i * SP, y = -half + j * SP;
        f[j * n + i] = inMask(x, y) ? atlas.drawn(at(x, y)) - l.levelM : 1;
    }
    // the body: the component under the level holding the lowest point within a quarter of the lake's size of its centre
    const rc = Math.max(2, Math.floor(Math.sqrt(l.areaKm2 * 1e6) * 0.25 / SP)), mid = (n - 1) >> 1;
    let seed = -1;
    for (let j = mid - rc; j <= mid + rc; j++) for (let i = mid - rc; i <= mid + rc; i++) if (f[j * n + i] < 0 && (seed < 0 || f[j * n + i] < f[seed])) seed = j * n + i;
    if (seed < 0) return null;
    const body = new Uint8Array(n * n), stack = [seed];
    body[seed] = 1;
    let touchesEdge = false, cells = 0;
    while (stack.length) {
        const k = stack.pop(), i = k % n, j = (k - i) / n;
        cells++;
        if (i === 0 || j === 0 || i === n - 1 || j === n - 1) { touchesEdge = true; continue; }
        for (const q of [k - 1, k + 1, k - n, k + n]) if (!body[q] && f[q] < 0) { body[q] = 1; stack.push(q); }
    }
    // marching squares on the body's field (outside the body counts as dry), the longest closed loop
    const g = k => (body[k] ? f[k] : Math.max(f[k], 1e-3));
    const segs = new Map();   // edge key -> [point, next edge key]
    const ek = (i, j, s) => (j * n + i) * 2 + s;   // s 0: horizontal edge (i,j)-(i+1,j); 1: vertical (i,j)-(i,j+1)
    const cross = (i, j, s) => {
        const a = g(j * n + i), b = s ? g((j + 1) * n + i) : g(j * n + i + 1), t = a / (a - b);
        return s ? [-half + i * SP, -half + (j + t) * SP] : [-half + (i + t) * SP, -half + j * SP];
    };
    const links = new Map();
    for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
        const v = [g(j * n + i) < 0, g(j * n + i + 1) < 0, g((j + 1) * n + i + 1) < 0, g((j + 1) * n + i) < 0];
        const m = v[0] | (v[1] << 1) | (v[2] << 2) | (v[3] << 3);
        if (m === 0 || m === 15) continue;
        const E = [ek(i, j, 0), ek(i + 1, j, 1), ek(i, j + 1, 0), ek(i, j, 1)];   // bottom, right, top, left
        const pairs = { 1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]], 5: [[3, 2], [1, 0]], 6: [[0, 2]], 7: [[3, 2]],
            8: [[2, 3]], 9: [[2, 0]], 10: [[0, 3], [2, 1]], 11: [[2, 1]], 12: [[1, 3]], 13: [[1, 0]], 14: [[0, 3]] }[m];
        for (const [a, b] of pairs) { if (!links.has(E[a])) links.set(E[a], []); links.get(E[a]).push(E[b]); if (!links.has(E[b])) links.set(E[b], []); links.get(E[b]).push(E[a]); }
    }
    const pt = key => { const s = key & 1, c = key >> 1, i = c % n, j = (c - i) / n; return cross(i, j, s); };
    const seen = new Set();
    let best = null;
    for (const start of links.keys()) {
        if (seen.has(start)) continue;
        const loop = [];
        let prev = -1, cur = start;
        while (cur !== undefined && !seen.has(cur)) {
            seen.add(cur); loop.push(pt(cur));
            const nx = links.get(cur).find(x => x !== prev && !seen.has(x));
            prev = cur; cur = nx;
        }
        if (!best || loop.length > best.length) best = loop;
    }
    return { loop: best, areaM2: cells * SP * SP, touchesEdge, at };
}
const perim = loop => { let p = 0; for (let k = 0; k < loop.length; k++) { const a = loop[k], b = loop[(k + 1) % loop.length]; p += Math.hypot(a[0] - b[0], a[1] - b[1]); } return p; };
// resample a closed polyline at equal steps
function resample(loop, step) {
    const out = [loop[0]];
    let carry = 0;
    for (let k = 0; k < loop.length; k++) {
        const a = loop[k], b = loop[(k + 1) % loop.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        let s = step - carry;
        while (s <= L) { out.push([a[0] + (b[0] - a[0]) * s / L, a[1] + (b[1] - a[1]) * s / L]); s += step; }
        carry = L - (s - step);
    }
    return out;
}
// divider (walking) length at step s: hop to the first vertex at least s away
function divider(loop, s) {
    let k = 0, p = 0, steps = 0;
    const n = loop.length;
    let cur = loop[0], idx = 0;
    while (steps < 4 * n) {
        let j = idx + 1;
        while (j < idx + n && Math.hypot(loop[j % n][0] - cur[0], loop[j % n][1] - cur[1]) < s) j++;
        if (j >= n) { p += Math.hypot(loop[0][0] - cur[0], loop[0][1] - cur[1]); break; }
        p += Math.hypot(loop[j % n][0] - cur[0], loop[j % n][1] - cur[1]);
        cur = loop[j % n]; idx = j; steps++; k++;
    }
    return p;
}
function shoreMeasures(o) {
    const loop = o.loop, P = perim(loop), A = o.areaM2;
    const dl = P / (2 * Math.sqrt(Math.PI * A));
    // divider dimension over 25..400 m (steps below a tenth of the perimeter)
    const steps = [25, 50, 100, 200, 400].filter(s => s < P / 10);
    let dim = null;
    if (steps.length >= 3) {
        const xs = steps.map(Math.log), ys = steps.map(s => Math.log(divider(loop, s)));
        const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
        let sxy = 0, sxx = 0;
        xs.forEach((x, k) => { sxy += (x - mx) * (ys[k] - my); sxx += (x - mx) ** 2; });
        dim = 1 - sxy / sxx;
    }
    // straight runs and sharp corners on the outline resampled at 25 m
    const q = resample(loop, 25), m = q.length;
    const dir = q.map((a, k) => Math.atan2(q[(k + 1) % m][1] - a[1], q[(k + 1) % m][0] - a[0]));
    const turn = (k, w) => { let d = dir[(k + w) % m] - dir[k]; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return Math.abs(d); };
    let straight = 0, corners = 0;
    const W = 24;   // 600 m
    const inRun = new Uint8Array(m);
    if (m > 2 * W) {
        for (let k = 0; k < m; k++) {
            let ok = true, d0 = dir[k];
            for (let s = 1; s < W && ok; s++) { let d = dir[(k + s) % m] - d0; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; if (Math.abs(d) > 6 * Math.PI / 180) ok = false; }
            if (ok) for (let s = 0; s < W; s++) inRun[(k + s) % m] = 1;
        }
        for (let k = 0; k < m; k++) straight += inRun[k];
        for (let k = 0; k < m; k += 1) if (turn(k, 3) > 70 * Math.PI / 180) { corners++; k += 3; }
    }
    // node ripple: offset of the outline from its 1 km running mean, power share at 256 m +- 20 % within 150-600 m
    let ripple = null;
    if (m >= 64) {
        const hw = 20;   // 2 x 20 x 25 m = 1 km
        const off = new Float64Array(m);
        for (let k = 0; k < m; k++) {
            let sx = 0, sy = 0;
            for (let s = -hw; s <= hw; s++) { const p = q[(k + s + m) % m]; sx += p[0]; sy += p[1]; }
            sx /= 2 * hw + 1; sy /= 2 * hw + 1;
            const t = [q[(k + 1) % m][0] - q[(k - 1 + m) % m][0], q[(k + 1) % m][1] - q[(k - 1 + m) % m][1]], tl = Math.hypot(t[0], t[1]) || 1;
            off[k] = ((q[k][0] - sx) * -t[1] + (q[k][1] - sy) * t[0]) / tl;
        }
        let band = 0, node = 0;
        for (let lam = 150; lam <= 600; lam *= 1.05) {
            const w = 2 * Math.PI * 25 / lam;
            let re = 0, im = 0;
            for (let k = 0; k < m; k++) { re += off[k] * Math.cos(w * k); im += off[k] * Math.sin(w * k); }
            const pw = (re * re + im * im) / m;
            band += pw;
            if (lam >= 205 && lam <= 307) node += pw;
        }
        ripple = band > 0 ? node / band : null;
    }
    return { P, A, dl, dim, straight: straight / Math.max(1, m), cornersPer10km: corners / (P / 1e4), ripple };
}

const shore = [];
for (const l of shoreLakes) {
    const o = outline(l);
    if (!o?.loop || o.loop.length < 12) continue;
    const s = shoreMeasures(o);
    shore.push({ idx: l.idx, km2: r3(l.areaKm2), drawnKm2: r3(o.areaM2 / 1e6), levelM: Math.round(l.levelM), touchesEdge: o.touchesEdge, ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'P' && k !== 'A').map(([k, v]) => [k, r3(v)])),
        loopDirs: o.loop.filter((_, k) => k % 4 === 0).map(p => o.at(p[0], p[1])) });
}
const sum = (rows, key) => ({ p25: r3(pctl(rows.map(r => r[key]).filter(x => x != null), 0.25)), p50: r3(pctl(rows.map(r => r[key]).filter(x => x != null), 0.5)), p75: r3(pctl(rows.map(r => r[key]).filter(x => x != null), 0.75)) });
const A = { lakes: shore.length, shoreDevelopment: sum(shore, 'dl'), dividerDim: sum(shore, 'dim'), straightShare: sum(shore, 'straight'), cornersPer10km: sum(shore, 'cornersPer10km'), nodeRipple: sum(shore, 'ripple') };

// ---- B: outlets by height band
const outlets = new Map();
rivers.forEach((r, i) => { if (r.fromLake >= 0) { if (!outlets.has(r.fromLake)) outlets.set(r.fromLake, []); outlets.get(r.fromLake).push(i); } });
const fall2km = i => {
    const p = pts[i], n = p.length / STRIDE;
    let s = 0;
    const z0 = p[3];
    for (let k = 1; k < n; k++) {
        s += dist([p[(k - 1) * STRIDE], p[(k - 1) * STRIDE + 1], p[(k - 1) * STRIDE + 2]], [p[k * STRIDE], p[k * STRIDE + 1], p[k * STRIDE + 2]]);
        if (s >= 2000) return z0 - p[k * STRIDE + 3];
    }
    return n > 1 ? z0 - p[(n - 1) * STRIDE + 3] : 0;
};
const bands = [['<500', -1e9, 500], ['500-1000', 500, 1000], ['>=1000', 1000, 1e9]];
const B = Object.fromEntries(bands.map(([name, lo, hi]) => {
    const ls = lakes.filter(l => l.levelM >= lo && l.levelM < hi);
    const withOut = ls.filter(l => outlets.has(l.idx));
    const steep = withOut.filter(l => Math.max(...outlets.get(l.idx).map(fall2km)) >= 40);
    return [name, { lakes: ls.length, km2: r3(ls.reduce((m, l) => m + l.areaKm2, 0)), withOutlet: withOut.length, steepOutlet: steep.length }];
}));

// ---- C: pools beside rivers, dry bank strips in mires
const CELL = 500 / R;
const grid = new Map();
const key = d => `${Math.floor(d[0] / CELL)},${Math.floor(d[1] / CELL)},${Math.floor(d[2] / CELL)}`;
rivers.forEach((r, i) => {
    if (!riverIn[i]) return;
    const p = pts[i], n = p.length / STRIDE;
    for (let k = 0; k < n; k += 2) { const d = [p[k * STRIDE], p[k * STRIDE + 1], p[k * STRIDE + 2]], kk = key(d); if (!grid.has(kk)) grid.set(kk, []); grid.get(kk).push([i, d, p[k * STRIDE + 4]]); }
});
const near = (d, m) => {
    const out = new Set();
    const c = [Math.floor(d[0] / CELL), Math.floor(d[1] / CELL), Math.floor(d[2] / CELL)];
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let e = -1; e <= 1; e++) for (const [i, q, hw] of grid.get(`${c[0] + a},${c[1] + b},${c[2] + e}`) ?? []) if (dist(d, q) <= m + hw) out.add(i);
    return out;
};
let poolsNear = 0, poolsCut = 0;
for (const s of shore) {
    const rs = new Set();
    for (const d of s.loopDirs) for (const i of near(d, 150)) rs.add(i);
    if (!rs.size) continue;
    poolsNear++;
    const joined = [...rs].some(i => rivers[i].fromLake === s.idx || (rivers[i].dest.kind === 'lake' && rivers[i].dest.id === s.idx));
    if (!joined) poolsCut++;
}
let wetBanks = 0, dryStrips = 0, wetSamples = 0;
const side = (d, t) => unit([d[1] * t[2] - d[2] * t[1], d[2] * t[0] - d[0] * t[2], d[0] * t[1] - d[1] * t[0]]);
const off = (d, s, m) => unit([d[0] + s[0] * m / R, d[1] + s[1] * m / R, d[2] + s[2] * m / R]);
rivers.forEach((r, i) => {
    if (!riverIn[i]) return;
    const p = pts[i], n = p.length / STRIDE;
    for (let k = 1; k < n - 1; k += 6) {
        const d = [p[k * STRIDE], p[k * STRIDE + 1], p[k * STRIDE + 2]], lvl = p[k * STRIDE + 3], hw = p[k * STRIDE + 4];
        const t = [p[(k + 1) * STRIDE] - p[(k - 1) * STRIDE], p[(k + 1) * STRIDE + 1] - p[(k - 1) * STRIDE + 1], p[(k + 1) * STRIDE + 2] - p[(k - 1) * STRIDE + 2]];
        const s = side(d, t);
        for (const sg of [1, -1]) {
            const far = off(d, s, sg * 60);
            if (!(wetAt(far) >= 0.6)) continue;
            wetSamples++;
            let bank = -Infinity;
            for (const m of [hw + 10, 1.5 * hw + 10, 2 * hw + 10]) bank = Math.max(bank, atlas.drawn(off(d, s, sg * m)));
            wetBanks++;
            if (bank > lvl + 1 && atlas.drawn(far) < bank) dryStrips++;
        }
    }
});
const C = { wetness: !!wetBytes, lakesWithin150m: poolsNear, notJoined: poolsCut, wetBankSamples: wetSamples, dryStripShare: r3(dryStrips / Math.max(1, wetBanks)) };

// ---- D and E: along the rivers
const reaches = [];
let total = 0, over500 = 0, over1000 = 0;
const grad = { '1%': 0, '3%': 0, '8%': 0 };
rivers.forEach((r, i) => {
    if (!riverIn[i]) return;
    const p = pts[i], n = p.length / STRIDE;
    const s = new Float64Array(n);
    for (let k = 1; k < n; k++) s[k] = s[k - 1] + dist([p[(k - 1) * STRIDE], p[(k - 1) * STRIDE + 1], p[(k - 1) * STRIDE + 2]], [p[k * STRIDE], p[k * STRIDE + 1], p[k * STRIDE + 2]]);
    // E
    let j = 0;
    for (let k = 1; k < n; k++) {
        const L = s[k] - s[k - 1], z = p[k * STRIDE + 3];
        total += L; if (z >= 500) over500 += L; if (z >= 1000) over1000 += L;
        while (j < n - 1 && s[j + 1] <= s[k] - 200) j++;
        const g = s[k] - s[j] > 50 ? (p[j * STRIDE + 3] - z) / (s[k] - s[j]) : 0;
        if (g >= 0.01) grad['1%'] += L; if (g >= 0.03) grad['3%'] += L; if (g >= 0.08) grad['8%'] += L;
    }
    // D
    if (s[n - 1] < 5000) return;
    const nb = Math.floor(s[n - 1] / 500), w = new Array(nb).fill(0), cnt = new Array(nb).fill(0);
    for (let k = 0; k < n; k++) { const b = Math.min(nb - 1, Math.floor(s[k] / 500)); w[b] += p[k * STRIDE + 4] / Math.sqrt(Math.max(0.05, p[k * STRIDE + 6])); cnt[b]++; }
    const wb = w.map((x, b) => x / Math.max(1, cnt[b]));
    const mean = wb.reduce((a, b) => a + b) / nb, cv = Math.sqrt(wb.reduce((a, b) => a + (b - mean) ** 2, 0) / nb) / mean;
    let wide = 0;
    for (let b = 0; b < nb; b++) { const lo = Math.max(0, b - 3), hi = Math.min(nb, b + 4); const med = pctl(wb.slice(lo, hi), 0.5); if (wb[b] > 1.5 * med) wide++; }
    let inLake = 0;
    for (let k = 1; k < n; k++) if (p[k * STRIDE + 7] > 0.5 && !(p[(k - 1) * STRIDE + 7] > 0.5)) inLake++;
    const sin = [];
    for (let b0 = 0, k0 = 0; ; ) {
        let k1 = k0;
        while (k1 < n - 1 && s[k1] - s[k0] < 1000) k1++;
        if (s[k1] - s[k0] < 1000) break;
        const chord = dist([p[k0 * STRIDE], p[k0 * STRIDE + 1], p[k0 * STRIDE + 2]], [p[k1 * STRIDE], p[k1 * STRIDE + 1], p[k1 * STRIDE + 2]]);
        sin.push((s[k1] - s[k0]) / Math.max(1, chord));
        k0 = k1; b0++;
    }
    const sm = sin.length ? sin.reduce((a, b) => a + b) / sin.length : 1;
    reaches.push({ km: s[n - 1] / 1000, widthCV: cv, widePer10km: (wide + inLake) / (s[n - 1] / 1e4), sinuosity: sm, sinuositySpread: sin.length > 1 ? Math.sqrt(sin.reduce((a, b) => a + (b - sm) ** 2, 0) / sin.length) : 0 });
});
const D = { reaches5km: reaches.length, widthCV: sum(reaches, 'widthCV'), widePer10km: sum(reaches, 'widePer10km'), sinuosity: sum(reaches, 'sinuosity'), sinuositySpread: sum(reaches, 'sinuositySpread') };
const E = { riverKm: r3(total / 1000), shareOver500m: r3(over500 / Math.max(1, total)), shareOver1000m: r3(over1000 / Math.max(1, total)),
    shareGradient: Object.fromEntries(Object.entries(grad).map(([k, v]) => [k, r3(v / Math.max(1, total))])) };

const out = { export: dir, region, A, B, C, D, E, lakes: shore.map(({ loopDirs, ...s }) => s) };
console.log(JSON.stringify(out, null, 1));
