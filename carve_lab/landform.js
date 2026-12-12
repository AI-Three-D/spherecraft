// A stand-in for the land shape that the erosion simulation will provide: a
// valley, so that large features have somewhere to stand. Lab only.
//
// It is stored the way that data might be: on a coarse grid (256 m by
// default), as smooth things from which sharp ones are worked out
// (docs/terrain-geometry-plan.md, "What the erosion data could provide"):
//
//   grid    per node: how far the land lies below the old surface, and how
//           far the rock layers are shifted there;
//   rivers  lines with a bed depth and a width per point. They rebuild the
//           side canyons, which are narrower than a grid cell;
//   layers  hardness by depth in the rock, one function for everywhere.
//
// The layers turn the grid's smooth slopes into benches: the same drop,
// steep through hard rock and gentle through soft. The old surface and the
// valley floor stay where they are.

import { FEATURE_NOISE_WGSL } from './features/noise.wgsl.js';

export const LAYER_STEPS = 512;
const GRID_FLOATS = 2;          // drop, layer shift
const RIVER_FLOATS = 8;         // x, y, bed, half width of one end, then of the other
/** The most that layers are shifted up or down, metres: little enough that every wall passes through several. */
export const maxShift = (depth) => Math.min(80, 0.2 * depth);

export const LANDFORM_PARAMS = [
    { key: 'landShape', label: 'Landform', type: 'select', value: 0, options: [[0, 'as generated'], [1, 'valley']] },
    { key: 'landDepth', label: 'Depth (m)', value: 300, min: 40, max: 600, step: 10, digits: 0 },
    { key: 'landFloor', label: 'Floor (m)', value: 500, min: 60, max: 1500, step: 10, digits: 0 },
    { key: 'landWalls', label: 'Walls (m)', value: 450, min: 100, max: 1200, step: 10, digits: 0 },
    { key: 'landOffset', label: 'Offset', value: 0.28, min: -0.45, max: 0.45 },
    { key: 'landSides', label: 'Side canyons', value: 3, min: 0, max: 6, step: 1, digits: 0 },
    { key: 'landBenches', label: 'Benches', value: 0.7, min: 0, max: 1 },
    { key: 'landCell', label: 'Data cell', type: 'select', value: 256, options: [[128, '128 m'], [256, '256 m'], [512, '512 m']] },
    { key: 'landSeed', label: 'Seed', value: 2, min: 1, max: 99, step: 1, digits: 0 },
];

const smooth = (x) => { const t = Math.min(Math.max(x, 0), 1); return t * t * (3 - 2 * t); };
const random = (n) => { const x = Math.sin(n * 91.7 + 47.3) * 43758.5453; return x - Math.floor(x); };

/**
 * Hardness at a depth below the old surface, -0.5 soft to 1.6 the cap. The
 * erosion simulator's proportions: formations of about 200 m with a hard
 * third, beds of about 40 m inside them, and a cap of up to 150 m.
 */
export function hardness(y, cap) {
    const layer = (p) => { const f = p - Math.floor(p); return -0.5 + 1.3 * smooth(f / 0.05) * (1 - smooth((f - 0.3) / 0.05)); };
    return Math.max((layer(y / 200 + 0.4) + 0.5 * layer(y / 40)) / 1.5, 1.6 * (1 - smooth((y - cap) / 12)));
}

