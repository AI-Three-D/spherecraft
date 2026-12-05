// Planet top solve (EROSION_RIVERS_REVIEW_AND_PLAN.md, phase 2): whole-planet
// drainage with a climate water balance on the waterGraph.js cube grid.
// Pure JS, no DOM or Node APIs, so it runs in Node and in a browser worker.
//
// Steps:
//  1. Climate -> runoff. Precipitation from humidity, potential evaporation
//     from temperature, actual evaporation by Fu's form of the Budyko curve.
//  2. Priority flood from the ocean. Fill level W, pop order, receivers:
//     steepest descent where the ground falls, otherwise the flood parent.
//     Order key (W, pop index) strictly falls along every receiver, so the
//     tree has no cycles and reverse pop order is a valid upstream-first order.
//  3. Depressions = connected cells with W - h > depthM (all share one W).
//  4. Water balance per depression, upstream first. Inflow I vs net lake
//     evaporation at the spill level E·A_full:
//       I > E·A_full  -> overflowing lake at the spill level, outflow I - E·A;
//       else          -> terminal lake at the level where E·A(h) = I
//                        (a dry pan when it covers less than one cell).
//     Overflow is added down the receiver chain to the next lake or the sea.
//  5. Basins: every land cell gets the mouth cell (sea) or terminal lake it
//     ends in. Rivers: cells above a catchment threshold, perennial when the
//     mean discharge passes qPerennial, dry washes otherwise.
//  6. Optional coarse erosion: implicit stream power on discharge (Braun &
//     Willett 2013), so arid land and closed basins cut less, plus a gorge
//     knob that lets big rivers keep cutting through a ridge (breaching).
import { makeNeighbors, cellDir, MinHeap } from '../../core/world/hydrology/waterGraph.js';

export const PLANET_SOLVE_DEFAULTS = Object.freeze({
    seaLevelM: -50,
    // Climate (game climate: humidity 0..1, temperature in deg C).
    precipMinMm: 50, precipMaxMm: 2600, precipLowHumidity: 0.10, precipHighHumidity: 0.90, precipExponent: 2,
    petPerDegMm: 55, petZeroC: -5,         // PET = 55 mm per deg C above -5 C
    budykoW: 2.6,                          // Fu's parameter
    lakeEvapFactor: 1.1,                   // open water evaporates 1.1 x PET
    // Depressions and lakes.
    depthM: 0.5,                           // fill depth that counts as a depression cell
    lakeMinDepthM: 8, lakeMinAreaKm2: 2,   // drawn lakes (game: 8 m and ~2.5 km^2)
    // Rivers.
    riverAreaKm2: 25,                      // top solve owns catchments above this
    qPerennialM3s: 0.25,                   // perennial when mean flow is above this
});

const YEAR_S = 365.25 * 86400;

export function buildGrid(N, radiusM) {
    const n = 6 * N * N;
    const neighbors = makeNeighbors(N);
    const start = new Int32Array(n + 1);
    const lists = [];
    let total = 0;
    for (let id = 0; id < n; id++) {
        const { list, count } = neighbors(id);
        lists.push(Int32Array.from(list.subarray(0, count)));
        total += count;
        start[id + 1] = total;
    }
    const nbr = new Int32Array(total);
    const dist = new Float32Array(total);
    const dir = new Float32Array(3 * n);
    for (let id = 0; id < n; id++) dir.set(cellDir(id, N), id * 3);
    for (let id = 0; id < n; id++) {
        nbr.set(lists[id], start[id]);
        for (let k = start[id]; k < start[id + 1]; k++) {
            const o = nbr[k];
            const dot = dir[id * 3] * dir[o * 3] + dir[id * 3 + 1] * dir[o * 3 + 1] + dir[id * 3 + 2] * dir[o * 3 + 2];
            dist[k] = Math.acos(Math.min(1, dot)) * radiusM;
        }
    }
    // Cell areas from the gnomonic solid angle, scaled to the sphere's area.
    const area = new Float32Array(n);
    let sum = 0;
    for (let id = 0; id < n; id++) {
        const k = id % (N * N), i = k % N, j = Math.floor(k / N);
        const x = ((i + 0.5) / N) * 2 - 1, y = ((j + 0.5) / N) * 2 - 1;
        area[id] = Math.pow(1 + x * x + y * y, -1.5); sum += area[id];
    }
    const scale = 4 * Math.PI * radiusM * radiusM / sum;
    for (let id = 0; id < n; id++) area[id] *= scale;
    return { N, n, radiusM, start, nbr, dist, dir, area };
}

