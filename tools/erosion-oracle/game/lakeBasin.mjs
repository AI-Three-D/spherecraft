// tools/erosion-oracle/game/lakeBasin.mjs
//
// The oracle's lakes drawn into the planet's nodes directly (exportAtlas.mjs VALLEY=1, with the interpolating
// prefilter after it, so the drawn surface passes through the node values). The oracle's lakes are flat fills, most of
// them centimetres deep: its ground says only which 200 m cells are lake, not where in them the shore runs. A shore
// is the land's contour at the lake's level: here the zero of the cells' heights over the level (the lake's own cells
// bedM under it, land as high as it stands, at least landMinM and at most landCapM), blurred over sigmaCells (a
// Gaussian, each lake's own cells alone: two lakes a cell apart stay apart). It lies far out where the land beside the
// lake is barely over the water and close in where it climbs, a smooth curve and not the nodes' lattice (v6 set each
// node to a bed or a rim: sawtooth shores; v8-v10 blurred the lake's cells alone: rounded, but the oracle's flat fills
// end along rows of cells, and the rows stayed straight). Per node near a lake (within reachCells), phi that height:
// - phi < 0, where the ground is within rimMaxM of the level (not a hillside at an inner corner): at most the level
//   plus phi: bedM deep inside, so the game's per-tile micro relief (+-2.5 m on grass) shapes the shore and does not
//   speckle the lake (t18v7 deepened only what the oracle's ground had under water: centimetres, speckled all over);
// - phi > 0 (not along an outlet's path nor by the sea): at least the level plus phi / 2 (raised at most rimMaxM);
// - sill nodes (cells of two lakes around it whose levels differ by more than sillLevelsM: the oracle sets lakes of
//   different levels cell against cell): the higher level plus rimM, a narrow sill between them.
// Where the drawn ground still leaks under the level, basinWater draws the water at the level the drawn basin holds.
import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';
import { cellTaps } from './levelGrid.mjs';

export const LAKE_BASIN = Object.freeze({ bedM: 3.5, sigmaCells: 0.6, landMinM: 0.25, landCapM: 7, rimMaxM: 1.5,
    reachCells: 3, rimM: 0.5, outletSteps: 12, sillLevelsM: 0.1 });

/** Cells along each lake's outlet path (outletSteps cells down from the outlet) and their neighbours. */
export function outletCorridor({ N, receiver, lakeDepth, steps = LAKE_BASIN.outletSteps }) {
    const n = lakeDepth.length, mark = new Uint8Array(n), NN = N * N;
    const around = c => {
        const f = Math.floor(c / NN), k = c - f * NN, i = k % N, j = (k - i) / N, out = [];
        for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
            if (i + a >= 0 && j + b >= 0 && i + a < N && j + b < N) out.push(f * NN + (j + b) * N + i + a);
        }
        return out;
    };
    for (let c = 0; c < n; c++) {
        if (!(lakeDepth[c] > 0)) continue;
        let r = receiver[c];
        if (r < 0 || lakeDepth[r] > 0) continue;
        for (let s = 0; s < steps && r >= 0 && !(lakeDepth[r] > 0); s++, r = receiver[r]) for (const q of around(r)) mark[q] = 1;
    }
    return mark;
}

