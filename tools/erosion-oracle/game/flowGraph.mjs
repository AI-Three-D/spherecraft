// tools/erosion-oracle/game/flowGraph.mjs
//
// Water found on the terrain the game draws (owner 2026-12-07: the water should find its way by least resistance
// and the amount of flow; carving the ground to fit water computed elsewhere was flaky). One graph of cells over
// the whole planet samples the drawn ground (levelGrid.mjs openAtlas drawn): planet cells M to a face's edge, and
// finer cells inside the atlas windows, where the drawn ground has finer detail. A priority flood from the sea
// fills every closed hollow to its spill; each cell drains down the fall line (receivers: least transversal
// deviation), and across a filled hollow or level ground toward its lower edge and away from its higher (drainFlats);
// the rain the oracle's climate gives each cell is summed down that tree. Rivers and lakes are
// read from it (flowRivers.mjs), so they agree with the drawn ground by construction.

import { dirToFaceUV } from '../../../core/world/hydrology/waterGraph.js';

const cube = (f, x, y) => [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][f];
const FACE = [0, 1, 2, 3, 4, 5].map(f => {
    const n = cube(f, 0, 0), u = cube(f, 1, 0).map((v, i) => v - n[i]), v = cube(f, 0, 1).map((x, i) => x - n[i]);
    return { n, u, v };
});
// the unit direction of face f's point (x, y) (cube above, without allocating)
export function faceDir(f, x, y, out) {
    let a, b, c;
    switch (f) {
        case 0: a = 1; b = y; c = -x; break;
        case 1: a = -1; b = y; c = x; break;
        case 2: a = x; b = 1; c = -y; break;
        case 3: a = x; b = -1; c = y; break;
        case 4: a = x; b = y; c = 1; break;
        default: a = -x; b = y; c = -1;
    }
    const l = Math.sqrt(a * a + b * b + c * c);
    out[0] = a / l; out[1] = b / l; out[2] = c / l;
    return out;
}
const DX = [1, 1, 0, -1, -1, -1, 0, 1], DY = [0, 1, 1, 1, 0, -1, -1, -1];

/**
 * The cells: planet blocks (one per face, M x M) and one block per window (its cells split refine(w) ways), each a
 * regular grid in its face's gnomonic coordinates (waterGraph.js faceUVToDir: direction ~ cube(face, 2u - 1, 2v - 1)).
 * A cell belongs to the finest block holding its centre; coarser cells under a finer block are inactive. Neighbours:
 * the 8 around a cell in its block, and across a block's edge (a face's, a window's) the cell holding the point one
 * cell over, both ways.
 */
