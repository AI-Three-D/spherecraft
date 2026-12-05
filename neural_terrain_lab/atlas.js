import { compile, runGrid, upload } from './gpu.js';

const STRIDE = 4;
const BLOCK = 8;

const anchorCode = /* wgsl */ `
struct Settings {
    dimensions: vec4u,
    vertical: vec4f,
    scales: array<vec4f, 2>,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> anchors: array<u32>;
@group(0) @binding(6) var<storage, read_write> heights: array<f32>;

fn anchor(point: vec2i) -> f32 {
    let last = vec2i(i32(settings.dimensions.y) - 1);
    let p = vec2u(clamp(point, vec2i(0), last));
    let i = p.y * settings.dimensions.y + p.x;
    return f32((anchors[i / 2u] >> ((i & 1u) * 16u)) & 65535u) * settings.vertical.y + settings.vertical.x;
}

fn cubic(a: f32, b: f32, c: f32, d: f32, t: f32) -> f32 {
    return b + 0.5 * t * (c - a + t * (2.0*a - 5.0*b + 4.0*c - d + t * (3.0*(b - c) + d - a)));
}
fn row(base: vec2i, t: f32) -> f32 {
    return cubic(anchor(base - vec2i(1,0)), anchor(base), anchor(base + vec2i(1,0)), anchor(base + vec2i(2,0)), t);
}
`;

const interpolator = /* wgsl */ `
@compute @workgroup_size(4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
    let size = settings.dimensions.x;
    if (id.x >= size || id.y >= size) { return; }
    let stride = settings.dimensions.w;
    let base = vec2i(id.xy / stride);
    let t = vec2f(id.xy % stride) / f32(stride);
    let h = cubic(row(base - vec2i(0,1),t.x), row(base,t.x),
        row(base + vec2i(0,1),t.x), row(base + vec2i(0,2),t.x), t.y);
    heights[id.y * size + id.x] = h + estimate(base, id.xy);
}
`;
const cubicCode = anchorCode + 'fn estimate(base: vec2i, p: vec2u) -> f32 { return 0.0; }\n' + interpolator;

function upsamplerCode(width) {
    return anchorCode + /* wgsl */ `
@group(0) @binding(3) var<storage, read> weights: array<f32>;
const WIDTH: u32 = ${width}u;
fn estimate(base: vec2i, p: vec2u) -> f32 {
    if (((p.x | p.y) & 1u) == 0u) { return 0.0; }
    let swap = (p.x & 1u) == 0u;
    let bothOdd = f32((p.x & p.y) & 1u);
    var features: array<f32, 16>;
    var low = 1e10;
    var high = -1e10;
    for (var i = 0u; i < 16u; i++) {
        let d = vec2i(i32(i % 4u) - 1, i32(i / 4u) - 1);
        let value = anchor(base + select(d, d.yx, swap));
        features[i] = value;
        low = min(value, low);
        high = max(value, high);
    }
    let scale = max(2.0, (high - low) * 0.10);
    let center = features[5];
    for (var i = 0u; i < 16u; i++) { features[i] = (features[i] - center) / scale; }
    var result = weights[WIDTH * 19u];
    for (var h = 0u; h < WIDTH; h++) {
        var activation = weights[WIDTH * 17u + h] + weights[h * 17u + 16u] * bothOdd;
        for (var k = 0u; k < 16u; k++) { activation += weights[h * 17u + k] * features[k]; }
        result += max(activation, 0.1 * activation) * weights[WIDTH * 18u + h];
    }
    return result * scale;
}
` + interpolator;
}