/** Climate fields -> precipitation, PET, runoff (all mm/yr) and lake net evaporation (mm/yr). */
export function climateWater(tempC, humidity, p = PLANET_SOLVE_DEFAULTS) {
    const n = tempC.length;
    const P = new Float32Array(n), PET = new Float32Array(n), R = new Float32Array(n), lakeNet = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const x = Math.min(1, Math.max(0, (humidity[i] - p.precipLowHumidity) / (p.precipHighHumidity - p.precipLowHumidity)));
        P[i] = p.precipMinMm + (p.precipMaxMm - p.precipMinMm) * Math.pow(x, p.precipExponent);
        PET[i] = Math.max(0, p.petPerDegMm * (tempC[i] - p.petZeroC));
        const phi = PET[i] / P[i];
        const aet = P[i] * (1 + phi - Math.pow(1 + Math.pow(phi, p.budykoW), 1 / p.budykoW));
        R[i] = Math.max(0, P[i] - aet);
        lakeNet[i] = p.lakeEvapFactor * PET[i] - P[i];
    }
    return { P, PET, R, lakeNet };
}

/** Priority flood from the ocean: fill level W, pop order, receivers (-1 for ocean). */
export function flood(grid, h, seaLevelM) {
    const { n, start, nbr, dist, sill } = grid;
    const W = new Float64Array(n).fill(Infinity);
    const done = new Uint8Array(n);
    const order = new Int32Array(n);
    const rank = new Int32Array(n);
    const parent = new Int32Array(n).fill(-1);
    const heap = new MinHeap(1 << 16);
    let pops = 0;
    for (let i = 0; i < n; i++) if (h[i] <= seaLevelM) { W[i] = h[i]; heap.push(h[i], i); done[i] = 2; }
    if (heap.size === 0) { let lo = 0; for (let i = 1; i < n; i++) if (h[i] < h[lo]) lo = i; W[lo] = h[lo]; heap.push(h[lo], lo); done[lo] = 2; }
    while (heap.size) {
        const c = heap.pop();
        if (done[c] === 1) continue;
        done[c] = 1; rank[c] = pops; order[pops++] = c;
        for (let k = start[c]; k < start[c + 1]; k++) {
            const o = nbr[k];
            if (done[o] === 1 || (!sill && done[o])) continue;
            const candidate = Math.max(h[o], W[c], sill?.get(k) ?? -Infinity);
            if (candidate >= W[o]) continue;
            W[o] = candidate;
            parent[o] = c;
            done[o] = 2;
            heap.push(W[o], o);
        }
    }
    // Receivers: steepest strict descent of W, else the flood parent.
    const recv = new Int32Array(n).fill(-1);
    const recvDist = new Float32Array(n);
    for (let c = 0; c < n; c++) {
        if (h[c] <= seaLevelM) continue;
        let best = -1, bestS = 0, bestD = 0;
        for (let k = start[c]; k < start[c + 1]; k++) {
            const o = nbr[k];
            const s = (W[c] - Math.max(W[o], sill?.get(k) ?? -Infinity)) / dist[k];
            if (s > bestS) { bestS = s; best = o; bestD = dist[k]; }
        }
        if (best < 0) {
            best = parent[c];
            for (let k = start[c]; k < start[c + 1]; k++) if (nbr[k] === best) bestD = dist[k];
        }
        recv[c] = best; recvDist[c] = bestD;
    }
    return { W, order, rank, recv, recvDist };
}

