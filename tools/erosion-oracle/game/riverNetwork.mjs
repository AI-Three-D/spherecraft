// tools/erosion-oracle/game/riverNetwork.mjs
//
// The exported river network as a whole (exportAtlas.mjs): springs that start as a trickle, one river where window
// grids hand over, water levels non-increasing through every link, and water over the valley floor spreading sideways.
// Rows are the export's river points: x, y, z (unit direction), level (m), half-width (m), depth (m), Q (m^3/s),
// in water (1: in a lake or the sea).

import { planeToDir } from '../../../core/world/hydrology/lakeRefine.js';

export const RIVER_Q_MIN = 0.25;

// A spring: a stream's width grows from SPRING_START of its own over its first SPRING_M metres (or 25 widths), its
// depth as hydraulic geometry has it (width ~ Q^0.5, depth ~ Q^0.35), so it does not start at full width.
export const SPRING_START = 0.12, SPRING_M = 80;
const smooth01 = x => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
export function taperSpring(rows, R) {
    if (rows.length < 2) return;
    const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * R;
    const L = Math.max(SPRING_M, 25 * 2 * rows[0][4]), first = d(rows[0], rows[1]);
    if (first > 1.5 * L) {   // a point where the ramp ends, so a long first segment does not stretch it
        const t = L / first, mid = rows[0].map((v, i) => v + (rows[1][i] - v) * t), l = Math.hypot(mid[0], mid[1], mid[2]);
        mid[0] /= l; mid[1] /= l; mid[2] /= l; mid[7] = 0;
        rows.splice(1, 0, mid);
    }
    for (let k = 0, s = 0; k < rows.length; k++) {
        if (k) s += d(rows[k - 1], rows[k]);
        if (s >= L) break;
        const f = SPRING_START + (1 - SPRING_START) * smooth01(s / L);
        rows[k][4] *= f;
        rows[k][5] *= f ** 0.7;
    }
}

// River rows (x, y, z, level, half-width, depth, Q, in water) of every reach, and back.
export const decodeRows = r => {
    const b = Buffer.from(r.pts, 'base64'), f = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    return Array.from({ length: r.n }, (_, k) => Array.from(f.subarray(k * 8, k * 8 + 8)));
};
export const encodeRows = (r, rows) => { r.pts = Buffer.from(Float32Array.from(rows.flat()).buffer).toString('base64'); r.n = rows.length; };

// Water levels non-increasing through the whole network (upstream first, Kahn): each reach under the lowest end of
// the reaches that run into it and non-increasing along it, never under the water it runs into (a lake, the sea, or
// its downstream reach's).
export function networkLevels(rivers, rows, { lakeLevel, seaLevel }) {
    const floorOf = new Float64Array(rivers.length).fill(NaN);
    const floor = i => {
        if (!Number.isNaN(floorOf[i])) return floorOf[i];
        floorOf[i] = -Infinity;   // a cycle (none expected) ends here
        const d = rivers[i].dest;
        floorOf[i] = d.kind === 'sea' ? seaLevel : d.kind === 'lake' && d.id >= 0 ? lakeLevel(d.id) : d.kind === 'river' ? floor(d.id) : -Infinity;
        return floorOf[i];
    };
    const inflow = new Int32Array(rivers.length), cap = new Float64Array(rivers.length).fill(Infinity);
    rivers.forEach(r => { if (r.dest.kind === 'river') inflow[r.dest.id]++; });
    const order = [];
    rivers.forEach((r, i) => { if (!inflow[i]) order.push(i); });
    let lowered = 0, held = 0, maxDrop = 0;
    for (let k = 0; k < order.length; k++) {
        const i = order[k], f = floor(i);
        let run = cap[i];
        for (const p of rows[i]) {
            const v = Math.max(Math.min(p[3], run), f);
            if (v < p[3] - 1e-4) { lowered++; maxDrop = Math.max(maxDrop, p[3] - v); }
            if (v > run + 1e-4) held++;   // the floor held it above an upstream level
            p[3] = v; run = Math.min(run, v);
        }
        const d = rivers[i].dest;
        if (d.kind === 'river') { cap[d.id] = Math.min(cap[d.id], run); if (--inflow[d.id] === 0) order.push(d.id); }
    }
    return { levelPointsLowered: lowered, levelMaxDropM: +maxDrop.toFixed(2), levelHeldByFloor: held, reachesOrdered: order.length };
}

