// tools/erosion-oracle/game/flowLakes.mjs
//
// Lakes in balance with the climate: steady fill-spill-merge (after Barnes, Callaghan & Wickert 2020, "Computing water
// flow through complex landscapes, part 3", with rates for volumes). A hollow of the drawn ground (flowGraph.mjs
// hollows) holds a lake as high as the water it gets can keep: the lake's surface loses what open water evaporates
// over what the land there would (the climate's PET - AET), and the lake rises until that loss meets the inflow. If it
// never does below the spill, the lake is full and passes the rest on (the river from its spill carries it); if it
// does, the lake is closed (no outflow), lower, and where the hollow holds several pits, it is the pools the water
// fills: each pit's pool rises until its loss meets its own inflow, a full one spills over its saddle into its
// neighbour, and two full neighbours make one pool that rises on. Inside a closed hollow the water runs down the
// ground itself (the steepest fall) to its pool, so the rivers there end in it.

import { MAX_LAKES } from './flowRivers.mjs';

/**
 * The flow with the lakes in balance. hollowList / label: flowGraph hollows; order, rcv: the flood's order and
 * receivers (rcv is changed in place inside closed hollows); runoff(c), loss(c): a cell's own water and what it loses
 * under a lake (m^3/s); area(c) (m^2); candidates: hollows at least minDepth deep and minArea large at their brim, at
 * most MAX_LAKES: first those a river runs into (on fedQ, the flow without lakes: cells with at least qMin, a number
 * or per cell, and those downstream of them), deepest first, since a river through a hollow that is no lake falls through it and the game cuts the
 * channel as deep as the hollow; then the largest. breach (m): a hollow a river runs into that is shallower than this
 * is no lake (the river cuts through its rim, as through those under minDepth; 0: none). Returns { Q, lakes: [{ id, level, cells, area, maxDepth, spill,
 * lastWet, inflow, outflow, closed }], lakeOf, stats }.
 */
