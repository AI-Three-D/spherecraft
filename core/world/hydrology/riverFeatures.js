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
    return runs.map(([i, j]) => {
        const A = arc[i], B = arc[j], hi = level(i), lo = level(j), H = hi - lo, r = (q) => hash01(A * 0.0137 + hi * 0.071, q);
        const typical = P.typicalDropM[0] + (P.typicalDropM[1] - P.typicalDropM[0]) * r(1);
        let total = P.dropShare * H;
        // heights: a few tall, more small (long-tailed weights)
        const count = Math.max(1, Math.min(10, Math.round(total / typical)));
        const w = Array.from({ length: count }, (_, k) => (0.2 + r(10 + k)) ** 2.4);
        const sumW = w.reduce((x, y) => x + y, 0);
        let drops = w.map(x => Math.min(P.maxDropM, total * x / sumW));
        total = drops.reduce((x, y) => x + y, 0);
        // places: each step's pool as long as its drop makes it (a tall fall a long pool), the rest shared out
        const need = drops.map(d => Math.max(P.minStepM, P.stepLength * d) + P.poolLength * d + 4);
        const room = B - A - 12, scale = Math.min(1, room / need.reduce((x, y) => x + y, 0));
        const spare = Math.max(0, room - need.reduce((x, y) => x + y, 0) * scale);
        const gaps = drops.map((_, k) => r(30 + k)), gapSum = gaps.reduce((x, y) => x + y, 0) || 1;
        const steps = [];
        let at = A + 6;
        drops.forEach((d, k) => {
            at += spare * gaps[k] / gapSum;
            // a staircase: the drop in two or three close steps
            const parts = r(50 + k) < P.staircase && d > 4 ? 2 + Math.floor(2 * r(51 + k)) : 1;
            for (let q = 0; q < parts; q++) {
                const dq = d / parts, len = Math.max(P.minStepM, P.stepLength * dq);
                steps.push({ start: at, end: at + len, drop: dq, pool: q === parts - 1 ? 1 : 0.3 });
                at += len + (q === parts - 1 ? 0 : 2.5 + 3 * r(52 + k + q));
            }
            at += P.poolLength * d * scale + 4 * scale;
        });
        // the pools' widening: more where the pool is long (a pond between steps)
        steps.forEach((st, k) => {
            const next = steps[k + 1]?.start ?? B, long = Math.min(1, Math.max(0, (next - st.end - 15) / 40));
            st.widen = st.pool * (P.poolWiden[0] + (P.poolWiden[1] - P.poolWiden[0]) * Math.max(long, r(70 + k) * 0.6));
            st.poolEnd = next;
        });
        return { a: A, b: B, hi, lo, drop: total, steps: steps.filter(st => st.end < B - 2) };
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
            const poolSlope = (c.hi - c.lo - c.drop) / Math.max(1e-6, c.b - c.a);
            let stepped = 0, hw = 1, deeper = 0, foam = 0.5 * Math.max(0, Math.min(1, (poolSlope - 0.004) / 0.03));
            for (const st of c.steps) {
                stepped += st.drop * quintic((x - st.start) / (st.end - st.start));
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
            const even = (c.hi - c.lo - c.drop) * (x - c.a) / Math.max(1e-6, c.b - c.a);
            const lvl = c.hi - even - stepped;
            out[o + 3] = lvl; out[o + 16] = lvl;
            out[o + 4] *= Math.max(0.5, hw);
            out[o + 5] += deeper;
            out[o + 17] = out[o + 5];
            out[o + 11] = foam;
            out[o + 19] = 0; // no island through a cascade
        }
    }
    const waterfalls = cascades.flatMap((c, i) => c.steps.map(st => ({ a: c.a, b: c.b, hi: c.hi, lo: c.lo, drop: st.drop, start: st.start, end: st.end, cascade: i, widen: st.widen, poolEnd: st.poolEnd })));
    return { points: out, arc: s, waterfalls, cascades };
}
