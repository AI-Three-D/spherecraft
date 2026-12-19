// Steep ground broken into cliffs and benches at its hard beds.
//
// Layered rock weathers into steps: a hard bed stands as a cliff, the soft rock below it wears back into a bench or a
// talus slope, and the soft rock right under the hard bed wears furthest, so the cliff overhangs at its foot. Here
// the beds are horizontal formations at absolute heights (a table seeded per region: the same bed outcrops on both
// sides of a valley at one height), and a formation's hard bed is a riser of some metres. Where the ground crosses a
// riser's top on a steep enough slope, the ground in the band below the top is cut down to a bench that falls at a
// share of the slope:
//
//     bench = foot - share * (top - ground)         (cut only where it is below the ground)
//
// so the step happens along the contour of the riser's top, with a vertical face there. That needs no line: the
// steps follow the contours wherever the slope is steep, and fade where it is not (valley floors and plateau tops stay
// as they are). The face stands back at its foot (undercuts, alcoves) and is broken into buttresses and clefts. Only
// cuts. A feature's area is a band along a centre line (`path`, `heading` as gorge.js's) or the whole patch; measure()
// makes the table of formations over the heights the area spans and keeps the hole's cells where steps occur.
//
// Used for gorge landmarks (stepped valley sides: landmarks.js) and meant for the common tier of small cliffs and
// overhangs on steep slopes (docs/erosion_review/COMPLEX_TERRAIN_CATALOGUE.md).

import { ROCK_SECTION, ROCK_UNIFORMS, ROCK_WGSL, packRock } from './rock.js';
import { STATIONS, toPatch, toGorge, gorgeRect } from './gorge.js';
import { noise3 } from './noise.js';

/** Floats per formation in the table: foot (metres above the anchor), height of its riser (0: none). */
const FORMATION_FLOATS = 2;
/** Most formations in a feature's table. */
const MAX_FORMATIONS = 512;
/** Half the step of the ground's slope estimate, metres (the ground's grid is 8 m). */
const SLOPE_STEP = 4;
/** A riser emerges only once its share of the slope's steepness would make it this tall, metres: no kerbs of a metre or
 * two running along a contour where the slope hovers at the threshold. */
const EMERGE = 4;
/** Below this share of the steps a riser is none at all, whatever its height: a tall bed's riser on gentle ground stood as
 * a wall of some metres in the grass (a riser emerges only where the ground is steep). */
const RISE_FROM = 0.35;
/** The riser's height on a slope: its full height where steep, tapering to none (not to a kerb). */
const riserHeight = (height, fade) => {
    const share = clamp((fade - RISE_FROM) / (1 - RISE_FROM), 0, 1);
    return height > EMERGE ? Math.max(0, height * share - EMERGE) * height / (height - EMERGE) : 0;
};

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
/** How much of the steps stand at a place: by the slope's steepness, and within `taper` metres of the centre if set. */
const stepShare = (v, slope, x, y) => smoothstep(v.minSlope, v.fullSlope, slope) * (v.taper > 0 ? 1 - smoothstep(0.55 * v.taper, v.taper, Math.hypot(x, y) * taperWarp(v, x, y)) : 1);
/** How far from the centre a place counts as, against the taper: the outcrop's end ragged, not a clean lens; only ever
 * nearer its end (the steps stay inside the patch, whose edge is plain ground). CPU twin of the shader's. */
const taperWarp = (v, x, y) => Math.max(1, 1 / (0.78 + 0.3 * noise3(x / 37, y / 37, v.seed * 13.7 + 41)));

