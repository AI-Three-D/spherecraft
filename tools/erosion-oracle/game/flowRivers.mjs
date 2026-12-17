// tools/erosion-oracle/game/flowRivers.mjs
//
// The game's lakes and rivers (lakes.json, rivers.json as exportAtlas.mjs writes them) from the flow on the drawn
// terrain (flowGraph.mjs). Nothing is fitted to anything: a lake is a filled hollow of the drawn ground at its spill
// level, a river is the path the water takes down that ground where enough of it gathers, its level the ground's
// along the way, never rising.
//
// - Lakes: the filled hollows at least LAKE_MIN_DEPTH_M deep and LAKE_MIN_AREA_M2 large (smaller ones are cut
//   through: the river's level runs on under the rise beyond them and the game carves the channel there). Its level
//   and mask are the water on the drawn ground itself (lakeRecord): it stands no higher than the lowest pass out of
//   the hollow, and its edge is a shore all round, at its outlet too.
// - Rivers: cells with at least qMin m^3/s, cut into reaches at springs, junctions and lake outlets; each ends in
//   the sea, a lake or the reach it joins (that reach's first point). The cell-centre path is smoothed and pulled to
//   the bottom of its valley (the drawn ground's lowest point across it), its ends held. Width and depth from the
//   flow by the oracle's hydraulic geometry; the level a quarter depth under the drawn ground, never rising
//   downstream through the network (riverNetwork.mjs networkLevels).

import { tangentBasis, planeToDir, dirToPlane } from '../../../core/world/hydrology/lakeRefine.js';
import { networkLevels, taperSpring } from './riverNetwork.mjs';
import { heap } from './flowGraph.mjs';
import { ORACLE_MAX_LAKES } from '../../../core/world/hydrology/oracleWater.js';

export const LAKE_MIN_AREA_M2 = 4000, LAKE_MIN_DEPTH_M = 1.5, FLOW_Q_MIN = 0.25, FREEBOARD = 0.25;
// the game's capacity for an export's lakes (oracleWater.js); FLOW_MAX_LAKES for fewer
export const MAX_LAKES = Number(process.env.FLOW_MAX_LAKES ?? ORACLE_MAX_LAKES);
// a mask is at most MASK_MAX texels across, at least two to a cell, and up to MASK_SMALL across for a smaller lake
// (the game holds a lake under about 6 km across in a 64^2 slot from a mask up to 128 across: lakeMaskAtlasPlan)
export const MASK_MAX = 1024, MASK_SMALL = 128, PASS_MARGIN_M = 0.05;
// the oracle's hydraulic geometry, at least HW_MIN_M wide each side and DEPTH_MIN_M deep: a creek narrower or
// shallower than that is drawn by the game as a dotted line (its water barely under the ground it is carved in)
export const HW_MIN_M = Number(process.env.FLOW_HW_MIN ?? 1.5), DEPTH_MIN_M = Number(process.env.FLOW_DEPTH_MIN ?? 0.4);
const halfWidth = q => Math.max(HW_MIN_M, 1.75 * Math.sqrt(q)), depthOf = q => Math.max(DEPTH_MIN_M, 0.30 * q ** 0.35);
const unit = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * The lakes among the filled hollows (largest first, at most MAX_LAKES): { lakes: [{ id, level, cells, area,
 * maxDepth, spill, lastWet }], lakeOf (Int32Array, -1 off lakes) }. spill: the first cell past the lake the water
 * leaves by (-1: none), lastWet: the lake's cell it leaves from. area(c): a cell's area (m^2).
 */
export function pickLakes(g, hollowList, rcv, area, { minArea = LAKE_MIN_AREA_M2, minDepth = LAKE_MIN_DEPTH_M } = {}) {
    const kept = [];
    for (const h of hollowList) {
        if (!(h.maxDepth >= minDepth)) continue;
        let a = 0;
        for (const c of h.cells) a += area(c);
        if (a >= minArea) kept.push({ ...h, area: a });
    }
    kept.sort((a, b) => b.area - a.area);
    const lakes = kept.slice(0, MAX_LAKES), lakeOf = new Int32Array(g.n).fill(-1);
    lakes.forEach((l, id) => { l.id = id; for (const c of l.cells) lakeOf[c] = id; });
    for (const l of lakes) {
        l.spill = -1; l.lastWet = -1;
        for (const c of l.cells) {
            const r = rcv[c];
            if (r >= 0 && lakeOf[r] !== l.id) { l.spill = r; l.lastWet = c; break; }
        }
    }
    return { lakes, lakeOf, hollows: hollowList.length, dropped: kept.length - lakes.length };
}

