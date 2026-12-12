// tools/erosion-oracle/game/lakeGround.mjs
//
// The game draws the terrain as a smoothing spline of the atlas nodes (planetCutPreview.wgsl.js oracleHeight_d):
// a lake one or two cells wide came out above its own water, and the game drew no lake there (L1 v7: 10 of 57
// lakes, a fifth of the lake area). The nodes that touch a lake cell are lowered (never raised, never below the
// bed of the lake cells they touch; nodes of the land alone keep their height) until every lake cell's centre is
// drawn under its water by half its depth, 0.25 m at least (the atlas's step). The sea is left as it was: under a
// high coast its first cells are drawn as land (the coast up to half a cell out), and lowering them cut the cliff
// tops by tens of metres. taps(cell): the nodes and weights of the drawn value at its centre; floor[node]: how
// low it may go (Infinity: not at all).
//
// The rim (rim: land cells beside a lake, rimGoal(cell): the highest level of the lakes beside it): the spline of
// corner means draws a lake's rim under its level where the lake drains (its outlet cell is downstream of the spill,
// averaged with the lake bed), and lowering the lake's nodes took the rim further down: 13 of 49 outlets more than
// 1 m under their lake (v8-river), the game's lake then running on down the outlet valley as water at its level
// that nothing draws. Every rim cell's centre is held at its goal plus LAKE_RIM_M: its nodes come up (never more
// than LAKE_RIM_RAISE_M over that, nor more than LAKE_RIM_MAX_M over their own height: where the oracle's outlet
// falls away steeply a rim that high would be a dam), the lake's cells still going down.
//

// The land cells beside lake cells (not the sea's) and the highest lake level beside each.
export function lakeRim(wet, neighbours, isLake, isSea, levelOf) {
    const goal = new Map();
    for (const c of wet) for (const r of neighbours(c)) {
        if (isLake(r) || isSea(r)) continue;
        goal.set(r, Math.max(goal.get(r) ?? -Infinity, levelOf(c)));
    }
    return { cells: [...goal.keys()], goal: c => goal.get(c) };
}
export const LAKE_RIM_M = 0.3, LAKE_RIM_RAISE_M = 0.5, LAKE_RIM_MAX_M = 5;
export function lowerUnderWater(nodes, floor, cells, taps, target, rim = [], rimGoal = null) {
    const moved = new Map();   // node -> its height before
    const lower = (i, v) => { if (!moved.has(i)) moved.set(i, nodes[i]); nodes[i] = v; };
    // how high a rim cell's nodes may come
    const ceil = new Map();
    for (const c of rim) {
        const t = taps(c), g = rimGoal(c) + LAKE_RIM_M + LAKE_RIM_RAISE_M;
        for (let k = 0; k < t.length; k += 2) ceil.set(t[k], Math.max(ceil.get(t[k]) ?? nodes[t[k]], Math.min(g, nodes[t[k]] + LAKE_RIM_MAX_M)));
    }
    let raised = 0;
    for (let pass = 0; pass < 40; pass++) {
        let worst = 0;
        for (const c of rim) {
            const t = taps(c), goal = rimGoal(c) + LAKE_RIM_M;
            let v = 0, w2 = 0;
            for (let k = 0; k < t.length; k += 2) {
                v += nodes[t[k]] * t[k + 1];
                if (nodes[t[k]] < ceil.get(t[k])) w2 += t[k + 1] * t[k + 1];
            }
            const e = goal - v;
            if (!(e > 0.005) || !(w2 > 0)) continue;
            worst = Math.max(worst, e);
            raised++;
            for (let k = 0; k < t.length; k += 2) if (nodes[t[k]] < ceil.get(t[k])) {
                lower(t[k], Math.min(ceil.get(t[k]), nodes[t[k]] + e * t[k + 1] / w2));
            }
        }
        for (const c of cells) {
            const t = taps(c), goal = target(c);
            let v = 0, w2 = 0;
            for (let k = 0; k < t.length; k += 2) {
                v += nodes[t[k]] * t[k + 1];
                if (nodes[t[k]] > floor[t[k]]) w2 += t[k + 1] * t[k + 1];
            }
            const e = v - goal;
            if (!(e > 0.005) || !(w2 > 0)) continue;
            worst = Math.max(worst, e);
            for (let k = 0; k < t.length; k += 2) if (nodes[t[k]] > floor[t[k]]) {
                lower(t[k], Math.max(floor[t[k]], nodes[t[k]] - e * t[k + 1] / w2));
            }
        }
        if (worst < 0.01) break;
    }
    // rim cells still under their lake (where the rim and the lake's own cells could not both be met)
    let leaks = 0;
    for (const c of rim) {
        const t = taps(c);
        let v = 0;
        for (let k = 0; k < t.length; k += 2) v += nodes[t[k]] * t[k + 1];
        if (v < rimGoal(c)) leaks++;
    }
    // what is still above its water (narrow water among high nodes of the land)
    let above = 0;
    for (const c of cells) {
        const t = taps(c);
        let v = 0;
        for (let k = 0; k < t.length; k += 2) v += nodes[t[k]] * t[k + 1];
        if (v > target(c) + 0.25) above++;
    }
    let sum = 0, max = 0, over20 = 0, worstNode = -1, up = 0, upMax = 0;
    for (const [i, before] of moved) {
        const d = before - nodes[i];
        if (d < 0) { up++; upMax = Math.max(upMax, -d); continue; }
        sum += d;
        if (d > 20) over20++;
        if (d > max) { max = d; worstNode = i; }
    }
    return { nodes: moved.size, above, meanDropM: +(sum / Math.max(1, moved.size - up)).toFixed(2), maxDropM: +max.toFixed(1),
        over20, worstNode, rimCells: rim.length, rimRaised: up, rimRaiseMaxM: +upMax.toFixed(2), rimLeaks: leaks };
}

