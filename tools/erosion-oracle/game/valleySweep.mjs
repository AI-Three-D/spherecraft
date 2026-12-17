// tools/erosion-oracle/game/valleySweep.mjs
//
// The oracle's valleys drawn along its river network (docs/erosion_review/VALLEY_SWEEP_DESIGN_2026-12-14.md).
//
// The game draws the planet as a cubic B-spline of nodes interpolated from the oracle's cells. A valley one or two
// cells wide loses most of its depth in that: the channel cell is averaged with its walls. Its geometry is known
// where it matters, along the oracle's own rivers. So each river cell gives a stretch of valley axis (cell centre to
// its receiver's, the staircase of D8 steps smoothed along the main stem), a floor (the oracle's channel height,
// never rising downstream, down to the lake or sea it ends in) and walls (the oracle's ground one cell out on each
// side), and every node near the axis takes
//     min(node, floor + (wall - floor) * shape((n - wf) / (L - wf)))
// faded out towards n = L: a flat floor of half width wf (at least a little over half a node, so the spline holds it;
// wider on alluvium: a floodplain), walls rising to the oracle's ground a cell out, straight (V) or, on alluvium,
// concave (shape exponent > 1). Nodes are only lowered, and never under the floor.
//
// It is a representation of the oracle's terrain, not a fit of the ground to the water: the water and its valley
// come from the same cells. With the interpolating prefilter after it (splinePrefilter.mjs) the drawn surface
// passes through the swept nodes.
import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';
import { RIVER_Q_MIN } from './riverNetwork.mjs';
import { sampleField } from './levelGrid.mjs';

const unit = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export const VALLEY = Object.freeze({
    // the floor's half width: at least floorNodes x the node spacing (0.5 is the least the spline can hold flat),
    // floorWidths x the channel's half width (3.5 Q^0.5 / 2), and on alluvium (>= alluviumM) plainShare x a cell
    floorNodes: 0.6, floorWidths: 2.5, alluviumM: 3, plainShare: 0.35, floorMaxShare: 0.45,
    // the walls' shape exponent: V on rock, concave on alluvium
    shapeRock: 1.0, shapeAlluvium: 1.6,
    // the fade (share of the reach) over which the sweep gives way to the node's own height
    fadeFrom: 0.7,
    // axis smoothing along the main stem: iterations, pull, and the most a point moves from its cell centre (cells)
    smoothIterations: 12, smoothPull: 0.5, smoothCap: 0.4,
});

/**
 * Lowers the planet's nodes (6 faces of span^2, node (x, y) at faceUVToDir(face, x / (span - 1), y / (span - 1)))
 * into the oracle's valleys. Returns statistics.
 */
