// tools/erosion-oracle/game/flowWater.mjs
//
// The water of an export from its own drawn terrain (flowGraph.mjs, flowRivers.mjs):
//   GROUND_ONLY=1 node tools/erosion-oracle/game/exportAtlas.mjs LEVEL_DIR SAMPLES_JSON OUT_DIR SITES_DIR
//   node --max-old-space-size=24000 tools/erosion-oracle/game/flowWater.mjs OUT_DIR LEVEL_DIR SAMPLES_JSON [M]
// writes OUT_DIR/lakes.json and OUT_DIR/rivers.json in the formats the game reads (core/world/hydrology/oracleWater.js),
// and the ground's wetness for mires, OUT_DIR/wetness.json and wetness.bin.gz (wetness.mjs; planetCutPreview.js reads it).
// The rain: the oracle's present climate (oracle/climate.py water_balance: precipitation from the game's humidity,
// runoff by Budyko) on LEVEL_DIR's temp.npy and hum.npy. M: planet cells to a face's edge, by default four to each of
// the terrain's node spacings (the level's N; 4096: about 50 m), so that a pass of the drawn ground cannot hide
// between cell centres by more than about a metre; the windows' cells are 12.6 m (L2) and 6.3 m (L3).

import process from 'node:process';

import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openAtlas, readNpy, checkPlanet } from './levelGrid.mjs';
import { dirToCell } from '../../../core/world/hydrology/waterGraph.js';
import { flowGrid, priorityFlood, receivers, accumulate, hollows } from './flowGraph.mjs';
import { reaches, riverRows, lakeRecord, FLOW_Q_MIN, FREEBOARD, LAKE_MIN_AREA_M2, LAKE_MIN_DEPTH_M } from './flowRivers.mjs';
import { balanceLakes } from './flowLakes.mjs';
import { encodeRows } from './riverNetwork.mjs';
import { spreadFlow, wetThrough, wetnessNodes, WETNESS } from './wetness.mjs';
import { gzipSync } from 'node:zlib';

const YEAR_S = 365.25 * 86400;
const Q_MIN = Number(process.env.FLOW_Q_MIN ?? FLOW_Q_MIN), EVAP = Number(process.env.FLOW_EVAP ?? 1);
// finer streams where the ground is finer (the windows the player sees close up)
const Q_MIN_L2 = Number(process.env.FLOW_Q_MIN_L2 ?? 0.1), Q_MIN_L3 = Number(process.env.FLOW_Q_MIN_L3 ?? 0.05);
// Where a stream begins: channels head at a catchment that shrinks as the ground steepens (the slope-area threshold
// of channel heads, A S^THETA = const: Montgomery & Dietrich 1988, 1992), so on ground steeper than HEAD_SLOPE a river
// begins at qMin (HEAD_SLOPE / S)^HEAD_THETA, at least HEAD_LEAST of qMin. S: the fall to the cell's receiver over the
// drawn ground. Without it a mountain brook began only where it gathered as much water as a lowland river, and the
// mountains held almost none (owner 2026-12-14: no whitewater, alpine lakes without outlets). FLOW_HEAD_SLOPE=0: off.
const HEAD_SLOPE = Number(process.env.FLOW_HEAD_SLOPE ?? 0.05), HEAD_THETA = Number(process.env.FLOW_HEAD_THETA ?? 2);
const HEAD_LEAST = Number(process.env.FLOW_HEAD_LEAST ?? 0.1);
// rounds of the flow: each takes the passes the one before found on the drawn ground (1: none). On the default grid
// the first round's lakes are within about a metre of the drawn ground's passes and the third leaves a few tens
// lowered; a grid too coarse for its ground shows as large lowering in the first round's log.
const ROUNDS = Number(process.env.FLOW_ROUNDS ?? 3);
// FLOW_BREACH_M: a hollow a river runs into that is shallower than this is no lake: the river cuts through its rim
// (0: off). At most the game's carve past the wet channel (RIVER_CARVE_DEFAULTS.bankCutM, 6 m) less a metre, so the
// cut stays inside what the game excavates.
const BREACH_M = Number(process.env.FLOW_BREACH_M ?? 0);
// FLOW_ROUTING: 'ltd' (default) drains each cell by the least transversal deviation, so the paths and the rivers on them
// follow the ground's fall line; 'd8' to the steepest neighbour, whose paths run at 0 and 45 degrees and turn in
// corners (flowGraph.mjs receivers).
const ROUTING = process.env.FLOW_ROUTING ?? 'ltd';
if (ROUTING !== 'ltd' && ROUTING !== 'd8') throw new Error(`FLOW_ROUTING: ltd or d8, not ${ROUTING}`);

