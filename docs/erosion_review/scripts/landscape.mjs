import { MinHeap } from '/Users/okkokauhanen/work/sphere/spherecraft/core/world/hydrology/waterGraph.js';

export const MODEL_SPACING = 32;
export const TEACHER_VERSION = 1;
export const DEFAULT_AGE = 1.6;
export const MAX_AGE = 3.2;
export const MAX_STEP_MYR = 0.02;
export const MIN_LAKE_DEPTH = 1;
export const RIVER_AREA_KM2 = 0.3;

const DX = [1, 0, -1, 0, 1, -1, -1, 1];
const DY = [0, 1, 0, -1, 1, 1, -1, -1];
const DIST = [1, 1, 1, 1, Math.SQRT2, Math.SQRT2, Math.SQRT2, Math.SQRT2];

export function createGrid(size, spacing, seaLevel) {
    const count = size * size;
    const neighbors = new Int32Array(count * 8).fill(-1);
    const edge = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
        const x = i % size, y = Math.floor(i / size);
        edge[i] = Number(x === 0 || y === 0 || x === size - 1 || y === size - 1);
        for (let d = 0; d < 8; d++) {
            const nx = x + DX[d], ny = y + DY[d];
            if (nx >= 0 && nx < size && ny >= 0 && ny < size) neighbors[i * 8 + d] = ny * size + nx;
        }
    }
    return { size, count, spacing, seaLevel, neighbors, edge };
}

export function oceanMask(grid, height) {
    const { count, seaLevel, neighbors, edge } = grid;
    const ocean = new Uint8Array(count);
    const queue = new Int32Array(count);
    let end = 0;
    for (let i = 0; i < count; i++) {
        if (edge[i] && height[i] <= seaLevel) {
            ocean[i] = 1;
            queue[end++] = i;
        }
    }
    for (let cursor = 0; cursor < end; cursor++) {
        const start = queue[cursor] * 8;
        for (let d = 0; d < 8; d++) {
            const j = neighbors[start + d];
            if (j >= 0 && !ocean[j] && height[j] <= seaLevel) {
                ocean[j] = 1;
                queue[end++] = j;
            }
        }
    }
    return ocean;
}

export function rainfall(height, seaLevel) {
    return 0.7 + 0.55 * Math.min(1, Math.max(0, (height - seaLevel) / 2200));
}

// Priority-Flood preserves exact spill elevations. Pop rank breaks ties on
// flats, so the steepest descent tree remains acyclic even inside lakes.
export function drainage(grid, height, ocean = oceanMask(grid, height), multiple = false) {
    const { count, edge, neighbors, spacing, seaLevel } = grid;
    const visited = new Uint8Array(count);
    const fill = new Float32Array(height);
    const receiver = new Int32Array(count).fill(-1);
    const distance = new Float32Array(count);
    const order = new Int32Array(count);
    const rank = new Int32Array(count);
    const heap = new MinHeap(count);
    for (let i = 0; i < count; i++) {
        if (edge[i] || ocean[i]) {
            visited[i] = 1;
            heap.push(fill[i], i);
        }
    }
    for (let k = 0; heap.size; k++) {
        const i = heap.pop();
        order[k] = i;
        rank[i] = k;
        for (let d = 0; d < 8; d++) {
            const j = neighbors[i * 8 + d];
            if (j < 0 || visited[j]) continue;
            visited[j] = 1;
            fill[j] = Math.max(height[j], fill[i]);
            receiver[j] = i;
            distance[j] = DIST[d] * spacing;
            heap.push(fill[j], j);
        }
    }
    const discharge = new Float32Array(count);
    const weights = multiple ? new Float32Array(count * 8) : null;
    const distributed = multiple ? new Float32Array(count) : null;
    const cellArea = spacing * spacing / 1e6;
    for (let i = 0; i < count; i++) {
        if (!ocean[i]) discharge[i] = cellArea * rainfall(height[i], seaLevel);
        if (distributed) distributed[i] = discharge[i];
        if (receiver[i] < 0) continue;
        let best = 0, sum = 0, preferred = 0;
        for (let d = 0; d < 8; d++) {
            const j = neighbors[i * 8 + d];
            if (j < 0 || rank[j] >= rank[i]) continue;
            const slope = (fill[i] - fill[j]) / DIST[d];
            if (j === receiver[i]) preferred = d;
            if (weights && slope > 0) {
                const weight = slope * slope * slope;
                weights[i * 8 + d] = weight;
                sum += weight;
            }
            if (slope <= best) continue;
            best = slope;
            receiver[i] = j;
            distance[i] = DIST[d] * spacing;
        }
        if (weights) {
            if (sum === 0) weights[i * 8 + preferred] = 1;
            else for (let d = 0; d < 8; d++) weights[i * 8 + d] /= sum;
        }
    }
    for (let k = count - 1; k >= 0; k--) {
        const i = order[k], j = receiver[i];
        if (j < 0) continue;
        discharge[j] += discharge[i];
        if (weights) {
            for (let d = 0; d < 8; d++) {
                const w = weights[i * 8 + d];
                if (w > 0) distributed[neighbors[i * 8 + d]] += distributed[i] * w;
            }
        }
    }
    return { fill, receiver, distance, order, discharge, ocean, weights, distributed };
}

