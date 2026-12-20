// A bluff: one tall rock wall where steep ground breaks at a hard bed, with what a heightfield cannot show (owner,
// 2026-12-20: carving is for large drops and for shapes the terrain's tiles cannot approximate; small cliffs are not).
//
// The wall stands on the contour of its bed's top, as stepped slopes' risers do (steppedSlopes.js): the ground in the
// band below the top is cut to a bench falling at a share of the slope, a vertical face between. But here there is one
// wall, tens of metres to a hundred high, and everything on it is to its scale:
//   - its height varies along it (the bed thickens and thins, its top undulates): no band of one width;
//   - its line wanders in plan, in prows standing out and bays cut back, tens of metres;
//   - the face below its top bed is cut back under it: the top overhangs as a cap, most at the prows;
//   - rock shelters at its foot: domed hollows as wide as the wall is high, with a sharp roof and a floor that runs
//     out, here and there along it (none, one or a few);
//   - talus heaped at its foot, the bench below it land.
// Only cuts. The wall fades where the slope eases, and towards the patch's edge (raggedly). Its bed (`top` and `height`,
// absolute metres) comes from a landform record (landmarks.js) or the ground.

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';
import { noise3 } from './noise.js';

const SLOPE_STEP = 4;
const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** The wall's share of its full height at a place: by the slope, and towards the patch's edge (raggedly), as the shader's. */
function wallShare(v, slope, x, y) {
    const bySlope = clamp((smoothstep(v.minSlope, v.fullSlope, slope) - 0.35) / 0.65, 0, 1);
    const warp = Math.max(1, 1 / (0.78 + 0.3 * noise3(x / 61, y / 61, v.seed * 13.7 + 41)));
    return bySlope * (1 - smoothstep(0.5 * v.taper, v.taper, Math.hypot(x, y) * warp));
}

/**
 * A wall's kind, from its seed (owner: not every wall a lip, more kinds of wall): how much of each of its traits it has,
 * all scaled by its prominence (1 realistic; less conservative, more surreal: the tools' slider, later). Kinds that come
 * out: massive and jointed into blocks; layered, stepping back at ledges; sheltered, hollowed at its foot; capped, its
 * top bed jutting. The bed's dip: the wall crosses the contours obliquely.
 */
