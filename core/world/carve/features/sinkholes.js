// Collapse sinkholes: a row of shafts where the roof of a cave system (karst under layered rock, or a lava tube) has
// fallen in, along the drainage underground (docs/erosion_review/FEATURE_LIMITS_LOG.md L17: a feature from its process).
//
// Each shaft is roundish, its outline uneven at two scales; bell-shaped, widest some way down, so its rim overhangs all
// round; its walls rough and jointed; a cone of the fallen roof on its floor, with blocks. Shafts nearer than their
// size run together (an uvala). Around each the ground sags towards the rim (the roof thinning before it fell), so
// the shaft sits in its own hollow, not at a knife edge in the grass. Only cuts.
//
// The row runs along `heading` (radians from the patch's x) through the patch's centre. measure() reads the ground at
// each shaft's centre (its rim's height) and keeps the hole's cells within reach of the shafts.

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

const MAX_PITS = 6, PIT_FLOATS = 8;   // centre x, y, rim radius, depth, rim height (above the anchor), cone, bell, unused

function hash01(a, b) { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); }

/** The shafts: [{ x, y, radius, depth, cone, bell }], metres from the patch centre. */
export function pits(v) {
    const n = Math.max(1, Math.min(MAX_PITS, Math.round(v.count))), c = Math.cos(v.headingRad), s = Math.sin(v.headingRad), out = [];
    let at = 0;
    const along = [];
    for (let i = 0; i < n; i++) { along.push(at); at += v.spacing * (0.6 + 0.8 * hash01(v.seed, i + 1)); }
    const mid = (along[0] + along[n - 1]) / 2;
    for (let i = 0; i < n; i++) {
        const r = v.radius * (0.55 + 0.7 * hash01(v.seed, 10 + i)), off = (hash01(v.seed, 20 + i) - 0.5) * 0.6 * v.radius, t = along[i] - mid;
        out.push({ x: c * t - s * off, y: s * t + c * off, radius: r, depth: r * v.depthRatio * (0.7 + 0.6 * hash01(v.seed, 30 + i)),
            cone: v.cone * (0.5 + 0.8 * hash01(v.seed, 40 + i)), bell: v.bell * (0.5 + hash01(v.seed, 50 + i)) });
    }
    return out;
}

/** How far a shaft's cut reaches out from its centre: the bell's widest, the sag around the rim, the rough walls. */
const reachOf = (v, p) => p.radius * (1 + p.bell + v.sag * 1.6 + 0.3) + 4;

