// A game export with fine windows: the base export's planet, each window's baked ground (bakeGround.mjs) as a site
// window of the atlas with the fine height encoding, and the water the window's solver found (water_lab.py) as the
// game's lakes: one record per water body at its level, its mask the body's own cells (and texels that hold no other
// water's ground under that level). The water's shore is where the drawn ground meets the level: the ground's own
// contour; the mask only keeps one body's level off another's ground.
//
//   node tools/erosion-oracle/fine/fineExport.mjs BASE_EXPORT_DIR OUT_DIR WINDOW_DIR [WINDOW_DIR ...]
// env: HALO (cells over which a window blends in, default 128), MIN_AREA_M2 (smallest body published, default 100),
// WETNESS_FROM (an export whose wetness.json/bin.gz to copy), WATER_ONLY=1 (no window layers: the game draws the base
// export's own ground, which the windows must have been baked from, and only the water is added; HALO is then the
// margin of the solve's edge left out, e.g. 16), RIVER_Q_MIN (default 0.25 m3/s), DRAWN_WINDOW (a plain bake of the
// same window: the rivers' levels and meanders on the ground the game draws, when the solve's was baked with SUB),
// MEANDER=0, WIDTH_VARY=0, RIVER_DRAW_Q_MIN (the least flow drawn as a river, default RIVER_Q_MIN; the bodies and
// pools are still those of RIVER_Q_MIN), RIVER_HW_MIN (the least half-width drawn, m, default 0: a channel narrower
// than the near tiles' vertex spacing cannot be drawn whole, the ground's triangles stand over its water), JOIN_LAKES=0
// (rivers never meet lower water they touch: it is kept off them), JOIN_AHEAD_M (default 200).
// LAKE_MIN_DEPTH_M (default 1: a body is published where the drawn ground holds it this deep somewhere, MIN_AREA_M2 of
// it under its level), CAPTURE=0 (rivers beside lower water keep the solve's course), CAPTURE_DROP_M (default 0.5).
// NECKS=0 (no river drawn through a lake's dry necks), NECK_DEPTH_M (default 0.15: drawn ground less than this under the
// level counts as dry), // SUB_WINDOW (the solve's window baked again with argmin.u8, bakeGround.mjs SUB: the rivers on its lowest samples).
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { faceUVToDir, dirToFaceUV } from '../../../core/world/hydrology/waterGraph.js';
import { tangentBasis, planeToDir, dirToPlane } from '../../../core/world/hydrology/lakeRefine.js';
import { ORACLE_ATLAS_OFFSET_M as OFFSET, ORACLE_ATLAS_SCALE as SCALE } from '../../../core/world/terrain-generator/planetCutPreview.js';
import { prefilterGrid } from '../game/splinePrefilter.mjs';
import { meanderReach } from './meander.mjs';
import { riverWidthFactor } from '../../../core/world/water/riverSection.js';

