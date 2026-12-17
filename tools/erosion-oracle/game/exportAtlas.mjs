// Bake a whole-planet oracle level (L0 or L1) into the game's cube-node atlas for ?planetCut=4 ("erosion oracle").
//
//   node tools/erosion-oracle/game/exportAtlas.mjs LEVEL_DIR GAME_SAMPLES_JSON OUT_DIR
//
// Nodes are the shared cube-grid corners the shader reads (planetCutPreview.wgsl.js): node (x, y) of a face is
// faceUVToDir(face, x / N, y / N), so a node on a face edge or corner is the same direction, and gets the same
// value, from every face that holds it. Values are bilinear in the level's cell-centred field at that direction
// (taps beyond a face edge land in the neighbouring face's cells, as in tools/planet-solve/cutAtlas.mjs).
//   r: height (m): the oracle's land; the game's own sea floor where the oracle has sea
//   g: lake water surface (m) where any of the four cells around the node is a lake, else 0 (no lake)
// Both as uint16 = round((m + OFFSET) * SCALE), the encoding core/world/terrain-generator/planetCutPreview.js reads.
//
//   node tools/erosion-oracle/game/exportAtlas.mjs LEVEL_DIR GAME_SAMPLES_JSON OUT_DIR [SITES_DIR]
//
// With SITES_DIR, the site windows (SITES_DIR/<site>/L2 and L3, run_site.py) follow the six faces: layer 6 is a
// header, row 0 = (window count, 1), row k + 1 = window k as four texels (face, log2 N), (i0 + 32768,
// j0 + 32768), (nx, ny), (halo, layer); layer 7 + k holds window k's nodes, its cell corners: node (x, y) is the
// mean of the window cells around face point ((i0 + x) / N, (j0 + y) / N). The game blends a window in over its
// halo, coarse levels first, so the 50 m and 12 m solutions replace the 200 m one at the sites.
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { faceUVToDir } from '../../../core/world/hydrology/waterGraph.js';
import { ORACLE_ATLAS_OFFSET_M as OFFSET, ORACLE_ATLAS_SCALE as SCALE } from '../../../core/world/terrain-generator/planetCutPreview.js';
import { readdir, stat } from 'node:fs/promises';
import { dirToCell, dirToFaceUV } from '../../../core/world/hydrology/waterGraph.js';
import { tangentBasis, planeToDir, dirToPlane } from '../../../core/world/hydrology/lakeRefine.js';
import { RIVER_Q_MIN, taperSpring, decodeRows, encodeRows, networkLevels, spreadRivers, stitchHandovers, containedLevels } from './riverNetwork.mjs';
import { openLevel, openAtlas, cellTaps, sampleCubicHeld, readNpy, planetTaps as planetNodeTaps, checkPlanet } from './levelGrid.mjs';
import { ORACLE_FIELDS } from '../../../core/world/terrain-generator/oracleDetail.wgsl.js';
import { prefilterGrid, prefilterPlanet } from './splinePrefilter.mjs';
import { fitRiverNodes, riverCourse } from './riverCourse.mjs';
import { lakeRim, lowerUnderWater, lowerNecks } from './lakeGround.mjs';
import { sweepValleys } from './valleySweep.mjs';
import { lakeBasinNodes, outletCorridor, basinWater, LAKE_BASIN } from './lakeBasin.mjs';

const MASK_N = 64;
const MAX_LAKES = 4096;   // the game's lake capacity in lake-table worlds (gameEngine.js _tickWater)
const cubePoint = (face, x, y) => [[1, y, -x], [-1, y, x], [x, 1, -y], [x, -1, y], [x, y, 1], [-x, y, -1]][face];
const unit = v => { const l = Math.hypot(...v); return v.map(x => x / l); };