export function bluffStyle(v) {
    const r = (k) => { const x = Math.sin((v.seed * 3.17 + k) * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
    const p = v.prominence ?? 1, kind = Math.floor(r(1) * 4);
    const w = [[1, 0.25, 0.4, 0.3], [0.4, 1, 0.3, 0.5], [0.5, 0.3, 1, 0.6], [0.6, 0.4, 0.5, 1]][kind];   // blocks, ledges, shelters, lip
    const dipAngle = 2 * Math.PI * r(2), dip = (0.02 + 0.1 * r(3)) * p;
    return {
        kind, scale: Math.min(1.6, 0.7 + 0.3 * p),
        blocks: w[0] * p, ledges: w[1] * p, shelters: w[2] * p * (r(4) < 0.25 ? 0 : 1), lip: w[3] * p * (r(5) < 0.45 ? 0 : 1),
        prows: 0.6 + 0.6 * r(6) * p, dip: [dip * Math.cos(dipAngle), dip * Math.sin(dipAngle)],
    };
}

/** How far a face can stand back from or out of its contour, metres. */
const faceReach = (v) => { const st = bluffStyle(v); return v.height * st.scale * (v.prows * st.prows + v.overhang * st.lip + v.shelters * st.shelters + 0.15 * st.blocks + 0.1 * st.ledges) + 6; };

export const bluff = {
    id: 'bluff',
    label: 'Bluff',
    sections: [
        { title: 'Patch', open: true, params: [
            { key: 'patchLength', label: 'Side (m)', value: 600, min: 128, max: 2400, step: 8, digits: 0 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        { title: 'Wall', open: true, params: [
            { key: 'top', label: 'Top (m above the radius)', value: 0, min: -2000, max: 9000, step: 1, digits: 0 },
            { key: 'height', label: 'Height (m)', value: 60, min: 15, max: 150, step: 1, digits: 0 },
            { key: 'share', label: 'Bench slope (share)', value: 0.4, min: 0, max: 0.8 },
            { key: 'minSlope', label: 'Wall from slope', value: 0.3, min: 0.05, max: 1.5 },
            { key: 'fullSlope', label: 'Full wall from slope', value: 0.6, min: 0.1, max: 2.5 },
            { key: 'prows', label: 'Prows and bays (x height)', value: 0.3, min: 0, max: 0.8 },
            { key: 'overhang', label: 'Cap overhang (x height)', value: 0.5, min: 0, max: 1 },
            { key: 'shelters', label: 'Shelters (depth x height)', value: 0.9, min: 0, max: 1.4 },
            { key: 'shelterChance', label: 'Shelters (share)', value: 0.7, min: 0, max: 1 },
            { key: 'talus', label: 'Talus (x height)', value: 0.12, min: 0, max: 0.4 },
            { key: 'prominence', label: 'Prominence (conservative 0.5, realistic 1, surreal 2)', value: 1, min: 0.3, max: 2.5 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        v.patchLength = Math.max(4, Math.round(raw.patchLength / latticeMeters)) * latticeMeters;
        v.patchWidth = v.patchLength;
        v.margin = latticeMeters + 1;
        v.fullSlope = Math.max(raw.fullSlope, raw.minSlope + 0.05);
        v.taper = v.patchLength / 2 - v.margin - latticeMeters;
        v.reach = faceReach(v);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        const n = Math.round(v.patchLength / lattice);
        if (v.measured) return { width: n, height: n, mask: v.cells };
        const mask = new Uint8Array(n * n), r = v.taper + lattice;
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) mask[y * n + x] = Math.hypot((x + 0.5 - n / 2) * lattice, (y + 0.5 - n / 2) * lattice) < r ? 1 : 0;
        return { width: n, height: n, mask };
    },

    /** The hole's cells where the wall stands: its band (from where its bench meets the ground to a face's reach above its top), grown by the reach. */
    measure(v, groundAt, { anchorM = 0, latticeMeters = 8 } = {}) {
        const n = Math.round(v.patchLength / latticeMeters), at = (i) => (i + 0.5 - n / 2) * latticeMeters;
        const st = bluffStyle(v), H = v.height * st.scale, hit = new Uint8Array(n * n), top = v.top - anchorM;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const x = at(i), y = at(j), g = groundAt(x, y), e = SLOPE_STEP;
            const slope = Math.hypot(groundAt(x + e, y) - groundAt(x - e, y), groundAt(x, y + e) - groundAt(x, y - e)) / (2 * e);
            const high = H * wallShare(v, slope, x, y) * 1.25;
            // The top here: dipping, and wandering by up to 0.44 of the height (as the shader's).
            const here = top + st.dip[0] * x + st.dip[1] * y;
            if (high >= 2 && g > here - 0.45 * H - high / (1 - v.share) - 2 && g < here + 0.45 * H + v.reach * slope + 2) hit[j * n + i] = 1;
        }
        const grow = Math.ceil(v.reach / latticeMeters) + 1, cells = new Uint8Array(n * n);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            if (!hit[j * n + i]) continue;
            for (let b = Math.max(1, j - grow); b <= Math.min(n - 2, j + grow); b++) for (let a = Math.max(1, i - grow); a <= Math.min(n - 2, i + grow); a++) cells[b * n + a] = 1;
        }
        return { ...v, measured: true, cells, anchorM, rise: 1.9 * H + v.reach * 2 + 4 };
    },

    extent(v) { return { below: (v.measured ? v.rise : 2 * v.height + 2 * v.reach) + 2, above: 1 }; },

    uniforms: ['seed', 'topRel', 'height', 'share', 'minSlope', 'fullSlope', 'taper', 'prows', 'overhang', 'shelters', 'shelterChance',
        'talus', 'reach', 'anchorM', 'blocks', 'ledges', 'dipX', 'dipY', ...ROCK_UNIFORMS],

    pack(v) {
        const st = bluffStyle(v);
        return {
            table: new Float32Array(4),
            uniforms: {
                seed: v.seed * 13.7, topRel: v.top - (v.anchorM ?? 0), height: v.height * st.scale, share: v.share, minSlope: v.minSlope, fullSlope: v.fullSlope,
                taper: v.taper, prows: v.prows * st.prows, overhang: v.overhang * st.lip, shelters: v.shelters * st.shelters, shelterChance: v.shelterChance,
                talus: v.talus, reach: v.reach, anchorM: v.anchorM ?? 0, blocks: st.blocks, ledges: st.ledges, dipX: st.dip[0], dipY: st.dip[1],
                ...packRock(v, v.seed * 13.7),
            },
        };
    },

    views(v) {
        return { floor: { label: 'Under the wall', eye: [0, -Math.min(200, v.patchLength / 3), 6], target: [0, 0, 0.5 * v.height] } };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
// The wall here: its height (0: none) and the elevation of its top, metres above the anchor.
struct Wall { high: f32, top: f32 }
fn wallAt(xy: vec2<f32>, slope: f32) -> Wall {
    let bySlope = clamp((smoothstep(feature.minSlope, feature.fullSlope, slope) - 0.35) / 0.65, 0.0, 1.0);
    let warp = max(1.0, 1.0 / (0.78 + 0.3 * noise3(vec3<f32>(xy / 61.0, feature.seed + 41.0))));
    let edge = 1.0 - smoothstep(0.5 * feature.taper, feature.taper, length(xy) * warp);
    // The bed thickens and thins along the wall, and its top undulates.
    let thick = clamp(0.6 + 0.7 * noise3(vec3<f32>(xy / 140.0, feature.seed + 7.0)) + 0.3 * noise3(vec3<f32>(xy / 45.0, feature.seed + 8.0)), 0.0, 1.25);
    var w: Wall;
    w.high = feature.height * thick * bySlope * edge;
    // Its top neither level nor straight: the bed dips across the slope and undulates (the step's height wanders).
    w.top = feature.topRel + dot(xy, vec2<f32>(feature.dipX, feature.dipY))
        + feature.height * (0.32 * noise3(vec3<f32>(xy / 180.0, feature.seed + 9.0)) + 0.12 * noise3(vec3<f32>(xy / 50.0, feature.seed + 10.0)));
    return w;
}

// How far the face stands back from its top's contour at height y over its foot (more: more cut away), metres.
fn bluffBack(p: FeaturePoint, along: f32, y: f32, high: f32) -> f32 {
    let H = max(high, 1.0);
    let t = clamp(y / H, 0.0, 1.0);
    let seed = feature.seed;
    // Prows standing out and bays cut back, the wall's own scale; sharper prows than bays.
    let plan = noise3(vec3<f32>(along / (1.6 * H + 40.0), 2.5, seed + 3.0)) + 0.45 * noise3(vec3<f32>(along / (0.6 * H + 15.0), 4.5, seed + 4.0));
    let prow = -sign(plan) * pow(abs(plan), 0.8);
    var d = feature.prows * H * prow * 0.7;
    // The cap: the face below the top bed cut back under it; more where the wall stands out (a prow's cap overhangs most).
    // The lip comes and goes along the wall (where its kind has one at all).
    let capBed = 0.12 + 0.1 * (noise3(vec3<f32>(along / 90.0, 1.5, seed + 5.0)) + 1.0) * 0.5;
    let lipHere = smoothstep(-0.2, 0.4, noise3(vec3<f32>(along / 120.0, 6.5, seed + 15.0)));
    let cap = feature.overhang * H * lipHere * (1.0 - smoothstep(1.0 - capBed - 0.06, 1.0 - capBed, t)) * (0.6 + 0.6 * max(-prow, 0.0));
    d += cap;
    // Jointed into blocks of uneven size, each standing at its own depth (columns staggered, so no level seams).
    let bw = 8.0 + 20.0 * (0.5 + 0.5 * noise3(vec3<f32>(along / 200.0, 7.5, seed + 16.0)));
    let col = along / bw + 0.35 * noise3(vec3<f32>(along / 23.0, y / 31.0, seed + 17.0));
    let ci = floor(col);
    let bh = 6.0 + 18.0 * hash3(vec3<i32>(i32(ci), i32(seed), 18));
    let row = y / bh + hash3(vec3<i32>(i32(ci), i32(seed), 19)) + 0.25 * noise3(vec3<f32>(along / 17.0, y / 13.0, seed + 20.0));
    let block = hash3(vec3<i32>(i32(ci), i32(floor(row)), i32(seed) + 21)) - 0.5;
    let seam = min(min(fract(col), 1.0 - fract(col)) * bw, min(fract(row), 1.0 - fract(row)) * bh);
    d += feature.blocks * (0.09 * H * block + 0.6 * (1.0 - smoothstep(0.0, 1.2 + p.cell, seam))) * bandLimit(bw, p.cell);
    // Ledges: the soft beds stepping back, their heights wandering along the wall.
    let ledgeAt = y / (0.18 * H + 3.0) + 0.6 * noise3(vec3<f32>(along / 60.0, 8.5, seed + 22.0));
    d += feature.ledges * 0.05 * H * smoothstep(0.55, 0.9, fract(ledgeAt)) * bandLimit(0.18 * H + 3.0, p.cell);
    // Rock shelters at the foot: domed hollows, a sharp roof, the floor running out; here and there.
    let cellW = 1.9 * H + 40.0;
    let u = along / cellW + 5.3;
    let j = floor(u);
    if (hash3(vec3<i32>(i32(j), i32(seed), 21)) < feature.shelterChance) {
        let a1 = hash3(vec3<i32>(i32(j), i32(seed), 22));
        let a2 = hash3(vec3<i32>(i32(j), i32(seed), 23));
        let half = (0.3 + 0.18 * a1);                  // of the cell
        let roof = 0.5 + 0.35 * a2;                    // of the wall's height
        let q = vec2<f32>((fract(u) - 0.5) / half, t / roof);
        let inside = 1.0 - dot(q, q);
        d += feature.shelters * H * (0.6 + 0.4 * a1) * pow(max(inside, 0.0), 0.35) * smoothstep(0.0, 0.05 + 0.05 * p.cell / H, inside);
    }
    // Finer rock, without a grain that runs straight up or along.
    d += 0.025 * H * noise3(vec3<f32>(along / 9.0, y / 9.0, seed + 6.0)) * bandLimit(9.0, p.cell);
    var q = p;
    q.bed = feature.anchorM - p.pos.z;
    d += (rockAt(q, along).x - 0.5) * feature.strata;
    d += 0.4 * noise3(p.pos * 0.3) * bandLimit(3.4, p.cell) + 0.12 * noise3(p.pos * 0.95) * bandLimit(1.05, p.cell);
    return clamp(d, -feature.reach, feature.reach);
}

fn featureSolid(p: FeaturePoint) -> f32 {
    if (p.above > 3.0) { return p.above; }
    let e = ${SLOPE_STEP}.0;
    let gx = (originalGround(p.pos.xy + vec2<f32>(e, 0.0)) - originalGround(p.pos.xy - vec2<f32>(e, 0.0))) / (2.0 * e);
    let gy = (originalGround(p.pos.xy + vec2<f32>(0.0, e)) - originalGround(p.pos.xy - vec2<f32>(0.0, e))) / (2.0 * e);
    let slope = length(vec2<f32>(gx, gy));
    let w = wallAt(p.pos.xy, slope);
    if (w.high < 2.0) { return p.above; }
    let ground = p.ground;
    if (ground > w.top + feature.reach * slope + 2.0 || ground < w.top - w.high / (1.0 - feature.share) - 2.0) { return p.above; }
    let along = dot(p.pos.xy, vec2<f32>(-gy, gx)) / max(slope, 1.0e-3);
    let foot = w.top - w.high;
    let d = (w.top - ground) / max(slope, 0.05);              // downhill of the top's contour, metres; uphill below zero
    let y = p.pos.z - foot;
    let back = bluffBack(p, along, max(y, 0.0), w.high);
    // The bench below, with talus heaped against the foot.
    let talus = feature.talus * w.high * exp(-max(d + back, 0.0) / max(0.25 * w.high, 4.0)) * (0.7 + 0.5 * noise3(vec3<f32>(along / 30.0, 3.5, feature.seed)));
    // The bench is broken ground, not a plane: slumps and rubble at two scales.
    let rough = 0.05 * w.high * noise3(vec3<f32>(p.pos.xy / 16.0, feature.seed + 11.0)) * bandLimit(16.0, p.cell)
        + 0.6 * noise3(vec3<f32>(p.pos.xy / 3.0, feature.seed + 12.0)) * bandLimit(3.0, p.cell);
    let bench = foot - feature.share * (w.top - ground) + talus + rough;
    let edge = max(1.0, 1.6 * p.cell);
    let air = smax(smax(-(d + back), bench - p.pos.z, edge), p.pos.z - w.top, edge);
    return smax(p.above, -air, 1.0);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    // Benches, talus tops and shelter floors are land and loose ground; the faces rock.
    let land = smoothstep(0.55, 0.85, up);
    var q = p;
    q.bed = feature.anchorM - p.pos.z;
    return vec4<f32>(0.5 * land, rockAt(q, p.pos.x + p.pos.y).y, land, land);
}
`,
};
