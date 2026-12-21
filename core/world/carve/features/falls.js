// A cascade's rock: where a steep reach of a river runs over hard rock (core/world/hydrology/riverFeatures.js, the
// river record's `cascades`), its drop gathered into steps with pools between. The water is the water system's own,
// drawn from the same record; this is only the rock round it, placed from the record so that the two agree:
//   - the gorge the steps have cut back into the hill: walls that follow the river's course and stand clear of its
//     width there, but never evenly: their distance from the water, their height and their face change all along
//     (two scales of wandering, each side its own; a notch at each lip, a bay round each plunge pool; undercut at
//     the water line where the pools' eddies scour; beds stepping in and out up the face; joint grooves; stretches
//     where a side has no wall at all and the bank comes down to the water);
//   - under each lip an alcove behind the falling water (the softer rock below the cap worn back by spray).
// Walls stand only on dry ground (the river's carved ground there above its level: rock never covers water) and no
// higher than the ground behind them (no fins). Frame: s down the course from the cascade's start (the record's
// centreline, its table), n across it, z above the anchor (the river's carved ground at the patch centre: the
// feature reads the channel the water carves). `prominence` scales the walls' height, undercuts and alcoves.

import { RIVER_FIELD } from '../../water/riverField.js';
import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

// x, y (m from the patch centre), half width, arc from the start, level and the level before the cascade's bake (over
// the anchor): the gorge is what the pools are cut under the old level
const COURSE_MAX = 96, COURSE_FLOATS = 6;
const STEP_MAX = 12, STEP_FLOATS = 6;       // arc of the lip, length, drop, the lip's level (over the anchor), pool widening, pool end
const STEPS_AT = COURSE_MAX * COURSE_FLOATS;
// The natural ground (before the channel's carve) on the feature's ground grid, after the steps: x0, y0, step, width,
// height, then the heights over the anchor (carveSystem.js _prepare samples it).
const NATURAL_AT = STEPS_AT + STEP_MAX * STEP_FLOATS;

/** Where a point is along the course: { s, n, hw } (the course's ends extended straight). */
function courseAt(course, x, y) {
    let best = null, near = 0, nearD = Infinity;
    for (let i = 0; i < course.length; i += 4) { const d = (x - course[i][0]) ** 2 + (y - course[i][1]) ** 2; if (d < nearD) { nearD = d; near = i; } }
    for (let i = Math.max(0, near - 6); i + 1 < Math.min(course.length, near + 8); i++) {
        const [ax, ay, ah, as] = course[i], [bx, by, bh, bs] = course[i + 1], ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey || 1e-9;
        let t = ((x - ax) * ex + (y - ay) * ey) / l2;
        t = Math.min(i + 2 === course.length ? Infinity : 1, Math.max(i === 0 ? -Infinity : 0, t));
        const qx = ax + ex * t, qy = ay + ey * t, d = Math.hypot(x - qx, y - qy);
        if (!best || d < best.d) best = { d, s: as + (bs - as) * t, n: Math.sign(ex * (y - ay) - ey * (x - ax)) * d, hw: ah + (bh - ah) * Math.min(1, Math.max(0, t)) };
    }
    return best;
}

/** A straight course for the lab: down the heading, `length` m, with evenly spaced steps. */
function labCascade(v) {
    const c = Math.cos(v.headingRad), s = Math.sin(v.headingRad), course = [], steps = [];
    for (let i = 0; i < 40; i++) {
        const a = -12 + 4 * i - 0.5 * v.length;
        course.push([c * a, s * a, v.halfWidth, a + 0.5 * v.length, 0, 0]);
    }
    const n = Math.max(1, Math.round(v.stepCount)), drop = v.drop / n;
    for (let k = 0; k < n; k++) steps.push([(k + 0.3) * v.length / n, Math.max(1.2, 0.1 * drop), drop, 0, 0.6, (k + 1.3) * v.length / n]);
    // levels: stepped down the course
    for (const q of course) q[4] = -steps.filter(st => q[3] > st[0] + st[1]).reduce((h, st) => h + st[2], 0);
    for (const st of steps) st[3] = -steps.filter(o => o[0] < st[0]).reduce((h, o) => h + o[2], 0);
    // the old level: down the cascade evenly, from its first lip to its end
    for (const q of course) q[5] = Math.max(q[4], -v.drop * Math.min(1, Math.max(0, (q[3] - steps[0][0]) / (v.length - steps[0][0]))));
    return { course, steps };
}