export function balanceLakes(g, { z, order, rcv, label, hollowList, runoff, loss, area, minArea, minDepth, qMin, fedQ = null, breach = 0 }) {
    // the candidates and where each spills (the first cell past it the water leaves by)
    const qMinOf = typeof qMin === 'function' ? qMin : () => qMin, cand = [];
    let breached = 0;
    // the river cells of the flow without lakes: enough water for their grid, or downstream of one (as reaches)
    const riv = fedQ ? new Uint8Array(g.n) : null;
    if (riv) for (const c0 of order) {
        if (riv[c0] || !(fedQ[c0] >= qMinOf(c0))) continue;
        for (let c = c0, guard = 0; c >= 0 && !riv[c] && guard < g.n; c = rcv[c], guard++) riv[c] = 1;
    }
    for (const h of hollowList) {
        if (!(h.maxDepth >= minDepth)) continue;
        let a = 0;
        for (const c of h.cells) a += area(c);
        if (a < minArea) continue;
        // the way out: of the cells that drain out of it, the one the most water leaves by (the flow without lakes)
        let spill = -1, lastWet = -1, best = -1;
        for (const c of h.cells) {
            const r = rcv[c];
            if (r < 0 || label[r] === h.id) continue;
            const q = fedQ ? fedQ[c] : 0;
            if (q > best) { best = q; spill = r; lastWet = c; }
            if (!fedQ) break;
        }
        const fed = riv && lastWet >= 0 ? riv[lastWet] === 1 : false;
        if (fed && h.maxDepth < breach) { breached++; continue; }
        cand.push({ h, area: a, spill, lastWet, fed });
    }
    cand.sort((a, b) => (b.fed - a.fed) || (a.fed ? b.h.maxDepth - a.h.maxDepth : b.area - a.area));
    const kept = cand.slice(0, MAX_LAKES), candOf = new Int32Array(hollowList.length).fill(-1);
    kept.forEach((k, i) => { candOf[k.h.id] = i; });
    const fedKept = kept.filter(k => k.fed), fedAll = cand.filter(k => k.fed);
    // the flow: a candidate's cells keep what reaches them (their own water and what runs in from outside); the
    // hollow is settled once the pass has been through all of them, and its outflow runs on from its spill
    const Q = new Float32Array(g.n), done = new Uint8Array(g.n), settled = new Uint8Array(kept.length), lakeAt = new Array(kept.length);
    for (const c of order) Q[c] = runoff(c);
    const seen = new Int32Array(kept.length), lakes = [], loc = new Int32Array(g.n).fill(-1), nb = new Int32Array(64);
    const st = { candidates: cand.length, breached, fed: fedAll.length, kept: kept.length, fedKept: fedKept.length,
        fedDroppedMaxDepthM: +(fedAll.length > fedKept.length ? fedAll[fedKept.length].h.maxDepth : 0).toFixed(2),
        full: 0, closed: 0, pools: 0, inflow: 0, evaporated: 0, intoClosed: 0, unsettled: 0, pushCycles: 0 };
    // water that leaves a settled hollow, down from its spill: into cells the pass has been through (on to the first
    // it has not), into a hollow not settled yet (it counts there), on out of a full lake, or into a closed one
    const pushDown = (c, out, from) => {
        const through = [from];
        for (let guard = 0; c >= 0 && out > 0 && guard < g.n; guard++) {
            Q[c] += out;
            const h = label[c] >= 0 ? candOf[label[c]] : -1;
            if (h >= 0) {
                if (!settled[h]) return;
                const l = lakeAt[h];
                if (!l || l.closed) { st.intoClosed += out; return; }
                if (through.includes(h)) { st.pushCycles++; return; }   // (hollows split on one flat; none expected)
                through.push(h);
                l.inflow += out; l.outflow += out; c = l.spill;
                continue;
            }
            if (!done[c]) return;
            c = rcv[c];
        }
    };
    const settle = i => {
        const k = kept[i], cells = k.h.cells;
        settled[i] = 1;
        let inflow = 0, lossFull = 0;
        for (const c of cells) { inflow += Q[c]; lossFull += loss(c); }
        st.inflow += inflow;
        if (inflow > lossFull) {
            st.full++; st.evaporated += lossFull;
            const l = { level: k.h.level, cells, area: k.area, maxDepth: k.h.maxDepth, spill: k.spill, lastWet: k.lastWet,
                inflow, outflow: inflow - lossFull, closed: false };
            lakes.push(l); lakeAt[i] = l;
            pushDown(k.spill, inflow - lossFull, i);
            return;
        }
        st.closed++; st.evaporated += inflow;
        lakeAt[i] = { closed: true };
        for (const p of closedPools(g, cells, { z, Q, rcv, loss, area, level: k.h.level, loc, nb })) {
            st.pools++;
            lakes.push(p);
        }
    };
    for (let k = order.length - 1; k >= 0; k--) {
        const c = order[k], h = label[c] >= 0 ? candOf[label[c]] : -1;
        done[c] = 1;
        if (h >= 0) { if (++seen[h] === kept[h].h.cells.length) settle(h); continue; }
        const r = rcv[c];
        if (r >= 0) Q[r] += Q[c];
    }
    kept.forEach((k, i) => { if (!settled[i]) { st.unsettled++; settle(i); } });
    // the lakes: the full ones and the pools big enough (or fed by a river), largest first
    const keep = lakes.filter(l => l.cells.length && (l.area >= minArea || l.inflow >= qMin)).sort((a, b) => b.area - a.area);
    st.droppedPools = keep.length > MAX_LAKES ? keep.length - MAX_LAKES : 0;
    const out = keep.slice(0, MAX_LAKES), lakeOf = new Int32Array(g.n).fill(-1);
    out.forEach((l, id) => { l.id = id; for (const c of l.cells) lakeOf[c] = id; });
    return { Q, lakes: out, lakeOf, stats: st };
}

/**
 * The pools of a closed hollow (cells: its cells; Q: what reaches each of them, then, past the pools, the flow down
 * the ground to them; rcv: set to the steepest fall of the ground inside the hollow). Each pool: { level, cells,
 * area, maxDepth, spill, lastWet, inflow, outflow, closed: true }; a pool that spills does so into its neighbour.
 */
