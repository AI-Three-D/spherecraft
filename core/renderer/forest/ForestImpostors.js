// Octahedral impostors of every archetype, baked on the GPU from its mesh at start: an N x N hemi-octahedral grid of
// orthographic views (Bruneton & Neyret's "precomputed views over the hemisphere"), each with albedo + coverage
// (sqrt-encoded colour, premultiplied by coverage via 4x MSAA) and shape (octahedral normal, depth across the bounding
// sphere, occlusion; also premultiplied). Mips by a box filter (premultiplied, so edges do not darken).
import { TREE_SHADE_WGSL, TREE_VERTEX_BUFFERS, TREE_VERTEX_WGSL } from './forestShading.wgsl.js';
import { IMPOSTOR_FRAME_PX, IMPOSTOR_GRID, IMPOSTOR_MIPS, IMPOSTOR_OCT_WGSL } from './forestDraw.wgsl.js';

const BAKE_WGSL = /* wgsl */`
${TREE_VERTEX_WGSL}
${TREE_SHADE_WGSL}
${IMPOSTOR_OCT_WGSL}
struct Bake { boxMin: vec4<f32>, boxSize: vec4<f32>, sphere: vec4<f32>, cell: vec4<f32> };
@group(0) @binding(0) var<uniform> bake: Bake;
struct Out {
    @builtin(position) clip: vec4<f32>, @location(0) n: vec3<f32>, @location(1) color: vec4<f32>, @location(2) params: vec4<f32>,
    @location(3) uv: vec2<f32>, @location(4) height: f32, @location(5) depth: f32, @location(6) pix: f32,
};
@vertex fn vs(v: TreeVertexIn) -> Out {
    let local = bake.boxMin.xyz + v.position.xyz * bake.boxSize.xyz;
    let q = local - vec3<f32>(0.0, bake.sphere.y, 0.0);
    let B = impostorBasis(impostorFrameDir(bake.cell.xy));
    let R = bake.sphere.z;
    var o: Out;
    o.depth = (R - dot(q, B.z)) / (2.0 * R);
    o.clip = vec4<f32>(dot(q, B.x) / R, dot(q, B.y) / R, o.depth, 1.0);
    o.n = v.normal.xyz; o.color = v.color; o.params = v.params; o.uv = vec2<f32>(v.uv.x, v.uv.y * 64.0); o.height = local.y;
    // The size of a texel of the frame (m): needles are cut as the camera cuts them where impostors are drawn.
    o.pix = 2.0 * R / ${IMPOSTOR_FRAME_PX}.0;
    return o;
}
struct Targets { @location(0) color: vec4<f32>, @location(1) shape: vec4<f32> };
@fragment fn fs(i: Out) -> Targets {
    let kind = u32(round(i.params.x * 3.0));
    var albedo = pow(i.color.rgb, vec3<f32>(2.2));
    var ao = i.color.a;
    if (kind == 0u) {
        let b = treeBark(barkStyleOf(i.params), albedo, i.uv, i.height);
        albedo = b.albedo; ao *= b.cavity;
    }
    if (kind == 2u) {
        // At the frame's texel size, as the camera draws them that far off: the needles' outline, their mean colour. (Cut at
        // 2 cm, a pine's needle pads lost most of their cover and its impostor was an orange skeleton of limbs.)
        let nf = treeNeedleFace(albedo, i.uv, i.pix, i.params.w > 0.375);
        if (nf.alpha < 0.5) { discard; }
        albedo = nf.albedo;
    }
    var t: Targets;
    t.color = vec4<f32>(sqrt(saturate(albedo)), 1.0);
    t.shape = vec4<f32>(octEncodeNormal(normalize(i.n)), saturate(i.depth), ao);
    return t;
}
`;

const MIP_WGSL = /* wgsl */`
@group(0) @binding(0) var src: texture_2d_array<f32>;
@group(0) @binding(1) var dst: texture_storage_2d_array<rgba8unorm, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(dst);
    if (id.x >= size.x || id.y >= size.y) { return; }
    let p = vec2<i32>(id.xy) * 2;
    let l = i32(id.z);
    let s = textureLoad(src, p, l, 0) + textureLoad(src, p + vec2<i32>(1, 0), l, 0) + textureLoad(src, p + vec2<i32>(0, 1), l, 0) + textureLoad(src, p + vec2<i32>(1, 1), l, 0);
    textureStore(dst, vec2<i32>(id.xy), l, s * 0.25);
}
`;

