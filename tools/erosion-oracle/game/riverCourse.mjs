// Where the oracle's rivers run in the game's terrain: from the oracle's cell-to-cell drainage (D8 steps of one
// grid cell, 45-degree corners) to a course on the terrain the game draws (exportAtlas.mjs drawn(d), the shader's
// own interpolation of the oracle's heights).
//
// 1. fitRiverNodes: every river node moves toward the valley floor across its flow, held by a smoothing pull
//    toward its neighbours on the main stem (an active contour); a staircase of grid steps becomes the valley line
//    it stands for. Ends (springs, lake and sea nodes, nodes another grid owns) stay.
// 2. riverCourse: a centripetal Catmull-Rom curve through the fitted nodes of a reach (a main stem keeps its
//    direction through a junction; a tributary joins at its own angle), meanders on it, the water level along it,
//    its ends cut at the drawn shore, then simplified (shape and level) for the game.
//
// Meanders (as the game's regionalRiverCourse.js): a lateral offset of the river's own noise, wavelength
// 22 widths (Leopold: 10-14 channel widths per meander; the noise's main octave), at least 2.5 cells; amplitude
// up to a fifth of it, less on steep ground and in tight bends, and only where the ground beside stays within a
// metre or so of the curve's: a river wanders across a flat floor, not up a valley side.
import { riverNoise } from '../../../core/world/water/riverShapeNoise.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** p moved m metres along the tangent unit vector v. */
const along = (p, v, m, R) => unit([p[0] + v[0] * m / R, p[1] + v[1] * m / R, p[2] + v[2] * m / R]);
/** The unit vector across the flow at p, to the left of the direction t. */
const across = (p, t) => unit(cross(p, t));
const smoothstep = t => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };

/**
 * Valley-floor positions of the river nodes. up(c): the main stem's node above (its largest donor) or -1;
 * down(c): the node below or -1; fixed(c): it stays; origin(c): its cell centre.
 * @returns {(c: number) => number[]} position (unit direction) of a node
 */
export function fitRiverNodes({ nodes, up, down, fixed, origin, drawn, R, spacing, iterations = 40 }) {
    const P = new Map();
    const pos = c => P.get(c) ?? origin(c);
    const movable = nodes.filter(c => !fixed(c) && up(c) >= 0 && down(c) >= 0);
    const cap = 0.4 * spacing;
    for (let it = 0; it < iterations; it++) {
        const probe = spacing * (0.35 - 0.2 * it / iterations);
        const next = new Array(movable.length);
        for (let m = 0; m < movable.length; m++) {
            const c = movable[m], p = pos(c), a = pos(up(c)), b = pos(down(c));
            const n = across(p, unit(sub(b, a)));
            // the lowest ground across the flow (a slight preference for staying on a flat floor)
            let best = drawn(p), off = 0;
            for (let i = 1; i <= 4; i++) for (const s of [-1, 1]) {
                const o = s * probe * i / 4, h = drawn(along(p, n, o, R)) + 0.004 * Math.abs(o);
                if (h < best) { best = h; off = o; }
            }
            const mid = unit([a[0] + b[0], a[1] + b[1], a[2] + b[2]]);
            let q = along(unit([p[0] + 0.3 * (mid[0] - p[0]), p[1] + 0.3 * (mid[1] - p[1]), p[2] + 0.3 * (mid[2] - p[2])]), n, 0.5 * off, R);
            const o0 = origin(c), d = dist(q, o0) * R;
            if (d > cap) q = unit(o0.map((v, i) => v + (q[i] - v) * cap / d));
            next[m] = q;
        }
        for (let m = 0; m < movable.length; m++) P.set(movable[m], next[m]);
    }
    return pos;
}

