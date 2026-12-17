// A whole-planet oracle level on the cube-sphere grid of core/world/hydrology/waterGraph.js.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { dirToCell, dirToFaceUV, faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';
import { groundRelief, reliefParams, unpackHardness } from '../../../core/world/terrain-generator/groundRelief.js';
import { oracleWetnessAt } from '../../../core/world/terrain-generator/oracleWetness.js';
import { ORACLE_FIELDS } from '../../../core/world/terrain-generator/oracleDetail.wgsl.js';

export async function readNpy(path) {
    const buf = await readFile(path);
    if (buf.toString('latin1', 1, 6) !== 'NUMPY') throw new Error(`${path}: not a .npy file`);
    const major = buf[6];
    const at = major === 1 ? 10 : 12;
    const hlen = major === 1 ? buf.readUInt16LE(8) : buf.readUInt32LE(8);
    const header = buf.toString('latin1', at, at + hlen);
    const descr = /'descr':\s*'([^']+)'/.exec(header)[1];
    if (/'fortran_order':\s*True/.test(header)) throw new Error(`${path}: Fortran order`);
    const body = buf.buffer.slice(buf.byteOffset + at + hlen, buf.byteOffset + buf.byteLength);
    const types = { '<f4': Float32Array, '<f8': Float64Array, '|u1': Uint8Array, '<i4': Int32Array };
    if (!types[descr]) throw new Error(`${path}: dtype ${descr} not supported`);
    return new types[descr](body);
}

const exists = async p => !!(await stat(p).catch(() => null));

/**
 * Stop unless `value` (a source's planet radius, m) is given, finite, positive and within 1e-6 of `expected` (the
 * game samples' radius): an oracle built for another planet must not be relabelled with this one's radius. The same
 * for sea level (seaLevel, m) when both are given: within 1 mm.
 */
export function checkPlanet(what, value, expected, seaLevel = undefined, expectedSea = undefined) {
    const r = Number(value), e = Number(expected);
    if (!(Number.isFinite(e) && e > 0)) throw new Error(`the game samples give an invalid planet radius (${expected})`);
    if (value === undefined || value === null || !Number.isFinite(r) || r <= 0)
        throw new Error(`${what} does not give a valid planet radius (${value}): it cannot be checked against ${e} m`);
    if (Math.abs(r - e) > 1e-6 * e) throw new Error(`${what} is for a planet of radius ${r} m, the game samples are for ${e} m`);
    if (seaLevel !== undefined && expectedSea !== undefined && Math.abs(Number(seaLevel) - Number(expectedSea)) > 1e-3)
        throw new Error(`${what} has sea level ${seaLevel} m, the game samples ${expectedSea} m`);
}

/**
 * The level's fields: h (oracle ground), hGame (the game's), lake (water surface, -Infinity off lakes),
 * ocean (the level's sea: ocean.npy, or the game's ground at or below sea level), ground (oracle land,
 * the game's sea floor under its sea).
 */
export async function openLevel(levelDir, seaLevel) {
    const meta = JSON.parse(await readFile(join(levelDir, 'meta.json'), 'utf8'));
    const N = meta.N;
    const h = await readNpy(join(levelDir, 'h.npy'));
    const hGame = await readNpy(join(levelDir, 'h_game.npy'));
    const lakeDepth = await readNpy(join(levelDir, 'lake_depth.npy'));
    if (h.length !== 6 * N * N) throw new Error('level size mismatch');
    const ocean = (await exists(join(levelDir, 'ocean.npy')))
        ? await readNpy(join(levelDir, 'ocean.npy')) : Uint8Array.from(hGame, v => (v <= seaLevel ? 1 : 0));
    const ground = new Float32Array(h.length);
    const lake = new Float32Array(h.length);
    for (let i = 0; i < h.length; i++) {
        ground[i] = ocean[i] ? Math.min(hGame[i], seaLevel) : h[i];
        lake[i] = lakeDepth[i] > 0 ? h[i] + lakeDepth[i] : -Infinity;
    }
    return { meta, N, h, hGame, lakeDepth, ocean, ground, lake };
}

