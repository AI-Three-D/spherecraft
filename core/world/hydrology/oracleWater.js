// The erosion oracle's water (?planetCut=4) as the game's structured water records: its lakes and its river
// reaches (tools/erosion-oracle/game/exportAtlas.mjs lakes.json and rivers.json), with the oracle's own
// levels, widths and depths. The game carves the channels and draws the water from these records as it does
// for its regional rivers (regionalDrainage.js packRegionalRiver).
import { dirToCell, dirToCellSub, dirToFaceUV } from './waterGraph.js';
import { tangentBasis, planeToDir, dirToPlane } from './lakeRefine.js';
import { lakeMaskCells } from './regionalWater.js';
import { segmentCells, RIVER_POINT_STRIDE } from './riverRefine.js';
import { RIVER_CARVE_DEFAULTS, riverShapeMaxScale } from '../water/riverShapeNoise.js';
import { bakeRiverWaterfalls } from './riverFeatures.js';

// The most lakes an export may hold (tools/erosion-oracle/game/flowRivers.mjs MAX_LAKES) and the game's lake slots
// for it (gameEngine.js): the ground's relief (groundRelief.js) holds tens of thousands of hollows, and with 4096 only
// the lakes rivers run into were kept, none of the ponds among the knolls. 16384 masks of 64^2, 64 to an array layer:
// 256 layers, WebGPU's least maxTextureArrayLayers.
export const ORACLE_MAX_LAKES = 16384;

const decode = (b64, Type) => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return new Type(bytes.buffer);
};

