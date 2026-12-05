// Run the planet top solve on a sampled planet and render maps.
//   node tools/planet-solve/run.mjs SAMPLE_DIR N OUT_DIR [--erode STEPS] [--gorge G] [--K K] [--dt YEARS] [--map W]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { buildGrid, climateWater, solveDrainage, erode, smoothHeights, PLANET_SOLVE_DEFAULTS } from './planetSolve.js';
import { dirToCell } from '../../core/world/hydrology/waterGraph.js';
import { png } from '../../docs/erosion_review/scripts/png.mjs';
import { fineSills, keepSillNeighborhood } from './fineSills.mjs';

const [dir, Ns, out] = process.argv.slice(2);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const N = Number(Ns), steps = arg('--erode', 0), gorge = arg('--gorge', 0.5), K = arg('--K', 4e-6), dt = arg('--dt', 50000), mapW = arg('--map', 2048), youth = arg('--youth', 0), maxCut = arg('--maxcut', Infinity), chan = arg('--channel', 0), pluvial = arg('--pluvial', 0), pluvialCoolC = arg('--pluvialcool', 3), sigma = arg('--smooth', 0);
mkdirSync(out, { recursive: true });
const meta = JSON.parse(readFileSync(`${dir}/planet-${N}.json`, 'utf8'));
const raw = new Float32Array(readFileSync(`${dir}/planet-${N}.f32`).buffer.slice(0));
const n = 6 * N * N;
const h0 = new Float64Array(n), T = new Float32Array(n), Hm = new Float32Array(n);
for (let i = 0; i < n; i++) { h0[i] = raw[i * 4]; T[i] = raw[i * 4 + 1]; Hm[i] = raw[i * 4 + 2]; }
const p = { ...PLANET_SOLVE_DEFAULTS, seaLevelM: meta.seaLevel };
const t0 = performance.now();
const grid = buildGrid(N, meta.radius);
const surveys = await Promise.all(process.argv.flatMap((flag, i) => {
    if (flag !== '--fine-sills') return [];
    const path = process.argv[i + 1];
    if (!path || path.startsWith('--')) throw new Error('--fine-sills requires a fine terrain sample.');
    return [fineSills(grid, meta.seaLevel, path)];
}));
surveys.sort((a, b) => a.source.sampledPitchM - b.source.sampledPitchM);
const sill = surveys[0] ?? null;
if (surveys.length > 1) {
    const sources = surveys.map(survey => survey.source);
    const added = new Set(sill.cells);
    for (const survey of surveys.slice(1)) {
        for (const cell of survey.cells) added.add(cell);
        for (const [edge, height] of survey.sill) if (!sill.sill.has(edge)) sill.sill.set(edge, height);
        for (const [cell, height] of survey.floor) if (!sill.floor.has(cell)) sill.floor.set(cell, height);
    }
    sill.cells = [...added];
    let highestM = -Infinity;
    for (const height of sill.sill.values()) highestM = Math.max(highestM, height);
    sill.source = { ...sill.source, sources, directedEdges: sill.sill.size,
        highestM };
}
if (sill) grid.sill = sill.sill;
const tGrid = performance.now() - t0;
const climate = climateWater(T, Hm, p);
const hs = smoothHeights(grid, h0, sigma, p.seaLevelM);   // the top level's process-scale surface
if (sill && sigma > 0) {
    sill.source.transitionCells = keepSillNeighborhood(hs, h0, grid, sill.cells, 1.5 * sigma);
}
if (process.argv.includes('--survey-routing-heights')) {
    if (!sill) throw new Error('Surveyed routing heights require a fine terrain sample.');
    // Coarse mean elevation is useful for relief. A surveyed channel can
    // use the actual in-cell low point and the measured pass on either side.
    for (const [cell, height] of sill.floor) hs[cell] = height;
    sill.source.surveyedRoutingCells = sill.floor.size;
}
let h = hs, d, erodeMs = 0;
if (steps > 0) {
    const te = performance.now();
    // Pluvial history: erosion runs under a wetter, cooler past climate; the
    // present climate then decides which basins hold water.
    const past = pluvial > 0 ? climateWater(T.map(t => t - pluvialCoolC), Hm.map(x => Math.min(1, x + pluvial)), p) : climate;
    const r = erode(grid, hs, past, steps, { K, dtYears: dt, gorge, youth, maxCutM: maxCut, channelAreaKm2: chan, tempC: T, lakeProtectionClimate: climate, p, onStep: (s, hh, dd) => { if (s % 5 === 4 || s === steps - 1) console.log(`step ${s + 1}/${steps} lakes ${dd.lakes.length}`); } });
    erodeMs = performance.now() - te;
    h = r.h;
}
d = solveDrainage(grid, h, climate, p);
const mem = process.memoryUsage().rss / 2 ** 20;