// Water over the valley floor (owner 2026-12-07: no thin rivers that show as dots; the water may stand higher and
// spread sideways). At every dry point the water stands up to RAISE_M over the drawn ground; it reaches sideways to
// where the ground rises CONTAIN_M over it with the game's containment ring (riverField.js containM 0.25 m, probed
// 1-8 m past the water's edge) above it too, within RAISE_MAX_HW (or 6 of the river's own half-widths). The river's
// line moves to the middle of that water (smoothed, the ends of a reach fixed so junctions and joins stay put) and its
// half-width is the water's. Where the ground does not rise within reach the level comes down to what it holds. With
// raise false only the widths and the containment are measured again (after the ground under the rivers is lowered).
export const RAISE_M = 0.5, CONTAIN_M = 0.3, RAISE_MAX_HW = 30, RING_M = [1, 2, 3, 4, 6, 8], RAISE_STEP_M = 1;
export function spreadRivers(rivers, rows, { drawn, R, raise }) {
    const norm = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
    const at = (p, s, e) => norm([p[0] + s[0] * e / R, p[1] + s[1] * e / R, p[2] + s[2] * e / R]);
    const st = { points: 0, raised: 0, heldDown: 0, widened: 0, meanHwM: 0, meanShiftM: 0, maxShiftM: 0 };
    // the water's edge on one side for a level: the first point the ground rises CONTAIN_M over it with the ring above
    const edge = (p, s, level, maxHw) => {
        for (let e = RAISE_STEP_M; e <= maxHw; e += RAISE_STEP_M) {
            if (drawn(at(p, s, e)) < level + CONTAIN_M) continue;
            if (RING_M.every(d => drawn(at(p, s, e + d)) >= level + 0.25)) return e;
        }
        return null;
    };
    const ringLow = (p, s, e) => Math.min(...RING_M.map(d => drawn(at(p, s, e + d))));
    rivers.forEach((r, i) => {
        const rw = rows[i], n = rw.length, off = new Float64Array(n), hwNew = new Float64Array(n), ok = new Uint8Array(n);
        for (let k = 0; k < n; k++) {
            const p = rw[k];
            if (p[7]) continue;   // in a lake or the sea
            const a = rw[Math.max(0, k - 1)], b = rw[Math.min(n - 1, k + 1)];
            const dir = norm([p[0], p[1], p[2]]), t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            const s = norm([dir[1] * t[2] - dir[2] * t[1], dir[2] * t[0] - dir[0] * t[2], dir[0] * t[1] - dir[1] * t[0]]);
            if (!s.every(Number.isFinite)) continue;
            const maxHw = Math.max(RAISE_MAX_HW, 6 * p[4]), g0 = drawn(dir);
            let level = raise ? Math.max(p[3], g0 + RAISE_M) : p[3];
            let eL = edge(dir, s, level, maxHw), eR = edge(dir, s.map(v => -v), level, maxHw);
            if (eL === null || eR === null) {
                // the ground does not hold it within reach: the level comes down to what the ring at the reach holds
                const hold = Math.min(ringLow(dir, s, maxHw), ringLow(dir, s.map(v => -v), maxHw)) - CONTAIN_M;
                if (hold < level) { level = Math.max(Math.min(level, hold), Math.min(p[3], hold)); st.heldDown++; }
                eL = edge(dir, s, level, maxHw) ?? maxHw; eR = edge(dir, s.map(v => -v), level, maxHw) ?? maxHw;
            }
            st.points++;
            if (level > p[3] + 1e-3) st.raised++;
            p[3] = level;
            off[k] = (eL - eR) / 2; hwNew[k] = (eL + eR) / 2; ok[k] = 1;
            rw[k].side = s;
        }
        // the line's offset smoothed along the reach (5 points), none at the ends, at most half the half-width
        for (let k = 0; k < n; k++) {
            if (!ok[k]) continue;
            let m = 0, c = 0;
            for (let j = Math.max(0, k - 2); j <= Math.min(n - 1, k + 2); j++) if (ok[j]) { m += off[j]; c++; }
            const end = k === 0 || k === n - 1 ? 0 : k === 1 || k === n - 2 ? 0.5 : 1;
            const o = Math.max(-0.5 * hwNew[k], Math.min(0.5 * hwNew[k], (m / c) * end));
            const p = rw[k], q = at([p[0], p[1], p[2]], p.side, o);
            p[0] = q[0]; p[1] = q[1]; p[2] = q[2];
            const hw = Math.max(p[4], hwNew[k] + Math.abs(off[k] - o));   // the water still reaches both edges
            if (hw > p[4] + 1e-3) st.widened++;
            p[4] = hw;
            st.meanHwM += hw; st.meanShiftM += Math.abs(o); st.maxShiftM = Math.max(st.maxShiftM, Math.abs(o));
            delete p.side;
        }
    });
    st.meanHwM = +(st.meanHwM / Math.max(1, st.points)).toFixed(2);
    st.meanShiftM = +(st.meanShiftM / Math.max(1, st.points)).toFixed(2);
    st.maxShiftM = +st.maxShiftM.toFixed(1);
    return st;
}

