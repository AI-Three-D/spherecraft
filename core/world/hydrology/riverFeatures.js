// Local river features baked into the existing segment records: cascades. A steep bedrock reach's drop is gathered
// into steps (falls, some of them staircases) with near-level pools between, the lips narrowed, the pools widened
// (into ponds where they are long) and deepened at the plunge. It never invents extra elevation loss or changes the
// lakes. Fine samples are added only round the steps and their pools.

const clamp01 = x => Math.max(0, Math.min(1, x));
const quintic = x => { const t = clamp01(x); return t * t * t * (t * (t * 6 - 15) + 10); };

export const RIVER_FALL_DEFAULTS = Object.freeze({
    enabled: true,
    // A cascade: a reach whose level falls at least minSlope (over windowM) for at least minLengthM, with at least
    // minDropM of drop, on a river that falls minTotalDropM in all, at least lakeMarginM from its lakes. Longer than
    // maxLengthM, it is cut into several (one gorge each).
    minSlope: 0.06,
    windowM: 60,
    minLengthM: 40,
    maxLengthM: 260,
    minDropM: 4,
    minTotalDropM: 60,
    lakeMarginM: 120,
    // The share of a cascade's drop its steps take (the rest falls evenly along it, the pools' own slope).
    dropShare: 0.8,
    // Steps: a typical height (m) between these per cascade; no step over maxDropM; a step's length (m) is its height
    // times stepLength, at least minStepM (near upright); some steps are staircases of two or three close steps.
    typicalDropM: [3, 9],
    maxDropM: 30,
    stepLength: 0.1,
    minStepM: 1.2,
    staircase: 0.3,
    // The lip narrows the river by pinch; below a step its pool widens it by poolWiden (more for a long pool: a pond),
    // over poolLength times the drop, and is poolDepthShare of the drop deeper at the plunge.
    pinch: 0.3,
    poolWiden: [0.3, 1.4],
    poolLength: 2.5,
    poolDepthShare: 0.25,
    // the pools above tall steps: their inlet's slope (a rapid running in, under the water's 46-degree face cut)
    upSlope: 0.25,
    // steps under this drop (m) are chutes (about 42 degrees), not free falls
    chuteM: 2.5,
    // ids for old callers: a fall is a step
});

// A hash in 0..1 of two numbers (deterministic: the same river bakes the same cascades).
function hash01(a, b) { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); }

/**
 * The cascades of a river: reaches steep enough, each with its steps. Returns
 * [{ a, b, hi, lo, steps: [{ start, end, drop, pool }] }] (arc lengths in metres, levels in metres).
 */
