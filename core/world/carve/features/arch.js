// A natural arch: an opening right through a narrow ridge, fin or headland (a window, a sea arch, a natural bridge).
// The clearest of the shapes a heightfield cannot show: the sky, or the land beyond, seen through the rock.
//
// The opening runs along `heading` (radians from the patch's x) through the patch's centre. Its cross-section is an
// arch: vertical sides near its floor rounding into its crown, its outline broken (joints, slabs that came away), wider
// at its mouths than inside. measure() fits it to the ground: the crest over its line, the floor low enough that the
// rock over the crown is `roof` times the opening's width thick, and its length to where the ground on both sides falls
// below its crown (the mouths). The floor is rubble. With a fin, the ridge's flanks beside the opening are cleared down to
// its floor along part of the ridge, leaving a wall `fin` times the opening's width thick: an arch in a fin, not a tunnel
// through a hill; the clearing's floor rises steeply to the ridge towards the fin's ends. Only cuts.

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);

export const arch = {
    id: 'arch',
    label: 'Arch',
    sections: [
        { title: 'Patch', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 256, min: 64, max: 800, step: 8, digits: 0 },
            { key: 'heading', label: 'Through (degrees)', value: 0, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        { title: 'Opening', open: true, params: [
            { key: 'width', label: 'Width (m)', value: 30, min: 6, max: 120, step: 1, digits: 0 },
            { key: 'height', label: 'Height (m)', value: 28, min: 6, max: 120, step: 1, digits: 0 },
            { key: 'roof', label: 'Rock over the crown (x width)', value: 0.45, min: 0.15, max: 1.5 },
            { key: 'flare', label: 'Mouths wider', value: 0.35, min: 0, max: 1 },
            { key: 'rough', label: 'Broken outline', value: 0.5, min: 0, max: 1 },
            { key: 'fin', label: 'Fin (thickness x width, 0 none)', value: 0.9, min: 0, max: 3 },
            { key: 'finLength', label: 'Fin length (x width)', value: 3.5, min: 1.5, max: 8 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        v.patchLength = Math.max(4, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.headingRad = raw.heading * Math.PI / 180;
        v.reach = 0.25 * (1 + v.flare) * v.width + 0.15 * v.rough * v.width + 3;
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n);
        const c = Math.cos(v.headingRad), s = Math.sin(v.headingRad);
        // Measured without a ridge to go through: no cells (the feature is empty).
        const half = v.measured ? (v.through ? v.length / 2 : -Infinity) : v.patchLength / 2 - v.margin - lattice;
        const across = Math.max(v.width / 2 * (1 + v.flare), v.fin > 0 ? 0.5 * v.finLength * v.width : 0) + v.reach + lattice;
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
            const px = (x + 0.5 - n / 2) * lattice, py = (y + 0.5 - n / 2) * lattice;
            const t = c * px + s * py, a = -s * px + c * py;
            if (Math.abs(t) < half + lattice && Math.abs(a) < across && Math.abs(px) < v.patchLength / 2 - v.margin - lattice && Math.abs(py) < v.patchLength / 2 - v.margin - lattice) mask[y * n + x] = 1;
        }
        return { width: n, height: n, mask };
    },

    /**
     * Fit the opening to the ground along its line: the crest, the floor under it (the roof as thick as asked), and the
     * mouths where the ground on each side falls below the crown. Null where there is no ridge to go through.
     */
    measure(v, groundAt) {
        const c = Math.cos(v.headingRad), s = Math.sin(v.headingRad), at = (t) => groundAt(c * t, s * t);
        const L = v.patchLength / 2 - v.margin - 8;
        let crest = -Infinity, crestT = 0;
        for (let t = -0.5 * v.width; t <= 0.5 * v.width; t += 2) { const g = at(t); if (g > crest) { crest = g; crestT = t; } }
        const crown = crest - v.roof * v.width, floor = crown - v.height;
        // The mouths: out from the crest each way until the ground is below the crown (there is air beside the arch).
        const mouth = (dir) => { for (let t = crestT; Math.abs(t) < L; t += 2 * dir) if (at(t) < crown - 2) return t; return null; };
        const a = mouth(-1), b = mouth(1);
        if (a === null || b === null) return { ...v, measured: true, length: 0, floorRel: floor, crownRel: crown, through: false };
        // With a fin the clearing reaches out to where the ground is below the floor; the opening to its faces at least.
        const clear = (dir) => { for (let t = crestT; Math.abs(t) < L; t += 2 * dir) if (at(t) < floor - 1) return t; return dir * L; };
        const half = v.fin > 0 ? Math.max(Math.abs(clear(-1)), Math.abs(clear(1))) : Math.max(Math.abs(a), Math.abs(b)) + 0.3 * v.width;
        return { ...v, measured: true, length: 2 * Math.min(half, L), floorRel: floor, crownRel: crown, through: true };
    },

    extent(v) { return { below: v.measured ? Math.max(0, (v.crownRel ?? 0) + v.roof * v.width - (v.floorRel ?? 0)) + 6 : v.height + v.roof * v.width + 40, above: 1 }; },

    uniforms: ['seed', 'axisX', 'axisY', 'width', 'height', 'flare', 'rough', 'floorRel', 'halfLength', 'reach', 'through', 'fin', 'finLength', ...ROCK_UNIFORMS],

    pack(v) {
        return {
            table: new Float32Array(4),
            uniforms: {
                seed: v.seed * 13.7, axisX: Math.cos(v.headingRad), axisY: Math.sin(v.headingRad), width: v.width, height: v.height,
                flare: v.flare, rough: v.rough, floorRel: v.floorRel ?? 0, halfLength: (v.length ?? 0) / 2, reach: v.reach,
                through: v.through ? 1 : 0, fin: v.fin, finLength: v.finLength, ...packRock(v, v.seed * 13.7),
            },
        };
    },

    views(v) {
        const c = Math.cos(v.headingRad), s = Math.sin(v.headingRad), out = (v.length ?? v.patchLength) / 2 + 2 * v.width;
        return { floor: { label: 'Through the arch', eye: [-c * out, -s * out, 4], target: [0, 0, 0.5 * v.height] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
// Half the opening's width at height y over its floor, at t along it: vertical sides low, rounding into the crown;
// wider at the mouths; its outline broken.
fn archHalf(t: f32, y: f32, cell: f32) -> f32 {
    let h = max(feature.height, 1.0);
    let u = clamp(y / h, 0.0, 1.0);
    let shape = sqrt(max(1.0 - pow(u, 2.6), 0.0));
    let mouth = 1.0 + feature.flare * smoothstep(0.35, 1.0, abs(t) / max(feature.halfLength, 1.0));
    let w = feature.width;
    let broken = feature.rough * w * (0.09 * noise3(vec3<f32>(t / 9.0, y / 7.0, feature.seed)) * bandLimit(9.0, cell)
        + 0.05 * noise3(vec3<f32>(t / 3.5, y / 3.0, feature.seed + 2.0)) * bandLimit(3.5, cell));
    return select(-1.0, 0.5 * w * mouth * shape + broken, y < h * 1.02);
}

fn featureSolid(p: FeaturePoint) -> f32 {
    if (feature.through < 0.5) { return p.above; }
    let t = feature.axisX * p.pos.x + feature.axisY * p.pos.y;
    let a = feature.axisX * p.pos.y - feature.axisY * p.pos.x;
    let finHalf = 0.5 * feature.finLength * feature.width;
    if (abs(t) > feature.halfLength + 2.0 || abs(a) > max(0.5 * feature.width * (1.0 + feature.flare), select(0.0, finHalf, feature.fin > 0.0)) + feature.reach) { return p.above; }
    let y = p.pos.z - feature.floorRel;
    if (y < -3.0) { return p.above; }
    // Rubble on the floor, heaped towards the sides.
    let side = abs(a) / max(0.5 * feature.width, 1.0);
    let rubble = 0.06 * feature.width * (0.5 + 0.5 * noise3(vec3<f32>(t / 6.0, a / 6.0, feature.seed + 4.0))) * smoothstep(0.3, 1.0, side)
        + 0.4 * noise3(p.pos * 0.4) * bandLimit(2.5, p.cell);
    let edge = max(0.8, 1.5 * p.cell);
    var air = select(1.0e3, smax(abs(a) - archHalf(t, y, p.cell), rubble - y, edge), y < feature.height * 1.1 + 4.0);
    if (feature.fin > 0.0) {
        // Beside the fin: cleared down to the floor. Its faces are rock that weathered back unevenly: bulges and bays
        // (25 m), slabs and ribs (8 m), thicker towards its foot (a batter); the clearing's floor broken, rising to the
        // ridge at the fin's ends.
        let side = sign(t + 1.0e-4);
        let bulge = 0.4 * noise3(vec3<f32>(a / 26.0, y / 22.0, feature.seed + 5.0 + side * 13.0));
        let slabs = 0.14 * noise3(vec3<f32>(a / 8.0, y / 14.0, feature.seed + 6.0 + side * 7.0)) * bandLimit(8.0, p.cell);
        let batter = 0.18 * max(feature.height - y, 0.0) / max(feature.width, 1.0);
        let face = 0.5 * feature.fin * feature.width * (1.0 + bulge + slabs + batter);
        let rise = 2.2 * max(abs(a) - (0.45 + 0.15 * noise3(vec3<f32>(t / 20.0, 2.5, feature.seed + 8.0))) * finHalf, 0.0)
            + 0.08 * feature.width * noise3(vec3<f32>(t / 9.0, a / 9.0, feature.seed + 7.0))
            + 0.04 * feature.width * noise3(vec3<f32>(t / 3.0, a / 3.0, feature.seed + 9.0)) * bandLimit(3.0, p.cell);
        air = min(air, smax(face - abs(t), rubble + rise - y, edge));
    }
    var q = p;
    q.bed = -p.pos.z;
    let ledge = (rockAt(q, t + a).x - 0.5) * feature.strata;
    return smax(p.above, -(air + ledge * 0.3), 1.0);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    let land = smoothstep(0.6, 0.9, up);
    var q = p;
    q.bed = -p.pos.z;
    return vec4<f32>(0.7 * land, rockAt(q, p.pos.x + p.pos.y).y, 0.0, 0.0);
}
`,
};
