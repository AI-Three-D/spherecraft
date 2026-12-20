// Rock formations standing up from the ground: what remained where the rock around was worn away (owner's references:
// sandstone fins in rows, jointed tors of rounded blocks, a cap balanced on a pedestal). Additive: the feature's solid is
// the ground's union with the rock, which the insert meshes above the ground; the hole takes the terrain away under it.
//
// Kinds, each from its process:
//   fins     sandstone split along one set of joints and worn into slabs: tall, thin, in rows along the joints, domed on
//            top, thinning upwards, bulging; heights and spacing uneven.
//   tor      granite or grit weathered along joints into rounded blocks, stacked in tiers that shrink and shift upwards
//            (the upper ones overhang), the joints between them open.
//   hoodoo   a hard cap protecting a softer pedestal worn narrow under it: the cap wider than the pedestal's top.
// Their bases reach into the ground (no rock floats); a debris apron at their foot. `prominence` scales their size and
// how far they lean out (1 realistic).

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';

export const FORMATION_KINDS = ['fins', 'tor', 'hoodoo'];
const MAX_PIECES = 24, PIECE_FLOATS = 8;   // x, y, along, across, height, base offset, lean, seed

function hash01(a, b) { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); }

/** The formation's pieces, metres from the patch centre: fins, a tor's blocks, a hoodoo's pedestal and cap. */
export function formationPieces(v) {
    const r = (k) => hash01(v.seed * 1.7, k), k = Math.max(0.3, v.prominence ?? 1), out = [];
    const c = Math.cos(v.jointRad), s = Math.sin(v.jointRad);
    const at = (along, across) => [c * along - s * across, s * along + c * across];
    if (v.kind === 'fins') {
        // The bench the fins are cut from (its half length along the joints, half width across, height), then the joints:
        // slots across it at uneven spacing, each its own width, some stopping short of an end (fins joined there).
        const width = Math.min(MAX_PIECES - 1, Math.max(2, Math.round(v.count))) * v.spacing * 0.6;
        out.push({ xy: [0, 0], along: v.size, across: width / 2, height: v.height * k, base: 0, lean: 0, seed: 70 });
        let b = -width / 2 + v.spacing * (0.5 + 0.5 * r(9));
        for (let i = 0; b < width / 2 - 0.5 * v.spacing && out.length < MAX_PIECES; i++) {
            const stop = r(30 + i) < 0.3 ? (r(31 + i) < 0.5 ? -1 : 1) * v.size * (0.3 + 0.5 * r(32 + i)) : 0;
            out.push({ xy: at(0, b), along: stop, across: (0.6 + 1.6 * r(40 + i) * r(41 + i)) * Math.sqrt(k), height: 0, base: 0, lean: (r(50 + i) - 0.5) * 0.12, seed: 60 + i });
            b += v.thickness * (0.7 + 0.9 * r(20 + i));
        }
    } else if (v.kind === 'tor') {
        // Tiers of blocks, each smaller and shifted from the one under it.
        let tierBase = 0, tierSize = v.size;
        for (let t = 0; t < 4 && out.length < MAX_PIECES; t++) {
            const h = v.height * k * (0.18 + 0.12 * r(100 + t)), n = t === 0 ? 3 + Math.floor(3 * r(110)) : Math.max(1, 3 - t);
            for (let i = 0; i < n && out.length < MAX_PIECES; i++) {
                const along = tierSize * (0.25 + 0.25 * r(120 + 10 * t + i)), across = tierSize * (0.2 + 0.2 * r(130 + 10 * t + i));
                const xy = at((i - (n - 1) / 2) * tierSize * 0.55 + (r(140 + 10 * t + i) - 0.5) * 0.3 * tierSize, (r(150 + 10 * t + i) - 0.5) * 0.4 * tierSize);
                out.push({ xy, along, across, height: h, base: tierBase, lean: 0, seed: 160 + 10 * t + i });
            }
            tierBase += h * 0.96;
            tierSize *= 0.62 + 0.15 * r(170 + t);
        }
    } else {
        // A pedestal and its cap: the cap wider than the pedestal's top by a third to a half of its width.
        const ped = v.height * k * (0.55 + 0.25 * r(200)), cap = v.height * k * (0.25 + 0.15 * r(201));
        out.push({ xy: [0, 0], along: v.size * 0.35, across: v.size * 0.3, height: ped, base: 0, lean: (r(202) - 0.5) * 0.15, seed: 210 });
        out.push({ xy: at((r(203) - 0.5) * 0.15 * v.size, 0), along: v.size * (0.45 + 0.2 * r(204)) * Math.min(1.5, 0.8 + 0.2 * k), across: v.size * (0.38 + 0.15 * r(205)), height: cap, base: ped * 0.94, lean: 0, seed: 211 });
    }
    return out;
}