// ---- Summary ----
const { area } = grid;
const sea = p.seaLevelM;
let land = 0, endo = 0;
for (let c = 0; c < n; c++) if (h[c] > sea) { land += area[c]; if (d.sinkKind[d.basin[c]] === 'terminal') endo += area[c]; }
const drawn = d.lakes.filter(L => L.maxDepth >= p.lakeMinDepthM && L.wetArea >= p.lakeMinAreaKm2 * 1e6);
const cellLen = c => d.recvDist[c] || Math.sqrt(area[c]);
const len = { perennial: 0, wash: 0 }, byOrder = {};
for (let c = 0; c < n; c++) if (d.river[c]) {
    const L = cellLen(c) / 1000;
    if (d.river[c] === 2) len.perennial += L; else len.wash += L;
    byOrder[d.strahler[c]] = (byOrder[d.strahler[c]] ?? 0) + L;
}
// Every river ends at the sea or a lake: walk each river's downstream end.
let endsSea = 0, endsLake = 0, endsOther = 0;
const trunkSinks = { sea: 0, terminalLake: 0, dryPan: 0, other: 0 };
for (let c = 0; c < n; c++) {
    if (!d.river[c]) continue;
    if (d.A[c] >= 100e6) {
        const basin = d.basin[c], kind = d.sinkKind[basin];
        if (kind === 'sea') trunkSinks.sea++;
        else if (kind === 'terminal') {
            const lake = d.lakes[d.sinkRef[basin]];
            if (lake.wetCells > 0) trunkSinks.terminalLake++;
            else trunkSinks.dryPan++;
        } else trunkSinks.other++;
    }
    const to = d.recv[c];
    if (to >= 0 && d.river[to]) continue;
    if (to < 0 || h[to] <= sea) endsSea++; else if (d.lakeOf[to] >= 0) endsLake++; else endsOther++;
}
const basins = [...d.basinArea.keys()].map(b => ({ b, km2: d.basinArea[b] / 1e6, kind: d.sinkKind[b] })).sort((x, y) => y.km2 - x.km2);
const summary = {
    N, cellKm: Math.sqrt(4 * Math.PI * meta.radius ** 2 / n) / 1000, radiusKm: meta.radius / 1000,
    ...(sill ? { fineSills: sill.source } : {}),
    landKm2: land / 1e6, endorheicLandFraction: endo / land,
    depressions: d.lakes.length,
    drawnLakes: { count: drawn.length, overflowing: drawn.filter(L => !L.terminal).length, terminal: drawn.filter(L => L.terminal && L.wetCells > 0).length,
        dryPans: d.lakes.filter(L => L.terminal && L.wetCells === 0 && L.area >= p.lakeMinAreaKm2 * 1e6).length,
        areaKm2: drawn.reduce((a, L) => a + L.wetArea, 0) / 1e6 },
    riverKm: { perennial: Math.round(len.perennial), dryWash: Math.round(len.wash), byStrahler: Object.fromEntries(Object.entries(byOrder).map(([k, v]) => [k, Math.round(v)])) },
    riverEnds: { sea: endsSea, lake: endsLake, other: endsOther },
    trunkSinks,
    largestBasinsKm2: basins.slice(0, 8).map(b => `${Math.round(b.km2)} ${b.kind}`),
    timingMs: { grid: Math.round(tGrid), erode: Math.round(erodeMs), ...Object.fromEntries(Object.entries(d.timing).map(([k, v]) => [k, Math.round(v)])) },
    rssMiB: Math.round(mem), erosion: steps ? { steps, K, dtYears: dt, gorge, youth, maxCutM: maxCut, channelAreaKm2: chan, pluvial, pluvialCoolC, smoothSigmaM: sigma } : null,
};
writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));

