// Experimental bounded dry-land spillway cuts on an explicit cube-sphere water
// snapshot. No lake, ocean, river, or water level is generated. A priority
// flood supplies a minimum-spill route, then cuts dry ground only as much as a
// valid downhill path needs, never beyond the specified floor. This is a
// terrain proposal, not an approved planet authority or a lake-outlet solver.
import { makeNeighbors, MinHeap } from '../../core/world/hydrology/waterGraph.js';

export function breachAuthored({ N, height, waterKind, waterLevel, maxCutM, seaLevelM = null, stepM = .01, minDepressionM = 1 }) {
    if (!Number.isInteger(N) || N < 2 || !Number.isFinite(maxCutM) || maxCutM < 0 ||
        !Number.isFinite(stepM) || stepM <= 0 || !Number.isFinite(minDepressionM) || minDepressionM < 0 ||
        (seaLevelM !== null && !Number.isFinite(seaLevelM))) {
        throw new Error('Invalid breach settings');
    }
    const count = 6*N*N;
    for (const [name, a] of Object.entries({height, waterKind, waterLevel})) {
        if (!a || a.length !== count) throw new Error(`${name} must cover all cube faces`);
    }
    const surface = new Float64Array(count), floor = new Float64Array(count);
    const floodLevel = new Float64Array(count).fill(Infinity);
    const parent = new Int32Array(count).fill(-1), order = new Int32Array(count);
    const seen = new Uint8Array(count), heap = new MinHeap(1 << 16);
    const neighbors = makeNeighbors(N);
    let roots = 0, lowest = 0;
    for (let i = 0; i < count; i++) {
        const kind = waterKind[i], h = height[i];
        if (![0, 1, 2].includes(kind) || !Number.isFinite(h)) throw new Error('Invalid terrain or water kind');
        if (kind && (!Number.isFinite(waterLevel[i]) || h > waterLevel[i])) throw new Error('Invalid supplied water bed or stage');
        surface[i] = kind ? waterLevel[i] : h;
        if (h < height[lowest]) lowest = i;
        if (kind) {
            floodLevel[i] = surface[i]; seen[i] = 2; heap.push(surface[i], i); roots++;
        }
    }
    if (!roots) { floodLevel[lowest] = surface[lowest]; seen[lowest] = 2; heap.push(surface[lowest], lowest); }
    for (let i = 0; i < count; i++) {
        if (waterKind[i]) { floor[i] = height[i]; continue; }
        let minimum = height[i] - maxCutM;
        if (seaLevelM !== null) minimum = Math.max(minimum, Math.min(height[i], seaLevelM));
        const {list, count: length} = neighbors(i);
        for (let k = 0; k < length; k++) {
            const to = list[k];
            if (waterKind[to]) minimum = Math.max(minimum, Math.min(height[i], waterLevel[to] - .04));
        }
        floor[i] = minimum;
    }
    let popped = 0;
    while (heap.size) {
        const c = heap.pop();
        if (seen[c] === 1) continue;
        seen[c] = 1; order[popped++] = c;
        const {list, count: length} = neighbors(c);
        for (let k = 0; k < length; k++) {
            const o = list[k];
            if (seen[o]) continue;
            floodLevel[o] = Math.max(surface[o], floodLevel[c]);
            parent[o] = c; seen[o] = 2; heap.push(floodLevel[o], o);
        }
    }
    if (popped !== count) throw new Error('Cube graph is disconnected');
    const minimumRoute = new Float64Array(count), proposed = Float64Array.from(height);
    const reachesRoot = new Uint8Array(count), needed = new Uint8Array(count);
    let disconnected = 0;
    // Parents were removed from the queue before children. Compute the lowest
    // feasible downstream route; infeasible points become dry terminals.
    for (let i = 0; i < count; i++) {
        const c = order[i], to = parent[c];
        if (to < 0 || waterKind[c]) {
            minimumRoute[c] = surface[c];
            reachesRoot[c] = Number(Boolean(waterKind[c]) || (!roots && c === lowest));
            continue;
        }
        const required = Math.max(floor[c], minimumRoute[to] + stepM);
        if (required > height[c]) {
            parent[c] = -1;
            minimumRoute[c] = floor[c];
            disconnected++;
        } else { minimumRoute[c] = required; reachesRoot[c] = reachesRoot[to]; }
        if (reachesRoot[c] && floodLevel[c] - surface[c] > minDepressionM) needed[c] = 1;
    }
    // An unchanged, flat surface is not a depression. Restrict cuts to paths
    // from real low points that can connect to an existing terminal.
    for (let i = count-1; i >= 0; i--) {
        const c = order[i], to = parent[c];
        if (needed[c] && to >= 0) needed[to] = 1;
    }
    // From upstream to downstream, lower the fewest required receivers. The
    // previous pass proves this never crosses a floor or changes a wet bed.
    for (let i = count-1; i >= 0; i--) {
        const c = order[i], to = parent[c];
        if (!needed[c] || to < 0 || waterKind[to]) continue;
        proposed[to] = Math.max(minimumRoute[to], Math.min(proposed[to], proposed[c]-stepM));
    }
    let changed = 0, maximumCutM = 0;
    for (let i = 0; i < count; i++) {
        if (waterKind[i] && proposed[i] !== height[i]) throw new Error('Wet bed changed');
        if (proposed[i] < floor[i]-1e-9 || proposed[i] > height[i]) throw new Error('Breach exceeded its dry floor');
        const cut = height[i]-proposed[i];
        if (cut > 0) changed++;
        maximumCutM = Math.max(maximumCutM, cut);
    }
    return {height: proposed, floor, summary: {changedDrySamples: changed, maximumCutM,
        disconnectedDrySamples: disconnected, suppliedWetRoots: roots}};
}
