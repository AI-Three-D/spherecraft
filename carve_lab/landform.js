// A stand-in for the land shape that the erosion simulation will provide: a
// valley, so that large features have somewhere to stand. Lab only.
//
// What is stored is coarse, as that data may be (docs/terrain-geometry-plan.md):
// a grid (256 m by default) of how far the land lies below its old surface and
// how the rock layers are shifted, side canyons as lines, and streams as
// lines. From it a survey of the patch is made once, on a grid of 8 m: where
// the walls stand, and how high.
//
// The valley's side is built from three surfaces, the plateau, a bench and the
// floor, with a wall on a line between each two:
//
//      plateau ──┐                        plateau ──┐
//                │ upper wall                       │
//       bench    └──────┐          or, where the    │ one wall
//                       │ lower    lines meet       │
//       floor           └────────                   └────────
//
// Where there are no cliffs the land slopes from plateau to floor. In between,
// walls get lower and sink into the slope. The heightfield shows walls as
// steep ramps. features/cliffs.js cuts them out and puts rock there, from the
// same surfaces (VALLEY_WGSL).

import { FEATURE_NOISE_WGSL } from './features/noise.wgsl.js';
import { noise3, smoothstep } from './features/noise.js';
import { blurred, cliffLines } from './features/cliffLines.js';

const GRID_FLOATS = 2;          // coarse grid: drop, layer shift
const LINE_FLOATS = 8;          // x, y, depth, half width of one end, then of the other
/** Metres between the survey's nodes. */
const STEP = 8;
/** The heightfield's ramp in place of a wall reaches this far to either side of its line, metres. */
export const RAMP = 10;
/** Talus is at most this share of the wall above it. */
export const TALUS_SHARE = 0.3;

/** Fields of a survey node, in this order. */
export const NODE = Object.freeze({ slope: 0, floor: 1, shift: 2, cliff: 3, bench: 4, stream: 5, cut: 6, distance1: 7, along1: 8, distance2: 9, along2: 10, top: 11, bottom: 12 });
export const NODE_FLOATS = 13;
/** How far ground detail can lift or lower a surface from the survey's, metres. */
export const roughness = (landRough) => 4 + 4 * landRough;

export const LANDFORM_PARAMS = [
    { key: 'landShape', label: 'Landform', type: 'select', value: 0, options: [[0, 'as generated'], [1, 'valley']] },
    { key: 'landDepth', label: 'Depth (m)', value: 300, min: 40, max: 600, step: 10, digits: 0 },
    { key: 'landFloor', label: 'Floor (m)', value: 500, min: 60, max: 1500, step: 10, digits: 0 },
    { key: 'landWalls', label: 'Walls (m)', value: 450, min: 100, max: 1200, step: 10, digits: 0 },
    { key: 'landOffset', label: 'Offset', value: 0.28, min: -0.45, max: 0.45 },
    { key: 'landOutline', label: 'Outline noise', value: 1, min: 0, max: 2.5 },
    { key: 'landCliffs', label: 'Cliffs', value: 0.75, min: 0, max: 1 },
    { key: 'landBenches', label: 'Benches', value: 0.45, min: 0, max: 1 },
    { key: 'landTalus', label: 'Talus', value: 0.7, min: 0, max: 1 },
    { key: 'landRough', label: 'Ground detail', value: 1, min: 0, max: 2 },
    { key: 'landSides', label: 'Side canyons', value: 3, min: 0, max: 6, step: 1, digits: 0 },
    { key: 'landStreams', label: 'Streams and lakes', value: 2, min: 0, max: 4, step: 1, digits: 0 },
    { key: 'landCell', label: 'Data cell', type: 'select', value: 256, options: [[128, '128 m'], [256, '256 m'], [512, '512 m']] },
    { key: 'landSeed', label: 'Seed', value: 2, min: 1, max: 99, step: 1, digits: 0 },
];

const smooth = (x) => smoothstep(0, 1, x);
const mix = (a, b, t) => a + (b - a) * t;
const random = (n) => { const x = Math.sin(n * 91.7 + 47.3) * 43758.5453; return x - Math.floor(x); };