export function closedPools(g, cells, { z, Q, rcv, loss, area, level, loc, nb }) {
    const n = cells.length, dc = [0, 0, 0], dt = [0, 0, 0];
    for (let i = 0; i < n; i++) loc[cells[i]] = i;
    const local = t => { const j = loc[t]; return j >= 0 && j < n && cells[j] === t ? j : -1; };
    // the ground's steepest fall inside the hollow, and each cell's basin (the pit it runs to)
    const raw = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
        const c = cells[i], m = g.neighbours(c, nb);
        g.cellDir(c, dc);
        let best = -1, bestS = 0;
        for (let q = 0; q < m; q++) {
            const j = local(nb[q]);
            if (j < 0) continue;
            const drop = z[c] - z[nb[q]];
            if (!(drop > 0)) continue;
            g.cellDir(nb[q], dt);
            const s = drop / Math.hypot(dc[0] - dt[0], dc[1] - dt[1], dc[2] - dt[2]);
            if (s > bestS) { bestS = s; best = j; }
        }
        raw[i] = best;
    }
    const basin = new Int32Array(n).fill(-1), path = [];
    let B = 0;
    for (let i = 0; i < n; i++) {
        let j = i;
        path.length = 0;
        while (basin[j] < 0 && raw[j] >= 0) { path.push(j); j = raw[j]; }
        if (basin[j] < 0) basin[j] = B++;
        for (const p of path) basin[p] = basin[j];
    }
    const lossC = new Float64Array(n), arrive = new Float64Array(n);
    for (let i = 0; i < n; i++) { lossC[i] = loss(cells[i]); arrive[i] = Q[cells[i]]; }
    // the saddles between basins (the lowest edge between each two), merged from the lowest up (Kruskal): the tree
    // of pools, leaves the basins
    const sad = new Map();
    for (let i = 0; i < n; i++) {
        const m = g.neighbours(cells[i], nb);
        for (let q = 0; q < m; q++) {
            const j = local(nb[q]);
            if (j < 0 || basin[j] === basin[i]) continue;
            const a = Math.min(basin[i], basin[j]), b = Math.max(basin[i], basin[j]), key = a * B + b, s = Math.max(z[cells[i]], z[cells[j]]);
            const e = sad.get(key);
            if (!e || s < e.s) sad.set(key, { s, i: basin[i] === a ? i : j, j: basin[i] === a ? j : i });
        }
    }
    const edges = [...sad.values()].sort((a, b) => a.s - b.s);
    const T = 2 * B, P = new Int32Array(T).fill(-1), A = new Int32Array(T).fill(-1), C = new Int32Array(T).fill(-1);
    const sadL = new Float64Array(T), cap = new Float64Array(T).fill(level), capLoss = new Float64Array(T), In = new Float64Array(T);
    const full = new Uint8Array(T), merged = new Uint8Array(T), poured = new Float64Array(T);
    const sideA = new Int32Array(T).fill(-1), sideB = new Int32Array(T).fill(-1);   // the saddle's cell on A's / C's side
    const uf = new Int32Array(B), nodeOf = new Int32Array(B), compLoss = new Float64Array(T);
    const find = x => { while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; } return x; };
    for (let b = 0; b < B; b++) { uf[b] = b; nodeOf[b] = b; }
    for (let i = 0; i < n; i++) { In[basin[i]] += arrive[i]; }
    const byZ = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => z[cells[a]] - z[cells[b]]);
    for (let i = 0; i < n; i++) if (raw[i] < 0) sadL[basin[i]] = z[cells[i]];
    let T1 = B, p = 0;
    const addUnder = s => { for (; p < n && z[cells[byZ[p]]] < s; p++) compLoss[nodeOf[find(basin[byZ[p]])]] += lossC[byZ[p]]; };
    for (const e of edges) {
        addUnder(e.s);
        const ra = find(basin[e.i]), rb = find(basin[e.j]);
        if (ra === rb) continue;
        const na = nodeOf[ra], nc = nodeOf[rb], k = T1++;
        capLoss[na] = compLoss[na]; capLoss[nc] = compLoss[nc]; cap[na] = cap[nc] = e.s;
        A[k] = na; C[k] = nc; P[na] = P[nc] = k; sadL[k] = e.s; sideA[k] = e.i; sideB[k] = e.j;
        compLoss[k] = compLoss[na] + compLoss[nc]; In[k] = In[na] + In[nc];
        uf[rb] = ra; nodeOf[ra] = k;
    }
    addUnder(Infinity);
    const root = nodeOf[find(0)];
    capLoss[root] = compLoss[root];
    // a node's leaf on either side of its saddle (where the water poured over it arrives)
    const leafA = k => basin[sideA[k]], leafC = k => basin[sideB[k]];
    // settle a node from its children: both full, one pool (full if it gets more than it loses at its brim); one full,
    // its surplus poured into the other (the pour walks up from the leaf it lands in); none, two closed sides
    const frames = [];
    const pour = (leaf, x, top) => {
        for (let m = leaf; ; m = P[m]) { In[m] += x; if (m === top) break; }
        frames.push({ m: leaf, top });
    };
    const evalNode = k => {
        if (k < B) { full[k] = In[k] > capLoss[k] ? 1 : 0; return true; }
        const a = A[k], c = C[k];
        if (full[a] && full[c]) { merged[k] = 1; full[k] = In[k] > capLoss[k] ? 1 : 0; return true; }
        if (full[a] || full[c]) {
            const src = full[a] ? a : c, dst = src === a ? c : a, want = In[src] - capLoss[src];
            if (want - poured[k] > 1e-12) {
                const x = want - poured[k];
                poured[k] = want;
                pour(src === a ? leafC(k) : leafA(k), x, dst);
                return false;
            }
            if (full[dst]) { merged[k] = 1; full[k] = In[k] > capLoss[k] ? 1 : 0; } else { merged[k] = 0; full[k] = 0; }
            return true;
        }
        merged[k] = 0; full[k] = 0;
        return true;
    };
    const run = () => {
        while (frames.length) {
            const f = frames[frames.length - 1], depth = frames.length;
            if (!evalNode(f.m)) continue;
            if (frames.length !== depth) continue;
            if (f.m === f.top) frames.pop(); else f.m = P[f.m];
        }
    };
    for (let k = 0; k < T1; k++) { frames.push({ m: k, top: k }); run(); }
    // the pools: from the root down, the first node that is one body of water (a leaf, or merged)
    const start = new Int32Array(B + 1);
    for (let i = 0; i < n; i++) start[basin[i] + 1]++;
    for (let b = 0; b < B; b++) start[b + 1] += start[b];
    const fill = start.slice(0, B), inBasin = new Int32Array(n);
    for (let i = 0; i < n; i++) inBasin[fill[basin[i]]++] = i;
    const inPool = new Int32Array(n).fill(-1), pools = [], stack = [root];
    while (stack.length) {
        const k = stack.pop();
        if (k >= B && !merged[k]) { stack.push(A[k], C[k]); continue; }
        const own = [], leaves = [k];
        while (leaves.length) {
            const m = leaves.pop();
            if (m < B) { for (let t = start[m]; t < start[m + 1]; t++) own.push(inBasin[t]); } else leaves.push(A[m], C[m]);
        }
        own.sort((a, b) => z[cells[a]] - z[cells[b]]);
        let lv = cap[k];
        if (!full[k]) {
            let cum = 0;
            lv = z[cells[own[0]]];
            for (let t = 0; t < own.length; t++) {
                const zt = z[cells[own[t]]], zn = t + 1 < own.length ? Math.min(cap[k], z[cells[own[t + 1]]]) : cap[k];
                if (cum + lossC[own[t]] >= In[k]) { lv = zt + (zn - zt) * Math.max(0, Math.min(1, (In[k] - cum) / Math.max(lossC[own[t]], 1e-12))); break; }
                cum += lossC[own[t]];
                lv = zn;
            }
        }
        const id = pools.length, pc = [];
        let a = 0, zMin = Infinity;
        for (const i of own) {
            if (!(z[cells[i]] < lv)) break;
            inPool[i] = id; pc.push(cells[i]); a += area(cells[i]); zMin = Math.min(zMin, z[cells[i]]);
        }
        // a full pool spills over its parent's saddle into its neighbour
        let spill = -1, lastWet = -1, outflow = 0;
        if (full[k] && P[k] >= 0) {
            const par = P[k], mine = A[par] === k ? sideA[par] : sideB[par], other = A[par] === k ? sideB[par] : sideA[par];
            spill = other; outflow = In[k] - capLoss[k];
            let w = mine;
            for (let guard = 0; w >= 0 && inPool[w] !== id && guard < n; guard++) w = raw[w];
            lastWet = w >= 0 && inPool[w] === id ? w : -1;
            if (lastWet < 0) spill = -1;
        }
        pools.push({ level: lv, cells: pc, area: a, maxDepth: pc.length ? lv - zMin : 0, spill, lastWet, inflow: In[k], outflow, closed: true });
    }
    // the flow past the pools: down the ground, a full pool's surplus from its spill on
    const q = Float64Array.from(arrive);
    for (const pl of pools) if (pl.spill >= 0) q[pl.spill] += pl.outflow;
    for (let t = n - 1; t >= 0; t--) {
        const i = byZ[t];
        if (inPool[i] >= 0) continue;
        const r = raw[i];
        if (r >= 0 && inPool[r] < 0) q[r] += q[i];
    }
    for (let i = 0; i < n; i++) { Q[cells[i]] = q[i]; rcv[cells[i]] = raw[i] >= 0 ? cells[raw[i]] : -1; }
    for (const pl of pools) { if (pl.spill >= 0) pl.spill = cells[pl.spill]; if (pl.lastWet >= 0) pl.lastWet = cells[pl.lastWet]; }
    return pools;
}