// Window hand-overs. Each grid draws its rivers where it owns the ground (exportAtlas main: owner), so a river that
// crosses from one grid's ground to another's is two reaches: one that leaves (dest none, or a lake this grid has
// that another grid publishes: goneTo) and one that enters (cutStart, or out of such a lake: goneFrom), each in its
// own grid's valley, up to a few hundred metres apart. Each leaving reach is joined to the entering reach nearest it
// with a like discharge (within HANDOVER_MAX_M, discharges within a factor 3; of another grid, or of the same grid
// through the same lake) by a cubic curve along both rivers' directions. A leaving reach with no such partner runs on
// into the nearest published lake that is not above it; an entering one comes out of the nearest one not below it.
// Then the water levels are made non-increasing through the network again (networkLevels).
export const HANDOVER_MAX_M = 1500, HANDOVER_STEP_M = 10, HANDOVER_Q_RATIO = 3, HANDOVER_RISE_M = 1;
export function stitchHandovers(rivers, R, { lakes, lakeWet, seaLevel }) {
    const rows = rivers.map(decodeRows);
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * R;
    const unit = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
    // a cubic from a (heading along ta) to b (arriving along tb): points strictly between, then b itself
    const curve = (a, ta, b, tb, row) => {
        const L = dist(a, b), n = Math.max(1, Math.ceil(L / HANDOVER_STEP_M)), out = [];
        const tan = t => { const l = Math.hypot(t[0], t[1], t[2]) || 1; return t.map(v => v / l * L / R); };
        const m0 = tan(ta), m1 = tan(tb);
        for (let k = 1; k <= n; k++) {
            const t = k / n, h00 = 2 * t ** 3 - 3 * t ** 2 + 1, h10 = t ** 3 - 2 * t ** 2 + t, h01 = -2 * t ** 3 + 3 * t ** 2, h11 = t ** 3 - t ** 2;
            const p = k === n ? [b[0], b[1], b[2]] : unit([0, 1, 2].map(i => h00 * a[i] + h10 * m0[i] + h01 * b[i] + h11 * m1[i]));
            out.push([...p, ...row(t)]);
        }
        return out;
    };
    const along = (p, q) => [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    const exits = [], entries = [];
    rivers.forEach((r, i) => {
        if (r.dest.kind === 'none' || r.goneTo) exits.push(i);
        if (r.cutStart || r.goneFrom) entries.push(i);
    });
    const pairs = [];
    for (const e of exits) for (const s of entries) {
        if (rivers[s].source === rivers[e].source && !(rivers[e].goneTo && rivers[e].goneTo === rivers[s].goneFrom)) continue;
        const end = rows[e].at(-1), start = rows[s][0], d = dist(end, start);
        const qr = Math.abs(Math.log(Math.max(start[6], RIVER_Q_MIN) / Math.max(end[6], RIVER_Q_MIN)));
        if (d <= HANDOVER_MAX_M && qr <= Math.log(HANDOVER_Q_RATIO)) pairs.push({ e, s, cost: (d + 50) * (1 + qr) });
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const usedE = new Set(), usedS = new Set(), gaps = [];
    for (const { e, s } of pairs) {
        if (usedE.has(e) || usedS.has(s)) continue;
        usedE.add(e); usedS.add(s);
        const E = rows[e], S = rows[s];
        // the leaving reach ran one node past the cut: drop its last points while that brings it nearer the entry
        while (E.length > 2 && dist(E.at(-2), S[0]) < dist(E.at(-1), S[0])) E.pop();
        if (E.at(-1)[7]) E.at(-1)[7] = 0;   // it no longer ends in water
        const a = E.at(-1), b = S[0], level = Math.min(a[3], b[3]);
        gaps.push(dist(a, b));
        const mix = (i, t) => a[i] + (b[i] - a[i]) * t;
        E.push(...curve(a, along(E.at(-2), a), b, along(b, S[1] ?? b), t => [a[3] + (level - a[3]) * t, mix(4, t), mix(5, t), mix(6, t), 0]));
        b[7] = 0;
        rivers[e].dest = { kind: 'river', id: s };
        delete rivers[e].endDry; delete rivers[e].goneTo;
        delete rivers[s].startDry;
    }
    // the published lakes' water as the game draws it (mask cells under the level), for the rest
    const water = new Map();
    const waterOf = id => {
        if (!water.has(id)) {
            const l = lakes[id], f = l.frame, bits = Buffer.from(l.mask, 'base64'), pts = [];
            for (let t = 0; t < f.nx * f.ny; t++) {
                if (!(bits[t >> 3] & (1 << (t & 7)))) continue;
                const d = planeToDir(f.x0 + (t % f.nx + 0.5) * f.spacing, f.y0 + (Math.floor(t / f.nx) + 0.5) * f.spacing, f, R);
                if (lakeWet(id)(d)) pts.push(d);
            }
            water.set(id, pts);
        }
        return water.get(id);
    };
    const nearestLake = (p, ok) => {
        let best = null;
        lakes.forEach((l, id) => {
            if (!ok(l) || dist(p, l.centre) > HANDOVER_MAX_M + 4 * l.frame.spacing * l.frame.nx / 2) return;
            for (const w of waterOf(id)) { const d = dist(p, w); if (d <= HANDOVER_MAX_M && (!best || d < best.d)) best = { id, w, d }; }
        });
        return best;
    };
    let toLake = 0, fromLake = 0;
    for (const e of exits) {
        if (usedE.has(e)) continue;
        const E = rows[e];
        if (E.at(-1)[7]) E.at(-1)[7] = 0;
        const a = E.at(-1), hit = nearestLake(a, l => l.levelM <= a[3] + HANDOVER_RISE_M);
        if (!hit) continue;
        const L = lakes[hit.id].levelM, top = Math.max(a[3], L);   // a lake up to HANDOVER_RISE_M over the end: the water rises to it
        const j = curve(a, along(E.at(-2), a), hit.w, along(a, hit.w), t => [a[3] + (top - a[3]) * t, a[4], a[5], a[6], 0]);
        j.at(-1)[3] = L; j.at(-1)[7] = 1;
        E.push(...j);
        rivers[e].dest = { kind: 'lake', id: hit.id };
        delete rivers[e].endDry; delete rivers[e].goneTo;
        gaps.push(hit.d); toLake++; usedE.add(e);
    }
    for (const s of entries) {
        if (usedS.has(s)) continue;
        const S = rows[s], b = S[0], hit = nearestLake(b, l => l.levelM >= b[3] - HANDOVER_RISE_M);
        if (!hit) continue;
        const L = lakes[hit.id].levelM;
        // out of the lake: from its water to the reach's start, the reach then not above the lake
        const j = curve(hit.w, along(hit.w, b), b, along(b, S[1] ?? b), t => [Math.min(L, b[3] + (L - b[3]) * (1 - t)), b[4], b[5], b[6], 0]);
        const start = [hit.w[0], hit.w[1], hit.w[2], L, b[4], b[5], b[6], 1];
        S.splice(0, 1, start, ...j.slice(0, -1), [b[0], b[1], b[2], Math.min(b[3], L), b[4], b[5], b[6], 0]);
        for (const p of S) p[3] = Math.min(p[3], L);
        rivers[s].fromLake = hit.id;
        delete rivers[s].startDry; delete rivers[s].goneFrom;
        gaps.push(hit.d); fromLake++; usedS.add(s);
    }
    const levels = networkLevels(rivers, rows, { lakeLevel: id => lakes[id].levelM, seaLevel });
    rows.forEach((rw, i) => encodeRows(rivers[i], rw));
    gaps.sort((x, y) => x - y);
    return { exits: exits.length, entries: entries.length, joined: gaps.length - toLake - fromLake, intoLakes: toLake, outOfLakes: fromLake,
        gapMedianM: +(gaps[gaps.length >> 1] ?? 0).toFixed(0), gapMaxM: +(gaps.at(-1) ?? 0).toFixed(0),
        unjoinedExits: exits.filter(e => !usedE.has(e)).length, unjoinedEntries: entries.filter(s => !usedS.has(s)).length, ...levels };
}

// The water level the game will draw (core/world/water/riverField.js riverStations: containment): at stations every
// STATION_M along a reach, at most the lowest ground CONTAIN_PROBE_M beyond either edge minus CONTAIN_M_GAME, notches
// along the river shorter than NOTCH_M ignored, never rising downstream. Rows' levels come down to it (never up), so
// the export's levels are the ones the game keeps, and the ground can be fitted under them (exportAtlas.mjs
// lowerUnderRivers): an export level the banks cannot hold the game lowered to the low bank and carried down the
// river, the water then out of sight under every later stretch of ground at the export's level (v8: 13 % of Q >= 1
// river length more than 5 m under its own ground). Points in a lake or the sea are not capped.
export const STATION_M = 4, CONTAIN_PROBE_M = [1, 2, 3, 4, 6, 8], CONTAIN_M_GAME = 0.25, NOTCH_M = 8;
export function containedLevels(rivers, rows, { drawn, R }) {
    const unit = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
    const st = { points: 0, lowered: 0, maxDropM: 0, meanDropM: 0 };
    const half = Math.max(1, Math.round(NOTCH_M / STATION_M / 2));
    rows.forEach(rw => {
        const n = rw.length;
        if (n < 2) return;
        // stations: [row index of the segment, t], the level, the cap
        const seg = [], lvl = [], cap = [], rowAt = new Int32Array(n);
        for (let k = 0; k + 1 < n; k++) {
            const a = rw[k], c = rw[k + 1], t3 = unit([c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
            const m = Math.max(1, Math.ceil(Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]) * R / STATION_M));
            for (let j = 0; j < m; j++) {
                const t = j / m;
                if (!j) rowAt[k] = lvl.length;
                const d = unit([0, 1, 2].map(i => a[i] + (c[i] - a[i]) * t));
                lvl.push(a[3] + (c[3] - a[3]) * t);
                seg.push(k);
                if ((t < 0.5 ? a : c)[7]) { cap.push(Infinity); continue; }
                const hw = a[4] + (c[4] - a[4]) * t;
                const side = unit([d[1] * t3[2] - d[2] * t3[1], d[2] * t3[0] - d[0] * t3[2], d[0] * t3[1] - d[1] * t3[0]]);
                let lo = Infinity;
                if (side.every(Number.isFinite)) for (const sg of [1, -1]) for (const p of CONTAIN_PROBE_M) {
                    const e = (hw + p) * sg / R;
                    lo = Math.min(lo, drawn(unit([d[0] + side[0] * e, d[1] + side[1] * e, d[2] + side[2] * e])));
                }
                cap.push(lo - CONTAIN_M_GAME);
            }
        }
        rowAt[n - 1] = lvl.length;
        lvl.push(rw[n - 1][3]);
        cap.push(rw[n - 1][7] ? Infinity : cap.at(-1));
        const m = lvl.length;
        let run = Infinity;
        const W = new Float64Array(m);
        for (let i = 0; i < m; i++) {
            let cw = -Infinity;
            for (let j = Math.max(0, i - half); j <= Math.min(m - 1, i + half); j++) cw = Math.max(cw, cap[j]);
            run = Math.min(run, lvl[i], cw);
            W[i] = run;
        }
        for (let k = 0; k < n; k++) {
            const p = rw[k], w = W[rowAt[k]];
            st.points++;
            if (p[7] || !(w < p[3] - 1e-3)) continue;
            const drop = p[3] - w;
            st.lowered++; st.meanDropM += drop; st.maxDropM = Math.max(st.maxDropM, drop);
            p[3] = w;
        }
    });
    st.meanDropM = +(st.meanDropM / Math.max(1, st.lowered)).toFixed(2);
    st.maxDropM = +st.maxDropM.toFixed(2);
    return st;
}