/** @param {object} v   values of LANDFORM_PARAMS. @param {number} sizeM   side of the patch, metres */
export function createLandform(v, sizeM) {
    if (v.landShape !== 1) return null;
    const depth = v.landDepth, cell = v.landCell;
    // The valley runs along x, meandering; side canyons join it.
    const middle = sizeM * (0.5 + v.landOffset), wave = 2 * Math.PI / 2300, bend = Math.min(260, 0.07 * sizeM), phase = random(v.landSeed) * 6.28;
    const centre = (x) => middle + bend * (0.7 * Math.sin(wave * x + phase) + 0.3 * Math.sin(2.3 * wave * x + 2 * phase));
    const canyons = [], streams = [], mouths = [];
    const add = (to, points) => { for (let i = 0; i + 1 < points.length; i++) to.push(...points[i], ...points[i + 1]); };

    const river = [];
    for (let x = -500; x <= sizeM + 500; x += 40) river.push([x, centre(x) + 0.25 * v.landFloor * Math.sin(x / 310 + phase) + 30 * Math.sin(x / 120 + 2 * phase), 5, 24 + 8 * Math.sin(x / 170)]);
    add(streams, river);

    for (let i = 0; i < v.landSides; i++) {
        const mouth = sizeM * (i + 0.3 + 0.4 * random(v.landSeed * 7 + i)) / v.landSides, side = i % 2 ? 1 : -1;
        const length = (0.8 + 0.8 * random(v.landSeed * 11 + i)) * (v.landWalls + 500), turn = (random(v.landSeed * 13 + i) - 0.5) * 1.2, points = [];
        mouths.push(mouth);
        for (let k = 0; k <= 24; k++) {
            const t = k / 24, d = t * (length + v.landFloor / 2);
            const x = mouth + Math.sin(turn) * d + 55 * Math.sin(d / 120 + i) + 25 * Math.sin(d / 47 + 2 * i), y = centre(mouth) + side * Math.cos(turn) * d;
            // From the floor's depth at the mouth up to nothing at the head.
            points.push([x, y, depth * (1 - smooth((t - 0.3) / 0.7)), 16 * (1 - 0.6 * t)]);
        }
        add(canyons, points);
        // A dry stream in its bed.
        add(streams, points.filter((_, k) => k < 22).map(p => [p[0], p[1], 2.2, 9]));
    }
    // Streams start on the old surface, pass a lake, and go down whatever lies between them and the river.
    for (let i = 0; i < v.landStreams; i++) {
        // Of a few places, the one furthest from side canyons and other streams.
        const places = Array.from({ length: 12 }, (_, k) => sizeM * (0.12 + 0.76 * random(v.landSeed * 17 + i * 31 + k))), gap = (x) => Math.min(sizeM, ...mouths.map(m => Math.abs(m - x)));
        const mouth = places.reduce((a, b) => (gap(b) > gap(a) ? b : a)), side = i % 2 ? -1 : 1, length = v.landFloor / 2 + v.landWalls + 750, points = [];
        mouths.push(mouth);
        for (let d = 0; d <= length; d += 25) points.push([mouth + 38 * Math.sin(d / 95 + i) + 60 * Math.sin(d / 310 + 2 * i), centre(mouth) + side * d, 3.2 - 1.2 * d / length, 13 - 4 * d / length]);
        add(streams, points);
        const lake = points[Math.round((length - 330) / 25)], next = points[Math.round((length - 270) / 25)];
        streams.push(lake[0], lake[1], 7, 60, next[0], next[1], 6, 45);
    }

    const pad = 3, width = Math.ceil(sizeM / cell) + 1 + 2 * pad, grid = new Float32Array(width * width * GRID_FLOATS), shift = Math.min(60, 0.15 * depth);
    for (let j = 0; j < width; j++) {
        for (let i = 0; i < width; i++) {
            const x = (i - pad) * cell, y = (j - pad) * cell, along = (centre(x + 50) - centre(x - 50)) / 100;
            const d = Math.abs(y - centre(x)) / Math.hypot(1, along) + 70 * v.landOutline * Math.sin(x / 420 + phase) * Math.sin(y / 360);
            grid[(j * width + i) * GRID_FLOATS] = depth * (1 - smooth((d - v.landFloor / 2) / v.landWalls));
            grid[(j * width + i) * GRID_FLOATS + 1] = shift * 0.5 * (Math.sin(x / 1900 + phase) + Math.sin(y / 1500 + 2 * phase));
        }
    }
    const l = { values: { ...v }, sizeM, depth, grid, width, cell, pad, canyons: Float32Array.from(canyons), streams: Float32Array.from(streams) };
    l.survey = surveyValley(l);
    return l;
}

