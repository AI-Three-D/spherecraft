// A butte: what is left of a plateau of hard sandstone over soft shale where the land around has been worn away
// (owner's reference, 2026-12-21: Monument Valley's Mittens). Each part from its process:
//   - the cliff: the hard bed breaks off in slabs along upright joints, so its walls are vertical, fluted by the
//     joints, its plan a block with buttresses and bays; beds of softer sandstone in it wear back a little into
//     recesses at uneven heights; its top bed (the cap) stands out a little over them;
//   - the pedestal: the soft shale under it worn back to a concave talus cone (steep at its top, easing out), gullied
//     straight down its slope, strewn with blocks fallen from the cliff (most and largest near its foot);
//   - here and there a spire: a part of the cliff cut off by a widened joint, standing on the same pedestal (the
//     Mitten's thumb).
// Additive: the feature's solid is the ground's union with the rock and the talus; the insert meshes it, the hole
// takes the terrain away under it. Its rock is its own (red sandstone, in bands by its beds), wherever it stands: it
// belongs in dry plateau country (placement's call). `prominence` scales its height (1 realistic).

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
function hash01(a, b) { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); }

/** Its shape from its controls and seed: cliff and pedestal heights, plan half sizes, the talus' fall, the spire. */
function butteShape(v) {
    const k = clamp(v.prominence ?? 1, 0.3, 2.5), r = (q) => hash01(v.seed * 1.37, q);
    const cliffH = v.height * k, pedH = v.pedestal * cliffH;
    const halfL = v.length / 2, halfW = v.width / 2;
    // the talus' fall: steep at its top (about 35 degrees: 2 pedH / 2L), easing out to the land at 2L
    const L = Math.max(12, pedH / 0.7);
    const spire = v.spire > 0.5;
    const side = r(1) < 0.5 ? -1 : 1;
    return {
        cliffH, pedH, halfL, halfW, L, spire,
        // the spire: beyond one end of the block, a gap of a joint widened (4-10 m) between
        spireX: side * (halfL + (0.12 + 0.06 * r(2)) * halfW + 4 + 6 * r(3)), spireY: (r(4) - 0.5) * 0.6 * halfW,
        spireR: (0.12 + 0.05 * r(5)) * halfW + 3, spireH: cliffH * (0.75 + 0.2 * r(6)),
        // a shoulder: a lower, narrower lobe on one side of the block (the Mitten's palm), or none
        lobe: r(7) < 0.7 ? 1 : 0, lobeX: (r(8) - 0.5) * halfL, lobeY: (r(9) < 0.5 ? -1 : 1) * halfW * (0.55 + 0.2 * r(10)),
    };
}

/** How far it reaches out from its centre, metres: its plan, the spire and the talus to where it has all but run out. */
const reachOf = (v, s = butteShape(v)) => Math.max(s.halfL + (s.spire ? Math.abs(s.spireX) - s.halfL + s.spireR : 0), s.halfW * 1.4) + 2.2 * s.L + 6;