export const falls = {
    id: 'falls',
    // (a soft land edge: on the gorge's leaning sides turf and rock grade into each other; a sharp one cut the turf
    // into jagged decals, 2026-12-21)
    crispLand: false,
    label: 'Cascade gorge (falls)',
    // Reads the river's carved ground (the channel), not the natural ground (carveSystem.js _prepare).
    carvedGround: true,
    withNatural: true,
    sections: [
        { title: 'Cascade', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 200, min: 48, max: 400, step: 8, digits: 0 },
            { key: 'heading', label: 'Downstream (degrees)', value: 0, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'length', label: 'Length (m)', value: 120, min: 20, max: 300, step: 1, digits: 0 },
            { key: 'drop', label: 'Drop of its steps (m)', value: 20, min: 2, max: 80, step: 0.5, digits: 1 },
            { key: 'stepCount', label: 'Steps (lab)', value: 3, min: 1, max: STEP_MAX, step: 1, digits: 0 },
            { key: 'halfWidth', label: 'River half width (m)', value: 3, min: 0.5, max: 30, step: 0.5, digits: 1 },
            { key: 'weathering', label: 'Weathering', value: 0.8, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
            { key: 'caveShare', label: 'Falls with a cave behind (share)', value: 0.12, min: 0, max: 1 },
            { key: 'seed', label: 'Seed', value: 7, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw };
        v.patchLength = Math.max(8, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.headingRad = (raw.heading ?? 0) * Math.PI / 180;
        if (!v.course) Object.assign(v, labCascade(v), { lab: true });
        v.maxDrop = Math.max(2, ...v.steps.map(st => st[2]));
        // massive rock in the draw shader too (insertDraw: the layered style's beds as even stripes)
        v.theme = 1;
        return { values: v, notes: [], disabled: new Set() };
    },

    /** The gorge along the course, from a little above the cascade to some way below it, with room for the rims. */
    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), edge = v.patchLength / 2 - v.margin - lattice;
        const end = v.length + 24, corridor = Math.max(...v.course.map(q => q[2])) + 18 + 0.8 * v.maxDrop;
        const xs = v.course.map(q => q[0]), ys = v.course.map(q => q[1]);
        const box = [Math.min(...xs) - corridor, Math.max(...xs) + corridor, Math.min(...ys) - corridor, Math.max(...ys) + corridor];
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) >= edge || Math.abs(y) >= edge || x < box[0] || x > box[1] || y < box[2] || y > box[3]) continue;
            const at = courseAt(v.course, x, y);
            if (at.s > -10 && at.s < end && Math.abs(at.n) < at.hw + 18 + 0.8 * v.maxDrop) mask[j * n + i] = 1;
        }
        return { width: n, height: n, mask };
    },

    /** Levels over the anchor (the river's carved ground at the patch centre). */
    measure(v, groundAt, { anchorM }) {
        if (v.lab) return { ...v, anchorM: 0, measured: true };
        return { ...v, anchorM, measured: true };
    },

    extent(v) { return { below: v.maxDrop + 10, above: v.maxDrop + 14 }; },

    uniforms: ['seed', 'courseCount', 'stepCount', 'weathering', 'prominence', 'natural', 'caveShare', ...ROCK_UNIFORMS],

    pack(v) {
        const nat = v.natural, table = new Float32Array(NATURAL_AT + (nat ? 5 + nat.data.length : 0)), a = v.lab ? 0 : (v.anchorM ?? 0);
        if (nat) { table.set([nat.x, nat.y, nat.step, nat.width, nat.height], NATURAL_AT); table.set(nat.data, NATURAL_AT + 5); }
        const course = v.course.slice(0, COURSE_MAX), steps = v.steps.slice(0, STEP_MAX);
        course.forEach((q, i) => table.set([q[0], q[1], q[2], q[3], q[4] - a, (q[5] ?? q[4]) - a], i * COURSE_FLOATS));
        steps.forEach((st, i) => table.set([st[0], st[1], st[2], st[3] - a, st[4], st[5]], STEPS_AT + i * STEP_FLOATS));
        return { table, uniforms: { seed: v.seed * 7.3, courseCount: course.length, stepCount: steps.length, weathering: v.weathering, prominence: v.prominence ?? 1, natural: nat ? 1 : 0,
            caveShare: v.caveShare ?? 0.12,
            // massive rock, jointed into big blocks (the layered style's even beds read as stripes, owner 2026-12-21)
            ...packRock({ ...v, theme: 1, layer: v.layer ?? 3.2, strata: v.strata ?? 1.5, joints: v.joints ?? 0.6 }, v.seed * 7.3) } };
    },

    views(v) {
        // below the tallest step, looking up at it; and along the gorge from aside and above
        // (along the course by its arc, interpolated: rounded to its 4 m points a view could stand outside a cave)
        const tall = v.steps.reduce((a, b) => (b[2] > a[2] ? b : a)), q = (s) => {
            let i = 0;
            while (i + 2 < v.course.length && v.course[i + 1][3] < s) i++;
            const p = v.course[i], r = v.course[i + 1] ?? p, t = Math.max(0, Math.min(1, (s - p[3]) / Math.max(r[3] - p[3], 1e-6)));
            return { x: p[0] + (r[0] - p[0]) * t, y: p[1] + (r[1] - p[1]) * t, dx: r[0] - p[0], dy: r[1] - p[1], level: p[4] + (r[4] - p[4]) * t - (v.lab ? 0 : v.anchorM ?? 0) };
        };
        const lip = q(tall[0]), below = q(tall[0] + 12 + 1.5 * tall[2]), l = Math.hypot(lip.dx, lip.dy) || 1;
        // in the cave behind the tallest step (where it has one), looking out through the falling water
        // (levels from the step itself: the course's nearest point may be past the brink, in the pool)
        const lipZ = tall[3] - (v.lab ? 0 : v.anchorM ?? 0), pool = lipZ - tall[2], depth = Math.min(7, 2 + 0.3 * tall[2]) * (v.prominence ?? 1);
        const inCave = q(tall[0] + 0.6 - 0.4 * depth), out = q(tall[0] + 15);
        return { cave: { eye: [inCave.x, inCave.y, pool + 0.5 + 1.7], target: [out.x, out.y, pool + 1.8] },
            floor: { eye: [below.x, below.y, below.level + 2.5], target: [lip.x, lip.y, lip.level - 0.4 * tall[2]] },
            bridge: { eye: [lip.x - lip.dy / l * 30 + lip.dx / l * 10, lip.y + lip.dx / l * 30 + lip.dy / l * 10, lip.level + 10], target: [lip.x, lip.y, lip.level - 0.5 * tall[2]] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
// The natural ground (before the channel's carve) at a point, metres over the anchor; the lab has none: the ground.
fn naturalAt(xy: vec2<f32>) -> f32 {
    if (feature.natural < 0.5) { return originalGround(xy); }
    let x0 = featureTable(${NATURAL_AT}u);
    let y0 = featureTable(${NATURAL_AT}u + 1u);
    let st = featureTable(${NATURAL_AT}u + 2u);
    let w = u32(featureTable(${NATURAL_AT}u + 3u));
    let h = u32(featureTable(${NATURAL_AT}u + 4u));
    let g = clamp((xy - vec2<f32>(x0, y0)) / st, vec2<f32>(0.0), vec2<f32>(f32(w) - 1.001, f32(h) - 1.001));
    let i = vec2<u32>(g);
    let f = g - vec2<f32>(i);
    let at = ${NATURAL_AT}u + 5u + i.y * w + i.x;
    return mix(mix(featureTable(at), featureTable(at + 1u), f.x), mix(featureTable(at + w), featureTable(at + w + 1u), f.x), f.y);
}
fn courseAt(i: u32) -> vec4<f32> { let o = i * ${COURSE_FLOATS}u; return vec4<f32>(featureTable(o), featureTable(o + 1u), featureTable(o + 2u), featureTable(o + 3u)); }
fn courseLevel(i: u32) -> f32 { return featureTable(i * ${COURSE_FLOATS}u + 4u); }
fn courseOld(i: u32) -> f32 { return featureTable(i * ${COURSE_FLOATS}u + 5u); }
struct Step { s: f32, len: f32, drop: f32, lip: f32, widen: f32, poolEnd: f32 }
fn stepAt(i: u32) -> Step {
    let o = ${STEPS_AT}u + i * ${STEP_FLOATS}u;
    return Step(featureTable(o), featureTable(o + 1u), featureTable(o + 2u), featureTable(o + 3u), featureTable(o + 4u), featureTable(o + 5u));
}

// Where a point is along the course: s (arc from the cascade's start), n (signed, across), the half width and the
// water's level there, the unit normal across (to the n > 0 side), the gorge's depth (the old level over the water).
// Nearest of every fourth point first, then the segments round it; the course's ends go on straight.
struct FallsAt { s: f32, n: f32, hw: f32, level: f32, across: vec2<f32>, gorge: f32 }
fn fallsFrame(p: FeaturePoint) -> FallsAt {
    let count = u32(feature.courseCount);
    var near = 0u;
    var bestD = 1.0e18;
    for (var i = 0u; i < count; i += 4u) {
        let d = p.pos.xy - courseAt(i).xy;
        if (dot(d, d) < bestD) { bestD = dot(d, d); near = i; }
    }
    var best = FallsAt(0.0, 1.0e9, 1.0, 0.0, vec2<f32>(0.0, 1.0), 0.0);
    let i0 = u32(max(i32(near) - 6, 0));
    let i1 = u32(min(i32(near) + 6, i32(count) - 2));
    for (var i = i0; i <= i1; i++) {
        let a = courseAt(i);
        let b = courseAt(i + 1u);
        let e = b.xy - a.xy;
        var t = dot(p.pos.xy - a.xy, e) / max(dot(e, e), 1.0e-9);
        t = clamp(t, select(0.0, -1.0e9, i == 0u), select(1.0, 1.0e9, i + 2u == count));
        let q = a.xy + e * t;
        let d = length(p.pos.xy - q);
        if (d < abs(best.n)) {
            let across = normalize(vec2<f32>(-e.y, e.x) + vec2<f32>(1.0e-9, 0.0));
            let side = select(-1.0, 1.0, dot(p.pos.xy - q, across) >= 0.0);
            let tc = clamp(t, 0.0, 1.0);
            let level = mix(courseLevel(i), courseLevel(i + 1u), tc);
            best = FallsAt(mix(a.w, b.w, t), side * d, mix(a.z, b.z, tc), level, across, max(mix(courseOld(i), courseOld(i + 1u), tc) - level, 0.0));
        }
    }
    return best;
}

// How far the walls lean back (run over rise) here: upright round the plunge pools, leaning back past each pool's
// widest part until the gorge's sides are slopes that blend into the land (owner 2026-12-21: a short slot at most,
// ending unevenly soon after the wider area below the fall; not a straight walled box). Each side its own rate.
fn fallsLean(at: FallsAt) -> f32 {
    let side = select(-1.0, 1.0, at.n >= 0.0);
    var lean = 0.0;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        if (at.s < st.s) { continue; }
        let span = clamp(st.poolEnd - st.s - st.len, 6.0, 2.5 * st.drop + 12.0);
        // upright round the plunge basin only (its own size, not the whole pool's run to the next lip)
        let away = at.s - st.s - st.len - min(0.6 * span, 0.8 * st.drop + 6.0);
        lean = smoothstep(0.0, 8.0 + 0.4 * st.drop, away);
    }
    let rate = 1.0 + 1.0 * (0.5 + 0.5 * noise3(vec3<f32>(at.s / 30.0, side * 4.0, feature.seed + 61.0)));
    // and here and there round the pools a stretch where the wall has come down into a slope of its own debris
    // (a ring of upright rock all round read as a quarry pit, 2026-12-21)
    let fallen = smoothstep(0.15, 0.55, noise3(vec3<f32>(at.s / 22.0, side * 7.0, feature.seed + 62.0))) * 0.9;
    return max(lean * rate, fallen);
}

// How far a wall stands from the river's line, at a height z (m): the water's half width and a clearance that
// wanders along the course at two scales (each side its own), notched at each lip, bayed round each pool, undercut
// at the water line where the pools scour, and stepping in and out with the beds up the face.
fn fallsWallN(at: FallsAt, z: f32) -> f32 {
    let side = select(-1.0, 1.0, at.n >= 0.0);
    let seed = feature.seed + side * 17.0;
    let w = feature.weathering;
    var clear = 0.9 + 2.2 * (0.5 + 0.5 * noise3(vec3<f32>(at.s / 13.0, 0.5, seed))) + 1.6 * noise3(vec3<f32>(at.s / 41.0, 2.5, seed + 1.0));
    var undercut = 0.0;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        // the lip's notch: hard rock close by the water
        let lip = at.s - st.s;
        // (clear of the falling sheet's edges: hugging them, the rock's facets cut its edges into a sawtooth)
        clear = mix(clear, 0.6 + 0.15 * at.hw + 0.5 * (0.5 + 0.5 * noise3(vec3<f32>(lip, side, seed + 2.0))), exp(-((lip + 1.0) * (lip + 1.0)) / 8.0));
        // the pool's bay, scoured round where the water plunges, easing back by its end
        let into = at.s - st.s - st.len;
        let span = max(st.poolEnd - st.s - st.len, 6.0);
        let bowl = sin(3.14159 * clamp((into + 1.5) / (span + 1.5), 0.0, 1.0)) * exp(-max(into, 0.0) / (8.0 + 3.0 * st.drop));
        // (an amphitheatre: the bay as wide as the fall is tall or more, each side its own)
        let sideK = 0.55 + 0.9 * hash3(vec3<i32>(i32(k), i32(side) + 5, i32(feature.seed) + 51));
        clear += (0.55 + 0.6 * st.widen) * st.drop * bowl * sideK * (0.6 + 0.4 * noise3(vec3<f32>(into / 6.0, side, seed + 3.0)));
        undercut = max(undercut, bowl * (1.0 + 0.12 * st.drop));
    }
    clear = max(clear, 0.3);
    // leaning back with height past the pools
    clear += fallsLean(at) * max(z - at.level - 0.5, 0.0);
    // jointed blocks along the wall, each standing at its own distance from the water (the face not one sweep)
    let blockS = at.s / (4.0 + 3.0 * (0.5 + 0.5 * noise3(vec3<f32>(0.5, side, feature.seed + 11.0)))) + 0.35 * noise3(vec3<f32>(z / 6.0, side, seed + 12.0));
    let blk = floor(blockS);
    // each block its own offset, eased over a fifth of a block (a jump from one to the next drew sawtooth outlines and
    // left slivers between the walls and the gorge's air, 2026-12-21)
    let here = hash3(vec3<i32>(i32(blk), i32(side) + 3, i32(feature.seed)));
    let before = hash3(vec3<i32>(i32(blk) - 1, i32(side) + 3, i32(feature.seed)));
    // (relief in proportion to the walls' height: at a fixed metre or so a 15 m wall was a flat face, 2026-12-21)
    let relief = 1.0 + clamp(at.gorge / 6.0, 0.0, 2.0);
    clear += 1.4 * relief * (mix(before, here, smoothstep(0.0, 0.2, fract(blockS))) - 0.5);
    // the joints between them open into grooves
    let jf = abs(fract(blockS) - 0.5);
    clear += w * 0.9 * relief * smoothstep(0.38, 0.5, jf);
    // undercut at its foot: the softer rock worn back under harder beds (most round the pools)
    let foot = 1.0 - smoothstep(at.level - 0.5, at.level + 2.0 + 0.2 * undercut, z);
    // (at most a couple of metres: 5 m deep under 2 m of rock read as a slot of teeth over a dark floor, 2026-12-21)
    clear += feature.prominence * min(0.4 + 0.8 * undercut, 2.0) * foot * (0.5 + 0.5 * noise3(vec3<f32>(at.s / 7.0, side, seed + 4.0)));
    // beds stepping in and out up the face (each bed its own, its edge rounded)
    let bedH = 1.6 + 1.4 * (0.5 + 0.5 * noise3(vec3<f32>(0.5, side, feature.seed + 5.0)));
    let zb = (z - at.level) / bedH + 0.3 * noise3(vec3<f32>(at.s / 20.0, side, seed + 6.0));
    let bed = floor(zb);
    let f = smoothstep(0.0, 0.25, fract(zb));
    let out0 = hash3(vec3<i32>(i32(bed) - 1, i32(side), i32(feature.seed)));
    let out1 = hash3(vec3<i32>(i32(bed), i32(side), i32(feature.seed)));
    clear += w * 0.9 * relief * (mix(out0, out1, f) - 0.5);
    // joint grooves, upright, here and there
    clear += w * 0.6 * max(0.0, noise3(vec3<f32>(at.s / 3.5, side, seed + 7.0)) - 0.2);
    // At each lip the hard bed stands close beside the falling water, whatever the blocks, bays and leaning add (set
    // back there, the sheet's top stood in the air beside the rock, 2026-12-21)
    var lipW = 0.0;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        let r = (at.s - st.s + 1.0) / (2.5 + 0.1 * st.drop);
        lipW = max(lipW, exp(-r * r));
    }
    clear = mix(clear, 0.5 + 0.12 * at.hw + 0.4 * (0.5 + 0.5 * noise3(vec3<f32>(at.s, side * 3.0, seed + 2.0))), lipW);
    return at.hw + clear;
}