export function lakeBasinNodes({ nodes, span, N, ground, lakeDepth, lakeLevel, lakeLabel, ocean, corridor, P = LAKE_BASIN }) {
    const nodeN = span - 1, NN = N * N, n = lakeDepth.length;
    // the nearest lake (label) of every cell within reachCells of one
    const near = new Int32Array(n).fill(-1), hop = new Uint8Array(n), queue = [], levelOf = new Map();
    for (let c = 0; c < n; c++) if (lakeDepth[c] > 0) { near[c] = lakeLabel[c]; levelOf.set(lakeLabel[c], lakeLevel[c]); queue.push(c); }
    for (let q = 0; q < queue.length; q++) {
        const c = queue[q];
        if (hop[c] >= P.reachCells) continue;
        const f = Math.floor(c / NN), k = c - f * NN, i = k % N, j = (k - i) / N;
        for (const [a, b] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
            if (i + a < 0 || j + b < 0 || i + a >= N || j + b >= N) continue;
            const u = f * NN + (j + b) * N + i + a;
            if (near[u] < 0) { near[u] = near[c]; hop[u] = hop[c] + 1; queue.push(u); }
        }
    }
    const K = Math.ceil(3 * P.sigmaCells), s2 = 2 * P.sigmaCells * P.sigmaCells;
    let bedNodes = 0, rimNodes = 0, sillNodes = 0, heldLand = 0, drop = 0, dropMax = 0, rise = 0, riseMax = 0;
    for (let face = 0; face < 6; face++) for (let y = 0; y <= nodeN; y++) for (let x = 0; x <= nodeN; x++) {
        const id = face * span * span + y * span + x;
        const taps = cellTaps(faceUVToDir(face, x / nodeN, y / nodeN), N);
        let level = -Infinity, low = Infinity, depth = 0, lw = 0, guarded = false, lake = -1, best = 0;
        for (const { cell, w } of taps) {
            if (!(w > 0)) continue;
            if (lakeDepth[cell] > 0) { level = Math.max(level, lakeLevel[cell]); low = Math.min(low, lakeLevel[cell]); depth += w * lakeDepth[cell]; lw += w; }
            if (near[cell] >= 0 && w > best) { best = w; lake = near[cell]; }
            if ((corridor && corridor[cell]) || ocean[cell]) guarded = true;
        }
        if (Number.isFinite(level) && level - low > P.sillLevelsM) {
            // two lakes of different levels cell against cell (the oracle has no ground between): a sill over the higher
            const target = level + P.rimM;
            if (nodes[id] < target) { rise += target - nodes[id]; riseMax = Math.max(riseMax, target - nodes[id]); nodes[id] = target; sillNodes++; }
            continue;
        }
        if (lake < 0) continue;
        // the shore from the land's relief: each cell's height over the nearest lake's level (its own cells bedM under
        // it, land at least landMinM over it and at most landCapM, another lake's cells and the sea landCapM), blurred
        // over sigmaCells; the shore is where that is zero, so it lies far out where the land beside the lake is barely
        // over the water and close in where it climbs (the oracle's flat fills end along rows of cells: a straight
        // shore of 1.6 km at w1)
        const L = levelOf.get(lake), u = x / nodeN * N - 0.5, v = y / nodeN * N - 0.5, i0 = Math.round(u), j0 = Math.round(v);
        let sw = 0, sp = 0;
        for (let j = j0 - K; j <= j0 + K; j++) for (let i = i0 - K; i <= i0 + K; i++) {
            if (i < 0 || j < 0 || i >= N || j >= N) continue;
            const c = face * NN + j * N + i, w = Math.exp(-((i - u) ** 2 + (j - v) ** 2) / s2);
            const phi = lakeDepth[c] > 0 ? (lakeLabel[c] === lake ? -P.bedM : P.landCapM)
                : ocean[c] ? P.landCapM : Math.min(P.landCapM, Math.max(P.landMinM, ground[c] - L));
            sw += w; sp += w * phi;
        }
        const phi = sp / sw;
        if (phi < 0) {
            // (ground well over the level is the land's: a hillside at a lake's inner corner, not its bed)
            if (nodes[id] > L + P.rimMaxM) { heldLand++; continue; }
            const target = L + phi;
            if (nodes[id] > target) { drop += nodes[id] - target; dropMax = Math.max(dropMax, nodes[id] - target); nodes[id] = target; bedNodes++; }
        } else if (!guarded) {
            const target = Math.min(L + 0.5 * phi, nodes[id] + P.rimMaxM);
            if (nodes[id] < target) { rise += target - nodes[id]; riseMax = Math.max(riseMax, target - nodes[id]); nodes[id] = target; rimNodes++; }
        }
    }
    return { bedNodes, bedDropMeanM: +(drop / Math.max(1, bedNodes)).toFixed(2), bedDropMaxM: +dropMax.toFixed(1), heldLand,
        rimNodes, sillNodes, riseMeanM: +(rise / Math.max(1, rimNodes + sillNodes)).toFixed(2), riseMaxM: +riseMax.toFixed(1) };
}

/**
 * A lake's water as the game will draw it, on the drawn ground (VALLEY=1; exportAtlas.mjs gridLakes): the highest
 * level, at most the oracle's, its drawn basin holds without the water reaching the frame's edge, another lake's
 * cells or the sea (a priority flood from the lake's own samples: the least of the highest ground on any way out), so
 * the mask the game clips the water with never cuts it; then the shore band (ground up to bandM over that level,
 * bandReachM out at most) for the game's micro relief to make its shore in. A level lowered to its basin's spill is
 * the drawn ground's: the oracle's own outlet sill drawn a little lower, or a lake perched against a much lower one,
 * which no ground of nodes 100 m apart can hold.
 * The flood samples the ground sub times finer than the mask: at the mask's texels (up to 90 m) it stepped over a sill
 * one node (100 m) wide between two lakes and drained the higher (lake 31 of t18 4 m under its level, t18v8).
 * texel(u, v) -> { own, forbidden, g } at mask texel coordinates u, v (0..n, continuous); returns the mask (n*n: the
 * water and its band, one texel wider where that crosses no sill), level, drawnTexels (mask texels holding water), and
 * where the water gets out (spillAt / sillAt: { u, v, g }).
 */
