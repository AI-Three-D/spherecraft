// A valley's sides made into rock walls rising from its floor.
//
// The form a gorge landmark takes (docs/erosion_review/FEATURE_LIMITS_LOG.md L9): a gorge record is the valley
// itself, so the valley is not cut deeper; its floor and its river stay where they are, and what lies between its
// walls above the floor is cut away. Each wall stands where the valley's side has risen to the wall's height
// (measure(), from the ground), so the walls follow the valley's own shape: far apart where it is open, close where
// it is narrow, and none where it is already lower than a wall would be. Only cuts.
//
// The faces step back at the soft beds going up (cliffs.js wallSteps), lean back, are broken into buttresses and
// clefts, and are cut under near their foot into alcoves and overhangs. Talus lies at their foot; the floor between
// them is land, drawn as the terrain around it.
//
// Along the valley s, across it l, metres from the patch centre, on the centre line `path` at `heading` as gorge.js's
// (from a landform record: landmarks.js). The plan, STATIONS stations of STRIDE floats: centre, slope, left and right
// (where the walls stand, from the centre line), base (the floor, from the centre line's ground, only falling
// downstream), height (of the walls), bend, inside.

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';
import { STATIONS, toPatch, toGorge, gorgeRect } from './gorge.js';
import { wallSteps } from './cliffs.js';

const STRIDE = 8;
/** The steps' table (cliffs.js wallSteps): metres of beds from STEPS_FROM. */
const STEPS_FROM = -100, STEPS = 1024;
/** The floor stands this far above the centre line's ground, metres: the river's banks, which keep its channel. */
const BANK = 0.8;
/** The channel kept along the centre line: half its width, metres. */
const CHANNEL_HALF = 3;

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const smooth = (x) => { const t = clamp(x, 0, 1); return t * t * (3 - 2 * t); };

/** How far a face can stand back from or out of where its wall stands, metres. */
function faceReach(v) {
    return v.buttresses + 3.2 * v.clefts + 4 * v.steps + v.alcoves + v.undercut + 0.25 * v.lean * v.height + 3;
}

/** The plan: STATIONS x STRIDE floats, and a lookup. Before measure() the walls stand as far out as they may. */
function plan(v) {
    if (v.table) return { table: v.table, at: lookup(v, v.table) };
    const table = new Float32Array(STATIONS * STRIDE), L = v.patchLength, ds = L / (STATIONS - 1);
    for (let i = 0; i < STATIONS; i++) {
        const s = -L / 2 + i * ds, centre = v.path ? v.path[i] : 0;
        const slope = v.path ? (v.path[Math.min(i + 1, STATIONS - 1)] - v.path[Math.max(i - 1, 0)]) / (2 * ds) : 0;
        table.set([centre, slope, v.maxHalf, v.maxHalf, 0, v.height * ramp(v, s), 0, Math.min(s + L / 2, L / 2 - s) - v.margin], i * STRIDE);
    }
    return { table, at: lookup(v, table) };
}

function lookup(v, table) {
    const L = v.patchLength, ds = L / (STATIONS - 1);
    return (s) => {
        const x = clamp((s + L / 2) / ds, 0, STATIONS - 1.001), i = Math.floor(x), f = x - i;
        const g = (o) => table[i * STRIDE + o] * (1 - f) + table[(i + 1) * STRIDE + o] * f;
        return { centre: g(0), slope: g(1), left: g(2), right: g(3), base: g(4), height: g(5), inside: g(7) };
    };
}

/** The walls' height share at s: they rise from nothing over the ramps at either end. */
function ramp(v, s) {
    const L = v.patchLength, from = s + L / 2 - v.margin, to = L / 2 - v.margin - s;
    return Math.min(smooth(from / v.startRamp), smooth(to / v.endRamp));
}

