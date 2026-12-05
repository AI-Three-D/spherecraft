import { createGrid, drainage, oceanMask } from '../neural_terrain_lab/landscape.js';

export const SOURCE_FLOATS = 13;
export const INPUT_FLOATS = 16;
export const NO_WATER = -1e9;
const smooth = (a, b, value) => {
    const t = Math.max(0, Math.min(1, (value - a) / (b - a)));
    return t * t * (3 - 2 * t);
};

const SOURCE = {
    raw: 0, height: 1, level: 2, containment: 3, lake: 4,
    humidity: 5, temperature: 6, province: 7, convergence: 8,
    basalt: 9, granite: 10, sedimentary: 11, ring: 12,
};

export function readSurface(samples, i, sea) {
    const at = i * SOURCE_FLOATS;
    const base = samples[at + SOURCE.height], lake = samples[at + SOURCE.lake];
    const level = samples[at + SOURCE.level], containment = samples[at + SOURCE.containment];
    const ocean = base <= sea;
    const shore = lake >= 0 ? (1 - smooth(1.02, 1.24, containment)) : 0;
    const wet = lake >= 0 && containment < 1 && base < level;
    return {
        height: samples[at + SOURCE.raw] * (1 - shore) + base * shore,
        base,
        level: wet ? level : ocean ? sea : NO_WATER,
        guard: wet || ocean ? 0 : 1 - shore,
        rain: 0.25 + 1.5 * smooth(0.23, 0.79, samples[at + SOURCE.humidity]),
    };
}

function coarseDirections(index, n, spacing, positions) {
    return positions ? [positions[index * 2], positions[index * 2 + 1]]
        : [index % n * spacing, Math.floor(index / n) * spacing];
}

// Paths retain their original graph nodes. The tangents smooth the direction
// change between raster cells, without allowing a curve to cross a divide.
function segmentPoints(a, b, ta, tb, t) {
    const t2 = t * t, t3 = t2 * t;
    return a.map((value, axis) => (2 * t3 - 3 * t2 + 1) * value + (t3 - 2 * t2 + t) * ta[axis]
        + (-2 * t3 + 3 * t2) * b[axis] + (t3 - t2) * tb[axis]);
}

function dischargeByRain(flow, rain) {
    const area = rain.slice(), largestIn = new Int32Array(rain.length).fill(-1);
    for (let k = flow.order.length - 1; k >= 0; k--) {
        const i = flow.order[k], j = flow.receiver[i];
        if (j < 0) continue;
        area[j] += area[i];
        if (largestIn[j] === -1 || area[i] > area[largestIn[j]]) largestIn[j] = i;
    }
    return { area, largestIn };
}

// Regional reference alternative. A long-profile update travels the ordered
// drainage graph, while the hillslope update obeys its own stable time step.
// Elevation and discharge supply valley context only. Fine ground is not a
// resampling of this solution.
function relaxParent(grid, source, rain, fixed, landUplift, rounds) {
    const { count, neighbors, spacing } = grid;
    let heights = source.slice();
    let update = source.slice();
    const ocean = oceanMask(grid, source);
    const years = 1_560_000 / rounds;
    const substeps = Math.max(1, Math.ceil(0.006 * years / (spacing * spacing * 0.22)));
    const creep = 0.006 * years / substeps / (spacing * spacing);
    for (let step = 0; step < rounds; step++) {
        for (let i = 0; i < count; i++) {
            heights[i] += fixed[i] ? 0 : landUplift[i] * years;
        }
        for (let j = 0; j < substeps; j++) {
            for (let i = 0; i < count; i++) {
                update[i] = heights[i];
                if (fixed[i]) continue;
                for (let d = 0; d < 4; d++) update[i] += (heights[neighbors[i * 8 + d]] - heights[i]) * creep;
            }
            [heights, update] = [update, heights];
        }
        const flow = drainage(grid, heights, ocean);
        const { area } = dischargeByRain(flow, rain);
        for (const i of flow.order) {
            const j = flow.receiver[i];
            if (j < 0 || fixed[i]) continue;
            const fall = Math.max(0, heights[i] - heights[j]);
            const force = 0.00000074 * years * Math.sqrt(area[i] * 1e6) / flow.distance[i];
            heights[i] -= fall * force / (1 + force);
        }
    }
    return heights;
}

