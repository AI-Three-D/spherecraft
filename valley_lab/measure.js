import { cropInput, INPUT_FLOATS, NO_WATER } from './guide.js';
import { filterPlan } from './filters.js';

function blur1d(source, n, r, rows) {
    const dst = new Float64Array(source.length);
    for (let row = 0; row < n; row++) {
        const start = rows ? row * n : row, step = rows ? 1 : n;
        let sum = 0;
        for (let k = 0; k < r; k++) sum += source[start + k * step];
        for (let k = 0; k < n; k++) {
            if (k + r < n) sum += source[start + (k + r) * step];
            if (k - r > 0) sum -= source[start + (k - r - 1) * step];
            dst[start + k * step] = sum / (Math.min(n - 1, k + r) - Math.max(0, k - r) + 1);
        }
    }
    return dst;
}

function blur(source, n, r) {
    let result = source;
    for (let p = 0; p < 3; p++) result = blur1d(blur1d(result, n, r, true), n, r, false);
    return result;
}

function probe(height, n, x, y) {
    const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j, k = j * n + i;
    return (height[k] * (1 - u) + height[k + 1] * u) * (1 - v) +
        (height[k + n] * (1 - u) + height[k + n + 1] * u) * v;
}

function crossSections(study, height) {
    const { flow, size, spacing, halo, input } = study;
    const samples = [];
    let beside = 0, land = 0, alignment = 0, length = 0;
    for (const path of flow.paths) {
        if (path.q < 0.35) continue;
        const x = ((path.ax + path.bx) * 0.5 - input.originM) / spacing;
        const y = ((path.ay + path.by) * 0.5 - input.originM) / spacing;
        const margin = Math.max(halo, Math.ceil(176 / spacing) + 2);
        if (x < margin || y < margin || x >= size - margin || y >= size - margin) continue;
        const at = (Math.round(y) * size + Math.round(x)) * INPUT_FLOATS;
        if (input.values[at + 3] < 0.75) continue;
        const dx = path.bx - path.ax, dy = path.by - path.ay;
        const norm = Math.hypot(dx, dy);
        const angle = Math.atan2(dy, dx) / (Math.PI / 4);
        length += norm;
        if (Math.abs(angle - Math.round(angle)) <= 5 / 45) alignment += norm;
        const nx = -dy / norm, ny = dx / norm;
        const h = probe(height, size, x, y);
        const left = probe(height, size, x - nx * 160 / spacing, y - ny * 160 / spacing);
        const right = probe(height, size, x + nx * 160 / spacing, y + ny * 160 / spacing);
        samples.push(Math.min(left, right) - h);
        land++;
        if (Math.min(left, right) < h - 2) beside++;
    }
    samples.sort((a, b) => a - b);
    const quantile = p => samples.length ? samples[Math.floor((samples.length - 1) * p)] : null;
    return { depth: quantile(0.5), depth90: quantile(0.9), lowerSideShare: land ? beside / land : null,
        alignedLengthShare: length ? alignment / length : null, reachSamples: land };
}

export function shapeMetrics(study, heights) {
    const { size: n, halo, spacing, input, seaLevel } = study;
    const b1 = blur(heights, n, Math.round(32 / spacing));
    const b2 = blur(heights, n, Math.round(96 / spacing));
    const b3 = blur(heights, n, Math.round(256 / spacing));
    const accum = [0, 0, 0];
    let ring = 0, steep = 0, nland = 0, wet = 0, wetMax = 0, landUnderSea = 0;
    let cut = 0, fill = 0;
    for (let y = halo; y < n - halo; y++) {
        for (let x = halo; x < n - halo; x++) {
            const i = y * n + x, at = i * INPUT_FLOATS;
            const h = heights[i];
            const water = input.values[at + 2];
            if (water > NO_WATER) {
                wet++;
                wetMax = Math.max(wetMax, Math.abs(h - input.values[at + 1]));
                continue;
            }
            if (h < seaLevel) landUnderSea++;
            nland++;
            cut += Math.max(0, input.values[at] - h);
            fill += Math.max(0, h - input.values[at]);
            accum[0] += (h - b1[i]) ** 2;
            accum[1] += (b1[i] - b2[i]) ** 2;
            accum[2] += (b2[i] - b3[i]) ** 2;
            for (const step of [1, n]) {
                ring += ((heights[i - 2 * step] - 4 * heights[i - step] + 6 * h -
                    4 * heights[i + step] + heights[i + 2 * step]) / 16) ** 2;
            }
            const grade = Math.hypot(heights[i + 1] - heights[i - 1], heights[i + n] - heights[i - n]) / (2 * spacing);
            if (grade > 1) steep++;
        }
    }
    return { relief: accum.map(value => Math.sqrt(value / nland)), ringing: Math.sqrt(ring / (2 * nland)),
        steepShare: steep / nland, wetSamples: wet, wetMax, landUnderSea, meanCut: cut / nland, meanFill: fill / nland,
        ...crossSections(study, heights) };
}

export function compareHeights(a, b, n, halo) {
    let sum = 0, max = 0, count = 0;
    const error = [];
    for (let y = halo; y < n - halo; y++) {
        for (let x = halo; x < n - halo; x++) {
            const i = y * n + x, d = Math.abs(a[i] - b[i]);
            sum += d;
            max = Math.max(max, d);
            error.push(d);
            count++;
        }
    }
    error.sort((x, y) => x - y);
    return { mean: sum / count, max, p95: error[Math.floor(0.95 * (count - 1))], count };
}

// Benchmark precisely a 129-sample tile plus the stated dependency border.
// Both tiles share sample coordinates only in their mathematical overlap.
export async function checkOverlap(solve, input, cfg) {
    const core = 129;
    const halo = filterPlan({ ...cfg, spacing: input.spacing }).halo;
    const n = core + 2 * halo;
    const shift = 43;
    const x = Math.floor((input.size - n - shift) / 2), y = Math.floor((input.size - n) / 2);
    const a = cropInput(input, x, y, n), b = cropInput(input, x + shift, y - 29, n);
    const A = await solve(a, { ...cfg, repeats: 4 });
    const B = await solve(b, cfg);
    let max = 0, different = 0, sum = 0, count = 0;
    for (let py = halo; py < halo + core - 29; py++) {
        for (let px = halo + shift; px < halo + core; px++) {
            const d = Math.abs(A.heights[py * n + px] - B.heights[(py + 29) * n + px - shift]);
            max = Math.max(max, d);
            sum += d;
            different += Number(d !== 0);
            count++;
        }
    }
    return { max, different, mean: sum / count, count, halo, tileSize: n,
        gpuMs: A.gpuMs, passes: A.passes, wallMs: B.wallMs, uploadAndEncodeMs: B.uploadAndEncodeMs };
}