/** Full drainage + water balance. Returns per-cell fields, lakes and summary. */
export function solveDrainage(grid, h, climate, p = PLANET_SOLVE_DEFAULTS) {
    const t0 = now();
    const { n, start, nbr, dist, area, sill } = grid;
    const sea = p.seaLevelM;
    const { W, order, rank, recv, recvDist } = flood(grid, h, sea);
    const tFlood = now();
    // Depressions (lakes at full spill), connected components.
    const lakeOf = new Int32Array(n).fill(-1);
    const lakes = [];
    const stack = [];
    for (let c = 0; c < n; c++) {
        if (lakeOf[c] >= 0 || h[c] <= sea || W[c] - h[c] <= p.depthM) continue;
        const id = lakes.length;
        const cells = [];
        lakeOf[c] = id; stack.push(c);
        while (stack.length) {
            const x = stack.pop(); cells.push(x);
            for (let k = start[x]; k < start[x + 1]; k++) {
                const o = nbr[k];
                if (lakeOf[o] < 0 && h[o] > sea && W[o] - h[o] > p.depthM
                    && (!sill || (W[o] === W[x] && (sill.get(k) ?? -Infinity) <= W[x]))) {
                    lakeOf[o] = id;
                    stack.push(o);
                }
            }
        }
        lakes.push({ id, cells, spill: W[c], terminal: false, wet: null });
    }
    for (const L of lakes) {
        let a = 0, e = 0;
        for (const c of L.cells) { a += area[c]; e += climate.lakeNet[c] * 1e-3 * area[c]; }
        L.area = a; L.netEvapM3 = e;
    }
    const Q = new Float64Array(n);
    const A = new Float64Array(n);
    // Upstream-first order of the current receivers (Kahn), ocean excluded.
    const upstreamOrder = () => {
        const indeg = new Int32Array(n);
        for (let c = 0; c < n; c++) if (h[c] > sea && recv[c] >= 0) indeg[recv[c]]++;
        const out = new Int32Array(n);
        let head = 0, tail = 0;
        for (let c = 0; c < n; c++) if (h[c] > sea && indeg[c] === 0) out[tail++] = c;
        while (head < tail) {
            const c = out[head++];
            const to = recv[c];
            if (to >= 0 && h[to] > sea && --indeg[to] === 0) out[tail++] = to;
        }
        return out.subarray(0, tail);
    };
    // Pass 1 accumulates runoff (m3/yr) and catchment; flow leaving a lake, or
    // reaching the water of a terminal lake, is held at the lake. Pass 2
    // resolves lakes upstream first and pushes overflow down the chain.
    const balance = (up, decide) => {
        Q.fill(0); A.fill(0);
        for (let c = 0; c < n; c++) if (h[c] > sea) { A[c] = area[c]; if (lakeOf[c] < 0) Q[c] = climate.R[c] * 1e-3 * area[c]; }
        for (const L of lakes) { L.inflow = 0; L.catchment = 0; L.exitTo = -1; L.exitRank = Infinity; }
        for (let i = 0; i < up.length; i++) {
            const c = up[i];
            const to = recv[c];
            const Li = lakeOf[c];
            if (Li >= 0) {
                const L = lakes[Li];
                if (L.terminal && L.wetSet && L.wetSet.has(c)) {
                    L.inflow += Q[c]; L.catchment += A[c]; continue;                   // into terminal water
                }
                if (to >= 0 && lakeOf[to] !== Li) {
                    L.inflow += Q[c]; L.catchment += A[c];
                    if (rank[to] < L.exitRank) { L.exitRank = rank[to]; L.exitTo = to; }
                    continue;
                }
            }
            if (to >= 0 && h[to] > sea) { Q[to] += Q[c]; A[to] += A[c]; }
        }
        const byExit = lakes.slice().sort((x, y) => (y.exitRank === Infinity ? -1 : y.exitRank) - (x.exitRank === Infinity ? -1 : x.exitRank));
        for (const L of byExit) {
            if (decide) L.terminal = L.inflow - L.netEvapM3 <= 0;
            L.outflow = L.terminal ? 0 : Math.max(0, L.inflow - L.netEvapM3);
            if (L.terminal || L.exitTo < 0) continue;
            for (let c = L.exitTo; c >= 0 && h[c] > sea; c = recv[c]) {
                Q[c] += L.outflow; A[c] += L.catchment;
                const lo = lakeOf[c];
                if (lo >= 0 && lo !== L.id) { lakes[lo].inflow += L.outflow; lakes[lo].catchment += L.catchment; break; }
            }
        }
    };
    // Stage 1 decides which lakes overflow.
    let up = upstreamOrder();
    balance(up, true);
    // Terminal lakes: level where evaporation over the wetted area matches
    // inflow; dry ground inside the basin drains to that water (a local flood
    // seeded from the wet cells), not over the old spill path.
    const heap = new MinHeap(1024);
    const local = new Float64Array(n);
    const seen = new Uint8Array(n);
    const localParentSill = new Map();
    const setParentSill = (cell, pass) => {
        if (Number.isFinite(pass)) localParentSill.set(cell, pass);
        else if (sill) localParentSill.delete(cell);
    };
    for (const L of lakes) {
        L.wetSet = new Set();
        if (!L.terminal) { L.level = L.spill; L.wetArea = L.area; L.wetCells = L.cells.length; continue; }
        const cells = L.cells.slice().sort((x, y) => h[x] - h[y]);
        let ea = 0, k = 0;
        for (; k < cells.length; k++) {
            const next = ea + Math.max(1e-9, climate.lakeNet[cells[k]]) * 1e-3 * area[cells[k]];
            if (next > L.inflow) break;
            ea = next;
        }
        L.wetCells = k;
        L.level = k > 0 ? (k < cells.length ? h[cells[k]] : L.spill) : h[cells[0]];
        L.wetArea = 0; for (let j = 0; j < k; j++) L.wetArea += area[cells[j]];
        L.wet = cells.slice(0, Math.max(1, k));                     // a pan keeps its lowest cell as the sink
        for (const c of L.wet) { L.wetSet.add(c); recv[c] = -1; }   // terminal water is a sink
        for (const c of L.wet) { local[c] = h[c]; seen[c] = 1; heap.push(h[c], c); }
        while (heap.size) {
            const c = heap.pop();
            if (seen[c] === 2) continue;
            seen[c] = 2;
            for (let j = start[c]; j < start[c + 1]; j++) {
                const o = nbr[j];
                if (lakeOf[o] !== L.id || seen[o] === 2 || (!sill && seen[o])) continue;
                const pass = sill?.get(j) ?? -Infinity;
                const candidate = Math.max(h[o], local[c], pass);
                if (seen[o] && candidate >= local[o]) continue;
                seen[o] = 1;
                local[o] = candidate;
                setParentSill(o, pass);
                recv[o] = c; recvDist[o] = dist[j];
                heap.push(local[o], o);
            }
        }
        // Steepest strict descent where the ground falls inside the basin.
        for (const c of L.cells) {
            if (L.wetSet.has(c)) continue;
            for (let j = start[c]; j < start[c + 1]; j++) {
                const o = nbr[j];
                if (lakeOf[o] !== L.id) continue;
                const pass = sill?.get(j) ?? -Infinity;
                const oldPass = localParentSill.get(c) ?? -Infinity;
                const slope = (local[c] - Math.max(local[o], pass)) / dist[j];
                const oldSlope = (local[c] - Math.max(local[recv[c]], oldPass)) / Math.max(1, recvDist[c]);
                if (slope > oldSlope + 1e-12) {
                    recv[c] = o;
                    recvDist[c] = dist[j];
                    setParentSill(c, pass);
                }
            }
        }
    }
    // Stage 2 with the rerouted basins; lake decisions are kept.
    up = upstreamOrder();
    balance(up, false);
    let maxDepth;
    for (const L of lakes) { maxDepth = 0; for (const c of L.cells) maxDepth = Math.max(maxDepth, L.level - h[c]); L.maxDepth = maxDepth; }
    const tBalance = now();
    // Basins, downstream first.
    const basin = new Int32Array(n).fill(-1);
    const sinkKind = [], sinkRef = [];
    const terminalBasin = new Map();
    for (let i = up.length - 1; i >= 0; i--) {
        const c = up[i];
        const Li = lakeOf[c], to = recv[c];
        if (Li >= 0 && lakes[Li].terminal) {
            if (!terminalBasin.has(Li)) { terminalBasin.set(Li, sinkKind.length); sinkKind.push('terminal'); sinkRef.push(Li); }
            basin[c] = terminalBasin.get(Li);
        } else if (to < 0 || h[to] <= sea) {
            basin[c] = sinkKind.length; sinkKind.push('sea'); sinkRef.push(c);
        } else {
            basin[c] = basin[to];
        }
    }
    const basinArea = new Float64Array(sinkKind.length);
    for (let c = 0; c < n; c++) if (basin[c] >= 0) basinArea[basin[c]] += area[c];
    // Rivers: not on lake water.
    const riverArea = p.riverAreaKm2 * 1e6, qMin = p.qPerennialM3s * YEAR_S;
    const river = new Uint8Array(n);    // 0 none, 1 dry wash, 2 perennial
    for (let c = 0; c < n; c++) {
        if (h[c] <= sea) continue;
        const Li = lakeOf[c];
        if (Li >= 0 && (lakes[Li].terminal ? lakes[Li].wetSet.has(c) : true)) continue;
        if (A[c] >= riverArea) river[c] = Q[c] >= qMin ? 2 : 1;
    }
    const strahler = new Uint8Array(n);
    const maxIn = new Uint8Array(n), countMax = new Uint8Array(n);
    for (let i = 0; i < up.length; i++) {
        const c = up[i];
        if (!river[c]) continue;
        const s = countMax[c] >= 2 ? maxIn[c] + 1 : Math.max(1, maxIn[c]);
        strahler[c] = s;
        const to = recv[c];
        if (to < 0 || !river[to]) continue;
        if (s > maxIn[to]) { maxIn[to] = s; countMax[to] = 1; } else if (s === maxIn[to]) countMax[to]++;
    }
    return {
        W, recv, recvDist, order, rank, up, lakeOf, lakes, Q, A, basin, sinkKind, sinkRef, basinArea, river, strahler,
        timing: { floodMs: tFlood - t0, balanceMs: tBalance - tFlood, totalMs: now() - t0 },
    };
}