export function evolve(grid, initial, {
    age = DEFAULT_AGE, steps = Math.max(1, Math.ceil(age / MAX_STEP_MYR)), uplift = 0, onStep,
    initialFlow = drainage(grid, initial), resume, K = 290, D = 11000, DEP = 0.13,
} = {}) {
    const { count, edge, spacing, neighbors, seaLevel } = grid;
    const { ocean } = initialFlow;
    const height = new Float32Array(resume?.height ?? initial);
    const diffusion = new Float64Array(count);
    const sediment = new Float64Array(count);
    const flooded = new Uint8Array(count);
    const dt = age / steps;
    const diffusivity = Math.min(D * dt / (spacing * spacing), 0.20);
    let bedrockCut = resume?.bedrockCut ?? 0;
    let sedimentDeposited = resume?.sedimentDeposited ?? 0;
    let sedimentExported = resume?.sedimentExported ?? 0;
    for (let step = resume?.step ?? 0; step < steps && age > 0; step++) {
        // Rock uplift and hillslope transport. Symmetric edge flux conserves
        // material within the domain; fixed edges and ocean are base levels.
        for (let i = 0; i < count; i++) {
            if (!edge[i] && !ocean[i]) height[i] += uplift * dt;
        }
        diffusion.fill(0);
        for (let i = 0; i < count; i++) {
            for (let d = 0; d < 2; d++) {
                const j = neighbors[i * 8 + d];
                if (j < 0 || ocean[i] || ocean[j] || edge[i] || edge[j]) continue;
                const diff = height[i] - height[j];
                const mobility = Math.min(1, 0.35 + 0.65 * Math.abs(diff) / (0.7 * spacing));
                const flux = diffusivity * mobility * diff;
                diffusion[i] -= flux;
                diffusion[j] += flux;
            }
        }
        for (let i = 0; i < count; i++) height[i] += diffusion[i];

        // Reroute after hillslope changes. Implicit stream power (n=1) uses
        // the already-incised downstream bed and remains stable on steep cells.
        const flow = drainage(grid, height, ocean, true);
        for (let i = 0; i < count; i++) flooded[i] = Number(flow.fill[i] - height[i] > MIN_LAKE_DEPTH);
        sediment.fill(0);
        for (const i of flow.order) {
            if (flow.receiver[i] < 0 || flooded[i]) continue;
            let weightedDrop = 0, gradientWeight = 0;
            for (let d = 0; d < 8; d++) {
                const w = flow.weights[i * 8 + d] / (DIST[d] * spacing);
                if (w === 0) continue;
                const j = neighbors[i * 8 + d];
                const downstream = flooded[j] ? flow.fill[j] : height[j];
                if (height[i] <= downstream) continue;
                weightedDrop += w * (height[i] - downstream);
                gradientWeight += w;
            }
            const rock = 0.7 + 0.3 * Math.max(0, 1 - Math.max(0, initial[i] - seaLevel) / 3500);
            const power = K * rock * dt * Math.sqrt(flow.distributed[i]);
            const cut = weightedDrop * power / (1 + power * gradientWeight);
            height[i] -= cut;
            bedrockCut += cut;
            sediment[i] = cut;
        }

        // Move eroded material downstream. Low-gradient reaches can keep
        // part of their load. A lake consumes incoming sediment up to its
        // available accommodation before passing load through its spill.
        for (let k = count - 1; k >= 0; k--) {
            const i = flow.order[k], j = flow.receiver[i];
            const load = sediment[i];
            if (j < 0) {
                sedimentExported += load;
                continue;
            }
            const depth = flow.fill[i] - height[i];
            let slope = 0, bed = 0;
            for (let d = 0; d < 8; d++) {
                const w = flow.weights[i * 8 + d];
                if (w === 0) continue;
                const n = neighbors[i * 8 + d];
                slope += w * Math.max(0, height[i] - height[n]) / (DIST[d] * spacing);
                bed += w * height[n];
            }
            const capacity = 2000 * dt * flow.distributed[i] * slope;
            const deposit = flooded[i]
                ? Math.min(load * 0.7, depth * 0.25)
                : Math.min(Math.max(0, load - capacity) * DEP, Math.max(0, bed + spacing * 0.12 - height[i]));
            height[i] += deposit;
            sedimentDeposited += deposit;
            for (let d = 0; d < 8; d++) {
                const w = flow.weights[i * 8 + d];
                if (w > 0) sediment[neighbors[i * 8 + d]] += (load - deposit) * w;
            }
        }
        onStep?.(step + 1, steps, height, { bedrockCut, sedimentDeposited, sedimentExported });
    }
    const area = spacing * spacing;
    return {
        height, flow: age > 0 ? drainage(grid, height, ocean) : initialFlow,
        sediment: { erodedM3: bedrockCut * area, depositedM3: sedimentDeposited * area, exportedM3: sedimentExported * area },
    };
}

