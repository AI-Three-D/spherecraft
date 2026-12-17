// tools/erosion-oracle/game/groundWetness.mjs
//
// The ground's wetness for mires (wetness.mjs) of an export whose water is the oracle's own (exportAtlas.mjs VALLEY=1:
// its lakes.json and rivers.json come from the simulation, and flowWater.mjs, which writes the wetness of the other
// exports, does not run): the same rule on the same ground, the drawn ground at four cells to a node spacing, with the
// oracle's present climate, and the export's lakes (their masks where the drawn ground is under their level) wet.
//
// node --max-old-space-size=24000 tools/erosion-oracle/game/groundWetness.mjs EXPORT_DIR LEVEL_DIR SAMPLES_JSON [M]
// Writes EXPORT_DIR/wetness.bin.gz and wetness.json.
import process from 'node:process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { openAtlas, readNpy, checkPlanet } from './levelGrid.mjs';
import { dirToCell } from '../../../core/world/hydrology/waterGraph.js';
import { flowGrid, priorityFlood, receivers } from './flowGraph.mjs';
import { spreadFlow, wetThrough, wetnessNodes, WETNESS } from './wetness.mjs';
import { climateWater } from './flowWater.mjs';

const YEAR_S = 365.25 * 86400;
const [dir, levelDir, samplesJson, MArg] = process.argv.slice(2);
if (!samplesJson) throw new Error('usage: groundWetness.mjs EXPORT_DIR LEVEL_DIR SAMPLES_JSON [M]');
const t0 = performance.now(), t = () => `${((performance.now() - t0) / 1000).toFixed(0)}s`;
const { radius: R, seaLevel } = JSON.parse(await readFile(samplesJson, 'utf8'));
const meta = JSON.parse(await readFile(join(dir, 'oracle.json'), 'utf8')), atlas = await openAtlas(dir);
const levelMeta = JSON.parse(await readFile(join(levelDir, 'meta.json'), 'utf8')), levelN = levelMeta.N;
checkPlanet(`atlas ${dir}`, meta.radius, R, meta.seaLevel, seaLevel);
checkPlanet(`level ${levelDir}`, levelMeta.radius, R, levelMeta.sea_level, seaLevel);
if (meta.source && resolve(meta.source) !== resolve(levelDir)) throw new Error(`the atlas ${dir} was exported from ${meta.source}, not from ${levelDir}`);
const g = flowGrid({ M: MArg ? Number(MArg) : 4 * levelN, windows: meta.windows });
const area = c => {
    const b = g.blockOf(c), k = c - b.offset, i = k % b.nx, j = (k - i) / b.nx;
    const x = 2 * (b.i0 + i + 0.5) / b.N - 1, y = 2 * (b.j0 + j + 0.5) / b.N - 1, r2 = 1 + x * x + y * y, h = 2 / b.N;
    return h * h / (r2 * Math.sqrt(r2)) * R * R;
};
const z = new Float32Array(g.n), d = [0, 0, 0];
for (let c = 0; c < g.n; c++) if (g.active[c]) z[c] = atlas.drawn(g.cellDir(c, d));
console.log(t(), 'cells', g.n, 'ground drawn');
// the export's lakes: inside a mask, the drawn ground under the level
const lakes = JSON.parse(await readFile(join(dir, 'lakes.json'), 'utf8')).lakes;
const lakeOf = new Int32Array(g.n).fill(-1);
const cut = lakes.map(l => Math.cos((Math.abs(l.frame.x0) * 1.5 + l.frame.spacing * l.frame.nx) / R));
// each lake listed under the coarse cells (BUCKET_N to a face's edge) its mask's reach touches, so a cell tries only
// the lakes near it (an export may hold thousands)
const BUCKET_N = 512, buckets = new Map();
for (let k = 0; k < lakes.length; k++) {
    const f = lakes[k].frame, reach = Math.abs(f.x0) * 1.5 + f.spacing * f.nx, step = (Math.PI / 2) * R / BUCKET_N / 2;
    const e = [], m = Math.ceil(reach / step);
    for (let b = -m; b <= m; b++) for (let a = -m; a <= m; a++) {
        const p = [0, 1, 2].map(i => f.c[i] + (a * step * f.e1[i] + b * step * f.e2[i]) / R), l = Math.hypot(...p);
        const cell = dirToCell(p.map(v => v / l), BUCKET_N);
        if (!e.includes(cell)) e.push(cell);
    }
    for (const cell of e) { if (!buckets.has(cell)) buckets.set(cell, []); buckets.get(cell).push(k); }
}
for (let c = 0; c < g.n; c++) {
    if (!g.active[c]) continue;
    g.cellDir(c, d);
    const near = buckets.get(dirToCell(d, BUCKET_N));
    if (!near) continue;
    for (const k of near) {
        const l = lakes[k], f = l.frame;
        if (d[0] * f.c[0] + d[1] * f.c[1] + d[2] * f.c[2] < cut[k] || !(z[c] < l.levelM)) continue;
        const dc = d[0] * f.c[0] + d[1] * f.c[1] + d[2] * f.c[2];
        const x = R * (d[0] * f.e1[0] + d[1] * f.e1[1] + d[2] * f.e1[2]) / dc, y = R * (d[0] * f.e2[0] + d[1] * f.e2[1] + d[2] * f.e2[2]) / dc;
        const i = Math.floor((x - f.x0) / f.spacing), j = Math.floor((y - f.y0) / f.spacing);
        if (i < 0 || j < 0 || i >= f.nx || j >= f.ny) continue;
        const q = j * f.nx + i;
        if ((l.bits ??= Buffer.from(l.mask, 'base64'))[q >> 3] >> (q & 7) & 1) { lakeOf[c] = k; break; }
    }
}
const outlet = c => z[c] < seaLevel;
const climate = climateWater(await readNpy(join(levelDir, 'temp.npy')), await readNpy(join(levelDir, 'hum.npy')),
    await readNpy(join(levelDir, 'h.npy')), await readNpy(join(levelDir, 'h_game.npy')));