function decoderCode(rank, width) {
    const features = width || rank;
    const outputStart = width * (rank + 1);
    return anchorCode + /* wgsl */ `
@group(0) @binding(2) var<storage, read> codes: array<u32>;
@group(0) @binding(3) var<storage, read> weights: array<f32>;

const RANK: u32 = ${rank}u;
const FEATURES: u32 = ${features}u;
const OUTPUT_START: u32 = ${outputStart}u;
var<workgroup> latents: array<vec4f, RANK>;
${width ? 'var<workgroup> hidden: array<vec4f, FEATURES>;' : ''}
var<workgroup> neighborhood: array<f32, 16>;

fn coefficient(blocks: vec4u, lane: u32) -> vec4f {
    let bytes = blocks * RANK + vec4u(lane);
    let value = (vec4u(codes[bytes.x / 4u], codes[bytes.y / 4u], codes[bytes.z / 4u], codes[bytes.w / 4u])
        >> ((bytes & vec4u(3u)) * 8u)) & vec4u(255u);
    return vec4f(vec4i(value ^ vec4u(128u)) - vec4i(128)) * settings.scales[lane / 4u][lane % 4u];
}
fn baseRow(y: u32, x: f32) -> f32 {
    let i = y * 4u;
    return cubic(neighborhood[i], neighborhood[i + 1u], neighborhood[i + 2u], neighborhood[i + 3u], x);
}

@compute @workgroup_size(4, 4)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u,
    @builtin(local_invocation_index) lane: u32) {
    let side = settings.dimensions.z;
    let start = group.y * side + group.x;
    if (lane < RANK) {
        latents[lane] = coefficient(vec4u(start, start + 1u, start + side, start + side + 1u), lane);
    }
    neighborhood[lane] = anchor(vec2i(group.xy + local.xy) - vec2i(1));
    workgroupBarrier();
    ${width ? `
    for (var i = lane; i < FEATURES; i += 16u) {
        var h = vec4f(weights[FEATURES * RANK + i]);
        for (var j = 0u; j < RANK; j++) { h += latents[j] * weights[i * RANK + j]; }
        hidden[i] = max(h, h * 0.1);
    }
    workgroupBarrier();
    ` : ''}
    let p = group.xy * 4u + local.xy;
    if (any(p >= settings.dimensions.xx)) { return; }
    let t = vec2f(local.xy) * 0.25;
    let s = t * t * (3.0 - 2.0 * t);
    let rowIndex = local.y * 8u + local.x;
    let offsets = vec4u(rowIndex + 36u, rowIndex + 32u, rowIndex + 4u, rowIndex);
    let bias = OUTPUT_START + 64u * FEATURES;
    var detail = vec4f(weights[bias + offsets.x], weights[bias + offsets.y], weights[bias + offsets.z], weights[bias + offsets.w]);
    let index = vec4u(OUTPUT_START) + offsets * FEATURES;
    for (var i = 0u; i < FEATURES; i++) {
        let w = vec4f(weights[index.x + i], weights[index.y + i], weights[index.z + i], weights[index.w + i]);
        detail += w * ${width ? 'hidden[i]' : 'latents[i]'};
    }
    let base = cubic(baseRow(0u, t.x), baseRow(1u, t.x), baseRow(2u, t.x), baseRow(3u, t.x), t.y);
    let residual = mix(mix(detail.x, detail.y, s.x), mix(detail.z, detail.w, s.x), s.y);
    heights[p.y * settings.dimensions.x + p.x] = base + residual * settings.vertical.z;
}
`;
}

const padded = bytes => {
    const result = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
    result.set(bytes);
    return result;
};

function readBytes(text, length) {
    const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(text) : Uint8Array.from(atob(text), char => char.charCodeAt(0));
    if (bytes.length !== length) throw new Error('The region data has an unexpected size.');
    return bytes;
}

function modelWeights(model) {
    const { rank, width, hidden, hiddenBias, out, outBias } = model;
    if (!Number.isInteger(rank) || rank < 1 || rank > 8 || !Number.isInteger(width) || width < 0 || width > 32) {
        throw new Error('Unsupported terrain decoder dimensions.');
    }
    const weights = [...(hidden?.flat() ?? []), ...(hiddenBias ?? []), ...out.flat(), ...outBias];
    if (weights.length !== (rank + 1) * width + ((width || rank) + 1) * BLOCK ** 2 || !weights.every(Number.isFinite)) {
        throw new Error('The terrain decoder weights are incomplete.');
    }
    return Float32Array.from(weights);
}

