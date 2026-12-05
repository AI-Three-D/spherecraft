// Bake the comparison fields at shared cube nodes, from the same global solve.
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { cellDir, dirToCell, dirToFaceUV, faceUVToDir, makeNeighbors } from '../../core/world/hydrology/waterGraph.js';

const [samples, run, output] = process.argv.slice(2);
if (!output) throw new Error('Usage: cutAtlas.mjs PLANET_SAMPLES SOLVE OUTPUT');
const { N } = JSON.parse(await readFile(join(run, 'summary.json'), 'utf8'));
const { radius, seed } = JSON.parse(await readFile(join(samples, `planet-${N}.json`), 'utf8'));
const read = async (file, ArrayType) => {
    const data = await readFile(join(run, file));
    return new ArrayType(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
};
const [cut, flow, receivers, river] = await Promise.all([
    read('displacement.f32', Float32Array), read('discharge.f32', Float32Array),
    read('receiver.i32', Int32Array), read('river.u8', Uint8Array),
]);
const neighbors = makeNeighbors(N);
const segments = new Map();
const scale = 16;
const maxCutM = 96;
const pitch = N * 2;
const span = pitch + 1;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const spherePoint = id => cellDir(id, N).map(x => x * radius);
const cells = new Set();
const lookup = new Map();
for (let id = 0; id < cut.length; id++) {
    const to = receivers[id];
    if (!river[id] || to < 0 || id === to) continue;
    const a = spherePoint(id), b = spherePoint(to);
    const v = b.map((x, k) => x - a[k]);
    const wide = 260 + 175 * Math.sqrt(Math.log1p(flow[id] / 31557600));
    segments.set(id, { a, v, inv: 1 / dot(v, v), radius: wide,
        depth: Math.min(maxCutM, Math.max(0, -.26 * cut[id])), end: Math.min(maxCutM, Math.max(0, -.26 * cut[to])) });
    cells.clear();
    cells.add(id);
    cells.add(to);
    for (const anchor of [id, to]) {
        const { list, count } = neighbors(anchor);
        for (const cell of list.subarray(0, count)) cells.add(cell);
    }
    for (const cell of cells) {
        if (!lookup.has(cell)) lookup.set(cell, []);
        lookup.get(cell).push(id);
    }
}
const values = new Uint16Array(6 * span * span * 2);
for (let face = 0; face < 6; face++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
    const d = faceUVToDir(face, x / pitch, y / pitch);
    const frame = dirToFaceUV(d);
    const u = frame.u * N - .5, v = frame.v * N - .5;
    const i = Math.floor(u), j = Math.floor(v);
    let broad = 0;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const tap = faceUVToDir(frame.face, (i + dx + .5) / N, (j + dy + .5) / N);
        const weight = (dx ? u - i : 1 - u + i) * (dy ? v - j : 1 - v + j);
        broad += Math.min(maxCutM, Math.max(0, -.26 * cut[dirToCell(tap, N)])) * weight;
    }
    const p = d.map(c => c * radius);
    let profile = 0;
    for (const id of lookup.get(dirToCell(d, N)) ?? []) {
        const s = segments.get(id);
        const off = p.map((c, k) => c - s.a[k]);
        const t = Math.min(1, Math.max(0, dot(off, s.v) * s.inv));
        const distance = Math.hypot(...off.map((c, k) => c - s.v[k] * t));
        const f = Math.max(0, 1 - distance / s.radius);
        const depth = s.depth + t * (s.end - s.depth);
        profile = Math.max(profile, depth * f * f * (3 - 2 * f));
    }
    const at = 2 * (face * span * span + y * span + x);
    values[at] = Math.round(scale * broad);
    values[at + 1] = Math.round(scale * profile);
}
await mkdir(output, { recursive: true });
await writeFile(join(output, 'cuts.bin.gz'), gzipSync(Buffer.from(values.buffer)));
await writeFile(join(output, 'cuts.json'), JSON.stringify({ seed, radius, span, scale, maxCutM, sourceN: N,
    segments: segments.size }, null, 2) + '\n');