/**
 * The reaches: { cells, wet (per cell: 1 in a lake or the sea), dest: { kind: 'sea' | 'lake' | 'river', id },
 * fromLake, spring }. A reach starts at a spring (a river cell no river runs into), a junction (two or more) or a
 * lake's spill (its first cell the lake's last); it ends at the sea's first cell, a lake's first cell, or the next
 * reach's first cell.
 */
export function reaches(g, { Q, rcv, order, outlet, lakeOf, lakes, qMin = FLOW_Q_MIN }) {
    // a river cell: enough water for its grid (qMin: a number or per cell), or downstream of one (to the lake or sea
    // it reaches), so a stream that leaves a finer grid runs on to where it joins
    const qMinOf = typeof qMin === 'function' ? qMin : () => qMin, riv = new Uint8Array(g.n);
    const water = c => outlet(c) || lakeOf[c] >= 0;
    for (const c0 of order) {
        if (riv[c0] || water(c0) || !(Q[c0] >= qMinOf(c0))) continue;
        for (let c = c0, guard = 0; c >= 0 && !riv[c] && !water(c) && guard < g.n; c = rcv[c], guard++) riv[c] = 1;
    }
    const isRiver = c => riv[c] === 1;
    const donors = new Uint8Array(g.n);
    for (const c of order) if (isRiver(c)) { const r = rcv[c]; if (r >= 0 && isRiver(r) && donors[r] < 255) donors[r]++; }
    const starts = new Map(), out = [];
    const add = (c, fromLake, lastWet) => {
        if (starts.has(c)) { if (fromLake >= 0) Object.assign(out[starts.get(c)], { fromLake, lastWet }); return; }
        starts.set(c, out.length);
        out.push({ start: c, fromLake, lastWet, spring: donors[c] === 0 && fromLake < 0 });
    };
    for (const l of lakes) if (l.spill >= 0 && isRiver(l.spill)) add(l.spill, l.id, l.lastWet);
    for (const c of order) if (isRiver(c) && donors[c] !== 1) add(c, -1, -1);
    for (const r of out) {
        const cells = [], wet = [];
        if (r.fromLake >= 0) { cells.push(r.lastWet); wet.push(1); }
        let c = r.start;
        r.spring = r.fromLake < 0 && donors[c] === 0;
        for (let guard = 0; guard < g.n; guard++) {
            cells.push(c); wet.push(0);
            const t = rcv[c];
            if (t < 0) { r.dest = { kind: 'none' }; break; }
            if (outlet(t)) { cells.push(t); wet.push(1); r.dest = { kind: 'sea' }; break; }
            if (lakeOf[t] >= 0) { cells.push(t); wet.push(1); r.dest = { kind: 'lake', id: lakeOf[t] }; break; }
            if (starts.has(t)) { cells.push(t); wet.push(0); r.dest = { kind: 'river', id: starts.get(t) }; break; }
            c = t;
        }
        Object.assign(r, { cells, wet });
    }
    return out;
}

/**
 * A reach's course: its cell centres pulled to the floor of the drawn valley across them, then smoothed. Each pass
 * first moves every point toward the lowest drawn ground within reachM(k) to either side, if that low lies inside the
 * reach (a valley floor; on ground sloping all one way across there is none to find, and the window's edge is not
 * one), then averages it with its neighbours (1-2-3-2-1). The smoothing comes last, so the course leaves as a curve,
 * not as the zigzag of points each pulled on its own. The points held (held[k]: its end in water, the end it shares
 * with the next reach) stay put; a first point not held is only pulled across. Each point stays within clampM(k) of
 * its cell's centre (the average would pull a tight bend across the spur it goes round), and one that came out
 * higher than its centre goes back there.
 * pts: unit directions (changed in place).
 */
