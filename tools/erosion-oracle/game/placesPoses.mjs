// Test places on a whole-planet export with the oracle's own water, chosen by rule, for renderPoses.mjs (POSES=file):
//
//   node tools/erosion-oracle/game/placesPoses.mjs EXPORT_DIR LEVEL_DIR OUT_JSON [MIN_T=2]
//
// Places where the ground is not frozen (the level's temp.npy >= MIN_T degrees, so snow does not hide them):
//   lake-big     the largest lake;
//   lake-high    the highest lake with an outlet river;
//   lake-deep    the largest lake of the deepest third (by the level's lake depth);
//   river-big    the river of the largest discharge, mid-course;
//   river-steep  the steepest river of at least 1 m3/s (mean fall over its course), in its steepest kilometre;
// each lake from its shore at 40 m and from 600 m up; each river from 120 m over it looking down it, and near the
// water (15 m). Every pose stands over the export's drawn ground (aboveGroundM), so the file serves any export of
// the same planet (t18f and the oracle's own water alike).
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeRows } from './riverNetwork.mjs';
import { readNpy, sampleField } from './levelGrid.mjs';

const [exportDir, levelDir, outJson, tArg = '2'] = process.argv.slice(2);
if (!outJson) { console.error('usage: placesPoses.mjs EXPORT_DIR LEVEL_DIR OUT_JSON [MIN_T]'); process.exit(2); }
const MIN_T = Number(tArg);
const meta = JSON.parse(await readFile(join(levelDir, 'meta.json'), 'utf8'));
const R = meta.radius, N = meta.N;
const temp = await readNpy(join(levelDir, 'temp.npy'));
const { lakes } = JSON.parse(await readFile(join(exportDir, 'lakes.json'), 'utf8'));
const { rivers } = JSON.parse(await readFile(join(exportDir, 'rivers.json'), 'utf8'));
const unit = v => { const l = Math.hypot(...v); return v.map(x => x / l); };
const add = (a, b, s = 1) => a.map((x, i) => x + s * b[i]);
const at = (d, h = 0) => unit(d).map(x => +(x * (R + h)).toFixed(1));
const step = (d, t, dM) => unit(add(unit(d), t, dM / R));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * R;
const warm = d => sampleField(temp, unit(d), N) >= MIN_T;
const poses = [];
const lakePoses = (name, l, why) => {
    const r = Math.sqrt(l.areaKm2 / Math.PI) * 1000, e = l.frame?.e1 ?? unit([1, 0, 0]);
    const shore = step(l.centre, e, -(r + 300)), far = step(l.centre, e, -(r + 2500)), target = at(l.centre, l.levelM);
    const p1 = at(shore), p2 = at(far);
    poses.push({ name, aboveGroundM: 40, pos: p1, look: add(p1, add(target, p1, -1), 0.01),
        checks: `${why} (${l.areaKm2.toFixed(2)} km2, level ${l.levelM.toFixed(0)} m): shoreline shape and detail, water level against the ground, outlet` });
    poses.push({ name: `${name}-above`, aboveGroundM: 600, pos: p2, look: add(p2, add(target, p2, -1), 0.01),
        checks: `${why} from above: outline, inflows and outlet` });
};
const riverPoses = (name, rows, k0, k1, why) => {
    const a = rows[k0], b = rows[k1], p = at(a.slice(0, 3));
    poses.push({ name, aboveGroundM: 120, pos: p, look: add(p, add(at(b.slice(0, 3), b[3]), p, -1), 0.01),
        checks: `${why}: channel in its valley, width and character along it, no trench` });
    poses.push({ name: `${name}-near`, aboveGroundM: 15, pos: p, look: add(p, add(at(b.slice(0, 3), b[3]), p, -1), 0.01),
        checks: `${why} near the water: banks, bed, flow` });
};
const warmLakes = lakes.map((l, i) => ({ ...l, i })).filter(l => warm(l.centre) && l.drawnKm2 > 0);
const outlets = new Set(rivers.filter(r => r.fromLake >= 0).map(r => r.fromLake));
const big = [...warmLakes].sort((a, b) => b.areaKm2 - a.areaKm2)[0];
if (big) lakePoses('lake-big', big, 'the largest lake');
const high = warmLakes.filter(l => outlets.has(l.i) && l !== big).sort((a, b) => b.levelM - a.levelM)[0];
if (high) lakePoses('lake-high', high, 'the highest lake with an outlet');
// depth: the level's own lake depth at the lake's centre
const depth = await readNpy(join(levelDir, 'lake_depth.npy'));
const deepRank = warmLakes.filter(l => l !== big && l !== high).map(l => ({ l, d: sampleField(depth, unit(l.centre), N) })).sort((a, b) => b.d - a.d);
const deep = deepRank.slice(0, Math.max(1, Math.ceil(deepRank.length / 3))).sort((a, b) => b.l.areaKm2 - a.l.areaKm2)[0]?.l;
if (deep) lakePoses('lake-deep', deep, 'a deep lake');
const decoded = rivers.map(r => ({ r, rows: decodeRows(r) })).filter(({ rows }) => rows.length > 20);
const mid = rows => rows[Math.floor(rows.length / 2)];
const bigR = decoded.filter(({ rows }) => warm(mid(rows))).sort((a, b) => b.r.qMax - a.r.qMax)[0];
if (bigR) riverPoses('river-big', bigR.rows, Math.floor(bigR.rows.length * 0.45), Math.floor(bigR.rows.length * 0.6), `the largest river (Q ${bigR.r.qMax.toFixed(1)} m3/s)`);
// the steepest kilometre carrying at least 1 m3/s along all of it (the river's own Q there, row field 6: its largest,
// at its mouth, labelled a headwater trickle of 0.3 m3/s as a river of 31.9 on t18v)
let steep = null;
for (const { r, rows } of decoded) {
    if (r.qMax < 1 || !warm(mid(rows))) continue;
    for (let k = 0, j = 0; k < rows.length; k++) {
        while (j < rows.length - 1 && dist(rows[k], rows[j]) < 1000) j++;
        if (dist(rows[k], rows[j]) < 1000) break;
        if (rows[k][6] < 1) continue;
        const g = (rows[k][3] - rows[j][3]) / dist(rows[k], rows[j]);
        if (!steep || g > steep.g) steep = { g, rows, k, j, q: rows[k][6] };
    }
}
if (steep) riverPoses('river-steep', steep.rows, steep.k, steep.j, `the steepest river kilometre (fall ${(100 * steep.g).toFixed(1)} %, Q ${steep.q.toFixed(1)} m3/s)`);
await writeFile(outJson, JSON.stringify({ about: `test places on ${exportDir}`, radius: R, poses }, null, 1));
console.log(poses.map(p => `${p.name}: ${p.checks}`).join('\n'));