export function flowGrid({ M, windows = [], refine = w => (w.N >= 16384 ? 2 : 4) }) {
    const blocks = [];
    let n = 0;
    for (let f = 0; f < 6; f++) { blocks.push({ face: f, N: M, i0: 0, j0: 0, nx: M, ny: M, offset: n, name: `planet${f}` }); n += M * M; }
    for (const w of [...windows].sort((a, b) => a.N - b.N)) {
        const s = refine(w);
        blocks.push({ face: w.face, N: w.N * s, i0: w.i0 * s, j0: w.j0 * s, nx: w.nx * s, ny: w.ny * s, offset: n, name: `${w.site}/${w.level}` });
        n += w.nx * s * w.ny * s;
    }
    const finestFirst = blocks.slice(6).reverse();
    // a window block's cone (centre and the cosine of its corners' angle, with a margin): most directions are far
    for (const b of finestFirst) {
        const corners = [[0, 0], [b.nx, 0], [0, b.ny], [b.nx, b.ny]].map(([i, j]) => faceDir(b.face, 2 * (b.i0 + i) / b.N - 1, 2 * (b.j0 + j) / b.N - 1, [0, 0, 0]));
        const c = faceDir(b.face, 2 * (b.i0 + b.nx / 2) / b.N - 1, 2 * (b.j0 + b.ny / 2) / b.N - 1, [0, 0, 0]);
        b.centre = c;
        b.cosR = Math.cos(Math.max(...corners.map(p => Math.acos(Math.min(1, p[0] * c[0] + p[1] * c[1] + p[2] * c[2])))) * 1.05 + 1e-4);
    }
    const blockOf = c => {
        if (c < 6 * M * M) return blocks[Math.floor(c / (M * M))];
        for (let b = blocks.length - 1; b >= 6; b--) if (c >= blocks[b].offset) return blocks[b];
        return null;
    };
    // the cell of window block b holding direction d, or -1 (through its face's plane: x, y in [-1, 1] on the face)
    const inBlock = (b, d) => {
        if (d[0] * b.centre[0] + d[1] * b.centre[1] + d[2] * b.centre[2] < b.cosR) return -1;
        const F = FACE[b.face], dn = d[0] * F.n[0] + d[1] * F.n[1] + d[2] * F.n[2];
        if (dn <= 0.5) return -1;
        const x = (d[0] * F.u[0] + d[1] * F.u[1] + d[2] * F.u[2]) / dn, y = (d[0] * F.v[0] + d[1] * F.v[1] + d[2] * F.v[2]) / dn;
        const fx = (x * 0.5 + 0.5) * b.N - b.i0, fy = (y * 0.5 + 0.5) * b.N - b.j0;
        if (!(fx >= 0 && fy >= 0 && fx < b.nx && fy < b.ny)) return -1;
        return b.offset + Math.floor(fy) * b.nx + Math.floor(fx);
    };
    /** The cell holding direction d (the finest block's). */
    const locate = d => {
        for (const b of finestFirst) { const c = inBlock(b, d); if (c >= 0) return c; }
        const f = dirToFaceUV(d);
        const i = Math.min(M - 1, Math.max(0, Math.floor(f.u * M))), j = Math.min(M - 1, Math.max(0, Math.floor(f.v * M)));
        return f.face * M * M + j * M + i;
    };
    // a block's point (continuous cell coordinates, the centre of cell i at i + 0.5) as a direction
    const pointDir = (b, px, py, out = [0, 0, 0]) => faceDir(b.face, 2 * (b.i0 + px) / b.N - 1, 2 * (b.j0 + py) / b.N - 1, out);
    const cellDir = (c, out) => {
        const b = blockOf(c), k = c - b.offset, i = k % b.nx, j = (k - i) / b.nx;
        return pointDir(b, i + 0.5, j + 0.5, out);
    };
    // active: the finest block's cells only
    const active = new Uint8Array(n).fill(1);
    const d = [0, 0, 0];
    for (const b of blocks) for (let j = 0; j < b.ny; j++) for (let i = 0; i < b.nx; i++) {
        pointDir(b, i + 0.5, j + 0.5, d);
        for (const w of finestFirst) {
            if (w === b) break;
            if (w.N <= b.N) continue;
            if (inBlock(w, d) >= 0) { active[b.offset + j * b.nx + i] = 0; break; }
        }
    }
    // links across block edges and into finer blocks, both ways
    const extra = new Map(), hasExtra = new Uint8Array(n);
    const link = (a, t) => {
        if (a === t || !active[a] || !active[t]) return;
        for (const [p, q] of [[a, t], [t, a]]) {
            let list = extra.get(p);
            if (!list) extra.set(p, (list = []));
            if (!list.includes(q)) list.push(q);
            hasExtra[p] = 1;
        }
    };
    for (const b of blocks) for (let j = 0; j < b.ny; j++) for (let i = 0; i < b.nx; i++) {
        const c = b.offset + j * b.nx + i;
        if (!active[c]) continue;
        for (let k = 0; k < 8; k++) {
            const ii = i + DX[k], jj = j + DY[k];
            if (ii >= 0 && jj >= 0 && ii < b.nx && jj < b.ny && active[b.offset + jj * b.nx + ii]) continue;
            link(c, locate(pointDir(b, ii + 0.5, jj + 0.5, d)));
        }
    }
    let activeCount = 0;
    for (let c = 0; c < n; c++) activeCount += active[c];
    /** The active neighbours of c into out (an Int32Array of 64 at least); their count. */
    const neighbours = (c, out) => {
        const b = blockOf(c), k0 = c - b.offset, i = k0 % b.nx, j = (k0 - i) / b.nx;
        let m = 0;
        for (let k = 0; k < 8; k++) {
            const ii = i + DX[k], jj = j + DY[k];
            if (ii < 0 || jj < 0 || ii >= b.nx || jj >= b.ny) continue;
            const t = b.offset + jj * b.nx + ii;
            if (active[t]) out[m++] = t;
        }
        if (hasExtra[c]) for (const t of extra.get(c)) out[m++] = t;
        return m;
    };
    // a cell's size: the arc along x and along y at its centre, and its area (m with R = 1: scale by R, R^2)
    const metric = c => {
        const b = blockOf(c), k = c - b.offset, i = k % b.nx, j = (k - i) / b.nx;
        const x = 2 * (b.i0 + i + 0.5) / b.N - 1, y = 2 * (b.j0 + j + 0.5) / b.N - 1, r2 = 1 + x * x + y * y, h = 2 / b.N;
        return { sx: h * Math.sqrt(1 + y * y) / r2, sy: h * Math.sqrt(1 + x * x) / r2, area: h * h / (r2 * Math.sqrt(r2)) };
    };
    return { n, M, blocks, active, activeCount, links: extra.size, blockOf, locate, cellDir, pointDir, neighbours, metric };
}

