// A field of rock knobs: where the hill's rock comes through its soil in many places, a few hundred metres of ground
// with dozens of small outcrops and the blocks fallen from them (the common tier: owner, 2026-12-20, "several spots to
// dozens of spots in 100 m to a few hundred metres", in some areas). Each knob is the tor edge's rule small
// (formation.js 'tor'): one body of the land's rock, its top partly the ground's, cut by a joint or two into blocks,
// soil banked into its foot. Where: the patch's convex places (knolls, brows, crests: where soil creeps off first and
// the rock stays at the surface), chosen in measure() from the ground itself, the biggest knobs on the most convex.
// Additive: one insert for the field, its hole only round each knob.

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

const MAX_KNOBS = 24, KNOB_FLOATS = 8;   // x, y, half length, half width, height, footing, turn, seed

function hash01(a, b) { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); }

/** How far round a knob its field reaches (its blocks, its soil), metres. */
const reachOf = (k) => Math.max(k.along, k.across) * 1.3 + 8;

export const knobs = {
    id: 'knobs',
    // its land share is decided (turf on rock): drawn with a sharp edge (insertDraw.wgsl.js)
    crispLand: true,
    label: 'Rock knobs (a field)',
    sections: [
        { title: 'Knobs', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 224, min: 64, max: 400, step: 8, digits: 0 },
            { key: 'count', label: 'Knobs', value: 18, min: 1, max: MAX_KNOBS, step: 1, digits: 0 },
            { key: 'size', label: 'Largest half length (m)', value: 9, min: 2, max: 24, step: 0.5, digits: 1 },
            { key: 'height', label: 'Tallest (m)', value: 5, min: 1, max: 16, step: 0.5, digits: 1 },
            { key: 'jointAngle', label: 'Joints run (degrees)', value: 30, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'spacing', label: 'Joint spacing (m)', value: 3.5, min: 1.5, max: 10, step: 0.5, digits: 1 },
            { key: 'blocks', label: 'Fallen blocks', value: 0.6, min: 0, max: 1 },
            { key: 'weathering', label: 'Weathering', value: 0.8, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
            { key: 'seed', label: 'Seed', value: 5, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw };
        v.patchLength = Math.max(8, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.jointRad = (raw.jointAngle ?? 0) * Math.PI / 180;
        v.count = Math.min(MAX_KNOBS, Math.max(1, Math.round(raw.count)));
        return { values: v, notes: [], disabled: new Set() };
    },

    /** Before measuring: the whole patch (where knobs may be); after: round each knob only. */
    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), edge = v.patchLength / 2 - v.margin - lattice;
        const ks = v.knobs ?? null;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) >= edge || Math.abs(y) >= edge) continue;
            if (!ks) { mask[j * n + i] = 1; continue; }
            for (const k of ks) if (Math.hypot(x - k.x, y - k.y) < reachOf(k) + lattice) { mask[j * n + i] = 1; break; }
        }
        return { width: n, height: n, mask };
    },

    /**
     * The knobs: on a grid over the patch, how convex the ground is (its height over the mean of a ring round it);
     * the most convex places first, each knob as big as its place is convex (and the field's largest allows), none
     * crowding another, none on ground too steep (cliffs are other features') or too flat to shed its soil.
     */
    measure(v, groundAt) {
        const k = Math.max(0.3, v.prominence ?? 1), r = (i) => hash01(v.seed * 3.1 + 7, i);
        const step = 6, ring = 12, half = v.patchLength / 2 - v.margin - 2;
        const places = [];
        for (let y = -half + ring; y <= half - ring; y += step) for (let x = -half + ring; x <= half - ring; x += step) {
            const jx = x + (r(x * 0.37 + y * 1.91) - 0.5) * step, jy = y + (r(x * 1.13 - y * 0.71 + 5) - 0.5) * step;
            const g = groundAt(jx, jy);
            let mean = 0;
            for (let a = 0; a < 8; a++) mean += groundAt(jx + ring * Math.cos(a * Math.PI / 4), jy + ring * Math.sin(a * Math.PI / 4)) / 8;
            const slope = Math.hypot(groundAt(jx + 3, jy) - groundAt(jx - 3, jy), groundAt(jx, jy + 3) - groundAt(jx, jy - 3)) / 6;
            // Not on steep ground (bare rock already there: knobs vanish into it; cliffs are other features').
            if (slope > 0.6) continue;
            places.push({ x: jx, y: jy, convex: g - mean + 0.15 * (r(jx * 0.5 + jy) - 0.5), slope });
        }
        places.sort((a, b) => b.convex - a.convex);
        const top = Math.max(0.3, places[0]?.convex ?? 0.3), chosen = [];
        for (const p of places) {
            if (chosen.length >= v.count || p.convex < 0.15) break;
            // Bigger where more convex; a few big, many small.
            const t = Math.min(1, Math.max(0, p.convex / top)), i = chosen.length;
            const along = Math.max(1.6, v.size * (0.25 + 0.75 * t * t) * (0.7 + 0.6 * r(100 + i)));
            const across = along * (0.45 + 0.45 * r(110 + i));
            const height = Math.max(1.0, v.height * k * (0.3 + 0.7 * t) * (0.7 + 0.6 * r(120 + i)));
            const knob = { x: p.x, y: p.y, along, across, height, turn: 0.5 * (r(130 + i) - 0.5), seed: 400 + 11 * i };
            if (Math.hypot(p.x, p.y) + reachOf(knob) > half) continue;
            if (chosen.some(c => Math.hypot(c.x - p.x, c.y - p.y) < (Math.max(c.along, c.across) + Math.max(along, across)) * 1.1 + 4)) continue;
            // Its footing: the lowest ground under it, less a little.
            let low = Infinity;
            for (let a = -1; a <= 1; a += 0.5) for (let b = -1; b <= 1; b += 0.5) low = Math.min(low, groundAt(p.x + a * along, p.y + b * along));
            chosen.push({ ...knob, footing: low - 0.6, ground: groundAt(p.x, p.y) });
        }
        const table = new Float32Array(MAX_KNOBS * KNOB_FLOATS);
        chosen.forEach((c, i) => table.set([c.x, c.y, c.along, c.across, c.height, c.footing, c.turn, c.seed], i * KNOB_FLOATS));
        const tallest = Math.max(2, ...chosen.map(c => c.height + c.ground - c.footing));
        return { ...v, measured: true, knobs: chosen, table, knobCount: chosen.length, tallest };
    },

    extent(v, rect) {
        if (!v.knobs) return { below: 3, above: (v.height ?? 6) * 2 + 10 };
        const near = rect ? v.knobs.filter(k => {
            const r = reachOf(k);
            return k.x + r > rect[0] && k.x - r < rect[2] && k.y + r > rect[1] && k.y - r < rect[3];
        }) : v.knobs;
        return { below: 3, above: Math.max(4, ...near.map(k => k.height + k.ground - k.footing + 2)) + 3 };
    },

    uniforms: ['seed', 'knobCount', 'jointX', 'jointY', 'spacing', 'blocks', 'weathering', ...ROCK_UNIFORMS],

    pack(v) {
        return {
            table: v.table ?? new Float32Array(MAX_KNOBS * KNOB_FLOATS),
            uniforms: { seed: v.seed * 13.7, knobCount: v.knobCount ?? 0, jointX: Math.cos(v.jointRad), jointY: Math.sin(v.jointRad), spacing: v.spacing,
                blocks: v.blocks, weathering: v.weathering, ...packRock(v, v.seed * 13.7) },
        };
    },

    views(v) {
        const big = v.knobs?.length ? v.knobs.reduce((a, b) => (b.height > a.height ? b : a)) : { x: 0, y: 0, height: 4 };
        return { floor: { eye: [big.x - 25, big.y - 18, 2], target: [big.x, big.y, 0.5 * big.height] },
            bridge: { eye: [-0.45 * v.patchLength, -0.3 * v.patchLength, 25], target: [0, 0, 0] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
struct Knob { xy: vec2<f32>, along: f32, across: f32, height: f32, footing: f32, turn: f32, seed: f32 }
fn knobAt(i: u32) -> Knob {
    let at = i * ${KNOB_FLOATS}u;
    return Knob(vec2<f32>(featureTable(at), featureTable(at + 1u)), featureTable(at + 2u), featureTable(at + 3u), featureTable(at + 4u),
        featureTable(at + 5u), featureTable(at + 6u), featureTable(at + 7u));
}

// One knob's rock, below zero inside. Its frame: a along the joints (turned a little its own way), b across them.
fn knobRock(p: FeaturePoint, k: Knob) -> f32 {
    let rel = p.pos.xy - k.xy;
    let c = cos(k.turn);
    let s = sin(k.turn);
    let jx = c * feature.jointX - s * feature.jointY;
    let jy = s * feature.jointX + c * feature.jointY;
    let a = jx * rel.x + jy * rel.y;
    let b = jx * rel.y - jy * rel.x;
    let z = p.pos.z;
    let seed = feature.seed + k.seed;
    let size = min(k.along, k.across);
    // Its outline: a rounded oblong, ragged.
    let q = vec2<f32>(a / k.along, b / k.across);
    let rr = pow(pow(abs(q.x), 3.0) + pow(abs(q.y), 3.0), 1.0 / 3.0);
    let side = (rr - 1.0 - 0.18 * noise3(vec3<f32>(a / 4.0, b / 4.0, seed))) * size;
    // Its top: partly level, partly the ground's (it stands out most on its downhill side); lower to its edges, uneven,
    // each block between its joints at its own height.
    let jointA = floor((a + 0.37 * feature.spacing * noise3(vec3<f32>(b / 5.0, z / 5.0, seed + 1.0))) / feature.spacing);
    let jointB = floor((b + 0.37 * feature.spacing * noise3(vec3<f32>(a / 5.0, z / 5.0, seed + 2.0))) / (1.4 * feature.spacing));
    let hb = hash3(vec3<i32>(i32(jointA), i32(jointB), i32(seed)));
    let base = mix(k.footing + 0.6, p.ground, 0.45);
    let level = base + k.height * (1.0 - 0.35 * rr * rr) * (0.7 + 0.5 * hb) + 0.5 * noise3(vec3<f32>(a / 5.0, b / 5.0, seed + 3.0));
    let round = min(0.5 * size, 0.6 + 1.4 * hash3(vec3<i32>(i32(jointA), i32(jointB), i32(seed) + 7)));
    var d = smax(side, z - level, round);
    d = max(d, k.footing - 4.0 - z);
    // The joints: open grooves between its blocks, wandering, opening upwards.
    let fa = (a + 0.37 * feature.spacing * noise3(vec3<f32>(b / 5.0, z / 5.0, seed + 1.0))) / feature.spacing;
    let fb = (b + 0.37 * feature.spacing * noise3(vec3<f32>(a / 5.0, z / 5.0, seed + 2.0))) / (1.4 * feature.spacing);
    let open = 0.12 + 0.05 * max(z - k.footing, 0.0) + 0.25 * hash3(vec3<i32>(i32(jointA), 3, i32(seed)));
    let ga = (abs(fract(fa) - 0.5) - 0.5) * -feature.spacing;
    let gb = (abs(fract(fb) - 0.5) - 0.5) * -1.4 * feature.spacing;
    d = smax(d, open - min(ga, gb), 0.5);
    return d + feature.weathering * (0.15 * noise3(p.pos / 1.8 + seed) * bandLimit(1.8, p.cell) + 0.05 * noise3(p.pos / 0.6 + seed + 3.0) * bandLimit(0.6, p.cell));
}

// The knobs near a point: the rock, and the nearest one's index and distance (for its blocks and soil).
fn knobsAt(p: FeaturePoint) -> vec3<f32> {
    var best = vec3<f32>(1.0e3, 0.0, 1.0e3);
    for (var i = 0u; i < u32(feature.knobCount); i++) {
        let k = knobAt(i);
        let far = length(p.pos.xy - k.xy) - max(k.along, k.across) * 1.3;
        if (far < best.z) { best = vec3<f32>(best.x, f32(i), far); }
        if (far > 4.0) { best.x = min(best.x, max(far, 0.5)); continue; }
        best.x = min(best.x, knobRock(p, k));
    }
    return best;
}

// Blocks fallen from the knobs, partly buried: on a jittered grid, more near the nearest knob, bigger near bigger ones.
fn knobBlocks(p: FeaturePoint, nearest: f32, k: Knob) -> f32 {
    if (nearest > 10.0 || feature.blocks <= 0.0) { return 1.0e3; }
    let size = 4.0;
    let base = floor(p.pos.xy / size);
    var best = 1.0e3;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            let id = vec2<i32>(base) + vec2<i32>(x, y);
            let s = i32(feature.seed) * 3;
            let c = (vec2<f32>(id) + 0.2 + 0.6 * vec2<f32>(hash3(vec3<i32>(id, s + 1)), hash3(vec3<i32>(id, s + 2)))) * size;
            let near = 1.0 - smoothstep(0.0, 9.0, length(c - k.xy) - max(k.along, k.across));
            if (hash3(vec3<i32>(id, s)) > 0.3 * feature.blocks * near) { continue; }
            let radius = (0.4 + 0.9 * pow(hash3(vec3<i32>(id, s + 3)), 2.0)) * clamp(k.height / 4.0, 0.6, 1.4);
            if (radius < 0.7 * p.cell) { continue; }
            let ang = 6.28 * hash3(vec3<i32>(id, s + 4));
            var q = vec3<f32>(p.pos.xy - c, p.above + 0.25 * radius);
            q = vec3<f32>(cos(ang) * q.x - sin(ang) * q.y, sin(ang) * q.x + cos(ang) * q.y, q.z) / (radius * vec3<f32>(1.25, 0.9, 0.8));
            let qq = q * q;
            best = min(best, (sqrt(sqrt(dot(qq, qq))) - 1.0) * radius * 0.7 + 0.1 * noise3(p.pos / 1.2 + feature.seed) * bandLimit(1.2, p.cell));
        }
    }
    return best;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    if (feature.knobCount < 0.5) { return p.above; }
    let at = knobsAt(p);
    // soil banked against their feet and into their joints there
    let soil = smin(p.above, at.x, 1.2);
    return min(soil, knobBlocks(p, at.z, knobAt(u32(at.y))));
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    if (feature.knobCount < 0.5) { return vec4<f32>(0.0, 0.5, 1.0, 0.0); }
    let at = knobsAt(p);
    let rock = min(at.x, knobBlocks(p, at.z, knobAt(u32(at.y))));
    // Rock where the surface is a knob's or a block's; turf over their feet and on their flats in patches, its edge
    // ragged but sharp (turf on rock, not a fade).
    let ragged = 0.5 * noise3(p.pos / 1.6 + feature.seed) + 0.25 * noise3(p.pos / 0.6 + feature.seed + 4.0);
    let turf = max((1.0 - p.above / 1.2) * smoothstep(0.5, 0.8, up), smoothstep(0.9, 0.98, up) * 0.55) + ragged;
    let land = max(smoothstep(-0.1, 0.4, rock - p.above), smoothstep(0.42, 0.58, turf));
    var q = p;
    q.bed = -p.pos.z;
    let tint = rockAt(q, p.pos.x + p.pos.y).y * mix(0.6, 1.0, smoothstep(0.0, 2.0, p.above));
    return vec4<f32>(0.0, tint, land, 1.0);
}
`,
};