/** A small deterministic generator, as rockShapes.js's: 0..1 from integers. */
function hash01(a, b, c) {
    let h = Math.imul(a | 0, 0x8da6b343) ^ Math.imul(b | 0, 0xd8163841) ^ Math.imul(c | 0, 0xcb1ab31f);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12; h = Math.imul(h, 0x297a2d39);
    return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/**
 * The formations over absolute heights lo..hi: { first, list: [{ foot, height }] } (absolute metres; height 0: no
 * riser). Seeded (heights from minHeight to maxHeight, most of them low by `skew`, 2 unless set), but a bed given in `v.beds` ({ foot, height }: a landform record's outcrop) takes its formation's
 * place, and the one above if it reaches into it.
 */
export function formations(v, lo, hi) {
    const P = v.period, first = Math.floor(lo / P) - 1, last = Math.min(first + MAX_FORMATIONS - 1, Math.ceil(hi / P) + 1), list = [];
    for (let i = first; i <= last; i++) {
        const present = hash01(i, v.seed, 1) < v.presence;
        const r = hash01(i, v.seed, 2);
        const height = present ? v.minHeight + (Math.min(v.maxHeight, 0.85 * P) - v.minHeight) * r ** (v.skew ?? 2) : 0;
        const foot = i * P + (P - height) * hash01(i, v.seed, 3);
        list.push({ foot, height });
    }
    for (const bed of v.beds ?? []) {
        const k = Math.floor(bed.foot / P) - first;
        if (k < 0 || k >= list.length) continue;
        list[k] = { foot: bed.foot, height: Math.min(bed.height, 0.85 * P) };
        if (k + 1 < list.length && list[k + 1].foot < bed.foot + bed.height + 2) list[k + 1] = { foot: list[k + 1].foot, height: 0 };
    }
    return { first, list };
}

/** How far a face can stand back from its contour, metres. */
const faceReach = (v) => v.undercut + v.alcoves + v.buttresses + 3.2 * v.clefts + v.strata + 2;

/** Cells of the area: a band along the centre line, or the whole patch less its margin. */
function areaMask(v, lattice, width, height, keep) {
    const mask = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const px = (x + 0.5 - width / 2) * lattice, py = (y + 0.5 - height / 2) * lattice;
            const [s, l] = toGorge(v, px, py);
            if (Math.abs(s) > v.patchLength / 2 - v.margin - lattice || Math.abs(l) > v.patchWidth / 2 - v.margin - lattice) continue;
            if (v.path) {
                const k = clamp((s / v.patchLength + 0.5) * (STATIONS - 1), 0, STATIONS - 1.001), i = Math.floor(k);
                const centre = v.path[i] + (v.path[i + 1] - v.path[i]) * (k - i);
                if (Math.abs(l - centre) > v.band) continue;
            }
            if (!keep || keep(px, py)) mask[y * width + x] = 1;
        }
    }
    return mask;
}