export const butte = {
    id: 'butte',
    label: 'Butte',
    // (no crisp land edge: its talus fades into the plain, a sharp edge drew it pasted on, 2026-12-21)
    crispLand: false,
    sections: [
        { title: 'Butte', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 760, min: 160, max: 1200, step: 8, digits: 0 },
            { key: 'heading', label: 'Long axis (degrees)', value: 20, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'height', label: 'Cliff height (m)', value: 70, min: 15, max: 200, step: 1, digits: 0 },
            { key: 'pedestal', label: 'Pedestal (x cliff height)', value: 0.5, min: 0.1, max: 1.2 },
            { key: 'length', label: 'Length (m)', value: 220, min: 20, max: 400, step: 1, digits: 0 },
            { key: 'width', label: 'Width (m)', value: 110, min: 10, max: 200, step: 1, digits: 0 },
            { key: 'spire', label: 'Spire', type: 'toggle', value: true },
            { key: 'blocks', label: 'Fallen blocks', value: 0.7, min: 0, max: 1 },
            { key: 'weathering', label: 'Weathering', value: 0.7, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
            { key: 'seed', label: 'Seed', value: 5, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        v.patchLength = Math.max(4, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.headingRad = (raw.heading ?? 0) * Math.PI / 180;
        // red sandstone wherever it stands (its own rock, not the province's)
        if (!v.rockColor) v.rockColor = [0.50, 0.21, 0.10];
        // massive sandstone: the layered style's beds and joints in a grid read as brickwork on a butte's walls
        v.theme = 1;
        const room = v.patchLength / 2 - v.margin - 2 * latticeMeters;
        for (let i = 0; i < 24 && reachOf(v) > room; i++) { v.length *= 0.92; v.width *= 0.92; v.height *= 0.94; }
        if (v.length !== raw.length) notes.push(`Scaled to ${v.length.toFixed(0)} x ${v.width.toFixed(0)} m, ${v.height.toFixed(0)} m high to fit the patch.`);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), r = reachOf(v) + lattice, edge = v.patchLength / 2 - v.margin - lattice;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) < edge && Math.abs(y) < edge && Math.hypot(x, y) < r) mask[j * n + i] = 1;
        }
        return { width: n, height: n, mask };
    },

    /** Where it stands: the cliff's foot over the middle of the ground under its plan (the pedestal rises from there; from
     * its lowest fifth, on a slope the pedestal filled the downhill side as a terrace). Flat country is placement's call. */
    measure(v, groundAt) {
        const s = butteShape(v), c = Math.cos(v.headingRad), si = Math.sin(v.headingRad), hs = [];
        for (let a = -1; a <= 1.001; a += 0.25) for (let b = -1; b <= 1.001; b += 0.25) {
            if (a * a + b * b > 1.05) continue;
            const x = a * s.halfL, y = b * s.halfW;
            hs.push(groundAt(c * x - si * y, si * x + c * y));
        }
        hs.sort((p, q) => p - q);
        const base = hs[Math.floor(hs.length * 0.5)], low = hs[0];
        return { ...v, measured: true, baseZ: base, lowZ: low };
    },

    extent(v) {
        const s = butteShape(v), rise = (v.measured ? Math.max(0, v.baseZ - v.lowZ) : 10);
        return { below: 10, above: rise + s.pedH + 1.08 * s.cliffH + 8 };
    },

    uniforms: ['seed', 'cosH', 'sinH', 'halfL', 'halfW', 'cliffH', 'pedH', 'talusL', 'baseZ', 'spire', 'spireX', 'spireY', 'spireR', 'spireH',
        'lobe', 'lobeX', 'lobeY', 'blocks', 'weathering', ...ROCK_UNIFORMS],

    pack(v) {
        const s = butteShape(v);
        return {
            table: new Float32Array(4),
            uniforms: { seed: v.seed * 13.7, cosH: Math.cos(v.headingRad), sinH: Math.sin(v.headingRad), halfL: s.halfL, halfW: s.halfW, cliffH: s.cliffH,
                pedH: s.pedH, talusL: s.L, baseZ: v.baseZ ?? 0, spire: s.spire ? 1 : 0, spireX: s.spireX, spireY: s.spireY, spireR: s.spireR, spireH: s.spireH,
                lobe: s.lobe, lobeX: s.lobeX, lobeY: s.lobeY, blocks: v.blocks, weathering: v.weathering, ...packRock(v, v.seed * 13.7) },
        };
    },

    views(v) {
        const s = butteShape(v), far = reachOf(v) + 120;
        return { floor: { eye: [0, -far, 6], target: [0, 0, s.pedH + 0.5 * s.cliffH] },
            bridge: { eye: [far * 0.6, -far * 0.5, s.pedH + s.cliffH * 1.3], target: [0, 0, s.pedH + 0.4 * s.cliffH] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
// The block's plan, below zero inside (metres, roughly): a squarish oval (its ends blunt, as a block broken along
// joints), a shoulder on one side, buttresses and bays tens of metres across. q: the butte's own frame (x along it).
fn buttePlanCoarse(q: vec2<f32>) -> f32 {
    let s = feature.seed;
    let e = abs(q) / vec2<f32>(feature.halfL, feature.halfW);
    var d = (pow(pow(e.x, 3.5) + pow(e.y, 3.5), 1.0 / 3.5) - 1.0) * min(feature.halfL, feature.halfW);
    if (feature.lobe > 0.5) {
        let r = vec2<f32>(0.42 * feature.halfL, 0.5 * feature.halfW);
        let l = abs(q - vec2<f32>(feature.lobeX, feature.lobeY)) / r;
        d = smin(d, (pow(pow(l.x, 3.0) + pow(l.y, 3.0), 1.0 / 3.0) - 1.0) * min(r.x, r.y), 6.0);
    }
    // buttresses and bays, the block's own scale
    d += 0.07 * feature.halfW * noise3(vec3<f32>(q / (0.6 * feature.halfW + 10.0), s + 1.0)) + 2.2 * noise3(vec3<f32>(q / 17.0, s + 2.0));
    return d;
}
// The spire's plan: a round-cornered column, thinning upward (t: height up the cliff, 0..1).
fn butteSpirePlan(q: vec2<f32>, t: f32) -> f32 {
    if (feature.spire < 0.5) { return 1.0e3; }
    let c = q - vec2<f32>(feature.spireX, feature.spireY);
    return length(c * vec2<f32>(0.85, 1.15)) - feature.spireR * (1.0 - 0.22 * clamp(t, 0.0, 1.0)) + 0.9 * noise3(vec3<f32>(c / 5.0, feature.seed + 3.0));
}
fn butteFrame(xy: vec2<f32>) -> vec2<f32> { return vec2<f32>(feature.cosH * xy.x + feature.sinH * xy.y, -feature.sinH * xy.x + feature.cosH * xy.y); }
fn butteFoot() -> f32 { return feature.baseZ + feature.pedH; }

// The cliffs (block and spire), below zero inside.
fn butteCliff(p: FeaturePoint) -> f32 {
    let q = butteFrame(p.pos.xy);
    let foot = butteFoot();
    let t = (p.pos.z - foot) / feature.cliffH;
    let s = feature.seed;
    let w = feature.weathering;
    // Upright joints: flutes and narrow clefts running the whole height (noise of the plan alone: extruded up the face),
    // softened near the top where the edge is rounded by weathering.
    let flutes = w * (1.3 * noise3(vec3<f32>(q / 6.5, s + 4.0)) + 0.5 * noise3(vec3<f32>(q / 2.3, s + 5.0)) * bandLimit(2.3, p.cell));
    // Softer beds worn back into recesses: their heights uneven, each its own depth.
    let bedZ = (p.pos.z - foot) / 9.0 + 0.35 * noise3(vec3<f32>(q / 60.0, s + 6.0));
    let bi = floor(bedZ);
    let soft = smoothstep(0.62, 0.8, fract(bedZ)) * (1.0 - smoothstep(0.92, 1.0, fract(bedZ))) * hash3(vec3<i32>(i32(bi), i32(s), 31));
    let recess = w * 1.6 * soft * bandLimit(4.0, p.cell);
    // The cap: the top bed stands out over the softer one under it.
    let cap = -1.3 * smoothstep(0.84, 0.9, t) + 0.9 * smoothstep(0.76, 0.84, t) * (1.0 - smoothstep(0.84, 0.9, t));
    let top = foot + feature.cliffH * (1.0 + 0.025 * noise3(vec3<f32>(q / 45.0, s + 7.0)));
    var block = smax(buttePlanCoarse(q) + flutes + recess + cap, p.pos.z - top, 1.2);
    // the spire, as tall as its own top
    let stop = foot + feature.spireH * (1.0 + 0.03 * noise3(vec3<f32>(q / 9.0, s + 8.0)));
    let spire = smax(butteSpirePlan(q, t * feature.cliffH / max(feature.spireH, 1.0)) + 0.6 * flutes + recess, p.pos.z - stop, 1.0);
    let cliff = min(block, spire);
    // down into its pedestal (the talus covers its foot)
    return max(cliff, foot - 8.0 - p.pos.z);
}

// The plan's distance outside the cliffs (block and spire), coarse (no joints): the talus' measure.
fn butteOut(q: vec2<f32>) -> f32 { return min(buttePlanCoarse(q), butteSpirePlan(q, 0.0)); }

// The pedestal's surface at xy over the land there (ground): from a little up the cliff's foot, falling concavely
// to the ground over talusL, gullied straight down its slope.
fn butteTalusH(xy: vec2<f32>, ground: f32, cell: f32) -> f32 {
    let q = butteFrame(xy);
    let d = max(butteOut(q), 0.0);
    let rise = max(butteFoot() + 1.5 - ground, 0.0);
    // gullies: noise stretched along the fall line (radial), deeper on the steep upper slope
    let ang = atan2(q.y / feature.halfW, q.x / feature.halfL);
    let rim = 0.5 * (feature.halfL + feature.halfW) + d;
    let gully = noise3(vec3<f32>(ang * rim / 7.0, d / 28.0, feature.seed + 9.0)) + 0.5 * noise3(vec3<f32>(ang * rim / 3.0, d / 11.0, feature.seed + 10.0));
    // concave, about 35 degrees at its top, down to the land within its reach (talusL x 2): an exponential never
    // got there inside the footprint, whose edge then cut the pedestal off as a table (2026-12-21)
    let fall = pow(1.0 - clamp(d / (2.0 * feature.talusL), 0.0, 1.0), 2.0);
    return ground + rise * fall * (1.0 - 0.06 * feature.weathering * (gully + 0.5) * smoothstep(0.0, 6.0, d))
        + 0.4 * noise3(vec3<f32>(xy / 4.0, feature.seed + 11.0)) * bandLimit(4.0, cell) * fall;
}
fn butteTalus(p: FeaturePoint) -> f32 { return p.pos.z - butteTalusH(p.pos.xy, p.pos.z - p.above, p.cell); }

// Blocks fallen from the cliff: on the talus, most and largest near the foot, each a jointed slab at its own tilt.
fn butteBlocks(p: FeaturePoint) -> f32 {
    if (feature.blocks <= 0.0) { return 1.0e3; }
    let q = butteFrame(p.pos.xy);
    let d0 = max(butteOut(q), 0.0);
    if (d0 > 2.6 * feature.talusL) { return 1.0e3; }
    let cellM = 9.0;
    let g = floor(p.pos.xy / cellM);
    var best = 1.0e3;
    for (var j = -1; j <= 1; j++) {
        for (var i = -1; i <= 1; i++) {
            let c = g + vec2<f32>(f32(i), f32(j));
            let id = vec3<i32>(i32(c.x), i32(c.y), i32(feature.seed));
            let h0 = hash3(id);
            let centre = (c + vec2<f32>(hash3(id + vec3<i32>(0, 0, 7)), hash3(id + vec3<i32>(0, 0, 13)))) * cellM;
            let dc = max(butteOut(butteFrame(centre)), 0.0);
            let chance = feature.blocks * 0.85 * exp(-dc / (0.9 * feature.talusL));
            if (h0 > chance || dc < 0.5) { continue; }
            let size = (1.2 + 3.2 * pow(hash3(id + vec3<i32>(0, 0, 19)), 2.0)) * (0.6 + 0.6 * exp(-dc / feature.talusL));
            // resting on the talus: its height at the block's centre (over the land there)
            let rest = butteTalusH(centre, originalGround(centre), p.cell);
            let rot = 6.2831853 * hash3(id + vec3<i32>(0, 0, 23));
            let cr = cos(rot);
            let sr = sin(rot);
            let rel = p.pos.xy - centre;
            let lq = vec3<f32>(cr * rel.x + sr * rel.y, -sr * rel.x + cr * rel.y, p.pos.z - (rest + 0.25 * size));
            let half = size * vec3<f32>(0.6 + 0.3 * hash3(id + vec3<i32>(0, 0, 29)), 0.45 + 0.25 * hash3(id + vec3<i32>(0, 0, 31)), 0.35 + 0.2 * hash3(id + vec3<i32>(0, 0, 37)));
            let b = abs(lq) - half;
            let box = length(max(b, vec3<f32>(0.0))) + min(max(b.x, max(b.y, b.z)), 0.0) - 0.18 * size;
            best = min(best, box + 0.25 * noise3(p.pos / 1.3 + vec3<f32>(f32(id.x), f32(id.y), 0.0)) * bandLimit(1.3, p.cell));
        }
    }
    return best;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    let talus = butteTalus(p);
    let ground = min(p.above, talus);
    // the cliff's foot sinks into its talus (a soft join, no seam)
    let rock = butteCliff(p);
    return min(smin(ground, rock, 1.5), butteBlocks(p));
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let rock = min(butteCliff(p), butteBlocks(p));
    let talus = butteTalus(p);
    // the talus' own surface (raised over the land) is loose scree and sand; the land beyond it the land's own; the
    // cliffs and blocks rock; the butte's top sandy rock with patches of soil
    let raised = smoothstep(0.3, 1.5, p.above - talus);
    let onRock = 1.0 - smoothstep(-0.2, 0.8, rock);
    let foot = butteFoot();
    let summit = smoothstep(0.85, 0.95, up) * smoothstep(foot + 0.9 * feature.cliffH, foot + 0.97 * feature.cliffH, p.pos.z);
    let patchy = smoothstep(-0.1, 0.4, noise3(p.pos / 6.0 + feature.seed + 14.0));
    // The talus is the cliff's own rubble (red, in streaks down the fall line, paler sand between), fading into the
    // plain over its lowest metres, unevenly (pale uniform sand with a hard edge read as pasted on, 2026-12-21).
    let ragged = 0.8 * noise3(p.pos / 7.0 + feature.seed + 15.0);
    let fade = smoothstep(0.3, 3.5 + ragged, max(p.above, 0.0));
    let land = max((1.0 - onRock) * (1.0 - fade), summit * patchy * 0.6);
    let q2 = butteFrame(p.pos.xy);
    let streak = smoothstep(-0.3, 0.5, noise3(vec3<f32>(atan2(q2.y / feature.halfW, q2.x / feature.halfL) * 30.0, length(q2) / 40.0, feature.seed + 16.0)));
    let loose = (1.0 - onRock) * smoothstep(0.35, 0.7, up) * raised * (1.0 - summit) * mix(0.25, 0.6, 1.0 - streak);
    var q = p;
    q.bed = -p.pos.z;
    return vec4<f32>(loose, rockAt(q, p.pos.x + p.pos.y).y, land, 1.0);
}
`,
};