// ── The survey ──────────────────────────────────────────────────────────

/** The coarse grid at a point: drop and shift, through cubic splines. */
function gridAt(l, x, y) {
    const weights = (t) => { const s = 1 - t; return [s * s * s / 6, (3 * t * t * t - 6 * t * t + 4) / 6, (3 * s * s * s - 6 * s * s + 4) / 6, t * t * t / 6]; };
    const gx = x / l.cell + l.pad, gy = y / l.cell + l.pad, clampTo = (g) => Math.min(Math.max(Math.floor(g), 1), l.width - 3), i = clampTo(gx), j = clampTo(gy);
    const wx = weights(Math.min(Math.max(gx - i, 0), 1)), wy = weights(Math.min(Math.max(gy - j, 0), 1)), out = [0, 0];
    for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) {
        const at = ((j + b - 1) * l.width + i + a - 1) * GRID_FLOATS, w = wx[a] * wy[b];
        out[0] += w * l.grid[at]; out[1] += w * l.grid[at + 1];
    }
    return out;
}

/** Calls `visit(depth, distance, half width)` for every line whose box comes within `reach(depth, half)` of the point. */
function nearLines(lines, x, y, reach, visit) {
    for (let o = 0; o < lines.length; o += LINE_FLOATS) {
        const dx = lines[o + 4] - lines[o], dy = lines[o + 5] - lines[o + 1], px = x - lines[o], py = y - lines[o + 1];
        const r = reach(Math.max(lines[o + 2], lines[o + 6]), Math.max(lines[o + 3], lines[o + 7]));
        if (Math.min(px, px - dx) > r || Math.max(px, px - dx) < -r || Math.min(py, py - dy) > r || Math.max(py, py - dy) < -r) continue;
        const t = Math.min(Math.max((px * dx + py * dy) / Math.max(dx * dx + dy * dy, 1), 0), 1);
        visit(mix(lines[o + 2], lines[o + 6], t), Math.hypot(px - t * dx, py - t * dy), mix(lines[o + 3], lines[o + 7], t));
    }
}

const CANYON_SIDE = 0.8;        // slope of a side canyon's sides where they are no cliffs

/**
 * Everything the shaders need per node (NODE), and the lines the walls stand on.
 * `top` and `bottom` bound the surface at a node, metres down in the rock's layers.
 */