// centripetal Catmull-Rom (Barry-Goldman) between p1 and p2 at t in [0, 1]
function catmullRom(p0, p1, p2, p3, t) {
    const k = (a, b) => Math.max(Math.sqrt(dist(a, b)), 1e-6);
    const t1 = k(p0, p1), t2 = t1 + k(p1, p2), t3 = t2 + k(p2, p3), x = t1 + t * (t2 - t1);
    const mix = (a, b, ta, tb) => a.map((v, i) => (v * (tb - x) + b[i] * (x - ta)) / (tb - ta));
    const a1 = mix(p0, p1, 0, t1), a2 = mix(p1, p2, t1, t2), a3 = mix(p2, p3, t2, t3);
    return unit(mix(mix(a1, a2, 0, t2), mix(a2, a3, t1, t3), t1, t2));
}

/** Indices kept by Douglas-Peucker on err(i, j, k) > 1 (k between i and j); segments no longer than maxLen. */
function simplify(n, err, len, maxLen, keep = new Set()) {
    const out = new Uint8Array(n);
    out[0] = out[n - 1] = 1;
    for (const k of keep) out[k] = 1;
    const stack = [];
    for (let i = 0, last = 0; i < n; i++) if (out[i] && i > last) { stack.push([last, i]); last = i; }
    while (stack.length) {
        const [i, j] = stack.pop();
        if (j - i < 2) continue;
        let worst = 0, at = -1;
        for (let k = i + 1; k < j; k++) { const e = err(i, j, k); if (e > worst) { worst = e; at = k; } }
        if (worst <= 1 && len(i, j) <= maxLen) continue;
        if (worst <= 1) at = (i + j) >> 1;
        out[at] = 1;
        stack.push([i, at], [at, j]);
    }
    const idx = [];
    for (let i = 0; i < n; i++) if (out[i]) idx.push(i);
    return idx;
}

/**
 * One reach's course. ctrl: the fitted node positions (upstream first); before/after: the main stem's node
 * beyond either end (null: none, the end's own direction continues); q: Q per node; cap: the water level at the
 * first node (its network level), floor: the level at the last; startWater/endWater: the level of the lake or sea
 * the reach starts in or ends in (null: none); startIn/endIn(d): d lies in that water as the game draws it (a lake:
 * inside its mask and under its level; default: under the level). seed: the reach's noise.
 * @returns {{ rows: number[][], sea: boolean, startDry: boolean, endDry: boolean } | null}  rows: [x, y, z, level,
 *   halfWidth, depth, Q, inWater]; sea: it now ends in the sea the game draws; startDry / endDry: the lake or sea at
 *   that end is not drawn within 3 cells of it, the river ends on land; null: the whole reach lies under the sea.
 */