/** @param {object} v   values of LANDFORM_PARAMS. @param {number} sizeM   side of the patch, metres */
export function createLandform(v, sizeM) {
    if (v.landShape !== 1) return null;
    const depth = v.landDepth, cell = v.landCell;
    // The valley runs along x, meandering; side canyons join it.
    const middle = sizeM * (0.5 + v.landOffset), wave = 2 * Math.PI / 2300, bend = Math.min(260, 0.07 * sizeM), phase = random(v.landSeed) * 6.28;
    const centre = (x) => middle + bend * (0.7 * Math.sin(wave * x + phase) + 0.3 * Math.sin(2.3 * wave * x + 2 * phase));
    const rivers = [];
    const line = (points) => { for (let i = 0; i + 1 < points.length; i++) rivers.push(...points[i], ...points[i + 1]); };
    const main = [];
    for (let x = -500; x <= sizeM + 500; x += 80) main.push([x, centre(x) + 0.25 * v.landFloor * Math.sin(x / 310 + phase), depth + 4, 10]);
    line(main);
    for (let i = 0; i < v.landSides; i++) {
        const mouth = sizeM * (i + 0.3 + 0.4 * random(v.landSeed * 7 + i)) / v.landSides, side = i % 2 ? 1 : -1;
        const length = (0.8 + 0.8 * random(v.landSeed * 11 + i)) * (v.landWalls + 500), turn = (random(v.landSeed * 13 + i) - 0.5) * 1.2, points = [];
        for (let k = 0; k <= 10; k++) {
            const t = k / 10, along = t * (length + v.landFloor / 2);
            const x = mouth + Math.sin(turn) * along + 45 * Math.sin(along / 90 + i), y = centre(mouth) + side * Math.cos(turn) * along;
            // From the floor's depth at the mouth up to nothing at the head.
            points.push([x, y, depth * (1 - smooth((t - 0.3) / 0.7)), 14 * (1 - 0.6 * t)]);
        }
        line(points);
    }

    const pad = 3, width = Math.ceil(sizeM / cell) + 1 + 2 * pad, grid = new Float32Array(width * width * GRID_FLOATS);
    for (let j = 0; j < width; j++) {
        for (let i = 0; i < width; i++) {
            const x = (i - pad) * cell, y = (j - pad) * cell, slope = (centre(x + 50) - centre(x - 50)) / 100;
            const d = Math.abs(y - centre(x)) / Math.hypot(1, slope) + 70 * Math.sin(x / 420 + phase) * Math.sin(y / 360);
            grid[(j * width + i) * GRID_FLOATS] = depth * (1 - smooth((d - v.landFloor / 2) / v.landWalls));
            grid[(j * width + i) * GRID_FLOATS + 1] = maxShift(depth) * 0.5 * (Math.sin(x / 1900 + phase) + Math.sin(y / 1500 + 2 * phase));
        }
    }
    return { grid, width, cell, pad, depth, rivers: Float32Array.from(rivers), layers: createLayers(depth, v.landBenches) };
}

/**
 * Tables for redistributing a drop: `ease` is the integral of 1 / steepness
 * over the depth in the rock, `inverse` goes back.
 */
export function createLayers(depth, benches) {
    const from = -maxShift(depth), to = depth + maxShift(depth), dy = (to - from) / (LAYER_STEPS - 1), cap = Math.min(150, 0.35 * depth);
    const ease = new Float32Array(LAYER_STEPS), inverse = new Float32Array(LAYER_STEPS), n = 8;
    let sum = 0;
    for (let i = 1; i < LAYER_STEPS; i++) {
        for (let k = 0; k < n; k++) sum += Math.exp(-1.7 * benches * hardness(from + (i - 1 + (k + 0.5) / n) * dy, cap)) * dy / n;
        ease[i] = sum;
    }
    for (let i = 0, k = 0; i < LAYER_STEPS; i++) {
        const want = sum * i / (LAYER_STEPS - 1);
        while (k < LAYER_STEPS - 2 && ease[k + 1] < want) k++;
        inverse[i] = from + (k + Math.min(Math.max((want - ease[k]) / (ease[k + 1] - ease[k]), 0), 1)) * dy;
    }
    return { from, to, ease, inverse, total: sum };
}

const lookUp = (table, x) => { const t = Math.min(Math.max(x, 0), 1) * (LAYER_STEPS - 1), i = Math.min(Math.floor(t), LAYER_STEPS - 2); return table[i] + (table[i + 1] - table[i]) * (t - i); };

/** The drop after the layers have their say (the CPU twin of layeredDrop below). */
export function layeredDrop(layers, depth, drop, shift) {
    const at = (y) => lookUp(layers.ease, (y - layers.from) / (layers.to - layers.from));
    const t = Math.min(Math.max(drop / depth, 0), 1), top = at(shift), y = lookUp(layers.inverse, (top + t * (at(shift + depth) - top)) / layers.total);
    return Math.min(Math.max(y - shift, 0), depth) + Math.max(drop - depth, 0);
}

/** Everything the shader reads in one array: grid, river lines, ease, inverse. */
export function packLandform(l) {
    const { ease, inverse } = l.layers, data = new Float32Array(l.grid.length + l.rivers.length + 2 * LAYER_STEPS);
    data.set(l.grid, 0);
    data.set(l.rivers, l.grid.length);
    data.set(ease, l.grid.length + l.rivers.length);
    data.set(inverse, l.grid.length + l.rivers.length + LAYER_STEPS);
    return data;
}