const [baseDir, outDir, ...winDirs] = process.argv.slice(2);
if (!winDirs.length) { console.error('usage: fineExport.mjs BASE_EXPORT_DIR OUT_DIR WINDOW_DIR ...'); process.exit(2); }
const HALO = Number(process.env.HALO ?? 128), MIN_AREA = Number(process.env.MIN_AREA_M2 ?? 25000), MAX_MASK = 128;
const base = JSON.parse(await readFile(join(baseDir, 'oracle.json'), 'utf8'));
if (base.windows?.length) throw new Error('the base export already has windows');
const raw = gunzipSync(await readFile(join(baseDir, 'oracle.bin.gz')));
const span = base.span, planeSize = span * span * 2;
const WATER_ONLY = process.env.WATER_ONLY === '1';
const layers = WATER_ONLY ? 6 : 6 + 1 + winDirs.length;
const values = new Uint16Array(layers * planeSize);
values.set(new Uint16Array(raw.buffer, raw.byteOffset, 6 * planeSize));
const texel = (layer, x, y, r, g) => { const at = layer * planeSize + 2 * (y * span + x); values[at] = r; values[at + 1] = g; };
if (!WATER_ONLY) texel(6, 0, 0, winDirs.length, 2);   // 2: fine height encoding
const unit = v => { const l = Math.hypot(...v); return v.map(x => x / l); };
// a direction on the plane of a cube face (waterGraph.js faceUVToDir, extended past the face's edge): a window may
// reach over the edge of its face (its nodes are directions on that plane), and dirToFaceUV there gives the other
// face's coordinates
const FACE_AXES = [[[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]], [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]]];
const onFace = (d, face) => {
    const [nn, ax, ay] = FACE_AXES[face], dot = a => d[0] * a[0] + d[1] * a[1] + d[2] * a[2], k = dot(nn);
    return k > 0 ? { u: (dot(ax) / k + 1) / 2, v: (dot(ay) / k + 1) / 2 } : null;
};
const lakes = [], windowsMeta = [], windowRivers = [];
const RIVER_Q_MIN = Number(process.env.RIVER_Q_MIN ?? 0.25), SEA = base.seaLevel;
const JOIN_LAKES = process.env.JOIN_LAKES !== '0', JOIN_AHEAD_M = Number(process.env.JOIN_AHEAD_M ?? 200), LINE_MARGIN_M = Number(process.env.LINE_MARGIN_M ?? 8);
const RIVER_DRAW_Q_MIN = Number(process.env.RIVER_DRAW_Q_MIN ?? RIVER_Q_MIN), RIVER_HW_MIN = Number(process.env.RIVER_HW_MIN ?? 0);
// BANKFULL_K: the flow that fills a channel to its banks, in multiples of the mean flow the river carries (default 6)
const smooth01 = x => { const t = Math.min(1, Math.max(0, x)); return t * t * (3 - 2 * t); };
const BANKFULL_K = Number(process.env.BANKFULL_K ?? 6), WIDTH_SIGMA = Number(process.env.WIDTH_SIGMA ?? 0.35);
const MEANDER = process.env.MEANDER !== '0', WIDTH_VARY = process.env.WIDTH_VARY !== '0';
const POOL_K = Number(process.env.POOL_K ?? 2), POOL_MIN_M = Number(process.env.POOL_MIN_M ?? 0.3);
const NECKS = process.env.NECKS !== '0', NECK_DEPTH_M = Number(process.env.NECK_DEPTH_M ?? 0.15);
const LAKE_MIN_DEPTH = Number(process.env.LAKE_MIN_DEPTH_M ?? 2.5), LAKE_MIN_MEAN_DEPTH = Number(process.env.LAKE_MIN_MEAN_DEPTH_M ?? 1.0);
const LAKE_MIN_WET_SHARE = Number(process.env.LAKE_MIN_WET_SHARE ?? 0.75), LAKE_MIN_INTERIOR_M2 = Number(process.env.LAKE_MIN_INTERIOR_M2 ?? 2500);
const CAPTURE = process.env.CAPTURE !== '0', CAPTURE_DROP_M = Number(process.env.CAPTURE_DROP_M ?? 0.5);
let minH = base.minHeightM, maxH = base.maxHeightM;
for (const [k, wd] of winDirs.entries()) {
    const W = JSON.parse(await readFile(join(wd, 'window.json'), 'utf8')), n = W.nx + 1, layer = 7 + k;
    if (WATER_ONLY && W.export !== baseDir.split('/').filter(Boolean).pop()) throw new Error(`window ${wd} was baked from ${W.export}, not the base`);
    if (!WATER_ONLY && n > span) throw new Error(`window ${wd}: ${n} nodes a side, the atlas holds ${span}`);
    if (W.i0 + 32768 > 65535 || W.j0 + 32768 > 65535) throw new Error('window offset beyond the header encoding');
    const ground = new Float32Array((await readFile(join(wd, 'ground.f32'))).buffer.slice(0));
    const level = new Float32Array((await readFile(join(wd, 'level.f32'))).buffer.slice(0));
    const label = new Int32Array((await readFile(join(wd, 'label.i32'))).buffer.slice(0));
    // the ground the game draws at the nodes (a plain bake of the same window, DRAWN_WINDOW), for the rivers: the
    // solve's ground (SUB=4, each node the lowest of 4x4 samples) keeps lakes from leaking, but it lies 0.5-1 m under
    // the drawn ground on any slope, and a river's level on it was buried there (more than half the length of the
    // small rivers by over 0.3 m; such a narrow cut the river field's blur fills, and the river was not drawn)
    let drawn = ground;
    if (process.env.DRAWN_WINDOW) {
        const DW = JSON.parse(await readFile(join(process.env.DRAWN_WINDOW, 'window.json'), 'utf8'));
        for (const key of ['face', 'N', 'i0', 'j0', 'nx', 'ny', 'export']) if (DW[key] !== W[key]) throw new Error(`DRAWN_WINDOW: ${key} differs from ${wd}`);
        if (DW.sub > 1) throw new Error('DRAWN_WINDOW must be a plain bake (no SUB)');
        drawn = new Float32Array((await readFile(join(process.env.DRAWN_WINDOW, 'ground.f32'))).buffer.slice(0));
    }
    if (!WATER_ONLY) {
        // nodes: the interpolating spline's coefficients (the drawn ground passes through the baked heights)
        const coef = Float64Array.from(ground);
        prefilterGrid(coef, 0, n, n, 'clamp');
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
            const e = Math.max(1, Math.min(65535 * 65536, Math.round((coef[y * n + x] + OFFSET) * SCALE * 65536)));
            texel(layer, x, y, Math.floor(e / 65536), e % 65536);
    }
    for (const h of ground) { minH = Math.min(minH, h); maxH = Math.max(maxH, h); }
    texel(6, 0, k + 1, W.face, Math.log2(W.N));
    texel(6, 1, k + 1, W.i0 + 32768, W.j0 + 32768);
    texel(6, 2, k + 1, W.nx, W.ny);
    texel(6, 3, k + 1, HALO, layer);
    windowsMeta.push({ site: W.pose, level: 'fine', face: W.face, N: W.N, i0: W.i0, j0: W.j0, nx: W.nx, ny: W.ny, halo: HALO,
        source: wd, layer, precision: 'fine' });
    }
    // water bodies away from the blend (where the window is drawn alone)
    const cellM = W.cellM, nodeDir = (x, y) => faceUVToDir(W.face, (W.i0 + x) / W.N, (W.j0 + y) / W.N);
    // the rivers' ground and course (SUB_WINDOW: the solve's own bake again, with argmin.u8): each river cell at the
    // sample its height came from, the lowest of the cell's SUB x SUB, its surface over that height. The ground the game
    // draws holds troughs narrower than a cell (gullies, the relief's hollows) that the solve finds (its ground is the
    // lowest sample) and its nodes miss: on the nodes' ground a river in such a trough stood metres over the lake the
    // trough runs beside (r2 lake 244, river 3.5 m over it for 600 m, owner 2026-12-16), on the cell centres' line
    // it was cut into the trough's side. Without SUB_WINDOW: the cell's node and the drawn ground there.
    let riverGround = drawn, riverDir = c => nodeDir(c % n, Math.floor(c / n));
    if (process.env.SUB_WINDOW) {
        const SW = JSON.parse(await readFile(join(process.env.SUB_WINDOW, 'window.json'), 'utf8'));
        for (const key of ['face', 'N', 'i0', 'j0', 'nx', 'ny', 'export', 'sub']) if (SW[key] !== W[key]) throw new Error(`SUB_WINDOW: ${key} differs from ${wd}`);
        const g2 = new Float32Array((await readFile(join(process.env.SUB_WINDOW, 'ground.f32'))).buffer.slice(0));
        for (let c = 0; c < n * n; c += 9973) if (g2[c] !== ground[c]) throw new Error('SUB_WINDOW: its ground is not the solve\'s');
        const at = await readFile(join(process.env.SUB_WINDOW, 'argmin.u8')), S = SW.sub;
        riverGround = ground;
        riverDir = c => { const a = at[c] % S, b = (at[c] - a) / S, x = c % n, y = (c - x) / n;
            return faceUVToDir(W.face, (W.i0 + x + (a + 0.5) / S - 0.5) / W.N, (W.j0 + y + (b + 0.5) / S - 0.5) / W.N); };
    }
    // the banks a river runs between: the drawn ground (bilinear between the plain bake's nodes) where its line runs.
    // A river's surface stands under them by its channel's freeboard (BANKFULL_K x its flow fills the channel to the
    // banks): the river field only digs (bed at the surface less the depth) and never raises a bank, so a surface over
    // its banks (median 0.45 m over them with the surface at the lowest sample plus the depth, t18kcy7) stood over the
    // floodplain to the field's reach and ended there in straight walls and blocks, the bed showing through.
    const drawnAt = d => {
        const o = onFace(d, W.face);
        if (!o) return NaN;
        const fx = Math.min(n - 1.001, Math.max(0, o.u * W.N - W.i0)), fy = Math.min(n - 1.001, Math.max(0, o.v * W.N - W.j0));
        const i = Math.floor(fx), j = Math.floor(fy), a = fx - i, b = fy - j, c = j * n + i;
        return (drawn[c] * (1 - a) + drawn[c + 1] * a) * (1 - b) + (drawn[c + n] * (1 - a) + drawn[c + n + 1] * a) * b;
    };
    const freeboardOf = Q => 0.30 * (BANKFULL_K * Q) ** 0.35 - 0.30 * Q ** 0.35;
    const bodies = new Map();
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        const b = label[y * n + x];
        if (b <= 0) continue;
        let s = bodies.get(b);
        if (!s) bodies.set(b, s = { cells: [], level: -Infinity, inner: true });
        s.cells.push(y * n + x);
        s.level = Math.max(s.level, level[y * n + x]);
        if (Math.min(x, y, n - 1 - x, n - 1 - y) < HALO) s.inner = false;
    }
    const nodeAt = d => {
        const f = onFace(d, W.face);
        if (!f) return -1;
        const x = Math.round(f.u * W.N - W.i0), y = Math.round(f.v * W.N - W.j0);
        return x < 0 || y < 0 || x >= n || y >= n ? -1 : y * n + x;
    };
    // the sea: water_lab.py's sea.u8 (ground under sea level in the level's ocean), else all ground under sea level
    const seaFile = await readFile(join(wd, 'sea.u8')).catch(() => null);
    const isSea = seaFile ? (c => seaFile[c] === 1) : (c => ground[c] < SEA);
    const q = new Float32Array((await readFile(join(wd, 'q.f32'))).buffer.slice(0));
    const rcv = new Int32Array((await readFile(join(wd, 'rcv.i32'))).buffer.slice(0));
    // A body is a lake only where the ground the game draws holds contiguous, substantial basins:
    // each 4-connected drawn-wet component must clear MIN_AREA, LAKE_MIN_INTERIOR_M2 (rejecting thin slivers),
    // LAKE_MIN_DEPTH_M (max depth) and LAKE_MIN_MEAN_DEPTH_M (mean depth), and the kept components must cover at
    // least LAKE_MIN_WET_SHARE of the solve body. Detached satellite puddles are dropped from validLake so they
    // never show as shotgun specks around a lake; rejected bodies on rivers pass through as smooth river pools.
    const cellArea = cellM * cellM;
    const wetStamp = new Int32Array(n * n), visited = new Int32Array(n * n), validLake = new Int32Array(n * n);
    const bfsQ = [];
    for (const [b, s] of bodies) {
        for (const c of s.cells) if (drawn[c] < s.level) wetStamp[c] = b;
        const keptCells = [];
        for (const start of s.cells) {
            if (wetStamp[start] !== b || visited[start] === b) continue;
            visited[start] = b;
            bfsQ.length = 0;
            bfsQ.push(start);
            let head = 0, maxD = 0, sumD = 0, interior = 0;
            while (head < bfsQ.length) {
                const c = bfsQ[head++], x = c % n, y = (c - x) / n;
                const d = s.level - drawn[c];
                if (d > maxD) maxD = d;
                sumD += d;
                let nbrWet = 0;
                const tryNbr = nc => {
                    if (wetStamp[nc] !== b) return;
                    nbrWet++;
                    if (visited[nc] !== b) { visited[nc] = b; bfsQ.push(nc); }
                };
                if (x > 0) tryNbr(c - 1);
                if (x + 1 < n) tryNbr(c + 1);
                if (y > 0) tryNbr(c - n);
                if (y + 1 < n) tryNbr(c + n);
                if (nbrWet === 4) interior++;
            }
            const area = bfsQ.length * cellArea, meanD = sumD / bfsQ.length;
            if (area >= MIN_AREA && interior * cellArea >= LAKE_MIN_INTERIOR_M2 && maxD >= LAKE_MIN_DEPTH && meanD >= LAKE_MIN_MEAN_DEPTH) {
                for (let i = 0; i < bfsQ.length; i++) keptCells.push(bfsQ[i]);
            }
        }
        s.validCells = keptCells;
        s.holds = keptCells.length > 0 && (keptCells.length / s.cells.length) >= LAKE_MIN_WET_SHARE;
        if (s.holds) for (const c of keptCells) validLake[c] = b;
    }
    const inner = c => { const x = c % n, y = Math.floor(c / n); return Math.min(x, y, n - 1 - x, n - 1 - y) >= HALO / 2; };
    let onRiver, pools, lk, poolLevel, publishedSet;
    const classify = () => {
        // the bodies a river (RIVER_Q_MIN) runs into or out of
        onRiver = new Set();
        for (let c = 0; c < n * n; c++) {
            const r = rcv[c];
            if (r < 0 || q[c] < RIVER_Q_MIN) continue;
            if (!(label[c] > 0) && label[r] > 0) onRiver.add(label[r]);
            if (label[c] > 0 && !(label[r] > 0) && !isSea(r)) onRiver.add(label[c]);
        }
        // pools: a body on a river no deeper than POOL_K times its outflow's flow depth (bankfull 0.30 Q^0.35; at
        // least POOL_MIN_M) is the river's own slack water, not a lake: a river's surface stands its flow depth over
        // the sill it leaves by, so such a hollow lies within the flowing water. So is one on a river that the drawn
        // ground does not hold as a lake (above): a wide spot of the river. Not published; the river runs through it,
        // its surface level across it at the sill's level and the flow's depth over it.
        const outQ = new Map();
        for (let c = 0; c < n * n; c++) {
            const r = rcv[c];
            if (label[c] > 0 && r >= 0 && !(label[r] > 0) && !isSea(r)) outQ.set(label[c], Math.max(outQ.get(label[c]) ?? 0, q[r]));
        }
        pools = new Set();
        for (const [b, s] of bodies) {
            if (!onRiver.has(b)) continue;
            if (!s.holds) { pools.add(b); continue; }
            const Q = outQ.get(b) ?? 0;
            if (Q < RIVER_Q_MIN) continue;
            let deepest = 0;
            for (const c of s.cells) deepest = Math.max(deepest, s.level - ground[c]);
            if (deepest < Math.max(POOL_MIN_M, POOL_K * 0.30 * Q ** 0.35)) pools.add(b);
        }
        lk = Int32Array.from(label, b => (pools.has(b) ? 0 : b)); poolLevel = new Float32Array(n * n).fill(NaN);
        for (const b of pools) for (const c of bodies.get(b).cells) poolLevel[c] = bodies.get(b).level;
        // under the sea's level: the game's sea is drawn over all ground under it, joined to the ocean or not, so a
        // body there lay under the sea's surface; drawn by the river field, which the sea gives way to, it showed
        // through the sea as a lower sheet (and a river's channel through it as a track)
        publishedSet = new Set();
        for (const [b, s] of bodies) if (!pools.has(b) && s.holds && s.inner && s.level > SEA) publishedSet.add(b);
    };
    classify();
    // capture: a river that runs beside lower standing water drains into it. On the solve's ground the river's
    // trough and the lake lie side by side at about one level; on the ground the game draws the trough is filled in
    // (25 m nodes), the river's surface stood metres over a lake one or two cells off, along it for hundreds of metres
    // (owner 2026-12-16: "it would drain into the lake"). Where a river cell's surface on the drawn ground stands over
    // CAPTURE_DROP_M above a published body next to it (or two cells off with the drawn ground between under the
    // river's surface) and the river does not reach that level within JOIN_AHEAD_M anyway, the cell's flow goes into
    // the body; the flow is summed again over the changed receivers (each cell's own runoff less its loss as the solve
    // had it), so the body's outlet carries the river on.
    const capture = { n: 0, rounds: 0, ahead: 0, loop: 0 };
    if (CAPTURE) {
        const climate = JSON.parse(await readFile(join(wd, 'water.json'), 'utf8')).climate;
        // each cell's own loss (water.json's lossM is the centre cell's; a window spans climates) where the solve wrote it
        const lossFile = join(wd, 'loss.f32');
        const lossM = existsSync(lossFile) ? new Float32Array((await readFile(lossFile)).buffer.slice(0)) : null;
        const lossAt = c => (lossM ? lossM[c] : climate.lossM) * cellM * cellM / 3.15576e7;
        const donorsSum = new Float64Array(n * n);
        for (let c = 0; c < n * n; c++) if (rcv[c] >= 0) donorsSum[rcv[c]] += q[c];
        const base = new Float64Array(n * n);
        for (let c = 0; c < n * n; c++) base[c] = q[c] > 0 ? q[c] - donorsSum[c] : -lossAt(c);
        const flowOrder = () => {
            const indeg = new Int32Array(n * n), order = new Int32Array(n * n);
            for (let c = 0; c < n * n; c++) if (rcv[c] >= 0) indeg[rcv[c]]++;
            let h = 0, t = 0;
            for (let c = 0; c < n * n; c++) if (!indeg[c]) order[t++] = c;
            while (h < t) { const c = order[h++], r = rcv[c]; if (r >= 0 && --indeg[r] === 0) order[t++] = r; }
            if (t !== n * n) throw new Error(`capture: the receivers hold a cycle (${n * n - t} cells)`);
            return order;
        };
        const depthOf = Q => 0.30 * Math.max(Q, 0) ** 0.35;
        for (let round = 0; round < 8; round++) {
            const order = flowOrder(), surf = new Float32Array(n * n).fill(Infinity), done = new Uint8Array(n * n);
            let changed = 0;
            for (const c of order) {
                const r = rcv[c];
                if (q[c] >= RIVER_Q_MIN && !(lk[c] > 0) && !isSea(c)) {
                    surf[c] = Math.min(surf[c], (Number.isNaN(poolLevel[c]) ? riverGround[c] : poolLevel[c]) + depthOf(q[c]));
                    if (r >= 0) surf[r] = Math.min(surf[r], surf[c]);
                } else continue;
                if (done[c] || !inner(c)) continue;
                const x = c % n, y = (c - x) / n;
                let low = surf[c] - CAPTURE_DROP_M, into = -1, via = -1;
                for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
                    const a = x + dx, e = y + dy;
                    if ((!dx && !dy) || a < 0 || e < 0 || a >= n || e >= n) continue;
                    const t = e * n + a, b = lk[t];
                    if (!publishedSet.has(b) || !(bodies.get(b).level < low)) continue;
                    let m = -1;
                    if (Math.max(Math.abs(dx), Math.abs(dy)) === 2) {
                        m = (y + Math.round(dy / 2)) * n + x + Math.round(dx / 2);
                        if (!(riverGround[m] < surf[c]) || lk[m] > 0) continue;
                    }
                    low = bodies.get(b).level; into = t; via = m;
                }
                if (into < 0) continue;
                const L = low, b = lk[into];
                // reaches it (or its level) anyway within JOIN_AHEAD_M: met there, not captured
                let ahead = false, s2 = surf[c];
                for (let k = 0, d = rcv[c]; d >= 0 && k * cellM <= JOIN_AHEAD_M; k++, d = rcv[d]) {
                    if (lk[d] === b) { ahead = true; break; }
                    s2 = Math.min(s2, (lk[d] > 0 || Number.isNaN(poolLevel[d]) ? riverGround[d] : poolLevel[d]) + depthOf(q[c]));
                    if (s2 <= L) { ahead = true; break; }
                }
                if (ahead) { capture.ahead++; continue; }
                // the body's own outflow must not come back through this cell
                let loop = false;
                for (let k = 0, d = into; d >= 0 && k < n * 4; k++, d = rcv[d]) if (d === c || d === via) { loop = true; break; }
                if (loop) { capture.loop++; continue; }
                if (via >= 0) { rcv[via] = into; rcv[c] = via; } else rcv[c] = into;
                changed++;
                // the river below has lost this flow: nothing more is captured off it this round
                for (let k = 0, d = c; d >= 0 && k < n * 4; k++, d = rcv[d]) done[d] = 1;
            }
            if (!changed) break;
            capture.n += changed; capture.rounds++;
            // the flow summed again over the new receivers
            const order2 = flowOrder();
            q.fill(0);
            const acc = Float64Array.from(base);
            for (const c of order2) { const v = Math.max(0, acc[c]); q[c] = v; if (rcv[c] >= 0) acc[rcv[c]] += v; }
            classify();
        }
        console.log(`window ${wd}: ${capture.n} river cells captured by lower water beside them (${capture.rounds} rounds; refused: met ahead ${capture.ahead}, loop ${capture.loop})`);
    }
    let kept = 0, skipped = 0;
    // a body wider than one mask's texels at the solve's own cells is published as several records at its level, one
    // per tile of TILE cells (each mask then about a cell a texel: coarser texels' rings take in hollows beside the
    // shore that lie under its level behind a rim, and the game would flood them at it)
    const TILE = MAX_MASK - 8, parts = [];
    for (const [b, s] of bodies) {
        const useCells = s.validCells;
        const areaM2 = useCells.length * cellM * cellM;
        // under the sea's level: the game's sea is drawn over all ground under it, joined to the ocean or not, so a
        // body there lay under the sea's surface; drawn by the river field, which the sea gives way to, it showed
        // through the sea as a lower sheet (and a river's channel through it as a track)
        if (!publishedSet.has(b)) { skipped++; continue; }
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const c of useCells) { const x = c % n, y = (c - x) / n; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
        if (x1 - x0 < TILE && y1 - y0 < TILE) { parts.push([b, s, useCells, areaM2, 0]); continue; }
        const tiles = new Map();
        for (const c of useCells) {
            const x = c % n, y = (c - x) / n, key = Math.floor((x - x0) / TILE) * 65536 + Math.floor((y - y0) / TILE);
            if (!tiles.has(key)) tiles.set(key, []);
            tiles.get(key).push(c);
        }
        let k = 0;
        for (const cells of tiles.values()) parts.push([b, s, cells, areaM2, k++]);
    }
    // rivers: the solver's flow where it carries RIVER_Q_MIN or more off standing water, as reaches from a source, a
    // lake's outlet or a junction down to the next junction, lake or the window's blend; the water surface the
    // channel's bed plus its depth (bankfull geometry as the oracle's: width 3.5 Q^0.5, depth 0.30 Q^0.35), never
    // rising downstream; positions the cells' own, lightly smoothed (the path follows the ground's lowest line).
    // the drawn ground between nodes (bilinear), for the meanders' room
    const groundAt = d => {
        const f = onFace(d, W.face);
        const fx = Math.min(n - 1.001, Math.max(0, f.u * W.N - W.i0)), fy = Math.min(n - 1.001, Math.max(0, f.v * W.N - W.j0));
        const x0 = Math.floor(fx), y0 = Math.floor(fy), a = fx - x0, b = fy - y0, c0 = y0 * n + x0;
        return (drawn[c0] * (1 - a) + drawn[c0 + 1] * a) * (1 - b) + (drawn[c0 + n] * (1 - a) + drawn[c0 + n + 1] * a) * b;
    };
    let meandered = 0;
    // a river meets the published water it touches: where its cell lies next to a body's (8 neighbours), or one cell
    // off with the drawn ground between under the river's surface, its surface comes down to the body's level there
    // and stays at most that downstream (never rising). A river beside a lower pond is not perched over its water:
    // the pond's drawn water reaches the river's cell (its mask's rings), and the river's own channel, cut at its
    // higher level, showed through the pond as a track (owner 2026-12-16).
    const joined = { n: 0, apart: 0, drop: [], under: [], gap: [], list: [] };
    const published = new Map();
    for (const b of publishedSet) published.set(b, bodies.get(b).level);
    const joinAt = (c, surface) => {
        const x = c % n, y = (c - x) / n;
        let low = Infinity, body = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
            const a = x + dx, e = y + dy;
            if ((!dx && !dy) || a < 0 || e < 0 || a >= n || e >= n) continue;
            const L = published.get(lk[e * n + a]);
            if (L === undefined || !(L < low)) continue;
            // two cells off: the cell between holds ground under the river's surface
            if (Math.max(Math.abs(dx), Math.abs(dy)) === 2) {
                const m = (y + Math.round(dy / 2)) * n + x + Math.round(dx / 2);
                if (!(riverGround[m] < surface)) continue;
            }
            low = L; body = lk[e * n + a];
        }
        return { low, body };
    };
    const isRiver = c => q[c] >= RIVER_DRAW_Q_MIN && !(lk[c] > 0) && !isSea(c) && inner(c);
    const upCount = new Int32Array(n * n);
    for (let c = 0; c < n * n; c++) if (isRiver(c) && rcv[c] >= 0 && isRiver(rcv[c])) upCount[rcv[c]]++;
    const reachOf = new Int32Array(n * n).fill(-1), reaches = [];
    const starts = [];
    for (let c = 0; c < n * n; c++) if (isRiver(c) && upCount[c] !== 1) starts.push(c);   // sources and junctions
    // also where a river leaves a lake (its upstream cell is water)
    for (let c = 0; c < n * n; c++) if (lk[c] > 0 && rcv[c] >= 0 && isRiver(rcv[c]) && upCount[rcv[c]] === 1) starts.push(rcv[c]);
    for (const c0 of starts) {
        if (reachOf[c0] >= 0) continue;
        const id = reaches.length, cells = [];
        let c = c0, dest = { kind: 'end', id: -1 };
        for (;;) {
            cells.push(c); reachOf[c] = id;
            const r = rcv[c];
            if (r < 0 || !inner(r)) break;
            if (isSea(r) && !(lk[r] > 0)) { dest = { kind: 'sea', id: -1 }; cells.push(r); break; }
            // a body under the sea's level is the sea's water in the game (it is not published)
            if (lk[r] > 0) { dest = bodies.get(lk[r]).level > SEA ? { kind: 'lakeLabel', id: lk[r] } : { kind: 'sea', id: -1 }; cells.push(r); break; }
            if (!isRiver(r)) break;
            if (upCount[r] !== 1 || reachOf[r] >= 0) { dest = { kind: 'cell', id: r }; cells.push(r); break; }
            c = r;
        }
        let fromLake = -1;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const x = c0 % n + dx, y = Math.floor(c0 / n) + dy;
            if (x >= 0 && y >= 0 && x < n && y < n && rcv[y * n + x] === c0 && lk[y * n + x] > 0) fromLake = lk[y * n + x];
        }
        reaches.push({ cells, dest, fromLakeLabel: fromLake });
    }
    // necks: a river's flow through a lake over ground the game draws at or above the lake's level (a narrow or
    // flat stretch of a long shallow lake: the solve's lowest-of-4x4 ground holds water there, the drawn ground does
    // not) is drawn as a river at the lake's level, from the water on one side to the water on the other. Without it
    // the lake showed as separate ponds with dry ground between, the river cut off (owner 2026-12-16, r2 lake 525).
    let necks = 0;
    // a river leaving a lake starts in the lake's drawn water: its flow's last cells in the lake, where the drawn ground
    // stands at or above the lake's level (the solve's lowest-of-4x4 ground held water there), are its own channel at
    // the lake's level. From the outlet cell it started 60 m and more from the water, over dry ground (owner's o1/o2,
    // y1 lake 162: a river ending in a cap, the lake's arm a separate piece). The necks below stop where such a chain
    // leaves its lake: this covers them.
    const dryInLake = (c, b) => drawn[c] > published.get(b) - NECK_DEPTH_M;
    let outletTails = 0;
    if (NECKS) for (const R of reaches) {
        const b = R.fromLakeLabel;
        if (!(b > 0) || !published.has(b)) continue;
        const pre = [];
        let cur = R.cells[0];
        for (let guard = 0; guard < n; guard++) {
            let up = -1;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const x = cur % n + dx, y = Math.floor(cur / n) + dy;
                if ((!dx && !dy) || x < 0 || y < 0 || x >= n || y >= n) continue;
                const d = y * n + x;
                if (rcv[d] === cur && lk[d] === b && (up < 0 || q[d] > q[up])) up = d;
            }
            if (up < 0) break;
            pre.push(up);
            if (!dryInLake(up, b)) break;
            cur = up;
        }
        if (pre.length > 1) outletTails++;
        if (pre.length) R.cells = pre.reverse().concat(R.cells);
    }
    if (NECKS) {
        const neck = new Uint8Array(n * n);
        for (let c = 0; c < n * n; c++) {
            const b = lk[c];
            if (!(b > 0) || !published.has(b) || q[c] < RIVER_DRAW_Q_MIN || !inner(c)) continue;
            if (drawn[c] > published.get(b) - NECK_DEPTH_M) neck[c] = 1;
        }
        const fed = new Uint8Array(n * n);
        for (let c = 0; c < n * n; c++) if (neck[c] && rcv[c] >= 0 && neck[rcv[c]] && lk[rcv[c]] === lk[c]) fed[rcv[c]] = 1;
        for (let c0 = 0; c0 < n * n; c0++) {
            if (!neck[c0] || fed[c0]) continue;
            const b = lk[c0], cells = [];
            // the wet cell it is fed from (the donor in the lake with the most flow)
            let up = -1;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const x = c0 % n + dx, y = Math.floor(c0 / n) + dy;
                if ((!dx && !dy) || x < 0 || y < 0 || x >= n || y >= n) continue;
                const d = y * n + x;
                if (rcv[d] === c0 && lk[d] === b && (up < 0 || q[d] > q[up])) up = d;
            }
            if (up >= 0) cells.push(up);
            let c = c0, leaves = false;
            for (let guard = 0; guard < n; guard++) {
                cells.push(c);
                const r = rcv[c];
                if (r < 0 || lk[r] !== b) { leaves = r >= 0 && isRiver(r); break; }
                if (!neck[r]) { cells.push(r); break; }
                c = r;
            }
            // its outlet river starts in the water upstream of it (above)
            if (leaves || cells.length < 3) continue;
            reaches.push({ cells, dest: { kind: 'lakeLabel', id: b }, fromLakeLabel: b, neck: b });
            necks++;
        }
    }
    for (const R of reaches) {
        const m = R.cells.length;
        if (m < 2) continue;
        if (R.neck) {
            const L = published.get(R.neck), pts = [], dirs = R.cells.map(riverDir);
            let qMax = 0;
            for (let k = 0; k < m; k++) {
                const c = R.cells[k], Q = q[c];
                qMax = Math.max(qMax, Q);
                const a = dirs[Math.max(0, k - 1)], b2 = dirs[k], d = dirs[Math.min(m - 1, k + 1)];
                const p = k === 0 || k === m - 1 ? b2 : unit([a[0] + 2 * b2[0] + d[0], a[1] + 2 * b2[1] + d[1], a[2] + 2 * b2[2] + d[2]]);
                pts.push(p[0], p[1], p[2], L, Math.max(RIVER_HW_MIN, 0.5 * 3.5 * Math.sqrt(Q)), 0.30 * Q ** 0.35, Q, 0);
            }
            windowRivers.push({ window: k, R, pts, qMax, met: new Set([R.neck]) });
            continue;
        }
        // a step out of a lake's edge and back into it is the lake's own shore, not a river
        if (R.dest.kind === 'lakeLabel' && R.dest.id === R.fromLakeLabel) continue;
        const pts = [], dirs = R.cells.map(riverDir);
        let level = Infinity, qMax = 0;
        // arc length along the reach, for the freeboard's taper at the lakes it leaves and enters: at a lake's sill the
        // water stands level with its banks and falls into its channel over a few widths (from the first point under
        // its banks by the full freeboard, every outlet was a step down out of the lake, a squared drop, y1 lake 162)
        const along = [0];
        for (let k = 1; k < m; k++) along.push(along[k - 1] + Math.hypot(dirs[k][0] - dirs[k - 1][0], dirs[k][1] - dirs[k - 1][1], dirs[k][2] - dirs[k - 1][2]) * W.radius);
        const fromLakeEnd = R.fromLakeLabel > 0, toLakeEnd = R.dest.kind === 'lakeLabel';
        const taper = (k, hw) => {
            let t = 1;
            if (fromLakeEnd) t = Math.min(t, smooth01(along[k] / (4 * hw)));
            if (toLakeEnd) t = Math.min(t, smooth01((along[m - 1] - along[k]) / (4 * hw)));
            return t;
        };
        if (fromLakeEnd && bodies.has(R.fromLakeLabel)) level = bodies.get(R.fromLakeLabel).level;
        const touch = [];
        for (let k = 0; k < m; k++) {
            // the last cell of a reach that ends in a river, lake or the sea is the receiver's (a junction node, a lake or
            // sea cell): its flow is the receiver's, so the reach carries its own flow there (the receiver's had flared a
            // 1 m stream to 35 m over its last segment at 97 of y1's junctions)
            const c = R.cells[k], Q = k === m - 1 && R.dest.kind !== 'end' ? q[R.cells[m - 2]] : q[c];
            qMax = Math.max(qMax, Q);
            const depth = 0.30 * Q ** 0.35, half = Math.max(RIVER_HW_MIN, 0.5 * 3.5 * Math.sqrt(Q));
            // in a lake its level; in a pool the pool's (the river is its water there); else under its banks
            const fb = freeboardOf(Q) * taper(k, half), bank = Math.min(drawnAt(dirs[k]), riverGround[c] + depth + fb);
            const own = lk[c] > 0 ? level : !Number.isNaN(poolLevel[c]) ? poolLevel[c] : bank - fb;
            level = Math.min(level, own);
            if (!Number.isFinite(level)) level = bank - fb;
            if (!(lk[c] > 0)) { const j = joinAt(c, level); if (j.low < level) touch.push([k, j.low, j.body]); }
            // never under the sea's level: the game's sea stands over all ground under it
            level = Math.max(level, SEA);
            // smoothed, but a reach's ends are its nodes themselves: a junction is one point that the reaches meeting
            // there share (each smoothing its own way had left 12-18 m between a tributary's end and the river)
            const a = dirs[Math.max(0, k - 1)], b = dirs[k], d = dirs[Math.min(m - 1, k + 1)];
            const p = k === 0 || k === m - 1 ? b : unit([a[0] + 2 * b[0] + d[0], a[1] + 2 * b[1] + d[1], a[2] + 2 * b[2] + d[2]]);
            pts.push(p[0], p[1], p[2], level, half, depth, Q, lk[c] > 0 ? 1 : 0);
        }
        // the bodies this river touches below its surface: met where the river comes down to the body's level within
        // JOIN_AHEAD_M downstream anyway (its fall then begins at the body's shore, not past it), else passed by: the
        // body's water is kept off the river's cells (a pit beside the river's course; met, the river was cut up to
        // 14 m under the ground for hundreds of metres after it)
        // the bodies this river's water is one with: its source, its end, and those it meets
        const met = new Set([R.fromLakeLabel, R.dest.kind === 'lakeLabel' ? R.dest.id : -1]);
        for (const [k0, L, body] of touch) {
            // its own source or end: met there anyway (its last stretch comes down to the end's level in the game)
            if (met.has(body)) continue;
            let k2 = -1;
            if (JOIN_LAKES) for (let k = k0; k < m && along[k] - along[k0] <= JOIN_AHEAD_M; k++) if (pts[k * 8 + 3] <= L) { k2 = k; break; }
            if (k2 >= 0) {
                for (let k = k0; k < k2; k++) { joined.drop.push(pts[k * 8 + 3] - L); pts[k * 8 + 3] = Math.min(pts[k * 8 + 3], L); }
                joined.n++; met.add(body);
            } else { joined.apart++; joined.gap.push(pts[k0 * 8 + 3] - L); joined.list.push({ cell: R.cells[k0], x: R.cells[k0] % n, y: Math.floor(R.cells[k0] / n), level: pts[k0 * 8 + 3], L, body, Q: pts[k0 * 8 + 6] }); }
        }
        for (let k = 0; k < m; k++) { const c = R.cells[k]; if (!(lk[c] > 0) && pts[k * 8 + 3] < drawn[c] - 1) joined.under.push(drawn[c] - pts[k * 8 + 3]); }
        // meanders where the ground is gentle and the channel wide enough (meander.mjs; MEANDER=0 for none)
        // the width along the river: pools and narrows (riverSection.js riverWidthFactor, the game's own design for a
        // traced river's half-width), by arc length along the line as drawn; WIDTH_VARY=0 for the hydraulic width alone
        const vary = line => {
            if (!WIDTH_VARY) return line;
            let s = 0;
            for (let k = 0; k < line.length / 8; k++) {
                const o = k * 8;
                if (k) s += Math.hypot(line[o] - line[o - 8], line[o + 1] - line[o - 7], line[o + 2] - line[o - 6]) * W.radius;
                // narrows to half the hydraulic width at most: the factor's own range (to ~0.2) took a 2.7 m stream to
                // under a metre for tens of metres, under the river field's 2 m texels, and the stream broke off there
                // the factor's noise at WIDTH_SIGMA (default 0.35: x0.7..1.4): the game's own sigma for its traced rivers
                // (up to 1.65) widened 13 m3/s reaches to 2.7x and more over constant flow and depth, wide shallow sheets
                // with the bed showing through them (y1 river 300, owner 2026-12-16)
                const wf = riverWidthFactor(s, R.cells[0], 2 * line[o + 4]);
                line[o + 4] = Math.max(RIVER_HW_MIN, line[o + 4] * Math.exp(WIDTH_SIGMA * Math.log(wf.f) / wf.sigma));
            }
            return line;
        };
        if (MEANDER) {
            const own = new Set([R.fromLakeLabel, R.dest.kind === 'lakeLabel' ? R.dest.id : -1]);
            const waterAt = d => { const c = nodeAt(d); return c >= 0 && lk[c] > 0 && !own.has(lk[c]); };
            const wound = meanderReach(pts, { R: W.radius, cellM, groundAt, waterAt, seed: R.cells[0] });
            if (wound !== pts) { windowRivers.push({ window: k, R, pts: vary(wound), qMax, met }); meandered++; continue; }
        }
        // every cell, or every second on a fine grid (about 9-13 m apart), the ends kept
        const keep = [], every = W.cellM < 10 ? 2 : 1;
        for (let k = 0; k < m; k++) if (k % every === 0 || k === m - 1) keep.push(...pts.slice(k * 8, k * 8 + 8));
        windowRivers.push({ window: k, R, pts: vary(keep), qMax, met });
    }
    // a reach that begins where others join comes in at the widest of them and widens to its own over a few of its
    // widths: its own width counts the flow of tributaries too small to draw, and from the junction node on at its
    // full width it stood as a square block beside the narrow river feeding it (owner 2026-12-16, r2 K).
    let ramped = 0;
    {
        const endHw = new Map();
        for (const r of windowRivers) if (r.window === k && r.R.dest.kind === 'cell') {
            const p = r.pts, last = p.length / 8 - 1;
            endHw.set(r.R.dest.id, Math.max(endHw.get(r.R.dest.id) ?? 0, p[last * 8 + 4]));
        }
        for (const r of windowRivers) {
            if (r.window !== k || r.R.neck) continue;
            const up = endHw.get(r.R.cells[0]);
            if (up === undefined) continue;
            const p = r.pts, np = p.length / 8;
            if (!(p[4] > up)) continue;
            let s = 0;
            for (let t = 0; t < np; t++) {
                if (t) s += Math.hypot(p[t * 8] - p[t * 8 - 8], p[t * 8 + 1] - p[t * 8 - 7], p[t * 8 + 2] - p[t * 8 - 6]) * W.radius;
                const own = p[t * 8 + 4], len = 6 * Math.max(own - up, 0) + 20;
                if (s >= len) break;
                const f = s / len, e = f * f * (3 - 2 * f);
                p[t * 8 + 4] = Math.min(own, up + (own - up) * e);
            }
            ramped++;
        }
    }
    console.log(`window ${wd}: ${meandered} reaches meander, ${necks} necks through lakes drawn as rivers, ${outletTails} outlets start in the water upstream, ${ramped} reaches widen from their junction`);
    // the cells under each river's drawn line (its half-width and LINE_MARGIN_M beside it): no water but the bodies
    // that river is one with is drawn there. A body's mask reached over a river that passes it at a higher level
    // (through its rings, where the solve's lowest-of-4x4 ground lies under its level on a valley side, or its own
    // cells on both sides of a diagonal step) and the river's channel showed through its water as a track.
    const lineCells = new Map();
    for (const r of windowRivers) {
        if (r.window !== k) continue;
        const p = r.pts, np = p.length / 8;
        for (let t = 0; t + 1 < np; t++) {
            const a = [p[t * 8], p[t * 8 + 1], p[t * 8 + 2]], b = [p[t * 8 + 8], p[t * 8 + 9], p[t * 8 + 10]];
            const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) * W.radius, steps = Math.max(1, Math.ceil(len / (cellM / 3)));
            for (let u = 0; u <= steps; u++) {
                const f = u / steps, d = unit([0, 1, 2].map(i => a[i] + (b[i] - a[i]) * f)), reachM = p[t * 8 + 4] + LINE_MARGIN_M;
                const o = onFace(d, W.face);
                if (!o) continue;
                const fx = o.u * W.N - W.i0, fy = o.v * W.N - W.j0, rc = reachM / cellM;
                for (let y = Math.floor(fy - rc); y <= Math.ceil(fy + rc); y++) for (let x = Math.floor(fx - rc); x <= Math.ceil(fx + rc); x++) {
                    if (x < 0 || y < 0 || x >= n || y >= n || Math.hypot(x - fx, y - fy) > rc + 0.5) continue;
                    const c = y * n + x;
                    if (!lineCells.has(c)) lineCells.set(c, new Set());
                    lineCells.get(c).add(r.met);
                }
            }
        }
    }
    const offLine = (c, b) => { const l = lineCells.get(c); if (!l) return false; for (const m of l) if (!m.has(b)) return true; return false; };
    for (const [b, s, partCells, areaM2, part] of parts) {
        const sum = [0, 0, 0];
        for (const c of partCells) { const d = nodeDir(c % n, Math.floor(c / n)); sum[0] += d[0]; sum[1] += d[1]; sum[2] += d[2]; }
        const frame = { c: unit(sum) };
        Object.assign(frame, tangentBasis(frame.c));
        let ext = 0;
        for (const c of partCells) { const [px, py] = dirToPlane(nodeDir(c % n, Math.floor(c / n)), frame, W.radius); ext = Math.max(ext, Math.abs(px), Math.abs(py)); }
        const spacing = Math.max(cellM, (2 * ext + 6 * cellM) / (MAX_MASK - 4));
        const nx = Math.min(MAX_MASK, Math.max(8, Math.ceil((2 * ext + 6 * cellM) / spacing) + 4));
        const reach = nx * spacing / 2;
        Object.assign(frame, { x0: -reach, y0: -reach, spacing, nx, ny: nx });
        // each texel: does it hold this body's water, or another's ground under this level?
        const own = new Uint8Array(nx * nx), foreign = new Uint8Array(nx * nx), sub = Math.max(2, Math.min(8, Math.ceil(spacing / cellM)));
        for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) {
            for (let b2 = 0; b2 < sub; b2++) for (let a2 = 0; a2 < sub; a2++) {
                const c = nodeAt(planeToDir(-reach + (i + (a2 + 0.5) / sub) * spacing, -reach + (j + (b2 + 0.5) / sub) * spacing, frame, W.radius));
                if (c < 0) { foreign[j * nx + i] = 1; continue; }
                // a river's cell that runs past this body at its own higher level (rivers met below), and this
                // body's cells beside it: the channel is not this body's water
                if (offLine(c, b)) foreign[j * nx + i] = 1;
                else if (validLake[c] === b) own[j * nx + i] = 1;
                // another water's ground under this level
                else if (label[c] !== b && ground[c] < s.level) foreign[j * nx + i] = 1;
            }
        }
        // the body's texels, and two rings round them where no other water's ground lies under the level
        const mask = Uint8Array.from(own);
        for (let ring = 0; ring < 2; ring++) {
            const prev = Uint8Array.from(mask);
            for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) {
                const t = j * nx + i;
                if (prev[t] || foreign[t]) continue;
                let near = 0;
                for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
                    const a = i + di, c = j + dj;
                    if (a >= 0 && c >= 0 && a < nx && c < nx && prev[c * nx + a]) near = 1;
                }
                if (near) mask[t] = 1;
            }
        }
        const bits = new Uint8Array(Math.ceil(nx * nx / 8)), bodyBits = new Uint8Array(bits.length);
        for (let t = 0; t < nx * nx; t++) if (mask[t]) bits[t >> 3] |= 1 << (t & 7);
        // body: the texels over the body's own cells (the drawn ground under its level), the rest of the mask its
        // rings. The game's water is the body's: what the ground connects to it under the level. Past an outlet's
        // sill the rings go on down the valley, under the level, and filled as the lake's they stood over the
        // river there as a step (owner 2026-12-17, o15).
        for (let t = 0; t < nx * nx; t++) if (own[t]) bodyBits[t >> 3] |= 1 << (t & 7);
        lakes.push({ source: `fine/${W.pose}`, window: k, label: b, part, cells: partCells.length, areaKm2: areaM2 / 1e6, drawnKm2: areaM2 / 1e6,
            centre: frame.c, levelM: s.level, frame, mask: Buffer.from(bits).toString('base64'), body: Buffer.from(bodyBits).toString('base64') });
        kept++;
    }
    console.log(`window ${wd}: ${bodies.size} bodies, ${kept} published, ${skipped} skipped (small or in the blend)`);
    if (process.env.PASS_LOG) await writeFile(process.env.PASS_LOG, JSON.stringify(joined.list));
    const pc = (a, f) => (a.sort((x, y) => x - y), a.length ? a[Math.floor(f * (a.length - 1))].toFixed(2) : '-');
    console.log(`window ${wd}: rivers met lakes at ${joined.n} points, passed at ${joined.apart}, drop median ${pc(joined.drop, 0.5)} p95 ${pc(joined.drop, 0.95)}; passed gap median ${pc(joined.gap, 0.5)} p90 ${pc(joined.gap, 0.9)} max ${pc(joined.gap, 1)}, over 0.5 m ${joined.gap.filter(g => g > 0.5).length}; surface over 1 m under the drawn ground at ${joined.under.length} points (median ${pc(joined.under, 0.5)}, max ${pc(joined.under, 1)})`);

}
lakes.sort((a, b) => b.areaKm2 - a.areaKm2);
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'oracle.bin.gz'), gzipSync(Buffer.from(values.buffer)));
await writeFile(join(outDir, 'oracle.json'), JSON.stringify({ ...base, minHeightM: minH, maxHeightM: maxH, layers, windows: windowsMeta,
    fine: { from: 'tools/erosion-oracle/fine/fineExport.mjs', base: baseDir } }, null, 1));
