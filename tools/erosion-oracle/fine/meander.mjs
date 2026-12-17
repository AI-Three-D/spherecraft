// Meanders of a river reach on gentle ground: the solver's path is the ground's lowest line through 25 m cells, which
// on a valley floor or a plain is a straight run with 45-degree kinks; a river there winds. The reach's centreline is
// regrown by centreline migration (migrate below: Howard & Knutson's bend-growth model with cutoffs, over banks of
// varying erodibility, from a lead-in upstream), which gives the skewed bends of uneven size and spacing rivers have.
// How freely it meanders falls with the ground's slope (straight on steep ground, where a stream is step-pool or
// cascade) and with the channel's width (none under ~1.2 m: the game's river field has 2 m texels); its swing is held
// within the valley floor: the ground beside the valley line no higher than the water's level plus BANK_M, and no
// other standing water (a pond beside the river stays beside it).
// The reach's two ends stay where they were (the swing fades in and out over a wavelength), so every junction, lake
// and sea mouth it connects to is unchanged. Deterministic per seed; the planet's radius does not enter.
import { tangentBasis, planeToDir, dirToPlane } from '../../../core/world/hydrology/lakeRefine.js';

export const MEANDER = Object.freeze({
    wavelengthPerWidth: 11,     // meander wavelength over bankfull width (Leopold & Wolman: 10-14)
    wMax: 1.0,                  // rad: largest angle to the valley line (sinuosity ~1.3; 1.35 drew loops near closing
                                // on themselves, a sine wave from above: owner 2026-12-16)
    slope: [0.006, 0.06],       // ground slope over which meanders give way, all .. none
    width: [1.2, 3.5],          // channel width (m) over which they come in, none .. all (the river field: 2 m texels)
    bankM: 2,                   // ground up to this above the water is floodplain the channel can swing across
    sinuosity: 0.9,             // channel length over valley length, at most 1 + this (free meanders on a plain: ~1.5-2)
    omega: -1, gamma: 2.5,      // Howard & Knutson's local and upstream curvature weights
    alphaPerWidth: 0.4,         // decay of the upstream curvature's weight, per channel width
    maxSteps: 8000,
    neckWidths: 2.5,            // a bend is cut off when its neck closes to this many widths (channels with their banks)
});

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const hash = (i, s) => { let h = (Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(s | 0, 0x165667b1)) >>> 0; h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0; h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967296 * 2 - 1; };
const vnoise = (x, s) => { const i = Math.floor(x), f = x - i, t = f * f * (3 - 2 * f); return hash(i, s) * (1 - t) + hash(i + 1, s) * t; };

/**
 * pts: flat array, stride 8 (x, y, z unit direction, levelM, halfWidthM, depthM, Qm3s, inWater).
 * groundAt(dir) -> metres; waterAt(dir) -> true on other standing water (a lake the swing must not cross). Returns a new flat array (or pts unchanged where the reach does not meander).
 */
