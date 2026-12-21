// core/world/carve/landmarks.js
//
// Landmarks: the few big carved features, from the export's landmark records (tools/erosion-oracle/features/
// landmarks.py, from placement.py's records). Used sparingly (docs/erosion_review/FEATURE_LIMITS_LOG.md, Direction).
//
// A gorge record is a reach of an L1 channel (cells of about 200 m), upstream first. Before its feature is made the
// valley is surveyed on the game's own ground: cross-sections along the record's path (surveyDirs), from which the
// channel's real line, its floor and the valley's relief are read (readSurvey). The carved reach is the part of it
// with the most relief, at most GORGE_MAX_M long (limits log L1: longer gorges need a chain). gorgeSpec turns it into
// a deep slot gorge in the valley's floor along that line (features/gorge.js), closed at both ends.

import { dirToFaceUV } from '../hydrology/waterGraph.js';
import { faceUV } from './patchFrame.js';
import { featureById, defaultParams } from './features/index.js';
import { STATIONS } from './features/gorge.js';

/** Spacing of the survey's points, along the path and across it, metres. */
export const SURVEY_STEP_M = 10;
/** The survey reaches this far to either side of the record's path, metres. */
export const SURVEY_HALF_M = 250;
/** The longest reach a gorge landmark carves, metres (the limits log, L1). */
export const GORGE_MAX_M = 1200;
/** A gorge landmark's band of steps each side of its line, metres. */
const BAND_M = 220;
/**
 * Patch root depths tried, finest first: the patch is the smallest tile with terrain all around the hole. A hole across
 * a tile boundary needs the coarser tile that holds both sides; none does across the face's centre lines or its edges
 * (the limits log, L8).
 */
const ROOT_DEPTHS = [6, 5, 4, 3, 2, 1];

const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** The export's landmarks (landmarks.json), each with its direction; none when the export has none. */
export async function loadLandmarks(url, fetchImpl = globalThis.fetch) {
    const response = await fetchImpl(url).catch(() => null);
    if (!response?.ok) return [];
    const data = await response.json();
    return (data.landmarks ?? []).map(l => ({ ...l, key: `${l.kind}/${l.index}`, dirs: landmarkDirs(l) }));
}

function landmarkDirs(l) {
    if (l.record.pts) return l.record.pts.map(norm);
    return [norm(l.record.centre ?? l.record.dir)];
}

/** Metres along the planet's surface from a unit direction to the nearest of a landmark's points. */
export function landmarkDistance(landmark, dir, radius) {
    let best = -1;
    for (const d of landmark.dirs) best = Math.max(best, dot(d, dir));
    return Math.acos(Math.min(1, best)) * radius;
}

/** Points every `step` metres along a path of unit directions, with the directions along and across it. */
export function densifyPath(pts, radius, step = SURVEY_STEP_M) {
    const at = [0];
    for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(...pts[i].map((x, k) => x - pts[i - 1][k])) * radius);
    const total = at[at.length - 1], out = [];
    for (let s = 0, i = 0; s <= total + 1e-6; s += step) {
        while (i < pts.length - 2 && at[i + 1] < s) i++;
        const f = Math.min(1, Math.max(0, (s - at[i]) / Math.max(at[i + 1] - at[i], 1e-9)));
        out.push(norm(pts[i].map((x, k) => x + (pts[i + 1][k] - x) * f)));
    }
    return out.map((dir, i) => {
        const a = out[Math.max(0, i - 1)], b = out[Math.min(out.length - 1, i + 1)];
        let t = b.map((x, k) => x - a[k]);
        t = norm(t.map((x, k) => x - dot(t, dir) * dir[k]));
        return { dir, along: t, across: norm(cross(dir, t)) };
    });
}

/** The survey's points: per station, 2K + 1 across it from -half to +half; x, y, z, 0 each. */
export function surveyDirs(stations, radius, step = SURVEY_STEP_M, half = SURVEY_HALF_M) {
    const K = Math.round(half / step), n = 2 * K + 1, out = new Float32Array(stations.length * n * 4);
    stations.forEach((st, i) => {
        for (let k = 0; k < n; k++) {
            const o = (k - K) * step / radius;
            out.set([...norm(st.dir.map((x, j) => x + st.across[j] * o)), 0], (i * n + k) * 4);
        }
    });
    return out;
}