// ---- Fields for later levels ----
const f32 = a => Buffer.from(Float32Array.from(a).buffer);
writeFileSync(`${out}/height.f32`, f32(h));
writeFileSync(`${out}/discharge.f32`, f32(d.Q));
writeFileSync(`${out}/catchment.f32`, f32(d.A));
writeFileSync(`${out}/receiver.i32`, Buffer.from(d.recv.buffer));
writeFileSync(`${out}/basin.i32`, Buffer.from(d.basin.buffer));
writeFileSync(`${out}/river.u8`, Buffer.from(d.river.buffer));
writeFileSync(`${out}/lakes.json`, JSON.stringify(drawn.map(L => ({ id: L.id, level: +L.level.toFixed(1), spill: +L.spill.toFixed(1), areaKm2: +(L.wetArea / 1e6).toFixed(2),
    maxDepthM: +L.maxDepth.toFixed(1), terminal: L.terminal, inflowM3s: +(L.inflow / 3.15576e7).toFixed(3), outflowM3s: +(L.outflow / 3.15576e7).toFixed(3), exit: L.exitTo }))));
{
    const water = new Uint8Array(n);   // 1 overflowing lake, 2 terminal lake, 3 dry pan
    for (const L of d.lakes) {
        if (L.maxDepth < 2) continue;
        for (const c of L.cells) {
            if (L.terminal ? L.wetSet.has(c) && L.wetCells > 0 : h[c] < L.level) water[c] = L.terminal ? 2 : 1;
            else if (L.terminal && L.wetCells === 0 && L.area > 1e6) water[c] = 3;
        }
    }
    writeFileSync(`${out}/water.u8`, Buffer.from(water.buffer));
}
if (steps) {
    const v = []; for (let c = 0; c < n; c++) if (h0[c] > sea && h[c] < hs[c] - 0.01) v.push(h[c] - hs[c]);
    v.sort((a, b) => a - b);
    summary.loweredCells = { fractionOfLand: v.length / [...h0].filter(x => x > sea).length, p50: +v[v.length >> 1].toFixed(1), p5: +v[Math.floor(v.length * 0.05)].toFixed(1), min: +v[0].toFixed(1) };
    writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2));
}
if (steps) writeFileSync(`${out}/displacement.f32`, f32(h.map((v, i) => v - hs[i])));