export function riverCascades(points, stride, arc, overrides = {}) {
    const P = { ...RIVER_FALL_DEFAULTS, ...overrides }, n = arc.length;
    if (!P.enabled || n < 3 || points[16] - points[(n - 1) * stride + 16] < P.minTotalDropM) return [];
    const level = k => points[k * stride + 16];
    // the level's slope over a window round each point
    const steep = new Uint8Array(n);
    let a = 0, b = 0;
    for (let k = 0; k < n; k++) {
        const s = arc[k];
        while (a + 1 < k && arc[a + 1] < s - P.windowM / 2) a++;
        b = Math.max(b, k);
        while (b < n - 1 && arc[b] < s + P.windowM / 2) b++;
        const slope = (level(a) - level(b)) / Math.max(1, arc[b] - arc[a]);
        const wet = points[k * stride + 9] < 0;
        const nearEnd = s < P.lakeMarginM || arc[n - 1] - s < P.lakeMarginM;
        steep[k] = slope >= P.minSlope && !wet && !nearEnd ? 1 : 0;
    }
    // runs of steep points, cut to maxLengthM
    const runs = [];
    for (let k = 0; k < n; k++) {
        if (!steep[k]) continue;
        let e = k;
        while (e + 1 < n && steep[e + 1]) e++;
        for (let i = k; i < e;) {
            let j = i;
            while (j + 1 <= e && arc[j + 1] - arc[i] <= P.maxLengthM) j++;
            if (j === i) j = i + 1;
            if (arc[j] - arc[i] >= P.minLengthM && level(i) - level(j) >= P.minDropM) runs.push([i, j]);
            i = j;
        }
        k = e;
    }
    // the original level at an arc length (linear between points)
    const origAt = (x) => {
        let lo = 0, hi = n - 1;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (arc[m] <= x) lo = m; else hi = m; }
        const t = Math.max(0, Math.min(1, (x - arc[lo]) / Math.max(arc[hi] - arc[lo], 1e-9)));
        return level(lo) + (level(hi) - level(lo)) * t;
    };
    return runs.map(([i, j]) => {
        const A = arc[i], B = arc[j], hi = level(i), lo = level(j), H = hi - lo, r = (q) => hash01(A * 0.0137 + hi * 0.071, q);
        // Lips on the river's own level (the hard bed it runs over); each step drops at most what the river fell
        // from its lip to the next, so the pool below runs under the old level (the gorge the fall has cut) and
        // meets it again at the next lip: the water never stands above where it was, never over its banks.
        // A step's height is its pool's length times the fall there: a tall fall has a long gorge below it.
        const typical = P.typicalDropM[0] + (P.typicalDropM[1] - P.typicalDropM[0]) * r(1);
        const count = Math.max(1, Math.min(10, Math.round(P.dropShare * H / typical)));
        // spans between lips: long-tailed (a few long gorges, more short pools)
        const w = Array.from({ length: count }, (_, k) => (0.25 + r(10 + k)) ** 2.2), sumW = w.reduce((x, y) => x + y, 0);
        const room = B - A - 6, steps = [];
        let lip = A + 6;
        w.forEach((wk, k) => {
            const span = room * wk / sumW, next = Math.min(B, lip + span);
            const d = Math.min(P.maxDropM, P.dropShare * (origAt(lip) - origAt(next)));
            if (d >= 0.5) {
                // a staircase: the drop in two or three close steps at the head of the span
                const parts = r(50 + k) < P.staircase && d > 4 ? 2 + Math.floor(2 * r(51 + k)) : 1;
                let at = lip, done = 0;
                for (let q = 0; q < parts; q++) {
                    // (a step under chuteM is a chute the river's own surface draws, under its 46-degree cut; a sheet
                    // on each small step read as stacked glass boxes, WaterService.fallsNear)
                    const dq = d / parts, len = dq < P.chuteM ? Math.max(P.minStepM, dq / 0.9) : Math.max(P.minStepM, P.stepLength * dq);
                    steps.push({ start: at, end: at + len, drop: dq, lipLevel: origAt(lip) - done, nextLip: next, pool: q === parts - 1 ? 1 : 0.3 });
                    done += dq;
                    at += len + (q === parts - 1 ? 0 : 2.5 + 3 * r(52 + k + q));
                }
            }
            lip = next;
        });
        // the pools' widening: more where the pool is long (a pond between steps)
        steps.forEach((st, k) => {
            const next = steps[k + 1]?.start ?? B, long = Math.min(1, Math.max(0, (next - st.end - 15) / 40));
            // (wider for taller falls: a plunge pool is wider than its fall, an amphitheatre round it, owner 2026-12-21)
            st.widen = st.pool * (P.poolWiden[0] + (P.poolWiden[1] - P.poolWiden[0]) * Math.max(long, r(70 + k) * 0.6)) * Math.min(2.2, 1 + 0.06 * st.drop);
            // A pool above each tall step that has room (not inside a staircase): a rock basin the river fills before
            // the brink, about as long as the pool below, its own width; level at the lip in its middle, its inlet a
            // rapid rising at upSlope.
            const prevEnd = k > 0 ? steps[k - 1].end : A - 10;
            const room = st.start - prevEnd - 2;
            st.upLen = st.drop >= 3 && room > 8 ? Math.min(room * 0.8, (0.7 + 0.6 * r(90 + k)) * (P.poolLength * st.drop * 0.5 + 10)) : 0;
            st.upWiden = st.upLen ? (0.6 + 0.8 * r(91 + k)) * Math.max(st.widen, 0.5) : 0;
            st.poolEnd = next;
        });
        const kept = steps.filter(st => st.end < B - 2);
        return { a: A, b: B, hi, lo, drop: kept.reduce((x, st) => x + st.drop, 0), steps: kept, origAt };
    }).filter(c => c.steps.length);
}

/** Back-compatible list of the falls (steps) of a river: [{ a, b, hi, lo, drop, start, end, cascade }]. */
export function riverWaterfalls(points, stride, arc, overrides = {}) {
    return riverCascades(points, stride, arc, overrides).flatMap((c, i) => c.steps.map(st => ({ a: c.a, b: c.b, hi: c.hi, lo: c.lo, drop: st.drop, start: st.start, end: st.end, cascade: i })));
}

/**
 * Returns new points and arc lengths, plus the falls (each step, with its cascade's index) and the cascades.
 * A cascade's level: its steps' drops, each over its short length, and the rest evenly along it; the river's
 * endpoints and every level outside the cascades as before (no drop invented, none lost: never uphill).
 */