export const valleyWalls = {
    id: 'walls',
    label: 'Valley walls',
    sections: [
        { title: 'Patch', open: true, params: [
            { key: 'patchLength', label: 'Length (m)', value: 256, min: 64, max: 1600, step: 8, digits: 0 },
            { key: 'patchWidth', label: 'Width (m)', value: 160, min: 48, max: 480, step: 8, digits: 0 },
            { key: 'direction', label: 'Runs', type: 'select', value: 0, options: [[0, 'along x'], [1, 'along y']] },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        { title: 'Walls', open: true, params: [
            { key: 'height', label: 'Height (m)', value: 30, min: 4, max: 120, step: 1, digits: 0 },
            { key: 'minFloor', label: 'Narrowest floor (m)', value: 12, min: 4, max: 60, step: 1, digits: 0 },
            { key: 'maxFloor', label: 'Widest floor (m)', value: 120, min: 16, max: 400, step: 1, digits: 0 },
            { key: 'startRamp', label: 'Start ramp (m)', value: 60, min: 8, max: 400, step: 1, digits: 0 },
            { key: 'endRamp', label: 'End ramp (m)', value: 60, min: 8, max: 400, step: 1, digits: 0 },
            { key: 'lean', label: 'Lean back', value: 0.08, min: 0, max: 0.4 },
            { key: 'steps', label: 'Steps (m)', value: 3, min: 0, max: 10 },
            { key: 'buttresses', label: 'Buttresses (m)', value: 6, min: 0, max: 14 },
            { key: 'clefts', label: 'Clefts', value: 0.5, min: 0, max: 1 },
            { key: 'alcoves', label: 'Alcoves (m)', value: 6, min: 0, max: 14 },
            { key: 'undercut', label: 'Undercut (m)', value: 2.5, min: 0, max: 8 },
            { key: 'talus', label: 'Talus (m)', value: 3, min: 0, max: 10 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        const snap = (m) => Math.max(4, Math.round(m / latticeMeters)) * latticeMeters;
        v.patchLength = snap(raw.patchLength);
        v.patchWidth = snap(raw.patchWidth);
        v.margin = latticeMeters + 1;
        v.reach = faceReach(v);
        const widest = v.path ? Math.max(...Array.from(v.path, Math.abs)) : 0;
        const room = v.patchWidth / 2 - v.margin - v.reach - widest;
        v.minHalf = raw.minFloor / 2;
        v.maxHalf = Math.max(v.minHalf, Math.min(raw.maxFloor / 2, room));
        if (v.maxHalf < raw.maxFloor / 2) notes.push(`Floor at most ${(2 * v.maxHalf).toFixed(0)} m wide in a ${v.patchWidth} m patch.`);
        const length = v.patchLength - 2 * v.margin, ramps = raw.startRamp + raw.endRamp;
        if (ramps > 0.9 * length) {
            v.startRamp = raw.startRamp * 0.9 * length / ramps; v.endRamp = raw.endRamp * 0.9 * length / ramps;
            notes.push(`Ramps shortened to fit ${length.toFixed(0)} m.`);
        }
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        let width = Math.round(v.patchLength / lattice), height = Math.round(v.patchWidth / lattice);
        if (v.heading !== undefined) {
            const c = Math.abs(Math.cos(v.heading)), n = Math.abs(Math.sin(v.heading));
            width = Math.ceil((v.patchLength * c + v.patchWidth * n) / lattice);
            height = Math.ceil((v.patchLength * n + v.patchWidth * c) / lattice);
        } else if (v.direction === 1) [width, height] = [height, width];
        // The cells within reach of where the walls stand (all the way out until measured).
        const mask = new Uint8Array(width * height), { at } = plan(v), keep = v.reach + 1.5 * lattice;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const [s, l] = toGorge(v, (x + 0.5 - width / 2) * lattice, (y + 0.5 - height / 2) * lattice);
                if (Math.abs(s) > v.patchLength / 2 - v.margin) continue;
                // The nearest stations along: the line is a function of s, and bends slowly.
                let inside = false;
                for (const ds of [-lattice, 0, lattice]) {
                    const st = at(s + ds), off = l - st.centre;
                    if (st.inside > -lattice && (off < 0 ? -off < st.left + keep : off < st.right + keep)) inside = true;
                }
                mask[y * width + x] = inside ? 1 : 0;
            }
        }
        return { width, height, mask };
    },

    /**
     * Where the walls stand and the floor, from the ground (`groundAt(x, y)`: metres above the frame's anchor, at
     * metres from the patch centre): per station the floor from the centre line's ground, never rising downstream,
     * and on each side the first place out from the narrowest floor where the ground has risen the wall's height
     * above it; at most the widest floor, where it never does (the wall is lower there).
     */
    measure(v, groundAt) {
        const L = v.patchLength, ds = L / (STATIONS - 1), table = plan(v).table.slice();
        const sides = [new Float32Array(STATIONS), new Float32Array(STATIONS)];
        let low = Infinity, rise = 0;
        for (let i = 0; i < STATIONS; i++) {
            const s = -L / 2 + i * ds, centre = table[i * STRIDE];
            low = Math.min(low, groundAt(...toPatch(v, s, centre)));
            table[i * STRIDE + 4] = low;
            const want = table[i * STRIDE + 5];
            [-1, 1].forEach((side, k) => {
                let a = v.maxHalf;
                if (want < 1) a = v.minHalf;
                else for (let d = v.minHalf; d <= v.maxHalf; d += 2) if (groundAt(...toPatch(v, s, centre + side * d)) - low >= want) { a = d; break; }
                sides[k][i] = a;
            });
        }
        // Walls that wander slowly: averaged along (about 30 m), and turning no more than 45 degrees off the line.
        for (const a of sides) {
            for (let pass = 0; pass < 2; pass++) {
                const src = a.slice();
                for (let i = 0; i < STATIONS; i++) {
                    let sum = 0, n = 0;
                    for (let j = Math.max(0, i - 3); j <= Math.min(STATIONS - 1, i + 3); j++) { sum += src[j]; n++; }
                    a[i] = sum / n;
                }
            }
            for (let i = 1; i < STATIONS; i++) a[i] = Math.min(a[i], a[i - 1] + ds);
            for (let i = STATIONS - 2; i >= 0; i--) a[i] = Math.min(a[i], a[i + 1] + ds);
        }
        for (let i = 0; i < STATIONS; i++) {
            const s = -L / 2 + i * ds, centre = table[i * STRIDE];
            table[i * STRIDE + 2] = sides[0][i];
            table[i * STRIDE + 3] = sides[1][i];
            // How far below the ground anything is cut: the ground over the floor out to the walls' reach.
            for (const k of [0, 1]) for (const f of [0, 0.5, 1]) {
                const d = (k ? 1 : -1) * f * (sides[k][i] + v.reach);
                rise = Math.max(rise, groundAt(...toPatch(v, s, centre + d)) - table[i * STRIDE + 4]);
            }
        }
        return { ...v, table, rise, measured: true };
    },

    extent(v, rect = null) {
        const below = (v.measured ? v.rise : v.height + v.maxHalf) + CHANNEL_HALF + 3;
        if (!rect) return { below, above: 1 };
        const [s0, l0, s1, l1] = gorgeRect(v, rect), { at } = plan(v), step = v.patchLength / (STATIONS - 1);
        for (let s = Math.max(s0, -v.patchLength / 2) - step; s <= Math.min(s1, v.patchLength / 2) + step; s += step) {
            const st = at(s), reach = v.reach + 2 * step;
            if (st.inside > -2 * step && st.centre - st.left - reach < l1 && st.centre + st.right + reach > l0) return { below, above: 1 };
        }
        return { below: 0, above: 0 };
    },

    uniforms: ['seed', 'swapAxes', 'axisX', 'axisY', 'halfLength', 'reach', 'lean', 'steps', 'buttresses', 'clefts', 'alcoves',
        'undercut', 'talus', 'stepsAt', ...ROCK_UNIFORMS],

    pack(v) {
        const { table } = plan(v), all = new Float32Array(table.length + STEPS);
        all.set(table);
        all.set(wallSteps(v.seed), table.length);
        return {
            table: all,
            uniforms: {
                seed: v.seed * 13.7, swapAxes: v.heading === undefined && v.direction === 1 ? 1 : 0,
                axisX: v.heading === undefined ? 1 : Math.cos(v.heading), axisY: v.heading === undefined ? 0 : Math.sin(v.heading),
                halfLength: v.patchLength / 2, reach: v.reach, lean: v.lean, steps: v.steps, buttresses: v.buttresses, clefts: v.clefts,
                alcoves: v.alcoves, undercut: v.undercut, talus: v.talus, stepsAt: table.length, ...packRock(v, v.seed * 13.7),
            },
        };
    },

    views(v) {
        const { at } = plan(v), st = at(0), side = st.right < st.left ? 1 : -1, a = side > 0 ? st.right : st.left;
        const point = (s, l, h) => [...toPatch(v, s, at(s).centre + l), h];
        return {
            floor: { label: 'Valley floor', eye: point(-Math.min(120, v.patchLength / 3), 0, 3), target: point(0, side * a, 0.5 * v.height) },
            rim: { label: 'From the rim', eye: point(-40, -side * (a + 6), v.height + 4), target: point(20, side * a, 0.3 * v.height) },
        };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
struct WallStation {
    centre: f32, slope: f32, left: f32, right: f32, base: f32, height: f32, inside: f32,
}
fn wallStation(s: f32) -> WallStation {
    let x = clamp((s + feature.halfLength) / (2.0 * feature.halfLength) * ${STATIONS - 1}.0, 0.0, ${STATIONS - 1}.0 - 0.001);
    let i = u32(x) * ${STRIDE}u;
    let f = fract(x);
    var st: WallStation;
    st.centre = mix(featureTable(i), featureTable(i + ${STRIDE}u), f);
    st.slope = mix(featureTable(i + 1u), featureTable(i + ${STRIDE + 1}u), f);
    st.left = mix(featureTable(i + 2u), featureTable(i + ${STRIDE + 2}u), f);
    st.right = mix(featureTable(i + 3u), featureTable(i + ${STRIDE + 3}u), f);
    st.base = mix(featureTable(i + 4u), featureTable(i + ${STRIDE + 4}u), f);
    st.height = mix(featureTable(i + 5u), featureTable(i + ${STRIDE + 5}u), f);
    st.inside = mix(featureTable(i + 7u), featureTable(i + ${STRIDE + 7}u), f);
    return st;
}

struct WallPoint { s: f32, l: f32, st: WallStation }
fn wallPoint(p: vec2<f32>) -> WallPoint {
    let r = select(p, p.yx, feature.swapAxes > 0.5);
    let q = vec2<f32>(feature.axisX * r.x + feature.axisY * r.y, feature.axisX * r.y - feature.axisY * r.x);
    var g: WallPoint;
    let st = wallStation(q.x);
    let off = q.y - st.centre;
    g.s = q.x + off * st.slope / (1.0 + st.slope * st.slope);
    g.st = wallStation(g.s);
    let d = q - vec2<f32>(g.s, g.st.centre);
    g.l = length(d) * sign(off + 1.0e-6);
    return g;
}

fn stepAt(y: f32) -> f32 {
    let x = clamp(y - ${STEPS_FROM}.0, 0.0, ${STEPS - 2}.0);
    let at = u32(feature.stepsAt) + u32(x);
    return mix(featureTable(at), featureTable(at + 1u), fract(x));
}

// How far the face stands back from where its wall stands, metres (more: more cut away), at height y over the floor.
fn faceBack(p: FeaturePoint, s: f32, side: f32, y: f32, high: f32) -> f32 {
    let t = clamp(y / max(high, 1.0), 0.0, 1.0);
    let size = smoothstep(3.0, 40.0, high);
    let seed = feature.seed + select(0.0, 41.0, side > 0.0);
    var d = feature.lean * y;
    // Buttresses: rounded fronts standing out, with clefts between them that wander on the way up.
    let wide = s / 46.0 + 0.30 * noise3(vec3<f32>(s / 90.0, y / 60.0, seed)) + 0.25 * noise3(vec3<f32>(s / 160.0, 5.0, seed));
    let soft = 0.03 + 0.5 * p.cell / 46.0;
    let a = noise3(vec3<f32>(wide * 1.3, y / 300.0, seed + 3.0));
    let front = min(sqrt(a * a + soft * soft) * 2.3, 1.0);
    d -= size * feature.buttresses * (0.55 + 0.75 * noise3(vec3<f32>(s / 260.0, y / 200.0, seed + 17.0))) * (pow(front, 0.6) - 0.72) * bandLimit(30.0, p.cell);
    let b = noise3(vec3<f32>(s / 15.0 + 0.4 * noise3(vec3<f32>(s / 32.0, y / 28.0, seed + 1.0)), y / 100.0, seed + 6.0));
    let softer = 0.05 + 0.8 * p.cell / 15.0;
    let ribs = min(sqrt(b * b + softer * softer) * 2.2, 1.0) - 0.62;
    d -= size * feature.clefts * 3.2 * ribs * (0.45 + 0.55 * noise3(vec3<f32>(s / 110.0, y / 90.0, seed + 9.0))) * bandLimit(15.0, p.cell);
    // Clefts open into notches at the rim.
    d += size * size * feature.clefts * 6.0 * pow(1.0 - front, 2.0) * smoothstep(0.6, 1.0, t);
    // Steps back at the soft beds going up: what the beds below this height have stepped out.
    let bed = p.bed + 2.5 * noise3(vec3<f32>(s / 80.0, 1.5, seed));
    let stepped = stepAt(bed + y) - stepAt(bed);
    let here = clamp(0.65 + 0.9 * noise3(vec3<f32>(s / 140.0, y / 120.0, seed + 12.0)), 0.0, 1.4);
    d += clamp(size * feature.steps * here * stepped, 0.0, 4.0 * feature.steps);
    // Cut under at the foot, where the soft rock wears back below the hard: overhangs, more in some places.
    let under = clamp(0.5 + 0.9 * noise3(vec3<f32>(s / 70.0, 2.5, seed + 31.0)), 0.0, 1.3);
    d += size * feature.undercut * under * (1.0 - smoothstep(0.08, 0.4, t)) * smoothstep(0.0, 0.06, t);
    // Alcoves: arched hollows low in the wall, where slabs have come away.
    let u = (s + 10.0 * noise3(vec3<f32>(s / 30.0, y / 24.0, seed + 15.0))) / 70.0 + 3.7;
    let j = floor(u);
    if (hash3(vec3<i32>(i32(j), i32(seed), 21)) < 0.35 && feature.alcoves > 0.0) {
        let a1 = hash3(vec3<i32>(i32(j), i32(seed), 22));
        let a2 = hash3(vec3<i32>(i32(j), i32(seed), 23));
        let r = vec2<f32>(0.15 + 0.28 * a1 * a1, (5.0 + 22.0 * a1 * a2) / max(high, 1.0));
        let q = vec2<f32>((fract(u) - 0.5) / r.x, (t - 0.12 - 0.25 * a2) / r.y);
        let inside = 1.0 - dot(q, q);
        // The roof cut sharply, the floor running out.
        d += size * feature.alcoves * (0.35 + 0.65 * a1) * sqrt(max(inside, 0.0)) * smoothstep(0.0, 0.35 + p.cell * 0.1, inside);
    }
    d += size * 0.7 * noise3(vec3<f32>(vec2<f32>(s, y), seed) / 7.0) * bandLimit(7.0, p.cell);
    d += (rockAt(p, s).x - 0.5) * feature.strata * size;
    d += 0.3 * noise3(p.pos * 0.42) * bandLimit(2.4, p.cell) + 0.12 * noise3(p.pos * 0.95) * bandLimit(1.05, p.cell);
    return clamp(d, -feature.reach, feature.reach);
}

// The floor's height over the centre line's ground at a distance across from the centre line: the banks, the
// channel kept along the line, and talus heaped at the walls' foot.
fn wallFloor(s: f32, across: f32, a: f32, side: f32, high: f32) -> f32 {
    let size = smoothstep(3.0, 40.0, high);
    let heap = clamp(0.6 + 0.9 * noise3(vec3<f32>(s * 0.04, side * 7.0, feature.seed + 0.5)), 0.1, 1.5);
    let width = max(2.0 * feature.talus, 4.0);
    let talus = feature.talus * size * heap * smoothstep(a - width, a + 1.0, across);
    let channel = 1.0 - smoothstep(${CHANNEL_HALF}.0, ${CHANNEL_HALF + 3}.0, across);
    return ${BANK} * (1.0 - channel) + talus;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    let g = wallPoint(p.pos.xy);
    let st = g.st;
    let side = select(-1.0, 1.0, g.l > 0.0);
    let a = select(st.left, st.right, g.l > 0.0);
    let across = abs(g.l);
    if (across > a + feature.reach + 1.5 || st.inside < -1.5 || st.height < 0.5) { return p.above; }
    // Above the ground nothing is cut; well below the floor nothing is either.
    if (p.above > 3.0) { return p.above; }
    let y = p.pos.z - st.base;
    if (y < -2.5) { return max(p.above, y + 1.5); }
    let edge = max(1.0, 2.0 * p.cell);
    let face = a + faceBack(p, g.s, side, max(y, 0.0), st.height);
    let air = smax(across - face, wallFloor(g.s, across, a, side, st.height) - y, edge);
    return smax(p.above, -air, 1.0);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let g = wallPoint(p.pos.xy);
    let st = g.st;
    let side = select(-1.0, 1.0, g.l > 0.0);
    let a = select(st.left, st.right, g.l > 0.0);
    let y = p.pos.z - st.base;
    let floor = wallFloor(g.s, abs(g.l), a, side, st.height);
    let onFloor = (1.0 - smoothstep(0.3 + 0.5 * p.cell, 1.2 + 1.5 * p.cell, y - floor)) * smoothstep(0.45, 0.8, up);
    // Talus is loose rock; the floor away from it is land, drawn as the terrain around it.
    let talus = smoothstep(a - max(2.0 * feature.talus, 4.0), a, abs(g.l));
    return vec4<f32>(onFloor * talus, rockAt(p, g.s).y, onFloor * (1.0 - talus), onFloor);
}
`,
};
