// core/world/carve/landmarks.js
//
// Landmarks: the few big carved features, from the export's landmark records (tools/erosion-oracle/features/
// landmarks.py, from placement.py's records). Used sparingly (docs/erosion_review/FEATURE_LIMITS_LOG.md, Direction).
//
// A gorge record is a reach of an L1 channel (cells of about 200 m), upstream first. Before its feature is made the
// valley is surveyed on the game's own ground: cross-sections along the record's path (surveyDirs), from which the
// channel's real line, its floor and the valley's relief are read (readSurvey). The carved reach is the part of it
// with the most relief, at most GORGE_MAX_M long (limits log L1: longer gorges need a chain). gorgeSpec turns it into
// the gorge generator's values on its patch: its heading, its centre line (`path`), a floor measured from that line
// (`valley`), closed upstream (where a fall can stand) and open downstream, where the floor runs out no faster than
// the valley falls: its depth is what the valley's fall over the end ramp allows, so the floor never climbs.

import { dirToFaceUV } from '../hydrology/waterGraph.js';
import { faceUV } from './patchFrame.js';
import { featureById, defaultParams } from './features/index.js';
import { STATIONS } from './features/gorge.js';

/** Spacing of the survey's points, along the path and across it, metres. */
export const SURVEY_STEP_M = 10;
/** The survey reaches this far to either side of the record's path, metres. */
export const SURVEY_HALF_M = 150;
/** The longest reach a gorge landmark carves, metres (the limits log, L1). */
export const GORGE_MAX_M = 1200;
const GORGE_TOP_M = 50;
/** How far a gorge's carving may reach beyond its rim, at most (gorge.js outlineReach), metres. */
const GORGE_REACH_M = 30;
const DEPTH_MIN_M = 6, DEPTH_MAX_M = 60;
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
    if (l.kind === 'gorge') return l.record.pts.map(norm);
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
 * The gorge feature for a surveyed reach: { generator, face, centre (fine units), rootDepth, rootX, rootY, params },
 * or null where the valley falls too little over the reach for a gorge to run out, or no patch holds it.
 * @param {object} o
 * @param {number[][]} o.dirs       the channel's line, unit directions, upstream first
 * @param {Float32Array|number[]} o.floor   its ground there, metres, only falling
 * @param {{radius: number, fineGrid: number}} o.world
 * @param {number} [o.latticeM]
 * @param {number} [o.seed]
 */
export function gorgeSpec({ dirs, floor, world, latticeM = 8, seed = 3 }) {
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
    const patchLength = snap(length + 2 * margin + 2 * latticeM);
    const widest = Math.max(...sl0.map(p => Math.abs(p[1])));
    const patchWidth = snap(2 * (widest + GORGE_TOP_M / 2 + GORGE_REACH_M + margin + latticeM));
    // Open downstream: over the end ramp the floor must not climb, so the depth is what the valley falls there.
    const inner = patchLength - 2 * margin, startRamp = 14, endRamp = 0.85 * inner - startRamp;
    const fall = (() => {
        const keep = monotone(sl0), s0 = sl0[keep[keep.length - 1]][0] - endRamp;
        const at = keep.find(i => sl0[i][0] >= s0) ?? keep[0];
        return floor[at] - floor[keep[keep.length - 1]];
    })();
    // A smoothstep ramp falls 1.5 times its mean rate at its steepest. Where the valley falls too little for a gorge
    // of some depth to run out, there is none (its floor would climb: a dam).
    const depth = Math.min(DEPTH_MAX_M, fall / 1.5);
    if (!(depth >= DEPTH_MIN_M)) return null;
    const base = { ...defaultParams(generator, () => undefined), patchLength, patchWidth, topWidth: GORGE_TOP_M, depth, startRamp, endRamp,
        trim: true, meander: 0, diagonal: 0, bridge: false, seed, heading, valley: true };
    const { values } = generator.resolve(base, { latticeMeters: latticeM, site: { landform: null, sizeM: Infinity } });
    const { width, height } = generator.footprint(values, { latticeMeters: latticeM });
    // The hole's centre on the lattice, so that the feature's metres are the plan's.
    const centre = [(Math.round(centre0[0] / lattF - width / 2) + width / 2) * lattF, (Math.round(centre0[1] / lattF - height / 2) + height / 2) * lattF];
    const sl = frame(centre), keep = monotone(sl);
    const path = new Float32Array(STATIONS);
    for (let k = 0, j = 0; k < STATIONS; k++) {
        const s = -patchLength / 2 + k * patchLength / (STATIONS - 1);
        while (j < keep.length - 2 && sl[keep[j + 1]][0] < s) j++;
        const a = sl[keep[j]], b = sl[keep[Math.min(j + 1, keep.length - 1)]];
        const f = Math.min(1, Math.max(0, (s - a[0]) / Math.max(b[0] - a[0], 1e-6)));
        path[k] = a[1] + (b[1] - a[1]) * f;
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
