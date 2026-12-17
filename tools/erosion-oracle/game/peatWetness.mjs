// The wetness an export with peat ships (groundRelief.js peat): its base export's ground wetness (wetness.mjs, the
// drainage on the ground before the relief), with open water not counted as wet: at each atlas node the share of its
// ground wet through less the share under the base's lakes (lakes.json masks). The relief gives way to peat where the
// ground stays wet through; the old lakes' basins are not peat and keep their relief (counted wet, they would draw
// the base's spline-smooth lake floors and shores again). The game draws the export's mires from the same wetness.
//
// node tools/erosion-oracle/game/peatWetness.mjs BASE_EXPORT_DIR OUT_EXPORT_DIR
// Writes OUT/wetness.bin.gz and OUT/wetness.json (the base's metadata, with from and the land wet share before and after).
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dirToFaceUV, faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';

const [baseDir, outDir] = process.argv.slice(2);
if (!baseDir || !outDir) throw new Error('usage: peatWetness.mjs BASE_EXPORT_DIR OUT_EXPORT_DIR');
const meta = JSON.parse(await readFile(join(baseDir, 'wetness.json'), 'utf8'));
const { span, radius: R } = meta, N = span - 1;
const wet = gunzipSync(await readFile(join(baseDir, 'wetness.bin.gz')));
if (wet.length !== 6 * span * span) throw new Error('base wetness extent');
const lakes = JSON.parse(await readFile(join(baseDir, 'lakes.json'), 'utf8')).lakes;

// Lake area per node (m2): each mask texel to its nearest node (wetness.mjs wetnessNodes rounds the same way).
const lakeArea = new Float64Array(6 * span * span);
const v = [0, 0, 0];
for (const l of lakes) {
    const f = l.frame, bits = Buffer.from(l.mask, 'base64'), a = f.spacing * f.spacing;
    for (let j = 0; j < f.ny; j++) for (let i = 0; i < f.nx; i++) {
        const k = j * f.nx + i;
        if (!((bits[k >> 3] >> (k & 7)) & 1)) continue;
        const x = f.x0 + (i + 0.5) * f.spacing, y = f.y0 + (j + 0.5) * f.spacing;
        for (let q = 0; q < 3; q++) v[q] = f.c[q] + (x * f.e1[q] + y * f.e2[q]) / R;
        const l2 = Math.hypot(v[0], v[1], v[2]);
        v[0] /= l2; v[1] /= l2; v[2] /= l2;
        const p = dirToFaceUV(v), ni = Math.round(p.u * N), nj = Math.round(p.v * N);
        lakeArea[p.face * span * span + nj * span + ni] += a;
    }
}
// a node on a face's edge is one place: each texel went to one face's copy of it, so its copies share their sum
const groups = new Map();
for (let face = 0; face < 6; face++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
    if (x > 0 && y > 0 && x < N && y < N) continue;
    const key = faceUVToDir(face, x / N, y / N).map(c => Math.round(c * 1e7)).join();
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(face * span * span + y * span + x);
}
for (const list of groups.values()) {
    if (list.length < 2) continue;
    let sum = 0;
    for (const k of list) sum += lakeArea[k];
    for (const k of list) lakeArea[k] = sum;
}
// A node's ground (m2): the gnomonic face's area element at the node, over one node spacing.
const out = new Uint8Array(wet.length);
let before = 0, after = 0, nodes = 0;
for (let face = 0; face < 6; face++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
    const k = face * span * span + y * span + x, gx = 2 * x / N - 1, gy = 2 * y / N - 1;
    const area = R * R * (2 / N) ** 2 / (1 + gx * gx + gy * gy) ** 1.5;
    const w = wet[k] / 255, lake = Math.min(1, lakeArea[k] / area);
    out[k] = Math.round(255 * Math.max(0, w - lake));
    if (wet[k] > 0 || lake > 0) { before += w; after += out[k] / 255; nodes++; }
}
const stats = { from: baseDir.split('/').filter(Boolean).pop(), openWaterNotWet: true, lakes: lakes.length,
    wetShareSumBefore: +before.toFixed(1), wetShareSumAfter: +after.toFixed(1), nodesTouched: nodes };
await writeFile(join(outDir, 'wetness.bin.gz'), gzipSync(Buffer.from(out.buffer, out.byteOffset, out.byteLength)));
await writeFile(join(outDir, 'wetness.json'), JSON.stringify({ ...meta, peat: stats }));
console.log(JSON.stringify(stats));
