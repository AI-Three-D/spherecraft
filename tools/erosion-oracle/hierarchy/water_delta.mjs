// How the drawn ground changes near the export's water between two bakes of the same window (bakeGround.mjs, e.g.
// with and without a QUERY_EXTRA): |change| quantiles over all cells, within river half-width + 40 m of the rivers'
// points, and within 1.3 lake radii of the lakes; wetFlips: cells within 20 m of the water level that cross it.
//   node tools/erosion-oracle/hierarchy/water_delta.mjs BAKE_A BAKE_B
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const GAME_DATA = fileURLToPath(new URL('../game-data', import.meta.url));
import { dirToFaceUV } from '../../../core/world/hydrology/waterGraph.js';
const [A, B] = process.argv.slice(2);
const w = JSON.parse(readFileSync(`${A}/window.json`, 'utf8'));
const load = d => { const b = readFileSync(`${d}/ground.f32`); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const g1 = load(A), g6 = load(B), n = w.nx + 1, cell = w.cellM;
const ex = `${GAME_DATA}/${w.export}`;
const R = JSON.parse(readFileSync(`${ex}/rivers.json`, 'utf8')), L = JSON.parse(readFileSync(`${ex}/lakes.json`, 'utf8'));
const toWin = d => { const r = dirToFaceUV(d); const f = r.face ?? r[0]; if (f !== w.face) return null; return [(r.u ?? r[1]) * w.N - w.i0, (r.v ?? r[2]) * w.N - w.j0]; };
const near = new Uint8Array(n * n), level = new Float32Array(n * n).fill(NaN);
let pts = 0, lakes = 0;
const mark = (x, y, rad, lev, kind) => {
  const r = Math.ceil(rad / cell);
  for (let j = Math.max(0, Math.floor(y) - r); j <= Math.min(n - 1, Math.ceil(y) + r); j++)
    for (let i = Math.max(0, Math.floor(x) - r); i <= Math.min(n - 1, Math.ceil(x) + r); i++) {
      if ((i - x) ** 2 + (j - y) ** 2 > r * r) continue;
      const k = j * n + i; near[k] |= kind; if (!(level[k] >= lev)) level[k] = lev;
    }
};
for (const r of R.rivers) {
  const b = Buffer.from(r.pts, 'base64'), f = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  for (let p = 0; p < f.length; p += R.stride) {
    const c = toWin([f[p], f[p + 1], f[p + 2]]); if (!c || c[0] < -20 || c[1] < -20 || c[0] > n + 20 || c[1] > n + 20) continue;
    pts++; mark(c[0], c[1], f[p + 4] + 40, f[p + 3], 1);
  }
}
for (const l of L.lakes) {
  const c = toWin(l.centre); if (!c) continue;
  const rad = Math.sqrt(l.drawnKm2 / Math.PI) * 1000 * 1.3 + 40;
  if (c[0] < -rad / cell || c[1] < -rad / cell || c[0] > n + rad / cell || c[1] > n + rad / cell) continue;
  lakes++; mark(c[0], c[1], rad, l.levelM, 2);
}
const stat = sel => {
  const d = []; let flip = 0, cnt = 0, wet1 = 0;
  for (let k = 0; k < n * n; k++) if (sel(k)) {
    cnt++; d.push(Math.abs(g6[k] - g1[k]));
    if (level[k] === level[k]) { const a = g1[k] < level[k], b = g6[k] < level[k]; wet1 += a; if (a !== b && Math.abs(g1[k] - level[k]) < 20) flip++; }
  }
  d.sort((a, b) => a - b); const q = x => d.length ? d[Math.floor(x * (d.length - 1))] : 0;
  return { cells: cnt, p50: +q(0.5).toFixed(3), p99: +q(0.99).toFixed(2), max: +q(1).toFixed(2), wetFlips: flip, wet: wet1 };
};
console.log(JSON.stringify({ win: A.split('/').pop(), riverPts: pts, lakes, all: stat(() => true), rivers: stat(k => near[k] & 1), lakes_: stat(k => near[k] & 2) }));
