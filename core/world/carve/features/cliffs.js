// Rock walls for a landform's valley.
//
// The landform (landform.js) has the plateau, benches, floor and talus, and
// lines on which walls stand; its heightfield shows walls as ramps. This cuts
// a strip along each line and puts a wall there, between the same surfaces:
//
//     solid = below the plateau and behind the upper wall
//          or below the bench and behind the lower wall
//          or below the floor
//
// Where the two lines meet it is one wall from the plateau to the floor.

import { NODE, NODE_FLOATS, VALLEY_WGSL, roughness } from '../landform.js';
import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

/** The wall stays within this distance of its line, metres. */
const WALL_REACH = 22;
/** The strip that is cut reaches this far to either side; outside it the land is the heightfield's. */
const STRIP = 30;
/** Walls lower than this stay heightfield, metres. */
const LOWEST = 5;
/** Steps of a wall, as a table over the rock's layers. */
const STEPS_FROM = -100, STEPS = 1024;

const strips = new WeakMap();

/** Nodes set in `f` and those up to `by` away from them. */
function grow(f, n, by) {
    const run = (from, stride) => {
        const to = new Uint8Array(from.length);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const k = stride === 1 ? i : j;
            for (let d = -by; d <= by && !to[j * n + i]; d++) if (k + d >= 0 && k + d < n) to[j * n + i] = from[j * n + i + d * stride];
        }
        return to;
    };
    return run(run(f, 1), n);
}

/** Nodes of the strips (`cut`), and the survey's nodes with NODE.cut set inside them. Once per landform. */
function stripsOf(landform) {
    let s = strips.get(landform);
    if (s) return s;
    const { n, nodes, walls } = landform.survey, near = new Uint8Array(n * n), table = nodes.slice();
    for (const w of walls) for (let i = 0; i < n * n; i++) if (Math.abs(w.distance[i]) < STRIP && w.height[i] > LOWEST) near[i] = 1;
    // Zero on the outermost nodes: there the surface is the ground as drawn.
    const inner = grow(near, n, 1);
    for (let i = 0; i < n * n; i++) table[i * NODE_FLOATS + NODE.cut] = inner[i];
    s = { cut: grow(near, n, 2), table };
    strips.set(landform, s);
    return s;
}

/**
 * How far a wall steps outwards from the top of the layers down to each metre:
 * hard beds of very different thickness stand upright, the soft ones between
 * them step out, most a little and a few a lot.
 */
export function wallSteps(seed) {
    const random = (n) => { const x = Math.sin(n * 127.1 + seed * 311.7) * 43758.5453; return x - Math.floor(x); };
    const out = new Float32Array(STEPS);
    let at = 0, level = 0;
    for (let i = 0; at < STEPS; i++) {
        const hard = 4 + 52 * random(i * 3) ** 2.2, soft = 1.2 + 5 * random(i * 3 + 1) ** 2, step = 0.15 + 1.6 * random(i * 3 + 2) ** 4;
        for (let y = Math.floor(at); y < Math.min(at + hard + soft, STEPS); y++) {
            const t = Math.min(Math.max((y - at - hard) / soft, 0), 1);
            out[y] = level + step * t * t * (3 - 2 * t);
        }
        at = Math.floor(at + hard + soft);
        level += step;
    }
    return out;
}

