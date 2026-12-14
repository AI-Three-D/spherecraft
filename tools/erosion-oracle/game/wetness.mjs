// tools/erosion-oracle/game/wetness.mjs
//
// Where the ground stays wet through, for mires. Ground saturates where the water arriving from upslope is more than
// the soil can carry on down the slope (TOPMODEL, Beven and Kirkby 1979): q / tan(b) >= T, with q the flow per metre
// of contour (m^2/s), tan(b) the slope the cell drains by, and T the soil's transmissivity (m^2/s). A flat hilltop gets
// no more water than falls on it and stays dry in a modest climate; a valley floor or a footslope collecting a
// catchment's water is wet through; in a very wet climate even flat summits are (blanket bog).
//
// The flow spreads over a hillside as water does, to every lower neighbour by its fall and the contour it crosses
// (Quinn et al. 1991, 1995), not down the single paths the rivers take (flowGraph.mjs receivers), which would wet
// lines down every slope. The game reads each atlas node's share of wet-through ground (wetness.bin.gz, its
// wetness.json) and grows mires there (templates/terrain-shaders/biomeLandscape.wgsl.js biomeCover).

/** The rule's constants (wetness.json records them). */
export const WETNESS = Object.freeze({
    format: 'erosion-oracle-wetness-v1',
    // the soil's transmissivity (m^2/s): with it, flat wet-through ground is about 9 % of the land of a t18 planet
    // (1e-4: 19 %, 1e-2: 3.5 %), as wetlands are of Earth's (about 6-10 %); a soil's value, the same at any radius
    T: 1e-3,
    // decades of q / tan(b) over which a cell goes from dry to wet through, centred on T
    width: 1,
    // the least slope a cell drains by (a hollow's bottom, a flat)
    tanMin: 1e-3,
    // Quinn's exponent on the slope in the flow's split
    p: 1.1,
});

import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';

const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** The cube face and its (x, y) in -1..1 of a direction, as the game's shaders project it (featureMountains mtnFacePos). */
export function facePos(d) {
    const ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
    if (ax >= ay && ax >= az) return d[0] > 0 ? [0, -d[2] / ax, d[1] / ax] : [1, d[2] / ax, d[1] / ax];
    if (ay >= az) return d[1] > 0 ? [2, d[0] / ay, -d[2] / ay] : [3, d[0] / ay, d[2] / ay];
    return d[2] > 0 ? [4, d[0] / az, d[1] / az] : [5, -d[0] / az, d[1] / az];
}

/**
 * The flow spread over the slopes (m^3/s per cell): each cell's runoff(c) and all it receives go to its lower
 * neighbours on the filled ground, by tan(b)^p times the contour each lies across (half a cell straight, 0.354 of one
 * diagonally); a cell with none lower (a filled flat, a lake) passes it all to rcv[c]. order: the flood's (lowest
 * first); outlet(c): the sea, where it ends.
 */
export function spreadFlow(g, { filled, order, rcv, runoff, outlet, R, p = WETNESS.p }) {
    const Q = new Float32Array(g.n), nb = new Int32Array(64), w = new Float64Array(64);
    const dc = [0, 0, 0], dt = [0, 0, 0];
    for (let k = order.length - 1; k >= 0; k--) {
        const c = order[k];
        Q[c] += runoff(c);
        if (outlet(c)) continue;
        const m = g.neighbours(c, nb), fc = filled[c];
        let sum = 0;
        g.cellDir(c, dc);
        const { sx, sy } = g.metric(c), cell = Math.max(sx, sy);
        for (let q = 0; q < m; q++) {
            const t = nb[q], drop = fc - filled[t];
            w[q] = 0;
            if (!(drop > 0)) continue;
            g.cellDir(t, dt);
            const dist = Math.acos(Math.min(1, dc[0] * dt[0] + dc[1] * dt[1] + dc[2] * dt[2]));
            const contour = dist < 1.2 * cell ? 0.5 : 0.354;
            w[q] = Math.pow(drop / (dist * R), p) * contour;
            sum += w[q];
        }
        if (sum > 0) { for (let q = 0; q < m; q++) if (w[q] > 0) Q[nb[q]] += Q[c] * w[q] / sum; }
        else if (rcv[c] >= 0) Q[rcv[c]] += Q[c];
    }
    return Q;
}