function hash(k) {
    let x = Math.imul(k ^ (k >>> 16), 0x7feb352d);
    x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
    return ((x ^ (x >>> 16)) >>> 0) / 0x100000000;
}

function aimAtLowerCell(flow, grid, positions) {
    const { neighbors, count } = grid;
    const order = new Uint32Array(count);
    flow.order.forEach((cell, i) => { order[cell] = i; });
    for (let i = 0; i < count; i++) {
        const q = flow.receiver[i];
        if (q < 0) continue;
        const distance = j => Math.hypot(positions[i * 2] - positions[j * 2], positions[i * 2 + 1] - positions[j * 2 + 1]);
        let best = 0;
        flow.distance[i] = distance(q);
        for (let d = 0; d < 8; d++) {
            const j = neighbors[i * 8 + d];
            if (j < 0 || order[j] >= order[i]) continue;
            const length = distance(j);
            const slope = (flow.fill[i] - flow.fill[j]) / length;
            if (slope <= best) continue;
            best = slope;
            flow.receiver[i] = j;
            flow.distance[i] = length;
        }
    }
}

export function prepareCatchments({ samples, size, spacing, seaLevel }, stride = 2,
    { rounds = 0, fitBanks = false, irregular = false } = {}) {
    if ((size - 1) % stride) throw new Error('Catchment stride must divide the source grid.');
    const n = (size - 1) / stride + 1, dx = spacing * stride;
    const grid = createGrid(n, dx, seaLevel);
    const surface = new Float32Array(grid.count), rain = new Float32Array(grid.count);
    const bed = new Float32Array(grid.count), lake = new Float32Array(grid.count);
    const uplift = new Float32Array(grid.count), fixed = new Uint8Array(grid.count);
    let positions = irregular ? new Float32Array(grid.count * 2) : null;
    lake.fill(NO_WATER);
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            const i = y * n + x, k = (y * stride * size + x * stride);
            const ground = readSurface(samples, k, seaLevel);
            let z = ground.height;
            let px = x * dx, py = y * dx;
            if (irregular && !grid.edge[i] && ground.guard > 0.99 && ground.level <= NO_WATER) {
                const ox = (hash(i * 3 + 193) - 0.5) * 0.78 * stride;
                const oy = (hash(i * 3 + 517) - 0.5) * 0.78 * stride;
                const sx = x * stride + ox, sy = y * stride + oy;
                const ix = Math.floor(sx), iy = Math.floor(sy), u = sx - ix, v = sy - iy;
                const corner = (iy * size + ix) * SOURCE_FLOATS;
                const row = size * SOURCE_FLOATS;
                z = (samples[corner] * (1 - u) + samples[corner + SOURCE_FLOATS] * u) * (1 - v) +
                    (samples[corner + row] * (1 - u) + samples[corner + row + SOURCE_FLOATS] * u) * v;
                z = Math.max(seaLevel + 0.02, z);
                px += ox * spacing;
                py += oy * spacing;
            }
            if (positions) { positions[i * 2] = px; positions[i * 2 + 1] = py; }
            bed[i] = z;
            surface[i] = ground.level > seaLevel ? ground.level : z;
            rain[i] = ground.rain * dx * dx / 1e6;
            const convergence = samples[k * SOURCE_FLOATS + SOURCE.convergence];
            uplift[i] = (0.000032 + 0.000145 * convergence) * smooth(100, 1600, ground.height - seaLevel);
            fixed[i] = Number(grid.edge[i] || ground.guard < 0.5);
            if (ground.level > seaLevel) lake[i] = ground.level;
        }
    }
    const ocean = oceanMask(grid, surface);
    const parent = rounds ? relaxParent(grid, surface, rain, fixed, uplift, rounds) : surface;
    const flow = drainage(grid, parent, ocean);
    if (positions) aimAtLowerCell(flow, grid, positions);
    const { area, largestIn } = dischargeByRain(flow, rain);
    if (rounds) {
        for (let i = 0; i < bed.length; i++) {
            if (fixed[i]) continue;
            // Retain the authored high country in the fine terrain. The
            // absolute parent lowering informs the bed and fades uphill.
            bed[i] += Math.max(-145, Math.min(15, parent[i] - surface[i])) * 0.6;
        }
    }
    if (positions) {
        // Fair the drawn spine over neighbours without shifting a confluence.
        // Routing still uses the irregular graph and its original elevation.
        const donors = new Uint8Array(grid.count);
        for (let i = 0; i < grid.count; i++) {
            const j = flow.receiver[i];
            if (j >= 0 && area[i] >= 0.20) donors[j]++;
        }
        for (let iteration = 0; iteration < 2; iteration++) {
            const smoothed = positions.slice();
            for (let i = 0; i < grid.count; i++) {
                const j = flow.receiver[i], k = largestIn[i];
                if (j < 0 || k < 0 || fixed[i] || donors[i] > 1 || area[i] < 0.20) continue;
                for (let axis = 0; axis < 2; axis++) {
                    smoothed[i * 2 + axis] = (positions[j * 2 + axis] + positions[k * 2 + axis] + 3 * positions[i * 2 + axis]) * 0.2;
                }
            }
            positions = smoothed;
        }
    }
    if (fitBanks) {
        // A reach may cross a coarse saddle with one side of the fine valley
        // lower than its bed. Fit the inherited bed below both banks where
        // possible, then impose a downstream grade along the graph.
        const authored = bed.slice();
        for (let i = 0; i < bed.length; i++) {
            const j = flow.receiver[i];
            if (j < 0 || fixed[i] || area[i] < 0.30 || flow.fill[i] - parent[i] > 18) continue;
            const x = i % n, y = Math.floor(i / n);
            const px = j % n - x, py = Math.floor(j / n) - y, r = 128 / (dx * Math.hypot(px, py));
            const left = interpolated(authored, n, x - py * r, y + px * r);
            const right = interpolated(authored, n, x + py * r, y - px * r);
            const lower = Math.min(left, right) - 3;
            const incision = Math.max(0, bed[i] - lower);
            bed[i] -= Math.min(66 * smooth(0.25, 1.75, area[i]), incision * 0.72);
        }
        for (let k = flow.order.length - 1; k >= 0; k--) {
            const i = flow.order[k], j = flow.receiver[i];
            if (area[i] < 0.30 || j < 0 || fixed[j]) continue;
            const required = bed[i] - 0.001 * flow.distance[i];
            bed[j] = Math.min(bed[j], Math.max(authored[j] - 80, required));
        }
        for (const i of flow.order) {
            const j = flow.receiver[i];
            if (area[i] < 0.30 || j < 0 || fixed[i]) continue;
            if (ocean[j]) bed[i] = Math.max(bed[i], seaLevel + 0.02);
            else if (lake[j] > seaLevel) bed[i] = Math.max(bed[i], lake[j] + 0.02);
            else bed[i] = Math.max(bed[i], bed[j] + 0.001 * flow.distance[i]);
            bed[i] = Math.min(bed[i], authored[i]);
        }
    }
    const result = { n, dx, area, bed, fill: flow.fill, paths: [], offsetM: (size - 1) * spacing * 0.5, seaLevel };
    for (let i = 0; i < grid.count; i++) {
        const j = flow.receiver[i];
        if (j < 0 || area[i] < 0.20 || ocean[i] || lake[i] > seaLevel) continue;
        // Deep sinks are traversed on the spill surface by the routing
        // graph. A separate local cut must justify a channel through them.
        if (flow.fill[i] - parent[i] > 16) continue;
        const a = coarseDirections(i, n, dx, positions), b = coarseDirections(j, n, dx, positions);
        const next = flow.receiver[j];
        const donor = largestIn[i];
        const p = donor < 0 ? a : coarseDirections(donor, n, dx, positions);
        const q = next < 0 ? b : coarseDirections(next, n, dx, positions);
        const tangentA = a.map((_, k) => (b[k] - p[k]) * (donor < 0 ? 0.6 : 0.33));
        const tangentB = a.map((_, k) => (q[k] - a[k]) * (next < 0 ? 0.6 : 0.33));
        let prev = a;
        const end = lake[j] > seaLevel ? lake[j] : bed[j];
        const grade = Math.max(0, bed[i] - end) / flow.distance[i];
        // A drop in grade creates a place to spread transported sediment.
        const upLength = donor < 0 ? dx : flow.distance[donor];
        const upstreamGrade = donor < 0 ? grade : Math.max(0, bed[donor] - bed[i]) / upLength;
        const fan = smooth(0.018, 0.18, upstreamGrade - grade);
        const lakeEntry = lake[j] > seaLevel;
        for (let s = 1; s <= 3; s++) {
            const b2 = segmentPoints(a, b, tangentA, tangentB, s / 3);
            result.paths.push({
                ax: prev[0], ay: prev[1], bx: b2[0], by: b2[1], q: area[i],
                startBed: bed[i] + (end - bed[i]) * ((s - 1) / 3), endBed: bed[i] + (end - bed[i]) * (s / 3),
                slope: grade, fan: lakeEntry ? Math.max(fan, 0.8) : fan,
            });
            prev = b2;
        }
    }
    return result;
}