// How much of the gorge is here: where the pools are cut 1-3 m or more under the old level (the river field cuts the
// gorge there, riverField.js gorgeSlope), easing in and out at the cascade's ends. Not by the land's height over the
// water: in a V valley that is metres everywhere, and walls stood along plain reaches as a moat.
fn fallsDeep(at: FallsAt) -> f32 {
    let span = featureTable(u32(feature.courseCount - 1.0) * ${COURSE_FLOATS}u + 3u);
    // (walls only in a gorge clearly deeper than a man: a shallower cut is a dip in the valley floor, turfed; walls
    // from 1-3 m lined every small cascade as a ditch, 2026-12-21)
    return smoothstep(5.0, 9.0, at.gorge) * smoothstep(-8.0, 2.0, at.s) * (1.0 - smoothstep(span - 12.0, span - 1.0, at.s));
}

// The gorge's walls, below zero inside. The river field cuts the gorge as a slot under the old level (riverField.js
// gorgeSlope), but a heightfield draws its sides as a slope a few metres wide (its 2 m raster, the spline it is read
// with): that band is filled back here, its top the ground just beyond it (the field's own bank on the old level), and
// the walls' faces stand in it. Outside the band the drawn ground is left alone, so the walls' top is the land's own
// surface by construction (2026-12-21: walls filled to a natural-ground table stood as slabs on the turf, left the
// field's ramps bare as stretched-texture bands, and differed from the unshaped tiles beside them: white seams).
// The walls' face, below zero in the rock: their distance from the river's line with the weathered relief on it. Walls
// and air both use it, so their boundaries are one surface.
fn fallsFace(p: FeaturePoint, at: FallsAt) -> f32 {
    let w = feature.weathering;
    // (and bulges and hollows a few metres across, in proportion to the wall: without them a 15 m face was a slab)
    let relief = 1.0 + clamp(at.gorge / 6.0, 0.0, 2.0);
    // the rock's own jointing (rock.js, massive): blocks standing out and set back, in proportion to the wall
    var q = p;
    q.bed = -p.pos.z;
    let blocks = (rockAt(q, at.s * sign(at.n + 1.0e-4)).x - 0.5) * feature.strata * relief;
    return fallsWallN(at, p.pos.z) - abs(at.n) + blocks
        + w * (0.35 * relief * noise3(p.pos / 4.5 + feature.seed + 30.0) * bandLimit(4.5, p.cell)
        + 0.25 * noise3(vec3<f32>(at.s / 2.0, at.n / 2.0, p.pos.z / 2.5) + feature.seed) + 0.08 * noise3(p.pos / 0.7 + feature.seed + 4.0) * bandLimit(0.7, p.cell));
}
// (and at least 3 m past the face: a pool's bay set the face back past the band, and the walls thinned to plates)
fn fallsBand(at: FallsAt) -> f32 {
    // (the field's gorge side slope at this depth: riverField.js riverGorgeSlope)
    let slope = min(${RIVER_FIELD.gorgeSlope.toFixed(2)}, max(0.35, 0.05 + 0.12 * at.gorge));
    return max(at.hw + at.gorge / slope + 4.5, fallsWallN(at, at.level + at.gorge + 0.5) + 3.0);
}
fn fallsWalls(p: FeaturePoint, at: FallsAt) -> f32 {
    let deep = fallsDeep(at);
    if (deep <= 0.0) { return 1.0e3; }
    let s = at.s;
    let n = at.n;
    let side = select(-1.0, 1.0, n >= 0.0);
    let band = fallsBand(at);
    // the land beyond the band, at this point's place along the gorge (here and there a block broken down a little)
    // following the hillside's own slope inward to here (held level from the band's edge, a valley side's rim was a
    // horizontal shelf: walls of one height, a box, 2026-12-21)
    let g1 = originalGround(p.pos.xy + at.across * side * (band + 1.0 - abs(n)));
    let g2 = originalGround(p.pos.xy + at.across * side * (band + 4.0 - abs(n)));
    let lat = clamp((g2 - g1) / 3.0, 0.0, 1.2);
    let beyond = g1 - lat * max(band + 1.0 - abs(n), 0.0);
    let bs = s / (4.0 + 3.0 * (0.5 + 0.5 * noise3(vec3<f32>(0.5, side, feature.seed + 11.0))));
    let broken = 0.5 * pow(hash3(vec3<i32>(i32(floor(bs)), i32(side) + 7, i32(feature.seed))), 3.0);
    // (the rim notched and rounded: a straight sharp edge from turf to the upright face read as a box, 2026-12-21)
    let top0 = beyond - 0.5;
    let top = beyond - 0.08 - broken * (1.0 - smoothstep(0.0, 3.0, abs(n) - fallsWallN(at, top0)))
        - (0.6 * max(noise3(vec3<f32>(s / 5.0, n / 5.0, feature.seed + 10.0)), 0.0) + 1.8 * max(noise3(vec3<f32>(s / 17.0, n / 9.0, feature.seed + 14.0)), 0.0))
          // (at the rim only: over the band's whole width the notches dug a trench along the gorge, 2026-12-21)
          * (1.0 - smoothstep(0.0, 3.0, abs(n) - fallsWallN(at, top0)));
    // The rock holds its water: the rim never under the water's level here, nor under a lip's level beside it (notched
    // under the river at the brink, the falling sheet stood in the air over the rock, owner 2026-12-21)
    var hold = at.level + 0.8;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        hold = max(hold, (st.lip + 0.8) * step(abs(at.s - st.s - 0.5 * st.len), 5.0 + 0.5 * st.len) - 1.0e4 * (1.0 - step(abs(at.s - st.s - 0.5 * st.len), 5.0 + 0.5 * st.len)));
    }
    // never more than the gorge took away here (the ground beyond the band, up a hillside, raised the fill into a fin)
    let topHeld = min(max(top, min(hold, beyond)), max(p.ground + at.gorge + 0.5, at.level + 0.8));
    var d = smax(fallsFace(p, at), p.pos.z - topHeld, 1.4);
    d = max(d, abs(n) - band - 1.5);
    d = max(d, at.level - 4.0 - p.pos.z);
    // (No dry-ground cut: the faces stand back from the water's edge, the pools' widening included; cut along the
    // ground's contour at the water, the walls ended in teeth and thin plates, 2026-12-21.)
    return max(d, 3.0 * (0.35 - deep));
}

