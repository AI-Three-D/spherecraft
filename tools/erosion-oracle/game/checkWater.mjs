// tools/erosion-oracle/game/checkWater.mjs
//
// Checks an export (exportAtlas.mjs) for the water the game will and will not draw:
//   node tools/erosion-oracle/game/checkWater.mjs DATA/game/NAME [qMin=1]
// - ends: reaches that end nowhere (dest none), junction ends off the downstream reach, springs that start wide;
// - outlets: each lake against the river leaving it (the drawn sill over the first 60 m, the river's first level);
// - lakes: lakes the game draws in pieces (a neck of the lake left above its level cuts the water in two);
// - game level: the river field's water level (core/world/water/riverField.js riverStations: the ground 1-8 m beyond
//   each edge at least 0.25 m over the water, notches under 8 m ignored, never rising downstream) along every river
//   of Q >= qMin, against the export's level (sunk) and against the drawn ground on the river's line (hidden: the
//   water that far under its own ground, out of sight unless the game cuts that deep), with what set the water there.
// The drawn ground is the game's (levelGrid.mjs openAtlas drawn). It reads every river at 4 m: a few minutes.
// CHECK=ends,outlets,lakes,level (the default: all) runs only those.
import { readFile } from 'node:fs/promises';
import { openAtlas } from './levelGrid.mjs';
import { planeToDir } from '../../../core/world/hydrology/lakeRefine.js';

const [dir, qArg = '1'] = process.argv.slice(2);
if (!dir) throw new Error('Usage: checkWater.mjs EXPORT_DIR [qMin]');
const qMin = Number(qArg), DS = 4, PROBE = [1, 2, 3, 4, 6, 8], CONTAIN = 0.25, NOTCH = 8, FREEBOARD = 0.25;
const atlas = await openAtlas(dir), R = atlas.meta.radius;   // the planet the export is for
const rivers = JSON.parse(await readFile(dir + '/rivers.json', 'utf8')).rivers;
const lakes = JSON.parse(await readFile(dir + '/lakes.json', 'utf8')).lakes;
const pts = rivers.map(r => { const b = Buffer.from(r.pts, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); });
const unit = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * R;
const at = (i, k) => pts[i].subarray(k * 8, k * 8 + 8);
const pct = (x, n) => +(100 * x / Math.max(1, n)).toFixed(2);
const run = new Set((process.env.CHECK ?? 'ends,outlets,lakes,level').split(','));

// ends
if (run.has('ends')) {
const into = new Set(rivers.filter(r => r.dest.kind === 'river').map(r => r.dest.id));
let open = 0, offReach = 0;
rivers.forEach((r, i) => {
    if (r.dest.kind === 'none') open++;
    if (r.dest.kind !== 'river') return;
    const end = at(i, r.n - 1), to = r.dest.id;
    let best = Infinity;
    for (let k = 0; k < rivers[to].n; k++) best = Math.min(best, dist(end, at(to, k)));
    if (best > at(to, 0)[4] + 5) offReach++;
});
const springs = rivers.map((r, i) => i).filter(i => !into.has(i) && !(rivers[i].fromLake >= 0));
const wideSprings = springs.filter(i => at(i, 0)[4] > 2.5).length;
console.log('ends', JSON.stringify({ reaches: rivers.length, endNowhere: open, junctionEndsOffTheReach: offReach,
    springs: springs.length, springsWiderThan5m: wideSprings, dest: rivers.reduce((m, r) => ({ ...m, [r.dest.kind]: (m[r.dest.kind] ?? 0) + 1 }), {}) }));
}

// outlets
if (run.has('outlets')) {
const outlets = [];
rivers.forEach((r, i) => {
    if (!(r.fromLake >= 0)) return;
    let k = 0;
    while (k < r.n && at(i, k)[7]) k++;
    if (k >= r.n) return;
    let s = 0, sill = -Infinity;
    for (let j = k; j < r.n && s < 60; j++) { if (j > k) s += dist(at(i, j - 1), at(i, j)); sill = Math.max(sill, atlas.drawn(at(i, j))); }
    const level = lakes[r.fromLake].levelM;
    outlets.push({ river: i, lake: r.fromLake, sillUnder: level - sill, riverUnder: level - at(i, k)[3] });
});
console.log('outlets', JSON.stringify({ outlets: outlets.length, sillUnderLake1m: outlets.filter(o => o.sillUnder > 1).length,
    sillUnderLake5m: outlets.filter(o => o.sillUnder > 5).length, riverStartsUnderLake1m: outlets.filter(o => o.riverUnder > 1).length }));
}

