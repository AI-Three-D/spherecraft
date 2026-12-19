// The CAE decoder (codec/nets.py Decoder) as WebGPU compute passes: one page of the stored level below L1 decoded from
// its latents (C channels at 1/8) and its conditioning (7 channels at full resolution, from the atlas) into res
// (metres), for a page cache the tile generator samples. Weights come from export_decoder.py (JSON: layers in order,
// each {name, cin, cout, w: [cout*cin*9], b: [cout]}).
//
// Layer plan (as nets.Decoder): l0 C->w0 @1/8, then three times nearest x2 + conv (w0->w1 @1/4, w1->w2 @1/2,
// w2->w2 @1), c0 cond 7->cw @1, f1 concat(w2 + cw)->w2 @1, f2 w2->1 @1. Every conv 3x3, zero padding, GELU except
// the last. One compute pass per layer; buffers are channel-major f32 planes.
//
// A page of P x P output cells needs a margin of M cells of latent context (M = 2 latents a side covers the
// receptive field): the passes run on the page plus margin and the caller keeps the middle P x P.

const WG = 8;

function convShader({ cin, cout, up, act, inSize, outSize, concat = 0 }) {
    // concat > 0: the input is two buffers, a (cin - concat channels) and b (concat channels)
    return /* wgsl */`
@group(0) @binding(0) var<storage, read> a: array<f32>;
@group(0) @binding(1) var<storage, read> wts: array<f32>;
@group(0) @binding(2) var<storage, read_write> o: array<f32>;
${concat ? '@group(0) @binding(3) var<storage, read> b: array<f32>;' : ''}
const CIN: u32 = ${cin}u; const COUT: u32 = ${cout}u; const IN: i32 = ${inSize}; const OUT: i32 = ${outSize};
const CA: u32 = ${cin - concat}u;
fn gelu(x: f32) -> f32 { return 0.5 * x * (1.0 + tanh(0.7978845608 * (x + 0.044715 * x * x * x))); }
fn src(c: u32, x: i32, y: i32) -> f32 {
    if (x < 0 || y < 0 || x >= OUT || y >= OUT) { return 0.0; }
    ${up ? 'let sx = x / 2; let sy = y / 2;' : 'let sx = x; let sy = y;'}
    ${concat ? 'if (c >= CA) { return b[(c - CA) * u32(OUT * OUT) + u32(y * OUT + x)]; }' : ''}
    return a[c * u32(IN * IN) + u32(sy * IN + sx)];
}
@compute @workgroup_size(${WG}, ${WG}, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let x = i32(id.x); let y = i32(id.y);
    if (x >= OUT || y >= OUT) { return; }
    // ${cout} outputs per thread, the 3x3 x CIN window read once
    var acc: array<f32, ${cout}>;
    for (var k = 0u; k < COUT; k++) { acc[k] = wts[COUT * CIN * 9u + k]; }
    for (var c = 0u; c < CIN; c++) {
        for (var t = 0u; t < 9u; t++) {
            let v = src(c, x + i32(t % 3u) - 1, y + i32(t / 3u) - 1);
            if (v == 0.0) { continue; }
            for (var k = 0u; k < COUT; k++) { acc[k] += wts[(k * CIN + c) * 9u + t] * v; }
        }
    }
    for (var k = 0u; k < COUT; k++) { o[k * u32(OUT * OUT) + u32(y * OUT + x)] = ${act ? 'gelu(acc[k])' : 'acc[k]'}; }
}`;
}

/** Decoder for pages of P output cells (P a multiple of 8) with M latents of margin a side. */
export class WgslDecoder {
    constructor(device, weights, { P = 64, M = 2 } = {}) {
        this.device = device;
        this.P = P; this.M = M;
        const L = Object.fromEntries(weights.layers.map(l => [l.name, l]));
        this.C = L.l0.cin;
        const down = weights.down ?? 3, k = 2 ** down;
        const S8 = P / k + 2 * M, S1 = k * S8;
        this.sizes = { S: S8, S1, down };
        const buf = (n, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) =>
            device.createBuffer({ size: Math.max(16, n * 4), usage });
        this.latent = buf(this.C * S8 * S8);
        this.cond = buf(7 * S1 * S1);
        // l0 at the latents' resolution, then the up layers to full resolution, then the cond branch and the head
        const ups = ['u1', 'u2', 'u3'].slice(3 - down);
        const plan = [];
        let src = this.latent, size = S8;
        const x0 = buf(L.l0.cout * S8 * S8);
        plan.push(['l0', src, x0, { up: false, act: true, inSize: S8, outSize: S8 }]);
        src = x0;
        for (const u of ups) {
            const o = buf(L[u].cout * (2 * size) ** 2);
            plan.push([u, src, o, { up: true, act: true, inSize: size, outSize: 2 * size }]);
            src = o; size *= 2;
        }
        const cw = L.c0.cout, w2 = L.f1.cout;
        const cf = buf(cw * S1 * S1), f1 = buf(w2 * S1 * S1);
        this.out = buf(S1 * S1);
        plan.push(['c0', this.cond, cf, { up: false, act: true, inSize: S1, outSize: S1 }]);
        plan.push(['f1', src, f1, { up: false, act: true, inSize: S1, outSize: S1, concat: cw, b: cf }]);
        plan.push(['f2', f1, this.out, { up: false, act: false, inSize: S1, outSize: S1 }]);
        this.passes = plan.map(([name, a, o, opt]) => {
            const l = L[name], w = new Float32Array(l.cout * l.cin * 9 + l.cout);
            w.set(l.w); w.set(l.b, l.cout * l.cin * 9);
            const wb = buf(w.length);
            device.queue.writeBuffer(wb, 0, w);
            const pipeline = device.createComputePipeline({ layout: 'auto', label: `decode ${name}`,
                compute: { module: device.createShaderModule({ code: convShader({ cin: l.cin, cout: l.cout, ...opt }) }), entryPoint: 'main' } });
            const entries = [{ binding: 0, resource: { buffer: a } }, { binding: 1, resource: { buffer: wb } }, { binding: 2, resource: { buffer: o } }];
            if (opt.b) entries.push({ binding: 3, resource: { buffer: opt.b } });
            return { name, pipeline, bg: device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }), n: Math.ceil(opt.outSize / WG) };
        });
        this.macsPerPage = plan.reduce((s, [name, , , opt]) => s + L[name].cin * L[name].cout * 9 * opt.outSize ** 2, 0);
    }

    /** Encode one page's decode (latent and cond already written). */
    encode(encoder) {
        for (const p of this.passes) {
            const pass = encoder.beginComputePass({ label: `Decode ${p.name}` });
            pass.setPipeline(p.pipeline); pass.setBindGroup(0, p.bg); pass.dispatchWorkgroups(p.n, p.n); pass.end();
        }
    }
}