// Necks: where a lake narrows to a cell or two between high land, the land's nodes outweigh the few lowerUnderWater
// may lower, and the lake cell stays drawn over its water: the game drew the lake in two pieces with dry ground
// between, from the ground water that stops and starts again (v8-fit6: 6 lakes, lake 44 in 4 pieces, lake 40 in 2;
// checkWater.mjs lakes). The same where a window blends into the grid around it: there the drawn ground is partly
// the coarser grid's, which lowerUnderWater (one grid at a time) never touched (lake 44: half its weight from the
// lakes/L2 window). The water wins: a lake cell drawn less than NECK_WET_M under its level may take every node of
// the drawn value down (the land's, the other grid's), to its level less NECK_UNDER_M, no node under its level less
// NECK_FLOOR_M nor more than NECK_MAX_M under where it was: the lake comes out a node or so wider at the neck
// instead of broken (lake 44's one-cell chains between its basins: with NECK_MAX_M 10, 116 of 373 cells stayed
// 0-1 m over the water, the coarser window's nodes in the blend at the cap). taps(cell): the nodes and weights of
// the drawn value at its centre (through the windows' blend); levelOf(cell): its lake's level.
export const NECK_WET_M = 0.1, NECK_UNDER_M = 0.25, NECK_FLOOR_M = 1, NECK_MAX_M = 20;
export function lowerNecks(nodes, cells, taps, levelOf) {
    const drawnAt = c => { const t = taps(c); let v = 0; for (let k = 0; k < t.length; k += 2) v += nodes[t[k]] * t[k + 1]; return v; };
    const necks = cells.filter(c => drawnAt(c) > levelOf(c) - NECK_WET_M);
    const tapsOf = new Map(necks.map(c => [c, taps(c).slice()]));
    const floor = new Map(), before = new Map();
    for (const c of necks) {
        const t = tapsOf.get(c);
        for (let k = 0; k < t.length; k += 2) {
            const i = t[k], f = Math.min(nodes[i], Math.max(levelOf(c) - NECK_FLOOR_M, nodes[i] - NECK_MAX_M));
            floor.set(i, Math.max(floor.get(i) ?? -Infinity, f));
            before.set(i, nodes[i]);
        }
    }
    for (let pass = 0; pass < 60 && necks.length; pass++) {
        let worst = 0;
        for (const c of necks) {
            const t = tapsOf.get(c), goal = levelOf(c) - NECK_UNDER_M;
            let v = 0, w2 = 0;
            for (let k = 0; k < t.length; k += 2) {
                v += nodes[t[k]] * t[k + 1];
                if (nodes[t[k]] > floor.get(t[k])) w2 += t[k + 1] * t[k + 1];
            }
            const e = v - goal;
            if (!(e > 0.005) || !(w2 > 0)) continue;
            worst = Math.max(worst, e);
            for (let k = 0; k < t.length; k += 2) if (nodes[t[k]] > floor.get(t[k])) {
                nodes[t[k]] = Math.max(floor.get(t[k]), nodes[t[k]] - e * t[k + 1] / w2);
            }
        }
        if (worst < 0.01) break;
    }
    let lowered = 0, over10 = 0, dropMax = 0, sum = 0;
    for (const [i, h] of before) if (nodes[i] < h) {
        lowered++;
        sum += h - nodes[i];
        if (h - nodes[i] > 10) over10++;
        dropMax = Math.max(dropMax, h - nodes[i]);
    }
    return { cells: cells.length, necks: necks.length, stillDry: necks.filter(c => drawnAt(c) > levelOf(c) - NECK_WET_M).length,
        nodes: lowered, meanDropM: +(sum / Math.max(1, lowered)).toFixed(2), over10, maxDropM: +dropMax.toFixed(2) };
}