function surveyValley(l) {
    const { values: v, sizeM, depth } = l, n = Math.round(sizeM / STEP) + 1, nodes = new Float32Array(n * n * NODE_FLOATS), seed = v.landSeed;
    const upper = new Float32Array(n * n), lower = new Float32Array(n * n), gaps = new Float32Array(n * n);
    let floors = new Float32Array(n * n);
    for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
            const x = i * STEP, y = j * STEP, at = j * n + i, o = at * NODE_FLOATS, noise = (size, z) => noise3(x / size, y / size, z + seed);
            // The coarse data bent at scales it can't hold: promontories, coves, and the smaller turns of a wall.
            const bx = v.landOutline * (55 * noise(430, 1) + 34 * noise(190, 2) + 12 * noise(70, 3)), by = v.landOutline * (55 * noise(430, 7) + 34 * noise(190, 8) + 12 * noise(70, 9));
            const [land, shift] = gridAt(l, x + bx, y + by);
            let canyon = 0, bed = 0;
            nearLines(l.canyons, x + 0.6 * bx, y + 0.6 * by, (d, half) => d / CANYON_SIDE + half, (d, distance, half) => {
                const drop = d - Math.max(distance - half, 0) * CANYON_SIDE;
                if (drop > canyon) { canyon = drop; bed = d; }
            });
            // Rounded where a canyon meets the valley.
            const blend = Math.max(50 - Math.abs(land - canyon), 0) / 50, slope = canyon > 0 ? Math.max(land, canyon) + blend * blend * 12.5 * Math.min(1, Math.min(land, canyon) / 25) : land;
            const floor = Math.max(mix(depth, bed, canyon > 0 ? smoothstep(-40, 40, canyon - land) : 0), slope, 1);
            const edge = Math.min(x, y, sizeM - x, sizeM - y), at0 = 0.95 - 1.9 * v.landCliffs;
            // Slowly: the land in front of a wall that gets lower has to rise no faster than it can lie.
            const cliff = v.landCliffs > 0 ? smoothstep(at0 - 0.34, at0 + 0.34, noise(640, 20)) * smoothstep(90, 260, edge) : 0;
            // Share of the side that is bench: none over long stretches, so that the two walls become one.
            const gap = 0.6 * smoothstep(0.75 - 1.5 * v.landBenches, 1.25 - 1.5 * v.landBenches, noise(480, 30));
            let stream = 0;
            nearLines(l.streams, x, y, (_, half) => half, (d, distance, half) => { stream = Math.max(stream, d * (1 - smoothstep(0.15, 1, distance / half))); });
            nodes[o + NODE.slope] = slope; floors[at] = floor; gaps[at] = gap; nodes[o + NODE.shift] = shift; nodes[o + NODE.cliff] = cliff;
            nodes[o + NODE.bench] = Math.min(Math.max(0.5 + 0.42 * noise(700, 40), 0.24), 0.76);
            nodes[o + NODE.stream] = stream;
        }
    }
    // A canyon's floor steps down from one straight piece of its line to the next: smooth that out.
    for (let k = 0; k < 10; k++) floors = blurred(floors, n);
    for (let at = 0; at < n * n; at++) {
        const slope = nodes[at * NODE_FLOATS + NODE.slope], floor = Math.max(floors[at], slope);
        nodes[at * NODE_FLOATS + NODE.floor] = floor;
        upper[at] = slope / floor - 0.5 + gaps[at] / 2;
        lower[at] = slope / floor - 0.5 - gaps[at] / 2;
    }
    const walls = [upper, lower].map((field, number) => cliffLines(field, { n, step: STEP, number }));
    const top = new Float32Array(n * n), bottom = new Float32Array(n * n), height = [new Float32Array(n * n), new Float32Array(n * n)];
    for (let at = 0; at < n * n; at++) {
        const o = at * NODE_FLOATS, [slope, floor, shift, cliff, bench] = nodes.subarray(o, o + 5), [d1, d2] = walls.map(w => w.distance[at]);
        walls.forEach((w, k) => nodes.set([w.distance[at], w.along[at]], o + NODE.distance1 + 2 * k));
        const surface = [0, bench * floor, floor].map(drop => shift + mix(slope, drop, cliff)), near = 30;
        height[0][at] = cliff * bench * floor;
        height[1][at] = cliff * (1 - bench) * floor;
        top[at] = d1 < near ? surface[0] : (d2 < near ? surface[1] - TALUS_SHARE * height[0][at] : surface[2] - TALUS_SHARE * (height[0][at] + height[1][at]));
        bottom[at] = (d2 > -near ? surface[2] : d1 > -near ? surface[1] : surface[0]) + nodes[o + NODE.stream] * 2.5;
        nodes[o + NODE.top] = top[at]; nodes[o + NODE.bottom] = bottom[at];
    }
    return { n, step: STEP, nodes, walls: walls.map((w, k) => ({ ...w, height: height[k] })), top, bottom };
}

// ── GPU ─────────────────────────────────────────────────────────────────

/** Everything the landform's shader reads in one array: survey nodes, stream lines. */
export function packLandform(l) {
    const data = new Float32Array(l.survey.nodes.length + l.streams.length);
    data.set(l.survey.nodes, 0);
    data.set(l.streams, l.survey.nodes.length);
    return data;
}

/** Uniform words for LandformInfo below. */
export function packLandformInfo(l) {
    const out = new ArrayBuffer(32), i = new Int32Array(out), f = new Float32Array(out);
    i.set([l.survey.n, l.survey.nodes.length, l.streams.length / LINE_FLOATS], 0);
    f.set([l.survey.step, l.values.landTalus, l.values.landRough, l.values.landSeed], 4);
    return out;
}

/**
 * The valley's surfaces at a point. Needs valleyData(i) (the survey's nodes)
 * and valleyInfo() from whoever binds them, and the noise helpers.
 */
export const VALLEY_WGSL = /* wgsl */`
struct ValleyInfo { nodes: i32, step: f32, talus: f32, rough: f32, seed: f32 }
struct Wall {
    l: f32,             // metres from the wall's line, towards the valley
    s: f32,             // along it
    high: f32,          // how high it is here
}
// Surfaces as depths below the old one. Each is defined everywhere, also where another one is in front.
struct Valley {
    plateau: f32, bench: f32, floor: f32,
    upper: Wall, lower: Wall,
    shift: f32,         // of the rock's layers
    stream: f32,        // depth of a stream's bed, already in the surfaces
}
fn valleyNode(i: vec2<i32>, field: i32) -> f32 {
    let n = valleyInfo().nodes;
    let c = clamp(i, vec2<i32>(0), vec2<i32>(n - 1));
    return valleyData((c.y * n + c.x) * ${NODE_FLOATS} + field);
}
fn valleyLinear(g: vec2<f32>, field: i32) -> f32 {
    let i = vec2<i32>(floor(g));
    let f = g - floor(g);
    return mix(mix(valleyNode(i, field), valleyNode(i + vec2<i32>(1, 0), field), f.x), mix(valleyNode(i + vec2<i32>(0, 1), field), valleyNode(i + 1, field), f.x), f.y);
}
// How far along a line. It jumps where two lines' areas meet: there the nearest node's side counts.
fn valleyAlong(g: vec2<f32>, field: i32) -> f32 {
    let i = vec2<i32>(floor(g));
    let f = g - floor(g);
    let near = valleyNode(i + vec2<i32>(i32(f.x > 0.5), i32(f.y > 0.5)), field);
    var v = vec4<f32>(valleyNode(i, field), valleyNode(i + vec2<i32>(1, 0), field), valleyNode(i + vec2<i32>(0, 1), field), valleyNode(i + 1, field));
    v = select(vec4<f32>(near), v, abs(v - near) < vec4<f32>(3.0 * valleyInfo().step));
    return mix(mix(v.x, v.y, f.x), mix(v.z, v.w, f.x), f.y);
}
// Loose rock below a wall: cones that run together, lying at about 33 degrees.
fn talusAt(w: Wall, seed: f32) -> f32 {
    // They widen on the way down, so their edges wander with the distance from the wall.
    let s = w.s + 9.0 * noise3(vec3<f32>(w.s / 45.0, max(w.l, 0.0) / 30.0, seed + 1.5));
    let cones = noise3(vec3<f32>(s / 88.0, max(w.l, 0.0) / 260.0, seed + 0.5)) + 0.3 * noise3(vec3<f32>(s / 31.0, max(w.l, 0.0) / 90.0, seed + 5.5));
    let heap = clamp(0.52 + 0.5 * cones + 0.4 * noise3(vec3<f32>(w.s / 230.0, seed, 3.5)), 0.12, 1.0);
    let high = valleyInfo().talus * heap * min(${TALUS_SHARE} * w.high, 52.0);
    return high * pow(clamp(1.0 - max(w.l + 4.0, 0.0) / (1.6 * high + 3.0), 0.0, 1.0), 1.2);
}
// p in metres from the patch's corner; detail finer than cells of this size is left out.
fn valleyAt(p: vec2<f32>, cell: f32) -> Valley {
    let info = valleyInfo();
    let g = p / info.step;
    // Quadratic splines: no creases along the grid.
    let i = vec2<i32>(floor(g + 0.5));
    let f = g - vec2<f32>(i);
    let wx = vec3<f32>(0.5 * (0.5 - f.x) * (0.5 - f.x), 0.75 - f.x * f.x, 0.5 * (0.5 + f.x) * (0.5 + f.x));
    let wy = vec3<f32>(0.5 * (0.5 - f.y) * (0.5 - f.y), 0.75 - f.y * f.y, 0.5 * (0.5 + f.y) * (0.5 + f.y));
    var a = vec4<f32>(0.0);         // slope, floor, shift, cliff
    var b = vec4<f32>(0.0);         // bench, stream, distances
    for (var y = 0; y < 3; y++) {
        for (var x = 0; x < 3; x++) {
            let w = wx[x] * wy[y];
            let q = i + vec2<i32>(x - 1, y - 1);
            a += w * vec4<f32>(valleyNode(q, ${NODE.slope}), valleyNode(q, ${NODE.floor}), valleyNode(q, ${NODE.shift}), valleyNode(q, ${NODE.cliff}));
            b += w * vec4<f32>(valleyNode(q, ${NODE.bench}), valleyNode(q, ${NODE.stream}), valleyNode(q, ${NODE.distance1}), valleyNode(q, ${NODE.distance2}));
        }
    }
    var v: Valley;
    v.shift = a.z;
    v.stream = b.y;
    v.upper = Wall(b.z, valleyAlong(g, ${NODE.along1}), a.w * b.x * a.y);
    v.lower = Wall(b.w, valleyAlong(g, ${NODE.along2}), a.w * (1.0 - b.x) * a.y);
    let sloping = a.w * -a.x + a.x;

    // Ground: broad swells, then lumps. More on slopes and at the foot of walls than on the level.
    let side = clamp(4.0 * (a.x / a.y) * (1.0 - a.x / a.y), 0.0, 1.0);
    let rough = info.rough * (0.35 + 0.65 * side);
    let lumps = rough * (1.9 * noise3(vec3<f32>(p / 47.0, info.seed)) * bandLimit(47.0, cell) + 0.8 * noise3(vec3<f32>(p / 17.0, info.seed + 2.0)) * bandLimit(17.0, cell)
        + 0.3 * noise3(vec3<f32>(p / 6.0, info.seed + 4.0)) * bandLimit(6.0, cell) + 0.1 * noise3(vec3<f32>(p / 2.2, info.seed + 6.0)) * bandLimit(2.2, cell));
    // Gullies run down the slopes between cliffs.
    let near = min(abs(v.upper.l), abs(v.lower.l));
    let s = select(v.lower.s, v.upper.s, abs(v.upper.l) < abs(v.lower.l));
    let wander = 0.35 * noise3(vec3<f32>(p / 40.0, 12.5));
    let rill = abs(noise3(vec3<f32>(s / 34.0 + wander, near / 240.0, info.seed + 8.0))) + 0.4 * abs(noise3(vec3<f32>(s / 13.0 + wander, near / 110.0, info.seed + 9.0)));
    let gullies = info.rough * 7.0 * side * (1.0 - a.w) * max(0.55 - 1.6 * rill, 0.0) * (1.0 - smoothstep(50.0, 100.0, near)) * bandLimit(20.0, cell);
    let all = sloping + v.stream + lumps + gullies;

    v.plateau = all + a.w * 3.5 * exp(min(v.upper.l, 0.0) / 22.0);
    v.bench = all + a.w * b.x * a.y - talusAt(v.upper, info.seed);
    // Under a single wall the talus is that of its whole height.
    var foot = v.lower;
    foot.high += v.upper.high * (1.0 - smoothstep(12.0, 70.0, v.upper.l - v.lower.l));
    v.floor = all + a.w * a.y - talusAt(foot, info.seed + 5.0);
    return v;
}
`;

export const LANDFORM_WGSL = /* wgsl */`
struct LandformInfo { nodes: i32, linesAt: i32, lines: i32, pad0: i32, step: f32, talus: f32, rough: f32, seed: f32 }
@group(0) @binding(1) var<uniform> landform: LandformInfo;
@group(0) @binding(2) var<storage, read> landData: array<f32>;
${FEATURE_NOISE_WGSL}
fn valleyData(i: i32) -> f32 { return landData[i]; }
fn valleyInfo() -> ValleyInfo { return ValleyInfo(landform.nodes, landform.step, landform.talus, landform.rough, landform.seed); }
${VALLEY_WGSL}

// How deep a stream or lake is cut here: finer than the nodes have it.
fn streamAt(p: vec2<f32>) -> f32 {
    var deep = 0.0;
    for (var r = 0; r < landform.lines; r++) {
        let at = landform.linesAt + r * ${LINE_FLOATS};
        let a = vec4<f32>(landData[at], landData[at + 1], landData[at + 2], landData[at + 3]);
        let b = vec4<f32>(landData[at + 4], landData[at + 5], landData[at + 6], landData[at + 7]);
        let ab = b.xy - a.xy;
        let q = mix(a, b, clamp(dot(p - a.xy, ab) / max(dot(ab, ab), 1.0), 0.0, 1.0));
        deep = max(deep, q.z * (1.0 - smoothstep(0.15, 1.0, distance(p, q.xy) / q.w)));
    }
    return deep;
}

// Change of height at a point, metres (p from the patch's corner), for texels of this size.
fn landformDelta(p: vec2<f32>, texel: f32) -> f32 {
    let v = valleyAt(p, texel);
    let bank = 2.5 * vec2<f32>(noise3(vec3<f32>(p / 19.0, 3.5)), noise3(vec3<f32>(p / 19.0, 9.5)));
    let drop = mix(mix(v.plateau, v.bench, smoothstep(-${RAMP}.0, ${RAMP}.0, v.upper.l)), v.floor, smoothstep(-${RAMP}.0, ${RAMP}.0, v.lower.l));
    return v.stream - streamAt(p + bank) - drop;
}
`;
