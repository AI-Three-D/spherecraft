import { compile, runGrid, upload } from './gpu.js';
import { MAX_AGE, RIVER_AREA_KM2, rainfall } from './landscape.js';

export const FEATURE_COUNT = 20;
export const OUTPUT_METRES = 100;
export const MODEL_VERSION = 3;

const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
const OPPOSITE_NEIGHBOR = [2, 3, 0, 1, 6, 7, 4, 5];

// The only non-local input is a single drainage solve on the proto surface.
// Descriptors use metres and the same fixed raster spacing at train and test.
export function terrainFeatures(grid, height, flow) {
    const { size, count, spacing, seaLevel, edge, neighbors } = grid;
    const { receiver, distributed, weights, fill, ocean, order } = flow;
    const channelBed = new Float32Array(count);
    const channelDistance = new Float32Array(count);
    const grade = new Float32Array(count);
    for (const i of order) {
        const q = distributed[i];
        const stop = receiver[i] < 0 ? 1 : q / (q + RIVER_AREA_KM2);
        let bed = 0, distance = 0, slope = 0;
        for (let d = 0; d < 8; d++) {
            const w = weights[i * 8 + d];
            if (w <= 0) continue;
            const j = neighbors[i * 8 + d];
            const length = spacing * (d < 4 ? 1 : Math.SQRT2);
            bed += w * channelBed[j];
            distance += w * (channelDistance[j] + length);
            slope += w * (height[i] - height[j]) / length;
        }
        channelBed[i] = stop * height[i] + (1 - stop) * bed;
        channelDistance[i] = (1 - stop) * distance;
        grade[i] = slope;
    }
    const features = new Float32Array(count * FEATURE_COUNT);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const i = y * size + x, at = i * FEATURE_COUNT;
            const h = height[i];
            const sample = (u, v) => height[clamp(y + v, 0, size - 1) * size + clamp(x + u, 0, size - 1)];
            features[at + 1] = clamp((h - seaLevel) / 1500, -1, 3);
            features[at + 2] = Math.log1p(distributed[i] * 90) * 0.2;
            features[at + 3] = clamp(grade[i], -1, 2);
            features[at + 4] = clamp((fill[i] - h) / 50, 0, 2);
            features[at + 5] = clamp((h - channelBed[i]) / 180, -1, 2);
            features[at + 6] = Math.log1p(channelDistance[i] / 50) * 0.35;
            features[at + 7] = rainfall(h, seaLevel);
            for (let k = 0; k < 3; k++) {
                const d = 1 << (k * 2);
                const n = sample(0, -d), s = sample(0, d), e = sample(d, 0), w = sample(-d, 0);
                const scale = spacing * d;
                features[at + 8 + k * 3] = clamp(Math.hypot(e - w, s - n) / (2 * scale), 0, 2);
                features[at + 9 + k * 3] = clamp(((n + s + e + w) * 0.25 - h) / scale, -2, 2);
                features[at + 10 + k * 3] = clamp((Math.max(n, s, e, w) - Math.min(n, s, e, w, h)) / (2 * scale), 0, 2);
            }
            let incoming = 0;
            for (let d = 0; d < 8; d++) {
                const j = neighbors[i * 8 + d];
                if (j >= 0) {
                    incoming = Math.max(incoming, distributed[j] * weights[j * 8 + OPPOSITE_NEIGHBOR[d]]);
                }
            }
            features[at + 17] = Math.log1p(incoming * 90) * 0.2;
            features[at + 18] = clamp(Math.min(x, y, size - 1 - x, size - 1 - y) / 24, 0, 1);
            features[at + 19] = Number(!edge[i] && !ocean[i]);
        }
    }
    return features;
}

export function setAge(features, age) {
    for (let i = 0; i < features.length; i += FEATURE_COUNT) features[i] = age / MAX_AGE;
}

