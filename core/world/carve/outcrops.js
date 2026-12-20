// core/world/carve/outcrops.js
//
// The common tier of carved features (docs/erosion_review/COMPLEX_TERRAIN_CATALOGUE.md): small cliffs and overhangs
// where steep slopes break at their hard beds, many and different, near the camera. Each is stepped slopes
// (features/steppedSlopes.js) on a small patch, its risers tapering out towards the patch's edge: an outcrop's cliff
// that comes and goes along the contour.
//
// Where: one candidate per tile of OUTCROP_DEPTH (512 m on the 131 km planet: the carve depth of a 4 m lattice), at
// the steepest place of its middle, if steep enough and if its region's density lets it be. A feature inside its own
// carve-depth tile never shares a tile with its neighbours', so all of them can be drawn together; its patch is the
// tile above, so that it is cut only where the camera wants that depth.
//
// Variety: a region of REGION_TILES x REGION_TILES candidates has one style (beds' spacing and share, heights,
// undercuts, alcoves, density), hashed from the region, so neighbouring regions differ and a place is always the same.

import { faceUV, cubePoint } from './patchFrame.js';
import { featureById, defaultParams } from './features/index.js';

/** Depth of the candidates' tiles: one outcrop at most in each. */
export const OUTCROP_DEPTH = 9;
/** An outcrop's lattice, metres: its carve depth is OUTCROP_DEPTH on the 131 km planet. */
export const OUTCROP_LATTICE_M = 4;
/** The patch's side, metres, and how far in from its tile's edge its centre stays. */
const PATCH_M = 200;
/** The survey of a candidate: points across its tile, and their spacing. */
const SURVEY_N = 9;
/** Regions: this many candidate tiles a side share a style. */
const REGION_TILES = 12;
/** Steep enough for an outcrop: the slope (rise over run) at its place. */
const MIN_SLOPE = 0.5;

const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

function hash01(a, b, c) {
    let h = Math.imul(a | 0, 0x8da6b343) ^ Math.imul(b | 0, 0xd8163841) ^ Math.imul(c | 0, 0xcb1ab31f);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12; h = Math.imul(h, 0x297a2d39);
    return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/** A region's style: the stepped slopes' values and how many of its steep candidates are outcrops. */
export function regionStyle(face, rx, ry) {
    const r = (k) => hash01(rx + 7919 * face, ry, 100 + k);
    // A few distinct cliff bands to an outcrop, of differing heights, not a ladder of ledges.
    const maxHeight = 12 + 18 * r(1);
    return {
        density: 0.25 + 0.7 * r(2),
        period: Math.round(Math.max(maxHeight / 0.8, 24 + 30 * r(3))),
        presence: 0.25 + 0.35 * r(4),
        minHeight: 6,
        maxHeight,
        skew: 1,
        share: 0.3 + 0.2 * r(5),
        undercut: 1 + 4 * r(6),
        alcoves: r(7) < 0.4 ? 0 : 2 + 6 * r(8),
        buttresses: 1 + 5 * r(9),
        clefts: 0.2 + 0.7 * r(10),
        seed: 1 + Math.floor(97 * r(11)),
        // Of the narrow ridges, the share with an arch through: most regions none or few, some many.
        arches: r(12) < 0.5 ? 0.05 : 0.15 + 0.5 * r(13),
        // Of the convex places (the brows of slopes, flat tops), the share with a tor or an edge of the hill's rock:
        // tor country here and there, most regions without.
        // Rock country: its tors (big edges, now and then) and its fields of knobs (common there); a few regions
        // with knobs only.
        tors: r(14) < 0.55 ? 0 : 0.1 + 0.35 * r(15),
        knobs: r(14) < 0.55 ? (r(19) < 0.2 ? 0.25 : 0) : 0.3 + 0.6 * r(20),
        // The region's joints (all its rock split the same way), and how big its knobs are.
        jointAngle: 180 * r(21),
        knobSize: 4 + 8 * r(22),
        // The rock of a region's tors: its joints' spacing, its beds' thickness, how proud of the ground it stands.
        torJoints: 3.5 + 3.5 * r(16),
        torBeds: 2.5 + 3 * r(17),
        torHeight: 6 + 8 * r(18),
    };
}

/** Candidate tiles within reach of a unit direction: [{ face, x, y }] at OUTCROP_DEPTH. */
export function candidatesNear(dir, reachM, { fineGrid, radius, maxDepth }) {
    const out = [], n = 2 ** OUTCROP_DEPTH, tileM = 2 * radius / n;
    const d = norm(dir), ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
    const face = ax >= ay && ax >= az ? (d[0] > 0 ? 0 : 1) : ay >= az ? (d[1] > 0 ? 2 : 3) : (d[2] > 0 ? 4 : 5);
    const [u, v] = faceUV(face, d), r = Math.ceil(reachM / tileM) + 1;
    const cx = Math.floor(u * n), cy = Math.floor(v * n);
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const c = norm(cubePoint(face, (x + 0.5) / n, (y + 0.5) / n));
        if (Math.acos(Math.min(1, c[0] * d[0] + c[1] * d[1] + c[2] * d[2])) * radius < reachM) out.push({ face, x, y });
    }
    void fineGrid; void maxDepth;
    return out;
}