// A binary min-heap of (key, id) in typed arrays, growing as needed.
export function heap() {
    let keys = new Float64Array(1 << 16), ids = new Int32Array(1 << 16), size = 0;
    return {
        get size() { return size; },
        push(key, id) {
            if (size === keys.length) {
                const k = new Float64Array(size * 2), d = new Int32Array(size * 2);
                k.set(keys); d.set(ids); keys = k; ids = d;
            }
            let i = size++;
            while (i > 0) {
                const p = (i - 1) >> 1;
                if (keys[p] <= key) break;
                keys[i] = keys[p]; ids[i] = ids[p]; i = p;
            }
            keys[i] = key; ids[i] = id;
        },
        pop() {
            const top = ids[0], key = keys[--size], id = ids[size];
            let i = 0;
            for (;;) {
                let c = 2 * i + 1;
                if (c >= size) break;
                if (c + 1 < size && keys[c + 1] < keys[c]) c++;
                if (keys[c] >= key) break;
                keys[i] = keys[c]; ids[i] = ids[c]; i = c;
            }
            keys[i] = key; ids[i] = id;
            return top;
        },
    };
}

/**
 * Priority flood (Barnes et al. 2014, a queue for the cells of a hollow) from the outlets (outlet(c): the sea):
 * filled (the ground with every closed hollow filled to its spill), parent (the cell the flood came from), order
 * (the cells as flooded: filled never decreases along it, every parent before its cell).
 */