export function riverCourse({ ctrl, before, after, q, cap, floor, startWater = null, endWater = null, startIn = null,
    endIn = null, drawn, R, spacing, seed, seaLevel, freeboard, shoreReach }) {
    const m = ctrl.length - 1;
    const hwOf = Q => 1.75 * Q ** 0.5, depthOf = Q => 0.30 * Q ** 0.35;
    const qMid = q.slice().sort((a, b) => a - b)[q.length >> 1];
    const lambdaOf = hw => Math.max(22 * hw, 2.5 * spacing);
    const step = Math.min(Math.max(Math.min(spacing / 8, lambdaOf(hwOf(qMid)) / 12), 2), 25);
    // 1. the curve through the nodes, densely, then by arc length every `step` metres (u: node parameter)
    const reflect = (a, b) => unit([2 * a[0] - b[0], 2 * a[1] - b[1], 2 * a[2] - b[2]]);
    const dense = [], du = [];
    for (let i = 0; i < m; i++) {
        const p0 = i > 0 ? ctrl[i - 1] : (before ?? reflect(ctrl[0], ctrl[1]));
        const p3 = i + 2 <= m ? ctrl[i + 2] : (after ?? reflect(ctrl[m], ctrl[m - 1]));
        const parts = Math.max(4, Math.ceil(dist(ctrl[i], ctrl[i + 1]) * R / step) * 2);
        for (let k = 0; k < parts; k++) { dense.push(k ? catmullRom(p0, ctrl[i], ctrl[i + 1], p3, k / parts) : ctrl[i]); du.push(i + k / parts); }
    }
    dense.push(ctrl[m]); du.push(m);
    const arc = [0];
    for (let k = 1; k < dense.length; k++) arc.push(arc[k - 1] + dist(dense[k - 1], dense[k]) * R);
    const length = arc.at(-1), count = Math.max(2, Math.ceil(length / step) + 1);
    const base = [], u = [], s = [];
    for (let k = 0, j = 0; k < count; k++) {
        const at = k === count - 1 ? length : k * length / (count - 1);
        while (j < dense.length - 2 && arc[j + 1] < at) j++;
        const t = arc[j + 1] > arc[j] ? Math.min(1, (at - arc[j]) / (arc[j + 1] - arc[j])) : 0;
        base.push(unit(dense[j].map((v, i) => v + (dense[j + 1][i] - v) * t)));
        u.push(du[j] + (du[j + 1] - du[j]) * t);
        s.push(at);
    }
    const n = base.length;
    const Qat = k => { const i = Math.min(Math.floor(u[k]), m - 1), t = u[k] - i; return q[i] + (q[i + 1] - q[i]) * t; };
    const Q = Array.from({ length: n }, (_, k) => Qat(k));
    const tangent = (pts, k) => unit(sub(pts[Math.min(n - 1, k + 1)], pts[Math.max(0, k - 1)]));
    // 2. meanders
    const ground = base.map(p => drawn(p));
    const w = Math.max(1, Math.round(spacing / step));
    const offsets = new Float64Array(n);
    let phase = 0;
    for (let k = 1; k + 1 < n; k++) {
        const hw = hwOf(Q[k]), lambda = lambdaOf(hw);
        phase += (s[k] - s[k - 1]) * 340 / lambda;   // value noise of lattice lambda/2: bends lambda apart
        const a = Math.max(0, k - w), b = Math.min(n - 1, k + w);
        const slope = Math.max(0, (ground[a] - ground[b]) / Math.max(1, s[b] - s[a]));
        const t0 = tangent(base, Math.max(1, k - w)), t1 = tangent(base, Math.min(n - 2, k + w));
        const turn = Math.acos(Math.min(1, Math.max(-1, t0[0] * t1[0] + t0[1] * t1[1] + t0[2] * t1[2])));
        const radius = turn > 1e-6 ? (s[b] - s[a]) / turn : Infinity;
        const A = Math.min(lambda / 5, Math.max(0.3 * spacing, 8 * hw), 0.5 * radius) / (1 + 40 * Math.max(0, slope - 0.005));
        const env = smoothstep(s[k] / lambda) * smoothstep((length - s[k]) / lambda);
        if (!(A * env > 0.5)) continue;
        const want = A * env * riverNoise(phase, seed, 'wobble').v, nk = across(base[k], tangent(base, k));
        const maxRise = Math.max(1, 1.5 * depthOf(Q[k]));
        let best = Infinity;
        for (const f of [1, 0.75, 0.5, 0.25, 0, -0.25, -0.5, -0.75, -1]) {
            const o = A * env * f, rise = f ? Math.max(0, drawn(along(base[k], nk, o, R)) - ground[k]) : 0;
            if (rise > maxRise) continue;
            const score = ((o - want) / (A * env)) ** 2 + 2 * (rise / maxRise) ** 2;
            if (score < best) { best = score; offsets[k] = o; }
        }
    }
    for (let p = 0; p < 4; p++) {
        const o = offsets.slice();
        for (let k = 1; k + 1 < n; k++) offsets[k] = 0.25 * o[k - 1] + 0.5 * o[k] + 0.25 * o[k + 1];
    }
    let pts = base.map((p, k) => (offsets[k] ? along(p, across(p, tangent(base, k)), offsets[k], R) : p));
    // a fold (the course turning back on itself): half the meanders, then none
    for (let tries = 0; tries < 2; tries++) {
        let fold = false;
        for (let k = 1; k + 1 < n && !fold; k++) {
            const a = tangent(base, k), b = tangent(pts, k);
            fold = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] < 0.25;
        }
        if (!fold) break;
        const f = tries === 0 ? 0.5 : 0;
        pts = base.map((p, k) => (offsets[k] * f ? along(p, across(p, tangent(base, k)), offsets[k] * f, R) : p));
    }
    // 3. its ends in the water the game draws. The game's terrain is a smoothing spline of the oracle's: at the
    // oracle's first sea cell, or in a small lake, it can still be above the water. An end that is not under its
    // water goes on down the drawn ground (up to 3 cells) until it is; one that does not get there ends dry
    // (startDry / endDry: the game makes no mouth there, and the water does not drop to the lake's level). A course
    // that reaches the drawn sea ends there.
    let g = pts.map(p => drawn(p));
    if (g[0] < seaLevel && startWater === null) return null;
    let sea = false, startDry = false, endDry = false;
    const drowned = g.findIndex((h, k) => k > 0 && h < seaLevel);
    if (drowned > 0 && (endWater === null || drowned < n - 1 || endWater > seaLevel)) {
        pts = pts.slice(0, drowned + 1); g = g.slice(0, drowned + 1); Q.length = drowned + 1;
        sea = true; endWater = seaLevel; endIn = null;
    }
    if (startWater !== null && !startIn) { const w = startWater; startIn = d => drawn(d) <= w; }
    if (endWater !== null && !endIn) { const w = endWater; endIn = d => drawn(d) <= w; }
    // to the water: down the drawn ground, or else straight to the nearest of it within 3 cells if the ground on
    // the way rises no more than a metre above the end's (the channel is carved through it)
    const stepM = Math.min(Math.max(spacing / 8, 4), 25);
    const downhill = (from, dir, inWater) => {
        const path = [];
        let p = from, h = drawn(p);
        for (let m = 0; m < 3 * spacing; m += stepM) {
            const side = across(p, dir);
            let best = null;
            for (const deg of [0, -30, 30, -60, 60, -90, 90]) {
                const t = deg * Math.PI / 180, c = Math.cos(t), sn = Math.sin(t);
                const v = unit([dir[0] * c + side[0] * sn, dir[1] * c + side[1] * sn, dir[2] * c + side[2] * sn]);
                const q = along(p, v, stepM, R), hq = drawn(q);
                if (!best || hq < best.h) best = { q, h: hq, v };
            }
            if (!(best.h < h)) break;                 // a hollow above the water
            p = best.q; h = best.h; dir = best.v;
            path.push(p);
            if (inWater(p)) return path;
        }
        const h0 = drawn(from), north = across(from, dir), east = across(from, north);
        let target = null;
        for (let r = stepM; r <= 3 * spacing && !target; r += stepM) for (let a = 0; a < 32; a++) {
            const t = a * Math.PI / 16, v = unit([east[0] * Math.cos(t) + north[0] * Math.sin(t), east[1] * Math.cos(t) + north[1] * Math.sin(t),
                east[2] * Math.cos(t) + north[2] * Math.sin(t)]), q = along(from, v, r, R);
            if (inWater(q)) { target = { q, r }; break; }
        }
        if (!target) return null;
        const line = [];
        for (let k = 1, m = Math.ceil(target.r / stepM); k <= m; k++) {
            const q = unit(from.map((v, i) => v + (target.q[i] - v) * k / m));
            if (drawn(q) > h0 + 1) return null;
            line.push(q);
            if (inWater(q)) return line;
        }
        return line;
    };
    if (endWater !== null && !endIn(pts.at(-1))) {
        const run = pts.length >= 2 ? downhill(pts.at(-1), unit(sub(pts.at(-1), pts.at(-2))), endIn) : null;
        if (run) for (const p of run) { pts.push(p); g.push(drawn(p)); Q.push(Q.at(-1)); }
        else { endDry = true; endWater = null; }
    }
    if (startWater !== null && !startIn(pts[0])) {
        const run = pts.length >= 2 ? downhill(pts[0], unit(sub(pts[0], pts[1])), startIn) : null;
        if (run) {
            run.reverse();
            pts = [...run, ...pts]; g = [...run.map(p => drawn(p)), ...g]; Q.unshift(...run.map(() => Q[0]));
        } else { startDry = true; startWater = null; }
    }
    let end = pts.length - 1;
    const shore = (a, b, inWater) => {           // the crossing between dry a and wet b
        let lo = 0, hi = 1;
        for (let k = 0; k < 14; k++) { const t = 0.5 * (lo + hi); if (!inWater(unit(a.map((v, i) => v + (b[i] - v) * t)))) lo = t; else hi = t; }
        return unit(a.map((v, i) => v + (b[i] - v) * hi));
    };
    let first = 0, head = null, tail = null;
    if (startWater !== null) {
        while (first < end - 1 && startIn(pts[first])) first++;
        if (first > 0) {
            const c = shore(pts[first], pts[first - 1], startIn);
            head = [along(c, unit(sub(pts[first - 1], pts[first])), shoreReach * hwOf(Q[first]), R), c];
        } else head = [null, pts[0]];
    }
    if (endWater !== null) {
        let e = end;
        while (e > first + 1 && endIn(pts[e])) e--;
        if (e < end) {
            const c = shore(pts[e], pts[e + 1], endIn);
            tail = [c, along(c, unit(sub(pts[e + 1], pts[e])), shoreReach * hwOf(Q[e]), R)];
            end = e;
        } else tail = [pts[end], null];
    }
    // 4. rows: the water level FREEBOARD depths under the ground, non-increasing, between the ends' levels
    const rows = [];
    const row = (p, k, level, wet) => [p[0], p[1], p[2], level, hwOf(Q[k]), depthOf(Q[k]), Q[k], wet ? 1 : 0];
    // an end on land has no water to stay above: the falling ground alone; never above where the water starts
    const top = startWater ?? cap, bottom = Math.min(endDry ? -Infinity : endWater ?? floor, top);
    if (head) {
        if (head[0]) rows.push(row(head[0], first, startWater, true));
        rows.push(row(head[1], first, startWater, !head[0]));
    }
    let L = top;
    for (let k = head ? first + (head[0] ? 0 : 1) : 0; k <= end - (tail && !tail[1] ? 1 : 0); k++) {
        L = Math.min(L, g[k] - freeboard * depthOf(Q[k]));
        rows.push(row(pts[k], k, Math.max(L, bottom), false));
    }
    if (tail) {
        rows.push(row(tail[0], end, endWater, !tail[1]));
        if (tail[1]) rows.push(row(tail[1], end, endWater, true));
    }
    if (rows.length < 2) return null;
    // 5. simplified: within 0.3 half-widths (0.6 m at least) of the curve; the straight level between two points not
    // above the level here by more than 0.2 m or a tenth of the depth (lower water only carves a little deeper);
    // no longer than 4 cells or 160 m; the shore points stay
    const P = rows.map(r => [r[0], r[1], r[2]]);
    const cum = [0];
    for (let k = 1; k < rows.length; k++) cum.push(cum[k - 1] + dist(P[k - 1], P[k]) * R);
    const err = (i, j, k) => {
        const a = P[i], b = P[j], ab = sub(b, a), l2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
        const ap = sub(P[k], a), t = l2 > 0 ? Math.min(1, Math.max(0, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / l2)) : 0;
        const off = dist(P[k], a.map((v, x) => v + ab[x] * t)) * R;
        const f = cum[j] > cum[i] ? (cum[k] - cum[i]) / (cum[j] - cum[i]) : 0;
        const lv = Math.max(0, rows[i][3] + (rows[j][3] - rows[i][3]) * f - rows[k][3]);
        return Math.max(off / Math.max(0.6, 0.3 * rows[k][4]), lv / Math.max(0.2, 0.1 * rows[k][5]));
    };
    const keep = new Set([1, rows.length - 2].filter(k => k > 0 && k < rows.length - 1 && (rows[k][7] !== rows[k === 1 ? 0 : k + 1][7])));
    const idx = simplify(rows.length, err, (i, j) => cum[j] - cum[i], Math.min(160, 4 * spacing), keep);
    return { rows: idx.map(k => rows[k]), sea, startDry, endDry };
}