/**
 * The valley from the survey's heights: per station the channel's offset across (metres, smoothed along), the ground
 * there (only falling downstream: the floor a river can have), and the relief (the lower of the valley's two sides
 * within the survey, above the channel).
 */
export function readSurvey(heights, count, step = SURVEY_STEP_M, half = SURVEY_HALF_M) {
    const K = Math.round(half / step), n = 2 * K + 1;
    const h = (i, k) => heights[i * n + Math.min(n - 1, Math.max(0, k))];
    const lowest = new Float32Array(count);
    for (let i = 0; i < count; i++) {
        let best = 0, low = Infinity;
        for (let k = 0; k < n; k++) {
            const v = (h(i, k - 1) + 2 * h(i, k) + h(i, k + 1)) / 4;
            if (v < low) { low = v; best = k; }
        }
        lowest[i] = best;
    }
    // The line the water takes is smooth over a few channel widths: the lowest points, averaged along (90 m, twice).
    let offset = lowest;
    for (let pass = 0; pass < 2; pass++) {
        const next = new Float32Array(count);
        for (let i = 0; i < count; i++) {
            let sum = 0, w = 0;
            for (let j = Math.max(0, i - 4); j <= Math.min(count - 1, i + 4); j++) { sum += offset[j]; w++; }
            next[i] = sum / w;
        }
        offset = next;
    }
    const floor = new Float32Array(count), relief = new Float32Array(count), offsetM = new Float32Array(count);
    let low = Infinity;
    for (let i = 0; i < count; i++) {
        const k = offset[i], k0 = Math.floor(k), f = k - k0;
        const g = h(i, k0) * (1 - f) + h(i, k0 + 1) * f;
        low = Math.min(low, g);
        floor[i] = low;
        offsetM[i] = (k - K) * step;
        let left = -Infinity, right = -Infinity;
        for (let j = 0; j <= K; j++) { left = Math.max(left, h(i, j)); right = Math.max(right, h(i, n - 1 - j)); }
        relief[i] = Math.min(left, right) - g;
    }
    return { offset: offsetM, floor, relief };
}

/** The stations [first, last] of the reach at most maxM long with the most relief. */
export function chooseReach(relief, step = SURVEY_STEP_M, maxM = GORGE_MAX_M) {
    const w = Math.min(relief.length, Math.floor(maxM / step) + 1);
    let sum = 0, best = -Infinity, first = 0;
    for (let i = 0; i < relief.length; i++) {
        sum += relief[i];
        if (i >= w) sum -= relief[i - w];
        if (i >= w - 1 && sum > best) { best = sum; first = i - w + 1; }
    }
    return [first, first + w - 1];
}

/**
 * The feature for a surveyed gorge reach: a slot gorge cut into its valley's floor along the channel's line
 * (features/gorge.js, valley mode: the floor measured from the line's ground, only falling): deep and closed at both
 * ends, a basin where a lake can stand (owner, 2026-12-20: a gorge landmark need not follow the oracle's slopes; at a
 * valley's bottom, on a plain as a rift, or a basin with vertical walls). Its look varies by its seed: width, depth,
 * V or U, undercut, buttresses, gullies, a land bridge where narrow enough. `prominence` scales how far it goes: 1
 * realistic, below conservative, above surreal (the tools' slider, later). Null where no patch holds it.
 * @param {object} o
 * @param {number[][]} o.dirs       the channel's line, unit directions, upstream first
 * @param {number} o.relief         the reach's relief, metres (readSurvey)
 * @param {number} [o.depthM]       the record's relief at L1
 * @param {{radius: number, fineGrid: number}} o.world
 * @param {number} [o.latticeM]
 * @param {number} [o.seed]
 * @param {number} [o.prominence]
 */