export function bakeRiverWaterfalls(points, stride, arc, overrides = {}) {
    const P = { ...RIVER_FALL_DEFAULTS, ...overrides };
    const cascades = riverCascades(points, stride, arc, P);
    if (!cascades.length) return { points, arc, waterfalls: [], cascades };
    const samples = new Set(arc);
    for (const c of cascades) {
        samples.add(c.a); samples.add(c.b);
        for (const st of c.steps) {
            for (let k = 0; k <= 4; k++) samples.add(st.start + (st.end - st.start) * k / 4);
            samples.add(st.start - 1.5); samples.add(st.start - 4);
            // the pool's widening drawn in, every few metres
            for (let x = st.end + 1; x < Math.min(st.poolEnd, st.end + P.poolLength * st.drop + 8); x += 5) samples.add(x);
            for (let x = st.start - 2; x > st.start - (st.upLen ?? 0); x -= 5) samples.add(x);
        }
    }
    const s = Float64Array.from([...samples].sort((a, b) => a - b));
    const out = new Float32Array(s.length * stride);
    let seg = 0;
    for (let k = 0; k < s.length; k++) {
        const x = s[k];
        while (seg < arc.length - 2 && arc[seg + 1] < x) seg++;
        const t = Math.max(0, Math.min(1, (x - arc[seg]) / Math.max(1e-6, arc[seg + 1] - arc[seg])));
        const o = k * stride;
        for (let j = 0; j < stride; j++) out[o + j] = points[seg * stride + j] + (points[(seg + 1) * stride + j] - points[seg * stride + j]) * t;
        const len = Math.hypot(out[o], out[o + 1], out[o + 2]);
        out[o] /= len; out[o + 1] /= len; out[o + 2] /= len;
        // Lake guards are categorical; interpolating a sentinel loses the guard.
        out[o + 18] = Math.max(points[seg * stride + 18], points[(seg + 1) * stride + 18]);
        for (const c of cascades) {
            if (x < c.a || x > c.b) continue;
            // The pools between the steps are near level: their foam is their own slope's (oracleWater.js: the reach's
            // steep slope made every cascade white all over), the white gathered where each sheet plunges.
            const poolSlope = Math.max(0, (c.hi - c.lo - c.drop) / Math.max(1e-6, c.b - c.a));
            let hw = 1, deeper = 0, foam = 0.5 * Math.max(0, Math.min(1, (poolSlope - 0.004) / 0.03));
            for (const st of c.steps) {
                // the lip's narrows: hard rock just above and at the lip
                hw -= P.pinch * Math.exp(-(((x - st.start + 1.5) / 4) ** 2));
                // the pool below: wider and deeper at the plunge, easing back to the river's width at its end
                const into = x - st.end, poolLen = Math.max(6, Math.min(st.poolEnd - st.end, P.poolLength * st.drop + 12));
                if (into > -1 && into < poolLen) {
                    const bowl = Math.sin(Math.PI * Math.min(1, Math.max(0, (into + 1) / (poolLen + 1))));
                    hw += st.widen * bowl;
                    deeper = Math.max(deeper, P.poolDepthShare * st.drop * Math.exp(-((into / Math.max(3, 0.6 * st.drop)) ** 2)));
                    // foam where the sheet plunges, carried off down the pool and thinning
                    // (concentrated: the near simulation carries it on in lines; spread over the pool it was a white slab)
                    foam = Math.max(foam, 0.85 * Math.exp(-Math.max(0, into) / Math.max(2.5, 0.45 * st.drop)));
                }
            }
            // the level: the old one up to the first lip; past a step, from its foot straight to the next lip's old level
            let lvl = c.origAt(x);
            for (let q = 0; q < c.steps.length; q++) {
                const st = c.steps[q];
                if (x < st.start) break;
                const foot = st.lipLevel - st.drop;
                if (x <= st.end) { lvl = st.lipLevel - st.drop * quintic((x - st.start) / (st.end - st.start)); break; }
                const next = c.steps[q + 1], until = next?.start ?? st.nextLip;
                if (x < until) {
                    // to the next step's lip (a staircase's next part, lower than the old level there) or the old level
                    const target = next && next.start <= st.nextLip + 1e-6 ? next.lipLevel : c.origAt(st.nextLip);
                    lvl = Math.min(foot + (Math.min(target, foot) - foot) * (x - st.end) / Math.max(until - st.end, 1e-6), c.origAt(x));
                    break;
                }
            }
            // the pools above the brinks: level at the lip, rising at upSlope toward their inlet; wider, deeper middle
            for (const st of c.steps) {
                if (!st.upLen) continue;
                const back = st.start - x;
                if (back < 0 || back > st.upLen) continue;
                const flat = 0.6 * st.upLen;
                lvl = Math.min(lvl, st.lipLevel + Math.max(0, back - flat) * P.upSlope);
                // narrowing to the lip over its last quarter (wide to the brink, the pool's water ended in the air
                // beside the falling sheet, a plate, 2026-12-21)
                const bowl = Math.sin(Math.PI * Math.min(1, Math.max(0, (back - 0.25 * st.upLen) / (0.75 * st.upLen)))) ** 0.8;
                hw += st.upWiden * bowl;
                deeper = Math.max(deeper, Math.min(3, 0.5 + 0.1 * st.drop) * bowl);
            }
            out[o + 3] = lvl; out[o + 16] = lvl;
            out[o + 4] *= Math.max(0.5, hw);
            out[o + 5] += deeper;
            out[o + 17] = out[o + 5];
            out[o + 11] = foam;
            out[o + 19] = 0; // no island through a cascade
        }
    }
    const waterfalls = cascades.flatMap((c, i) => c.steps.map(st => ({ a: c.a, b: c.b, hi: c.hi, lo: c.lo, drop: st.drop, start: st.start, end: st.end, cascade: i, widen: st.widen, poolEnd: st.poolEnd })));
    // (origAt is the bake's own: not part of the records)
    return { points: out, arc: s, waterfalls, cascades: cascades.map(({ origAt, ...c }) => c) };
}
