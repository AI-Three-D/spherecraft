// A gorge cut into flat or gently rolling ground, closed at both ends, with
// an optional land bridge over it.
//
// The plan of the gorge (centre line, half width, depth along its length) is
// computed here once and handed to the GPU as a table of stations, so the
// hole mask, the views and the mesh all follow the same line. The WGSL adds
// buttresses, undercuts, scree, boulders and the bridge. How the rock breaks is
// rock.js's.
//
// Along the gorge is s, across it l, both in metres; s follows the patch's
// length.
//
// From a landform record (carveSystem.js), three values no control sets:
//   heading   the gorge's direction on the patch, radians from x (in place of `direction`)
//   path      its centre line: STATIONS offsets across, metres (in place of the meander and drift)
//   valley    the floor is measured from the centre line's ground, not from the ground at each point: in a
//             valley the floor lies level across and only falls downstream (measure() reads it from the
//             feature's ground once that is known)

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';
import { noise3 } from './noise.js';

export const STATIONS = 256;
const STRIDE = 8;                    // floats per station, see gorgePlan
/** Widest gorge, rim to rim where the bridge crosses, that can carry a land bridge. */
export const MAX_BRIDGE_SPAN = 32;
/** A bridge is at least this share of its span thick. */
const BRIDGE_THICKNESS_PER_SPAN = 0.1;
const BRIDGE_CLEARANCE = 3;          // metres of air under it, at least

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const smooth = (x) => { const t = clamp(x, 0, 1); return t * t * (3 - 2 * t); };
const random = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

/** Amplitudes of the wall detail, limited so a narrow gorge is not closed by them. */
function wallDetail(v, half) {
    return {
        buttress: v.ruggedness * Math.min(3, 0.16 * half),
        strata: Math.min(v.strata, 0.22 * half),
        gully: v.gullies * Math.min(7, 0.4 * half),
        // The rim slumps back into a rounded shoulder, more where the gorge is wider (a knife edge in the grass reads cut).
        flare: v.rimErosion * Math.min(8, 0.3 * half),
        undercut: v.undercut * Math.min(8, 0.45 * half),
    };
}

/** How far carving can reach beyond the nominal half width. */
function outlineReach(v, half) {
    const d = wallDetail(v, half);
    const atRim = d.gully + d.flare;
    const below = 1.5 * d.undercut + Math.max(0, v.floorWidth - 1) * half;
    return d.buttress * 1.5 + d.strata * 0.9 + 0.7 + Math.max(atRim, below) + 1;
}

const plans = new WeakMap();

/** Where the gorge runs: STATIONS × STRIDE floats and a lookup, in metres. Computed once per resolved set of values. */
export function gorgePlan(v) {
    let plan = plans.get(v);
    if (!plan) plans.set(v, (plan = computePlan(v)));
    return plan;
}