export function refineCourse(pts, held, reachM, drawn, R, passes = 3, clampM = reachM) {
    const n = pts.length;
    if (n < 2) return pts;
    const W = [1, 2, 3, 2, 1], orig = pts.map(p => p.slice());
    const clamp = (k, p) => {
        const o = orig[k], dx = p[0] - o[0], dy = p[1] - o[1], dz = p[2] - o[2], m = Math.hypot(dx, dy, dz) * R, c = clampM(k);
        return m <= c ? p : unit([o[0] + dx * c / m, o[1] + dy * c / m, o[2] + dz * c / m]);
    };
    for (let pass = 0; pass < passes; pass++) {
        // toward the valley floor across the course (each point from the same course, as it stood)
        const was = pts.map(p => p.slice());
        for (let k = 0; k + 1 < n; k++) {
            if (held[k]) continue;
            const a0 = was[Math.max(0, k - 1)], p = was[k], t = unit([was[k + 1][0] - a0[0], was[k + 1][1] - a0[1], was[k + 1][2] - a0[2]]);
            const nrm = unit(cross(p, t)), S = 8, a = reachM(k);
            if (!nrm.every(Number.isFinite)) continue;
            let best = 0, bestG = Infinity;
            const gs = [];
            for (let i = -S; i <= S; i++) {
                const o = a * i / S, gv = drawn(unit([p[0] + nrm[0] * o / R, p[1] + nrm[1] * o / R, p[2] + nrm[2] * o / R]));
                gs.push(gv);
                if (gv < bestG) { bestG = gv; best = i; }
            }
            if (best === -S || best === S) continue;   // no floor within reach
            // the parabola through the lowest sample and its neighbours
            let off = a * best / S;
            const l = gs[best + S - 1], c = gs[best + S], r = gs[best + S + 1], den = l - 2 * c + r;
            if (den > 1e-9) off += a / S * 0.5 * (l - r) / den;
            off *= 0.7;
            pts[k] = clamp(k, unit([p[0] + nrm[0] * off / R, p[1] + nrm[1] * off / R, p[2] + nrm[2] * off / R]));
        }
        // then smoothed
        const sm = pts.map(p => p.slice());
        for (let k = 1; k + 1 < n; k++) {
            if (held[k]) continue;
            const s = [0, 0, 0];
            for (let j = -2; j <= 2; j++) {
                const p = pts[Math.min(n - 1, Math.max(0, k + j))], w = W[j + 2];
                s[0] += p[0] * w; s[1] += p[1] * w; s[2] += p[2] * w;
            }
            sm[k] = clamp(k, unit(s));
        }
        for (let k = 1; k + 1 < n; k++) pts[k] = sm[k];
    }
    for (let k = 0; k < n; k++) if (!held[k] && drawn(pts[k]) > drawn(orig[k]) + 0.25) pts[k] = orig[k];
    return pts;
}

/** The river rows (x, y, z, level, half-width, depth, Q, in water) of every reach, levels through the network. */
export function riverRows(g, rs, { Q, drawn, R, cellM, lakes, seaLevel }) {
    // each reach's course; a junction is the downstream reach's first point (pulled across with it), and the reaches
    // that run into it end there
    const rows = rs.map(r => {
        const pts = r.cells.map(c => g.cellDir(c, [0, 0, 0])), last = r.cells.length - 1;
        const held = r.cells.map((c, k) => (r.wet[k] || (k === last && r.dest.kind === 'river') ? 1 : 0));
        // within a cell of its centre: a path drained by the least transversal deviation (flowGraph.mjs receivers) keeps
        // within about a cell of the fall line, so its course straightens inside that; less leaves the cells' corners
        refineCourse(pts, held, k => 0.6 * cellM(r.cells[k]), drawn, R, 3, k => cellM(r.cells[k]));
        return pts;
    });
    rs.forEach((r, i) => {
        if (r.dest.kind !== 'river') return;
        const to = rs[r.dest.id], at = to.fromLake >= 0 ? 1 : 0;
        rows[i][rows[i].length - 1] = rows[r.dest.id][at].slice();
    });
    const out = rs.map((r, i) => r.cells.map((c, k) => {
        const p = rows[i][k], q = Q[r.wet[k] ? r.cells[k ? k - 1 : k + 1] : c];
        return [p[0], p[1], p[2], NaN, halfWidth(q), depthOf(q), q, r.wet[k]];
    }));
    // springs narrow and shallow in (a point added where the taper ends), then every level from the ground under it
    let springs = 0;
    rs.forEach((r, i) => { if (r.spring) { taperSpring(out[i], R); springs++; } });
    rs.forEach((r, i) => out[i].forEach((row, k) => {
        row[3] = !row[7] ? drawn(row) - FREEBOARD * row[5]
            : k === 0 ? lakes[r.fromLake].level : r.dest.kind === 'sea' ? seaLevel : lakes[r.dest.id].level;
    }));
    const levels = networkLevels(rs, out, { lakeLevel: id => lakes[id].level, seaLevel });
    return { rows: out, levels, springs };
}