await writeFile(join(outDir, 'lakes.json'), JSON.stringify({ format: 'erosion-oracle-lakes-v1', maskN: MAX_MASK, maskBits: true, lakes }));
// rivers' destinations: a published lake by its index, another reach by its id, else the end
const lakeIndex = new Map(lakes.map((l, i) => [`${l.window}:${l.label}`, i]));
const reachIndex = new Map();
windowRivers.forEach((r, i) => reachIndex.set(`${r.window}:${r.R.cells[0]}`, i));
const endWhy = [];
const rivers = windowRivers.map(r => {
    let dest = { kind: 'end', id: -1 };
    if (r.R.dest.kind === 'lakeLabel' && lakeIndex.has(`${r.window}:${r.R.dest.id}`)) dest = { kind: 'lake', id: lakeIndex.get(`${r.window}:${r.R.dest.id}`) };
    else if (r.R.dest.kind === 'sea') dest = { kind: 'sea', id: -1 };
    else if (r.R.dest.kind === 'cell' && reachIndex.has(`${r.window}:${r.R.dest.id}`)) dest = { kind: 'river', id: reachIndex.get(`${r.window}:${r.R.dest.id}`) };
    const fromLake = r.R.fromLakeLabel > 0 && lakeIndex.has(`${r.window}:${r.R.fromLakeLabel}`) ? lakeIndex.get(`${r.window}:${r.R.fromLakeLabel}`) : -1;
    if (dest.kind === 'end' && process.env.END_LOG) endWhy.push({ R: r.R.dest, last: r.R.cells.at(-1), lakeKnown: r.R.dest.kind === 'lakeLabel' ? lakeIndex.has(`${r.window}:${r.R.dest.id}`) : null });
    return { source: 'fine', fromLake, dest, n: r.pts.length / 8, qMax: r.qMax, pts: Buffer.from(Float32Array.from(r.pts).buffer).toString('base64') };
});
if (process.env.END_LOG) await writeFile(process.env.END_LOG, JSON.stringify(endWhy));
await writeFile(join(outDir, 'rivers.json'), JSON.stringify({ format: 'erosion-oracle-rivers-v1', stride: 8,
    fields: ['x', 'y', 'z', 'levelM', 'halfWidthM', 'depthM', 'Qm3s', 'inWater'], qMin: RIVER_DRAW_Q_MIN, freeboard: 0, rivers }));
console.log('rivers', rivers.length, 'points', rivers.reduce((m, r) => m + r.n, 0));
if (process.env.WETNESS_FROM) for (const f of ['wetness.json', 'wetness.bin.gz']) await copyFile(join(process.env.WETNESS_FROM, f), join(outDir, f));
console.log('lakes', lakes.length, 'largest km2', lakes[0]?.areaKm2.toFixed(3), 'written');