/** The survey of candidates: SURVEY_N x SURVEY_N points across each one's tile's middle, x, y, z, 0 each. */
export function outcropSurveyDirs(candidates) {
    const n = 2 ** OUTCROP_DEPTH, out = new Float32Array(candidates.length * SURVEY_N * SURVEY_N * 4);
    candidates.forEach((c, k) => {
        for (let j = 0; j < SURVEY_N; j++) for (let i = 0; i < SURVEY_N; i++) {
            const u = (c.x + 0.25 + 0.5 * i / (SURVEY_N - 1)) / n, v = (c.y + 0.25 + 0.5 * j / (SURVEY_N - 1)) / n;
            out.set([...norm(cubePoint(c.face, u, v)), 0], ((k * SURVEY_N + j) * SURVEY_N + i) * 4);
        }
    });
    return out;
}

/**
 * The outcrops among surveyed candidates: for each, its steepest place (the survey's inner points), and whether it
 * is one (steep enough, and its region's density). Returns per candidate a spec for its feature (as landmarks.js's)
 * or null.
 */
export function readOutcrops(candidates, heights, { fineGrid, radius }) {
    const n = 2 ** OUTCROP_DEPTH, tileFine = fineGrid / n, fm = 2 * radius / fineGrid, step = 0.5 * tileFine * fm / (SURVEY_N - 1);
    const generator = featureById('steps');
    return candidates.map((c, k) => {
        const h = (i, j) => heights[(k * SURVEY_N + j) * SURVEY_N + i];
        let best = null;
        for (let j = 1; j < SURVEY_N - 1; j++) for (let i = 1; i < SURVEY_N - 1; i++) {
            const slope = Math.hypot(h(i + 1, j) - h(i - 1, j), h(i, j + 1) - h(i, j - 1)) / (2 * step);
            if (!best || slope > best.slope) best = { i, j, slope };
        }
        if (!best || best.slope < MIN_SLOPE) return null;
        const style = regionStyle(c.face, Math.floor(c.x / REGION_TILES), Math.floor(c.y / REGION_TILES));
        if (hash01(c.x, c.y, 7 + c.face) > style.density) return null;
        // The patch around the steepest place, on the lattice, its hole inside the candidate's tile.
        const lattF = OUTCROP_LATTICE_M / fm, side = Math.round(PATCH_M / OUTCROP_LATTICE_M) * OUTCROP_LATTICE_M;
        const values = generator.resolve({ ...defaultParams(generator, () => undefined), ...style, patchLength: side, patchWidth: side, taper: 0.48 * side }, { latticeMeters: OUTCROP_LATTICE_M }).values;
        const { width, height } = generator.footprint(values, { latticeMeters: OUTCROP_LATTICE_M });
        const x0 = c.x * tileFine, y0 = c.y * tileFine;
        const want = [x0 + (0.25 + 0.5 * best.i / (SURVEY_N - 1)) * tileFine, y0 + (0.25 + 0.5 * best.j / (SURVEY_N - 1)) * tileFine];
        const half = [width * lattF / 2, height * lattF / 2];
        const centre = [0, 1].map(a => {
            const lo = (a ? y0 : x0) + half[a] + lattF, hi = (a ? y0 : x0) + tileFine - half[a] - lattF;
            const at = Math.min(hi, Math.max(lo, want[a]));
            return (Math.round(at / lattF - (a ? height : width) / 2) + (a ? height : width) / 2) * lattF;
        });
        return {
            generator: 'steps', face: c.face, centre: { x: centre[0], y: centre[1] }, latticeM: OUTCROP_LATTICE_M,
            rootDepth: OUTCROP_DEPTH - 1, rootX: c.x >> 1, rootY: c.y >> 1,
            params: { ...defaultParams(generator, () => undefined), ...style, patchLength: side, patchWidth: side, taper: 0.48 * side, minSlope: 0.35, fullSlope: 0.6 },
        };
    });
}