export function priorityFlood(g, z, outlet) {
    const n = g.n, filled = new Float32Array(n), parent = new Int32Array(n).fill(-1), order = new Int32Array(g.activeCount);
    const closed = new Uint8Array(n), open = heap(), nb = new Int32Array(64);
    let pit = new Int32Array(1 << 16), head = 0, tail = 0;
    const pitPush = t => {
        if (tail === pit.length) {
            const live = tail - head;
            if (head > live) pit.copyWithin(0, head, tail);
            else { const p = new Int32Array(pit.length * 2); p.set(pit.subarray(head, tail)); pit = p; }
            head = 0; tail = live;
        }
        pit[tail++] = t;
    };
    let seeds = 0;
    for (let c = 0; c < n; c++) if (g.active[c] && outlet(c)) { closed[c] = 1; filled[c] = z[c]; open.push(z[c], c); seeds++; }
    let k = 0, unreached = 0;
    for (;;) {
        let c;
        if (head < tail) c = pit[head++];
        else if (open.size) c = open.pop();
        else {
            // land the sea does not reach (none expected): its lowest cell drains nowhere
            let low = -1;
            for (let t = 0; t < n; t++) if (g.active[t] && !closed[t] && (low < 0 || z[t] < z[low])) low = t;
            if (low < 0) break;
            closed[low] = 1; filled[low] = z[low]; open.push(z[low], low); unreached++;
            continue;
        }
        order[k++] = c;
        const m = g.neighbours(c, nb);
        for (let q = 0; q < m; q++) {
            const t = nb[q];
            if (closed[t]) continue;
            closed[t] = 1; parent[t] = c;
            if (z[t] <= filled[c]) { filled[t] = filled[c]; pitPush(t); }
            else { filled[t] = z[t]; open.push(z[t], t); }
        }
    }
    return { filled, parent, order: order.subarray(0, k), seeds, unreached };
}

/**
 * Where each cell drains; outlets drain nowhere (-1). Either way the flood's order, reversed, visits every cell before
 * the one it drains to. Without the order, a cell on a filled hollow or a flat drains to the flood's own parent (toward
 * the spill); with it, across the flat by drainFlats (the order then changes within each flat).
 *
 * Without the flood's order (opts.order): to the neighbour of the steepest fall (D8). With it: by the least transversal
 * deviation (D8-LTD, Orlandini et al. 2003). A path on D8 runs straight at the nearest of the eight directions, so on a
 * smooth slope it leaves the ground's fall line, drifts, and turns back in a 45-degree corner; a river drawn on it
 * keeps the corners (no smoothing of a cell or so can take out a drift of many). D8-LTD keeps the paths on the fall
 * line: a cell drains to one of the two neighbours bounding the steepest facet of the filled ground (the triangles of
 * the cell and two neighbours next to each other round it: D-infinity's, Tarboton 1997), to the one that leaves the
 * path's accumulated sideways distance from its fall line the smaller. The path's distance comes down its main stem
 * (the donor of the largest catchment); lambda (0..1) is the share of it kept at each cell (1: all, the planar
 * surfaces' best in Orlandini's tests). The paths stay a tree of cells, so the lakes, the flow and the reaches are made
 * as before.
 */
export function receivers(g, filled, parent, outlet, { order = null, lambda = 1 } = {}) {
    return order ? receiversLTD(g, filled, parent, outlet, order, lambda) : receiversD8(g, filled, parent, outlet);
}

function receiversLTD(g, filled, parent, outlet, order, lambda) {
    const rcv = new Int32Array(g.n).fill(-1);
    const onFlat = drainFlats(g, filled, outlet, rcv, order, parent).state;
    // each cell's catchment (R = 1 units) as its donors come in, and its main donor's catchment and path deviation
    const acc = new Float32Array(g.n), mainArea = new Float32Array(g.n), mainDev = new Float32Array(g.n);
    const nb = new Int32Array(64), dc = [0, 0, 0], dt = [0, 0, 0];
    const px = new Float64Array(64), py = new Float64Array(64), dz = new Float64Array(64), ang = new Float64Array(64), idx = new Int32Array(64);
    const e1 = [0, 0, 0], e2 = [0, 0, 0];
    for (let k = order.length - 1; k >= 0; k--) {
        const c = order[k], b = g.blockOf(c), k0 = c - b.offset, i = k0 % b.nx, j = (k0 - i) / b.nx;
        const x = 2 * (b.i0 + i + 0.5) / b.N - 1, y = 2 * (b.j0 + j + 0.5) / b.N - 1, r2 = 1 + x * x + y * y, h = 2 / b.N;
        acc[c] += h * h / (r2 * Math.sqrt(r2));
        if (outlet(c)) continue;
        if (onFlat[c] === FLAT_DRAINED) {
            const to = rcv[c];
            if (to >= 0) {
                acc[to] += acc[c];
                if (acc[c] > mainArea[to]) { mainArea[to] = acc[c]; mainDev[to] = 0; }
            }
            continue;
        }
        // the neighbours in the tangent plane at c, round it by angle
        g.cellDir(c, dc);
        const ax = Math.abs(dc[0]) < 0.9 ? 1 : 0, ay = 1 - ax;
        e1[0] = dc[1] * 0 - dc[2] * ay; e1[1] = dc[2] * ax - dc[0] * 0; e1[2] = dc[0] * ay - dc[1] * ax;
        const l1 = Math.hypot(e1[0], e1[1], e1[2]);
        e1[0] /= l1; e1[1] /= l1; e1[2] /= l1;
        e2[0] = dc[1] * e1[2] - dc[2] * e1[1]; e2[1] = dc[2] * e1[0] - dc[0] * e1[2]; e2[2] = dc[0] * e1[1] - dc[1] * e1[0];
        const m = g.neighbours(c, nb);
        for (let q = 0; q < m; q++) {
            g.cellDir(nb[q], dt);
            const vx = dt[0] - dc[0], vy = dt[1] - dc[1], vz = dt[2] - dc[2];
            px[q] = vx * e1[0] + vy * e1[1] + vz * e1[2];
            py[q] = vx * e2[0] + vy * e2[1] + vz * e2[2];
            dz[q] = filled[nb[q]] - filled[c];
            ang[q] = Math.atan2(py[q], px[q]);
            idx[q] = q;
            for (let s = q; s > 0 && ang[idx[s - 1]] > ang[idx[s]]; s--) { const t = idx[s]; idx[s] = idx[s - 1]; idx[s - 1] = t; }
        }
        // the steepest facet: its fall direction (fx, fy) and the neighbours bounding it (qa, qb; qb = -1: an edge's own)
        let best = 0, fx = 0, fy = 0, qa = -1, qb = -1;
        for (let s = 0; s < m; s++) {
            const a = idx[s], bq = idx[(s + 1) % m];
            let gap = ang[bq] - ang[a];
            if (gap < 0) gap += 2 * Math.PI;
            if (m > 1 && gap > 0 && gap < Math.PI - 1e-6) {
                const det = px[a] * py[bq] - py[a] * px[bq];
                const gx = (dz[a] * py[bq] - py[a] * dz[bq]) / det, gy = (px[a] * dz[bq] - dz[a] * px[bq]) / det;
                const sl = Math.hypot(gx, gy);
                // the fall (-g) inside the facet, between a and b
                if (sl > best && px[a] * -gy - py[a] * -gx >= 0 && -gx * py[bq] - -gy * px[bq] >= 0) {
                    best = sl; fx = -gx / sl; fy = -gy / sl; qa = a; qb = bq;
                }
            }
            const la = Math.hypot(px[a], py[a]), sa = -dz[a] / la;
            if (sa > best) { best = sa; fx = px[a] / la; fy = py[a] / la; qa = a; qb = -1; }
        }
        let to = -1, dev = 0;
        if (best > 0) {
            const din = lambda * mainDev[c];
            for (let r = 0; r < 2; r++) {
                const q = r ? qb : qa;
                if (q < 0 || !(dz[q] < 0)) continue;
                // the path's sideways distance from the fall line through c after a step to q (left of it positive)
                const d = din + (fx * py[q] - fy * px[q]);
                if (to < 0 || Math.abs(d) < Math.abs(dev)) { to = nb[q]; dev = d; }
            }
        }
        if (to < 0) {
            // no fall within the facet's neighbours: the steepest drop of any, or the flood's parent on a flat
            let bs = 0;
            for (let q = 0; q < m; q++) {
                const s = -dz[q] / Math.hypot(px[q], py[q]);
                if (s > bs) { bs = s; to = nb[q]; }
            }
            if (to < 0) to = parent[c];
            dev = 0;
        }
        rcv[c] = to;
        if (to >= 0) {
            acc[to] += acc[c];
            if (acc[c] > mainArea[to]) { mainArea[to] = acc[c]; mainDev[to] = dev; }
        }
    }
    return rcv;
}