function computePlan(v) {
    const table = new Float32Array(STATIONS * STRIDE);
    const L = v.patchLength, half = v.topWidth / 2;
    const s0 = -L / 2 + v.margin, s1 = L / 2 - v.margin;
    const slack = Math.max(0, v.patchWidth / 2 - v.margin - half - v.reach);
    // Meanders about six widths long, never steeper than about 35 degrees.
    const wave = clamp(6 * v.topWidth, 50, L * 0.8);
    const k = 2 * Math.PI / wave;
    const diagonal = clamp(v.diagonal, -1, 1) * Math.min(slack, 0.35 * L);
    const amp = Math.min((slack - Math.abs(diagonal)) * v.meander, 0.45 / k);
    const ph = [random(v.seed) * 6.283, random(v.seed + 17) * 6.283];
    const ds = L / (STATIONS - 1);
    const along = (values, s) => { const x = clamp((s + L / 2) / ds, 0, STATIONS - 1.001), i = Math.floor(x), f = x - i; return values[i] * (1 - f) + values[i + 1] * f; };
    const centre = v.path ? (s) => along(v.path, s)
        : (s) => diagonal * (2 * s / L) + amp * (0.75 * Math.sin(k * s + ph[0]) + 0.25 * Math.sin(1.93 * k * s + ph[1]));
    for (let i = 0; i < STATIONS; i++) {
        const s = -L / 2 + i * ds;
        const fromStart = s - s0, fromEnd = s1 - s;
        const inside = Math.min(fromStart, fromEnd);
        // Rounded in plan at the ends; beyond them the width goes negative.
        const round = (d, ramp) => { const x = clamp(d / Math.max(1.3 * half, 0.6 * ramp), 0, 1); return Math.sqrt(1 - (1 - x) * (1 - x)); };
        // Variety (landmarks; the lab's gorge has none): the gorge widens into bays and pinches into narrows along its
        // length, and its floor steps; not one width from end to end.
        const vary = v.variety ?? 0;
        const n1 = noise3(s / 140, 1.5, v.seed), n2 = noise3(s / 45, 2.5, v.seed), n3 = noise3(s / 90, 3.5, v.seed);
        const along = vary > 0 ? clamp(1 + vary * (0.45 * n1 + 0.2 * n2) - 0.55 * vary * smooth((n3 - 0.35) / 0.4), 0.35, 1 + 0.7 * vary) : 1 + 0.14 * Math.sin(s * k * 1.37 + ph[1]) - 0.14;
        const width = half * Math.min(round(fromStart, v.startRamp), round(fromEnd, v.endRamp)) * along;
        const depth = v.depth * Math.min(smooth(fromStart / v.startRamp), smooth(fromEnd / v.endRamp)) * (vary > 0 ? clamp(1 + 0.25 * vary * noise3(s / 110, 4.5, v.seed), 0.6, 1.3) : 1);
        const slope = (centre(s + 1) - centre(s - 1)) / 2;
        const bend = centre(s + 1) - 2 * centre(s) + centre(s - 1);
        table.set([centre(s), slope, inside > 0 ? width : inside, inside > 0 ? depth : 0,
            clamp(bend * wave * 0.5, -1, 1), inside, v.floorBase?.[i] ?? 0, 0], i * STRIDE);
    }
    const at = (s) => {
        const x = clamp((s + L / 2) / ds, 0, STATIONS - 1.001), i = Math.floor(x), f = x - i;
        const g = (o) => table[i * STRIDE + o] * (1 - f) + table[(i + 1) * STRIDE + o] * f;
        return { centre: g(0), slope: g(1), half: g(2), depth: g(3), inside: g(5), base: g(6) };
    };
    return { table, at, s0, s1 };
}

/** Patch coordinates (x, y) of gorge coordinates: the gorge runs along x, along y, or at its heading. */
export function toPatch(v, s, across) {
    if (v.heading === undefined) return v.direction === 1 ? [across, s] : [s, across];
    const c = Math.cos(v.heading), n = Math.sin(v.heading);
    return [c * s - n * across, n * s + c * across];
}
/** Gorge coordinates [s, l] of patch coordinates. */
export function toGorge(v, x, y) {
    if (v.heading === undefined) return v.direction === 1 ? [y, x] : [x, y];
    const c = Math.cos(v.heading), n = Math.sin(v.heading);
    return [c * x + n * y, -n * x + c * y];
}
/** Bounds [s0, l0, s1, l1] in gorge coordinates of a patch rectangle [x0, y0, x1, y1]. */
export function gorgeRect(v, rect) {
    const corners = [[rect[0], rect[1]], [rect[2], rect[1]], [rect[0], rect[3]], [rect[2], rect[3]]].map(([x, y]) => toGorge(v, x, y));
    return [Math.min(...corners.map(c => c[0])), Math.min(...corners.map(c => c[1])), Math.max(...corners.map(c => c[0])), Math.max(...corners.map(c => c[1]))];
}