/** Bilinear weights of the four cell centres around direction d (taps beyond a face edge: the neighbour face's cells). */
export function cellTaps(d, N) {
    const frame = dirToFaceUV(d);
    const u = frame.u * N - 0.5, v = frame.v * N - 0.5;
    const i = Math.floor(u), j = Math.floor(v);
    const taps = [];
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        taps.push({
            cell: dirToCell(faceUVToDir(frame.face, (i + dx + 0.5) / N, (j + dy + 0.5) / N), N),
            w: (dx ? u - i : 1 - u + i) * (dy ? v - j : 1 - v + j),
        });
    }
    return taps;
}

/**
 * The level's ground at direction d, interpolated by Keys' cubic convolution (a = -0.5) over the 4 x 4 cell centres
 * around it and held within the lowest and highest of the 2 x 2 nearest (so it makes no new pit or peak between
 * cells). Bilinear values of a cell grid draw a diagonal ridge or valley as a staircase of cells, which the game's
 * spline keeps; this does not. Taps beyond a face edge read the neighbour face's cells.
 */
const keys = t => {
    t = Math.abs(t);
    return t < 1 ? 1.5 * t * t * t - 2.5 * t * t + 1 : t < 2 ? -0.5 * t * t * t + 2.5 * t * t - 4 * t + 2 : 0;
};
export function sampleCubicHeld(field, d, N) {
    const frame = dirToFaceUV(d);
    const u = frame.u * N - 0.5, v = frame.v * N - 0.5;
    const i = Math.floor(u), j = Math.floor(v), fu = u - i, fv = v - j;
    let s = 0, lo = Infinity, hi = -Infinity;
    for (let dy = -1; dy < 3; dy++) {
        const wy = keys(fv - dy);
        for (let dx = -1; dx < 3; dx++) {
            const z = field[dirToCell(faceUVToDir(frame.face, (i + dx + 0.5) / N, (j + dy + 0.5) / N), N)];
            s += z * wy * keys(fu - dx);
            if (dx >= 0 && dx < 2 && dy >= 0 && dy < 2) { lo = Math.min(lo, z); hi = Math.max(hi, z); }
        }
    }
    return Math.min(hi, Math.max(lo, s));
}

export function sampleField(field, d, N) {
    let s = 0;
    for (const { cell, w } of cellTaps(d, N)) s += field[cell] * w;
    return s;
}

// The planet's drawn ground, as planetCutPreview.wgsl.js atlasSampler draws it. Each cube face draws a cubic B-spline
// of its own nodes (its grid extended past its edges, the taps there read bilinearly from the face that holds
// them); within PLANET_EDGE_BLEND nodes of a face's edge the splines of the faces there are averaged, weighted by how
// far inside each face the point lies. The weights are a function of the direction alone, so every face draws the
// same ground along an edge they share, and nothing changes deeper inside a face.
export const PLANET_EDGE_BLEND = 1.0;
// the step (m) of the spline's slope for the ground relief (groundRelief.js): central differences
const RELIEF_STEP_M = 4;
const cubeAt = (face, x, y) => [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][face];
const bsplineWeights = t => { const a = 1 - t; return [a * a * a / 6, (4 - 6 * t * t + 3 * t * t * t) / 6, (1 + 3 * t + 3 * t * t - 3 * t * t * t) / 6, t * t * t / 6]; };

/**
 * The node taps of the planet's drawn ground at direction d, for an atlas of `cells` cells to a face's edge: flat
 * [node id, weight, ...] in out (cleared), node id face * (cells + 1)^2 + y * (cells + 1) + x. Weights sum to one.
 */
