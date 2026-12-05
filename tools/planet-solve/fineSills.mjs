// Distill in-cell paths and near-boundary saddles from a single fine domain.
// Only complete parent cells can constrain an edge.
import { readFile } from 'node:fs/promises';
import { dirToCell, MinHeap } from '../../core/world/hydrology/waterGraph.js';

const steps = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];

export async function fineSills(grid, seaLevel, sample) {
    const source = JSON.parse(await readFile(sample.replace(/\.f32$/, '.json'), 'utf8'));
    if (source.radius !== grid.radiusM || source.seaLevel !== seaLevel) throw new Error('The fine domain describes another planet.');
    const bytes = await readFile(sample);
    const n = source.size, pitch = source.spacing, half = (n - 1) / 2;
    if (bytes.length !== n * n * 13 * 4) throw new Error('Invalid fine sample length.');
    const origin = source.originSouthEastM ?? [0, 0];
    if (origin.length !== 2 || origin.some(value => !Number.isFinite(value))) {
        throw new Error('Invalid survey origin.');
    }
    const data = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    const [lat, lon] = [source.lat, source.lon].map(deg => deg * Math.PI / 180);
    const centre = [Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)];
    const east = [-Math.sin(lon), 0, Math.cos(lon)];
    const south = [Math.sin(lat) * Math.cos(lon), -Math.cos(lat), Math.sin(lat) * Math.sin(lon)];
    const indices = new Int32Array(n * n);
    const h = new Float32Array(n * n);
    const region = new Map();
    for (let y = 0, i = 0; y < n; y++) for (let x = 0; x < n; x++, i++) {
        const u = ((x - half) * pitch + origin[1]) / grid.radiusM;
        const v = ((y - half) * pitch + origin[0]) / grid.radiusM;
        const dir = centre.map((a, k) => a + u * east[k] + v * south[k]);
        const cell = dirToCell(dir, grid.N);
        indices[i] = cell;
        const at = i * 13;
        const [raw, drawn, lakeLevel, containment, lakeId] = data.subarray(at, at + 5);
        const rim = Math.max(0, Math.min(1, (containment - 1.02) / .22));
        const shore = lakeId < 0 ? 0 : 1 - rim * rim * (3 - 2 * rim);
        const wet = lakeId >= 0 && containment < 1 && drawn < lakeLevel;
        h[i] = drawn <= seaLevel ? seaLevel : wet ? lakeLevel : raw + (drawn - raw) * shore;
        let info = region.get(cell);
        if (!info) {
            info = { lowest: i, incomplete: false };
            region.set(cell, info);
        }
        info.incomplete ||= x === 0 || y === 0 || x === n - 1 || y === n - 1;
        if (h[i] < h[info.lowest]) info.lowest = i;
    }

    const reached = new Uint8Array(n * n);
    const spill = new Float32Array(n * n).fill(Infinity);
    const heap = new MinHeap(1024);
    for (const info of region.values()) if (!info.incomplete) {
        const i = info.lowest;
        spill[i] = h[i];
        heap.push(h[i], i);
    }
    const passes = new Map();
    while (heap.size) {
        const i = heap.pop();
        if (reached[i]) continue;
        reached[i] = 1;
        const c = indices[i], y = Math.floor(i / n), x = i % n;
        for (const [dy, dx] of steps) {
            const q = y + dy, p = x + dx;
            if (q < 0 || q >= n || p < 0 || p >= n) continue;
            const k = q * n + p, to = indices[k];
            if (c !== to) {
                if (!reached[k]) continue;
                const key = Math.min(c, to) * grid.n + Math.max(c, to);
                const height = Math.max(spill[i], spill[k]);
                if (height < (passes.get(key) ?? Infinity)) passes.set(key, height);
            } else if (!reached[k]) {
                const height = Math.max(spill[i], h[k]);
                if (height >= spill[k]) continue;
                spill[k] = height;
                heap.push(height, k);
            }
        }
    }

    const sill = new Map();
    const floor = new Map();
    const cells = [];
    let highestM = -Infinity;
    for (const [c, info] of region) {
        if (info.incomplete) continue;
        cells.push(c);
        floor.set(c, h[info.lowest]);
        for (let k = grid.start[c]; k < grid.start[c + 1]; k++) {
            const o = grid.nbr[k];
            const value = passes.get(Math.min(c, o) * grid.n + Math.max(c, o));
            if (value === undefined) continue;
            // Fine samples on both sides must drain to a single in-cell low
            // point before the compact edge can stand in for the whole path.
            sill.set(k, value);
            highestM = Math.max(highestM, value);
        }
    }
    if (!sill.size) throw new Error('The sample covers no complete neighbouring parent cells.');
    return { sill, floor, cells, source: { site: source.id, sampledPitchM: pitch, directedEdges: sill.size, highestM,
        ...(source.originSouthEastM ? { originSouthEastM: origin } : {}) } };
}

// The process-scale filter can fill a real lake by smoothing its bed uphill.
// Keep the paired height and saddle constraints consistent, with a gradual
// transition to the surrounding filtered terrain.
export function keepSillNeighborhood(height, raw, grid, cells, transitionM) {
    const distances = new Map();
    const heap = new MinHeap(cells.length);
    for (const cell of cells) {
        distances.set(cell, 0);
        heap.push(0, cell);
    }
    const settled = new Set();
    while (heap.size) {
        const cell = heap.pop();
        if (settled.has(cell)) continue;
        settled.add(cell);
        const distance = distances.get(cell);
        const w = 1 - distance / transitionM;
        const blend = w * w * (3 - 2 * w);
        height[cell] += blend * (raw[cell] - height[cell]);
        for (let k = grid.start[cell]; k < grid.start[cell + 1]; k++) {
            const to = grid.nbr[k], next = distance + grid.dist[k];
            if (next >= transitionM || next >= (distances.get(to) ?? Infinity)) continue;
            distances.set(to, next);
            heap.push(next, to);
        }
    }
    return settled.size;
}