export function basinWater({ n, texel, level, spacing, bandM = 3, bandReachM = 300, sub = 4 }) {
    const m = n * sub, T = m * m, g = new Float32Array(T), type = new Uint8Array(T);   // 1 own, 2 forbidden
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) {
        const t = j * m + i, x = texel((i + 0.5) / sub, (j + 0.5) / sub);
        g[t] = x.g;
        type[t] = x.own ? 1 : x.forbidden || i === 0 || j === 0 || i === m - 1 || j === m - 1 ? 2 : 0;
    }
    const steps = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    // priority flood (minimax): the level at which the water first reaches a forbidden sample
    const heap = [], key = [], par = [];
    const swap = (a, b) => { [heap[a], heap[b]] = [heap[b], heap[a]]; [key[a], key[b]] = [key[b], key[a]]; [par[a], par[b]] = [par[b], par[a]]; };
    const push = (t, k, p) => { heap.push(t); key.push(k); par.push(p); let a = heap.length - 1; while (a > 0) { const q = (a - 1) >> 1; if (key[q] <= key[a]) break; swap(a, q); a = q; } };
    const pop = () => {
        const out = [heap[0], key[0], par[0]], lt = heap.pop(), lk = key.pop(), lp = par.pop();
        if (heap.length) { heap[0] = lt; key[0] = lk; par[0] = lp; let a = 0; for (;;) { const l = 2 * a + 1, r = l + 1; let q = a; if (l < heap.length && key[l] < key[q]) q = l; if (r < heap.length && key[r] < key[q]) q = r; if (q === a) break; swap(a, q); a = q; } }
        return out;
    };
    const seen = new Uint8Array(T), from = new Int32Array(T).fill(-1);
    for (let t = 0; t < T; t++) if (type[t] === 1) push(t, -Infinity, -1);
    let spill = Infinity, spillAt = -1;
    while (heap.length) {
        const [t, k, p] = pop();
        if (seen[t]) continue;
        seen[t] = 1;
        from[t] = p;
        if (type[t] === 2) { spill = k; spillAt = t; break; }
        if (k >= level) break;   // nothing lower than the oracle's level leads out
        const i = t % m, j = (t - i) / m;
        for (const [a, b] of steps) {
            if (i + a < 0 || j + b < 0 || i + a >= m || j + b >= m) continue;
            const q = (j + b) * m + i + a;
            if (!seen[q]) push(q, Math.max(k, g[q]), t);
        }
    }
    const L = Math.min(level, spill - 0.05);
    // the water: the lake's samples and the ground under L joined to them; then the shore band
    const wet = new Uint8Array(T), queue = [];
    for (let t = 0; t < T; t++) if (type[t] === 1) { wet[t] = 1; queue.push(t); }
    for (let q = 0; q < queue.length; q++) {
        const t = queue[q], i = t % m, j = (t - i) / m;
        for (const [a, b] of steps) {
            if (i + a < 0 || j + b < 0 || i + a >= m || j + b >= m) continue;
            const u = (j + b) * m + i + a;
            if (!wet[u] && type[u] === 0 && g[u] < L) { wet[u] = 1; queue.push(u); }
        }
    }
    let front = queue.slice();
    for (let k = 0; k < Math.ceil(bandReachM * sub / spacing) && front.length; k++) {
        const next = [];
        for (const t of front) {
            const i = t % m, j = (t - i) / m;
            for (const [a, b] of steps) {
                if (i + a < 0 || j + b < 0 || i + a >= m || j + b >= m) continue;
                const u = (j + b) * m + i + a;
                if (!wet[u] && type[u] === 0 && g[u] < L + bandM) { wet[u] = 1; next.push(u); }
            }
        }
        front = next;
    }
    // to the mask's texels: wet where any sample is; low where a sample is under L and the water does not reach it
    const cw = new Uint8Array(n * n), low = new Uint8Array(n * n);
    let drawnTexels = 0;
    const holds = new Uint8Array(n * n);
    for (let t = 0; t < T; t++) {
        const i = t % m, j = (t - i) / m, c = Math.floor(j / sub) * n + Math.floor(i / sub);
        if (wet[t]) { cw[c] = 1; if (g[t] < L) holds[c] = 1; }
        else if (g[t] < L) low[c] = 1;
    }
    for (let c = 0; c < n * n; c++) drawnTexels += holds[c];
    // one texel more around (the drawn shore lies inside the mask), but not a texel holding or beside ground under the
    // level the water does not reach (a sill narrower than a texel: the game would draw the water over it, down its far
    // side to the mask's edge)
    const mask = cw.slice();
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const t = j * n + i;
        if (cw[t]) continue;
        let near = false, lowNear = false;
        for (let b = Math.max(0, j - 1); b <= Math.min(n - 1, j + 1); b++) for (let a = Math.max(0, i - 1); a <= Math.min(n - 1, i + 1); a++) {
            const u = b * n + a;
            if (cw[u]) near = true;
            if (low[u]) lowNear = true;
        }
        if (near && !lowNear) mask[t] = 1;
    }
    let sillAt = -1;
    for (let t = spillAt, top = -Infinity; t >= 0 && type[t] !== 1; t = from[t]) if (g[t] > top) { top = g[t]; sillAt = t; }
    const where = t => (t < 0 ? null : { u: ((t % m) + 0.5) / sub, v: (Math.floor(t / m) + 0.5) / sub, g: g[t], type: type[t] });
    return { mask, level: L, drawnTexels, spill, spillAt: where(spillAt), sillAt: where(sillAt) };
}