// ── Arches ──────────────────────────────────────────────────────────────
// The same candidate tiles, surveyed finer: a narrow ridge (falling steeply on both sides across one direction, much
// less along it) where its region lets one be gets an arch through it (features/arch.js), here and there.

/** The arch survey: ARCH_N x ARCH_N points over the middle half of each candidate's tile. */
const ARCH_N = 17;
/** An arch's lattice, metres (its carve depth: 256 m tiles on the 131 km planet). */
export const ARCH_LATTICE_M = 2;

export function archSurveyDirs(candidates) {
    const n = 2 ** OUTCROP_DEPTH, out = new Float32Array(candidates.length * ARCH_N * ARCH_N * 4);
    candidates.forEach((c, k) => {
        for (let j = 0; j < ARCH_N; j++) for (let i = 0; i < ARCH_N; i++) {
            const u = (c.x + 0.25 + 0.5 * i / (ARCH_N - 1)) / n, v = (c.y + 0.25 + 0.5 * j / (ARCH_N - 1)) / n;
            out.set([...norm(cubePoint(c.face, u, v)), 0], ((k * ARCH_N + j) * ARCH_N + i) * 4);
        }
    });
    return out;
}

/** Per candidate an arch's spec where there is a narrow ridge and its region has arches, else null (`density` in place of the regions' share: tools). */
export function readArches(candidates, heights, { fineGrid, radius }, { density = null } = {}) {
    const n = 2 ** OUTCROP_DEPTH, tileFine = fineGrid / n, fm = 2 * radius / fineGrid, step = 0.5 * tileFine * fm / (ARCH_N - 1);
    const generator = featureById('arch'), K = 2, axes = [[1, 0], [1, 1], [0, 1], [-1, 1]];
    return candidates.map((c, k) => {
        const style = regionStyle(c.face, Math.floor(c.x / REGION_TILES), Math.floor(c.y / REGION_TILES));
        if (hash01(c.x, c.y, 31 + c.face) > (density ?? style.arches)) return null;
        const h = (i, j) => heights[(k * ARCH_N + j) * ARCH_N + i];
        let best = null;
        for (let j = K; j < ARCH_N - K; j++) for (let i = K; i < ARCH_N - K; i++) {
            const g = h(i, j);
            axes.forEach(([ax, ay], a) => {
                // Across this axis: both sides fall; along the ridge (the other axis): it does not much.
                const across = Math.min(g - h(i + K * ax, j + K * ay), g - h(i - K * ax, j - K * ay));
                const [bx, by] = axes[(a + 2) % 4];
                // A ridge may descend along its axis (a spur); a peak falls both ways along it too: the lesser fall tells.
                const along = Math.min(g - h(i + K * bx, j + K * by), g - h(i - K * bx, j - K * by));
                const d = K * step * Math.hypot(ax, ay);
                // The ground's ridges are broad (falls of 0.3-0.6 a metre): an opening through one is longer (a natural bridge).
                if (across >= 0.3 * d && along < 0.5 * across && (!best || across / d > best.score)) best = { i, j, a, score: across / d, drop: across };
            });
        }
        if (!best) return null;
        const r = (s) => hash01(c.x, c.y, 50 + s);
        const width = Math.min(44, Math.max(16, best.drop * (1.0 + 0.5 * r(1))));
        const [ax, ay] = axes[best.a];
        const values = { ...defaultParams(generator, () => undefined), patchLength: 192, heading: Math.atan2(ay, ax) * 180 / Math.PI, width,
            height: width * (0.6 + 0.6 * r(2)), roof: 0.2 + 0.15 * r(3), seed: style.seed + Math.floor(50 * r(4)) };
        const resolved = generator.resolve(values, { latticeMeters: ARCH_LATTICE_M }).values;
        const { width: cells } = generator.footprint(resolved, { latticeMeters: ARCH_LATTICE_M });
        const lattF = ARCH_LATTICE_M / fm, half = cells * lattF / 2, x0 = c.x * tileFine, y0 = c.y * tileFine;
        const want = [x0 + (0.25 + 0.5 * best.i / (ARCH_N - 1)) * tileFine, y0 + (0.25 + 0.5 * best.j / (ARCH_N - 1)) * tileFine];
        const centre = want.map((w, a) => {
            const lo = (a ? y0 : x0) + half + lattF, hi = (a ? y0 : x0) + tileFine - half - lattF;
            return (Math.round(Math.min(hi, Math.max(lo, w)) / lattF - cells / 2) + cells / 2) * lattF;
        });
        return { generator: 'arch', face: c.face, centre: { x: centre[0], y: centre[1] }, latticeM: ARCH_LATTICE_M,
            rootDepth: OUTCROP_DEPTH - 1, rootX: c.x >> 1, rootY: c.y >> 1, params: values };
    });
}