const extentOf = (v) => (v.kind === 'fins' ? Math.hypot(v.size, formationPieces(v)[0].across) * 1.1 : Math.max(...formationPieces(v).map(p => Math.hypot(...p.xy) + Math.max(p.along, p.across) * 1.4 + Math.abs(p.lean) * p.height))) + 6;
const topOf = (v) => Math.max(...formationPieces(v).map(p => p.base + p.height)) + 4;

export const formation = {
    id: 'formation',
    label: 'Rock formation',
    sections: [
        { title: 'Formation', open: true, params: [
            { key: 'kind', label: 'Kind', type: 'select', value: 'fins', options: FORMATION_KINDS.map(k => [k, k]) },
            { key: 'patchLength', label: 'Side (m)', value: 200, min: 48, max: 800, step: 8, digits: 0 },
            { key: 'jointAngle', label: 'Joints run (degrees)', value: 30, min: -180, max: 180, step: 1, digits: 0 },
            { key: 'count', label: 'Fins', value: 6, min: 2, max: MAX_PIECES, step: 1, digits: 0 },
            { key: 'size', label: 'Size (m)', value: 30, min: 4, max: 120, step: 1, digits: 0 },
            { key: 'height', label: 'Height (m)', value: 34, min: 4, max: 120, step: 1, digits: 0 },
            { key: 'thickness', label: 'Fin thickness (m)', value: 5, min: 2, max: 30, step: 0.5, digits: 1 },
            { key: 'spacing', label: 'Fin spacing (m)', value: 16, min: 4, max: 60, step: 1, digits: 0 },
            { key: 'weathering', label: 'Weathering', value: 0.6, min: 0, max: 1 },
            { key: 'apron', label: 'Debris apron', value: 0.5, min: 0, max: 1 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        v.patchLength = Math.max(4, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.jointRad = (raw.jointAngle ?? 0) * Math.PI / 180;
        const room = v.patchLength / 2 - v.margin - 2 * latticeMeters;
        for (let i = 0; i < 16 && extentOf(v) > room; i++) { v.size *= 0.88; v.spacing *= 0.9; }
        if (v.size !== raw.size) notes.push(`Size ${v.size.toFixed(0)} m to fit the patch.`);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice), mask = new Uint8Array(n * n), r = extentOf(v) + lattice;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = (i + 0.5 - n / 2) * lattice, y = (j + 0.5 - n / 2) * lattice;
            if (Math.abs(x) < v.patchLength / 2 - v.margin - lattice && Math.abs(y) < v.patchLength / 2 - v.margin - lattice && Math.hypot(x, y) < r) mask[j * n + i] = 1;
        }
        return { width: n, height: n, mask };
    },

    /** Each piece's footing: the lowest ground under it, less a little (it reaches into the ground). */
    measure(v, groundAt) {
        const ps = formationPieces(v), table = new Float32Array(MAX_PIECES * PIECE_FLOATS);
        let low = Infinity;
        for (const p of ps) for (let a = -1; a <= 1; a += 0.5) for (let b = -1; b <= 1; b += 0.5) {
            const c = Math.cos(v.jointRad), s = Math.sin(v.jointRad);
            low = Math.min(low, groundAt(p.xy[0] + c * a * p.along - s * b * p.across, p.xy[1] + s * a * p.along + c * b * p.across));
        }
        ps.forEach((p, i) => table.set([p.xy[0], p.xy[1], p.along, p.across, p.height, low - 1.5 + p.base, p.lean, p.seed], i * PIECE_FLOATS));
        return { ...v, measured: true, table, pieceCount: ps.length, footing: low };
    },

    extent(v) { return { below: 4, above: topOf(v) + (v.measured ? Math.max(0, -(v.footing ?? 0)) : 20) + 4 }; },

    uniforms: ['seed', 'kind', 'pieceCount', 'jointX', 'jointY', 'weathering', 'apron', 'finSpacing', ...ROCK_UNIFORMS],

    pack(v) {
        return {
            table: v.table ?? new Float32Array(MAX_PIECES * PIECE_FLOATS),
            uniforms: { seed: v.seed * 13.7, kind: FORMATION_KINDS.indexOf(v.kind), pieceCount: v.pieceCount ?? 0, jointX: Math.cos(v.jointRad), jointY: Math.sin(v.jointRad),
                weathering: v.weathering, apron: v.apron, finSpacing: v.thickness * 1.15, ...packRock(v, v.seed * 13.7) },
        };
    },

    views(v) { return { floor: { label: 'The formation', eye: [-0.9 * v.patchLength / 2, -0.3 * v.patchLength / 2, 4], target: [0, 0, 0.5 * v.height] } }; },

    wgsl: /* wgsl */`
${ROCK_WGSL}
struct FormationPiece { xy: vec2<f32>, along: f32, across: f32, height: f32, base: f32, lean: f32, seed: f32 }
fn formationPiece(i: u32) -> FormationPiece {
    let at = i * ${PIECE_FLOATS}u;
    return FormationPiece(vec2<f32>(featureTable(at), featureTable(at + 1u)), featureTable(at + 2u), featureTable(at + 3u), featureTable(at + 4u),
        featureTable(at + 5u), featureTable(at + 6u), featureTable(at + 7u));
}

// A rounded box: half sizes b, corners rounded by r.
fn roundBox(q: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
    let d = abs(q) - b + vec3<f32>(r);
    return length(max(d, vec3<f32>(0.0))) + min(max(d.x, max(d.y, d.z)), 0.0) - r;
}

// One piece's rock, below zero inside. Local frame: a along the joints, b across them, z up from its footing.
fn formationRock(p: FeaturePoint, k: FormationPiece) -> f32 {
    let rel = p.pos.xy - k.xy;
    let z = p.pos.z - k.base;
    let a = feature.jointX * rel.x + feature.jointY * rel.y - k.lean * z;
    let b = feature.jointX * rel.y - feature.jointY * rel.x;
    let t = clamp(z / max(k.height, 1.0), 0.0, 1.0);
    let w = feature.weathering;
    let seed = feature.seed + k.seed;
    var d: f32;
    if (feature.kind < 0.5) {
        // A fin: thinning upwards, its end rounding over into a domed top; bulging along and up it.
        // Smooth swells, not lumps (sandstone wears smooth).
        let thick = k.across * (1.0 - 0.35 * t) * (1.0 + w * 0.12 * noise3(vec3<f32>(a / 18.0, z / 20.0, seed)));
        let longHalf = k.along * (1.0 - 0.55 * pow(t, 2.5)) * (1.0 + w * 0.08 * noise3(vec3<f32>(b / 10.0, z / 30.0, seed + 3.0)));
        let dome = k.height * (1.0 + w * 0.08 * noise3(vec3<f32>(a / 12.0, 1.5, seed + 5.0)));
        let q = vec3<f32>(a / max(longHalf, 0.5), b / max(thick, 0.3), max(z, 0.0) / max(dome, 1.0));
        let f = pow(pow(abs(q.x), 4.0) + pow(abs(q.z), 3.0), 1.0 / 3.0);
        let e = vec2<f32>(f - 1.0, abs(q.y) - 1.0);
        d = (max(e.x, e.y) + length(max(e, vec2<f32>(0.0))) * 0.2) * min(thick, min(longHalf, dome) * 0.5);
        d = max(d, -z - 3.0);
        // Flutes: water and wind running down the faces, shallow grooves that run vertically.
        d += w * 0.35 * noise3(vec3<f32>(a / 2.2, b / 2.2, z / 28.0 + seed)) * bandLimit(2.2, p.cell);
    } else {
        // A block (a tor's, a pedestal, a cap): rounded as weathered granite is; a pedestal worn narrow towards its top.
        let narrow = select(1.0, 1.0 - 0.45 * t, feature.kind > 1.5 && k.base < 0.5 * k.height);
        let half = vec3<f32>(k.along * narrow, k.across * narrow, 0.5 * k.height);
        let round = min(min(half.x, half.y), half.z) * (0.35 + 0.35 * w);
        d = roundBox(vec3<f32>(a, b, z - 0.5 * k.height), half, round);
        // Its base runs down into the ground or the block under it.
        d = min(d, roundBox(vec3<f32>(a, b, z + 2.0), vec3<f32>(half.x * 0.92, half.y * 0.92, 2.5), round * 0.5));
        d += w * (0.06 * min(half.x, half.y) * noise3(p.pos / 6.0 + seed) + 0.25 * noise3(p.pos / 2.2 + seed + 4.0) * bandLimit(2.2, p.cell));
    }
    // Ledges of its beds on blocks (a tor's, a hoodoo's), not on fins: their faces are smooth from top to foot.
    if (feature.kind > 0.5) {
        var q2 = p;
        q2.bed = -p.pos.z;
        d += (rockAt(q2, a).x - 0.5) * feature.strata * 0.5;
    }
    return d;
}

// Fins: the bench (piece 0) less the joints' slots (the others: their place across, a stop along, a half width).
fn finsRock(p: FeaturePoint) -> f32 {
    let bench = formationPiece(0u);
    let rel = p.pos.xy - bench.xy;
    let a = feature.jointX * rel.x + feature.jointY * rel.y;
    let b = feature.jointX * rel.y - feature.jointY * rel.x;
    let z = p.pos.z - bench.base;
    let w = feature.weathering;
    let seed = feature.seed;
    // The bench domed: highest along its middle, lower towards its edges and ends; the tops uneven.
    let u = vec2<f32>(a / max(bench.along, 1.0), b / max(bench.across, 1.0));
    let dome = 1.0 - 0.25 * pow(abs(u.y), 2.0) - 0.45 * pow(abs(u.x), 4.0);
    // Each fin its own height (the top varies across at the fins' spacing) and its own uneven crest.
    let finTop = 0.28 * noise3(vec3<f32>(b / (0.9 * feature.finSpacing + 0.5), 0.5, seed + 4.0)) + 0.1 * noise3(vec3<f32>(a / 20.0, b / 3.0, seed + 5.0));
    let top = bench.height * (dome + w * finTop + 0.04 * noise3(vec3<f32>(a / 8.0, b / 4.0, seed + 1.0)));
    // Its outline rounded, its sides worn in at the foot a little.
    let edge = max(abs(u.x) * bench.along - bench.along, abs(u.y) * bench.across - bench.across) + 0.12 * bench.along * noise3(vec3<f32>(a / 30.0, b / 30.0, seed + 2.0));
    var rock = smax(smax(edge, z - top, 2.0), -z - 3.0, 1.0);
    // The joints: slots down from the top, widening upwards; the walls between them fluted.
    var slots = 1.0e3;
    for (var i = 1u; i < u32(feature.pieceCount); i++) {
        let k = formationPiece(i);
        let at = feature.jointX * (k.xy.y - bench.xy.y) - feature.jointY * (k.xy.x - bench.xy.x);
        let lean = k.lean * z;
        let half = k.across * (0.6 + 0.9 * smoothstep(0.0, 1.0, z / max(bench.height, 1.0))) * (1.0 + 0.3 * noise3(vec3<f32>(a / 12.0, z / 15.0, seed + k.seed)));
        var slot = abs(b - at - lean) - half;
        // Some stop short of an end: the fins on either side joined there.
        if (abs(k.along) > 0.5) { slot = max(slot, (a - k.along) * sign(k.along)); }
        // Not all the way down: a little rock left at the foot.
        slot = max(slot, 1.0 + 0.04 * bench.height - z);
        slots = min(slots, slot);
    }
    // Each fin's top rounds over its thickness where a joint meets it (weathered, not cut).
    rock = smax(rock, -slots, max(1.2, 0.35 * feature.finSpacing));
    rock += w * 0.3 * noise3(vec3<f32>(a / 2.2, b / 2.2, z / 26.0 + seed)) * bandLimit(2.2, p.cell);
    return rock;
}

fn featureSolid(p: FeaturePoint) -> f32 {
    if (feature.pieceCount < 0.5) { return p.above; }
    if (feature.kind < 0.5) {
        let rock = finsRock(p);
        let apron = p.above - feature.apron * 2.5 * exp(-max(rock, 0.0) / 6.0) * (0.6 + 0.4 * noise3(p.pos / 5.0 + feature.seed));
        return min(apron, rock);
    }
    var rock = 1.0e3;
    for (var i = 0u; i < u32(feature.pieceCount); i++) {
        let k = formationPiece(i);
        if (length(p.pos.xy - k.xy) > max(k.along, k.across) * 1.5 + abs(k.lean) * k.height + 4.0) { continue; }
        // Pieces apart (a tor's joints stay open): a plain union.
        rock = min(rock, formationRock(p, k));
    }
    // The debris apron: the ground raised around the foot, fading out over some metres.
    let apron = p.above - feature.apron * 2.5 * exp(-max(rock, 0.0) / 6.0) * (0.6 + 0.4 * noise3(p.pos / 5.0 + feature.seed));
    return min(apron, rock);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    // The ground around is land, the apron loose debris, the formation rock.
    let land = smoothstep(0.75, 0.95, up) * (1.0 - smoothstep(0.4, 1.0, abs(p.above)));
    let loose = smoothstep(0.5, 0.8, up) * (1.0 - smoothstep(1.0, 4.0, p.above)) * smoothstep(0.2, 0.6, p.above);
    var q = p;
    q.bed = -p.pos.z;
    return vec4<f32>(loose, rockAt(q, p.pos.x + p.pos.y).y, land, land);
}
`,
};