// The air over the oracle's own ground, as the oracle eroded it (oracle/climate.py relief_climate, tectonics.py
// GlacierClimate): the game's temperature is for the game's ground h_game, colder by LAPSE_C_PER_M a metre higher, and
// rising air adds OROGRAPHIC_M_PER_M of precipitation a metre above 0 m, at most OROGRAPHIC_MAX_M (m/yr). Without them
// today's water fell on the mountains as on the plains around them, dry inland (runoff ~20-50 mm/yr from 500 m up,
// against ~1.1 m/yr on the lowlands), and the mountains held almost no rivers (owner 2026-12-14). FLOW_OROGRAPHIC=0
// for the game's climate as it is.
export const LAPSE_C_PER_M = 0.0065, OROGRAPHIC_M_PER_M = 0.35e-3, OROGRAPHIC_MAX_M = 1.0;

/**
 * Present-day water (m/yr) per cell of the oracle level (oracle/climate.py water_balance): runoff, the land's
 * precipitation less its evapotranspiration (Budyko), and what a lake there loses over the land (open water
 * evaporates at the potential rate: PET - AET). h, hRef (m, optional): the level's ground and the game's, for the
 * lapse rate and the orographic precipitation (none without them).
 */
export function climateWater(temp, hum, h = null, hRef = null) {
    const runoff = new Float32Array(temp.length), lakeLoss = new Float32Array(temp.length);
    for (let k = 0; k < temp.length; k++) {
        const t = h ? temp[k] - LAPSE_C_PER_M * (h[k] - hRef[k]) : temp[k];
        const add = h ? Math.min(OROGRAPHIC_MAX_M, OROGRAPHIC_M_PER_M * Math.max(h[k], 0)) : 0;
        const x = Math.min(1, Math.max(0, (hum[k] - 0.1) / 0.8)), P = 50 + 2550 * x * x + 1000 * add, PET = Math.max(0, 55 * (t + 5));
        const phi = PET / P, aet = P * (1 + phi - (1 + phi ** 2.6) ** (1 / 2.6));
        runoff[k] = Math.max(0, P - aet) / 1000;
        lakeLoss[k] = Math.max(0, PET - aet) / 1000;
    }
    return { runoff, lakeLoss };
}