/**
 * Coarse erosion at the top level: implicit stream power on discharge
 * (E = K Q^m S), lakes and the sea fixed, explicit diffusion. Discharge comes
 * from the water balance, so dry land and closed basins cut little.
 * `gorge` in [0, 1]: how readily a river leaving a lake cuts down through the
 * sill that holds the lake (K x (1 + 4 gorge) on the overflow path until it
 * has dropped sillDropM below the lake). 0 keeps lakes longest and sends
 * rivers around ranges; 1 drains them through gorges.
 * `channelAreaKm2`: only cells draining more than this are incised; the land
 * between the top level's channels is left to the finer levels.
 * `maxCutM`: the most the top level may lower any cell (keeps the authored
 * relief; drainage still integrates through sills, which need far less).
 * `youth` in [0, 1]: how much less fluvial time land colder than youthWarmC
 * has had since its ice left (full effect at youthColdC). Keeps lake
 * districts on formerly glaciated land, as in Finland or Canada.
 */
export function erode(grid, h0, climate, steps, { K = 4e-6, m = 0.5, dtYears = 50000, D = 0.05, gorge = 0.5, sillDropM = 60, maxCutM = Infinity, channelAreaKm2 = 0, youth = 0, youthWarmC = 3, youthColdC = -5, tempC = null, uplift = null, lakeProtectionClimate = climate, p = PLANET_SOLVE_DEFAULTS, onStep = null } = {}) {
    const { n, start, nbr, dist } = grid;
    const h = Float64Array.from(h0);
    const sea = p.seaLevelM;
    let originalLakeBed = null;
    let last = null;
    const forEachWetLakeCell = (drainage, visit) => {
        for (const lake of drainage.lakes) {
            if (lake.maxDepth < 2) continue;
            for (const c of lake.cells) {
                if (lake.terminal ? lake.wetCells > 0 && lake.wetSet.has(c) : h[c] < lake.level) visit(c);
            }
        }
    };
    for (let s = 0; s < steps; s++) {
        const d = solveDrainage(grid, h, climate, p);
        last = d;
        const { up, recv, recvDist, Q, A, lakeOf, lakes } = d;
        if (originalLakeBed === null) {
            originalLakeBed = new Uint8Array(n);
            forEachWetLakeCell(d, c => { originalLakeBed[c] = 1; });
            if (lakeProtectionClimate !== climate) {
                forEachWetLakeCell(solveDrainage(grid, h, lakeProtectionClimate, p), c => { originalLakeBed[c] = 1; });
            }
        }
        // Gorge knob: rivers leaving a lake cut their sill faster, until the
        // path has dropped sillDropM below the lake.
        const kMul = new Float32Array(n).fill(1);
        if (gorge > 0) for (const L of lakes) {
            if (L.terminal || L.exitTo < 0 || L.maxDepth < 2) continue;
            for (let c = L.exitTo, k = 0; c >= 0 && h[c] > sea && k < 64 && h[c] > L.spill - sillDropM; c = recv[c], k++) kMul[c] = 1 + 4 * gorge;
        }
        // Post-glacial youth: formerly glaciated (cold) land has had little time
        // to integrate its drainage, so its depressions stay as lake districts.
        if (youth > 0 && tempC) for (let c = 0; c < n; c++) {
            const t = Math.min(1, Math.max(0, (youthWarmC - tempC[c]) / (youthWarmC - youthColdC)));
            kMul[c] *= 1 - youth * t * t * (3 - 2 * t);
        }
        if (uplift) for (let c = 0; c < n; c++) if (h[c] > sea && !originalLakeBed[c]) h[c] += uplift[c] * dtYears;
        // Implicit stream power, downstream first (forward pop order).
        for (let r = up.length - 1; r >= 0; r--) {
            const c = up[r];
            if (h0[c] <= sea || originalLakeBed[c]) continue;
            const to = recv[c];
            if (to < 0) continue;
            const L = lakeOf[c];
            let q = Q[c];
            if (L >= 0) {
                const lake = lakes[L];
                if (h[c] < lake.level || (lake.terminal && lake.wetSet.has(c))) continue;   // under water: no incision
            }
            if (q <= 0 || A[c] < channelAreaKm2 * 1e6) continue;   // the top level cuts only its own channels
            const F = K * kMul[c] * Math.pow(q, m) * dtYears / Math.max(1, recvDist[c]);
            const hn = (h[c] + F * h[to]) / (1 + F);
            h[c] = Math.max(Math.min(hn, h[c]), h[to], h0[c] - maxCutM);
        }
        // Hillslope / sub-grid relaxation.
        if (D > 0) {
            const dh = new Float64Array(n);
            for (let c = 0; c < n; c++) {
                if (h0[c] <= sea || originalLakeBed[c]) continue;
                const lake = lakeOf[c] < 0 ? null : lakes[lakeOf[c]];
                if (lake && (lake.terminal ? lake.wetSet.has(c) : h[c] < lake.level)) continue;
                let acc = 0;
                for (let k = start[c]; k < start[c + 1]; k++) acc += (h[nbr[k]] - h[c]) / (dist[k] * dist[k]);
                dh[c] = D * dtYears * acc / (start[c + 1] - start[c]) * 4;
            }
            for (let c = 0; c < n; c++) if (h0[c] > sea) h[c] += dh[c];
        }
        // The diffusion pass must obey the same excavation budget as incision.
        // Preserve original land and initial coarse lake beds at every step.
        for (let c = 0; c < n; c++) {
            if (originalLakeBed[c]) h[c] = h0[c];
            else if (h0[c] > sea) h[c] = Math.max(h[c], h0[c] - maxCutM, sea + 0.001);
        }
        onStep?.(s, h, d);
    }
    // A newly flooded coarse cell may have been cut before it became wet.
    // Restore such beds and reroute until both climates have no lowered lake
    // nodes. Restoration is monotone; refuse an unverified result if it fails.
    if (steps > 0) {
        let settled = false;
        for (let pass = 0; pass < 64; pass++) {
            let restored = 0;
            for (const weather of new Set([climate, lakeProtectionClimate])) {
                const drainage = solveDrainage(grid, h, weather, p);
                forEachWetLakeCell(drainage, c => {
                    if (h[c] < h0[c]) { h[c] = h0[c]; restored++; }
                });
            }
            if (!restored) { settled = true; break; }
        }
        if (!settled) throw new Error('Coarse lake-bed preservation did not converge.');
        last = solveDrainage(grid, h, climate, p);
    }
    return { h, drainage: last };
}