export function meanderReach(pts, { R, cellM, groundAt, waterAt = null, seed, P = MEANDER }) {
    const m = pts.length / 8;
    if (m < 4) return pts;
    const at = (k, f) => pts[k * 8 + f];
    let maxW = 0;
    for (let k = 0; k < m; k++) maxW = Math.max(maxW, 2 * at(k, 4));
    if (smooth(P.width[0], P.width[1], maxW) <= 0) return pts;
    const sum = [0, 0, 0];
    for (let k = 0; k < m; k++) for (let i = 0; i < 3; i++) sum[i] += at(k, i);
    const l = Math.hypot(...sum), c = sum.map(v => v / l), frame = { c, ...tangentBasis(c) };
    // the valley line: the path smoothed (ends kept), its arc length
    let B = [];
    for (let k = 0; k < m; k++) B.push(dirToPlane([at(k, 0), at(k, 1), at(k, 2)], frame, R));
    for (let pass = 0; pass < 6; pass++) B = B.map((p, k) => k === 0 || k === m - 1 ? p : [(B[k - 1][0] + 2 * p[0] + B[k + 1][0]) / 4, (B[k - 1][1] + 2 * p[1] + B[k + 1][1]) / 4]);
    const U = [0];
    for (let k = 1; k < m; k++) U.push(U[k - 1] + Math.hypot(B[k][0] - B[k - 1][0], B[k][1] - B[k - 1][1]));
    const L = U[m - 1];
    if (L < 3 * cellM) return pts;
    const tan = k => { const a = B[Math.max(0, k - 1)], b = B[Math.min(m - 1, k + 1)], d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / d, (b[1] - a[1]) / d]; };
    const g = B.map(p => groundAt(planeToDir(p[0], p[1], frame, R)));
    // per valley point: slope, wavelength, amplitude, room each side
    const wv = [], lam = [], roomL = [], roomR = [];
    for (let k = 0; k < m; k++) {
        const a = Math.max(0, k - 3), b = Math.min(m - 1, k + 3);
        const slope = Math.abs(g[a] - g[b]) / Math.max(cellM, U[b] - U[a]);
        const width = 2 * at(k, 4);
        // a train of bends is irregular: wavelength by +-50 % from bend to bend (over ~1.5), the swing from nearly
        // straight runs to tight bends over ~2 (noise scales from the reach's widest channel, so they are the same all
        // along it). At +-35 % over ~3 bends and ~4, rivers drawn at one width (RIVER_HW_MIN) wound as a regular
        // snake seen from above.
        const l0 = P.wavelengthPerWidth * maxW;
        lam.push(Math.max(4 * width, P.wavelengthPerWidth * width * (1 + 0.5 * vnoise(U[k] / (1.5 * l0), seed + 11))));
        const swing = Math.min(1, Math.max(0.1, 0.5 + 0.55 * vnoise(U[k] / (2 * l0), seed + 23) + 0.3 * vnoise(U[k] / (0.7 * l0), seed + 29)));
        wv.push(P.wMax * swing * (1 - smooth(P.slope[0], P.slope[1], slope)) * smooth(P.width[0], P.width[1], width));
        const t = tan(k), nrm = [-t[1], t[0]], top = at(k, 3) + P.bankM, hw = at(k, 4);
        for (const [side, out] of [[1, roomL], [-1, roomR]]) {
            let d = 0;
            const step = cellM / 3, far = 1.5 * lam[k];
            while (d + step <= far) {
                const x = B[k][0] + side * (d + step) * nrm[0], y = B[k][1] + side * (d + step) * nrm[1];
                const dd = planeToDir(x, y, frame, R);
                if (groundAt(dd) > top || (waterAt && waterAt(dd))) break;
                d += step;
            }
            out.push(Math.max(0, d - hw));
        }
    }
    if (Math.max(...wv) < 0.05) return pts;
    // room: the narrowest within a quarter wavelength, then eased
    const ease = (a) => {
        const lo = a.map((_, k) => { let v = a[k]; for (let j = 0; j < m; j++) if (Math.abs(U[j] - U[k]) <= lam[k] / 4) v = Math.min(v, a[j]); return v; });
        return lo.map((_, k) => { let s = 0, w = 0; for (let j = Math.max(0, k - 2); j <= Math.min(m - 1, k + 2); j++) { s += lo[j]; w++; } return s / w; });
    };
    const rL = ease(roomL), rR = ease(roomR);
    const interp = (arr, x) => {
        let k = 0;
        while (k < m - 2 && U[k + 1] < x) k++;
        const f = Math.min(1, Math.max(0, (x - U[k]) / Math.max(1e-6, U[k + 1] - U[k])));
        return arr[k] * (1 - f) + arr[k + 1] * f;
    };
    // the curve along the valley line: x (valley arc), y (across), grown by centreline migration (Howard & Knutson
    // 1984, Ikeda, Parker & Sawai 1981): each point moves across the flow by the bend's own curvature (Omega) and the
    // upstream curvature carried down with decay alpha (Gamma), from a near-straight line with small random kinks; loops
    // that come within a width of themselves are cut off. The bends this grows skew downstream, differ in size and come
    // in irregular trains, as rivers do; a sine-generated curve (Kinoshita), however its noise was varied, wound as a
    // regular snake seen from above (owner 2026-12-16, twice).
    const curve = migrate(L, x => interp(lam, x) / P.wavelengthPerWidth, x => interp(wv, x) / P.wMax, seed, P,
        (x, y) => (y >= 0 ? interp(rL, Math.max(0, x)) : interp(rR, Math.max(0, x))));
    const x = curve[curve.length - 1][0];
    // the swing fades in and out over a wavelength at the ends, and stays in the room each side (soft: tanh; the
    // migration already holds it there)
    const sx = L / x;
    const out = [];
    let lastLevel = Infinity;
    const emit = (vx, vy) => {
        const env = smooth(0, interp(lam, vx), vx) * smooth(0, interp(lam, vx), L - vx);
        let yy = vy * env;
        const room = yy >= 0 ? interp(rL, vx) : interp(rR, vx);
        yy = room > 0.01 ? Math.sign(yy) * room * Math.tanh(Math.abs(yy) / room) : 0;
        // the valley point and normal at vx
        let k = 0;
        while (k < m - 2 && U[k + 1] < vx) k++;
        const f = Math.min(1, Math.max(0, (vx - U[k]) / Math.max(1e-6, U[k + 1] - U[k])));
        const bx = B[k][0] * (1 - f) + B[k + 1][0] * f, by = B[k][1] * (1 - f) + B[k + 1][1] * f;
        const t0 = tan(k), t1 = tan(k + 1), tx = t0[0] * (1 - f) + t1[0] * f, ty = t0[1] * (1 - f) + t1[1] * f, tl = Math.hypot(tx, ty) || 1;
        const d = planeToDir(bx - ty / tl * yy, by + tx / tl * yy, frame, R);
        const lev = Math.min(lastLevel, at(k, 3) * (1 - f) + at(k + 1, 3) * f);
        lastLevel = lev;
        const pick = f < 0.5 ? k : k + 1;
        out.push(d[0], d[1], d[2], lev, at(k, 4) * (1 - f) + at(k + 1, 4) * f, at(k, 5) * (1 - f) + at(k + 1, 5) * f, at(k, 6) * (1 - f) + at(k + 1, 6) * f, at(pick, 7));
    };
    // resample along the curve: an eighth of a wavelength apart, 3 m at least (the river field's 2 m texels), a cell
    // at most
    let acc = Infinity, px = 0, py = 0;
    for (let i = 0; i < curve.length; i++) {
        const cx = Math.min(L, Math.max(0, curve[i][0] * sx)), cy = curve[i][1];
        acc += Math.hypot(cx - px, cy - py); px = cx; py = cy;
        const ds = Math.min(cellM, Math.max(3, interp(lam, cx) / P.wavelengthPerWidth / 2));
        if (i === 0 || acc >= ds) { emit(Math.min(cx, L), cy); acc = 0; }
    }
    // the ends exactly as they were
    out.splice(0, 8, ...pts.slice(0, 8));
    const tail = out.length - 8;
    if (Math.hypot(out[tail] - at(m - 1, 0), out[tail + 1] - at(m - 1, 1), out[tail + 2] - at(m - 1, 2)) * R > 0.5) out.push(...pts.slice((m - 1) * 8, m * 8));
    else out.splice(tail, 8, ...pts.slice((m - 1) * 8, m * 8));
    return out;
}