export const gorge = {
    id: 'gorge',
    label: 'Gorge',
    sections: [
        { title: 'Patch', open: true, params: [
            { key: 'patchLength', label: 'Length (m)', value: 192, min: 48, max: 512, step: 8, digits: 0 },
            { key: 'patchWidth', label: 'Width (m)', value: 96, min: 32, max: 256, step: 8, digits: 0 },
            { key: 'direction', label: 'Runs', type: 'select', value: 0, options: [[0, 'along x'], [1, 'along y']] },
            { key: 'trim', label: 'Trim to gorge', type: 'toggle', value: false },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        { title: 'Gorge', open: true, params: [
            { key: 'topWidth', label: 'Rim width (m)', value: 24, min: 4, max: 140, step: 1, digits: 0 },
            { key: 'depth', label: 'Depth (m)', value: 30, min: 3, max: 90, step: 1, digits: 0 },
            { key: 'floorWidth', label: 'Floor / rim', value: 0.55, min: 0.1, max: 1.3 },
            { key: 'wallShape', label: 'V to U', value: 0.6, min: 0, max: 1 },
            { key: 'undercut', label: 'Undercut', value: 0.5, min: 0, max: 1 },
            { key: 'meander', label: 'Meander', value: 0.8, min: 0, max: 1 },
            { key: 'diagonal', label: 'Diagonal', value: 0.15, min: -1, max: 1 },
            { key: 'startRamp', label: 'Start ramp (m)', value: 60, min: 4, max: 200, step: 1, digits: 0 },
            { key: 'endRamp', label: 'End ramp (m)', value: 14, min: 4, max: 200, step: 1, digits: 0 },
        ] },
        { title: 'Land bridge', open: true, params: [
            { key: 'bridge', label: 'Land bridge', type: 'toggle', value: true },
            { key: 'bridgePosition', label: 'Position', value: 0.58, min: 0.15, max: 0.85 },
            { key: 'bridgeWidth', label: 'Width (m)', value: 8, min: 1.5, max: 30, step: 0.5, digits: 1 },
            { key: 'bridgeThickness', label: 'Thickness (m)', value: 4, min: 1, max: 20, step: 0.5, digits: 1 },
            { key: 'bridgeArch', label: 'Arch (m)', value: 6, min: 0, max: 30, step: 0.5, digits: 1 },
            { key: 'bridgeSag', label: 'Worn top (m)', value: 0.8, min: 0, max: 6, step: 0.1, digits: 1 },
            { key: 'bridgeFlare', label: 'Flare at walls', value: 0.6, min: 0, max: 2 },
            { key: 'bridgeSkew', label: 'Skew (°)', value: 10, min: -40, max: 40, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
        { title: 'Walls and floor', params: [
            { key: 'ruggedness', label: 'Buttresses', value: 1, min: 0, max: 2 },
            { key: 'gullies', label: 'Rim gullies', value: 0.5, min: 0, max: 1 },
            { key: 'rimErosion', label: 'Rim erosion', value: 0.5, min: 0, max: 1.5 },
            { key: 'talus', label: 'Scree', value: 0.5, min: 0, max: 1 },
            { key: 'boulders', label: 'Boulders', value: 0.5, min: 0, max: 1 },
        ] },
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        // Whole lattice cells, at least four across: one plain cell at each side.
        const snap = (m) => Math.max(4, Math.round(m / latticeMeters)) * latticeMeters;
        v.patchLength = snap(raw.patchLength);
        v.patchWidth = snap(raw.patchWidth);
        v.margin = latticeMeters + 1;
        // The widest gorge whose carving stays off the rim (at its widest bay where it varies along its length).
        const room = v.patchWidth / 2 - v.margin, widest = 1 + 0.7 * (raw.variety ?? 0);
        let half = raw.topWidth / 2;
        if (half * widest + outlineReach(v, half * widest) > room) {
            let lo = 0, hi = half;
            for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (m * widest + outlineReach(v, m * widest) > room) hi = m; else lo = m; }
            half = Math.max(lo, 1);
            notes.push(`Rim width limited to ${(half * 2).toFixed(0)} m by the patch width.`);
        }
        v.topWidth = half * 2;
        v.reach = outlineReach(v, half);
        const length = v.patchLength - 2 * v.margin;
        const ramps = raw.startRamp + raw.endRamp;
        if (ramps > 0.9 * length) {
            const f = 0.9 * length / ramps;
            v.startRamp = raw.startRamp * f; v.endRamp = raw.endRamp * f;
            notes.push(`Ramps shortened to fit ${length.toFixed(0)} m.`);
        }

        // The bridge, at the gorge's width where it crosses.
        const plan = gorgePlan(v);
        v.bridgeStation = plan.s0 + raw.bridgePosition * (plan.s1 - plan.s0);
        const here = plan.at(v.bridgeStation);
        v.bridgeSpan = here.half * 2;
        const thickness = Math.max(raw.bridgeThickness, v.bridgeSpan * BRIDGE_THICKNESS_PER_SPAN);
        const worn = Math.min(raw.bridgeSag, 0.5 * thickness);
        const refused = v.bridgeSpan > MAX_BRIDGE_SPAN ? `the gorge is ${v.bridgeSpan.toFixed(0)} m wide there; ${MAX_BRIDGE_SPAN} m is the most a bridge can span`
            : here.depth < thickness + BRIDGE_CLEARANCE ? `the gorge is only ${here.depth.toFixed(0)} m deep there`
                : null;
        if (refused) {
            for (const p of gorge.sections.find(s => s.title === 'Land bridge').params) {
                // Position stays live: moving the bridge can be what makes it possible.
                if (p.key !== 'bridge' && p.key !== 'bridgePosition') disabled.add(p.key);
            }
            if (raw.bridge) notes.push(`No land bridge: ${refused}.`);
            v.bridge = false;
        } else if (!raw.bridge) {
            for (const p of gorge.sections.find(s => s.title === 'Land bridge').params) if (p.key !== 'bridge') disabled.add(p.key);
        } else {
            if (thickness > raw.bridgeThickness) notes.push(`Bridge thickened to ${thickness.toFixed(1)} m for its ${v.bridgeSpan.toFixed(0)} m span.`);
            v.bridgeThickness = thickness;
            v.bridgeSag = worn;
            v.bridgeArch = Math.min(raw.bridgeArch, here.depth - thickness - 1);
            v.bridgeWidth = Math.min(raw.bridgeWidth, 0.4 * length);
            if (v.bridgeWidth < raw.bridgeWidth) notes.push(`Bridge width limited to ${v.bridgeWidth.toFixed(0)} m by the gorge's length.`);
        }
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const along = Math.round(v.patchLength / lattice), across = Math.round(v.patchWidth / lattice);
        let [width, height] = v.direction === 1 ? [across, along] : [along, across];
        if (v.heading !== undefined) {
            const c = Math.abs(Math.cos(v.heading)), n = Math.abs(Math.sin(v.heading));
            width = Math.ceil((v.patchLength * c + v.patchWidth * n) / lattice);
            height = Math.ceil((v.patchLength * n + v.patchWidth * c) / lattice);
        }
        const mask = new Uint8Array(width * height).fill(1);
        if (v.trim || v.heading !== undefined) {
            const { table } = gorgePlan(v);
            const keep = v.margin + lattice * 0.75;
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const px = (x + 0.5 - width / 2) * lattice, py = (y + 0.5 - height / 2) * lattice;
                    const [s, l] = toGorge(v, px, py);
                    let d = Infinity;
                    for (let i = 0; i < STATIONS; i += 2) {
                        if (table[i * STRIDE + 2] <= 0) continue;
                        const si = -v.patchLength / 2 + i * v.patchLength / (STATIONS - 1);
                        d = Math.min(d, Math.hypot(s - si, l - table[i * STRIDE]) - table[i * STRIDE + 2] - v.reach);
                    }
                    mask[y * width + x] = d < keep ? 1 : 0;
                }
            }
        }
        return { width, height, mask };
    },

    extent(v, rect = null) {
        // In a valley the floor is below the centre line's ground, and the ground beside it stands higher by up to sideRise.
        const rise = v.valley ? v.sideRise ?? 0 : 0;
        if (!rect) return { below: v.depth + 3 + rise, above: 2 };
        // The deepest station near the rectangle; plain ground where there is none.
        const { table } = gorgePlan(v), step = v.patchLength / (STATIONS - 1);
        const [s0, l0, s1, l1] = gorgeRect(v, rect);
        let depth = -1;
        for (let i = 0; i < STATIONS; i++) {
            const s = -v.patchLength / 2 + i * step, [centre, , half, d] = table.subarray(i * STRIDE, i * STRIDE + 4);
            const r = Math.max(half, 0) + v.reach + 2 * step;
            if (s + r > s0 && s - r < s1 && centre + r > l0 && centre - r < l1) depth = Math.max(depth, d);
        }
        return depth < 0 ? { below: 0, above: 0 } : { below: depth + 3 + rise, above: 2 };
    },

    /**
     * The feature's ground is known (carvedFeature.js prepare): `groundAt(x, y)` metres above the frame's anchor, at
     * metres from the patch centre. A valley gorge's floor is measured from its centre line's ground, made to fall
     * only downstream (s rising: a path runs from upstream), never raised: it can only cut. Returns new values, or
     * null when there is nothing to measure.
     */
    measure(v, groundAt) {
        if (!v.valley) return null;
        const plan = gorgePlan(v), L = v.patchLength, ds = L / (STATIONS - 1);
        const floorBase = new Float32Array(STATIONS);
        let low = Infinity, sideRise = 0;
        for (let i = 0; i < STATIONS; i++) {
            const s = -L / 2 + i * ds, at = plan.at(s), g = groundAt(...toPatch(v, s, at.centre));
            low = Math.min(low, g);
            floorBase[i] = low;
            const reach = Math.max(at.half, 0) + v.reach + 2;
            for (const side of [-1, 1]) sideRise = Math.max(sideRise, groundAt(...toPatch(v, s, at.centre + side * reach)) - low);
        }
        return { ...v, floorBase, sideRise };
    },

    uniforms: ['seed', 'swapAxes', 'halfLength', 'halfTop', 'floorRatio', 'shape', 'undercut', 'reach',
        'buttress', 'gully', 'flare', 'talus', 'boulders',
        'bridge', 'bridgeStation', 'bridgeHalf', 'bridgeThickness', 'bridgeArch', 'bridgeSag', 'bridgeFlare', 'bridgeSkew',
        'bridgeSpan', 'depth', ...ROCK_UNIFORMS, 'axisX', 'axisY', 'valley'],

    pack(v) {
        const half = v.topWidth / 2, d = wallDetail(v, half);
        return {
            table: gorgePlan(v).table,
            uniforms: {
                seed: v.seed * 13.7, swapAxes: v.direction === 1 ? 1 : 0, halfLength: v.patchLength / 2, halfTop: half,
                floorRatio: v.floorWidth, shape: 1 + 5 * v.wallShape * v.wallShape, undercut: d.undercut, reach: v.reach,
                ...packRock({ ...v, strata: d.strata }, v.seed * 13.7), buttress: d.buttress, gully: d.gully, flare: d.flare,
                talus: v.talus * Math.min(0.3 * v.depth, 0.45 * half), boulders: v.boulders,
                bridge: v.bridge ? 1 : 0, bridgeStation: v.bridgeStation, bridgeHalf: v.bridgeWidth / 2, bridgeThickness: v.bridgeThickness,
                bridgeArch: v.bridgeArch, bridgeSag: v.bridgeSag, bridgeFlare: v.bridgeFlare, bridgeSkew: Math.tan(v.bridgeSkew * Math.PI / 180),
                bridgeSpan: v.bridgeSpan, depth: v.depth,
                axisX: v.heading === undefined ? 1 : Math.cos(v.heading), axisY: v.heading === undefined ? 0 : Math.sin(v.heading),
                valley: v.valley ? 1 : 0,
            },
        };
    },

    views(v) {
        const plan = gorgePlan(v);
        const point = (s, h, side = 0) => { const a = plan.at(s); return [...toPatch(v, s, a.centre + side * a.half), h]; };
        const span = plan.s1 - plan.s0, b = v.bridgeStation;
        const near = v.bridge ? b : (plan.s0 + plan.s1) / 2;
        const back = Math.max(18, Math.min(0.3 * span, v.topWidth * 1.5));
        const floor = (s) => -plan.at(s).depth;
        return {
            floor: { label: 'Gorge floor', eye: point(near - back, floor(near - back) + Math.min(5, 0.3 * v.depth)), target: point(near + 4, floor(near) + 0.55 * v.depth) },
            bridge: { label: v.bridge ? 'Land bridge' : 'Along the rim', eye: point(near - back, 6, 0.35), target: point(near, v.bridge ? -4 : -0.4 * v.depth) },
        };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
struct Station {
    centre: f32, slope: f32, half: f32, depth: f32, bend: f32, inside: f32,
    base: f32,        // a valley gorge's floor is measured from here (its centre line's ground, falling only downstream)
}
fn stationAt(s: f32) -> Station {
    let x = clamp((s + feature.halfLength) / (2.0 * feature.halfLength) * ${STATIONS - 1}.0, 0.0, ${STATIONS - 1}.0 - 0.001);
    let i = u32(x) * ${STRIDE}u;
    let f = fract(x);
    var st: Station;
    st.centre = mix(featureTable(i), featureTable(i + ${STRIDE}u), f);
    st.slope = mix(featureTable(i + 1u), featureTable(i + ${STRIDE + 1}u), f);
    st.half = mix(featureTable(i + 2u), featureTable(i + ${STRIDE + 2}u), f);
    st.depth = mix(featureTable(i + 3u), featureTable(i + ${STRIDE + 3}u), f);
    st.bend = mix(featureTable(i + 4u), featureTable(i + ${STRIDE + 4}u), f);
    st.inside = mix(featureTable(i + 5u), featureTable(i + ${STRIDE + 5}u), f);
    st.base = mix(featureTable(i + 6u), featureTable(i + ${STRIDE + 6}u), f);
    return st;
}

// What the gorge's heights are measured from: the original ground here, or in a valley the centre line's.
fn gorgeBase(p: FeaturePoint, st: Station) -> f32 { return select(p.ground, st.base, feature.valley > 0.5); }

// A point in the gorge's own coordinates.
struct GorgePoint {
    s: f32,           // along
    l: f32,           // across, signed
    st: Station,
}
fn gorgePoint(p: vec2<f32>) -> GorgePoint {
    let r = select(p, p.yx, feature.swapAxes > 0.5);
    let q = vec2<f32>(feature.axisX * r.x + feature.axisY * r.y, feature.axisX * r.y - feature.axisY * r.x);
    // One Newton step to the nearest station on the centre line.
    var g: GorgePoint;
    let st = stationAt(q.x);
    let off = q.y - st.centre;
    g.s = q.x + off * st.slope / (1.0 + st.slope * st.slope);
    g.st = stationAt(g.s);
    let d = q - vec2<f32>(g.s, g.st.centre);
    g.l = length(d) * sign(off + 1.0e-6);
    return g;
}

// Floor height below the original ground.
fn gorgeFloor(s: f32, l: f32, st: Station, cell: f32) -> f32 {
    let floorHalf = max(st.half * feature.floorRatio + 0.5 * feature.undercut, 0.5);
    let x = abs(l) / floorHalf;
    let sideSeed = feature.seed + select(0.0, 31.0, l > 0.0);
    let heap = clamp(0.65 + 0.9 * noise3(vec3<f32>(s * 0.045, sideSeed, 0.5)), 0.1, 1.4);
    let full = clamp(st.depth / max(feature.depth, 1.0), 0.0, 1.0);
    let scree = feature.talus * heap * full * smoothstep(0.3, 1.15, x);
    let channel = 0.7 * full * (1.0 - smoothstep(0.0, 0.45, x + 0.25 * noise3(vec3<f32>(s * 0.06, feature.seed, 9.0))));
    let bumps = 0.5 * noise3(vec3<f32>(s, l, feature.seed) * 0.16) * bandLimit(6.0, cell)
        + 0.18 * noise3(vec3<f32>(s, l, feature.seed) * 0.5) * bandLimit(2.0, cell);
    return -st.depth + scree - channel + bumps * full;
}

// Boulders on the floor: rounded blocks on a jittered grid, most of them near
// the walls they fell from. Distance, below zero inside.
fn boulders(g: GorgePoint, v: f32, cell: f32, spacing: f32, smallest: f32, largest: f32) -> f32 {
    let base = floor(vec2<f32>(g.s, g.l) / spacing);
    var best = 1.0e3;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            let id = vec2<i32>(base) + vec2<i32>(x, y);
            let seed = i32(feature.seed + spacing * 10.0) * 4;
            let r0 = hash3(vec3<i32>(id, seed));
            let side = clamp(abs(f32(id.y) + 0.5) * spacing / max(g.st.half * feature.floorRatio, 1.0), 0.0, 1.0);
            if (r0 > feature.boulders * (0.45 + 0.75 * side)) { continue; }
            let r1 = hash3(vec3<i32>(id, seed + 1));
            let r2 = hash3(vec3<i32>(id, seed + 2));
            let r3 = hash3(vec3<i32>(id, seed + 3));
            let radius = mix(smallest, largest, r1 * r1 * r1);
            if (radius < 0.9 * cell) { continue; }
            let centre = (vec2<f32>(id) + 0.2 + 0.6 * vec2<f32>(r2, r3)) * spacing;
            var d = vec3<f32>(vec2<f32>(g.s, g.l) - centre, v - gorgeFloor(centre.x, centre.y, g.st, 4.0) - radius * 0.25);
            let angle = r0 * 40.0;
            let cs = cos(angle);
            let sn = sin(angle);
            d = vec3<f32>(cs * d.x - sn * d.y, sn * d.x + cs * d.y, d.z) / (radius * vec3<f32>(1.25, 0.95, 0.75));
            d.z += 0.35 * d.x * (r2 - 0.5);
            let q = d * d;
            best = min(best, (sqrt(sqrt(dot(q, q))) - 1.0) * radius * 0.8);
        }
    }
    return best;
}

// The land bridge: below zero inside its rock.
fn landBridge(p: FeaturePoint, g: GorgePoint, v: f32, layers: vec2<f32>) -> f32 {
    let wide = max(0.5 * feature.bridgeSpan, 1.0);
    let a = g.s - feature.bridgeStation + g.l * feature.bridgeSkew;
    let b = min(abs(g.l) / wide, 1.5);
    let b2 = min(b * b, 1.0);
    // Never thinner than a mesh of this cell size can show.
    let thickness = max(feature.bridgeThickness, 1.6 * p.cell);
    let under = thickness + feature.bridgeArch * (1.0 - sqrt(1.0 - b2 * 0.999));
    let rough = 0.18 * feature.bridgeHalf * noise3(vec3<f32>(p.pos.xy * 0.11, feature.seed + 5.0)) * bandLimit(9.0, p.cell);
    let lower = clamp(-v / under, 0.0, 1.0);
    let half = max(feature.bridgeHalf * (1.0 + feature.bridgeFlare * b2 * b2) * (1.0 - 0.22 * lower) + rough, 0.8 * p.cell)
        - (layers.x - 0.5) * min(feature.strata, 0.35 * feature.bridgeHalf);
    let bumps = 0.7 * noise3(p.pos * 0.23 + feature.seed) * bandLimit(4.0, p.cell);
    let below = -v - under - bumps * min(1.0, 0.2 * thickness);
    let top = p.above + feature.bridgeSag * (1.0 - b2) * (1.0 + 0.3 * noise3(vec3<f32>(p.pos.xy * 0.2, 2.0)));
    let round = clamp(0.35 * thickness, 0.5, 2.0);
    let body = smax(abs(a) * 0.95 - half, below, round);
    return select(body, smax(body, top, 0.8), feature.bridgeSag > 0.05);
}

// The gorge's air: below zero inside it.
fn gorgeVoid(p: FeaturePoint, g: GorgePoint) -> f32 {
    let st = g.st;
    let v = p.pos.z - gorgeBase(p, st);                         // height above the original ground
    let depth = max(st.depth, 0.5);
    let t = clamp(-v / depth, 0.0, 1.0);
    let ends = clamp(st.half / (0.6 * feature.halfTop), 0.0, 1.0);
    let side = sign(g.l);
    let layers = rockAt(p, g.s + 50.0 * side);

    // Outline by height: V to U, cut under towards the bottom, most on the outside of bends.
    var half = max(st.half, 0.0) * mix(1.0, feature.floorRatio, pow(t, feature.shape));
    let bend = clamp(0.65 - 0.5 * side * st.bend + 0.7 * noise3(vec3<f32>(g.s * 0.03, side * 7.0, feature.seed)), 0.0, 1.5);
    half += ends * feature.undercut * bend * smoothstep(0.2, 0.75, t) * (1.0 - 0.5 * smoothstep(0.85, 1.0, t));
    // Buttresses and bays, then finer rock.
    let wall = p.pos * vec3<f32>(1.0, 1.0, 0.35);
    half += ends * feature.buttress * (noise3(wall * 0.055 + feature.seed) * bandLimit(18.0, p.cell)
        + 0.5 * noise3(wall * 0.13 - feature.seed) * bandLimit(7.5, p.cell));
    half += ends * (layers.x - 0.6) * feature.strata * smoothstep(0.0, 1.2, -v);
    half += ends * min(1.0, 0.2 * st.half) * (0.45 * noise3(p.pos * 0.42) * bandLimit(2.4, p.cell) + 0.2 * noise3(p.pos * 0.95) * bandLimit(1.05, p.cell));
    // Gullies notch the rim; soil slumps back from the edge.
    let notch = 1.0 - abs(noise3(vec3<f32>(g.s * 0.042, side * 3.0 + feature.seed, 1.5)) * 1.6);
    let n2 = max(notch, 0.0) * max(notch, 0.0);
    half += ends * feature.gully * n2 * n2 * bandLimit(10.0, p.cell) * (1.0 - smoothstep(0.0, 0.55, t));
    half += ends * feature.flare * exp(min(v, 0.0) / max(0.8 * feature.flare, 0.4));

    // Never narrower than a mesh of this cell size can show.
    half = select(min(st.half, 0.0), max(half, 0.8 * p.cell * ends), st.half > 0.0);
    let across = abs(g.l) - half;
    var air = smax(across, gorgeFloor(g.s, g.l, st, p.cell) - v, 1.2);
    if (feature.boulders > 0.0 && v < -st.depth + feature.talus * 1.4 + 4.0 && st.depth > 2.5) {
        air = max(air, -boulders(g, v, p.cell, 4.8, 0.6, 2.4));
        air = max(air, -boulders(g, v, p.cell, 2.1, 0.45, 0.8));
    }
    if (feature.bridge > 0.5 && abs(g.s - feature.bridgeStation) < 4.0 * feature.bridgeHalf + 2.0 * p.cell + abs(g.l) + 4.0) {
        air = smax(air, -landBridge(p, g, v, layers), 1.0);
    }
    return air;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    let g = gorgePoint(p.pos.xy);
    if (abs(g.l) > feature.halfTop + feature.reach + 1.5 || g.st.inside < -1.5) {
        return p.above;
    }
    // Most samples are nowhere near a surface: settle those from bounds on
    // the detail, without evaluating any noise.
    let st = g.st;
    let v = p.pos.z - gorgeBase(p, st);
    let across = abs(g.l);
    if (v < -st.depth - 2.5) { return max(p.above, v + st.depth + 1.5); }
    if (st.half > 2.0) {
        let t = clamp(-v / max(st.depth, 0.5), 0.0, 1.0);
        let nominal = st.half * mix(1.0, feature.floorRatio, pow(t, feature.shape));
        let detail = 1.5 * feature.buttress + 0.9 * feature.strata + 0.7;
        let widest = nominal + detail + select(0.0, 1.5 * feature.undercut, t > 0.2)
            + select(0.0, feature.gully, t < 0.55) + feature.flare * exp(min(v, 0.0) / max(0.8 * feature.flare, 0.4));
        let shown = max(widest, 0.8 * p.cell);
        if (across > shown + 1.5) { return max(p.above, shown - across); }
        let onBridge = feature.bridge > 0.5 && abs(g.s - feature.bridgeStation) < 4.0 * feature.bridgeHalf + 2.0 * p.cell + across + 4.0;
        if (!onBridge && across < nominal - detail - 1.5 && v > -st.depth + 1.4 * feature.talus + 4.0) {
            return max(p.above, 1.0);
        }
    }
    return smax(p.above, -gorgeVoid(p, g), 1.0);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let g = gorgePoint(p.pos.xy);
    let v = p.pos.z - gorgeBase(p, g.st);
    let lift = v - gorgeFloor(g.s, g.l, g.st, p.cell);
    let loose = (1.0 - smoothstep(0.25, 0.9, lift)) * smoothstep(0.35, 0.65, up);
    return vec4<f32>(loose, rockAt(p, g.s + 50.0 * sign(g.l)).y, 0.0, 0.0);
}
`,
};