export function planetTaps(d, cells, out) {
    const span = cells + 1, W = PLANET_EDGE_BLEND;
    out.length = 0;
    const own = dirToFaceUV(d), px0 = own.u * cells, py0 = own.v * cells, faces = [own.face];
    if (Math.min(px0, cells - px0) < W) faces.push(dirToFaceUV(cubeAt(own.face, own.u > 0.5 ? 2 : -2, 0)).face);
    if (Math.min(py0, cells - py0) < W) faces.push(dirToFaceUV(cubeAt(own.face, 0, own.v > 0.5 ? 2 : -2)).face);
    const bilinear = (g, k) => {   // the node taps around direction g, weight k
        const f = dirToFaceUV(g), px = Math.min(Math.max(f.u * cells, 0), cells), py = Math.min(Math.max(f.v * cells, 0), cells);
        const x = Math.min(Math.floor(px), cells - 1), y = Math.min(Math.floor(py), cells - 1), tx = px - x, ty = py - y;
        const base = f.face * span * span + y * span + x;
        out.push(base, k * (1 - tx) * (1 - ty), base + 1, k * tx * (1 - ty), base + span, k * (1 - tx) * ty, base + span + 1, k * tx * ty);
    };
    let total = 0;
    const start = [];
    for (const face of faces) {
        const n = cubeAt(face, 0, 0), u = cubeAt(face, 1, 0).map((a, i) => a - n[i]), v = cubeAt(face, 0, 1).map((a, i) => a - n[i]);
        const dn = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
        const px = ((d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / dn * 0.5 + 0.5) * cells;
        const py = ((d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / dn * 0.5 + 0.5) * cells;
        const z = Math.min((Math.min(px, cells - px, py, cells - py) + W) / (2 * W), 1);
        if (!(z > 0)) continue;
        const r = z * z * (3 - 2 * z), nx = Math.floor(px), ny = Math.floor(py), wx = bsplineWeights(px - nx), wy = bsplineWeights(py - ny);
        start.push(out.length);
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
            const x = nx + i - 1, y = ny + j - 1, k = r * wx[i] * wy[j];
            if (x >= 0 && y >= 0 && x <= cells && y <= cells) out.push(face * span * span + y * span + x, k);
            else bilinear(cubeAt(face, x / cells * 2 - 1, y / cells * 2 - 1), k);
        }
        total += r;
    }
    for (let t = 1; t < out.length; t += 2) out[t] /= total;
    return out;
}

/**
 * The game's oracle terrain (exportAtlas.mjs output): the planet's nodes with the low relief of their gentle ground
 * (groundRelief.js, when the export's oracle.json has it), then each site window blended in over its halo, as
 * planetCutPreview.wgsl.js oracleHeight_d does (less the meso gullies, which are on slopes only). drawn(d) is the shader's own interpolation (planetTaps:
 * the faces' cubic B-splines, joined at their edges; the windows' splines with clamped taps), at any span the export
 * has (ORACLE_NODES).
 */
export async function openAtlas(dir) {
    const { gunzipSync } = await import('node:zlib');
    const meta = JSON.parse(await readFile(join(dir, 'oracle.json'), 'utf8'));
    const raw = gunzipSync(await readFile(join(dir, 'oracle.bin.gz')));
    const v = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
    const { span, offset, scale } = meta, cells = span - 1;
    // fine windows (layer 6 row 0 second value 2): a window node's height carries a fraction in its second channel
    const fineWindows = (meta.layers ?? 6) > 6 && v[2 * (6 * span * span) + 1] === 2;
    const tap = (layer, x, y) => {
        const at = 2 * (layer * span * span + y * span + x);
        return (v[at] + (fineWindows && layer > 6 ? v[at + 1] / 65536 : 0)) / scale - offset;
    };
    const bilinear = (layer, px, py, maxX, maxY) => {
        const x = Math.min(Math.max(Math.floor(px), 0), maxX - 1), y = Math.min(Math.max(Math.floor(py), 0), maxY - 1);
        const tx = Math.min(Math.max(px - x, 0), 1), ty = Math.min(Math.max(py - y, 0), 1);
        return (tap(layer, x, y) * (1 - tx) + tap(layer, x + 1, y) * tx) * (1 - ty)
            + (tap(layer, x, y + 1) * (1 - tx) + tap(layer, x + 1, y + 1) * tx) * ty;
    };
    const cube = (face, x, y) => [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][face];
    const plane = (face, d) => {
        const n = cube(face, 0, 0), u = cube(face, 1, 0).map((a, i) => a - n[i]), w = cube(face, 0, 1).map((a, i) => a - n[i]);
        const dn = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
        return [(d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / dn, (d[0] * w[0] + d[1] * w[1] + d[2] * w[2]) / dn, dn];
    };
    // cubic B-spline weights (planetCutPreview.wgsl.js planetCutCubic)
    const bs = t => { const a = 1 - t; return [a * a * a / 6, (4 - 6 * t * t + 3 * t * t * t) / 6, (1 + 3 * t + 3 * t * t - 3 * t * t * t) / 6, t * t * t / 6]; };
    const spline = (layer, px, py, clampTo) => {
        const nx = Math.floor(px), ny = Math.floor(py), wx = bs(px - nx), wy = bs(py - ny);
        let s = 0;
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
            let x = nx + i - 1, y = ny + j - 1;
            if (clampTo) { x = Math.min(Math.max(x, 0), clampTo[0]); y = Math.min(Math.max(y, 0), clampTo[1]); }
            s += tap(layer, x, y) * wx[i] * wy[j];
        }
        return s;
    };
    const smooth = t => t * t * (3 - 2 * t);
    const taps = [];
    // the planet's spline alone (oracleSample_d)
    const planet = d => {
        planetTaps(d, cells, taps);
        let h = 0;
        for (let t = 0; t < taps.length; t += 2) h += v[2 * taps[t]] / scale * taps[t + 1];
        return h - offset;
    };
    // The low relief (groundRelief_d): the spline's slope by central differences over RELIEF_STEP_M, the rock's
    // hardness bilinear between the own face's nodes.
    const relief = reliefParams(meta.relief), radius = meta.radius, hardOn = meta.fields === ORACLE_FIELDS.format;
    if (relief && !(radius > 0)) throw new Error(`${dir}: an export with ground relief needs its radius`);
    // With peat the relief gives way where the export's wetness (its wetness.bin, as the game reads it) is wet through.
    let wetBytes = null;
    if (relief?.peat) {
        const wm = JSON.parse(await readFile(join(dir, 'wetness.json'), 'utf8').catch(() => 'null'));
        if (wm) {
            if (wm.format !== 'erosion-oracle-wetness-v1' || wm.radius !== radius || wm.span !== span || wm.layers !== 6) throw new Error(`${dir}: its wetness is of another export`);
            wetBytes = gunzipSync(await readFile(join(dir, 'wetness.bin.gz')));
            if (wetBytes.length !== 6 * span * span) throw new Error(`${dir}: wetness extent`);
        }
    }
    const e1 = [0, 0, 0], e2 = [0, 0, 0], q = [0, 0, 0];
    const at = (d, e, s) => {
        const eps = s * RELIEF_STEP_M / radius;
        q[0] = d[0] + e[0] * eps; q[1] = d[1] + e[1] * eps; q[2] = d[2] + e[2] * eps;
        const l = Math.hypot(q[0], q[1], q[2]);
        q[0] /= l; q[1] /= l; q[2] /= l;
        return planet(q);
    };
    const hardness = d => {
        if (!hardOn) return 0;
        const f = dirToFaceUV(d), px = f.u * cells, py = f.v * cells;
        const x = Math.min(Math.max(Math.floor(px), 0), cells - 1), y = Math.min(Math.max(Math.floor(py), 0), cells - 1);
        const tx = Math.min(Math.max(px - x, 0), 1), ty = Math.min(Math.max(py - y, 0), 1);
        let s = 0, w = 0;
        for (let k = 0; k < 4; k++) {
            const ox = k & 1, oy = k >> 1, [hv, hw] = unpackHardness(v[2 * (f.face * span * span + (y + oy) * span + x + ox) + 1]);
            const wk = (ox ? tx : 1 - tx) * (oy ? ty : 1 - ty) * hw;
            s += hv * wk; w += wk;
        }
        return w > 0.001 ? s / w : 0;
    };
    const reliefAt = d => {
        const a = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], k = a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
        e1[0] = a[0] - d[0] * k; e1[1] = a[1] - d[1] * k; e1[2] = a[2] - d[2] * k;
        const l = Math.hypot(e1[0], e1[1], e1[2]);
        e1[0] /= l; e1[1] /= l; e1[2] /= l;
        e2[0] = d[1] * e1[2] - d[2] * e1[1]; e2[1] = d[2] * e1[0] - d[0] * e1[2]; e2[2] = d[0] * e1[1] - d[1] * e1[0];
        const gx = (at(d, e1, 1) - at(d, e1, -1)) / (2 * RELIEF_STEP_M), gy = (at(d, e2, 1) - at(d, e2, -1)) / (2 * RELIEF_STEP_M);
        return groundRelief(d, radius, Math.hypot(gx, gy), hardness(d), relief, oracleWetnessAt(d, wetBytes, span, radius));
    };
    return {
        meta,
        /** The placed wetness at d its relief's peat reads (oracleWetness.js), -1 where it reads none. */
        wetness: d => oracleWetnessAt(d, wetBytes, span, radius),
        /** The low relief (m) at d (groundRelief.js), 0 where the export has none. */
        relief: d => (relief ? reliefAt(d) : 0),
        /** The terrain the game draws (oracleHeight_d): the shader's own interpolation. */
        drawn(d) {
            let h = planet(d);
            if (relief) h += reliefAt(d);
            for (const w of meta.windows ?? []) {
                const [x, y, dn] = plane(w.face, d);
                if (dn <= 0.5) continue;
                const wx = (x * 0.5 + 0.5) * w.N - w.i0, wy = (y * 0.5 + 0.5) * w.N - w.j0;
                const edge = Math.min(wx, w.nx - wx, wy, w.ny - wy), start = 0.25 * w.halo;
                if (edge <= start) continue;
                const k = smooth(Math.min(1, (edge - start) / (w.halo - start)));
                h = h * (1 - k) + spline(w.layer, wx, wy, [w.nx, w.ny]) * k;
            }
            return h;
        },
        /** The lake surface over d (metres), -Infinity off lakes: the atlas's second channel at the nodes around d
         * (none in an export whose second channel holds the rock fields). */
        water(d) {
            if (meta.fields) return -Infinity;   // the second channel holds the rock (exportAtlas.mjs packRockFields), no lakes
            const surface = (layer, x, y) => { const g = v[2 * (layer * span * span + y * span + x) + 1]; return g ? g / scale - offset : -Infinity; };
            const around = (layer, px, py, maxX, maxY) => {
                const x = Math.min(Math.max(Math.floor(px), 0), maxX - 1), y = Math.min(Math.max(Math.floor(py), 0), maxY - 1);
                return Math.max(surface(layer, x, y), surface(layer, x + 1, y), surface(layer, x, y + 1), surface(layer, x + 1, y + 1));
            };
            const f = dirToFaceUV(d);
            let w = around(f.face, f.u * cells, f.v * cells, cells, cells);
            for (const win of meta.windows ?? []) {
                const [x, y, dn] = plane(win.face, d);
                if (dn <= 0.5) continue;
                const px = (x * 0.5 + 0.5) * win.N - win.i0, py = (y * 0.5 + 0.5) * win.N - win.j0;
                if (Math.min(px, win.nx - px, py, win.ny - py) > 0.25 * win.halo) w = Math.max(w, around(win.layer, px, py, win.nx, win.ny));
            }
            return w;
        },
        ground(d) {
            const f = dirToFaceUV(d);
            let h = bilinear(f.face, f.u * cells, f.v * cells, cells, cells);
            for (const w of meta.windows ?? []) {
                const [x, y, dn] = plane(w.face, d);
                if (dn <= 0.5) continue;
                const px = (x * 0.5 + 0.5) * w.N - w.i0, py = (y * 0.5 + 0.5) * w.N - w.j0;
                const edge = Math.min(px, w.nx - px, py, w.ny - py), start = 0.25 * w.halo;
                if (edge <= start) continue;
                const t = Math.min(1, (edge - start) / (w.halo - start)), k = t * t * (3 - 2 * t);
                h = h * (1 - k) + bilinear(w.layer, px, py, w.nx, w.ny) * k;
            }
            return h;
        },
    };
}