// Centreline migration over a valley line of length L (x along, y across, both metres): width(x) the channel's width
// there, grow(x) in [0, 1] how freely it meanders there (slope and width gating). Returns [[x, y], ...] from x = 0 to
// x = L with both ends on the line. Deterministic per seed.
export function migrate(L, width, grow, seed, P = MEANDER, room = null) {
    let rnd = (seed >>> 0) || 1;
    const rand = () => { rnd = (Math.imul(rnd ^ (rnd >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return rnd / 4294967296 - 0.5; };
    const w0 = Math.max(1, width(L / 2)), ds0 = Math.max(2, w0 / 2);
    // a lead-in upstream of the reach: disturbances travel downstream as bends grow, so a line started straight stays
    // straight over its upstream part; the reach is cut from a belt that was already meandering where it begins
    const lead = Math.min(1.5 * L, 400 * w0), x0 = -lead;
    let pts = [];
    for (let x = x0; x <= L + 1e-6; x += ds0) pts.push([Math.min(x, L), 0]);
    if (pts[pts.length - 1][0] < L) pts.push([L, 0]);
    // the banks' erodibility, fixed to the ground (value noise over ~3 bends): where it is high bends grow fast and wide,
    // where low they stall; a uniform belt grows one wavelength everywhere, a regular train
    const lam0 = P.wavelengthPerWidth * w0, ek = 1 / (3 * lam0);
    const vn2 = (x, y) => { const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
        const h = (a, b) => hash(a * 7919 + b * 104729, seed + 41);
        return (h(i, j) * (1 - u) + h(i + 1, j) * u) * (1 - v) + (h(i, j + 1) * (1 - u) + h(i + 1, j + 1) * u) * v; };
    const erod = (x, y) => Math.exp(0.6 * (vn2(x * ek, y * ek) + 0.5 * vn2(x * ek * 2.3, y * ek * 2.3)));
    for (let i = 1; i < pts.length - 1; i++) pts[i][1] = 0.02 * w0 * rand();
    const growAt = x => grow(Math.max(0, x));
    const gmax = Math.max(1e-6, ...pts.map(p => growAt(p[0])));
    const target = 1 + P.sinuosity * gmax;
    const reachLength = a => { let s = 0; for (let i = 1; i < a.length; i++) if (a[i][0] >= 0 && a[i - 1][0] >= 0) s += Math.hypot(a[i][0] - a[i - 1][0], a[i][1] - a[i - 1][1]); return s; };
    const resample = a => {
        const out = [a[0]];
        let carry = 0;
        for (let i = 1; i < a.length; i++) {
            const [x0, y0] = a[i - 1], [x1, y1] = a[i], d = Math.hypot(x1 - x0, y1 - y0);
            const ds = Math.max(2, width(Math.max(0, x0)) / 2);
            let t = ds - carry;
            while (t < d) { out.push([x0 + (x1 - x0) * t / d, y0 + (y1 - y0) * t / d]); t += ds; }
            carry = d - (t - ds);
        }
        const last = a[a.length - 1], pl = out[out.length - 1];
        if (Math.hypot(last[0] - pl[0], last[1] - pl[1]) < 0.3 * Math.max(2, width(L) / 2)) out[out.length - 1] = last; else out.push(last);
        return out;
    };
    const lengthOf = a => { let s = 0; for (let i = 1; i < a.length; i++) s += Math.hypot(a[i][0] - a[i - 1][0], a[i][1] - a[i - 1][1]); return s; };
    for (let step = 0; step < P.maxSteps; step++) {
        const n = pts.length;
        if (n < 5 || reachLength(pts) >= target * L) break;
        // tangents, normals, signed curvature (1/m) and arc length
        const s = [0], C = new Float64Array(n), nx = new Float64Array(n), ny = new Float64Array(n);
        for (let i = 1; i < n; i++) s.push(s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
        for (let i = 0; i < n; i++) {
            const a = pts[Math.max(0, i - 1)], b = pts[i], c = pts[Math.min(n - 1, i + 1)];
            const tx = c[0] - a[0], ty = c[1] - a[1], tl = Math.hypot(tx, ty) || 1;
            nx[i] = -ty / tl; ny[i] = tx / tl;
            if (i > 0 && i < n - 1) {
                const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
                const cr = ux * vy - uy * vx, lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
                C[i] = 2 * cr / Math.max(1e-9, lu * lv * (lu + lv));
            }
        }
        // migration rate: Omega C W + Gamma (upstream C W, weighted exp(-alpha xi)) / (its weights), times grow
        const R = new Float64Array(n);
        let rmax = 0;
        // the upstream sums by a running exponential filter (the weight of point j at i: exp(-alpha (s_i - s_j)) ds_j)
        let sw = 0, sc = 0;
        for (let i = 1; i < n - 1; i++) {
            const W = width(Math.max(0, pts[i][0])), alpha = P.alphaPerWidth / W, ds = s[i] - s[i - 1], e = Math.exp(-alpha * ds);
            sw = sw * e + (i > 1 ? ds * e : 0); sc = sc * e + (i > 1 ? C[i - 1] * W * ds * e : 0);
            // the valley floor's edge: banks there are the valley side, which a bend does not cut into (it slows over the last
            // two widths and stops at the edge, rather than growing out and being squashed back after)
            const hold = room ? Math.min(1, Math.max(0, (room(pts[i][0], pts[i][1]) - Math.abs(pts[i][1])) / (2 * W))) : 1;
            R[i] = (P.omega * C[i] * W + (sw > 0 ? P.gamma * sc / sw : 0)) * growAt(pts[i][0]) / gmax * erod(pts[i][0], pts[i][1]) * hold;
            if (pts[i][0] >= 0) rmax = Math.max(rmax, Math.abs(R[i]));
        }
        if (rmax < 1e-12) break;
        // each step moves the fastest point a twentieth of its width; the line's own noise keeps it from settling
        // into one wavelength
        const k = 0.05 * w0 / rmax;
        for (let i = 1; i < n - 1; i++) {
            const fade = Math.min(1, (s[n - 1] - s[i]) / (2 * w0));
            const m = (Math.max(-0.05 * w0, Math.min(0.05 * w0, -R[i] * k)) + 0.004 * w0 * rand()) * fade;   // the normal points left: a left bend (C > 0) moves right, outward
            pts[i] = [pts[i][0] + nx[i] * m, pts[i][1] + ny[i] * m];
        }
        pts = resample(pts);
        // cutoffs: a bend whose neck closes within a width (every tenth step, through a grid of width-sized cells)
        if (step % 10 === 9) {
            const cs = P.neckWidths * w0, grid = new Map();
            pts.forEach((p, i) => { const key = Math.floor(p[0] / cs) * 65536 + Math.floor(p[1] / cs); (grid.get(key) ?? grid.set(key, []).get(key)).push(i); });
            for (let i = 0; i < pts.length; i++) {
                const W = width(Math.max(0, pts[i][0])), gx = Math.floor(pts[i][0] / cs), gy = Math.floor(pts[i][1] / cs);
                let far = -1;
                for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const j of grid.get((gx + a) * 65536 + gy + b) ?? []) {
                    if (j >= i + 8 && j > far && Math.hypot(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]) < P.neckWidths * W) far = j;
                }
                if (far > 0) { pts.splice(i + 1, far - i - 1); break; }
            }
        }
    }
    // the reach: from where the belt first reaches x = 0 (the valley line's start; the emit's envelope brings it back
    // onto the line there) to its end
    let first = pts.findIndex(p => p[0] >= 0);
    const out = pts.slice(Math.max(0, first));
    out[0] = [0, out[0][1]];
    return out;
}