export const cliffs = {
    id: 'cliffs',
    label: 'Valley cliffs',
    /** Covers the patch; needs a landform. */
    wholePatch: true,
    /** Level parts of it are land. The heightfield shows it too, without help: tileShaper.js leaves it alone. */
    land: true,
    sections: [
        { title: 'Walls', open: true, params: [
            { key: 'buttresses', label: 'Buttresses (m)', value: 12, min: 0, max: 14 },
            { key: 'clefts', label: 'Clefts', value: 0.55, min: 0, max: 1 },
            { key: 'steps', label: 'Steps (m)', value: 4, min: 0, max: 10 },
            { key: 'lean', label: 'Lean back', value: 0.06, min: 0, max: 0.2 },
            { key: 'alcoves', label: 'Alcoves (m)', value: 8, min: 0, max: 14 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters, site }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        if (!site?.landform) return { values: v, notes: ['Cliffs need the valley landform.'], disabled };
        v.landform = site.landform;
        v.sizeM = site.sizeM;
        if (!stripsOf(site.landform).cut.some(Boolean)) notes.push('The landform has no cliffs: raise its Cliffs or Depth.');
        if (latticeMeters < site.landform.survey.step) notes.push(`Cliffs are placed on an ${site.landform.survey.step} m grid: a finer lattice gains nothing.`);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const size = v.landform ? Math.round(v.sizeM / lattice) - 2 : 4, mask = new Uint8Array(size * size);
        if (!v.landform) return { width: size, height: size, mask };
        const { n, step } = v.landform.survey, { cut } = stripsOf(v.landform);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            if (!cut[j * n + i]) continue;
            // Every cell that touches the node. Cell (0, 0) starts one lattice cell from the patch's corner.
            const range = (k) => [Math.max(0, Math.ceil(k * step / lattice) - 2), Math.min(size - 1, Math.floor(k * step / lattice) - 1)];
            const [x0, x1] = range(i), [y0, y1] = range(j);
            for (let b = y0; b <= y1; b++) for (let a = x0; a <= x1; a++) mask[b * size + a] = 1;
        }
        return { width: size, height: size, mask };
    },

    /** Highest and lowest the surface can be over a rectangle, as depths in the rock's layers. */
    layers(v, [ax, ay, bx, by]) {
        const { n, step, top, bottom } = v.landform.survey, half = v.sizeM / 2;
        const range = (a, b) => [Math.max(0, Math.floor((a + half) / step)), Math.min(n - 1, Math.ceil((b + half) / step))];
        const [x0, x1] = range(ax, bx), [y0, y1] = range(ay, by), rough = roughness(v.landform.values.landRough);
        let high = Infinity, low = -Infinity;
        for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) { high = Math.min(high, top[j * n + i]); low = Math.max(low, bottom[j * n + i]); }
        return [high - rough, low + rough];
    },

    uniforms: ['seed', 'half', 'nodes', 'step', 'stepsAt', 'landTalus', 'landRough', 'landSeed', 'lean', 'steps', 'alcoves', 'buttresses', 'clefts', ...ROCK_UNIFORMS],

    pack(v) {
        if (!v.landform) return { table: new Float32Array(1), uniforms: Object.fromEntries(cliffs.uniforms.map(k => [k, 0])) };
        const nodes = stripsOf(v.landform).table, table = new Float32Array(nodes.length + STEPS), { landTalus, landRough, landSeed } = v.landform.values;
        table.set(nodes);
        table.set(wallSteps(v.seed), nodes.length);
        return {
            table,
            uniforms: {
                seed: v.seed * 13.7, half: v.sizeM / 2, nodes: v.landform.survey.n, step: v.landform.survey.step, stepsAt: nodes.length, landTalus, landRough, landSeed,
                lean: v.lean, steps: v.steps, alcoves: v.alcoves, buttresses: v.buttresses, clefts: v.clefts, ...packRock(v, v.seed * 13.7),
            },
        };
    },

    views(v) {
        if (!v.landform) return {};
        const { n, step, walls, nodes } = v.landform.survey, half = v.sizeM / 2, at = (f, q) => f[Math.round(q.y / step) * n + Math.round(q.x / step)];
        const inside = (q) => q.x > 300 && q.y > 300 && q.x < v.sizeM - 300 && q.y < v.sizeM - 300;
        const total = (q) => walls.reduce((a, w) => a + (Math.abs(at(w.distance, q)) < 25 ? at(w.height, q) : 0), 0);
        const node = (q, field) => nodes[(Math.round(q.y / step) * n + Math.round(q.x / step)) * NODE_FLOATS + field];
        const points = walls[1].lines.flatMap(l => l.points.map((p, i) => ({ p, i, line: l.points }))).filter(e => inside(e.p) && total(e.p) > 40);
        if (!points.length) return {};
        const best = (score) => points.reduce((a, b) => (score(b) > score(a) ? b : a));
        // Heights are above the ground at the point, which is where the camera belongs: on the land, not on the ramp.
        const eye = ({ line, i }, along, out, up) => { const q = line[Math.min(Math.max(i + along, 0), line.length - 1)]; return [q.x - half + q.nx * out, q.y - half + q.ny * out, up]; };
        const tall = best(e => total(e.p)), over = best(e => Math.min(node(e.p, NODE.stream), 2) * total(e.p)), stepped = best(e => (at(walls[0].distance, e.p) > 50 ? at(walls[0].height, e.p) + at(walls[1].height, e.p) : 0));
        return {
            overview: { label: 'Overview', eye: eye(tall, -55, 420, 190), target: eye(tall, 10, 20, 60) },
            rim: { label: 'Rim', eye: eye(tall, -22, -36, 9), target: eye(tall, 8, -22, -12) },
            floor: { label: 'Foot of the tallest cliff', eye: eye(tall, -18, 150, 4), target: eye(tall, 6, 30, 70) },
            bridge: { label: 'Close up', eye: eye(tall, -5, 70, 4), target: eye(tall, 3, 32, 22) },
            grazing: { label: node(over.p, NODE.stream) > 1 ? 'Stream over the edge' : 'Stepped side', eye: eye(node(over.p, NODE.stream) > 1 ? over : stepped, 12, 230, 70), target: eye(node(over.p, NODE.stream) > 1 ? over : stepped, 0, 30, 60) },
            far: { label: 'Stepped side', eye: eye(stepped, -60, 380, 120), target: eye(stepped, 12, 0, 20) },
        };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
fn valleyData(i: i32) -> f32 { return featureTable(u32(i)); }
fn valleyInfo() -> ValleyInfo { return ValleyInfo(i32(feature.nodes), feature.step, feature.landTalus, feature.landRough, feature.landSeed); }
${VALLEY_WGSL}

// How much wider than other edges the corner at a wall's foot is rounded.
const FOOT: f32 = 2.6;

fn stepAt(y: f32) -> f32 {
    let x = clamp(y - ${STEPS_FROM}.0, 0.0, ${STEPS - 2}.0);
    let at = u32(feature.stepsAt) + u32(x);
    return mix(featureTable(at), featureTable(at + 1u), fract(x));
}

// Where the wall's face is at this height: metres from its line, towards the
// valley. y: depth in the layers; top and foot: where the wall starts and ends.
fn wallAt(p: FeaturePoint, w: Wall, y: f32, top: f32, foot: f32, stream: f32) -> f32 {
    let high = max(foot - top, 1.0);
    let t = clamp((y - top) / high, 0.0, 1.0);
    let size = smoothstep(4.0, 70.0, high);
    let seed = feature.seed;
    var d = feature.lean * high * (t - 0.6);

    // Buttresses: rounded fronts with sharp clefts between them, which wander on the way down.
    let wide = w.s / 74.0 + 0.30 * noise3(vec3<f32>(w.s / 120.0, y / 90.0, seed)) + 0.25 * noise3(vec3<f32>(w.s / 210.0, 5.0, seed));
    let soft = 0.03 + 0.5 * p.cell / 74.0;
    let a = noise3(vec3<f32>(wide * 1.3, y / 420.0, seed + 3.0));
    let front = min(sqrt(a * a + soft * soft) * 2.3, 1.0);
    d += size * feature.buttresses * (0.55 + 0.75 * noise3(vec3<f32>(w.s / 330.0, y / 300.0, seed + 17.0))) * (pow(front, 0.6) - 0.72);
    let b = noise3(vec3<f32>(w.s / 19.0 + 0.4 * noise3(vec3<f32>(w.s / 40.0, y / 35.0, seed + 1.0)), y / 130.0, seed + 6.0));
    let softer = 0.05 + 0.8 * p.cell / 19.0;
    let ribs = min(sqrt(b * b + softer * softer) * 2.2, 1.0) - 0.62;
    d += size * feature.clefts * 3.2 * ribs * (0.45 + 0.55 * noise3(vec3<f32>(w.s / 130.0, y / 110.0, seed + 9.0))) * bandLimit(19.0, p.cell);
    // Clefts widen into notches at the rim.
    d -= size * size * feature.clefts * 8.0 * pow(1.0 - front, 2.0) * (1.0 - smoothstep(0.0, 0.4, t));
    // Blocks have come off the rim, more in some places than in others.
    let broken = noise3(vec3<f32>(w.s / 41.0, y / 34.0, seed + 19.0)) + 0.25 * noise3(vec3<f32>(w.s / 15.0, y / 16.0, seed + 20.0)) * bandLimit(15.0, p.cell);
    d -= size * size * 5.0 * smoothstep(0.0, 0.8, broken) * (1.0 - smoothstep(4.0, 34.0, y - top)) * bandLimit(41.0, p.cell);

    // Steps at the soft beds: not the same everywhere.
    let bed = y + 3.0 * noise3(vec3<f32>(w.s / 95.0, 1.5, seed));
    let steps = 0.5 * (stepAt(bed - 0.35 * p.cell) + stepAt(bed + 0.35 * p.cell)) - 0.5 * (stepAt(top) + stepAt(foot));
    let here = clamp(0.65 + 0.9 * noise3(vec3<f32>(w.s / 160.0, y / 150.0, seed + 12.0)), 0.0, 1.4);
    d += clamp(size * feature.steps * here * steps * select(1.0, 0.3 * smoothstep(0.0, 0.5, noise3(vec3<f32>(w.s / 60.0, y / 70.0, seed + 25.0))), feature.theme > 0.5), -9.0, 9.0);

    // Alcoves: arched hollows low in the wall, where slabs have come away.
    let u = (w.s + 14.0 * noise3(vec3<f32>(w.s / 37.0, y / 30.0, seed + 15.0))) / 150.0 + 3.7;
    let j = floor(u);
    let chance = hash3(vec3<i32>(i32(j), i32(seed), 21));
    if (chance < 0.24 && feature.alcoves > 0.0) {
        let a1 = hash3(vec3<i32>(i32(j), i32(seed), 22));
        let a2 = hash3(vec3<i32>(i32(j), i32(seed), 23));
        let r = vec2<f32>(0.13 + 0.30 * a1 * a1, (14.0 + 46.0 * a1 * a2) / high);
        let q = vec2<f32>((fract(u) - 0.5) / r.x, (t - 0.80 - 0.15 * a2) / r.y);
        let inside = 1.0 - dot(q, q);
        // The roof is cut sharply, the floor runs out.
        d -= size * feature.alcoves * (0.35 + 0.65 * a1) * sqrt(max(inside, 0.0)) * smoothstep(0.0, 0.35 + p.cell * 0.1, inside);
    }

    d -= 2.0 * min(stream, 3.5) * (1.0 - 0.7 * t) * size;
    let rough = noise3(vec3<f32>(p.pos.xy, 0.6 * p.pos.z) / 9.0 + seed) * bandLimit(9.0, p.cell);
    d += size * 0.9 * rough;
    d -= (rockAt(p, w.s).x - 0.5) * feature.strata * smoothstep(0.0, 15.0, high);
    d += 0.3 * noise3(p.pos * 0.42) * bandLimit(2.4, p.cell) + 0.12 * noise3(p.pos * 0.95) * bandLimit(1.05, p.cell);
    return clamp(d, -${WALL_REACH}.0, ${WALL_REACH}.0);
}

fn featureSolid(p: FeaturePoint) -> f32 {
    let corner = p.pos.xy + feature.half;
    let g = corner / feature.step;
    let cut = smoothstep(0.0, 1.0, valleyLinear(g, ${NODE.cut}));
    if (cut <= 0.0) { return p.above; }
    // Most samples are far above or below every surface, which the survey knows without working them out.
    let i = vec2<i32>(floor(g));
    var top = 1.0e6;
    var bottom = -1.0e6;
    for (var k = 0; k < 4; k++) {
        let q = i + vec2<i32>(k & 1, k >> 1u);
        top = min(top, valleyNode(q, ${NODE.top}));
        bottom = max(bottom, valleyNode(q, ${NODE.bottom}));
    }
    let slack = ${roughness(0)}.0 + ${roughness(1) - roughness(0)}.0 * feature.landRough + max(6.0, 4.0 * p.cell);
    if (p.bed < top - slack) { return top - p.bed; }
    if (p.bed > bottom + slack) { return bottom - p.bed; }
    let v = valleyAt(corner, p.cell);
    // Heights above the three surfaces.
    let plateau = v.shift + v.plateau - p.bed;
    let bench = v.shift + v.bench - p.bed;
    let floor = v.shift + v.floor - p.bed;
    // Edges no sharper than cells of this size can follow: sharper ones come out as teeth.
    let edge = max(1.1, 2.4 * p.cell);
    var solid = floor;
    // The corner at a wall's foot too, but not where there is hardly a wall.
    solid = smin(solid, behind(p, v, v.lower, bench, floor, edge), clamp(0.3 * v.lower.high, 0.01, FOOT * edge));
    solid = smin(solid, behind(p, v, v.upper, plateau, bench, edge), clamp(0.3 * v.upper.high, 0.01, FOOT * edge));
    return mix(p.above, solid, cut);
}

// Below a surface (above: height over it) and behind its wall. foot: height over the surface at the wall's foot.
fn behind(p: FeaturePoint, v: Valley, w: Wall, above: f32, foot: f32, edge: f32) -> f32 {
    if (w.l < -${WALL_REACH}.0 - edge) { return above; }
    // Shortcuts only where the rounding in featureSolid can't tell the difference.
    if (w.l > ${WALL_REACH}.0 + FOOT * edge) { return max(above, w.l - ${WALL_REACH}.0); }
    // Far above it or well below its foot the wall's details don't matter.
    if (above > 6.0 + FOOT * edge) { return above; }
    let y = p.bed;
    return smax(above, w.l - wallAt(p, w, y, y + above, y + max(foot, above + 1.0), v.stream), edge);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let corner = p.pos.xy + feature.half;
    let cut = smoothstep(0.0, 1.0, valleyLinear(corner / feature.step, ${NODE.cut}));
    let v = valleyAt(corner, p.cell);
    let near = min(min(abs(v.shift + v.plateau - p.bed), abs(v.shift + v.bench - p.bed)), abs(v.shift + v.floor - p.bed));
    // Plateau, bench, floor and talus are land, coloured as the heightfield around them.
    let land = (1.0 - smoothstep(0.6 + 0.5 * p.cell, 1.8 + 2.2 * p.cell, near)) * smoothstep(0.38, 0.8, up);
    let s = select(v.lower.s, v.upper.s, abs(v.upper.l) < abs(v.lower.l));
    return vec4<f32>(0.0, rockAt(p, s).y, land, cut);
}
`,
};