const FLAT_DONE = 1, FLAT_DRAINED = 2;

/**
 * Where the water crosses a flat: filled ground at one level with no lower neighbour, a filled hollow or ground left
 * level. The ground gives no fall there, and the flood's own way across (its parents, out from where it came in) runs
 * in the straight lines of the grid's eight directions: a river drawn on them crossed a level plain as a ruled canal.
 * Water on a flat runs toward its lower edge and away from its higher one (Garbrecht and Martz 1997; Barnes, Lehman
 * and Mulla 2014): each flat cell gets twice its steps to the lower edge (the cells of its level with a lower
 * neighbour or the sea beside) plus its steps from the higher edge counted down from the farthest, and drains to the
 * neighbour of the least such value, lower than its own; with links both ways (flowGrid) a flat cell always has one.
 * A path then crosses a flat down its middle and bends with its shores.
 * rcv: set for the flat cells, and for an edge cell whose only way on is the sea at its own level. order: the flood's
 * order; each flat's cells, its edge cells and the sea cells at its level beside it are reordered among their own
 * places, so a cell still comes after the one it drains to (cells below the flat's level all come before them, those
 * above after). parent: the flood's (a flat with no edge, land the sea does not reach, keeps it).
 * Returns { state } (per cell: FLAT_DRAINED where this set rcv, FLAT_DONE on a flat's edge) and counts.
 */