// Refine the two interior stations of a coarse edge on real fine terrain.
// Confluences and edge endpoints remain inherited, and a small cross-section
// search gives the local bed room to avoid spurs between the coarse samples.
export function refineStations(coarse, fine) {
    const { samples, size, spacing } = fine;
    const origin = coarse.offsetM - (size - 1) * spacing * 0.5;
    const paths = coarse.paths.map(path => ({ ...path }));
    let moved = 0, maxOffset = 0;
    const value = (x, y) => {
        const sx = (x - origin) / spacing, sy = (y - origin) / spacing;
        const i = Math.floor(sx), j = Math.floor(sy), u = sx - i, v = sy - j;
        const at = (j * size + i) * SOURCE_FLOATS;
        const next = size * SOURCE_FLOATS;
        return (samples[at] * (1 - u) + samples[at + SOURCE_FLOATS] * u) * (1 - v) +
            (samples[at + next] * (1 - u) + samples[at + next + SOURCE_FLOATS] * u) * v;
    };
    for (let i = 0; i < paths.length; i += 3) {
        const a = paths[i], b = paths[i + 1], c = paths[i + 2];
        const vx = c.bx - a.ax, vy = c.by - a.ay;
        const length = Math.hypot(vx, vy), nx = -vy / length, ny = vx / length;
        const radius = Math.min(0.32 * coarse.dx, length * 0.36);
        const range = radius + 2 * spacing;
        if (Math.min(a.bx, a.by, b.bx, b.by) < origin + range ||
            Math.max(a.bx, a.by, b.bx, b.by) > origin + (size - 1) * spacing - range) continue;
        const offsets = [-1, -0.66667, -0.33333, 0, 0.33333, 0.66667, 1].map(t => radius * t);
        const first = offsets.map(d => value(a.bx + d * nx, a.by + d * ny));
        const second = offsets.map(d => value(b.bx + d * nx, b.by + d * ny));
        let found = Infinity, detour = [0, 0];
        for (const [u, x] of offsets.entries()) {
            for (const [v, y] of offsets.entries()) {
                const turn = x * x + y * y + (x - y) ** 2 * 1.7;
                const climb = Math.max(0, second[v] - first[u]);
                const score = first[u] + second[v] + 0.016 * turn + 0.9 * climb;
                if (score < found) { found = score; detour = [x, y]; }
            }
        }
        const [x, y] = detour;
        a.bx += nx * x; a.by += ny * x;
        b.ax = a.bx; b.ay = a.by;
        b.bx += nx * y; b.by += ny * y;
        c.ax = b.bx; c.ay = b.by;
        moved += Number(x !== 0) + Number(y !== 0);
        maxOffset = Math.max(maxOffset, Math.abs(x), Math.abs(y));
    }
    return { ...coarse, paths, stations: { moved, maxOffset } };
}