// lakes: the water the game draws (inside the mask, the drawn ground under the level) in pieces. The oracle's lake
// is one body; a second piece is water cut off by drawn ground standing over the level (a neck the spline could not
// put under it), seen from the ground as water that stops and starts again.
if (run.has('lakes')) {
const SAMPLE_M = 20, PIECE_M2 = 500;   // a mask texel of a large lake is hundreds of metres: sampled every 20 m or finer
const split = [];
lakes.forEach((l, id) => {
    const f = l.frame, bits = Buffer.from(l.mask, 'base64'), SUB = Math.max(4, Math.ceil(f.spacing / SAMPLE_M));
    const n = f.nx * SUB, s = f.spacing / SUB, water = new Uint8Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const t = Math.floor(j / SUB) * f.nx + Math.floor(i / SUB);
        if (!(bits[t >> 3] & (1 << (t & 7)))) continue;
        const d = planeToDir(f.x0 + (i + 0.5) * s, f.y0 + (j + 0.5) * s, f, R);
        if (atlas.drawn(d) < l.levelM) water[j * n + i] = 1;
    }
    const pieces = [], seen = new Uint8Array(n * n);
    for (let t0 = 0; t0 < n * n; t0++) if (water[t0] && !seen[t0]) {
        const q = [t0];
        seen[t0] = 1;
        for (let k = 0; k < q.length; k++) {
            const t = q[k], i = t % n;
            for (const u of [i > 0 ? t - 1 : -1, i < n - 1 ? t + 1 : -1, t - n, t + n]) if (u >= 0 && u < n * n && water[u] && !seen[u]) { seen[u] = 1; q.push(u); }
        }
        pieces.push(q.length * s * s);
    }
    pieces.sort((a, b) => b - a);
    const cut = pieces.slice(1).filter(a => a >= PIECE_M2);
    if (cut.length) split.push({ lake: id, source: l.source, levelM: +l.levelM.toFixed(1), pieces: pieces.filter(a => a >= PIECE_M2).length,
        mainM2: Math.round(pieces[0]), cutOffM2: Math.round(cut.reduce((m, a) => m + a, 0)) });
});
console.log('lakes', JSON.stringify({ lakes: lakes.length, drawnInPieces: split.length, cutOffKm2: +(split.reduce((m, x) => m + x.cutOffM2, 0) / 1e6).toFixed(3) }));
for (const x of split.sort((a, b) => b.cutOffM2 - a.cutOffM2)) console.log('  ', JSON.stringify(x));
}

// the game's level
if (run.has('level')) {
let stations = 0, sunk1 = 0, sunk5 = 0, hid2 = 0, hid5 = 0, hid10 = 0, withHidden5 = 0, checked = 0;
const why = {};
rivers.forEach((r, id) => {
    const P = pts[id], n = r.n;
    if (P[6] < qMin && P[(n - 1) * 8 + 6] < qMin) return;
    const st = [];
    for (let k = 0; k + 1 < n; k++) {
        const a = at(id, k), c = at(id, k + 1), m = Math.max(1, Math.ceil(dist(a, c) / DS)), t3 = unit([c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
        for (let j = 0; j < m; j++) {
            const t = j / m, d = unit([0, 1, 2].map(i => a[i] + (c[i] - a[i]) * t));
            st.push({ d, t3, level: a[3] + (c[3] - a[3]) * t, hw: a[4] + (c[4] - a[4]) * t, depth: a[5] + (c[5] - a[5]) * t, wet: a[7] || c[7] });
        }
    }
    if (st.length < 2) return;
    checked++;
    const m = st.length, cap = new Float64Array(m).fill(Infinity), g = new Float64Array(m);
    for (let i = 0; i < m; i++) {
        const s = st[i], side = unit([s.d[1] * s.t3[2] - s.d[2] * s.t3[1], s.d[2] * s.t3[0] - s.d[0] * s.t3[2], s.d[0] * s.t3[1] - s.d[1] * s.t3[0]]);
        g[i] = atlas.drawn(s.d);
        if (s.wet || !side.every(Number.isFinite)) continue;
        for (const sg of [1, -1]) for (const p of PROBE) {
            const e = (s.hw + p) * sg / R;
            cap[i] = Math.min(cap[i], atlas.drawn(unit([s.d[0] + side[0] * e, s.d[1] + side[1] * e, s.d[2] + side[2] * e])) - CONTAIN);
        }
    }
    const half = Math.max(1, Math.round(NOTCH / DS / 2));
    let run = Infinity, setBy = '', any5 = false;
    for (let i = 0; i < m; i++) {
        let cw = -Infinity;
        for (let j = Math.max(0, i - half); j <= Math.min(m - 1, i + half); j++) cw = Math.max(cw, cap[j]);
        const v = Math.min(st[i].level, cw);
        if (v < run - 1e-6) { run = v; setBy = st[i].level <= cw ? 'the level' : 'a bank'; }
        if (st[i].wet) continue;
        stations++;
        const sunk = st[i].level - run, hid = g[i] - run;
        if (sunk > 1) sunk1++;
        if (sunk > 5) sunk5++;
        if (hid > 2) hid2++;
        if (hid > 10) hid10++;
        if (hid > 5) {
            hid5++; any5 = true;
            const here = g[i] > st[i].level + FREEBOARD * st[i].depth + 1 ? 'a hump over the level' : 'ground at the level';
            const k = `${here}, the water set by ${setBy}`;
            why[k] = (why[k] ?? 0) + 1;
        }
    }
    if (any5) withHidden5++;
});
console.log('game level', JSON.stringify({ qMin, km: +(stations * DS / 1000).toFixed(0), rivers: checked,
    sunkOver1mPct: pct(sunk1, stations), sunkOver5mPct: pct(sunk5, stations),
    hiddenOver2mPct: pct(hid2, stations), hiddenOver5mPct: pct(hid5, stations), hiddenOver10mPct: pct(hid10, stations), riversHidden5m: withHidden5 }));
for (const [k, v] of Object.entries(why).sort((a, b) => b[1] - a[1])) console.log(`  hidden over 5 m: ${k}: ${pct(v, hid5)}%`);
}