export function drainFlats(g, filled, outlet, rcv, order, parent) {
    const n = g.n, state = new Uint8Array(n), nb = new Int32Array(64);
    const lowerBeside = c => {
        const m = g.neighbours(c, nb), f = filled[c];
        for (let q = 0; q < m; q++) { const t = nb[q]; if (filled[t] < f || (filled[t] === f && outlet(t))) return true; }
        return false;
    };
    // a cell that reached the flood from a higher one is never flat (its parent is lower)
    const flatCell = c => !outlet(c) && parent[c] >= 0 && filled[parent[c]] === filled[c] && !lowerBeside(c);
    const pos = new Int32Array(n).fill(-1);
    order.forEach((c, k) => { pos[c] = k; });
    const loc = new Int32Array(n).fill(-1);
    let flats = 0, flatCells = 0, noEdge = 0, fallback = 0;
    let cells = new Int32Array(1 << 12), kind = new Uint8Array(1 << 12);
    for (let k0 = 0; k0 < order.length; k0++) {
        const s = order[k0];
        if (state[s] || !flatCell(s)) continue;
        // the flat: cells of its level joined through each other (not through the sea), and the sea beside at that level
        const L = filled[s];
        let m = 0;
        const add = (c, kd) => {
            if (m === cells.length) { const a = new Int32Array(m * 2); a.set(cells); cells = a; const b = new Uint8Array(m * 2); b.set(kind); kind = b; }
            loc[c] = m; cells[m] = c; kind[m++] = kd;
        };
        add(s, 0);
        for (let i = 0; i < m; i++) {
            if (kind[i] === 2) continue;
            const q = g.neighbours(cells[i], nb);
            for (let r = 0; r < q; r++) {
                const t = nb[r];
                if (loc[t] >= 0 || filled[t] !== L) continue;
                if (outlet(t)) add(t, 2);
                else add(t, flatCell(t) ? 0 : 1);
            }
        }
        // 0: flat, 1: edge (a lower neighbour), 2: the sea at the flat's level
        const towards = new Int32Array(m).fill(-1), away = new Int32Array(m).fill(-1), queue = new Int32Array(m);
        let head = 0, tail = 0;
        for (let i = 0; i < m; i++) if (kind[i] !== 0) { towards[i] = 0; queue[tail++] = i; }
        const hasEdge = tail > 0;
        while (head < tail) {
            const i = queue[head++], q = g.neighbours(cells[i], nb);
            for (let r = 0; r < q; r++) {
                const j = loc[nb[r]];
                if (j >= 0 && kind[j] === 0 && towards[j] < 0 && cells[j] === nb[r]) { towards[j] = towards[i] + 1; queue[tail++] = j; }
            }
        }
        head = tail = 0;
        for (let i = 0; i < m; i++) {
            if (kind[i] !== 0) continue;
            const q = g.neighbours(cells[i], nb);
            for (let r = 0; r < q; r++) if (filled[nb[r]] > L) { away[i] = 1; queue[tail++] = i; break; }
        }
        let farthest = 0;
        while (head < tail) {
            const i = queue[head++], q = g.neighbours(cells[i], nb);
            farthest = Math.max(farthest, away[i]);
            for (let r = 0; r < q; r++) {
                const j = loc[nb[r]];
                if (j >= 0 && kind[j] === 0 && away[j] < 0) { away[j] = away[i] + 1; queue[tail++] = j; }
            }
        }
        for (let i = 0; i < m; i++) state[cells[i]] = FLAT_DONE;
        if (!hasEdge) { noEdge++; for (let i = 0; i < m; i++) loc[cells[i]] = -1; continue; }
        const value = i => (kind[i] !== 0 ? -1 : 2 * towards[i] + (away[i] > 0 ? farthest - away[i] : 0));
        for (let i = 0; i < m; i++) {
            const c = cells[i], q = g.neighbours(c, nb);
            if (kind[i] === 1) {
                // an edge cell whose only way on is the sea at its own level
                let lower = false, sea = -1;
                for (let r = 0; r < q; r++) { const t = nb[r]; if (filled[t] < L) lower = true; else if (filled[t] === L && outlet(t)) sea = t; }
                if (!lower && sea >= 0) { rcv[c] = sea; state[c] = FLAT_DRAINED; }
                continue;
            }
            if (kind[i] !== 0) continue;
            let best = -1, bestV = value(i);
            for (let r = 0; r < q; r++) {
                const j = loc[nb[r]];
                if (j < 0 || cells[j] !== nb[r]) continue;
                const v = value(j);
                if (v < bestV) { bestV = v; best = j; }
            }
            if (best < 0) {
                // (not with links both ways) a neighbour a step nearer the edge
                fallback++;
                for (let r = 0; r < q && best < 0; r++) {
                    const j = loc[nb[r]];
                    if (j >= 0 && (kind[j] !== 0 || towards[j] === towards[i] - 1)) best = j;
                }
                if (best < 0) throw new Error('drainFlats: a flat cell with no way toward its edge');
            }
            rcv[c] = cells[best];
            state[c] = FLAT_DRAINED;
            flatCells++;
        }
        // the new order of the flat: the sea and the edge first, then each cell after the one it drains to
        const donors = new Int32Array(m + 1);
        for (let i = 0; i < m; i++) if (kind[i] === 0 || state[cells[i]] === FLAT_DRAINED) donors[loc[rcv[cells[i]]] + 1]++;
        for (let i = 0; i < m; i++) donors[i + 1] += donors[i];
        const fill = donors.slice(0, m), list = new Int32Array(m);
        for (let i = 0; i < m; i++) if (kind[i] === 0 || state[cells[i]] === FLAT_DRAINED) list[fill[loc[rcv[cells[i]]]]++] = i;
        head = tail = 0;
        for (const want of [2, 1]) for (let i = 0; i < m; i++) if (kind[i] === want && state[cells[i]] !== FLAT_DRAINED) queue[tail++] = i;
        while (head < tail) {
            const i = queue[head++];
            for (let e = donors[i]; e < donors[i + 1]; e++) queue[tail++] = list[e];
        }
        if (tail !== m) throw new Error(`drainFlats: a flat of ${m} cells left ${m - tail} without a way out`);
        const places = new Int32Array(m);
        for (let i = 0; i < m; i++) places[i] = pos[cells[i]];
        places.sort();
        for (let i = 0; i < m; i++) { const c = cells[queue[i]]; order[places[i]] = c; pos[c] = places[i]; }
        for (let i = 0; i < m; i++) loc[cells[i]] = -1;
        flats++;
    }
    return { state, flats, flatCells, noEdge, fallback };
}