function interpolated(array, n, x, y) {
    const ix = Math.max(0, Math.min(n - 2, Math.floor(x))), iy = Math.max(0, Math.min(n - 2, Math.floor(y)));
    const u = Math.max(0, Math.min(1, x - ix)), v = Math.max(0, Math.min(1, y - iy));
    const i = iy * n + ix;
    return (array[i] * (1 - u) + array[i + 1] * u) * (1 - v) + (array[i + n] * (1 - u) + array[i + n + 1] * u) * v;
}

function shorelineDistance(wet, size) {
    const distance = Float32Array.from(wet, value => value ? 0 : Infinity);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const i = y * size + x;
            if (x > 0) distance[i] = Math.min(distance[i], distance[i - 1] + 1);
            if (y === 0) continue;
            distance[i] = Math.min(distance[i], distance[i - size] + 1,
                x > 0 ? distance[i - size - 1] + Math.SQRT2 : Infinity,
                x < size - 1 ? distance[i - size + 1] + Math.SQRT2 : Infinity);
        }
    }
    for (let y = size - 1; y >= 0; y--) {
        for (let x = size - 1; x >= 0; x--) {
            const i = y * size + x;
            if (x < size - 1) distance[i] = Math.min(distance[i], distance[i + 1] + 1);
            if (y === size - 1) continue;
            distance[i] = Math.min(distance[i], distance[i + size] + 1,
                x > 0 ? distance[i + size - 1] + Math.SQRT2 : Infinity,
                x < size - 1 ? distance[i + size + 1] + Math.SQRT2 : Infinity);
        }
    }
    return distance;
}