export const steppedSlopes = {
    id: 'steps',
    label: 'Stepped slopes',
    sections: [
        { title: 'Patch', open: true, params: [
            { key: 'patchLength', label: 'Length (m)', value: 320, min: 64, max: 2400, step: 8, digits: 0 },
            { key: 'patchWidth', label: 'Width (m)', value: 320, min: 64, max: 1200, step: 8, digits: 0 },
            { key: 'band', label: 'Band each side (m)', value: 150, min: 20, max: 600, step: 1, digits: 0 },
            { key: 'seed', label: 'Seed', value: 3, min: 1, max: 99, step: 1, digits: 0 },
        ] },
        { title: 'Beds', open: true, params: [
            { key: 'period', label: 'Formations every (m)', value: 36, min: 8, max: 120, step: 1, digits: 0 },
            { key: 'presence', label: 'Share with a hard bed', value: 0.7, min: 0, max: 1 },
            { key: 'minHeight', label: 'Lowest cliff (m)', value: 6, min: 1, max: 40, step: 0.5, digits: 1 },
            { key: 'maxHeight', label: 'Highest cliff (m)', value: 24, min: 2, max: 90, step: 0.5, digits: 1 },
            { key: 'share', label: 'Bench slope (share)', value: 0.45, min: 0, max: 0.85 },
            { key: 'minSlope', label: 'Steps from slope', value: 0.35, min: 0.05, max: 1.5 },
            { key: 'fullSlope', label: 'Full steps from slope', value: 0.75, min: 0.1, max: 2.5 },
        ] },
        { title: 'Faces', open: true, params: [
            { key: 'undercut', label: 'Undercut (m)', value: 2.5, min: 0, max: 10 },
            { key: 'alcoves', label: 'Alcoves (m)', value: 5, min: 0, max: 14 },
            { key: 'buttresses', label: 'Buttresses (m)', value: 4, min: 0, max: 12 },
            { key: 'clefts', label: 'Clefts', value: 0.5, min: 0, max: 1 },
        ] },
        ROCK_SECTION,
    ],

    resolve(raw, { latticeMeters }) {
        const v = { ...raw }, notes = [], disabled = new Set();
        const snap = (m) => Math.max(4, Math.round(m / latticeMeters)) * latticeMeters;
        v.patchLength = snap(raw.patchLength);
        v.patchWidth = snap(raw.patchWidth);
        v.margin = latticeMeters + 1;
        v.minHeight = Math.min(raw.minHeight, raw.maxHeight);
        v.fullSlope = Math.max(raw.fullSlope, raw.minSlope + 0.05);
        v.reach = faceReach(v);
        return { values: v, notes, disabled };
    },

    footprint(v, { latticeMeters: lattice }) {
        let width = Math.round(v.patchLength / lattice), height = Math.round(v.patchWidth / lattice);
        if (v.heading !== undefined) {
            const c = Math.abs(Math.cos(v.heading)), n = Math.abs(Math.sin(v.heading));
            width = Math.ceil((v.patchLength * c + v.patchWidth * n) / lattice);
            height = Math.ceil((v.patchLength * n + v.patchWidth * c) / lattice);
        }
        return { width, height, mask: v.measured ? v.cells : areaMask(v, lattice, width, height) };
    },

    /**
     * The formations over the heights the area spans (anchor `anchorM`: the table is in metres above it), and the
     * hole's cells where a step occurs: the slope steep enough and the ground within a riser's band (from a face's reach
     * above its top down to where its bench meets the ground again), grown by the face's reach.
     */
    measure(v, groundAt, { anchorM = 0, latticeMeters = 8 } = {}) {
        const { width, height } = this.footprint({ ...v, measured: false }, { latticeMeters });
        const area = areaMask(v, latticeMeters, width, height);
        const cellAt = (x, y) => [(x + 0.5 - width / 2) * latticeMeters, (y + 0.5 - height / 2) * latticeMeters];
        let lo = Infinity, hi = -Infinity;
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            if (!area[y * width + x]) continue;
            const g = groundAt(...cellAt(x, y)) + anchorM;
            lo = Math.min(lo, g); hi = Math.max(hi, g);
        }
        if (!Number.isFinite(lo)) return { ...v, measured: true, cells: area, table: new Float32Array(4), count: 0, rise: 0 };
        const { first, list } = formations(v, lo - v.maxHeight, hi + v.maxHeight);
        const step = (x, y) => {
            const g = groundAt(x, y), e = SLOPE_STEP;
            const slope = Math.hypot(groundAt(x + e, y) - groundAt(x - e, y), groundAt(x, y + e) - groundAt(x, y - e)) / (2 * e);
            const fade = stepShare(v, slope, x, y);
            if (fade <= 0) return false;
            const ga = g + anchorM;
            // As featureSolid: a riser's band runs from where its bench meets the ground up to a face's reach above its top.
            return list.some(f => {
                const high = riserHeight(f.height, fade), top = f.foot + high;
                return high >= 0.5 && ga > top - high / (1 - v.share) - 1 && ga < top + v.reach * slope + 1;
            });
        };
        const hit = new Uint8Array(width * height);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (area[y * width + x] && step(...cellAt(x, y))) hit[y * width + x] = 1;
        // Grown by the face's reach (and a cell), within the area.
        const grow = Math.ceil(v.reach / latticeMeters) + 1, cells = new Uint8Array(width * height);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            if (!hit[y * width + x]) continue;
            for (let b = Math.max(0, y - grow); b <= Math.min(height - 1, y + grow); b++) {
                for (let a = Math.max(0, x - grow); a <= Math.min(width - 1, x + grow); a++) if (area[b * width + a]) cells[b * width + a] = 1;
            }
        }
        const table = new Float32Array(4 + list.length * FORMATION_FLOATS);
        table.set([first, list.length, v.period, anchorM % v.period], 0);
        list.forEach((f, i) => table.set([f.foot - anchorM, f.height], 4 + i * FORMATION_FLOATS));
        const rise = Math.max(0, ...list.map(f => f.height)) + v.reach * 2 + 2;
        return { ...v, measured: true, cells, table, first, count: list.length, anchorM, rise };
    },

    extent(v) {
        // A cut reaches a riser's height below the ground at its top, and under the hill by the face's reach at most.
        const below = v.measured ? v.rise : v.maxHeight + 2 * v.reach + 2;
        return { below: below + 2, above: 1 };
    },

    uniforms: ['seed', 'axisX', 'axisY', 'period', 'first', 'count', 'anchorM', 'share', 'minSlope', 'fullSlope', 'taper',
        'undercut', 'alcoves', 'buttresses', 'clefts', 'reach', ...ROCK_UNIFORMS],

    pack(v) {
        const table = v.table ?? new Float32Array(4);
        return {
            table,
            uniforms: {
                seed: v.seed * 13.7, axisX: v.heading === undefined ? 1 : Math.cos(v.heading), axisY: v.heading === undefined ? 0 : Math.sin(v.heading),
                period: v.period, first: v.first ?? 0, count: v.count ?? 0, anchorM: v.anchorM ?? 0, share: v.share,
                minSlope: v.minSlope, fullSlope: v.fullSlope, taper: v.taper ?? 0, undercut: v.undercut, alcoves: v.alcoves, buttresses: v.buttresses,
                clefts: v.clefts, reach: v.reach, ...packRock(v, v.seed * 13.7),
            },
        };
    },

    views(v) {
        const point = (s, l, h) => [...toPatch(v, s, l), h];
        return {
            floor: { label: 'Across the steps', eye: point(-Math.min(160, v.patchLength / 3), 0, 6), target: point(0, Math.min(80, v.patchWidth / 4), 30) },
        };
    },

    wgsl: /* wgsl */`
${ROCK_WGSL}
// Formation i (absolute: it spans heights i * period .. (i + 1) * period) of the table: its foot, metres above the
// anchor, and its riser's height; none outside the table.
fn formation(i: i32) -> vec2<f32> {
    let k = i - i32(feature.first);
    if (k < 0 || k >= i32(feature.count)) { return vec2<f32>(0.0); }
    let at = 4u + u32(k) * ${FORMATION_FLOATS}u;
    return vec2<f32>(featureTable(at), featureTable(at + 1u));
}

// How far the face stands back from its contour at height y over its foot (more: more cut away), metres.
fn stepBack(p: FeaturePoint, along: f32, y: f32, high: f32) -> f32 {
    let t = clamp(y / max(high, 1.0), 0.0, 1.0);
    let size = smoothstep(1.0, 16.0, high);
    let seed = feature.seed;
    var d = 0.0;
    // Buttresses and clefts along the face.
    let a = noise3(vec3<f32>(along / 38.0, y / 90.0, seed + 3.0) + 0.3 * noise3(vec3<f32>(p.pos.xy / 70.0, seed)));
    d -= size * feature.buttresses * (abs(a) * 2.0 - 0.6) * bandLimit(24.0, p.cell);
    let b = noise3(vec3<f32>(along / 11.0 + 0.4 * noise3(vec3<f32>(along / 25.0, y / 20.0, seed + 1.0)), y / 60.0, seed + 6.0));
    d -= size * feature.clefts * 2.6 * (min(abs(b) * 2.2, 1.0) - 0.62) * bandLimit(11.0, p.cell);
    // Cut under at the foot, where the soft rock below wears back: an overhang above it, more in some places.
    let under = clamp(0.5 + 0.9 * noise3(vec3<f32>(along / 55.0, 2.5, seed + 31.0)), 0.0, 1.3);
    d += size * feature.undercut * under * (1.0 - smoothstep(0.1, 0.5, t));
    // Alcoves: arched hollows low in the face, here and there.
    let u = along / 46.0 + 3.7;
    let j = floor(u);
    let tall = smoothstep(6.0, 18.0, high);      // only in risers tall enough to hold one
    if (feature.alcoves > 0.0 && tall > 0.0 && hash3(vec3<i32>(i32(j), i32(seed), 21)) < 0.3) {
        let a1 = hash3(vec3<i32>(i32(j), i32(seed), 22));
        let a2 = hash3(vec3<i32>(i32(j), i32(seed), 23));
        let r = vec2<f32>(0.16 + 0.26 * a1, (0.35 + 0.4 * a2));
        let q = vec2<f32>((fract(u) - 0.5) / r.x, (t - 0.2 - 0.2 * a2) / r.y);
        let inside = 1.0 - dot(q, q);
        d += tall * feature.alcoves * (0.4 + 0.6 * a1) * sqrt(max(inside, 0.0)) * smoothstep(0.0, 0.3 + 0.1 * p.cell, inside);
    }
    // Ledges of the thin beds (horizontal: the rock's layers here are level).
    var q = p;
    q.bed = feature.anchorM - p.pos.z;
    d += (rockAt(q, along).x - 0.5) * feature.strata * size;
    d += 0.4 * noise3(p.pos * 0.3) * bandLimit(3.4, p.cell) + 0.12 * noise3(p.pos * 0.95) * bandLimit(1.05, p.cell);
    return clamp(d, -feature.reach, feature.reach);
}

fn featureSolid(p: FeaturePoint) -> f32 {
    // Above the ground nothing is cut.
    if (p.above > 3.0 || feature.count < 0.5) { return p.above; }
    let e = ${SLOPE_STEP}.0;
    let gx = (originalGround(p.pos.xy + vec2<f32>(e, 0.0)) - originalGround(p.pos.xy - vec2<f32>(e, 0.0))) / (2.0 * e);
    let gy = (originalGround(p.pos.xy + vec2<f32>(0.0, e)) - originalGround(p.pos.xy - vec2<f32>(0.0, e))) / (2.0 * e);
    let slope = length(vec2<f32>(gx, gy));
    // As stepShare: by the slope, and towards the patch's edge where the steps taper out (an outcrop's cliff).
    var fade = smoothstep(feature.minSlope, feature.fullSlope, slope);
    if (feature.taper > 0.0) {
        let warp = max(1.0, 1.0 / (0.78 + 0.3 * noise3(vec3<f32>(p.pos.xy / 37.0, feature.seed + 41.0))));
        fade *= 1.0 - smoothstep(0.55 * feature.taper, feature.taper, length(p.pos.xy) * warp);
    }
    if (fade <= 0.0) { return p.above; }
    let ground = p.ground;
    // Along the contour, for the face's detail.
    let along = dot(p.pos.xy, vec2<f32>(-gy, gx)) / max(slope, 1.0e-3);
    let edge = max(0.8, 1.6 * p.cell);
    // The formations whose riser's band can hold this point: tops from a face's reach below the ground up to where
    // their bench meets the ground again, some periods above it (a riser is at most 0.85 of its period).
    let i0 = i32(floor((ground + feature.anchorM - feature.reach * slope - 2.0) / feature.period)) - 1;
    let reachUp = i32(ceil(0.85 / (1.0 - feature.share))) + 2;
    var air = 1.0e3;
    for (var k = 0; k <= reachUp; k++) {
        let f = formation(i0 + k);
        // Its full height where steep, tapering to none where the slope eases (riserHeight).
        let share = clamp((fade - ${RISE_FROM}) / ${1 - RISE_FROM}, 0.0, 1.0);
        let high = select(0.0, max(f.y * share - ${EMERGE}.0, 0.0) * f.y / (f.y - ${EMERGE}.0), f.y > ${EMERGE}.0);
        if (high < 0.5) { continue; }
        let top = f.x + high;
        let foot = f.x;
        if (ground > top + feature.reach * slope + 2.0 || ground < top - high / (1.0 - feature.share) - 2.0) { continue; }
        let d = (top - ground) / max(slope, 0.05);              // downhill of the top's contour, metres; uphill below zero
        let y = p.pos.z - foot;
        let back = stepBack(p, along, max(y, 0.0), high);
        let bench = foot - feature.share * (top - ground);
        let cut = smax(smax(-(d + back), bench - p.pos.z, edge), p.pos.z - top, edge);
        air = min(air, cut);
    }
    if (air > 100.0) { return p.above; }
    return smax(p.above, -air, 1.0);
}

fn featureMaterial(p: FeaturePoint, up: f32) -> vec4<f32> {
    // Benches and the ground between the steps are land, drawn as the terrain around them; faces are rock.
    let land = smoothstep(0.55, 0.85, up);
    let gx = originalGround(p.pos.xy + vec2<f32>(1.0, 0.0)) - originalGround(p.pos.xy - vec2<f32>(1.0, 0.0));
    let gy = originalGround(p.pos.xy + vec2<f32>(0.0, 1.0)) - originalGround(p.pos.xy - vec2<f32>(0.0, 1.0));
    var q = p;
    q.bed = feature.anchorM - p.pos.z;
    let along = dot(p.pos.xy, normalize(vec2<f32>(-gy, gx) + vec2<f32>(1.0e-6, 0.0)));
    return vec4<f32>(0.25 * land, rockAt(q, along).y, land, land);
}
`,
};
