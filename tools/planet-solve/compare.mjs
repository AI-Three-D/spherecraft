// Phase 2 gate: trunk routes (catchment > AREA km2) of a coarse run lie within
// TOL km of the fine run's trunks for >= 90 % of their length, both ways.
//   node tools/planet-solve/compare.mjs COARSE_OUT NC FINE_OUT NF RADIUS_M [AREA=100] [TOL=2]
import { readFileSync, writeFileSync } from 'node:fs';
import { cellDir, dirToCell, makeNeighbors } from '../../core/world/hydrology/waterGraph.js';

const [ca, ncs, fa, nfs, rs, as = '100', ts = '2'] = process.argv.slice(2);
const NC = +ncs, NF = +nfs, R = +rs, AREA = +as * 1e6, TOL = +ts * 1000;
const load = (dir, N) => ({
    N,
    A: new Float32Array(readFileSync(`${dir}/catchment.f32`).buffer.slice(0)),
    recv: new Int32Array(readFileSync(`${dir}/receiver.i32`).buffer.slice(0)),
    river: new Uint8Array(readFileSync(`${dir}/river.u8`)),
});
const C = load(ca, NC), F = load(fa, NF);
// Spatial hash on a grid of cells about TOL across.
const NH = Math.max(8, Math.round(Math.PI / 2 * R / TOL));
const nbh = makeNeighbors(NH);
function index(run) {
    const buckets = new Map();
    for (let c = 0; c < run.A.length; c++) if (run.river[c] && run.A[c] >= AREA) {
        const b = dirToCell(cellDir(c, run.N), NH);
        if (!buckets.has(b)) buckets.set(b, []);
        buckets.get(b).push(c);
    }
    return buckets;
}
const angle = (a, b) => Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * R;
function score(src, dst, dstIndex) {
    let total = 0, near = 0;
    for (let c = 0; c < src.A.length; c++) {
        if (!src.river[c] || src.A[c] < AREA) continue;
        const d = cellDir(c, src.N);
        const to = src.recv[c];
        const L = to >= 0 ? angle(d, cellDir(to, src.N)) : 0;
        total += L;
        const b = dirToCell(d, NH);
        const { list, count } = nbh(b);
        const cand = [b, ...Array.from(list.subarray(0, count))];
        let hit = false;
        for (const k of cand) {
            for (const o of dstIndex.get(k) ?? []) if (angle(d, cellDir(o, dst.N)) <= TOL) { hit = true; break; }
            if (hit) break;
        }
        if (hit) near += L;
    }
    return { trunkKm: total / 1000, withinTolFraction: near / total };
}
const ic = index(C), iF = index(F);
const report = { areaKm2: AREA / 1e6, tolKm: TOL / 1000, coarseToFine: score(C, F, iF), fineToCoarse: score(F, C, ic) };
console.log(JSON.stringify(report, null, 2));
if (process.argv[9]) writeFileSync(process.argv[9], JSON.stringify(report, null, 2));