/** Uniform words for LandformInfo below. */
export function packLandformInfo(l) {
    const out = new ArrayBuffer(48), i = new Int32Array(out), f = new Float32Array(out);
    i.set([l.width, l.pad, l.grid.length, l.rivers.length / RIVER_FLOATS], 0);
    f.set([l.cell, l.depth, l.layers.from, l.layers.to, l.layers.total], 4);
    return out;
}

export const LANDFORM_WGSL = /* wgsl */`
struct LandformInfo {
    width: i32, pad: i32, riversAt: i32, rivers: i32,
    cell: f32, depth: f32, from_: f32, to_: f32,
    total: f32, pad0: f32, pad1: f32, pad2: f32,
}
@group(0) @binding(1) var<uniform> landform: LandformInfo;
@group(0) @binding(2) var<storage, read> landData: array<f32>;
${FEATURE_NOISE_WGSL}

// Uniform cubic B-spline weights.
fn splineWeights(t: f32) -> vec4<f32> {
    let s = 1.0 - t;
    return vec4<f32>(s * s * s, 3.0 * t * t * t - 6.0 * t * t + 4.0, 3.0 * s * s * s - 6.0 * s * s + 4.0, t * t * t) / 6.0;
}
// Drop and layer shift between the grid's nodes (p in metres from the patch's corner).
fn landGrid(p: vec2<f32>) -> vec2<f32> {
    let g = p / landform.cell + f32(landform.pad);
    let i = clamp(vec2<i32>(floor(g)), vec2<i32>(1), vec2<i32>(landform.width - 3));
    let wx = splineWeights(clamp(g.x - f32(i.x), 0.0, 1.0));
    let wy = splineWeights(clamp(g.y - f32(i.y), 0.0, 1.0));
    var sum = vec2<f32>(0.0);
    for (var y = 0; y < 4; y++) {
        for (var x = 0; x < 4; x++) {
            let at = ((i.y + y - 1) * landform.width + i.x + x - 1) * ${GRID_FLOATS};
            sum += wx[x] * wy[y] * vec2<f32>(landData[at], landData[at + 1]);
        }
    }
    return sum;
}
// The deepest cut of the river lines at p.
fn riverDrop(p: vec2<f32>) -> f32 {
    var drop = 0.0;
    for (var r = 0; r < landform.rivers; r++) {
        let at = landform.riversAt + r * ${RIVER_FLOATS};
        let a = vec4<f32>(landData[at], landData[at + 1], landData[at + 2], landData[at + 3]);
        let b = vec4<f32>(landData[at + 4], landData[at + 5], landData[at + 6], landData[at + 7]);
        let ab = b.xy - a.xy;
        let t = clamp(dot(p - a.xy, ab) / max(dot(ab, ab), 1.0), 0.0, 1.0);
        let q = mix(a, b, t);
        let d = distance(p, q.xy) - q.w;
        // Sides of about 45 degrees before the layers.
        drop = max(drop, q.z - max(d, 0.0) * 1.1);
    }
    return drop;
}
fn layerTable(at: i32, x: f32) -> f32 {
    let t = clamp(x, 0.0, 1.0) * ${LAYER_STEPS - 1}.0;
    let i = min(i32(t), ${LAYER_STEPS - 2});
    let start = landform.riversAt + landform.rivers * ${RIVER_FLOATS} + at * ${LAYER_STEPS} + i;
    return mix(landData[start], landData[start + 1], t - f32(i));
}
fn easeAt(y: f32) -> f32 { return layerTable(0, (y - landform.from_) / (landform.to_ - landform.from_)); }
fn layeredDrop(drop: f32, shift: f32) -> f32 {
    let t = clamp(drop / landform.depth, 0.0, 1.0);
    let top = easeAt(shift);
    let y = layerTable(1, (top + t * (easeAt(shift + landform.depth) - top)) / landform.total);
    return clamp(y - shift, 0.0, landform.depth) + max(drop - landform.depth, 0.0);
}

// Change of height at a point, metres. The coarse data gives the shape; noise
// bends it at scales the data can't hold.
fn landformDelta(p: vec2<f32>) -> f32 {
    let bend = vec2<f32>(noise3(vec3<f32>(p * 0.0045, 1.0)), noise3(vec3<f32>(p * 0.0045, 7.0))) * 38.0
        + vec2<f32>(noise3(vec3<f32>(p * 0.017, 3.0)), noise3(vec3<f32>(p * 0.017, 11.0))) * 11.0;
    let land = landGrid(p + bend);
    // The river itself stays on its line.
    return -layeredDrop(max(land.x, riverDrop(p + 0.5 * bend)), land.y);
}
`;