// ── Tors and edges ──────────────────────────────────────────────────────
// The same candidate tiles and survey as the outcrops': where the ground is convex (the brow of a slope, a flat top: where
// the hill's rock stays at the surface as the soil creeps off it) and its region is tor country, a tor or an edge
// (features/formation.js 'tor': its band across the slope there).

/** A tor's lattice, metres (its carve depth: 128 m tiles on the 131 km planet), and its patch's side. */
export const TOR_LATTICE_M = 1;
const TOR_PATCH_M = 200;
/** Convex enough: the ground this many metres above the mean of its ring 64 m round. */
const TOR_CONVEX_M = 1.5;

export function readTors(candidates, heights, { fineGrid, radius }, { density = null, knobDensity = null } = {}) {
    const n = 2 ** OUTCROP_DEPTH, tileFine = fineGrid / n, fm = 2 * radius / fineGrid, step = 0.5 * tileFine * fm / (SURVEY_N - 1);
    const generator = featureById('formation'), K = 2;
    return candidates.map((c, k) => {
        const style = regionStyle(c.face, Math.floor(c.x / REGION_TILES), Math.floor(c.y / REGION_TILES));
        // A tile without a tor may have a field of knobs.
        const field = () => (hash01(c.x, c.y, 67 + c.face) < (knobDensity ?? style.knobs) ? knobField(c, style, { tileFine, fm }) : null);
        if (hash01(c.x, c.y, 61 + c.face) > (density ?? style.tors)) return field();
        const h = (i, j) => heights[(k * SURVEY_N + j) * SURVEY_N + i];
        let best = null;
        for (let j = K; j < SURVEY_N - K; j++) for (let i = K; i < SURVEY_N - K; i++) {
            let ring = 0;
            for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if (a || b) ring += h(i + K * a, j + K * b) / 8;
            const convex = h(i, j) - ring, slope = Math.hypot(h(i + 1, j) - h(i - 1, j), h(i, j + 1) - h(i, j - 1)) / (2 * step);
            // At a brow or on a top: not on steep slopes (all rock already, the bluffs' and outcrops' ground, where an
            // edge adds nothing), and convex (where the hill's rock is left at the surface as its soil creeps off).
            if (convex >= TOR_CONVEX_M && slope < 0.55 && (!best || convex > best.convex)) best = { i, j, convex };
        }
        if (!best) return field();
        const r = (s) => hash01(c.x, c.y, 70 + s);
        const values = { ...defaultParams(generator, () => undefined), kind: 'tor', patchLength: TOR_PATCH_M,
            size: 15 + 30 * r(1) ** 1.5, height: style.torHeight * (0.75 + 0.5 * r(2)), spacing: style.torJoints * (0.85 + 0.3 * r(3)),
            thickness: style.torBeds * (0.85 + 0.3 * r(4)), bandDepth: 20 + 25 * r(5), jointAngle: style.jointAngle + 30 * (r(6) - 0.5), seed: style.seed + Math.floor(50 * r(7)),
            weathering: 0.7 + 0.3 * r(8) };
        const resolved = generator.resolve(values, { latticeMeters: TOR_LATTICE_M }).values;
        const { width: cells } = generator.footprint(resolved, { latticeMeters: TOR_LATTICE_M });
        const lattF = TOR_LATTICE_M / fm, half = cells * lattF / 2, x0 = c.x * tileFine, y0 = c.y * tileFine;
        const want = [x0 + (0.25 + 0.5 * best.i / (SURVEY_N - 1)) * tileFine, y0 + (0.25 + 0.5 * best.j / (SURVEY_N - 1)) * tileFine];
        const centre = want.map((w, a) => {
            const lo = (a ? y0 : x0) + half + lattF, hi = (a ? y0 : x0) + tileFine - half - lattF;
            return (Math.round(Math.min(hi, Math.max(lo, w)) / lattF - cells / 2) + cells / 2) * lattF;
        });
        return { generator: 'formation', face: c.face, centre: { x: centre[0], y: centre[1] }, latticeM: TOR_LATTICE_M,
            rootDepth: OUTCROP_DEPTH - 1, rootX: c.x >> 1, rootY: c.y >> 1, params: values };
    });
}