export async function createAtlasDecoder(device, atlas, architecture = atlas.chosen) {
    const { size, unitMetres } = atlas;
    if (atlas.version !== 1 || !Number.isInteger(size) || size < 5 || (size - 1) % STRIDE !== 0 || !Number.isFinite(unitMetres)) {
        throw new Error('Invalid terrain atlas header.');
    }
    const groupCount = Math.ceil(size / STRIDE);
    const codeSide = groupCount + 1;
    const model = atlas.models[architecture];
    const weightData = modelWeights(model);
    const upsampler = atlas.upsampler;
    const upsampleData = upsampler && Float32Array.from([
        ...upsampler.weights.flat(), ...upsampler.biases, ...upsampler.out, upsampler.outBias,
    ]);
    if (upsampleData && (upsampleData.length !== upsampler.width * 19 + 1 || !upsampleData.every(Number.isFinite))) {
        throw new Error('Invalid terrain upsampler weights.');
    }
    const [learned, cubic, interpolate] = await Promise.all([
        compile(device, decoderCode(model.rank, model.width), 'main', `Terrain decoder ${architecture}`),
        compile(device, cubicCode, 'main', 'Bicubic terrain cache'),
        upsampler && compile(device, upsamplerCode(upsampler.width), 'main', 'Neural interpolation'),
    ]);
    const weights = upload(device, weightData, GPUBufferUsage.STORAGE);
    const upWeights = upsampleData && upload(device, upsampleData, GPUBufferUsage.STORAGE);
    return {
        destroy() {
            weights.destroy();
            upWeights?.destroy();
        },
        // Preparing a region uploads its compressed anchors and detail codes once.
        // encode() can be used directly with a caller-owned GPU output buffer.
        prepare(region, method = 'learned') {
            const inference = method === 'learned';
            const upsample = method === 'upsampled64';
            if (upsample && !interpolate) throw new Error('The atlas does not include an upsampler.');
            if (!inference && !upsample && method !== 'cubic64' && method !== 'cubic128') {
                throw new Error('Unknown terrain reconstruction method.');
            }
            const stride = method === 'cubic64' || upsample ? STRIDE / 2 : STRIDE;
            const data = stride === STRIDE ? region.low : region.high;
            const anchorSide = (size - 1) / stride + 1;
            const anchors = readBytes(data.data, anchorSide ** 2 * 2);
            const codes = inference ? readBytes(region.codes, codeSide ** 2 * model.rank) : null;
            if (codes && (region.scales.length !== model.rank || !region.scales.every(Number.isFinite))) {
                throw new Error('Invalid latent scales.');
            }
            const settings = new ArrayBuffer(64);
            new Uint32Array(settings, 0, 4).set([size, anchorSide, codeSide, stride]);
            new Float32Array(settings, 16).set([data.origin, data.step, unitMetres]);
            if (inference) new Float32Array(settings, 32).set(region.scales);
            const buffer = upload(device, new Uint8Array(settings), GPUBufferUsage.UNIFORM);
            const root = upload(device, padded(anchors), GPUBufferUsage.STORAGE);
            const detail = codes && upload(device, padded(codes), GPUBufferUsage.STORAGE);
            const entries = [
                { binding: 0, resource: { buffer } }, { binding: 1, resource: { buffer: root } },
            ];
            if (inference) entries.push({ binding: 2, resource: { buffer: detail } }, { binding: 3, resource: { buffer: weights } });
            if (upsample) entries.push({ binding: 3, resource: { buffer: upWeights } });
            const pipeline = inference ? learned : upsample ? interpolate : cubic;
            let previousOutput, bindGroup;
            return {
                bytes: anchors.byteLength + 8 + (codes?.byteLength ?? 0) + (inference ? model.rank * 4 : 0),
                encode(pass, output) {
                    if (previousOutput !== output) {
                        previousOutput = output;
                        bindGroup = device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [...entries, { binding: 6, resource: { buffer: output } }],
                        });
                    }
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, bindGroup);
                    pass.dispatchWorkgroups(groupCount, groupCount);
                },
                read(repeats = 1) {
                    return runGrid(device, pipeline, entries, size ** 2, repeats, 1, [groupCount, groupCount]);
                },
                destroy() {
                    buffer.destroy();
                    root.destroy();
                    detail?.destroy();
                },
            };
        },
    };
}