export function waterFeatures(grid, height, flow) {
    const { count, neighbors, spacing, seaLevel } = grid;
    const { fill, ocean, receiver, discharge } = flow;
    const lake = new Int32Array(count).fill(-1);
    const level = new Float32Array(count).fill(NaN);
    const queue = new Int32Array(count);
    const basins = [];
    for (let i = 0; i < count; i++) {
        if (ocean[i]) level[i] = seaLevel;
        if (ocean[i] || fill[i] - height[i] <= 0.05 || lake[i] >= 0) continue;
        const id = basins.length, spill = fill[i];
        let end = 0, maxDepth = 0, volume = 0, outlet = -1;
        lake[i] = id;
        queue[end++] = i;
        for (let k = 0; k < end; k++) {
            const j = queue[k], depth = spill - height[j];
            maxDepth = Math.max(maxDepth, depth);
            volume += depth;
            const r = receiver[j];
            if (r >= 0 && height[r] >= spill) outlet = r;
            for (let d = 0; d < 8; d++) {
                const n = neighbors[j * 8 + d];
                if (n < 0 || lake[n] >= 0 || ocean[n] || fill[n] !== spill || spill - height[n] <= 0.05) continue;
                lake[n] = id;
                queue[end++] = n;
            }
        }
        const visible = end >= 5 && maxDepth >= 2.5;
        for (let k = 0; k < end; k++) if (visible) level[queue[k]] = spill;
        basins.push({ level: spill, areaM2: end * spacing ** 2, volumeM3: volume * spacing ** 2, maxDepth, outlet, visible });
    }
    const river = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
        if (receiver[i] >= 0 && discharge[i] >= RIVER_AREA_KM2 && !Number.isFinite(level[i])) river[i] = 1;
    }
    return { basins: basins.filter(basin => basin.visible), level, river };
}