/** A field of knobs (features/knobs.js) over the middle of a candidate's tile: its knobs placed by measure(), where the ground is convex. */
const KNOBS_PATCH_M = 224;
function knobField(c, style, { tileFine, fm }) {
    const generator = featureById('knobs'), r = (s) => hash01(c.x, c.y, 90 + s);
    const values = { ...defaultParams(generator, () => undefined), patchLength: KNOBS_PATCH_M, count: 12 + Math.round(12 * r(1)),
        size: style.knobSize * (0.8 + 0.4 * r(2)), height: 0.55 * style.knobSize * (0.7 + 0.6 * r(3)), jointAngle: style.jointAngle + 20 * (r(4) - 0.5),
        spacing: Math.max(2, 0.6 * style.torJoints), seed: style.seed + Math.floor(40 * r(5)), blocks: 0.4 + 0.6 * r(6) };
    const resolved = generator.resolve(values, { latticeMeters: TOR_LATTICE_M }).values;
    const { width: cells } = generator.footprint(resolved, { latticeMeters: TOR_LATTICE_M });
    const lattF = TOR_LATTICE_M / fm, x0 = c.x * tileFine, y0 = c.y * tileFine;
    const centre = [x0, y0].map(o => (Math.round((o + tileFine / 2) / lattF - cells / 2) + cells / 2) * lattF);
    return { generator: 'knobs', face: c.face, centre: { x: centre[0], y: centre[1] }, latticeM: TOR_LATTICE_M,
        rootDepth: OUTCROP_DEPTH - 1, rootX: c.x >> 1, rootY: c.y >> 1, params: values };
}