export function createPredictor(model) {
    if (model.version !== MODEL_VERSION || model.sizes.length !== 4 || model.sizes[0] !== FEATURE_COUNT
        || model.sizes[3] !== 2 || model.weights.length !== 3 || model.biases.length !== 3
        || model.sizes.some(n => !Number.isInteger(n) || n < 1 || n > 64)
        || model.weights.some((w, i) => w.length !== model.sizes[i] * model.sizes[i + 1] || !w.every(Number.isFinite))
        || model.biases.some((b, i) => b.length !== model.sizes[i + 1] || !b.every(Number.isFinite))) {
        throw new Error('The weights do not match this terrain model.');
    }
    const { sizes, weights, biases } = model;
    const hidden = sizes.slice(1).map(n => new Float32Array(n));
    const predict = (features, offset, output, index) => {
        if (!features[offset + 19]) {
            output[index] = 0;
            output[index + 1] = -100;
            return;
        }
        let input = features, start = offset;
        for (let layer = 0; layer < 3; layer++) {
            const n = sizes[layer], output = hidden[layer];
            for (let j = 0; j < output.length; j++) {
                let value = biases[layer][j], w = j * n;
                for (let k = 0; k < n; k++) value += weights[layer][w + k] * input[start + k];
                output[j] = layer === 2 ? value : Math.max(value * 0.08, value);
            }
            input = output;
            start = 0;
        }
        output[index] = input[0] * OUTPUT_METRES * features[offset];
        output[index + 1] = input[1];
    };
    return predict;
}

const literal = value => Number(value).toExponential(7);

// As in cloud lighting, weights are shader constants. Dot products keep
// input gathering separate from the small per-height inference kernel.
export function studentShader(model) {
    createPredictor(model);
    const layers = [];
    for (let layer = 0; layer < 3; layer++) {
        const n = model.sizes[layer];
        for (let j = 0; j < model.sizes[layer + 1]; j++) {
            const terms = [];
            for (let k = 0; k < n; k += 4) {
                const width = Math.min(4, n - k);
                const inputs = Array.from({ length: width }, (_, t) => `l${layer}_${k + t}`);
                const coeffs = model.weights[layer].slice(j * n + k, j * n + k + width).map(literal);
                terms.push(width === 1 ? `${inputs[0]} * ${coeffs[0]}`
                    : `dot(vec${width}f(${inputs.join(', ')}), vec${width}f(${coeffs.join(', ')}))`);
            }
            const id = `l${layer + 1}_${j}`;
            layers.push(`let ${id}_pre = ${literal(model.biases[layer][j])} + ${terms.join(' + ')};`);
            layers.push(`let ${id} = ${layer === 2 ? `${id}_pre` : `max(${id}_pre, ${id}_pre * 0.08)`};`);
        }
    }
    return /* wgsl */ `
@group(0) @binding(0) var<storage, read> features: array<f32>;
@group(0) @binding(5) var<storage, read> proto: array<f32>;
@group(0) @binding(6) var<storage, read_write> output: array<vec2f>;
@compute @workgroup_size(64)
fn inferTerrain(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= arrayLength(&output)) { return; }
    let i = id.x * ${FEATURE_COUNT}u;
    if (features[i + 19u] == 0.0) { output[id.x] = vec2f(proto[id.x], -100.0); return; }
    ${Array.from({ length: FEATURE_COUNT }, (_, k) => `let l0_${k} = features[i + ${k}u];`).join('\n    ')}
    ${layers.join('\n    ')}
    output[id.x] = vec2f(proto[id.x] + l3_0 * ${literal(OUTPUT_METRES)} * l0_0, l3_1);
}
`;
}

export async function createStudent(device, model) {
    const pipeline = await compile(device, studentShader(model), 'inferTerrain', 'Neural erosion');
    return async (proto, features, repeats = 1) => {
        const heights = upload(device, proto, GPUBufferUsage.STORAGE);
        const descriptors = upload(device, features, GPUBufferUsage.STORAGE);
        try {
            const { heights: output, gpuMs } = await runGrid(device, pipeline, [
                { binding: 0, resource: { buffer: descriptors } }, { binding: 5, resource: { buffer: heights } },
            ], proto.length, repeats, 2);
            const predicted = new Float32Array(proto.length);
            const riverScore = new Float32Array(proto.length);
            for (let i = 0; i < proto.length; i++) {
                predicted[i] = output[i * 2];
                riverScore[i] = output[i * 2 + 1];
            }
            return { heights: predicted, riverScore, gpuMs };
        } finally {
            heights.destroy();
            descriptors.destroy();
        }
    };
}