// A window's weight at direction d, as the game's oracleWindow_d computes it.
function windowWeight(w, d) {
    const normal = cubePoint(w.face, 0, 0), u = cubePoint(w.face, 1, 0).map((v, i) => v - normal[i]);
    const v = cubePoint(w.face, 0, 1).map((x, i) => x - normal[i]);
    const dn = d[0] * normal[0] + d[1] * normal[1] + d[2] * normal[2];
    if (dn <= 0.5) return 0;
    const px = ((d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / dn * 0.5 + 0.5) * w.N - w.i0;
    const py = ((d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / dn * 0.5 + 0.5) * w.N - w.j0;
    const edge = Math.min(px, w.nx - px, py, w.ny - py), start = 0.25 * w.halo;
    const t = Math.min(1, Math.max(0, (edge - start) / (w.halo - start)));
    return t * t * (3 - 2 * t);
}

// The cell of a window holding direction d, or -1.
function windowCell(w, d) {
    const normal = cubePoint(w.face, 0, 0), u = cubePoint(w.face, 1, 0).map((v, i) => v - normal[i]);
    const v = cubePoint(w.face, 0, 1).map((x, i) => x - normal[i]);
    const dn = d[0] * normal[0] + d[1] * normal[1] + d[2] * normal[2];
    const i = Math.floor(((d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / dn * 0.5 + 0.5) * w.N - w.i0);
    const j = Math.floor(((d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / dn * 0.5 + 0.5) * w.N - w.j0);
    return dn > 0 && i >= 0 && j >= 0 && i < w.nx && j < w.ny ? j * w.nx + i : -1;
}

/**
 * The lakes of one grid as the game's lake records: centre, water level, and a MASK_N^2 tangent-plane mask
 * (2 = water) of the lake's cells, one texel wider all round (the terrain hides the water over dry ground).
 * cellDir(c) is the cell's direction, cellOf(d) the cell holding direction d; label/depth/h per cell.
 */
// A lake's mask is its water as the game draws it: the game draws a lake's surface inside the mask wherever the
// drawn ground is under it. From the lake's own cells, the mask takes in every texel whose drawn ground is under
// the lake's level and connects to them (the drawn terrain is a smoothing spline of the oracle's: its hollow
// reaches past the cells, and holes in the cells can be under water), never the sea nor another lake of the
// grid; then one texel more, so the drawn shore (where the ground meets the level) lies inside it. The frame
// grows until that water is inside it.
function gridLakes({ cells, cellDir, cellOf, label, depth, h, cellM, R, keep, source, drawn, seaLevel, corridor = null }) {
    const groups = new Map();
    for (const c of cells) if (depth[c] > 0 && label[c] >= 0) {
        if (!groups.has(label[c])) groups.set(label[c], []);
        groups.get(label[c]).push(c);
    }
    const lakes = [];
    for (const [id, members] of groups) {
        const sum = [0, 0, 0];
        let level = -Infinity;
        for (const c of members) {
            const d = cellDir(c);
            for (let k = 0; k < 3; k++) sum[k] += d[k];
            level = Math.max(level, h[c] + depth[c]);
        }
        const centre = unit(sum);
        if (!keep(centre)) continue;
        const frame = { c: centre, ...tangentBasis(centre) };
        let extent = 0;
        for (const c of members) extent = Math.max(extent, ...dirToPlane(cellDir(c), frame, R).map(Math.abs));
        let wet, reach, spacing, drawnCells = 0;
        if (VALLEY_SWEEP) {
            // the water its drawn basin holds (lakeBasin.mjs basinWater), within the lake and LAKE_FRAME_CELLS around
            reach = extent + LAKE_FRAME_CELLS * cellM;
            spacing = 2 * reach / MASK_N;
            const b = basinWater({ n: MASK_N, spacing, level, bandM: LAKE_SHORE_BAND_M, bandReachM: LAKE_SHORE_BAND_REACH_M, texel: (u, v) => {
                const d = planeToDir(-reach + u * spacing, -reach + v * spacing, frame, R), c = cellOf(d), g = drawn(d);
                const mine = c >= 0 && label[c] === id && depth[c] > 0;
                return { own: mine, forbidden: (c >= 0 && depth[c] > 0 && !mine) || g < seaLevel, g };
            } });
            wet = b.mask;
            drawnCells = b.drawnTexels;
            level = b.level;
        }
        for (let grow = 1.5; !VALLEY_SWEEP; grow *= 2) {
            reach = extent + grow * cellM;
            spacing = 2 * reach / MASK_N;
            const at = (i, j) => planeToDir(-reach + (i + 0.5) * spacing, -reach + (j + 0.5) * spacing, frame, R);
            const state = new Uint8Array(MASK_N * MASK_N);   // 1 own cell, 2 open (under the level), 3 shore band, 0 closed
            for (let j = 0; j < MASK_N; j++) for (let i = 0; i < MASK_N; i++) {
                const d = at(i, j), c = cellOf(d), g = drawn(d);
                if (c >= 0 && label[c] === id && depth[c] > 0) state[j * MASK_N + i] = 1;
                else if (g >= seaLevel && !(c >= 0 && depth[c] > 0)) {
                    if (g < level && !(VALLEY_SWEEP && corridor && c >= 0 && corridor[c] && g < level - LAKE_SPILL_M)) state[j * MASK_N + i] = 2;
                    else if (VALLEY_SWEEP && g >= level && g < level + LAKE_SHORE_BAND_M) state[j * MASK_N + i] = 3;
                }
            }
            // every cell of the lake in it, not only those under a texel's centre: an arm narrower than a texel
            // (669 m on lake 2, 43 km across) fell between the centres, and the game drew the lake in pieces
            for (const c of members) {
                const [x, y] = dirToPlane(cellDir(c), frame, R), i = Math.floor((x + reach) / spacing), j = Math.floor((y + reach) / spacing);
                if (i >= 0 && j >= 0 && i < MASK_N && j < MASK_N) state[j * MASK_N + i] = 1;
            }
            wet = new Uint8Array(MASK_N * MASK_N);
            const queue = [];
            for (let t = 0; t < state.length; t++) if (state[t] === 1) { wet[t] = 1; queue.push(t); }
            let edge = false;
            for (let q = 0; q < queue.length; q++) {
                const t = queue[q], i = t % MASK_N, j = (t - i) / MASK_N;
                if (i === 0 || j === 0 || i === MASK_N - 1 || j === MASK_N - 1) { if (state[t] === 2) edge = true; continue; }
                for (const n of [t - 1, t + 1, t - MASK_N, t + MASK_N]) if (!wet[n] && state[n] === 2) { wet[n] = 1; queue.push(n); }
            }
            // the shore band: at most LAKE_SHORE_BAND_REACH_M out from the water, through band texels
            if (VALLEY_SWEEP) {
                let front = queue.slice();
                for (let k = 0; k < Math.ceil(LAKE_SHORE_BAND_REACH_M / spacing) && front.length; k++) {
                    const next = [];
                    for (const t of front) {
                        const i = t % MASK_N, j = (t - i) / MASK_N;
                        for (const [a, b] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
                            if (i + a < 0 || j + b < 0 || i + a >= MASK_N || j + b >= MASK_N) continue;
                            const n = (j + b) * MASK_N + i + a;
                            if (!wet[n] && state[n] === 3) { wet[n] = 1; next.push(n); }
                        }
                    }
                    front = next;
                }
            }
            drawnCells = 0;
            for (let j = 0; j < MASK_N; j++) for (let i = 0; i < MASK_N; i++) if (wet[j * MASK_N + i] && drawn(at(i, j)) < level) drawnCells++;
            if (!edge || grow >= 12) break;
        }
        Object.assign(frame, { x0: -reach, y0: -reach, spacing, nx: MASK_N, ny: MASK_N });
        const bits = new Uint8Array(MASK_N * MASK_N / 8);   // row-major, bit (t & 7) of byte t >> 3
        for (let j = 0; j < MASK_N; j++) for (let i = 0; i < MASK_N; i++) {
            if (VALLEY_SWEEP) { const t = j * MASK_N + i; if (wet[t]) bits[t >> 3] |= 1 << (t & 7); continue; }   // basinWater's mask
            let any = 0;
            for (let b = Math.max(0, j - 1); b <= Math.min(MASK_N - 1, j + 1); b++)
                for (let a = Math.max(0, i - 1); a <= Math.min(MASK_N - 1, i + 1); a++) any |= wet[b * MASK_N + a];
            const t = j * MASK_N + i;
            if (any) bits[t >> 3] |= 1 << (t & 7);
        }
        lakes.push({ source, label: id, cells: members.length, areaKm2: members.length * cellM * cellM / 1e6,
            drawnKm2: drawnCells * spacing * spacing / 1e6, centre, levelM: level, frame, mask: Buffer.from(bits).toString('base64') });
    }
    return lakes;
}

const WINDOW_LEVELS = ['L2', 'L3'];

// The oracle's river network (oracle/rivers.py extract): nodes with Q >= RIVER_Q_MIN on land, out of lakes; a
// reach runs from a source or junction down the receiver tree to the next junction, lake or sea node. Bankfull
// hydraulic geometry as the oracle's: width 3.5 Q^0.5, depth 0.30 Q^0.35; the water surface FREEBOARD depths
// under the ground the game draws (its channel is carved by the game), non-increasing downstream. Where it runs:
// riverCourse.mjs (the valley floor of the drawn terrain, curves through junctions, meanders).
const FREEBOARD = 0.25, SHORE_REACH = 3;

// GROUND_ONLY=1: the terrain alone (the oracle's ground as the corner means, no node moved for any water, no lake
// surfaces), for water derived from the drawn terrain itself (flowWater.mjs).
const GROUND_ONLY = process.env.GROUND_ONLY === '1';
// Two ways to draw the oracle's ground less smoothed (the game's approximating spline lifts a narrow valley's floor):
// ORACLE_PREFILTER=1 writes B-spline coefficients so the drawn surface passes through the node values
// (splinePrefilter.mjs; planet and windows), with the oracle's own water too (the lakes' ground is lowered under
// their water first, then prefiltered, and the lake masks and river levels are measured on that drawn ground);
// ORACLE_NODES=2 (GROUND_ONLY only) draws the planet from twice as many nodes to a face's edge (the level's ground
// interpolated at the cell centres and edges too, not only at the corners; the atlas's layers grow to the planet's
// span).
const PREFILTER = process.env.ORACLE_PREFILTER === '1', NODES = Number(process.env.ORACLE_NODES ?? 1);
// ORACLE_NODE_INTERP=keys: the planet's ground nodes from a cubic of the level's cells (levelGrid.mjs sampleCubicHeld:
// Keys' kernel, held within the nearest four cells) instead of bilinear. With ORACLE_NODES=2 bilinear nodes draw every
// diagonal ridge, valley and shore as a staircase of the level's cells (the meso gullies then come and go in
// rectangles where its slope does); the cubic draws them smooth, and holds fewer closed hollows. Rock fields stay
// bilinear.
const NODE_INTERP = process.env.ORACLE_NODE_INTERP ?? 'bilinear';
if (!['bilinear', 'keys'].includes(NODE_INTERP)) throw new Error('ORACLE_NODE_INTERP: bilinear or keys');
// VALLEY=1: the oracle's valleys swept along its rivers into the planet's nodes (valleySweep.mjs), and no node
// lowered to fit a river (lowerUnderRivers only measures what would be left above the water); best with
// ORACLE_NODES=2 and ORACLE_PREFILTER=1. Planet only (no site windows).
const VALLEY_SWEEP = process.env.VALLEY === '1';
if (NODES !== 1 && !GROUND_ONLY && !VALLEY_SWEEP) throw new Error('ORACLE_NODES needs GROUND_ONLY=1 or VALLEY=1');
// With VALLEY=1 the oracle's lakes too are drawn so the game's per-tile micro relief (advancedTerrainCompute.wgsl.js
// landscapeMicroM: +-2.5 m on grass, 4.8 m in forest) shapes their shores and nothing else:
// - LAKE_BED_M: the lake's cells drawn at least this far under its level (most L1 lakes are fills under 3 m deep,
//   and the relief stood through them as speckles of land all over the water);
// - the mask takes in the shore band, the ground up to LAKE_SHORE_BAND_M over the level, so the relief's hollows
//   there hold water and the water ends on the ground, not on the mask's texels (the sawtooth); never ground more
//   than LAKE_SPILL_M under the level along an outlet's path (lakeBasin.mjs outletCorridor: its valley falling away).
// The bed and the rim are set on the nodes directly (lakeBasin.mjs lakeBasinNodes) before the valleys are swept.
const LAKE_BED_M = 3.5, LAKE_SHORE_BAND_M = 3, LAKE_SHORE_BAND_REACH_M = 300, LAKE_SPILL_M = 0.5, LAKE_FRAME_CELLS = 4;
if (!Number.isInteger(NODES) || NODES < 1 || NODES > 4) throw new Error('ORACLE_NODES: 1 to 4');
const RAISE = process.env.RAISE === '1', RAISE_CLEAR_M = 0.15;

function gridRivers({ n, receiver, Q, lakeDepth, lakeLabel, ocean, h, cellDir, cellM, owned, lakeIndex, lakeWater, drawn, seaLevel,
    radiusM, source }) {
    const river = new Uint8Array(n), donors = new Int32Array(n), lakeInto = new Int32Array(n).fill(-1);
    const mainUp = new Int32Array(n).fill(-1);
    const wet = c => lakeDepth[c] > 0 || !!ocean[c];
    for (let c = 0; c < n; c++) river[c] = Q[c] >= RIVER_Q_MIN && !wet(c) ? 1 : 0;
    for (let c = 0; c < n; c++) {
        const j = receiver[c];
        if (j < 0) continue;
        if (river[c]) {
            donors[j]++;
            if (mainUp[j] < 0 || Q[c] > Q[mainUp[j]]) mainUp[j] = c;   // the main stem: the largest donor
        } else if (lakeDepth[c] > 0 && river[j]) lakeInto[j] = c;   // a lake's outlet
    }
    for (let c = 0; c < n; c++) if (river[c] && mainUp[c] < 0 && lakeInto[c] >= 0) mainUp[c] = lakeInto[c];
    const head = c => river[c] && (donors[c] === 0 || donors[c] >= 2);
    const down = c => { const j = receiver[c]; return j >= 0 && (river[j] || wet(j)) ? j : -1; };
    const nodes = [];
    for (let c = 0; c < n; c++) if (river[c]) nodes.push(c);
    const pos = fitRiverNodes({ nodes, up: c => mainUp[c], down, fixed: c => !owned(cellDir(c)), origin: cellDir,
        drawn, R: radiusM, spacing: cellM });
    // water surface: under the drawn ground, then non-increasing downstream (upstream first: Kahn order)
    const level = new Float32Array(n), depth = c => 0.30 * Math.max(Q[c], 0) ** 0.35;
    const left = new Int32Array(n), order = [];
    const waterLevel = c => (lakeDepth[c] > 0 ? h[c] + lakeDepth[c] : ocean[c] ? seaLevel : -Infinity);
    for (const c of nodes) {
        level[c] = drawn(pos(c)) - FREEBOARD * depth(c);
        if (lakeInto[c] >= 0) level[c] = Math.min(level[c], waterLevel(lakeInto[c]));   // out of a lake: not above it
        left[c] = donors[c];
        if (!donors[c]) order.push(c);
    }
    for (let k = 0; k < order.length; k++) {
        const c = order[k], j = receiver[c];
        if (j < 0 || !river[j]) continue;
        level[j] = Math.min(level[j], level[c]);
        if (--left[j] === 0) order.push(j);
    }
    // ...and not below the lake or sea it runs into (downstream first; keeps it non-increasing)
    const floor = new Float32Array(n).fill(-Infinity);
    for (let k = order.length - 1; k >= 0; k--) {
        const c = order[k], j = receiver[c];
        if (j < 0) continue;
        floor[c] = river[j] ? floor[j] : waterLevel(j);
        level[c] = Math.max(level[c], floor[c]);
    }
    const reachOfHead = new Map(), reaches = [];
    for (let s = 0; s < n; s++) {
        if (!head(s)) continue;
        const path = lakeInto[s] >= 0 ? [lakeInto[s], s] : [s];
        let j = receiver[s];
        while (j >= 0 && river[j] && !head(j)) { path.push(j); j = receiver[j]; }
        if (j >= 0) path.push(j);
        // the grid's own stretches (another grid draws the rest): runs of owned nodes, one node over each cut. A run
        // that starts after a node another grid owns enters this grid there (cutStart): stitchHandovers joins it to
        // the other grid's river that leaves there.
        let run = [], cutStart = false;
        const flush = (cut) => {
            if (run.length >= 2) {
                if (run[0] === path[0]) reachOfHead.set(s, reaches.length);   // the reach a junction at s feeds
                reaches.push({ nodes: run, cut, cutStart });
            }
            run = [];
        };
        path.forEach((c, i) => {
            if (owned(cellDir(c))) {
                // (or at a junction whose main stem another grid owns)
                if (!run.length) cutStart = i > 0 || (lakeInto[s] < 0 && mainUp[s] >= 0 && !owned(cellDir(mainUp[s])));
                run.push(c);
                return;
            }
            if (run.length) { run.push(c); flush(true); }
        });
        flush(false);
    }
    const out = [];
    const salt = [...source].reduce((a, ch) => Math.imul(a ^ ch.charCodeAt(0), 16777619) >>> 0, 2166136261);
    for (const r of reaches) {
        const nodes = r.nodes, last = nodes.at(-1), first = nodes[0];
        let dest = { kind: 'none' };
        if (!r.cut) {
            if (lakeDepth[last] > 0) dest = { kind: 'lake', id: lakeIndex(lakeLabel[last]) };
            else if (ocean[last]) dest = { kind: 'sea' };
            else if (head(last)) dest = { kind: 'river', reach: reachOfHead.get(last) ?? -1 };
        }
        // a lake or sea node takes the flow of the river node beside it (its own Q is the water body's)
        const q = nodes.map((c, k) => Math.max(wet(c) ? Q[nodes[k === 0 ? 1 : k - 1]] : Q[c], RIVER_Q_MIN));
        const nodeLevel = c => (river[c] ? level[c] : drawn(pos(c)) - FREEBOARD * depth(c));
        // the water a lake or sea node lies in, as the game draws it (a lake: its published mask, under its level)
        const inWater = c => (lakeDepth[c] > 0 ? lakeWater(lakeIndex(lakeLabel[c])) : ocean[c] ? (d => drawn(d) < seaLevel) : null);
        const course = riverCourse({
            ctrl: nodes.map(pos),
            before: river[first] && mainUp[first] >= 0 ? pos(mainUp[first]) : null,
            after: river[last] && nodes.at(-2) === mainUp[last] && down(last) >= 0 ? pos(down(last)) : null,
            q, cap: nodeLevel(first), floor: nodeLevel(last),
            startWater: wet(first) ? waterLevel(first) : null, endWater: wet(last) ? waterLevel(last) : null,
            startIn: inWater(first), endIn: inWater(last),
            drawn, R: radiusM, spacing: cellM, seed: (Math.imul(first, 2654435761) ^ salt) >>> 1,
            seaLevel, freeboard: FREEBOARD, shoreReach: SHORE_REACH,
        });
        // a river under the drawn sea from its first point on: none (a river joining it then meets the sea)
        if (!course) { out.push(null); continue; }
        if (course.sea) dest = { kind: 'sea' };
        // a spring (a head nothing flows into, in this grid's own ground): the stream starts as a trickle
        if (!r.cutStart && first === nodes[0] && river[first] && donors[first] === 0 && lakeInto[first] < 0) taperSpring(course.rows, radiusM);
        const pts = Float32Array.from(course.rows.flat());
        // a lake this grid has that another grid publishes (it owns the lake's centre): a hand-over too
        const goneFrom = lakeDepth[first] > 0 && lakeIndex(lakeLabel[first]) < 0 ? `${source}:${lakeLabel[first]}` : null;
        const goneTo = dest.kind === 'lake' && dest.id < 0 ? `${source}:${lakeLabel[last]}` : null;
        out.push({ source, fromLake: lakeDepth[first] > 0 ? lakeIndex(lakeLabel[first]) : -1, dest,
            ...(r.cutStart ? { cutStart: true } : {}), ...(goneFrom ? { goneFrom } : {}), ...(goneTo ? { goneTo } : {}),
            ...(course.startDry ? { startDry: true } : {}), ...(course.endDry ? { endDry: true } : {}),
            pts: Buffer.from(pts.buffer).toString('base64'), n: course.rows.length, qMax: Math.max(...nodes.map(c => Q[c])) });
    }
    // drop the drowned ones (null), renumbering the junction references (local reach indices)
    const keep = new Int32Array(out.length).fill(-1);
    let m = 0;
    out.forEach((r, i) => { if (r) keep[i] = m++; });
    const kept = out.filter(Boolean);
    for (const r of kept) if (r.dest.kind === 'river') {
        r.dest = r.dest.reach >= 0 && keep[r.dest.reach] >= 0 ? { kind: 'river', reach: keep[r.dest.reach] } : { kind: 'sea' };
    }
    return kept;
}


async function siteWindows(sitesDir, span, seaLevel, radius) {
    const windows = [];
    if (!sitesDir) return windows;
    for (const site of (await readdir(sitesDir)).sort()) for (const L of WINDOW_LEVELS) {
        const dir = join(sitesDir, site, L);
        if (!(await stat(join(dir, 'h.npy')).catch(() => null))) continue;
        const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
        checkPlanet(`window ${dir}`, meta.radius, radius, meta.sea_level, seaLevel);
        const r = meta.region;
        if (r.nx + 1 > span || r.ny + 1 > span || r.N > 32768 || Math.abs(r.i0) >= 32768 || Math.abs(r.j0) >= 32768) {
            console.warn(`skipped ${site}/${L}: does not fit the atlas`);
            continue;
        }
        const h = await readNpy(join(dir, 'h.npy'));
        const hGame = await readNpy(join(dir, 'h_game.npy'));
        const ocean = await readNpy(join(dir, 'ocean.npy'));
        const lakeDepth = await readNpy(join(dir, 'lake_depth.npy'));
        const lakeLabel = await readNpy(join(dir, 'lake_label.npy'));
        const receiver = await readNpy(join(dir, 'receiver.npy'));
        const Q = await readNpy(join(dir, 'Q_m3s.npy'));
        const ground = Float32Array.from(h, (v, i) => (ocean[i] ? Math.min(hGame[i], seaLevel) : v));
        const lake = Float32Array.from(h, (v, i) => (lakeDepth[i] > 0 ? v + lakeDepth[i] : -Infinity));
        windows.push({ site, level: L, face: r.face, N: r.N, i0: r.i0, j0: r.j0, nx: r.nx, ny: r.ny, halo: r.halo,
            source: resolve(dir), ground, lake, h, lakeDepth, lakeLabel, receiver, Q, ocean,
            lakeCells: lakeDepth.reduce((n, d) => n + (d > 0), 0) });
    }
    // coarse first: the game applies them in order
    return windows.sort((a, b) => a.N - b.N);
}

const BS_HALF = [1 / 48, 23 / 48, 23 / 48, 1 / 48];   // the cubic B-spline's weights half-way between nodes

// cubic B-spline weights of taps x - 1 .. x + 2 at x + t (planetCutPreview.wgsl.js planetCutCubic)
const bsWeights = t => { const a = 1 - t; return [a * a * a / 6, (4 - 6 * t * t + 3 * t * t * t) / 6, (1 + 3 * t + 3 * t * t - 3 * t * t * t) / 6, t * t * t / 6]; };

// A window's own coordinates (cells from its corner) of direction d, and how far d faces its face.
function windowCoords(w, d) {
    const normal = cubePoint(w.face, 0, 0), u = cubePoint(w.face, 1, 0).map((v, i) => v - normal[i]);
    const v = cubePoint(w.face, 0, 1).map((x, i) => x - normal[i]);
    const dn = d[0] * normal[0] + d[1] * normal[1] + d[2] * normal[2];
    return { dn, wx: ((d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / dn * 0.5 + 0.5) * w.N - w.i0,
        wy: ((d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / dn * 0.5 + 0.5) * w.N - w.j0 };
}

/**
 * The node taps (id, weight, ...) of the terrain the game draws at direction d (levelGrid.mjs openAtlas drawn,
 * the shader's oracleHeight_d): the planet's (levelGrid.mjs planetTaps: the faces' B-splines, joined at their
 * edges), then each window blended in over its halo in order. Node ids: the planet's face * span^2 + y * span + x,
 * then window k's w.offset + y * (w.nx + 1) + x.
 */
function drawnTaps(d, N, windows, out) {
    planetNodeTaps(d, N, out);
    for (const w of windows) {
        const k = windowWeight(w, d);
        if (!(k > 0)) continue;
        for (let t = 1; t < out.length; t += 2) out[t] *= 1 - k;
        const { wx, wy } = windowCoords(w, d), nx = Math.floor(wx), ny = Math.floor(wy), bx = bsWeights(wx - nx), by = bsWeights(wy - ny);
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
            const xx = Math.min(Math.max(nx + i - 1, 0), w.nx), yy = Math.min(Math.max(ny + j - 1, 0), w.ny);
            out.push(w.offset + yy * (w.nx + 1) + xx, bx[i] * by[j] * k);
        }
    }
    return out;
}

/**
 * Rivers under the terrain the game draws: the B-spline raises a valley floor where it narrows, so a river whose
 * level may not rise runs below a hump of drawn ground there (up to tens of metres; the game carves at most a few)
 * and disappears. Lowers the nodes (planet and windows, `all`) along every dry stretch of every river until the
 * drawn ground is at most the river's level plus its freeboard, as it is where the floor is open; never below
 * `floor` (the oracle's own lowest ground around the node, and not under the sea). Samples every `stepM` metres
 * (finer inside windows). Gauss-Seidel as lowerUnderWater.
 *
 * Two-sided: a node lowered for one sample lowers its neighbours too, and with nodes a cell apart (200 m on the
 * planet) and cuts of tens of metres the ground between came out far under the water (v8: the game's level 24 m
 * under the export's on the lakes/L2 river at img2, cut to 25 m deep through the next hump, out of sight from the
 * valley). So every dry sample is held in a band: at most its goal (the level plus the freeboard), at least
 * RIVER_BAND_M under it. Nodes lowered come back up for the band's floor, never over `ceiling` (their height before
 * any river was fitted; default: before this call). Lowering wins where the two cannot both be met (a hump the
 * water runs under is what hides it): raising steps are RIVER_RAISE_RELAX of a full step.
 *
 * Tried and measured (v8, Q >= 1, water more than 5 m under its own ground): this band 1.4 %; a band whose floor
 * keeps the game's containment margin (level + 0.3 m to level + 0.75 m or + 1.5 m, the course's level as far under
 * the ground) 4.2-4.4 %: a node grid 200 m apart cannot hold a band that narrow, and a river on a cross-slope loses
 * its level to the low bank (riverField.js containment, 1-8 m beyond the edge) in every fit round whatever the band.
 * clearM (RAISE): the ground that far under the water instead, no band.
 */
const RIVER_BAND_M = 0.5, RIVER_RAISE_RELAX = 0.5, RIVER_FIT_PASSES = 160, RIVER_FIT_ROUNDS = 6, RIVER_FIT_HOLD_M = 0.5;
function lowerUnderRivers({ rivers, N, windows, all, floor, ceiling = null, radius, freeboard, clearM = null, stepM = 25 }) {
    const tapsAt = [], idx = [], wts = [], goal = [], least = [], buf = [];
    let samples = 0, humped = 0;
    const value = () => { let v = 0; for (let t = 0; t < buf.length; t += 2) v += all[buf[t]] * buf[t + 1]; return v; };
    for (const r of rivers) {
        const b = Buffer.from(r.pts, 'base64'), P = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4), n = P.length / 8;
        for (let k = 0; k + 1 < n; k++) {
            if (P[k * 8 + 7] || P[k * 8 + 15]) continue;
            const a = [P[k * 8], P[k * 8 + 1], P[k * 8 + 2]], c = [P[k * 8 + 8], P[k * 8 + 9], P[k * 8 + 10]];
            let st = stepM;
            for (const w of windows) if (windowWeight(w, a) > 0 || windowWeight(w, c) > 0) st = Math.min(st, 0.5 * radius * Math.PI / 2 / w.N);
            const m = Math.max(1, Math.ceil(Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]) * radius / st));
            for (let s = k ? 1 : 0; s <= m; s++) {
                const t = s / m, d = unit(a.map((v, i) => v + (c[i] - v) * t));
                const level = P[k * 8 + 3] + (P[k * 8 + 11] - P[k * 8 + 3]) * t, depth = P[k * 8 + 5] + (P[k * 8 + 13] - P[k * 8 + 5]) * t;
                // the bank a freeboard over the water (the game carves the channel), or the ground clearM under it
                const target = clearM === null ? level + freeboard * depth : level - clearM;
                drawnTaps(d, N, windows, buf);
                samples++;
                if (value() > target + 0.05) humped++;
                tapsAt.push(idx.length);
                for (let q = 0; q < buf.length; q += 2) { idx.push(buf[q]); wts.push(buf[q + 1]); }
                goal.push(target);
                least.push(clearM === null ? target - RIVER_BAND_M : -Infinity);
            }
        }
    }
    tapsAt.push(idx.length);
    const before = new Map();
    const top = i => (ceiling ? ceiling[i] : before.get(i) ?? all[i]);
    const valueOf = s => { let v = 0; for (let q = tapsAt[s]; q < tapsAt[s + 1]; q++) v += all[idx[q]] * wts[q]; return v; };
    let passes = 0;
    for (let pass = 0; pass < RIVER_FIT_PASSES; pass++) {
        let worst = 0;
        passes = pass + 1;
        for (let s = 0; s + 1 < tapsAt.length; s++) {
            const e = valueOf(s) - goal[s];
            if (e > 0.01) {
                // above its goal: down, the nodes over their floor
                let w2 = 0;
                for (let q = tapsAt[s]; q < tapsAt[s + 1]; q++) if (all[idx[q]] > floor[idx[q]]) w2 += wts[q] * wts[q];
                if (!(w2 > 0)) continue;
                worst = Math.max(worst, e);
                for (let q = tapsAt[s]; q < tapsAt[s + 1]; q++) {
                    const i = idx[q];
                    if (!(all[i] > floor[i])) continue;
                    if (!before.has(i)) before.set(i, all[i]);
                    all[i] = Math.max(floor[i], all[i] - e * wts[q] / w2);
                }
            } else if (e + goal[s] < least[s] - 0.01) {
                // dug under the band by others: back up, the nodes that were lowered, never over their ceiling
                let w2 = 0;
                for (let q = tapsAt[s]; q < tapsAt[s + 1]; q++) { const i = idx[q]; if (all[i] < top(i)) w2 += wts[q] * wts[q]; }
                if (!(w2 > 0)) continue;
                const up = RIVER_RAISE_RELAX * (least[s] - (e + goal[s]));
                worst = Math.max(worst, up);
                for (let q = tapsAt[s]; q < tapsAt[s + 1]; q++) {
                    const i = idx[q];
                    if (!(all[i] < top(i))) continue;
                    if (!before.has(i)) before.set(i, all[i]);
                    all[i] = Math.min(top(i), all[i] + up * wts[q] / w2);
                }
            }
        }
        if (worst < 0.02) break;
    }
    let above = 0, dug1 = 0, dug5 = 0, unreachable = 0;
    for (let s = 0; s + 1 < tapsAt.length; s++) {
        const e = valueOf(s) - goal[s];
        if (e > 1) above++;
        const under = least[s] - (e + goal[s]);
        if (under > 1) {
            // under its goal by more than the band: dug by this step, or the ground there was already lower
            let ours = false;
            for (let q = tapsAt[s]; q < tapsAt[s + 1]; q++) if (all[idx[q]] < top(idx[q]) - 0.01) ours = true;
            if (ours) { dug1++; if (under > 5) dug5++; } else unreachable++;
        }
    }
    let sum = 0, max = 0, over20 = 0, over50 = 0, worstNode = -1, moved = 0;
    const changed = [];
    if (ceiling) { for (let i = 0; i < all.length; i++) if (all[i] < ceiling[i]) changed.push(i); } else changed.push(...before.keys());
    for (const i of changed) {
        const dd = top(i) - all[i];
        if (dd > 0.005) moved++;
        sum += dd;
        if (dd > 20) over20++;
        if (dd > 50) over50++;
        if (dd > max) { max = dd; worstNode = i; }
    }
    return { samples, humped, passes, stillAbove1m: above, dugOver1m: dug1, dugOver5m: dug5, lowAlready: unreachable, nodes: moved,
        meanDropM: +(sum / Math.max(1, moved)).toFixed(2), maxDropM: +max.toFixed(1), over20, over50, worstNode };
}

// Planet nodes on a face edge or corner are one direction held by two or three faces: give every copy the lowest.
function syncFaceEdges(nodes, N) {
    const span = N + 1, groups = new Map();
    for (let face = 0; face < 6; face++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
        if (x !== 0 && y !== 0 && x !== N && y !== N) continue;
        const key = faceUVToDir(face, x / N, y / N).map(v => Math.round(v * 1e7)).join();
        let g = groups.get(key);
        if (!g) groups.set(key, g = []);
        g.push(face * span * span + y * span + x);
    }
    let changed = 0;
    for (const g of groups.values()) {
        if (g.length < 2) continue;
        const v = Math.min(...g.map(i => nodes[i]));
        for (const i of g) if (nodes[i] !== v) { nodes[i] = v; changed++; }
    }
    return changed;
}

// The oracle's rock for the game's meso detail (core/world/terrain-generator/oracleDetail.wgsl.js): a tectonic
// level's surface hardness (rock_hard.npy) and strata (prov_strata.npy); null for other levels.
async function rockSource(levelDir) {
    const at = name => join(levelDir, name);
    if (!(await stat(at('rock_hard.npy')).catch(() => null)) || !(await stat(at('prov_strata.npy')).catch(() => null))) return null;
    return { hard: await readNpy(at('rock_hard.npy')), strata: await readNpy(at('prov_strata.npy')) };
}

// The atlas's second channel at the planet nodes (ORACLE_FIELDS): hardness (5 bits), strata (3 bits) and the
// topographic position (8 bits, never 0): where the node stands between the lowest (-1) and highest (+1) ground
// within two of the level's cells (512 m on L1), softened over 20 m of relief so a plain reads as mid slope. Nodes
// on a face's edge take one value on every face.
function packRockFields(nodes, hard, strata, nodeN, nodesPerCell) {
    const span = nodeN + 1, r = 2 * nodesPerCell, position = new Float32Array(nodes.length);
    for (let face = 0; face < 6; face++) {
        const o = face * span * span;
        for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
            let lo = Infinity, hi = -Infinity;
            for (let j = Math.max(0, y - r); j <= Math.min(nodeN, y + r); j++) {
                for (let i = Math.max(0, x - r); i <= Math.min(nodeN, x + r); i++) {
                    const v = nodes[o + j * span + i];
                    if (v < lo) lo = v;
                    if (v > hi) hi = v;
                }
            }
            position[o + y * span + x] = (nodes[o + y * span + x] - 0.5 * (lo + hi)) / (0.5 * (hi - lo) + 20);
        }
    }
    syncFaceEdges(position, nodeN);
    const { hardMin, hardSpan } = ORACLE_FIELDS;
    return Uint16Array.from(position, (p, k) => {
        const h = Math.max(0, Math.min(31, Math.round((hard[k] - hardMin) / hardSpan * 31)));
        const s = Math.max(0, Math.min(7, Math.round(strata[k] * 7)));
        const q = Math.max(0, Math.min(254, Math.round((Math.max(-1, Math.min(1, p)) + 1) * 127))) + 1;
        return (h << 11) | (s << 8) | q;
    });
}

async function main() {
    const [levelDir, samplesJson, outDir, sitesDir] = process.argv.slice(2);
    if (!outDir) throw new Error('Usage: exportAtlas.mjs LEVEL_DIR GAME_SAMPLES_JSON OUT_DIR [SITES_DIR]');
    const { radius, seed, seaLevel } = JSON.parse(await readFile(samplesJson, 'utf8'));
    const level = await openLevel(levelDir, seaLevel);
    // every source must be for this planet before anything is written under its radius
    checkPlanet(`level ${levelDir}`, level.meta.radius, radius, level.meta.sea_level, seaLevel);
    const { N, ground, lake } = level;
    // the planet's nodes to a face's edge (the level's cells, or NODES times as many)
    const nodeN = N * NODES, span = nodeN + 1;
    const windows = await siteWindows(sitesDir, span, seaLevel, radius);
    const layers = 6 + (windows.length ? 1 + windows.length : 0);
    const values = new Uint16Array(layers * span * span * 2);
    const enc = m => Math.max(1, Math.min(65535, Math.round((m + OFFSET) * SCALE)));
    let lakeNodes = 0, minH = Infinity, maxH = -Infinity;
    const planetNodes = new Float32Array(6 * span * span), planetSurface = new Float32Array(6 * span * span);
    const planetFloor = new Float32Array(6 * span * span).fill(Infinity);
    const planetLow = new Float32Array(6 * span * span);   // the lowest oracle ground around the node
    // the rock fields ride in the atlas's second channel (the lakes are drawn from lakes.json, not from it)
    const rock = await rockSource(levelDir);
    const planetHard = rock && new Float32Array(6 * span * span), planetStrata = rock && new Float32Array(6 * span * span);
    for (let face = 0; face < 6; face++) for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
        let value = 0, surface = -Infinity, bed = Infinity, low = Infinity, hard = 0, strata = 0;
        for (const { cell, w } of cellTaps(faceUVToDir(face, x / nodeN, y / nodeN), N)) {
            value += ground[cell] * w;
            if (rock) { hard += rock.hard[cell] * w; strata += rock.strata[cell] * w; }
            surface = Math.max(surface, lake[cell]);
            if (level.lakeDepth[cell] > 0) bed = Math.min(bed, ground[cell]);
            if (w > 0) low = Math.min(low, ground[cell]);
        }
        if (NODE_INTERP === 'keys') value = sampleCubicHeld(ground, faceUVToDir(face, x / nodeN, y / nodeN), N);
        planetNodes[face * span * span + y * span + x] = value;
        planetSurface[face * span * span + y * span + x] = GROUND_ONLY ? -Infinity : surface;
        // (VALLEY: a lake's bed may go to LAKE_BED_M under its level, under the oracle's own shallow bed)
        planetFloor[face * span * span + y * span + x] = VALLEY_SWEEP && Number.isFinite(bed) ? Math.min(bed, surface - LAKE_BED_M - 0.5) : bed;
        planetLow[face * span * span + y * span + x] = low;
        if (rock) { planetHard[face * span * span + y * span + x] = hard; planetStrata[face * span * span + y * span + x] = strata; }
    }
    // lake and sea cells under their water as the shader draws them (the drawn ground at the cell's centre)
    const planetTaps = c => {
        const face = Math.floor(c / (N * N)), k = c - face * N * N, i = k % N, j = (k - i) / N;
        return planetNodeTaps(faceUVToDir(face, (i + 0.5) / N, (j + 0.5) / N), nodeN, []);
    };
    const wetPlanet = [];
    for (let c = 0; c < ground.length; c++) if (level.lakeDepth[c] > 0) wetPlanet.push(c);
    const planetRim = lakeRim(wetPlanet, c => {
        const face = Math.floor(c / (N * N)), k = c - face * N * N, i = k % N, j = (k - i) / N, out = [];
        for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
            if ((a || b) && i + a >= 0 && j + b >= 0 && i + a < N && j + b < N) out.push(face * N * N + (j + b) * N + i + a);
        }
        return out;
    }, c => level.lakeDepth[c] > 0, c => !!level.ocean[c], c => lake[c]);
    const corridor = VALLEY_SWEEP ? outletCorridor({ N, receiver: await readNpy(join(levelDir, 'receiver.npy')), lakeDepth: level.lakeDepth }) : null;
    const planetLowered = GROUND_ONLY ? {} : VALLEY_SWEEP
        ? lakeBasinNodes({ nodes: planetNodes, span, N, ground, lakeDepth: level.lakeDepth, lakeLevel: lake, lakeLabel: await readNpy(join(levelDir, 'lake_label.npy')), ocean: level.ocean, corridor, P: { ...LAKE_BASIN, cellM: radius * Math.PI / 2 / N } })
        : lowerUnderWater(planetNodes, planetFloor, wetPlanet, planetTaps,
        c => lake[c] - (VALLEY_SWEEP ? Math.max(LAKE_BED_M, level.lakeDepth[c]) : Math.max(0.25, 0.5 * level.lakeDepth[c])), planetRim.cells, planetRim.goal);
    if (VALLEY_SWEEP) {
        if (windows.length) throw new Error('VALLEY=1 draws the planet only (no SITES_DIR)');
        const alluviumPath = join(levelDir, 'alluvium.npy');
        planetLowered.valley = sweepValleys({ nodes: planetNodes, span, N, ground, receiver: await readNpy(join(levelDir, 'receiver.npy')),
            Q: await readNpy(join(levelDir, 'Q_m3s.npy')), lakeDepth: level.lakeDepth, lakeLevel: lake, ocean: level.ocean,
            alluvium: (await stat(alluviumPath).catch(() => null)) ? await readNpy(alluviumPath) : null, seaLevel, radius });
        console.log('valleys swept:', JSON.stringify(planetLowered.valley));
    }
    planetLowered.faceEdgeCopies = syncFaceEdges(planetNodes, nodeN);
    if (PREFILTER) planetLowered.prefilter = prefilterPlanet(planetNodes, span);
    const fields = rock ? packRockFields(planetNodes, planetHard, planetStrata, nodeN, NODES) : null;
    const encodePlanet = () => {
        lakeNodes = 0;
        for (let k = 0; k < planetNodes.length; k++) {
            values[2 * k] = enc(planetNodes[k]);
            values[2 * k + 1] = fields ? fields[k] : Number.isFinite(planetSurface[k]) ? enc(planetSurface[k]) : 0;
            if (Number.isFinite(planetSurface[k])) lakeNodes++;
            minH = Math.min(minH, planetNodes[k]);
            maxH = Math.max(maxH, planetNodes[k]);
        }
    };
    encodePlanet();
    const windowLowered = { nodes: 0, above: 0, meanDropM: 0, maxDropM: 0, over20: 0 };
    const texel = (layer, x, y, r, g) => {
        const at = 2 * (layer * span * span + y * span + x);
        values[at] = r;
        values[at + 1] = g;
    };
    const encodeWindow = w => {
        for (let y = 0; y <= w.ny; y++) for (let x = 0; x <= w.nx; x++) {
            const k = y * (w.nx + 1) + x;
            texel(w.layer, x, y, enc(w.nodes[k]), Number.isFinite(w.surfaces[k]) ? enc(w.surfaces[k]) : 0);
            minH = Math.min(minH, w.nodes[k]);
            maxH = Math.max(maxH, w.nodes[k]);
        }
    };
    if (windows.length) texel(6, 0, 0, windows.length, 1);
    windows.forEach((w, k) => {
        const layer = 7 + k;
        texel(6, 0, k + 1, w.face, Math.log2(w.N));
        texel(6, 1, k + 1, w.i0 + 32768, w.j0 + 32768);
        texel(6, 2, k + 1, w.nx, w.ny);
        texel(6, 3, k + 1, w.halo, layer);
        const sx = w.nx + 1, nodes = new Float32Array(sx * (w.ny + 1)), surfaces = new Float32Array(sx * (w.ny + 1));
        const floors = new Float32Array(sx * (w.ny + 1)).fill(Infinity), lows = new Float32Array(sx * (w.ny + 1));
        for (let y = 0; y <= w.ny; y++) for (let x = 0; x <= w.nx; x++) {
            let sum = 0, n = 0, surface = -Infinity, bed = Infinity, low = Infinity;
            for (const j of [y - 1, y]) for (const i of [x - 1, x]) {
                if (i < 0 || j < 0 || i >= w.nx || j >= w.ny) continue;
                const c = j * w.nx + i;
                sum += w.ground[c];
                surface = Math.max(surface, w.lake[c]);
                if (w.lakeDepth[c] > 0) bed = Math.min(bed, w.ground[c]);
                low = Math.min(low, w.ground[c]);
                n++;
            }
            nodes[y * sx + x] = sum / n;
            surfaces[y * sx + x] = GROUND_ONLY ? -Infinity : surface;
            floors[y * sx + x] = bed;
            lows[y * sx + x] = low;
        }
        Object.assign(w, { layer, nodes, surfaces, lows });
        // the window's B-spline (taps clamped at its edge), as for the planet
        const windowTaps = c => {
            const i = c % w.nx, j = (c - i) / w.nx, acc = new Map();
            for (let b = 0; b < 4; b++) for (let q = 0; q < 4; q++) {
                const x = Math.min(Math.max(i - 1 + q, 0), w.nx), y = Math.min(Math.max(j - 1 + b, 0), w.ny), key = y * sx + x;
                acc.set(key, (acc.get(key) ?? 0) + BS_HALF[q] * BS_HALF[b]);
            }
            return [...acc].flat();
        };
        const wet = [];
        for (let c = 0; c < w.ground.length; c++) if (w.lakeDepth[c] > 0) wet.push(c);
        const rim = lakeRim(wet, c => {
            const i = c % w.nx, j = (c - i) / w.nx, out = [];
            for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
                if ((a || b) && i + a >= 0 && j + b >= 0 && i + a < w.nx && j + b < w.ny) out.push((j + b) * w.nx + i + a);
            }
            return out;
        }, c => w.lakeDepth[c] > 0, c => !!w.ocean[c], c => w.lake[c]);
        const lowered = GROUND_ONLY ? { nodes: 0, above: 0, meanDropM: 0, maxDropM: 0, over20: 0 }
            : lowerUnderWater(nodes, floors, wet, windowTaps, c => w.lake[c] - Math.max(0.25, 0.5 * w.lakeDepth[c]), rim.cells, rim.goal);
        windowLowered.rimRaised = (windowLowered.rimRaised ?? 0) + lowered.rimRaised;
        windowLowered.rimLeaks = (windowLowered.rimLeaks ?? 0) + lowered.rimLeaks;
        windowLowered.rimRaiseMaxM = Math.max(windowLowered.rimRaiseMaxM ?? 0, lowered.rimRaiseMaxM);
        windowLowered.meanDropM = +((windowLowered.meanDropM * windowLowered.nodes + lowered.meanDropM * lowered.nodes)
            / Math.max(1, windowLowered.nodes + lowered.nodes)).toFixed(2);
        windowLowered.maxDropM = Math.max(windowLowered.maxDropM, lowered.maxDropM);
        windowLowered.over20 += lowered.over20;
        windowLowered.nodes += lowered.nodes;
        windowLowered.above += lowered.above;
        if (PREFILTER) prefilterGrid(w.nodes, 0, w.nx + 1, w.ny + 1, 'clamp');
        encodeWindow(w);
    });
    console.log('nodes lowered under the water (and wet cells still above it): planet', JSON.stringify(planetLowered),
        'windows', JSON.stringify(windowLowered));
    // Lakes: each from the finest grid that owns its centre (a window where its weight is at least 1/2).
    const owner = d => {
        let k = -1;
        windows.forEach((w, i) => { if (windowWeight(w, d) >= 0.5) k = i; });
        return k;
    };
    const lakeLabel = await readNpy(join(levelDir, 'lake_label.npy'));
    const NN = N * N;
    const planetDir = c => faceUVToDir(Math.floor(c / NN), (c % N + 0.5) / N, (Math.floor(c % NN / N) + 0.5) / N);
    const windowDir = (w, c) => unit(cubePoint(w.face, ((w.i0 + c % w.nx + 0.5) / w.N) * 2 - 1, ((w.j0 + Math.floor(c / w.nx) + 0.5) / w.N) * 2 - 1));
    if (!GROUND_ONLY) {
        // necks, through the game's blend of the grids (lakeGround.mjs lowerNecks), on every cell of each lake that
        // is published (its grid owns the lake's centre, as gridLakes keeps it)
        const grids = [{ k: -1, n: level.h.length, depth: level.lakeDepth, label: lakeLabel, level: c => lake[c], dir: planetDir },
            ...windows.map((w, k) => ({ k, n: w.h.length, depth: w.lakeDepth, label: w.lakeLabel, level: c => w.lake[c], dir: c => windowDir(w, c) }))];
        const dirs = [], levels = [];
        for (const g of grids) {
            const sums = new Map(), cells = [];
            for (let c = 0; c < g.n; c++) if (g.depth[c] > 0 && g.label[c] >= 0) {
                const d = g.dir(c), sum = sums.get(g.label[c]) ?? [0, 0, 0];
                for (let k = 0; k < 3; k++) sum[k] += d[k];
                sums.set(g.label[c], sum);
                cells.push(c);
            }
            const kept = new Set([...sums].filter(([, sum]) => owner(unit(sum)) === g.k).map(([label]) => label));
            for (const c of cells) if (kept.has(g.label[c])) { dirs.push(g.dir(c)); levels.push(g.level(c)); }
        }
        let offset = planetNodes.length;
        for (const w of windows) { w.offset = offset; offset += w.nodes.length; }
        const joint = new Float32Array(offset), buf = [];
        joint.set(planetNodes, 0);
        for (const w of windows) joint.set(w.nodes, w.offset);
        const necks = lowerNecks(joint, dirs.map((_, i) => i), i => drawnTaps(dirs[i], nodeN, windows, buf), i => levels[i]);
        planetNodes.set(joint.subarray(0, planetNodes.length));
        for (const w of windows) w.nodes.set(joint.subarray(w.offset, w.offset + w.nodes.length));
        necks.faceEdgeCopies = syncFaceEdges(planetNodes, nodeN);
        encodePlanet();
        windows.forEach(encodeWindow);
        console.log('lake necks (through the windows\' blend):', JSON.stringify(necks));
    }
    if (Math.log2(Math.max(1, ...windows.map(w => w.N))) % 1) throw new Error('window N must be a power of two');
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, 'oracle.bin.gz'), gzipSync(Buffer.from(values.buffer)));
    const manifest = { format: 'erosion-oracle-atlas-v1', seed, radius, seaLevel, span, offset: OFFSET, scale: SCALE,
        level: level.meta.level ?? 0, sourceN: N, nodes: NODES, nodeInterp: NODE_INTERP, prefilter: PREFILTER, source: resolve(levelDir),
        ...(fields ? { fields: ORACLE_FIELDS.format } : {}),
        minHeightM: minH, maxHeightM: maxH, lakeNodes,
        layers, windows: windows.map(({ site, level: L, face, N: n, i0, j0, nx, ny, halo, source, lakeCells }, k) =>
            ({ site, level: L, face, N: n, i0, j0, nx, ny, halo, source, lakeCells, layer: 7 + k })) };
    await writeFile(join(outDir, 'oracle.json'), JSON.stringify(manifest, null, 1));
    if (GROUND_ONLY) {
        console.log('the terrain alone (GROUND_ONLY):', JSON.stringify({ minHeightM: minH, maxHeightM: maxH, windows: windows.length }));
        return;
    }
    // the terrain as the game draws it: lakes and rivers are measured against it
    const atlas = await openAtlas(outDir), drawn = d => atlas.drawn(d);
    const planetCells = [];
    for (let c = 0; c < level.h.length; c++) if (level.lakeDepth[c] > 0) planetCells.push(c);
    const lakes = gridLakes({ cells: planetCells, label: lakeLabel, depth: level.lakeDepth, h: level.h, R: radius,
        cellDir: planetDir,
        cellOf: d => dirToCell(d, N), cellM: radius * Math.PI / 2 / N, keep: d => owner(d) < 0, source: 'planet', drawn, seaLevel, corridor });
    windows.forEach((w, k) => {
        const cells = [];
        for (let c = 0; c < w.lakeDepth.length; c++) if (w.lakeDepth[c] > 0) cells.push(c);
        lakes.push(...gridLakes({ cells, label: w.lakeLabel, depth: w.lakeDepth, h: w.h, R: radius,
            cellDir: c => unit(cubePoint(w.face, ((w.i0 + c % w.nx + 0.5) / w.N) * 2 - 1, ((w.j0 + Math.floor(c / w.nx) + 0.5) / w.N) * 2 - 1)),
            cellOf: d => windowCell(w, d), cellM: radius * Math.PI / 2 / w.N, keep: d => owner(d) === k,
            source: `${w.site}/${w.level}`, drawn, seaLevel }));
    });
    // the game holds at most MAX_LAKES: the largest
    lakes.sort((a, b) => b.areaKm2 - a.areaKm2);
    const dropped = lakes.splice(MAX_LAKES);
    await writeFile(join(outDir, 'lakes.json'), JSON.stringify({ format: 'erosion-oracle-lakes-v1', maskN: MASK_N,
        maskBits: true, lakes }));
    console.log('lakes', lakes.length, 'dropped', dropped.length, 'largest dropped km2', dropped[0]?.areaKm2 ?? 0,
        'not drawn (no ground under the level)', lakes.filter(l => !(l.drawnKm2 > 0)).length,
        'oracle km2', lakes.reduce((m, l) => m + l.areaKm2, 0).toFixed(1), 'drawn km2', lakes.reduce((m, l) => m + l.drawnKm2, 0).toFixed(1),
        JSON.stringify(lakes.reduce((m, l) => ({ ...m, [l.source]: (m[l.source] ?? 0) + 1 }), {})));
    // Rivers, from the grid that owns each stretch, measured against the terrain as the game draws it.
    const lakeId = new Map(lakes.map((l, i) => [`${l.source}:${l.label}`, i]));
    // a published lake's water as the game draws it: inside its mask, the drawn ground under its level
    const lakeWaters = new Map();
    const lakeWater = id => {
        if (id < 0 || id >= lakes.length) return () => false;          // not published (beyond MAX_LAKES)
        if (!lakeWaters.has(id)) {
            const l = lakes[id], bits = Buffer.from(l.mask, 'base64'), f = l.frame;
            lakeWaters.set(id, d => {
                const [x, y] = dirToPlane(d, f, radius);
                const i = Math.floor((x - f.x0) / f.spacing), j = Math.floor((y - f.y0) / f.spacing), t = j * f.nx + i;
                return i >= 0 && j >= 0 && i < f.nx && j < f.ny && !!(bits[t >> 3] & (1 << (t & 7))) && atlas.drawn(d) < l.levelM;
            });
        }
        return lakeWaters.get(id);
    };
    const planetRiver = await readNpy(join(levelDir, 'receiver.npy'));
    const rivers = gridRivers({ n: level.h.length, receiver: planetRiver, Q: await readNpy(join(levelDir, 'Q_m3s.npy')),
        lakeDepth: level.lakeDepth, lakeLabel, ocean: level.ocean, h: level.h, seaLevel, radiusM: radius, source: 'planet',
        cellM: radius * Math.PI / 2 / N,
        cellDir: c => faceUVToDir(Math.floor(c / NN), (c % N + 0.5) / N, (Math.floor(c % NN / N) + 0.5) / N),
        owned: d => owner(d) < 0, lakeIndex: label => lakeId.get(`planet:${label}`) ?? -1, lakeWater, drawn: d => atlas.drawn(d) });
    windows.forEach((w, k) => {
        const src = `${w.site}/${w.level}`;
        rivers.push(...gridRivers({ n: w.h.length, receiver: w.receiver, Q: w.Q, lakeDepth: w.lakeDepth, lakeLabel: w.lakeLabel,
            ocean: w.ocean, h: w.h, seaLevel, radiusM: radius, source: src, cellM: radius * Math.PI / 2 / w.N,
            cellDir: c => unit(cubePoint(w.face, ((w.i0 + c % w.nx + 0.5) / w.N) * 2 - 1, ((w.j0 + Math.floor(c / w.nx) + 0.5) / w.N) * 2 - 1)),
            owned: d => owner(d) === k, lakeIndex: label => lakeId.get(`${src}:${label}`) ?? -1, lakeWater, drawn: d => atlas.drawn(d) }));
    });
    // dest river ids: the reach that starts at the junction (same grid; a grid's reaches are contiguous)
    const firstOf = new Map();
    rivers.forEach((r, i) => { if (!firstOf.has(r.source)) firstOf.set(r.source, i); });
    for (const r of rivers) if (r.dest.kind === 'river') {
        r.dest = r.dest.reach >= 0 ? { kind: 'river', id: firstOf.get(r.source) + r.dest.reach } : { kind: 'none' };
    }
    // one river where grids hand over (before the ground is lowered under the rivers: under the joins too)
    const handovers = stitchHandovers(rivers, radius, { lakes, lakeWet: lakeWater, seaLevel });
    console.log('window hand-overs:', JSON.stringify(handovers));
    // the drawn ground along every river down to its water (lowerUnderRivers), then the atlas again
    let offset = planetNodes.length;
    for (const w of windows) { w.offset = offset; offset += w.nodes.length; }
    const all = new Float32Array(offset), low = new Float32Array(offset);
    all.set(planetNodes, 0);
    low.set(planetLow, 0);
    for (const w of windows) { all.set(w.nodes, w.offset); low.set(w.lows, w.offset); }
    // never under the oracle's own ground around a node, and land never under the sea
    const riverFloor = low.map((v, i) => Math.max(v, Math.min(all[i], seaLevel + 0.5)));
    // RAISE=1: the water over the valley floor, spreading sideways (spreadRivers), the ground RAISE_CLEAR_M under it
    let spread = null;
    if (RAISE) {
        const rows = rivers.map(decodeRows);
        spread = { raise: spreadRivers(rivers, rows, { drawn, R: radius, raise: true }), levels: networkLevels(rivers, rows, { lakeLevel: id => lakes[id].levelM, seaLevel }) };
        rows.forEach((rw, i) => encodeRows(rivers[i], rw));
        console.log('rivers over the valley floor:', JSON.stringify(spread));
    }
    // The ground fitted under the rivers (lowerUnderRivers), then their levels brought down to what the game keeps on
    // it (containedLevels, networkLevels), in turn until the levels hold (RIVER_FIT_ROUNDS at most).
    const ceiling = all.slice(), tapBuf = [];
    const drawnNow = d => { drawnTaps(d, nodeN, windows, tapBuf); let v = 0; for (let t = 0; t < tapBuf.length; t += 2) v += all[tapBuf[t]] * tapBuf[t + 1]; return v; };
    let riverLowered;
    for (let round = 0; round < RIVER_FIT_ROUNDS; round++) {
        // VALLEY: no node moves (every node at its floor); what stays above the water is measured
        riverLowered = lowerUnderRivers({ rivers, N: nodeN, windows, all, floor: VALLEY_SWEEP ? all.slice() : riverFloor, ceiling, radius,
            freeboard: FREEBOARD, clearM: RAISE ? RAISE_CLEAR_M : null });
        const rows = rivers.map(decodeRows);
        const contained = containedLevels(rivers, rows, { drawn: drawnNow, R: radius });
        const levels = networkLevels(rivers, rows, { lakeLevel: id => lakes[id].levelM, seaLevel });
        rows.forEach((rw, i) => encodeRows(rivers[i], rw));
        console.log('river fit round', round, JSON.stringify({ ground: riverLowered, contained, levels }));
        if (contained.maxDropM < RIVER_FIT_HOLD_M) break;
    }
    planetNodes.set(all.subarray(0, planetNodes.length));
    riverLowered.faceEdgeCopies = syncFaceEdges(planetNodes, nodeN);
    for (const w of windows) w.nodes.set(all.subarray(w.offset, w.offset + w.nodes.length));
    minH = Infinity; maxH = -Infinity;
    encodePlanet();
    windows.forEach(encodeWindow);
    console.log('nodes lowered under the rivers:', JSON.stringify(riverLowered));
    await writeFile(join(outDir, 'oracle.bin.gz'), gzipSync(Buffer.from(values.buffer)));
    Object.assign(manifest, { minHeightM: minH, maxHeightM: maxH, lakeNodes });
    await writeFile(join(outDir, 'oracle.json'), JSON.stringify(manifest, null, 1));
    if (RAISE) {
        const final = await openAtlas(outDir), rows = rivers.map(decodeRows);
        spread.final = { widths: spreadRivers(rivers, rows, { drawn: d => final.drawn(d), R: radius, raise: false }),
            levels: networkLevels(rivers, rows, { lakeLevel: id => lakes[id].levelM, seaLevel }) };
        rows.forEach((rw, i) => encodeRows(rivers[i], rw));
        console.log('rivers on the final ground:', JSON.stringify(spread.final));
    }
    const base = rivers.reduce((m, r) => m + r.n, 0);
    await writeFile(join(outDir, 'rivers.json'), JSON.stringify({ format: 'erosion-oracle-rivers-v1', stride: 8,
        fields: ['x', 'y', 'z', 'levelM', 'halfWidthM', 'depthM', 'Qm3s', 'inWater'], qMin: RIVER_Q_MIN, freeboard: FREEBOARD,
        rivers }));
    console.log('rivers', rivers.length, 'points', base, JSON.stringify(rivers.reduce((m, r) => ({ ...m, [r.source]: (m[r.source] ?? 0) + 1 }), {})),
        'dest', JSON.stringify(rivers.reduce((m, r) => ({ ...m, [r.dest.kind]: (m[r.dest.kind] ?? 0) + 1 }), {})));
    console.log({ ...manifest, windows: manifest.windows.map(w => `${w.site}/${w.level}`) });
}

await main();