export const sinkholes = {
    id: 'sinkholes',
    label: 'Sinkholes',
    sections: [
        { title: 'Patch', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 400, min: 96, max: 1600, step: 8, digits: 0 },
            { key: 'heading', label: 'Row runs (degrees)', value: 0, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        { title: 'Shafts', open: true, params: [
            { key: 'count', label: 'Shafts', value: 3, min: 1, max: MAX_PITS, step: 1, digits: 0 },
            { key: 'radius', label: 'Radius (m)', value: 35, min: 8, max: 120, step: 1, digits: 0 },
            { key: 'spacing', label: 'Spacing (m)', value: 110, min: 20, max: 400, step: 1, digits: 0 },
            { key: 'depthRatio', label: 'Depth (x radius)', value: 1.4, min: 0.4, max: 3 },
            { key: 'bell', label: 'Bell (overhang)', value: 0.25, min: 0, max: 0.6 },
            { key: 'sag', label: 'Rim sag (x radius)', value: 0.45, min: 0, max: 1 },
            { key: 'cone', label: 'Debris cone (x depth)', value: 0.3, min: 0, max: 0.7 },
            { key: 'rough', label: 'Rough walls', value: 0.6, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        const k = Math.max(0.3, raw.prominence ?? 1);
        v.patchLength = Math.max(4, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.headingRad = (raw.heading ?? 0) * Math.PI / 180;
        v.depthRatio = raw.depthRatio * Math.sqrt(k);
        v.bell = Math.min(0.8, raw.bell * k);
        // The row inside the patch: fewer or smaller shafts where it does not fit.
        const room = v.patchLength / 2 - v.margin - latticeMeters;
        for (let i = 0; i < 20 && Math.max(...pits(v).map(p => Math.hypot(p.x, p.y) + reachOf(v, p))) > room; i++) {
            if (v.count > 1 && i % 2 === 0) v.count -= 1; else v.radius *= 0.85;
        }
        if (v.count !== raw.count || v.radius !== raw.radius) notes.push(`${v.count} shafts of ${v.radius.toFixed(0)} m fit the patch.`);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), ps = pits(v);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) > v.patchLength / 2 - v.margin - lattice || Math.abs(y) > v.patchLength / 2 - v.margin - lattice) continue;
            if (ps.some(p => Math.hypot(x - p.x, y - p.y) < reachOf(v, p) + lattice)) mask[j * n + i] = 1;
        }
        return { width: n, height: n, mask };
    },

    /** Each shaft's rim height: the ground at its centre (metres above the anchor). */
    measure(v, groundAt) {
        const ps = pits(v), table = new Float32Array(MAX_PITS * PIT_FLOATS);
        let rise = 0;
        ps.forEach((p, i) => {
            const rim = groundAt(p.x, p.y);
            table.set([p.x, p.y, p.radius, p.depth, rim, p.cone, p.bell, 0], i * PIT_FLOATS);
            // How far below the ground anything is cut: the shaft's depth, and the ground within reach above its rim.
            for (let a = 0; a < 8; a++) {
                const ang = a * Math.PI / 4, r = reachOf(v, p);
                rise = Math.max(rise, groundAt(p.x + r * Math.cos(ang), p.y + r * Math.sin(ang)) - rim + p.depth);
            }
            rise = Math.max(rise, p.depth);
        });
        return { ...v, measured: true, table, pitCount: ps.length, rise };
    },

    extent(v) { return { below: (v.measured ? v.rise : v.radius * 4) + 6, above: 1 }; },

    uniforms: ['seed', 'pitCount', 'sag', 'rough', ...ROCK_UNIFORMS],

    pack(v) {
        return {
            table: v.table ?? new Float32Array(MAX_PITS * PIT_FLOATS),
            uniforms: { seed: v.seed * 13.7, pitCount: v.pitCount ?? 0, sag: v.sag, rough: v.rough, ...packRock(v, v.seed * 13.7) },
        };
    },

    views(v) {
        const p = pits(v)[0];
        return { floor: { label: 'Into the first shaft', eye: [p.x - 2.5 * p.radius, p.y, 0.4 * p.radius], target: [p.x, p.y, -0.6 * p.depth] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
struct Pit { centre: vec2<f32>, radius: f32, depth: f32, rim: f32, cone: f32, bell: f32 }
fn pitAt(i: u32) -> Pit {
    let at = i * ${PIT_FLOATS}u;
    return Pit(vec2<f32>(featureTable(at), featureTable(at + 1u)), featureTable(at + 2u), featureTable(at + 3u),
        featureTable(at + 4u), featureTable(at + 5u), featureTable(at + 6u));
}

// The air of one shaft (below zero inside), and of the sag around its rim.
fn pitAir(p: FeaturePoint, k: Pit, i: u32) -> f32 {
    let rel = p.pos.xy - k.centre;
    let rho = length(rel);
    let dir = rel / max(rho, 1.0e-3);
    let seed = feature.seed + f32(i) * 17.0;
    // Its outline: uneven at the shaft's own scale and finer, around the circle without a seam (noise of the direction).
    let outline = k.radius * (1.0 + 0.2 * noise3(vec3<f32>(dir * 1.6, seed)) + 0.08 * noise3(vec3<f32>(dir * 5.0, seed + 3.0)));
    let y = k.rim - p.pos.z;                                   // depth below the rim
    let u = clamp(y / max(k.depth, 1.0), 0.0, 1.0);
    // A bell: the rim's lip, widening below it, narrowing again towards the floor (the fallen roof's cone fills it).
    let bell = 1.0 + k.bell * sin(3.14159 * pow(u, 0.7)) * smoothstep(0.0, 0.12, u);
    var wall = outline * bell;
    // Bedded, jointed rock: blocks of uneven size around the shaft, each standing at its own depth (columns staggered,
    // no level seams); beds stepping in and out at heights that wander; finer rock.
    let rough = feature.rough * k.radius;
    let around = atan2(dir.y, dir.x) * k.radius;
    let bw = 5.0 + 12.0 * (0.5 + 0.5 * noise3(vec3<f32>(dir * 1.3, seed + 16.0)));
    let col = around / bw + 0.35 * noise3(vec3<f32>(around / 19.0, y / 23.0, seed + 17.0));
    let ci = floor(col);
    let bh = 4.0 + 12.0 * hash3(vec3<i32>(i32(ci), i32(seed), 18));
    let row = y / bh + hash3(vec3<i32>(i32(ci), i32(seed), 19)) + 0.25 * noise3(vec3<f32>(around / 13.0, y / 11.0, seed + 20.0));
    let block = hash3(vec3<i32>(i32(ci), i32(floor(row)), i32(seed) + 21)) - 0.5;
    let seam = min(min(fract(col), 1.0 - fract(col)) * bw, min(fract(row), 1.0 - fract(row)) * bh);
    wall += rough * (0.09 * block + 0.02 * (1.0 - smoothstep(0.0, 1.0 + p.cell, seam))) * bandLimit(bw, p.cell);
    let bed = y / (3.0 + 0.08 * k.depth) + 0.7 * noise3(vec3<f32>(dir * 2.0, seed + 22.0));
    wall += rough * 0.05 * smoothstep(0.5, 0.85, fract(bed)) * bandLimit(3.0 + 0.08 * k.depth, p.cell);
    wall += rough * (0.03 * noise3(p.pos / 9.0 + seed) + 0.015 * noise3(p.pos / 3.5 + seed + 5.0) * bandLimit(3.5, p.cell));
    var q = p;
    q.bed = -p.pos.z;
    wall += (rockAt(q, atan2(dir.y, dir.x) * k.radius).x - 0.5) * feature.strata;
    // The floor: the fallen roof's cone, blocks on it.
    let cone = k.cone * k.depth * pow(max(1.0 - rho / max(0.9 * outline, 1.0), 0.0), 1.3);
    // Fallen blocks on it, a few large, many small.
    let blocks = 0.08 * k.radius * max(noise3(p.pos / 7.0 + seed + 9.0), 0.0) * bandLimit(7.0, p.cell)
        + 0.03 * k.radius * max(noise3(p.pos / 2.5 + seed + 10.0), 0.0) * bandLimit(2.5, p.cell);
    let floor = k.rim - k.depth + cone + blocks;
    let edge = max(1.0, 1.5 * p.cell);
    let shaft = smax(rho - wall, floor - p.pos.z, edge);
    // The sag: the ground falling towards the rim over some way out, unevenly (the roof thinned before it fell).
    let out = max(rho - outline, 0.0) / max(1.5 * feature.sag * k.radius, 1.0);
    let sagDepth = 0.25 * k.radius * feature.sag * (0.7 + 0.5 * noise3(vec3<f32>(dir * 2.3, seed + 11.0)));
    let sag = (p.ground - sagDepth * pow(max(1.0 - out, 0.0), 2.0)) - p.pos.z;
    return smin(shaft, sag, max(2.0, 0.1 * k.radius));
}

fn featureSolid(p: FeaturePoint) -> f32 {
    if (p.above > 3.0 || feature.pitCount < 0.5) { return p.above; }
    var air = 1.0e3;
    for (var i = 0u; i < u32(feature.pitCount); i++) {
        let k = pitAt(i);
        if (length(p.pos.xy - k.centre) > k.radius * (1.0 + k.bell + feature.sag * 1.6 + 0.3) + 4.0) { continue; }
        // A plain union: smoothed, the fields of two shafts cut a false trench where they are equal, between them.
        air = min(air, pitAir(p, k, i));
    }
    if (air > 100.0) { return p.above; }
    // Edges rounded as weathered rock's are.
    return smax(p.above, -air, 1.5);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    // The sag and the cone's top are land; the shafts' walls rock; the cone's flanks loose.
    let land = smoothstep(0.6, 0.9, up);
    var q = p;
    q.bed = -p.pos.z;
    return vec4<f32>(0.4 * land, rockAt(q, p.pos.x + p.pos.y).y, land, land);
}
`,
};