/**
 * A lake's record as lakes.json holds it: centre, level, and a tangent-plane mask (bits; see MASK_SMALL) of the
 * water on the drawn ground. The water rises from the lake's floor over the drawn ground at the texels until it
 * would run out over a pass to the centre of a cell whose water goes elsewhere, never higher on the grid (filled:
 * the grid's ground with its hollows filled): that pass, PASS_MARGIN_M under, is the lake's level where it is under
 * the flow grid's (whose cells sample the ground too coarsely to see it), and l.level, l.maxDepth follow; the mask
 * is that water and a texel of shore round it (but at a pass, where the ground falls away beyond), so the water's
 * edge is a shore all round. locate(d): the cell holding d; rcv: the cells' receivers.
 */
export function lakeRecord(g, l, { lakeOf, outlet, rcv, filled, drawn, R, cellM, source }) {
    if (!filled) throw new Error('lakeRecord: filled (the grid\'s ground with its hollows filled) is needed');
    const d = [0, 0, 0], sum = [0, 0, 0];
    for (const c of l.cells) { g.cellDir(c, d); sum[0] += d[0]; sum[1] += d[1]; sum[2] += d[2]; }
    const centre = unit(sum), frame = { c: centre, ...tangentBasis(centre) };
    // the cells round the lake, and where a cell's water goes: into this lake or away (to the sea, another lake)
    const nb = new Int32Array(64), ring = new Set(), memo = new Map();
    // reach: the frame's half-width, three of its own cells past every lake cell (a lake by a window has cells of two
    // sizes: its coarse cells need their own margin, or the frame would cut through them); size: the finest cell
    let reach = 0, size = Infinity;
    for (const c of l.cells) {
        const [x, y] = dirToPlane(g.cellDir(c, d), frame, R);
        reach = Math.max(reach, Math.abs(x) + 3 * cellM(c), Math.abs(y) + 3 * cellM(c));
        size = Math.min(size, cellM(c));
        const m = g.neighbours(c, nb);
        for (let q = 0; q < m; q++) if (lakeOf[nb[q]] !== l.id) ring.add(nb[q]);
    }
    const drainsHere = c => {
        const path = [];
        let x = c, here;
        for (;;) {
            if (lakeOf[x] === l.id) { here = true; break; }
            if (!(x >= 0) || lakeOf[x] >= 0 || outlet(x) || rcv[x] < 0 || path.length > g.n) { here = false; break; }
            const known = memo.get(x);
            if (known !== undefined) { here = known; break; }
            path.push(x);
            x = rcv[x];
        }
        for (const p of path) memo.set(p, here);
        return here;
    };
    // the lake's cells by its outlets (beside a ring cell whose water goes away) seed no water: the pass may lie in them
    const byOutlet = new Set();
    for (const c of ring) {
        if (drainsHere(c)) continue;
        const m = g.neighbours(c, nb);
        for (let q = 0; q < m; q++) if (lakeOf[nb[q]] === l.id) byOutlet.add(nb[q]);
    }
    // the mask's texels, the drawn ground and cell of each as the flood reaches it
    const spacing =Math.max(2 * reach / MASK_MAX, Math.min(size / 2, 2 * reach / MASK_SMALL));
    const nx = Math.ceil(2 * reach / spacing), n = nx * nx;
    const h = new Float32Array(n).fill(NaN), cellOf = new Int32Array(n).fill(-2), state = new Uint8Array(n);
    const dirOf = t => planeToDir(-reach + ((t % nx) + 0.5) * spacing, -reach + (Math.floor(t / nx) + 0.5) * spacing, frame, R);
    const look = t => { if (h[t] !== h[t]) { const p = dirOf(t); if (cellOf[t] === -2) cellOf[t] = g.locate(p); h[t] = drawn(p); } };
    // a way out at level v: the texel holding the centre of a cell that drains away, and on the grid never over v on
    // the way (filled: the grid's ground with its hollows filled; the grid's way down starts at the cell's centre);
    // or the mask's edge (the water joins ground past the lake's cells, a hollow the grid had apart: the next round,
    // lowered along the way, joins them and the lake's frame grows to hold it)
    const centreTexel = c => {
        const [x, y] = dirToPlane(g.cellDir(c, d), frame, R);
        return Math.floor((y + reach) / spacing) * nx + Math.floor((x + reach) / spacing);
    };
    const border = t => { const i = t % nx, j = (t - i) / nx; return i === 0 || j === 0 || i === nx - 1 || j === nx - 1; };
    const out = (t, v) => {
        if (border(t)) return true;
        const c = cellOf[t];
        return lakeOf[c] !== l.id && !(filled[c] > v) && !drainsHere(c) && centreTexel(c) === t;
    };
    // the water rises from the lake's floor over the drawn ground until it would run out over a pass: the lowest
    // way, through the texels, to a way out
    const open = heap(), value = new Float32Array(n), parent = new Int32Array(n).fill(-1);
    let lowest = -1;
    for (let t = 0; t < n; t++) {
        const c = (cellOf[t] = g.locate(dirOf(t)));
        if (lakeOf[c] !== l.id) continue;
        look(t);
        if (lowest < 0 || h[t] < h[lowest]) lowest = t;
        if (byOutlet.has(c) || !(h[t] < l.level)) continue;
        value[t] = h[t]; state[t] = 1; open.push(h[t], t);
    }
    if (open.size === 0 && lowest >= 0) { value[lowest] = h[lowest]; state[lowest] = 1; open.push(h[lowest], lowest); }
    const popped = [];
    let pass = Infinity, passAt = -1;
    while (open.size) {
        const t = open.pop(), v = value[t];
        if (v >= l.level) break;
        if (out(t, v)) { pass = v; passAt = t; break; }
        state[t] = 2; popped.push(t);
        const i = t % nx, j = (t - i) / nx;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj, u = jj * nx + ii;
            if ((!di && !dj) || ii < 0 || jj < 0 || ii >= nx || jj >= nx || state[u]) continue;
            look(u);
            value[u] = Math.max(v, h[u]); state[u] = 1; parent[u] = t; open.push(value[u], u);
        }
    }
    // a pass under the flow grid's level (its cells sample the ground too coarsely to see it) is the lake's level
    const level = Math.min(l.level, pass - PASS_MARGIN_M), lowered = l.level - level;
    // the water's way over that pass to the way out: the cells on it (l.passPath) and the pass (l.passTop).
    // flowWater.mjs lowers those cells to the pass, never under it (a cell under it would let the grid cut across to
    // a neighbour past the pass), and solves again: the grid's lake then spills at the pass.
    if (lowered > 0) {
        const cells = new Set();
        for (let t = passAt; t >= 0; t = parent[t]) cells.add(cellOf[t]);
        l.passPath = [...cells];
        l.passTop = pass;
    } else { delete l.passPath; delete l.passTop; }
    // the water: what the flood reached under the level; the mask: the water and a texel of shore round it, so every
    // edge of the lake is a shore at its level (the game smooths the mask's edge, lakeMaskSdf.js)
    const bits = new Uint8Array(Math.ceil(n / 8)), on = t => bits[t >> 3] & (1 << (t & 7)), set = t => { bits[t >> 3] |= 1 << (t & 7); };
    const isWet = new Uint8Array(n);
    let wet = 0, floor = Infinity;
    for (const t of popped) if (value[t] < level) { isWet[t] = 1; set(t); wet++; floor = Math.min(floor, h[t]); }
    // a texel of shore: dry, and no ground under the level the water does not reach beside it (at a pass the ground
    // falls away beyond it: the water ends before the pass, not in a sliver past it)
    const shore = u => {
        const i = u % nx, j = (u - i) / nx;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj, v = jj * nx + ii;
            if (ii < 0 || jj < 0 || ii >= nx || jj >= nx || isWet[v]) continue;
            look(v);
            if (h[v] < level) return false;
        }
        return true;
    };
    for (const t of popped) {
        if (!isWet[t]) continue;
        const i = t % nx, j = (t - i) / nx;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj, u = jj * nx + ii;
            if (ii < 0 || jj < 0 || ii >= nx || jj >= nx || on(u)) continue;
            look(u);
            if (!(h[u] < level) && shore(u)) set(u);
        }
    }
    let texels = 0;
    for (let t = 0; t < n; t++) if (on(t)) texels++;
    l.level = level;
    if (wet) l.maxDepth = level - floor;
    Object.assign(frame, { x0: -reach, y0: -reach, spacing, nx, ny: nx });
    return { source, label: l.id, cells: l.cells.length, areaKm2: l.area / 1e6, drawnKm2: wet * spacing * spacing / 1e6,
        centre, levelM: level, loweredM: +lowered.toFixed(2), maxDepthM: +l.maxDepth.toFixed(2), frame, mask: Buffer.from(bits).toString('base64'), maskTexels: texels,
        ...(l.closed !== undefined ? { closed: l.closed, inflowM3s: +l.inflow.toFixed(3), outflowM3s: +l.outflow.toFixed(3) } : {}) };
}