async function main() {
    const [dir, levelDir, samplesJson, MArg] = process.argv.slice(2);
    if (!samplesJson) throw new Error('Usage: flowWater.mjs EXPORT_DIR LEVEL_DIR SAMPLES_JSON [M]');
    const t0 = performance.now(), t = () => `${((performance.now() - t0) / 1000).toFixed(0)}s`;
    const { radius: R, seaLevel } = JSON.parse(await readFile(samplesJson, 'utf8'));
    const meta = JSON.parse(await readFile(join(dir, 'oracle.json'), 'utf8')), atlas = await openAtlas(dir), drawn = d => atlas.drawn(d);
    const levelMeta = JSON.parse(await readFile(join(levelDir, 'meta.json'), 'utf8')), levelN = levelMeta.N;
    // the atlas, the level and the game samples must all be for one planet
    checkPlanet(`atlas ${dir}`, meta.radius, R, meta.seaLevel, seaLevel);
    checkPlanet(`level ${levelDir}`, levelMeta.radius, R, levelMeta.sea_level, seaLevel);
    if (meta.source && resolve(meta.source) !== resolve(levelDir))
        throw new Error(`the atlas ${dir} was exported from ${meta.source}, not from ${levelDir}`);
    const g = flowGrid({ M: MArg ? Number(MArg) : 4 * levelN, windows: meta.windows });
    const cellM = c => { const b = g.blockOf(c); return Math.PI / 2 * R / b.N; };
    const area = c => {
        const b = g.blockOf(c), k = c - b.offset, i = k % b.nx, j = (k - i) / b.nx;
        const x = 2 * (b.i0 + i + 0.5) / b.N - 1, y = 2 * (b.j0 + j + 0.5) / b.N - 1, r2 = 1 + x * x + y * y, h = 2 / b.N;
        return h * h / (r2 * Math.sqrt(r2)) * R * R;
    };
    console.log(t(), 'cells', g.n, 'active', g.activeCount, 'links', g.links,
        g.blocks.slice(5).map(b => `${b.name} ${b.nx}x${b.ny} at ${cellM(b.offset).toFixed(1)} m`).join(', '));
    // the drawn ground at every cell (FLOW_CACHE: a directory keeping it per atlas and grid, for runs on the same ground;
    // keyed by the atlas's content and how it is drawn, so an export rebuilt under the same name is not served stale
    // heights, and exports of one ground under other names share it)
    const z = new Float32Array(g.n), d = [0, 0, 0];
    // (with peat the relief reads the export's wetness: that too)
    const peat = !!meta.relief?.peat;
    const atlasKey = async () => {
        const h = createHash('sha256').update(await readFile(join(dir, 'oracle.bin.gz')))
            .update(JSON.stringify({ prefilter: meta.prefilter, nodes: meta.nodes, windows: meta.windows, relief: meta.relief ?? null }));
        if (peat) h.update(await readFile(join(dir, 'wetness.bin.gz')).catch(() => Buffer.alloc(0)));
        return h.digest('hex').slice(0, 16);
    };
    const cache = process.env.FLOW_CACHE
        ? join(process.env.FLOW_CACHE, `z-${await atlasKey()}-${g.M}-${g.n}.f32`) : null;
    const cached = cache ? await readFile(cache).catch(() => null) : null;
    if (cached && cached.byteLength === z.byteLength) z.set(new Float32Array(cached.buffer, cached.byteOffset, g.n));
    else {
        for (let c = 0; c < g.n; c++) if (g.active[c]) z[c] = drawn(g.cellDir(c, d));
        if (cache) await writeFile(cache, Buffer.from(z.buffer));
    }
    const outlet = c => z[c] < seaLevel;
    const orographic = process.env.FLOW_OROGRAPHIC !== '0';
    const climate = climateWater(await readNpy(join(levelDir, 'temp.npy')), await readNpy(join(levelDir, 'hum.npy')),
        orographic ? await readNpy(join(levelDir, 'h.npy')) : null, orographic ? await readNpy(join(levelDir, 'h_game.npy')) : null);
    console.log(t(), 'climate', JSON.stringify({ orographic, lapseCPerM: orographic ? LAPSE_C_PER_M : 0, orographicMPerM: orographic ? OROGRAPHIC_M_PER_M : 0 }));
    const levelCell = new Int32Array(g.n);
    for (let c = 0; c < g.n; c++) if (g.active[c]) levelCell[c] = dirToCell(g.cellDir(c, d), levelN);
    const runoff = c => (outlet(c) ? 0 : climate.runoff[levelCell[c]] * area(c) / YEAR_S);
    const loss = c => EVAP * climate.lakeLoss[levelCell[c]] * area(c) / YEAR_S;
    const qGridOf = c => { const n = g.blockOf(c).name; return n.endsWith('/L3') ? Q_MIN_L3 : n.endsWith('/L2') ? Q_MIN_L2 : Q_MIN; };
    // the receivers of the solve under way (the channel heads' slopes)
    let headRcv = null;
    const fallOf = c => {
        const r = headRcv ? headRcv[c] : -1;
        if (r < 0) return 0;
        const b = g.blockOf(c), k = r - c, along = k === 1 || k === -1 || k === b.nx || k === -b.nx;
        return Math.max(0, z[c] - z[r]) / (cellM(c) * (along || r < b.offset || r >= b.offset + b.nx * b.ny ? 1 : Math.SQRT2));
    };
    const qMinOf = c => {
        const q = qGridOf(c);
        if (!(HEAD_SLOPE > 0)) return q;
        const S = fallOf(c);
        return S > HEAD_SLOPE ? q * Math.max(HEAD_LEAST, (HEAD_SLOPE / S) ** HEAD_THETA) : q;
    };
    console.log(t(), 'channel heads', JSON.stringify({ slope: HEAD_SLOPE, theta: HEAD_THETA, least: HEAD_LEAST }));
    const sourceOf = c => g.blockOf(c).name.replace(/^planet\d$/, 'planet');
    // the flow on the grid's heights, its lakes, and each lake's water on the drawn ground (lakeRecord)
    function solve(round) {
        const flood = priorityFlood(g, z, outlet);
        const rcv = receivers(g, flood.filled, flood.parent, outlet, ROUTING === 'd8' ? {} : { order: flood.order });
        headRcv = rcv;
        const fedQ = accumulate(g, flood.order, rcv, runoff);
        console.log(t(), round, 'flooded', JSON.stringify({ seeds: flood.seeds, unreached: flood.unreached }));
        const H = hollows(g, z, flood.filled, 0);   // a flat at one level is one hollow, however shallow its cells
        const { Q, lakes, lakeOf, stats } = balanceLakes(g, { z, order: flood.order, rcv, label: H.label, hollowList: H.hollows, runoff, loss, area,
            minArea: LAKE_MIN_AREA_M2, minDepth: LAKE_MIN_DEPTH_M, qMin: qMinOf, fedQ, breach: BREACH_M });
        const closedKm2 = lakes.filter(l => l.closed).reduce((m, l) => m + l.area, 0) / 1e6;
        console.log(t(), round, 'lakes', JSON.stringify({ hollows: H.hollows.length, lakes: lakes.length, closed: lakes.filter(l => l.closed).length,
            km2: +(lakes.reduce((m, l) => m + l.area, 0) / 1e6).toFixed(1), closedKm2: +closedKm2.toFixed(1), evap: EVAP,
            minAreaM2: LAKE_MIN_AREA_M2, minDepthM: LAKE_MIN_DEPTH_M, breachM: BREACH_M, ...stats,
            inflow: Math.round(stats.inflow), evaporated: Math.round(stats.evaporated) }));
        const lakeRecs = lakes.map(l => lakeRecord(g, l, { lakeOf, outlet, rcv, filled: flood.filled, drawn, R, cellM, source: `flow/${sourceOf(l.cells[0])}` }));
        const lowered = lakeRecs.filter(r => r.loweredM > 0).map(r => r.loweredM).sort((a, b) => a - b);
        console.log(t(), round, 'lake records', JSON.stringify({ lakes: lakeRecs.length, drawnKm2: +lakeRecs.reduce((m, l) => m + l.drawnKm2, 0).toFixed(1),
            maskMax: Math.max(0, ...lakeRecs.map(l => l.frame.nx)), dry: lakeRecs.filter(r => !(r.drawnKm2 > 0)).length,
            lowered: lowered.length, loweredOver1m: lowered.filter(x => x > 1).length, loweredOver5m: lowered.filter(x => x > 5).length,
            loweredMedianM: lowered[lowered.length >> 1] ?? 0, loweredMaxM: lowered[lowered.length - 1] ?? 0 }));
        return { flood, rcv, Q, lakes, lakeOf, lakeRecs };
    }
    // The grid's cells sample the ground at their centres and miss the passes between them (a lake's record then
    // stands under the grid's level, away from where its rivers leave and meet it). Each further round lowers every
    // cell on a lake's way over its pass to the pass (never under it, nor under the sea) and solves again: the grid's
    // lakes then spill where the drawn ground's water does, at its level.
    let S;
    for (let round = 1; ; round++) {
        S = solve(round);
        const ways = S.lakes.filter(l => l.passPath);
        if (round >= ROUNDS || !ways.length) break;
        let cells = 0, deepest = 0;
        for (const l of ways) for (const c of l.passPath) {
            const top = Math.max(seaLevel, l.passTop);
            if (!(c >= 0) || !(z[c] >= seaLevel) || !(top < z[c])) continue;
            deepest = Math.max(deepest, z[c] - top);
            z[c] = top; cells++;
        }
        console.log(t(), round, 'passes', JSON.stringify({ lakes: ways.length, cellsLowered: cells, deepestM: +deepest.toFixed(2) }));
    }
    const { flood, rcv, Q, lakes, lakeOf, lakeRecs } = S;
    // Where the ground stays wet through (wetness.mjs): the rain spread over the slopes of the last round's ground, each
    // cell's share against the soil's transmissivity, and each atlas node's share of its cells.
    const spread = spreadFlow(g, { filled: flood.filled, order: flood.order, rcv, runoff, outlet, R });
    const wet = wetThrough(g, { z, Q: spread, R, outlet, lakeOf });
    const wetNodes = wetnessNodes(g, wet, meta.span);
    let landCells = 0, wetSum = 0;
    for (let c = 0; c < g.n; c++) if (wet[c] >= 0 && lakeOf[c] < 0) { landCells++; wetSum += wet[c]; }
    const wetStats = { landWetShare: +(wetSum / Math.max(1, landCells)).toFixed(4), nodesWet: wetNodes.reduce((m, v) => m + (v >= 128), 0) };
    // With peat the export's wetness is the one its ground was drawn with (the ground before the relief, peatWetness.mjs):
    // it stays, or the game would draw the relief from another wetness than the water was solved on.
    console.log(t(), 'wetness', JSON.stringify({ T: WETNESS.T, ...wetStats, written: !peat }));
    if (!peat) {
        await writeFile(join(dir, 'wetness.bin.gz'), gzipSync(Buffer.from(wetNodes.buffer)));
        await writeFile(join(dir, 'wetness.json'), JSON.stringify({ format: WETNESS.format, radius: R, span: meta.span, layers: 6,
            encoding: 'u8: the share of a node\'s ground wet through, x 255', T: WETNESS.T, width: WETNESS.width, tanMin: WETNESS.tanMin,
            p: WETNESS.p, flowM: g.M, routing: ROUTING, ...wetStats }));
    }
    // FLOW_FIELDS: a directory for the cells' fields, for studies offline (where mires belong): the ground (z.f32), the
    // flow (q.f32, m^3/s), the height above the nearest drainage along the flow (hand.f32: a river cell's ground, a
    // lake's water or the sea) and the share wet through (wet.f32, wetness.mjs), each a Float32 per cell, and fields.json
    // (the grid). Not read by the game.
    if (process.env.FLOW_FIELDS) {
        const out = process.env.FLOW_FIELDS, base = new Float32Array(g.n), hand = new Float32Array(g.n).fill(NaN);
        for (const c of flood.order) {
            const water = outlet(c) ? seaLevel : lakeOf[c] >= 0 ? lakes[lakeOf[c]].level : Q[c] >= qMinOf(c) ? z[c] : null;
            base[c] = water ?? (rcv[c] >= 0 ? base[rcv[c]] : z[c]);
            hand[c] = z[c] - base[c];
        }
        await writeFile(join(out, 'z.f32'), Buffer.from(z.buffer));
        await writeFile(join(out, 'q.f32'), Buffer.from(Q.buffer, Q.byteOffset, Q.byteLength));
        await writeFile(join(out, 'hand.f32'), Buffer.from(hand.buffer));
        await writeFile(join(out, 'wet.f32'), Buffer.from(wet.buffer));
        await writeFile(join(out, 'fields.json'), JSON.stringify({ M: g.M, n: g.n, radius: R, seaLevel, routing: ROUTING, qMin: Q_MIN,
            blocks: g.blocks.map(b => ({ name: b.name, face: b.face, N: b.N, i0: b.i0, j0: b.j0, nx: b.nx, ny: b.ny, offset: b.offset })) }));
        console.log(t(), 'fields written', out);
    }
    const rs = reaches(g, { Q, rcv, order: flood.order, outlet, lakeOf, lakes, qMin: qMinOf });
    const { rows, levels, springs } = riverRows(g, rs, { Q, drawn, R, cellM, lakes, seaLevel });
    const rivers = rs.map((r, i) => {
        const rec = { source: `flow/${sourceOf(r.start)}`, dest: r.dest, fromLake: r.fromLake, qMax: Math.max(...rows[i].map(p => p[6])) };
        encodeRows(rec, rows[i]);
        return rec;
    });
    let km = 0;
    for (const rw of rows) for (let k = 1; k < rw.length; k++) km += Math.hypot(rw[k][0] - rw[k - 1][0], rw[k][1] - rw[k - 1][1], rw[k][2] - rw[k - 1][2]) * R / 1000;
    console.log(t(), 'rivers', JSON.stringify({ reaches: rivers.length, km: Math.round(km), points: rows.reduce((m, r) => m + r.length, 0), springs, qMin: [Q_MIN, Q_MIN_L2, Q_MIN_L3], qMaxM3s: +Math.max(0, ...rivers.map(r => r.qMax)).toFixed(1),
        dest: rivers.reduce((m, r) => ({ ...m, [r.dest.kind]: (m[r.dest.kind] ?? 0) + 1 }), {}), levels }));
    await writeFile(join(dir, 'lakes.json'), JSON.stringify({ format: 'erosion-oracle-lakes-v1', maskN: 0, maskBits: true, lakes: lakeRecs }));
    await writeFile(join(dir, 'rivers.json'), JSON.stringify({ format: 'erosion-oracle-rivers-v1', stride: 8,
        fields: ['x', 'y', 'z', 'levelM', 'halfWidthM', 'depthM', 'Qm3s', 'inWater'], qMin: Q_MIN, freeboard: FREEBOARD, rivers }));
    console.log(t(), 'written', dir, 'rss GB', (process.memoryUsage().rss / 1e9).toFixed(1));
}

// run as a script (groundWetness.mjs imports climateWater)
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) await main();
