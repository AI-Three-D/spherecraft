// Inside the lakes' own masks (shore band included), the cells whose drawn ground crosses the lake level between two
// bakes of the same window (wet -> dry, dry -> wet), and how far above the level the flipped cells end.
//   node tools/erosion-oracle/hierarchy/lake_mask_delta.mjs BAKE_A BAKE_B
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const GAME_DATA = fileURLToPath(new URL('../game-data', import.meta.url));
import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';
import { oracleLakeBasins } from '../../../core/world/hydrology/oracleWater.js';
const [A, B] = process.argv.slice(2);
const w = JSON.parse(readFileSync(`${A}/window.json`, 'utf8'));
const load = d => { const b = readFileSync(`${d}/ground.f32`); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const g1 = load(A), g6 = load(B), n = w.nx + 1, R = w.radius;
const data = JSON.parse(readFileSync(`${GAME_DATA}/${w.export}/lakes.json`, 'utf8'));
const c0 = faceUVToDir(w.face, (w.i0 + n / 2) / w.N, (w.j0 + n / 2) / w.N), cc = Array.isArray(c0) ? c0 : [c0.x, c0.y, c0.z];
const half = n * w.cellM * 0.75;
const lakes = oracleLakeBasins(data, R, 1024).filter(l => Math.acos(Math.min(1, l.centre.reduce((s, v, k) => s + v * cc[k], 0))) * R < half + l.radiusM);
const maskAt = (l, d) => { const f = l.frame, den = d[0] * f.c[0] + d[1] * f.c[1] + d[2] * f.c[2]; if (den <= 0) return 0;
  const x = (d[0] * f.e1[0] + d[1] * f.e1[1] + d[2] * f.e1[2]) / den * R, y = (d[0] * f.e2[0] + d[1] * f.e2[1] + d[2] * f.e2[2]) / den * R;
  const i = Math.floor((x - f.x0) / f.spacing), j = Math.floor((y - f.y0) / f.spacing); return i >= 0 && j >= 0 && i < f.nx && j < f.ny ? l.mask[j * f.nx + i] : 0; };
let inMask = 0, dry1 = 0, dry6 = 0, toDry = 0, toWet = 0, maxD = 0, under = [];
for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
  const d0 = faceUVToDir(w.face, (w.i0 + x) / w.N, (w.j0 + y) / w.N), d = Array.isArray(d0) ? d0 : [d0.x, d0.y, d0.z];
  for (const l of lakes) {
    if (maskAt(l, d) !== 2) continue;
    const k = y * n + x; inMask++;
    const a = g1[k] > l.levelM, b = g6[k] > l.levelM; dry1 += a; dry6 += b; toDry += !a && b; toWet += a && !b;
    maxD = Math.max(maxD, Math.abs(g6[k] - g1[k]));
    if (a !== b) under.push(+(g6[k] - l.levelM).toFixed(2));
    break;
  }
}
console.log(JSON.stringify({ win: A.split('/').pop(), lakes: lakes.length, maskCells: inMask, dryInMaskF1: dry1, dryInMaskF06: dry6, wetToDry: toDry, dryToWet: toWet, maxChangeInMask: +maxD.toFixed(2), flippedAboveLevelM: under.slice(0, 12) }));