export function gorgeSpec({ dirs, relief = 0, depthM = 0, world, latticeM = 8, seed = 3, prominence = 1 }) {
    const generator = featureById('gorge');
    const mid = dirs[Math.floor(dirs.length / 2)], { face } = dirToFaceUV(mid);
    const fm = 2 * world.radius / world.fineGrid, lattF = latticeM / fm;
    const P = dirs.map(d => faceUV(face, d).map(c => c * world.fineGrid));
    const first = P[0], last = P[P.length - 1];
    const axis = norm([last[0] - first[0], last[1] - first[1], 0]);
    const heading = Math.atan2(axis[1], axis[0]);
    const frame = (c) => P.map(p => [((p[0] - c[0]) * axis[0] + (p[1] - c[1]) * axis[1]) * fm, (-(p[0] - c[0]) * axis[1] + (p[1] - c[1]) * axis[0]) * fm]);
    // Stations whose place along does not advance are left out: the centre line is a function of s.
    const monotone = (sl) => { const keep = []; let s = -Infinity; sl.forEach((p, i) => { if (p[0] > s + 1e-3) { keep.push(i); s = p[0]; } }); return keep; };
    const centre0 = [(first[0] + last[0]) / 2, (first[1] + last[1]) / 2];
    const sl0 = frame(centre0);
    const length = sl0[sl0.length - 1][0] - sl0[0][0];
    const snap = (m) => Math.max(4, Math.round(m / latticeM)) * latticeM;
    const margin = latticeM + 1;
    // Its look, from its seed; its size from the valley and the prominence.
    const r = (k) => { const x = Math.sin((seed * 7.13 + k) * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
    const k = Math.max(0.3, prominence);
    const topWidth = Math.min(110, (28 + 70 * r(1) * r(1)) * Math.sqrt(k));
    const depth = Math.min(150, Math.max(30, (40 + 60 * r(2) + 0.08 * Math.max(depthM, relief)) * k));
    const raw = { ...defaultParams(generator, () => undefined), seed, heading, valley: true, trim: true, meander: 0, diagonal: 0,
        topWidth, depth, floorWidth: 0.35 + 0.55 * r(3), wallShape: 0.5 + 0.5 * r(4), undercut: Math.min(1, (0.3 + 0.7 * r(5)) * k),
        ruggedness: 0.8 + 1.2 * r(6), gullies: 0.6 + 0.4 * r(7), rimErosion: 0.9 + 0.6 * r(8), talus: 0.3 + 0.6 * r(9), boulders: 0.3 + 0.6 * r(10),
        startRamp: Math.min(160, 30 + 120 * r(11)), endRamp: Math.min(200, 40 + 140 * r(12)),
        bridge: topWidth < 30 && r(13) < 0.5, bridgePosition: 0.3 + 0.4 * r(14), variety: 0.6 + 0.4 * r(19),
        // The rock's own character: layered or massive, its beds' thickness and ledges (not one banding everywhere).
        theme: r(15) < 0.5 ? 0 : 1, layer: 2.5 + 6 * r(16), strata: 0.5 + 2.5 * r(17), joints: 0.3 + 0.6 * r(18) };
    const reach = 30 + 0.1 * topWidth;
    const widest = Math.max(...sl0.map(p => Math.abs(p[1])));
    const patchLength = snap(length + 2 * margin + 2 * latticeM);
    const patchWidth = snap(2 * (widest + topWidth / 2 * (1 + 0.7 * raw.variety) + reach + margin + latticeM));
    const base = { ...raw, patchLength, patchWidth };
    const { values } = generator.resolve(base, { latticeMeters: latticeM, site: { landform: null, sizeM: Infinity } });
    const { width, height } = generator.footprint(values, { latticeMeters: latticeM });
    // The hole's centre on the lattice, so that the feature's metres are the plan's.
    const centre = [(Math.round(centre0[0] / lattF - width / 2) + width / 2) * lattF, (Math.round(centre0[1] / lattF - height / 2) + height / 2) * lattF];
    const sl = frame(centre), keep = monotone(sl);
    const path = new Float32Array(STATIONS);
    for (let k2 = 0, j = 0; k2 < STATIONS; k2++) {
        const s = -patchLength / 2 + k2 * patchLength / (STATIONS - 1);
        while (j < keep.length - 2 && sl[keep[j + 1]][0] < s) j++;
        const a = sl[keep[j]], b = sl[keep[Math.min(j + 1, keep.length - 1)]];
        const f = Math.min(1, Math.max(0, (s - a[0]) / Math.max(b[0] - a[0], 1e-6)));
        path[k2] = a[1] + (b[1] - a[1]) * f;
    }
    const hole = { x0: centre[0] - width * lattF / 2, y0: centre[1] - height * lattF / 2, x1: centre[0] + width * lattF / 2, y1: centre[1] + height * lattF / 2 };
    for (const rootDepth of ROOT_DEPTHS) {
        const span = world.fineGrid / 2 ** rootDepth, rootX = Math.floor(centre[0] / span), rootY = Math.floor(centre[1] / span);
        if (hole.x0 > rootX * span && hole.y0 > rootY * span && hole.x1 < (rootX + 1) * span && hole.y1 < (rootY + 1) * span) {
            return { generator: 'gorge', face, centre: { x: centre[0], y: centre[1] }, rootDepth, rootX, rootY, params: { ...base, path } };
        }
    }
    return null;
}

/** A cliff landmark's patch: at most this side, metres; the survey's spacing. */
const CLIFF_PATCH_MAX_M = 1600, CLIFF_SURVEY_STEP_M = 40;

/** The survey's points for a cliff record: a square grid of `n` x `n` around its centre, x, y, z, 0 each, and its axes. */
export function cliffSurveyDirs(centre, radius, halfM = CLIFF_PATCH_MAX_M / 2, step = CLIFF_SURVEY_STEP_M) {
    const c = norm(centre), e1 = norm(cross(Math.abs(c[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], c)), e2 = cross(c, e1);
    const n = 2 * Math.round(halfM / step) + 1, out = new Float32Array(n * n * 4);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = (i - (n - 1) / 2) * step / radius, y = (j - (n - 1) / 2) * step / radius;
        out.set([...norm(c.map((v, k) => v + e1[k] * x + e2[k] * y)), 0], (j * n + i) * 4);
    }
    return { dirs: out, n, step };
}

/**
 * Where a cliff record's wall stands on the game's ground: the record's outcrop height (`outcropZ`, absolute metres)
 * if the steep ground around reaches it, else the middle height of the steepest ground there. Returns { foot, height,
 * steep } (the bed's foot and the wall's height, metres; the share of the survey that is steep) or null where nothing is.
 */
export function readCliffSurvey(heights, n, step, record) {
    const h = (i, j) => heights[Math.min(n - 1, Math.max(0, j)) * n + Math.min(n - 1, Math.max(0, i))];
    const steep = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const slope = Math.hypot(h(i + 1, j) - h(i - 1, j), h(i, j + 1) - h(i, j - 1)) / (2 * step);
        if (slope >= 0.45) steep.push(h(i, j));
    }
    if (steep.length < 4) return null;
    steep.sort((a, b) => a - b);
    // A wall of half the steep ground's height (40-90 m): a bluff stands out from the slope, not a ledge on it.
    const lo = steep[Math.floor(0.1 * steep.length)], hi = steep[Math.floor(0.9 * steep.length)];
    const height = Math.min(90, Math.max(40, 0.5 * (hi - lo)));
    const outcrop = record.outcropZ;
    const top = Number.isFinite(outcrop) && outcrop > lo + 0.3 * height && outcrop < hi ? outcrop : steep[Math.floor(steep.length / 2)] + 0.5 * height;
    return { foot: top - height, height, steep: steep.length / (n * n) };
}

/**
 * The feature for a cliff landmark: a bluff on a square patch around it (features/bluff.js): one wall at the record's
 * bed, overhanging, with rock shelters at its foot; the wall only where the ground is steep.
 */
export function cliffSpec({ centre, bed, world, latticeM = 8, seed = 3, lengthM = 1200 }) {
    const generator = featureById('bluff');
    const c = norm(centre), { face } = dirToFaceUV(c);
    const fm = 2 * world.radius / world.fineGrid, lattF = latticeM / fm;
    const [u, v] = faceUV(face, c), centre0 = [u * world.fineGrid, v * world.fineGrid];
    // A bluff is one wall, not a band across a mountain: a few hundred metres of it.
    const side = Math.max(4, Math.round(Math.min(900, Math.max(400, 0.5 * lengthM + 300)) / latticeM)) * latticeM;
    const raw = { ...defaultParams(generator, () => undefined), seed, patchLength: side, top: bed.foot + bed.height, height: bed.height };
    const { values } = generator.resolve(raw, { latticeMeters: latticeM });
    const { width, height: rows } = generator.footprint(values, { latticeMeters: latticeM });
    const hc = [(Math.round(centre0[0] / lattF - width / 2) + width / 2) * lattF, (Math.round(centre0[1] / lattF - rows / 2) + rows / 2) * lattF];
    const hole = { x0: hc[0] - width * lattF / 2, y0: hc[1] - rows * lattF / 2, x1: hc[0] + width * lattF / 2, y1: hc[1] + rows * lattF / 2 };
    for (const rootDepth of ROOT_DEPTHS) {
        const span = world.fineGrid / 2 ** rootDepth, rootX = Math.floor(hc[0] / span), rootY = Math.floor(hc[1] / span);
        if (hole.x0 > rootX * span && hole.y0 > rootY * span && hole.x1 < (rootX + 1) * span && hole.y1 < (rootY + 1) * span) {
            return { generator: 'bluff', face, centre: { x: hc[0], y: hc[1] }, rootDepth, rootX, rootY, params: raw };
        }
    }
    return null;
}

/**
 * The feature for a rift landmark (landmarks.py: flat land far from others): a chasm cut into the plain (features/
 * gorge.js, its depth from the ground at each point, its own meander), closed at both ends; or, for some, a basin with
 * vertical edges: short, wide, its walls straight down (owner, 2026-12-20). Its look from its seed, its size by
 * `prominence`. { generator, face, centre, rootDepth, rootX, rootY, params } or null where no patch holds it.
 */
export function riftSpec({ dir, seed = 3, world, latticeM = 8, prominence = 1 }) {
    const generator = featureById('gorge');
    const c = norm(dir), { face } = dirToFaceUV(c);
    const fm = 2 * world.radius / world.fineGrid, lattF = latticeM / fm;
    const [u, v] = faceUV(face, c), centre0 = [u * world.fineGrid, v * world.fineGrid];
    const r = (k) => { const x = Math.sin((seed * 5.71 + k) * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
    const k = Math.max(0.3, prominence), basin = r(1) < 0.3;
    const snap = (m) => Math.max(4, Math.round(m / latticeM)) * latticeM;
    const topWidth = basin ? 110 + 70 * r(2) : (24 + 90 * r(2) * r(2)) * Math.sqrt(k);
    const length = basin ? 220 + 200 * r(3) : 380 + 560 * r(3);
    const reach = 30 + 0.1 * topWidth, wander = basin ? 0 : 30 + 90 * r(4);
    const raw = { ...defaultParams(generator, () => undefined), seed, heading: 2 * Math.PI * r(5), trim: true,
        patchLength: snap(length), patchWidth: snap(topWidth * 1.7 + 2 * (reach + wander) + 4 * latticeM),
        topWidth, depth: Math.min(150, (40 + 70 * r(6)) * k), meander: basin ? 0 : 0.5 + 0.5 * r(7), diagonal: (r(8) - 0.5) * 0.6,
        floorWidth: basin ? 0.85 + 0.15 * r(9) : 0.35 + 0.55 * r(9), wallShape: basin ? 1 : 0.5 + 0.5 * r(10),
        undercut: Math.min(1, (0.3 + 0.7 * r(11)) * k), ruggedness: 0.8 + 1.2 * r(12), gullies: 0.3 + 0.6 * r(13),
        rimErosion: 0.3 + 0.9 * r(14), talus: 0.3 + 0.6 * r(15), boulders: 0.3 + 0.6 * r(16),
        startRamp: basin ? 20 + 30 * r(17) : 30 + 90 * r(17), endRamp: basin ? 20 + 30 * r(18) : 30 + 90 * r(18),
        bridge: !basin && topWidth < 30 && r(19) < 0.5, bridgePosition: 0.3 + 0.4 * r(20), theme: r(21) < 0.5 ? 0 : 1, variety: basin ? 0.3 : 0.6 + 0.4 * r(25),
        layer: 2.5 + 6 * r(22), strata: 0.5 + 2.5 * r(23), joints: 0.3 + 0.6 * r(24) };
    const { values } = generator.resolve(raw, { latticeMeters: latticeM, site: { landform: null, sizeM: Infinity } });
    const { width, height } = generator.footprint(values, { latticeMeters: latticeM });
    const centre = [(Math.round(centre0[0] / lattF - width / 2) + width / 2) * lattF, (Math.round(centre0[1] / lattF - height / 2) + height / 2) * lattF];
    const hole = { x0: centre[0] - width * lattF / 2, y0: centre[1] - height * lattF / 2, x1: centre[0] + width * lattF / 2, y1: centre[1] + height * lattF / 2 };
    for (const rootDepth of ROOT_DEPTHS) {
        const span = world.fineGrid / 2 ** rootDepth, rootX = Math.floor(centre[0] / span), rootY = Math.floor(centre[1] / span);
        if (hole.x0 > rootX * span && hole.y0 > rootY * span && hole.x1 < (rootX + 1) * span && hole.y1 < (rootY + 1) * span) {
            return { generator: 'gorge', face, centre: { x: centre[0], y: centre[1] }, rootDepth, rootX, rootY, params: raw };
        }
    }
    return null;
}

/**
 * The feature for a formation landmark (landmarks.py: fin fields in dry layered country, their joints one way within a
 * region): rock standing up from the ground (features/formation.js), its size and fins from its seed, `prominence`
 * scaling it. { generator, face, centre, rootDepth, rootX, rootY, latticeM, params } or null where no patch holds it.
 */
export function formationSpec({ dir, record, world, latticeM = 2, prominence = 1 }) {
    const generator = featureById('formation');
    const c = norm(dir), { face } = dirToFaceUV(c);
    const fm = 2 * world.radius / world.fineGrid, lattF = latticeM / fm;
    const [u, v] = faceUV(face, c), centre0 = [u * world.fineGrid, v * world.fineGrid];
    const seed = record.seed ?? 3, r = (k) => { const x = Math.sin((seed * 3.91 + k) * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
    const spires = record.form === 'spires';
    const raw = { ...defaultParams(generator, () => undefined), kind: record.form ?? 'fins', jointAngle: record.joint ?? 0, seed: 1 + (seed % 97),
        count: spires ? 3 + Math.floor(4 * r(1)) : 4 + Math.floor(6 * r(1)), size: spires ? 8 + 10 * r(2) : 20 + 25 * r(2),
        height: (spires ? 30 + 40 * r(3) : 25 + 25 * r(3)) * prominence, thickness: spires ? 6 + 5 * r(4) : 4 + 4 * r(4), spacing: 12 + 8 * r(5),
        weathering: 0.5 + 0.4 * r(6), apron: spires ? 0.2 : 0.3 + 0.5 * r(7), prominence };
    raw.patchLength = Math.max(4, Math.round((2 * Math.hypot(raw.size, 0.3 * raw.count * raw.spacing) * 1.1 + 40) / latticeM)) * latticeM;
    const { values } = generator.resolve(raw, { latticeMeters: latticeM });
    const { width, height } = generator.footprint(values, { latticeMeters: latticeM });
    const centre = [(Math.round(centre0[0] / lattF - width / 2) + width / 2) * lattF, (Math.round(centre0[1] / lattF - height / 2) + height / 2) * lattF];
    const hole = { x0: centre[0] - width * lattF / 2, y0: centre[1] - height * lattF / 2, x1: centre[0] + width * lattF / 2, y1: centre[1] + height * lattF / 2 };
    for (const rootDepth of ROOT_DEPTHS) {
        const span = world.fineGrid / 2 ** rootDepth, rootX = Math.floor(centre[0] / span), rootY = Math.floor(centre[1] / span);
        if (hole.x0 > rootX * span && hole.y0 > rootY * span && hole.x1 < (rootX + 1) * span && hole.y1 < (rootY + 1) * span) {
            return { generator: 'formation', face, centre: { x: centre[0], y: centre[1] }, rootDepth, rootX, rootY, latticeM, params: raw };
        }
    }
    return null;
}

/**
 * A cascade's rock (features/falls.js) from the water's cascade record (WaterService.cascadesNear): its patch over the
 * whole course, the course and the steps in the patch's metres (levels as they are: made relative to the anchor when
 * measured).
 */
export function cascadeSpec({ cascade, world, latticeM = 1, prominence = 1, levelAt = null }) {
    // Levels from the water as drawn (the river field: it may hold a reach metres off its record, its banks'
    // containment), where it has them: the rock then holds the water it is drawn with (a sheet started inside the rock
    // where the field held the river 6 m under its record, 2026-12-21). The old level keeps its gorge depth.
    if (levelAt) {
        const at = (d, fallback) => { const w = levelAt(d); return Number.isFinite(w) ? w : fallback; };
        cascade = { ...cascade,
            course: cascade.course.map(q => { const w = at(q.dir, q.level); return { ...q, level: w, old: w + Math.max(0, (q.old ?? q.level) - q.level) }; }),
            steps: cascade.steps.map(st => { const lip = at(st.above ?? st.dir, st.lipLevel), foot = at(st.foot ?? st.dir, st.lipLevel - st.drop);
                return { ...st, lipLevel: lip, drop: Math.max(0.5, lip - foot) }; }) };
    }
    const generator = featureById('falls');
    const c = norm(cascade.dir), { face } = dirToFaceUV(c);
    const fm = 2 * world.radius / world.fineGrid, lattF = latticeM / fm;
    const [u, v] = faceUV(face, c), centre0 = [u * world.fineGrid, v * world.fineGrid];
    const fine = cascade.course.map(q => faceUV(face, norm(q.dir)).map(x => x * world.fineGrid));
    const maxDrop = Math.max(2, ...cascade.steps.map(st => st.drop)), corridor = Math.max(...cascade.course.map(q => q.halfWidth)) + 20 + 0.8 * maxDrop;
    const reach = Math.max(...fine.map(([x, y]) => Math.max(Math.abs(x - centre0[0]), Math.abs(y - centre0[1])))) * fm + corridor;
    const patchLength = Math.ceil((2 * reach + 8) / latticeM) * latticeM;
    const n0 = Math.round(patchLength / latticeM), centre = centre0.map(x => (Math.round(x / lattF - n0 / 2) + n0 / 2) * lattF);
    const seed = 1 + (Math.abs([...cascade.key].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7)) % 97);
    // (globalThis.__fallsCaveShare: tools, a share of falls with a cave to look at)
    const raw = { ...defaultParams(generator, () => undefined), patchLength, seed, prominence, length: cascade.length, ...(globalThis.__fallsCaveShare !== undefined ? { caveShare: globalThis.__fallsCaveShare } : {}),
        course: cascade.course.map((q, i) => [(fine[i][0] - centre[0]) * fm, (fine[i][1] - centre[1]) * fm, q.halfWidth, q.s, q.level, q.old ?? q.level]),
        steps: cascade.steps.map(st => [st.s, st.length, st.drop, st.lipLevel, st.widen ?? 0.5, st.poolEnd]) };
    const { values } = generator.resolve(raw, { latticeMeters: latticeM });
    const { width, height } = generator.footprint(values, { latticeMeters: latticeM });
    const hole = { x0: centre[0] - width * lattF / 2, y0: centre[1] - height * lattF / 2, x1: centre[0] + width * lattF / 2, y1: centre[1] + height * lattF / 2 };
    for (const rootDepth of [8, 7, ...ROOT_DEPTHS]) {
        const span = world.fineGrid / 2 ** rootDepth, rootX = Math.floor(centre[0] / span), rootY = Math.floor(centre[1] / span);
        if (hole.x0 > rootX * span && hole.y0 > rootY * span && hole.x1 < (rootX + 1) * span && hole.y1 < (rootY + 1) * span) {
            return { generator: 'falls', face, centre: { x: centre[0], y: centre[1] }, rootDepth, rootX, rootY, latticeM, params: raw };
        }
    }
    return null;
}