// The gorge's air, below zero inside: between its walls, over a shelf of rock a little over the water, the field's
// ramp taken away (its 68-degree slope is what tiles can draw; the walls rise from the water, undercut where they are).
// Not in the channel itself, never over the land as it was.
fn fallsAir(p: FeaturePoint, at: FallsAt) -> f32 {
    let deep = fallsDeep(at);
    if (deep <= 0.0) { return 1.0e3; }
    // the shelf broken rock, not a flat strip: lumps of a metre or two, up to half a metre high
    let shelf = at.level + 0.15 + 0.5 * smoothstep(at.hw + 0.5, at.hw + 2.5, abs(at.n))
        + 0.25 * noise3(vec3<f32>(at.s / 3.0, at.n / 3.0, feature.seed + 21.0)) + 0.3 * max(noise3(p.pos / 1.4 + feature.seed + 22.0), 0.0);
    var a = max(-fallsFace(p, at), shelf - p.pos.z);
    // its edge at the water wandering (at a fixed offset from the river's line it drew a straight cut, 2026-12-21)
    a = max(a, at.hw + 0.2 + 0.8 * (0.5 + 0.5 * noise3(vec3<f32>(at.s / 4.0, sign(at.n) * 3.0, feature.seed + 23.0))) - abs(at.n));
    a = max(a, p.pos.z - naturalAt(p.pos.xy) - 0.5);
    return max(a, 4.0 * (0.6 - deep));
}