// cube faces as waterGraph.js faceUVToDir: direction ~ n + x ex + y ey, x and y in [-1, 1]
const FACE_AXES = [
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]], [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * The sub-cells (waterGraph.js dirToCellSub ids, S x S per cell of the N grid) within reachM metres of the
 * segment from a to b, pushed to out; false (nothing pushed) when that reach crosses a face edge. The cube's
 * faces are gnomonic: the segment is straight on its face, and a metre is at least (1 + x^2 + y^2) / R of face
 * units anywhere on it, so every sub-cell whose square comes that close is listed (and few others).
 */
export function segmentSubCells(a, b, reachM, R, N, S, out) {
    const [n, ex, ey] = FACE_AXES[dirToFaceUV([a[0] + b[0], a[1] + b[1], a[2] + b[2]]).face];
    const wa = dot3(a, n), wb = dot3(b, n);
    if (!(wa > 0 && wb > 0)) return false;
    const ax = dot3(a, ex) / wa, ay = dot3(a, ey) / wa, bx = dot3(b, ex) / wb, by = dot3(b, ey) / wb;
    const rho = Math.sqrt(Math.max(ax * ax + ay * ay, bx * bx + by * by));
    let r = reachM / R;
    r *= 1 + (rho + r) * (rho + r);
    const x0 = Math.min(ax, bx) - r, x1 = Math.max(ax, bx) + r, y0 = Math.min(ay, by) - r, y1 = Math.max(ay, by) + r;
    if (x0 <= -1 || y0 <= -1 || x1 >= 1 || y1 >= 1) return false;
    const M = N * S, size = 2 / M, dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy, r2 = r * r;
    const face = dirToFaceUV(n).face * N * N;
    const gx0 = Math.floor((x0 + 1) / size), gx1 = Math.min(M - 1, Math.floor((x1 + 1) / size));
    const gy0 = Math.floor((y0 + 1) / size), gy1 = Math.min(M - 1, Math.floor((y1 + 1) / size));
    for (let gy = gy0; gy <= gy1; gy++) {
        const sy0 = gy * size - 1, j = Math.floor(gy / S), sj = gy - j * S;
        for (let gx = gx0; gx <= gx1; gx++) {
            const sx0 = gx * size - 1;
            // the distance between the segment and the square (alternating projections from its centre)
            let px = sx0 + 0.5 * size, py = sy0 + 0.5 * size, qx = ax, qy = ay;
            for (let it = 0; it < 3; it++) {
                const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
                qx = ax + dx * t; qy = ay + dy * t;
                px = Math.min(sx0 + size, Math.max(sx0, qx)); py = Math.min(sy0 + size, Math.max(sy0, qy));
            }
            if ((px - qx) ** 2 + (py - qy) ** 2 > r2) continue;
            const i = Math.floor(gx / S), si = gx - i * S;
            out.push((face + j * N + i) * S * S + sj * S + si);
        }
    }
    return true;
}

/** Lake basins (regionalWaterModel) from lakes.json. */
export function oracleLakeBasins(data, radius, gridN) {
    if (data.format !== 'erosion-oracle-lakes-v1' || data.maskBits !== true) throw new Error('erosion oracle lakes: unknown format');
    return data.lakes.map((l, id) => {
        const bits = decode(l.mask, Uint8Array);
        const mask = new Uint8Array(l.frame.nx * l.frame.ny);
        for (let t = 0; t < mask.length; t++) if (bits[t >> 3] & (1 << (t & 7))) mask[t] = 2;
        // body (optional): the mask's texels over the lake's own cells; the rest are its rings (fineExport.mjs)
        let body = null;
        if (l.body) {
            const b = decode(l.body, Uint8Array);
            body = new Uint8Array(mask.length);
            for (let t = 0; t < mask.length; t++) if (b[t >> 3] & (1 << (t & 7))) body[t] = 1;
        }
        return { id, centre: l.centre, levelM: l.levelM, radiusM: -l.frame.x0, frame: l.frame, mask, body,
            maskCells: lakeMaskCells(l.frame, mask, radius, gridN) };
    });
}

/**
 * River records (RIVER_POINT_STRIDE points, segment sub-cells at gridN) from rivers.json. Render hints the
 * oracle has no field for come from its data alone: speed by Manning from depth and the surface's slope, the
 * bends' curvature and the thalweg's skew from the path, foam where it is steep. lakes: the published lakes'
 * levels by id. falls: riverFeatures.js RIVER_FALL_DEFAULTS overrides, or null: the steepest of a reach's drop
 * gathered into a fall at a lip with a plunge pool below (the reach's own drop, no more), the record's `waterfalls`.
 */
export function oracleRiverRecords(data, { radius: R, gridN, carve = {}, lakeLevels = [], seaLevel = null, falls = null }) {
    if (data.format !== 'erosion-oracle-rivers-v1' || data.stride !== 8) throw new Error('erosion oracle rivers: unknown format');
    const C = { ...RIVER_CARVE_DEFAULTS, ...carve }, st = RIVER_POINT_STRIDE, freeboard = data.freeboard ?? 0.25;
    // the sub-cells' size: probes a third of it apart find every sub-cell a segment's reach touches
    const subCellM = (Math.PI / 2) * R / (gridN * 4);
    return data.rivers.map((r, id) => {
        const src = decode(r.pts, Float32Array), n = src.length / 8;
        const dir = k => [src[k * 8], src[k * 8 + 1], src[k * 8 + 2]];
        const s = new Float64Array(n);
        for (let k = 1; k < n; k++) {
            const a = dir(k - 1), b = dir(k);
            s[k] = s[k - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) * R;
        }
        const kappa = new Float64Array(n);
        for (let k = 1; k + 1 < n; k++) {
            const a = dir(k - 1), d = dir(k), b = dir(k + 1);
            const f0 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]], f1 = [b[0] - d[0], b[1] - d[1], b[2] - d[2]];
            const l0 = Math.hypot(...f0), l1 = Math.hypot(...f1);
            if (!(l0 > 0 && l1 > 0)) continue;
            const cr = [f0[1] * f1[2] - f0[2] * f1[1], f0[2] * f1[0] - f0[0] * f1[2], f0[0] * f1[1] - f0[1] * f1[0]];
            kappa[k] = ((cr[0] * d[0] + cr[1] * d[1] + cr[2] * d[2]) / (l0 * l1)) / (0.5 * (l0 + l1) * R);
        }
        const slopeAt = k => {
            const a = Math.max(0, k - 1), b = Math.min(n - 1, k + 1);
            return Math.max(0, (src[a * 8 + 3] - src[b * 8 + 3]) / Math.max(1, s[b] - s[a]));
        };
        // the water it ends in: its lake's level, or the sea's (the river's last point stands its flow depth over
        // the ground there: as the mouth's level it held the whole river at least that high, up to a metre over a
        // coastal flat beside it)
        const endLevel = r.dest.kind === 'lake' ? lakeLevels[r.dest.id] : r.dest.kind === 'sea' && Number.isFinite(seaLevel) ? seaLevel : null;
        // no higher than the lake it leaves: its level is the lake's (refineLakes.mjs lowers a lake to what the drawn
        // ground holds; the river's levels came from the solve, and its first metres stood over the lake as a step)
        const srcLake = r.fromLake >= 0 ? lakeLevels[r.fromLake] : undefined, top = Number.isFinite(srcLake) ? srcLake : Infinity;
        const points = new Float32Array(n * st);
        let maxHw = 0;
        for (let k = 0; k < n; k++) {
            const o = k * 8, level = Math.min(src[o + 3], top), hw = src[o + 4], depth = src[o + 5], q = src[o + 6], wet = src[o + 7] > 0;
            const slope = slopeAt(k), skew = Math.max(-0.35, Math.min(0.35, -0.7 * kappa[k] * hw));
            const speed = Math.max(0.3, Math.min(3.5, Math.pow(0.75 * depth, 2 / 3) * Math.sqrt(Math.max(slope, 1e-5)) / 0.035));
            const guard = wet ? level : -1e20;
            maxHw = Math.max(maxHw, hw);
            // Foam: the reach's stream power per unit of bed (rho g Q S / width, W/m2): whitewater from about 100,
            // white all over from about 2000. (From the slope alone it was white from 3.4 %: every mountain stream an
            // even sheet of foam, the near simulation's wakes and eddies behind rocks buried in it.)
            const power = 9810 * q * slope / Math.max(2 * hw, 0.5);
            const foam = Math.max(0, Math.min(1, Math.log10(Math.max(power, 1) / 100) / Math.log10(20)));
            points.set([src[o], src[o + 1], src[o + 2], level, hw, depth, speed, q, level, wet ? -1 : 0, skew,
                foam, kappa[k], level + freeboard * depth, -1e4, -1e4, level, depth,
                guard, 0], k * st);
        }
        // its falls, before anything reads its points (the channel's carve, the water, its cells: all from these)
        const baked = falls ? bakeRiverWaterfalls(points, st, s, falls) : { points, arc: s, waterfalls: [], cascades: [] };
        const pts = baked.points, arc = baked.arc, m = pts.length / st, at = k => [pts[k * st], pts[k * st + 1], pts[k * st + 2]];
        // segment sub-cells: listed on the cube face (segmentSubCells); across a face edge probed in the segment's
        // own tangent frame (reaches run for tens of km)
        const reach = maxHw * riverShapeMaxScale(C) + C.bankW + C.blendW + 1, stepM = Math.min(20, subCellM / 3);
        const segCellStart = new Int32Array(m), ids = [], coarse = new Set();
        for (let k = 0; k + 1 < m; k++) {
            segCellStart[k] = ids.length;
            const a = at(k), b = at(k + 1);
            coarse.add(dirToCell(a, gridN));
            if (segmentSubCells(a, b, reach + 20, R, gridN, 4, ids)) continue;
            const m = [a[0] + b[0], a[1] + b[1], a[2] + b[2]], l = Math.hypot(...m);
            const frame = { c: m.map(v => v / l) };
            Object.assign(frame, tangentBasis(frame.c));
            const [ax, ay] = dirToPlane(a, frame, R), [bx, by] = dirToPlane(b, frame, R);
            for (const c of segmentCells(ax, ay, bx, by, reach, (x, y) => dirToCellSub(planeToDir(x, y, frame, R), gridN, 4),
                { stepM, marginM: 20 })) ids.push(c);
        }
        segCellStart[m - 1] = ids.length;
        coarse.add(dirToCell(at(m - 1), gridN));
        // where it meets its lake or the sea (the river field carries the river into that water); not at an end the
        // exporter found no drawn water at (startDry / endDry: the river ends on land there)
        const mouths = [];
        const landM = hw => Math.min(Math.max(hw * 8, 64), 144);
        if (r.fromLake >= 0 && !r.startDry && n > 2) mouths.push({ s: 0.5 * (arc[0] + arc[1]), level: Math.min(src[3], top), hw: src[4], sign: -1, landM: landM(src[4]) });
        if ((r.dest.kind === 'lake' || r.dest.kind === 'sea') && !r.endDry && n > 2) {
            const k = n - 1;
            mouths.push({ s: 0.5 * (arc[m - 2] + arc[m - 1]), level: endLevel ?? src[k * 8 + 3], hw: src[k * 8 + 4], sign: 1, landM: landM(src[k * 8 + 4]) });
        }
        if (mouths.length === 2) for (const m of mouths) m.landM = Math.min(m.landM, Math.max(1, 0.45 * Math.abs(mouths[1].s - mouths[0].s)));
        return { id, riverId: id, fromLake: r.fromLake, dest: r.dest,
            lengthM: arc[m - 1], points: pts, stride: st, waterfalls: baked.waterfalls, cascades: baked.cascades, segCellStart, segCells: Int32Array.from(ids), cells: Int32Array.from(coarse).sort(),
            gridN, mouths, structured: true, representation: 'erosion-oracle-reach-v1', source: r.source, qMax: r.qMax };
    });
}