/**
 * Each cell's share of wet-through ground, 0..1 (NaN: the sea): q / tan(b) against T over `width` decades, q the
 * spread flow over the cell's width, tan(b) its steepest fall on the ground z (at least tanMin). A lake's cells are wet.
 */
export function wetThrough(g, { z, Q, R, outlet, lakeOf = null, T = WETNESS.T, width = WETNESS.width, tanMin = WETNESS.tanMin }) {
    const s = new Float32Array(g.n).fill(NaN), nb = new Int32Array(64), dc = [0, 0, 0], dt = [0, 0, 0];
    const logT = Math.log10(T);
    for (let c = 0; c < g.n; c++) {
        if (!g.active[c] || outlet(c)) continue;
        if (lakeOf && lakeOf[c] >= 0) { s[c] = 1; continue; }
        const m = g.neighbours(c, nb);
        g.cellDir(c, dc);
        let tan = tanMin;
        for (let q = 0; q < m; q++) {
            const t = nb[q], drop = z[c] - z[t];
            if (!(drop > 0)) continue;
            g.cellDir(t, dt);
            const dist = Math.acos(Math.min(1, dc[0] * dt[0] + dc[1] * dt[1] + dc[2] * dt[2])) * R;
            tan = Math.max(tan, drop / dist);
        }
        const { sx, sy } = g.metric(c), wide = Math.sqrt(sx * sy) * R;
        const ratio = Math.max(Q[c], 1e-30) / (wide * tan);
        s[c] = smoothstep(-0.5, 0.5, (Math.log10(ratio) - logT) / width);
    }
    return s;
}

/**
 * The share of wet-through ground at each node of an atlas of `span` nodes to a face's edge (6 faces, row by row:
 * face * span^2 + y * span + x, nodes on the face's edges as the shader samples them), the mean over the cells nearest
 * it (the sea's not counted; a node a face shares with another takes the cells of both), as bytes (share * 255).
 */
export function wetnessNodes(g, s, span) {
    const sum = new Float64Array(6 * span * span), count = new Uint32Array(6 * span * span), d = [0, 0, 0];
    for (let c = 0; c < g.n; c++) {
        if (!g.active[c] || !(s[c] >= 0)) continue;
        const [face, x, y] = facePos(g.cellDir(c, d));
        const i = Math.round((x * 0.5 + 0.5) * (span - 1)), j = Math.round((y * 0.5 + 0.5) * (span - 1));
        const k = face * span * span + j * span + i;
        sum[k] += s[c]; count[k]++;
    }
    // a node on a face's edge or corner is one place on the planet: the faces that share it share its cells
    const groups = new Map(), N = span - 1;
    for (let face = 0; face < 6; face++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
        if (x > 0 && y > 0 && x < N && y < N) continue;
        const key = faceUVToDir(face, x / N, y / N).map(v => Math.round(v * 1e7)).join();
        let list = groups.get(key);
        if (!list) groups.set(key, (list = []));
        list.push(face * span * span + y * span + x);
    }
    for (const list of groups.values()) {
        if (list.length < 2) continue;
        let s0 = 0, c0 = 0;
        for (const k of list) { s0 += sum[k]; c0 += count[k]; }
        for (const k of list) { sum[k] = s0; count[k] = c0; }
    }
    const out = new Uint8Array(6 * span * span);
    for (let k = 0; k < out.length; k++) if (count[k]) out[k] = Math.round(255 * sum[k] / count[k]);
    return out;
}