// Caves behind the falling water, below zero inside: a few falls only (caveShare of them, by each step's seed): the
// softer rock under the lip's hard bed worn back by spray and the pool's eddies into a hollow you can stand in behind
// the sheet. Domed, irregular, 3-7 m deep, its floor a dry ledge over the pool, its roof well under the river's bed
// (owner 2026-12-21: a cave behind the water as a rare extra; most falls go over the top, no hollow).
fn fallsCaveHere(k: u32) -> bool { return hash3(vec3<i32>(i32(k), 41, i32(feature.seed))) < feature.caveShare; }
fn fallsAlcoves(p: FeaturePoint, at: FallsAt) -> f32 {
    var best = 1.0e3;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        if (st.drop < 3.0 || !fallsCaveHere(k)) { continue; }
        let rel = at.s - st.s;
        if (rel < -14.0 || rel > 4.0) { continue; }
        let deep = feature.prominence * min(7.0, 2.0 + 0.3 * st.drop) * (0.7 + 0.5 * hash3(vec3<i32>(i32(k), 5, i32(feature.seed))));
        let pool = st.lip - st.drop;
        let floorZ = pool + 0.5;
        let roof = st.lip - 1.4 - max(1.2, 0.08 * st.drop);
        let height = max(roof - floorZ, 1.5);
        // its mouth at the face under the lip, reaching back under the river (upstream: rel < 0)
        let half = vec3<f32>(0.5 * deep + 0.5, at.hw + 1.2, 0.5 * height);
        let c = vec3<f32>(0.6 - 0.5 * deep, 0.0, floorZ + 0.5 * height);
        let q = (vec3<f32>(rel, at.n, p.pos.z) - c) / half;
        // domed (rounder over, flatter under), its outline broken by the rock's joints
        let qz = select(q.z * 1.6, q.z, q.z > 0.0);
        // round, its outline broken by blocks fallen from it (boxy outlines read as cut, 2026-12-21)
        let r = length(vec3<f32>(q.x, q.y, qz));
        let rough = feature.weathering * (0.9 * noise3(p.pos / 2.6 + feature.seed + f32(k)) + 0.35 * noise3(p.pos / 1.1 + feature.seed + 9.0) * bandLimit(1.1, p.cell));
        var cave = (r - 1.0) * min(half.x, min(half.y, half.z)) + rough;
        // its floor a ledge, not below it
        cave = max(cave, floorZ - p.pos.z + 0.15 * noise3(p.pos / 1.2 + feature.seed + 31.0));
        best = min(best, cave);
    }
    return best;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    let at = fallsFrame(p);
    var solid = min(p.above, fallsWalls(p, at));
    solid = smax(solid, -fallsAir(p, at), 0.25);
    solid = smax(solid, -fallsAlcoves(p, at), 0.6);
    return solid;
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let at = fallsFrame(p);
    // Rock where the surface is this feature's (moved off the ground: a wall's face, the gorge's air, an alcove); the
    // ground's own look elsewhere, steep or not. Wet and dark low on the walls and round the falls.
    let walls = fallsWalls(p, at);
    let alcove = min(-fallsAlcoves(p, at), -fallsAir(p, at));
    // (from the face as drawn, its jointed blocks and weathering included: measured from the plain wall line the
    // block-shifted faces fell outside it and drew as snow with rock showing through, 2026-12-21)
    let edge = -fallsFace(p, at);
    let moved = smoothstep(0.15, 0.6, abs(p.above)) * (1.0 - smoothstep(0.5, 2.0, min(walls, alcove)));
    // Rock on the faces and along their top edge only: the band filled back is the land's own surface, whatever its
    // slope (by the surface's tilt, a valley side's restored top read as slabs of grey rock on the grass, 2026-12-21).
    var rock = moved * (1.0 - smoothstep(0.4, 1.4, edge + 0.5 * noise3(p.pos / 1.5 + feature.seed + 12.0)));
    // the leaning sides the land's own where they lie back (scree and turf), rock where they stay steep
    rock *= 1.0 - min(fallsLean(at), 1.0) * smoothstep(0.3, 0.5, up + 0.1 * noise3(p.pos / 3.0 + feature.seed + 13.0));
    // in the gorge, faces steeper than ~50 degrees are rock whatever lay there (the slope's snow and turf taken onto
    // cliff faces as scraps with sharp edges, 2026-12-21)
    let inGorge = (1.0 - smoothstep(fallsBand(at), fallsBand(at) + 2.0, abs(at.n))) * smoothstep(0.2, 0.6, fallsDeep(at));
    rock = max(rock, inGorge * (1.0 - min(fallsLean(at), 1.0)) * (1.0 - smoothstep(0.55, 0.7, up)));
    // anything near upright is rock: the land's look on it is the terrain's top-down texture, stretched into planks
    rock = max(rock, 1.0 - smoothstep(0.3, 0.5, up));
    // the step's face behind the falling water: the lip's hard bed, rock (the field's ground there drew earth)
    var behind = 0.0;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        let rel = at.s - st.s;
        behind = max(behind, (1.0 - smoothstep(0.45, 0.7, up)) * (1.0 - smoothstep(st.len + 1.0, st.len + 3.0, rel)) * smoothstep(-3.0, -1.0, rel)
            * (1.0 - smoothstep(at.hw + 1.0, at.hw + 2.5, abs(at.n))) * smoothstep(1.0, 2.0, st.drop));
    }
    rock = max(rock, behind);
    var spray = 0.0;
    for (var k = 0u; k < u32(feature.stepCount); k++) {
        let st = stepAt(k);
        spray = max(spray, 1.0 - smoothstep(2.0, 6.0 + 1.5 * st.drop, abs(at.s - st.s - st.len - 1.0)));
    }
    let wet = max(1.0 - smoothstep(at.level + 0.5, at.level + 2.5, p.pos.z), spray);
    // the leaning and fallen sides, where cut, are scree (broken rock), turfing over toward the land's own slopes
    // (wherever the surface was cut: by |above| over a few decimetres, not the moved threshold, which left snow and
    // turf in patches with rock showing through as holes, 2026-12-21)
    let cut = smoothstep(0.05, 0.3, abs(p.above));
    // scree only as the talus at the foot (the draw's loose ground over a whole leaning side read as concrete): above
    // it the land's own cover (turf, snow) lies on the slope
    let apron = 1.0 - smoothstep(at.level + 0.4, at.level + 1.5 + 0.5 * noise3(p.pos / 5.0 + feature.seed + 17.0), p.pos.z);
    let scree = cut * (1.0 - rock) * min(fallsLean(at), 1.0) * apron;
    return vec4<f32>(scree, mix(0.7, 0.2, wet), (1.0 - rock) * (1.0 - 0.85 * scree), 1.0);
}
`,
};
