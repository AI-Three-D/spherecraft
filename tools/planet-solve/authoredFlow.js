// Conservative snapshot drainage over explicitly supplied game water.
// All wet samples are terminals unless a separate authority supplies outlets.
// No lakes, ocean, rivers, water levels, or outlets are inferred here.
import { cellDir, makeNeighbors } from '../../core/world/hydrology/waterGraph.js';

export function routeAuthoredSnapshot({ N, radiusM, height, waterKind, waterLevel, runoff }) {
    if (!Number.isInteger(N) || N < 2 || !Number.isFinite(radiusM) || radiusM <= 0) throw new Error('Invalid cube grid');
    const nn = N*N, count = 6*nn;
    for (const [name, array] of Object.entries({ height, waterKind, waterLevel, runoff })) {
        if (!array || array.length !== count) throw new Error(`${name} must cover all cube faces`);
    }
    const direction = new Float64Array(count*3), surface = new Float64Array(count);
    const source = new Float64Array(count), faceAreas = new Float64Array(nn);
    let relativeArea = 0;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const x = 2*(i+.5)/N-1, y = 2*(j+.5)/N-1;
        const a = (1+x*x+y*y)**-1.5;
        faceAreas[j*N+i] = a; relativeArea += a;
    }
    const scale = 4*Math.PI*radiusM*radiusM/(6*relativeArea);
    let totalSource = 0;
    for (let id = 0; id < count; id++) {
        const kind = waterKind[id], z = height[id], rain = runoff[id];
        if (!Number.isFinite(z) || !Number.isFinite(rain) || rain < 0) throw new Error('Height and runoff must be finite; runoff cannot be negative');
        if (![0, 1, 2].includes(kind)) throw new Error('Unknown water kind');
        if (kind && (!Number.isFinite(waterLevel[id]) || z > waterLevel[id])) throw new Error('Wet beds require a valid stage at or above the bed');
        surface[id] = kind ? waterLevel[id] : z;
        const dir = cellDir(id, N);
        direction.set(dir, 3*id);
        // Open-water precipitation and evaporation belong to the lake water
        // balance; adding terrestrial runoff there would double-count it.
        source[id] = kind ? 0 : rain*faceAreas[id%nn]*scale;
        totalSource += source[id];
    }
    const receivers = new Int32Array(count).fill(-1);
    const indegree = new Uint8Array(count);
    const neighbors = makeNeighbors(N);
    for (let id = 0; id < count; id++) {
        if (waterKind[id]) continue;
        const { list, count: length } = neighbors(id);
        const x = direction[3*id], y = direction[3*id+1], z = direction[3*id+2];
        let best = -1, bestSlope = 0;
        for (let k = 0; k < length; k++) {
            const to = list[k], fall = surface[id]-surface[to];
            if (fall <= 0) continue;
            // Chord distance is stable at short spacing, and differs from arc
            // length only in higher-order terms at this resolution.
            const distance = radiusM*Math.hypot(x-direction[3*to], y-direction[3*to+1], z-direction[3*to+2]);
            const slope = fall/distance;
            if (slope > bestSlope || (slope === bestSlope && (best < 0 || to < best))) {
                bestSlope = slope; best = to;
            }
        }
        if (best >= 0) { receivers[id] = best; indegree[best]++; }
    }
    const queue = new Int32Array(count), discharge = source;
    let head = 0, tail = 0;
    for (let id = 0; id < count; id++) if (!indegree[id]) queue[tail++] = id;
    while (head < tail) {
        const id = queue[head++], to = receivers[id];
        if (to < 0) continue;
        discharge[to] += discharge[id];
        if (!Number.isFinite(discharge[to])) throw new Error('Discharge overflow');
        if (--indegree[to] === 0) queue[tail++] = to;
    }
    if (tail !== count) throw new Error('Drainage contains a cycle');
    let sinkDischarge = 0, drySinks = 0, lakeSinks = 0, oceanSinks = 0;
    for (let id = 0; id < count; id++) if (receivers[id] < 0) {
        sinkDischarge += discharge[id];
        if (waterKind[id] === 0) drySinks++;
        else if (waterKind[id] === 1) lakeSinks++;
        else oceanSinks++;
    }
    return { receivers, discharge, summary: { totalSourceM3PerYear: totalSource,
        sinkDischargeM3PerYear: sinkDischarge, drySinks, lakeSinks, oceanSinks } };
}