// ---- Maps (equirectangular) ----
const W = mapW, H = W / 2;
const cellAt = new Int32Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const lat = Math.PI / 2 - (y + 0.5) / H * Math.PI, lon = (x + 0.5) / W * 2 * Math.PI - Math.PI;
    cellAt[y * W + x] = dirToCell([Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)], N);
}
// Hillshade per cell from neighbour differences in the local tangent frame.
const shade = new Float32Array(n);
{
    const { start, nbr, dist, dir: P } = grid;
    for (let c = 0; c < n; c++) {
        const px = P[c * 3], py = P[c * 3 + 1], pz = P[c * 3 + 2];
        let ex = pz, ey = 0, ez = -px; const el = Math.hypot(ex, ez) || 1; ex /= el; ez /= el;          // east = up x p
        const nx = py * ez - pz * ey, ny = pz * ex - px * ez, nz = px * ey - py * ex;                   // north = p x east
        let ge = 0, gn = 0;
        for (let k = start[c]; k < start[c + 1]; k++) {
            const o = nbr[k], dx = P[o * 3] - px, dy = P[o * 3 + 1] - py, dz = P[o * 3 + 2] - pz;
            const de = dx * ex + dy * ey + dz * ez, dn = dx * nx + dy * ny + dz * nz, l2 = de * de + dn * dn || 1;
            const s = (h[o] - h[c]) / dist[k];
            ge += s * de / Math.sqrt(l2); gn += s * dn / Math.sqrt(l2);
        }
        const cnt = (start[c + 1] - start[c]) / 2;
        ge /= cnt; gn /= cnt;
        shade[c] = Math.max(0, Math.min(1, 0.62 - 6 * (ge * 0.7 - gn * 0.7)));
    }
}
const elev = (c) => {
    const v = h[c];
    if (v <= sea) { const t = Math.min(1, (sea - v) / 2500); return [40 - 20 * t, 70 - 30 * t, 105 - 35 * t]; }
    const t = Math.min(1, (v - sea) / 3500);
    const arid = Math.min(1, Math.max(0, (0.45 - Hm[c]) / 0.25)), cold = Math.min(1, Math.max(0, (-4 - T[c]) / 10));
    let base = [128 + 40 * t, 140 + 20 * t, 104 + 40 * t];
    base = base.map((b, k) => b * (1 - arid) + [196, 170, 120][k] * arid);
    base = base.map((b, k) => b * (1 - cold) + [228, 232, 236][k] * cold);
    return base;
};
function render(file, color) {
    const rgb = new Uint8Array(W * H * 3);
    for (let i = 0; i < W * H; i++) { const c = color(cellAt[i]); for (let k = 0; k < 3; k++) rgb[i * 3 + k] = Math.max(0, Math.min(255, c[k])); }
    png(`${out}/${file}`, W, H, rgb);
}
const water = (c, base) => {
    const L = d.lakeOf[c];
    if (h[c] > sea && L >= 0) {
        const lake = d.lakes[L];
        if (h[c] < lake.level && lake.maxDepth >= 2) return lake.terminal ? [70, 160, 150] : [50, 105, 170];
        if (lake.terminal && lake.area > 1e6) return [235, 228, 205];                                   // dry pan / salt flat
    }
    if (d.river[c] === 2) return d.strahler[c] >= 4 ? [25, 75, 160] : [45, 110, 190];
    if (d.river[c] === 1) return [150, 95, 50];
    return base;
};
render('drainage.png', c => water(c, elev(c).map(v => v * (0.55 + 0.6 * shade[c]))));
const hue = b => { const x = Math.sin(b * 12.9898) * 43758.5453; const f = x - Math.floor(x); const g = Math.sin(b * 78.233) * 12345.678; return [80 + 150 * f, 80 + 150 * (g - Math.floor(g)), 80 + 150 * ((f * 7.13) % 1)]; };
render('basins.png', c => {
    if (h[c] <= sea) return [30, 45, 70];
    const b = d.basin[c];
    const big = d.basinArea[b] > 400e6;
    let col = big ? hue(b) : [170, 170, 170];
    if (d.sinkKind[b] === 'terminal') col = col.map((v, k) => v * 0.45 + [220, 150, 60][k] * 0.55);
    col = col.map(v => v * (0.7 + 0.4 * shade[c]));
    return d.river[c] ? (d.river[c] === 2 ? [20, 40, 120] : [110, 60, 20]) : col;
});
render('runoff.png', c => {
    if (h[c] <= sea) return [30, 45, 70];
    const r = Math.min(1, Math.log10(1 + climate.R[c]) / 3.2);
    return [250 - 220 * r, 225 - 120 * r, 160 + 60 * r].map(v => v * (0.75 + 0.3 * shade[c]));
});
console.log('maps written to', out);
