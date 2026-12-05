// Experimental bounded cut-and-fill drainage proposal. Wet beds and stages
// are explicit and unchanged. A fixed upper and lower budget constrains each
// dry sample; shore-adjacent samples cannot be raised. No water is generated.
import { makeNeighbors, MinHeap } from '../../core/world/hydrology/waterGraph.js';

export function balanceAuthored({N, height, waterKind, waterLevel, maxCutM, maxFillM,
    seaLevelM = null, stepM = .01, minDepressionM = 1}) {
    if (!Number.isInteger(N) || N < 2 || !Number.isFinite(maxCutM) || maxCutM < 0 ||
        !Number.isFinite(maxFillM) || maxFillM < 0 || !Number.isFinite(stepM) || stepM <= 0 ||
        !Number.isFinite(minDepressionM) || minDepressionM < 0 || (seaLevelM !== null && !Number.isFinite(seaLevelM))) {
        throw new Error('Invalid cut-and-fill settings');
    }
    const count = 6*N*N;
    for (const [name, a] of Object.entries({height, waterKind, waterLevel})) {
        if (!a || a.length !== count) throw new Error(`${name} must cover all cube faces`);
    }
    const surface = new Float64Array(count), floor = new Float64Array(count), ceiling = new Float64Array(count);
    const floodLevel = new Float64Array(count).fill(Infinity);
    const parent = new Int32Array(count).fill(-1), order = new Int32Array(count);
    const seen = new Uint8Array(count), heap = new MinHeap(1 << 16), neighbors = makeNeighbors(N);
    let roots = 0, lowest = 0;
    for (let i = 0; i < count; i++) {
        const kind = waterKind[i], h = height[i];
        if (![0, 1, 2].includes(kind) || !Number.isFinite(h)) throw new Error('Invalid terrain or water kind');
        if (kind && (!Number.isFinite(waterLevel[i]) || h > waterLevel[i])) throw new Error('Invalid supplied water bed or stage');
        surface[i] = kind ? waterLevel[i] : h;
        if (h < height[lowest]) lowest = i;
        if (kind) {floodLevel[i] = surface[i]; seen[i] = 2; heap.push(surface[i], i); roots++;}
    }
    if (!roots) {floodLevel[lowest] = surface[lowest]; seen[lowest] = 2; heap.push(surface[lowest], lowest);}
    for (let i = 0; i < count; i++) {
        floor[i] = height[i] - (waterKind[i] ? 0 : maxCutM);
        ceiling[i] = height[i] + (waterKind[i] ? 0 : maxFillM);
        if (waterKind[i]) continue;
        if (seaLevelM !== null) floor[i] = Math.max(floor[i], Math.min(height[i], seaLevelM));
        const {list, count: length} = neighbors(i);
        for (let k = 0; k < length; k++) {
            const to = list[k];
            if (waterKind[to]) {
                ceiling[i] = height[i];
                floor[i] = Math.max(floor[i], Math.min(height[i], waterLevel[to] - .04));
            }
        }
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
    const minimum = new Float64Array(count), reachesRoot = new Uint8Array(count), needed = new Uint8Array(count);
    let disconnected = 0;
    for (let i = 0; i < count; i++) {
        const c = order[i], to = parent[c];
        if (to < 0 || waterKind[c]) {
            minimum[c] = surface[c];
            reachesRoot[c] = Number(Boolean(waterKind[c]) || (!roots && c === lowest));
            continue;
        }
        const required = Math.max(floor[c], minimum[to] + stepM);
        if (required > ceiling[c]) {parent[c] = -1; minimum[c] = floor[c]; disconnected++;}
        else {minimum[c] = required; reachesRoot[c] = reachesRoot[to];}
        if (reachesRoot[c] && floodLevel[c] - surface[c] > minDepressionM) needed[c] = 1;
    }
    for (let i = count-1; i >= 0; i--) {
        const c = order[i], to = parent[c];
        if (needed[c] && to >= 0) needed[to] = 1;
    }
    const proposed = Float64Array.from(height);
    for (let i = 0; i < count; i++) if (needed[i] && !waterKind[i]) proposed[i] = Math.max(height[i], minimum[i]);
    for (let i = count-1; i >= 0; i--) {
        const c = order[i], to = parent[c];
        if (!needed[c] || to < 0 || waterKind[to]) continue;
        proposed[to] = Math.max(minimum[to], Math.min(proposed[to], proposed[c]-stepM));
    }
    let cuts = 0, fills = 0, maximumCutM = 0, maximumFillM = 0;
    for (let i = 0; i < count; i++) {
        if (waterKind[i] && proposed[i] !== height[i]) throw new Error('Wet bed changed');
        if (proposed[i] < floor[i]-1e-9 || proposed[i] > ceiling[i]+1e-9) throw new Error('Cut or fill exceeded its bound');
        const d = proposed[i]-height[i];
        if (d < 0) cuts++; else if (d > 0) fills++;
        maximumCutM = Math.max(maximumCutM, -d); maximumFillM = Math.max(maximumFillM, d);
    }
    return {height: proposed, floor, ceiling, summary: {cutDrySamples: cuts, filledDrySamples: fills,
        maximumCutM, maximumFillM, disconnectedDrySamples: disconnected, suppliedWetRoots: roots}};
}