/**
 * Gaussian low-pass in metres (explicit diffusion, t = sigma^2 / 2) so the
 * top level routes at a declared process scale whatever the grid pitch.
 * Land stays land and the sea floor is untouched.
 */
export function smoothHeights(grid, h, sigmaM, seaLevelM) {
    if (!(sigmaM > 0)) return Float64Array.from(h);
    const { n, start, nbr, dist } = grid;
    let minD = Infinity; for (let k = 0; k < dist.length; k++) if (dist[k] > 0) minD = Math.min(minD, dist[k]);
    const kappa = 0.05 * minD * minD;
    const iters = Math.max(1, Math.ceil(sigmaM * sigmaM / (2 * kappa)));
    const scale = sigmaM * sigmaM / (2 * iters);
    let a = Float64Array.from(h), b = new Float64Array(n);
    for (let it = 0; it < iters; it++) {
        for (let c = 0; c < n; c++) {
            if (h[c] <= seaLevelM) { b[c] = a[c]; continue; }
            let acc = 0;
            for (let k = start[c]; k < start[c + 1]; k++) acc += (a[nbr[k]] - a[c]) / (dist[k] * dist[k]);
            b[c] = Math.max(seaLevelM + 0.1, a[c] + scale * acc * 4 / (start[c + 1] - start[c]));
        }
        [a, b] = [b, a];
    }
    return a;
}

function now() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }
