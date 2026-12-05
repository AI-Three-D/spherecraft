import process from 'node:process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGrid, drainage, evolve, MAX_AGE, MAX_STEP_MYR, waterFeatures } from '../../neural_terrain_lab/landscape.js';
import { compareTerrain, riverCandidates } from '../../neural_terrain_lab/metrics.js';
import { createPredictor, FEATURE_COUNT, MODEL_VERSION, OUTPUT_METRES, setAge, terrainFeatures } from '../../neural_terrain_lab/model.js';
import { HALO_SIZE } from '../../neural_terrain_lab/sites.js';

const [directory, destination, epochArg = '16'] = process.argv.slice(2);
if (!directory || !destination) throw new Error('Provide the dataset directory and the output model path.');
const epochs = Number(epochArg);
if (!Number.isInteger(epochs) || epochs < 1) throw new Error('Epochs must be a positive integer.');

const meta = JSON.parse(await readFile(join(directory, 'metadata.json')));
const grid = createGrid(meta.size, meta.spacing, meta.seaLevel);
const ages = [0.4, 0.8, 1.6, 3.2];
const checkpoint = new Map(ages.map(age => [Math.round(age / MAX_STEP_MYR), age]));
const trainSamples = 1900;
const recordSize = FEATURE_COUNT + 2;
const target = new Float32Array(meta.regions.train.length * ages.length * trainSamples * recordSize);
let writeAt = 0, state = 2833191;
const random = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
};
const readHeight = async name => {
    const bytes = await readFile(join(directory, `${name}.f32`));
    if (bytes.length !== grid.count * 4) throw new Error(`Wrong grid size in ${name}`);
    return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
};

for (const [i] of meta.regions.train.entries()) {
    const proto = await readHeight(`train-${i}`);
    const initialFlow = drainage(grid, proto, undefined, true);
    const features = terrainFeatures(grid, proto, initialFlow);
    const candidates = [];
    const channels = [];
    for (let p = 0; p < grid.count; p++) {
        if (!features[p * FEATURE_COUNT + 19]) continue;
        candidates.push(p);
        if (initialFlow.discharge[p] > 0.15) channels.push(p);
    }
    if (!candidates.length) continue;
    evolve(grid, proto, {
        age: MAX_AGE, initialFlow,
        onStep(step, _, height) {
            const age = checkpoint.get(step);
            if (!age) return;
            const water = waterFeatures(grid, height, drainage(grid, height, initialFlow.ocean));
            for (let s = 0; s < trainSamples; s++) {
                const pool = channels.length && s % 6 === 0 ? channels : candidates;
                const p = pool[Math.floor(random() * pool.length)];
                const at = p * FEATURE_COUNT;
                target.set(features.subarray(at, at + FEATURE_COUNT), writeAt);
                target[writeAt] = age / MAX_AGE;
                target[writeAt + FEATURE_COUNT] = (height[p] - proto[p]) / OUTPUT_METRES;
                target[writeAt + FEATURE_COUNT + 1] = water.river[p];
                writeAt += recordSize;
            }
        },
    });
    console.log(`Teacher training region ${i + 1}/${meta.regions.train.length}`);
}

const sizes = [FEATURE_COUNT, 24, 16, 2];
const layers = sizes.slice(1).map((output, i) => {
    const input = sizes[i];
    const w = Float64Array.from({ length: output * input }, () => (random() - 0.5) * Math.sqrt(12 / input));
    const zeros = n => new Float64Array(n);
    return { input, output, w, b: zeros(output), dw: zeros(w.length), db: zeros(output),
        mw: zeros(w.length), vw: zeros(w.length), mb: zeros(output), vb: zeros(output), a: zeros(output), g: zeros(output) };
});

const sampleCount = writeAt / recordSize;
const order = Int32Array.from({ length: sampleCount }, (_, i) => i * recordSize);
const batchSize = 128;
let moment1 = 1, moment2 = 1;
function update(param, grad, m, v, lr, divisor) {
    for (let i = 0; i < param.length; i++) {
        const g = grad[i] / divisor;
        m[i] = 0.9 * m[i] + 0.1 * g;
        v[i] = 0.999 * v[i] + 0.001 * g * g;
        param[i] -= lr * (m[i] / (1 - moment1)) / (Math.sqrt(v[i] / (1 - moment2)) + 1e-8);
        grad[i] = 0;
    }
}

for (let e = 0; e < epochs; e++) {
    const start = performance.now();
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
    }
    let squaredError = 0;
    const lr = 0.0022 * (0.22 + 0.78 * (1 - e / epochs) ** 1.3);
    for (let batch = 0; batch < sampleCount; batch += batchSize) {
        const end = Math.min(batch + batchSize, sampleCount);
        for (let s = batch; s < end; s++) {
            const startAt = order[s], age = target[startAt], observed = target[startAt + FEATURE_COUNT];
            let input = target, at = startAt;
            for (let k = 0; k < layers.length; k++) {
                const layer = layers[k];
                for (let j = 0; j < layer.output; j++) {
                    let activation = layer.b[j];
                    for (let i = 0; i < layer.input; i++) activation += layer.w[j * layer.input + i] * input[at + i];
                    layer.a[j] = k < 2 ? Math.max(activation, activation * 0.08) : activation;
                }
                input = layer.a;
                at = 0;
            }
            const error = layers[2].a[0] * age - observed;
            squaredError += error ** 2;
            layers[2].g[0] = Math.max(-0.6, Math.min(0.6, error)) * age * (1 + Math.min(1, Math.abs(observed)));
            const label = target[startAt + FEATURE_COUNT + 1];
            const chance = 1 / (1 + Math.exp(-layers[2].a[1]));
            layers[2].g[1] = (chance - label) * (label ? 0.18 : 0.025);
            for (let k = layers.length - 1; k >= 0; k--) {
                const layer = layers[k], previous = layers[k - 1];
                const input = previous?.a ?? target;
                const offset = previous ? 0 : startAt;
                previous?.g.fill(0);
                for (let j = 0; j < layer.output; j++) {
                    const g = layer.g[j] * (k < 2 && layer.a[j] < 0 ? 0.08 : 1);
                    layer.db[j] += g;
                    for (let i = 0; i < layer.input; i++) {
                        const w = j * layer.input + i;
                        layer.dw[w] += g * input[offset + i];
                        if (previous) previous.g[i] += layer.w[w] * g;
                    }
                }
            }
        }
        moment1 *= 0.9;
        moment2 *= 0.999;
        for (const layer of layers) {
            update(layer.w, layer.dw, layer.mw, layer.vw, lr, end - batch);
            update(layer.b, layer.db, layer.mb, layer.vb, lr, end - batch);
        }
    }
    console.log(`Epoch ${e + 1}/${epochs}  training RMSE ${(OUTPUT_METRES * Math.sqrt(squaredError / sampleCount)).toFixed(2)} m  ${((performance.now() - start) / 1000).toFixed(1)} s`);
}

const round = values => Array.from(values, value => +value.toPrecision(8));
const model = {
    version: MODEL_VERSION, sizes, weights: layers.map(layer => round(layer.w)), biases: layers.map(layer => round(layer.b)),
    training: { ages, epochs, samples: sampleCount, sites: meta.regions.train.length },
};
const predict = createPredictor(model);
const rows = [];
for (const [i, site] of meta.regions.holdout.entries()) {
    const proto = await readHeight(`holdout-${i}`);
    const initialFlow = drainage(grid, proto, undefined, true);
    const baseline = await readHeight(`holdout-${i}-runevision`);
    const features = terrainFeatures(grid, proto, initialFlow);
    const teacher = evolve(grid, proto, { initialFlow });
    const water = waterFeatures(grid, teacher.height, teacher.flow);
    setAge(features, 1.6);
    const output = new Float32Array(2);
    const riverScore = new Float32Array(proto.length);
    const student = Float32Array.from(proto, (h, cell) => {
        predict(features, cell * FEATURE_COUNT, output, 0);
        riverScore[cell] = output[1];
        return h + output[0];
    });
    const score = height => compareTerrain(grid, HALO_SIZE, teacher.height, height,
        water, waterFeatures(grid, height, drainage(grid, height)));
    rows.push({ ...site, proto: score(proto), runev: score(baseline), student: score(student),
        guide: riverCandidates(grid, HALO_SIZE, initialFlow.discharge, riverScore, water.river).scores });
}
model.validation = rows;
await writeFile(destination, JSON.stringify(model) + '\n');
console.table(rows.map(row => ({ region: row.lat, protoMAE: row.proto.mae, runevMAE: row.runev.mae, studentMAE: row.student.mae,
    runevRiver: row.runev.riverF1, studentRiver: row.student.riverF1, runevLake: row.runev.lakeIoU, studentLake: row.student.lakeIoU })));