const levelCell = new Int32Array(g.n);
for (let c = 0; c < g.n; c++) if (g.active[c]) levelCell[c] = dirToCell(g.cellDir(c, d), levelN);
const runoff = c => (outlet(c) ? 0 : climate.runoff[levelCell[c]] * area(c) / YEAR_S);
const flood = priorityFlood(g, z, outlet);
const rcv = receivers(g, flood.filled, flood.parent, outlet, { order: flood.order });
const spread = spreadFlow(g, { filled: flood.filled, order: flood.order, rcv, runoff, outlet, R });
const wet = wetThrough(g, { z, Q: spread, R, outlet, lakeOf });
const wetNodes = wetnessNodes(g, wet, meta.span);
let landCells = 0, wetSum = 0, lakeCells = 0;
for (let c = 0; c < g.n; c++) { if (lakeOf[c] >= 0) lakeCells++; else if (wet[c] >= 0) { landCells++; wetSum += wet[c]; } }
const stats = { landWetShare: +(wetSum / Math.max(1, landCells)).toFixed(4), nodesWet: wetNodes.reduce((m, v) => m + (v >= 128), 0), lakeCells };
console.log(t(), 'wetness', JSON.stringify(stats));
await writeFile(join(dir, 'wetness.bin.gz'), gzipSync(Buffer.from(wetNodes.buffer)));
await writeFile(join(dir, 'wetness.json'), JSON.stringify({ format: WETNESS.format, radius: R, span: meta.span, layers: 6,
    encoding: 'u8: the share of a node\'s ground wet through, x 255', T: WETNESS.T, width: WETNESS.width, tanMin: WETNESS.tanMin,
    p: WETNESS.p, flowM: g.M, routing: 'mfd', from: 'groundWetness.mjs', ...stats }));
console.log(t(), 'written', dir);