export function sweepValleys({ nodes, span, N, ground, receiver, Q, lakeDepth, lakeLevel, ocean, alluvium = null, seaLevel, radius }) {
    const P = VALLEY, nodeN = span - 1, n = ground.length;
    const cellM = radius * Math.PI / 2 / N, nodeM = radius * Math.PI / 2 / nodeN, L = cellM;
    const wet = c => lakeDepth[c] > 0 || !!ocean[c];
    const river = new Uint8Array(n);
    for (let c = 0; c < n; c++) river[c] = Q[c] >= RIVER_Q_MIN && !wet(c) ? 1 : 0;
    const NN = N * N;
    const centre = c => faceUVToDir(Math.floor(c / NN), (c % N + 0.5) / N, (Math.floor(c % NN / N) + 0.5) / N);
    // the main stem's upstream cell (largest river donor) and donor counts
    const mainUp = new Int32Array(n).fill(-1), donors = new Int32Array(n);
    for (let c = 0; c < n; c++) {
        if (!river[c]) continue;
        const j = receiver[c];
        if (j < 0) continue;
        donors[j]++;
        if (river[j] && (mainUp[j] < 0 || Q[c] > Q[mainUp[j]])) mainUp[j] = c;
    }
    // floors: the channel's height, never rising downstream (upstream first)
    const floor = new Float32Array(n).fill(Infinity), left = new Int32Array(n), order = [];
    const cells = [];
    for (let c = 0; c < n; c++) if (river[c]) { cells.push(c); floor[c] = ground[c]; }
    for (const c of cells) { left[c] = 0; }
    for (const c of cells) { const j = receiver[c]; if (j >= 0 && river[j]) left[j]++; }
    for (const c of cells) if (!left[c]) order.push(c);
    for (let k = 0; k < order.length; k++) {
        const c = order[k], j = receiver[c];
        if (j < 0 || !river[j]) continue;
        floor[j] = Math.min(floor[j], floor[c]);
        if (--left[j] === 0) order.push(j);
    }
    const endLevel = j => (lakeDepth[j] > 0 ? lakeLevel[j] : ocean[j] ? seaLevel : Infinity);
    // the axis: cell centres smoothed along the main stem (heads, junction tails and ends stay)
    const pos = new Map();
    for (const c of cells) pos.set(c, centre(c));
    const movable = cells.filter(c => mainUp[c] >= 0 && receiver[c] >= 0 && river[receiver[c]]);
    const P0 = new Map(movable.map(c => [c, centre(c)]));
    for (let it = 0; it < P.smoothIterations; it++) {
        const next = movable.map(c => {
            const p = pos.get(c), a = pos.get(mainUp[c]), b = pos.get(receiver[c]);
            const q = unit([0, 1, 2].map(i => p[i] + P.smoothPull * (0.5 * (a[i] + b[i]) - p[i])));
            const o = P0.get(c), d = Math.hypot(q[0] - o[0], q[1] - o[1], q[2] - o[2]) * radius / cellM;
            return d > P.smoothCap ? unit(o.map((v, i) => v + (q[i] - v) * P.smoothCap / d)) : q;
        });
        movable.forEach((c, m) => pos.set(c, next[m]));
    }
    // segments: each river cell to its receiver (a river cell, or the lake or sea it ends in)
    const segs = [];
    for (const c of cells) {
        const j = receiver[c];
        if (j < 0) continue;
        const a = pos.get(c), b = river[j] ? pos.get(j) : wet(j) ? centre(j) : null;
        if (!b) continue;
        const za = floor[c], zb = river[j] ? floor[j] : Math.min(za, endLevel(j));
        const hw = 0.5 * 3.5 * Math.sqrt(Math.max(Q[c], RIVER_Q_MIN));
        const plain = alluvium && alluvium[c] >= P.alluviumM;
        let wf = Math.max(P.floorNodes * nodeM, P.floorWidths * hw, plain ? P.plainShare * cellM : 0);
        wf = Math.min(wf, P.floorMaxShare * L);
        const shape = plain ? P.shapeAlluvium : P.shapeRock;
        // the walls: the oracle's ground a cell out on each side of the segment's middle
        const t = unit([b[0] - a[0], b[1] - a[1], b[2] - a[2]]), mid = unit([a[0] + b[0], a[1] + b[1], a[2] + b[2]]);
        const side = unit([mid[1] * t[2] - mid[2] * t[1], mid[2] * t[0] - mid[0] * t[2], mid[0] * t[1] - mid[1] * t[0]]);
        const out = s => unit([0, 1, 2].map(i => mid[i] + side[i] * s * L / radius));
        const wallL = sampleField(ground, out(1), N), wallR = sampleField(ground, out(-1), N);
        segs.push({ a, b, za, zb, wf, shape, side, wallL, wallR });
    }
    // a hash of the segments (cube cells of G in unit-sphere units), each in every cell its reach touches
    const reach = L / radius, G = 4 * reach, K = Math.ceil(1 / G) + 2, M = 2 * K + 1;
    const key = (x, y, z) => ((Math.floor(x / G) + K) * M + (Math.floor(y / G) + K)) * M + (Math.floor(z / G) + K);
    const hash = new Map();
    segs.forEach((s, k) => {
        const lo = [0, 1, 2].map(i => Math.min(s.a[i], s.b[i]) - reach), hi = [0, 1, 2].map(i => Math.max(s.a[i], s.b[i]) + reach);
        for (let x = Math.floor(lo[0] / G); x <= Math.floor(hi[0] / G); x++)
            for (let y = Math.floor(lo[1] / G); y <= Math.floor(hi[1] / G); y++)
                for (let z = Math.floor(lo[2] / G); z <= Math.floor(hi[2] / G); z++) {
                    const kk = ((x + K) * M + (y + K)) * M + (z + K);
                    let l = hash.get(kk);
                    if (!l) hash.set(kk, l = []);
                    l.push(k);
                }
    });
    const smooth = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
    let touched = 0, lowered = 0, sum = 0, max = 0;
    for (let face = 0; face < 6; face++) for (let y = 0; y <= nodeN; y++) for (let x = 0; x <= nodeN; x++) {
        const d = faceUVToDir(face, x / nodeN, y / nodeN), list = hash.get(key(d[0], d[1], d[2]));
        if (!list) continue;
        const id = face * span * span + y * span + x, cur = nodes[id];
        let best = cur;
        for (const k of list) {
            const s = segs[k];
            const ab = [s.b[0] - s.a[0], s.b[1] - s.a[1], s.b[2] - s.a[2]], ap = [d[0] - s.a[0], d[1] - s.a[1], d[2] - s.a[2]];
            const ll = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
            const t = ll > 0 ? Math.min(1, Math.max(0, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / ll)) : 0;
            const off = [ap[0] - ab[0] * t, ap[1] - ab[1] * t, ap[2] - ab[2] * t];
            const dist = Math.hypot(off[0], off[1], off[2]) * radius;
            if (dist >= L) continue;
            const zf = s.za + (s.zb - s.za) * t;
            const wall = (off[0] * s.side[0] + off[1] * s.side[1] + off[2] * s.side[2]) >= 0 ? s.wallL : s.wallR;
            const u = dist <= s.wf ? 0 : (dist - s.wf) / (L - s.wf);
            const target = zf + Math.max(0, wall - zf) * u ** s.shape;
            if (!(target < cur)) continue;
            const w = 1 - smooth(P.fadeFrom, 1, u);
            best = Math.min(best, cur - w * (cur - target));
        }
        if (best < cur) {
            const dd = cur - best;
            nodes[id] = best;
            lowered++; sum += dd; max = Math.max(max, dd);
        }
        touched++;
    }
    return { riverCells: cells.length, segments: segs.length, nodesNear: touched, nodesLowered: lowered,
        meanDropM: +(sum / Math.max(1, lowered)).toFixed(2), maxDropM: +max.toFixed(1), nodeM: +nodeM.toFixed(1), cellM: +cellM.toFixed(1) };
}