export class ForestImpostors {
    constructor(device) { this.device = device; }

    /**
     * assets: uploadForestArchetypes' result. Bakes every archetype from its LOD2 mesh: an impostor takes over from that
     * mesh, so it shows what that mesh shows (baked from LOD0, a broadleaf's leaf clusters and a pine's pads differed
     * from the LOD2 mesh beside it, and each tree changed look as it crossed to its impostor).
     */
    async bake(assets) {
        const d = this.device, N = IMPOSTOR_GRID, S = IMPOSTOR_FRAME_PX, size = N * S;
        const layers = assets.archetypes.length;
        const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
        this.color = d.createTexture({ label: 'Forest impostor colour', size: [size, size, layers], format: 'rgba8unorm', mipLevelCount: IMPOSTOR_MIPS, usage: usage | GPUTextureUsage.COPY_SRC });
        this.shape = d.createTexture({ label: 'Forest impostor shape', size: [size, size, layers], format: 'rgba8unorm', mipLevelCount: IMPOSTOR_MIPS, usage });
        this.colorView = this.color.createView({ dimension: '2d-array' });
        this.shapeView = this.shape.createView({ dimension: '2d-array' });
        const module = d.createShaderModule({ label: 'Forest impostor bake', code: BAKE_WGSL });
        const info = await module.getCompilationInfo();
        const errors = info.messages.filter(m => m.type === 'error');
        if (errors.length) throw new Error(errors.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
        const layout = d.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', hasDynamicOffset: true } }] });
        const pipeline = await d.createRenderPipelineAsync({
            label: 'Forest impostor bake', layout: d.createPipelineLayout({ bindGroupLayouts: [layout] }),
            vertex: { module, entryPoint: 'vs', buffers: TREE_VERTEX_BUFFERS },
            fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }, { format: 'rgba8unorm' }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
            multisample: { count: 4 },
        });
        const frames = N * N;
        const uniform = d.createBuffer({ label: 'Forest impostor bake frames', size: frames * 256 * layers, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const data = new Float32Array(frames * 64 * layers);
        const lod0 = assets.meshes.filter((_, i) => i % assets.lods === Math.min(2, assets.lods - 1));
        lod0.forEach((mesh, a) => {
            const arch = assets.archetypes[a];
            for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
                const o = ((a * frames) + j * N + i) * 64;
                data.set([...mesh.box.min, arch.height], o);
                data.set([...mesh.box.size, arch.height], o + 4);
                data.set([0, arch.center[1], arch.sphere, 0], o + 8);
                data.set([i, j, N, 0], o + 12);
            }
        });
        d.queue.writeBuffer(uniform, 0, data);
        const group = d.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniform, size: 64 } }] });
        const msaaColor = d.createTexture({ size: [size, size], format: 'rgba8unorm', sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT });
        const msaaShape = d.createTexture({ size: [size, size], format: 'rgba8unorm', sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT });
        const depth = d.createTexture({ size: [size, size], format: 'depth24plus', sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT });
        const encoder = d.createCommandEncoder({ label: 'Forest impostor bake' });
        lod0.forEach((mesh, a) => {
            const layerView = (t, mip = 0) => t.createView({ dimension: '2d', baseArrayLayer: a, arrayLayerCount: 1, baseMipLevel: mip, mipLevelCount: 1 });
            const pass = encoder.beginRenderPass({
                label: 'Forest impostor bake',
                colorAttachments: [
                    { view: msaaColor.createView(), resolveTarget: layerView(this.color), loadOp: 'clear', storeOp: 'discard', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
                    { view: msaaShape.createView(), resolveTarget: layerView(this.shape), loadOp: 'clear', storeOp: 'discard', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
                ],
                depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
            });
            pass.setPipeline(pipeline);
            pass.setVertexBuffer(0, assets.vertexBuffer);
            pass.setIndexBuffer(assets.indexBuffer, 'uint32');
            for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
                pass.setViewport(i * S, j * S, S, S, 0, 1);
                pass.setBindGroup(0, group, [((a * frames) + j * N + i) * 256]);
                pass.drawIndexed(mesh.indexCount, 1, mesh.firstIndex, mesh.baseVertex, 0);
            }
            pass.end();
        });
        // Mips.
        const mipModule = d.createShaderModule({ label: 'Forest impostor mips', code: MIP_WGSL });
        const mipLayout = d.createBindGroupLayout({ entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' } },
        ] });
        const mipPipeline = d.createComputePipeline({ layout: d.createPipelineLayout({ bindGroupLayouts: [mipLayout] }), compute: { module: mipModule, entryPoint: 'main' } });
        for (const texture of [this.color, this.shape]) {
            for (let mip = 1; mip < IMPOSTOR_MIPS; mip++) {
                const pass = encoder.beginComputePass({ label: 'Forest impostor mips' });
                pass.setPipeline(mipPipeline);
                pass.setBindGroup(0, d.createBindGroup({ layout: mipLayout, entries: [
                    { binding: 0, resource: texture.createView({ dimension: '2d-array', baseMipLevel: mip - 1, mipLevelCount: 1 }) },
                    { binding: 1, resource: texture.createView({ dimension: '2d-array', baseMipLevel: mip, mipLevelCount: 1 }) },
                ] }));
                const s = size >> mip;
                pass.dispatchWorkgroups(Math.ceil(s / 8), Math.ceil(s / 8), layers);
                pass.end();
            }
        }
        d.queue.submit([encoder.finish()]);
        await d.queue.onSubmittedWorkDone();
        for (const t of [msaaColor, msaaShape, depth, uniform]) t.destroy();
        this.bytes = 2 * size * size * 4 * layers * 1.33;
        return this;
    }

    /**
     * Each archetype seen from above as drawn, from the four frames about the zenith: { radii, colors }. radii: the disc
     * (archetype metres) with the area the camera's impostors hide (the coverage summed: they are cut by chance);
     * colors: their mean albedo (linear). The trees as drawn (a pine's thin needles mostly lost to the cut, its orange limbs showing), not their
     * triangles: what the canopy mesh's crowns stand for, in size and colour.
     */
    async topView(assets) {
        const d = this.device, N = IMPOSTOR_GRID, S = IMPOSTOR_FRAME_PX, layers = assets.archetypes.length;
        const x0 = (N / 2 - 1) * S, side = 2 * S, bytesPerRow = side * 4;
        const buffer = d.createBuffer({ label: 'Forest impostor cover', size: bytesPerRow * side * layers, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = d.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: this.color, mipLevel: 0, origin: { x: x0, y: x0, z: 0 } }, { buffer, bytesPerRow, rowsPerImage: side }, [side, side, layers]);
        d.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const px = new Uint8Array(buffer.getMappedRange().slice(0));
        buffer.destroy();
        // The camera's cut draws a texel with the chance of its coverage (forestDraw.wgsl.js coverageCut): the area
        // hidden is the coverage summed.
        const radii = [], colors = [];
        assets.archetypes.forEach((arch, a) => {
            let n = 0;
            const sum = [0, 0, 0];
            for (let i = a * side * side * 4; i < (a + 1) * side * side * 4; i += 4) {
                const alpha = px[i + 3] / 255;
                if (alpha < 0.02) continue;
                n += alpha;
                // Colour premultiplied by coverage, sqrt-encoded.
                for (let c = 0; c < 3; c++) { const v = px[i + c] / px[i + 3]; sum[c] += v * v * alpha; }
            }
            // Each frame spans the bounding sphere's diameter in S texels; four frames counted.
            const texel = 2 * arch.sphere / S;
            radii.push(Math.sqrt(n / 4 * texel * texel / Math.PI));
            colors.push(n ? sum.map(x => x / n) : null);
        });
        return { radii, colors };
    }

    destroy() { this.color?.destroy(); this.shape?.destroy(); }
}