function receiversD8(g, filled, parent, outlet) {
    const rcv = new Int32Array(g.n).fill(-1), nb = new Int32Array(64), dc = [0, 0, 0], dt = [0, 0, 0];
    for (const b of g.blocks) {
        for (let j = 0; j < b.ny; j++) for (let i = 0; i < b.nx; i++) {
            const c = b.offset + j * b.nx + i;
            if (!g.active[c] || outlet(c)) continue;
            const x = 2 * (b.i0 + i + 0.5) / b.N - 1, y = 2 * (b.j0 + j + 0.5) / b.N - 1, r2 = 1 + x * x + y * y;
            const h = 2 / b.N, sx = h * Math.sqrt(1 + y * y) / r2, sy = h * Math.sqrt(1 + x * x) / r2, m = g.neighbours(c, nb);
            let best = -1, bestS = 0, haveDir = false;
            for (let q = 0; q < m; q++) {
                const t = nb[q], drop = filled[c] - filled[t];
                if (!(drop > 0)) continue;
                let dist;
                const k = t - b.offset;
                if (k >= 0 && k < b.nx * b.ny) {
                    const di = (k % b.nx) - i, dj = Math.floor(k / b.nx) - j;
                    dist = Math.hypot(di * sx, dj * sy);
                } else {
                    if (!haveDir) { g.cellDir(c, dc); haveDir = true; }
                    g.cellDir(t, dt);
                    dist = Math.hypot(dc[0] - dt[0], dc[1] - dt[1], dc[2] - dt[2]);
                }
                const s = drop / dist;
                if (s > bestS) { bestS = s; best = t; }
            }
            rcv[c] = best >= 0 ? best : parent[c];
        }
    }
    return rcv;
}

/** Each cell's own water (runoff(c), m^3/s) and everything upstream of it. */
export function accumulate(g, order, rcv, runoff) {
    const Q = new Float32Array(g.n);
    for (const c of order) Q[c] = runoff(c);
    for (let k = order.length - 1; k >= 0; k--) {
        const c = order[k], r = rcv[c];
        if (r >= 0) Q[r] += Q[c];
    }
    return Q;
}

/**
 * The filled hollows: each run of connected cells the flood raised more than eps over their ground, at one level.
 * Returns { label (Int32Array, -1 off them), hollows: [{ id, level, cells, maxDepth }] } (cells: the list).
 */
export function hollows(g, z, filled, eps = 0.05) {
    const label = new Int32Array(g.n).fill(-1), nb = new Int32Array(64), out = [];
    for (let c0 = 0; c0 < g.n; c0++) {
        if (!g.active[c0] || label[c0] >= 0 || !(filled[c0] - z[c0] > eps)) continue;
        const id = out.length, level = filled[c0], cells = [c0];
        label[c0] = id;
        let maxDepth = 0;
        for (let k = 0; k < cells.length; k++) {
            const c = cells[k];
            maxDepth = Math.max(maxDepth, filled[c] - z[c]);
            const m = g.neighbours(c, nb);
            for (let q = 0; q < m; q++) {
                const t = nb[q];
                if (label[t] < 0 && filled[t] === level && filled[t] - z[t] > eps) { label[t] = id; cells.push(t); }
            }
        }
        out.push({ id, level, cells, maxDepth });
    }
    return { label, hollows: out };
}