// Rasterize the same world-space segments into any crop. The field of
// influence has a finite width. Crop origin never enters the scoring rule.
export function prepareInput({ samples, size, spacing, seaLevel }, coarse, { soft = true, project = true } = {}) {
    const start = performance.now();
    const values = new Float32Array(size ** 2 * INPUT_FLOATS);
    const wet = new Uint8Array(size ** 2);
    const style = new Uint8Array(size ** 2);
    const cost = new Float32Array(size ** 2).fill(Infinity);
    const accumulation = soft ? new Float32Array(size ** 2 * 5) : null;
    const metres = (size - 1) * spacing, originM = coarse.offsetM - metres * 0.5;
    const { paths, n, dx, area } = coarse;
    const lakes = new Uint8Array(size ** 2);
    for (let i = 0; i < lakes.length; i++) {
        const at = i * SOURCE_FLOATS;
        lakes[i] = Number(samples[at + SOURCE.lake] >= 0 && samples[at + SOURCE.containment] < 1 &&
            samples[at + SOURCE.height] < samples[at + SOURCE.level]);
    }
    const shore = shorelineDistance(lakes, size);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const i = y * size + x, at = i * SOURCE_FLOATS, out = i * INPUT_FLOATS;
            const ground = readSurface(samples, i, seaLevel);
            wet[i] = Number(ground.level > NO_WATER);
            // Blend by physical distance to the original wet footprint. The
            // shader's categorical lake-hit boundary can otherwise show a rim.
            const edit = wet[i] ? 0 : smooth(6, 126, shore[i] * spacing);
            const rawHeight = Math.max(Math.min(ground.base, seaLevel + 0.02), samples[at + SOURCE.raw]);
            const height = ground.base + (rawHeight - ground.base) * edit;
            const q = interpolated(area, n, (originM + x * spacing) / dx, (originM + y * spacing) / dx);
            const rock = 0.73 * samples[at + SOURCE.basalt] + 0.86 * samples[at + SOURCE.granite]
                + 0.34 * samples[at + SOURCE.sedimentary];
            values.set([
                height, ground.base, ground.level, edit,
                ground.rain, rock, samples[at + SOURCE.province], samples[at + SOURCE.convergence],
                Math.min(q, 30), 9999, ground.height, 0,
                0, samples[at + SOURCE.humidity], samples[at + SOURCE.temperature], 0,
            ], out);
        }
    }
    if (!project) return { values, size, spacing, style, originM, prepMs: performance.now() - start };
    for (const segment of paths) {
        const { ax, ay, bx, by, q, startBed, endBed, slope, fan } = segment;
        const x0 = ax - originM, y0 = ay - originM, sx = bx - ax, sy = by - ay;
        const r = Math.min(1350, 300 + 220 * Math.sqrt(q));
        const i0 = Math.max(0, Math.floor((Math.min(x0, x0 + sx) - r) / spacing));
        const i1 = Math.min(size - 1, Math.ceil((Math.max(x0, x0 + sx) + r) / spacing));
        const j0 = Math.max(0, Math.floor((Math.min(y0, y0 + sy) - r) / spacing));
        const j1 = Math.min(size - 1, Math.ceil((Math.max(y0, y0 + sy) + r) / spacing));
        const len2 = sx * sx + sy * sy;
        const length = Math.sqrt(len2);
        const influence = 1 + 0.30 * Math.log1p(q), sigma = 42 + 8 * Math.sqrt(q);
        for (let y = j0; y <= j1; y++) {
            for (let x = i0; x <= i1; x++) {
                const px = x * spacing - x0, py = y * spacing - y0;
                const t = Math.max(0, Math.min(1, (px * sx + py * sy) / len2));
                const dx = px - t * sx, dy = py - t * sy;
                const d2 = dx * dx + dy * dy;
                const i = y * size + x, out = i * INPUT_FLOATS;
                if (d2 > r * r || wet[i]) continue;
                if (soft) {
                    const w = (1 - smooth(0.0, 1, d2 / (r * r))) * length / (1 + (d2 / (sigma * sigma)) ** 2);
                    const j = i * 5;
                    accumulation[j] += w;
                    accumulation[j + 1] += w * (startBed + (endBed - startBed) * t);
                    accumulation[j + 2] += w * slope;
                    accumulation[j + 3] += w * q;
                    accumulation[j + 4] += w * fan;
                }
                const d = Math.sqrt(d2);
                const c = soft ? d : d / influence;
                if (c >= cost[i]) continue;
                cost[i] = c;
                values[out + 9] = d;
                values[out + 10] = startBed + (endBed - startBed) * t;
                values[out + 11] = slope;
                values[out + 12] = q;
                values[out + 15] = fan;
            }
        }
    }
    for (let i = 0; i < size ** 2; i++) {
        const at = i * INPUT_FLOATS;
        if (soft && accumulation[i * 5] > 0) {
            const j = i * 5, w = accumulation[j];
            values[at + 10] = accumulation[j + 1] / w;
            values[at + 11] = accumulation[j + 2] / w;
            values[at + 12] = accumulation[j + 3] / w;
            values[at + 15] = accumulation[j + 4] / w;
        }
        const q = values[at + 12], rock = values[at + 5], slope = values[at + 11];
        const dry = values[at + 13] < 0.40;
        if (wet[i]) style[i] = 5;
        else if (values[at + 9] > 350 || q < 0.20) style[i] = 0;
        else if (values[at + 15] > 0.38) style[i] = 4;
        else if (rock > 0.65 && slope > 0.085 && q > 0.45) style[i] = 2;
        else if (slope < 0.042 && q > 0.85) style[i] = dry ? 6 : 3;
        else style[i] = 1;
    }
    return { values, size, spacing, style, originM, prepMs: performance.now() - start };
}

export function cropInput(input, x, y, size) {
    if (x < 0 || y < 0 || x + size > input.size || y + size > input.size) throw new RangeError('Tile is outside the sampled region.');
    const values = new Float32Array(size ** 2 * INPUT_FLOATS);
    for (let row = 0; row < size; row++) {
        const start = ((y + row) * input.size + x) * INPUT_FLOATS;
        values.set(input.values.subarray(start, start + size * INPUT_FLOATS), row * size * INPUT_FLOATS);
    }
    return { values, size, spacing: input.spacing, originM: input.originM, x: (input.x ?? 0) + x, y: (input.y ?? 0) + y };
}
