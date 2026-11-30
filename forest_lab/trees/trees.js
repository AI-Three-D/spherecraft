// Tree gallery: the production archetypes (core/renderer/forest/trees) and tree shading (forestShading.wgsl.js) in a
// small scene with a sun shadow map, for fast visual iteration. Not the game: no planet, no air, a plain floor.
import { buildArchetype } from '../../core/renderer/forest/trees/treeGenerator.js';
import { FORMS, SPECIES_KEYS, speciesAges } from '../../core/renderer/forest/trees/species.js';
import { TREE_SHADE_WGSL, TREE_VERTEX_BUFFERS, TREE_VERTEX_WGSL, TREE_WIND_WGSL } from '../../core/renderer/forest/forestShading.wgsl.js';

const $ = id => document.getElementById(id);
const status = $('status');
const params = new URLSearchParams(location.search);

// ---- small matrix helpers (column-major)
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
        let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s;
    }
    return o;
}
function lookAt(eye, at, up = [0, 1, 0]) {
    const z = norm(sub(eye, at)), x = norm(cross(up, z)), y = cross(z, x);
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
}
function perspective(fovY, aspect, near, far) {
    const f = 1 / Math.tan(fovY / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far * nf, -1, 0, 0, far * near * nf, 0]);
}
function ortho(l, r, b, t, n, f) {
    return new Float32Array([2 / (r - l), 0, 0, 0, 0, 2 / (t - b), 0, 0, 0, 0, 1 / (n - f), 0, -(r + l) / (r - l), -(t + b) / (t - b), n / (n - f), 1]);
}

const SHADER = /* wgsl */`
${TREE_VERTEX_WGSL}
${TREE_WIND_WGSL}
${TREE_SHADE_WGSL}
struct Frame { viewProj: mat4x4<f32>, light: mat4x4<f32>, eye: vec4<f32>, sunDir: vec4<f32>, sun: vec4<f32>, ambient: vec4<f32>, wind: vec4<f32>, time: vec4<f32> };
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var shadowMap: texture_depth_2d;
@group(0) @binding(2) var shadowSampler: sampler_comparison;
struct Inst { p: vec4<f32>, q: vec4<f32> };
@group(1) @binding(0) var<storage, read> inst: array<Inst>;
@group(1) @binding(1) var<uniform> box: TreeMeshBox;

struct VOut {
    @builtin(position) clip: vec4<f32>, @location(0) world: vec3<f32>, @location(1) n: vec3<f32>,
    @location(2) color: vec4<f32>, @location(3) params: vec4<f32>, @location(4) uv: vec2<f32>, @location(5) height: f32,
    @location(6) scale: f32,
};
fn place(v: TreeVertexIn, i: u32) -> VOut {
    let t = inst[i];
    var local = box.min.xyz + v.position.xyz * box.size.xyz;
    let c = cos(t.q.x); let s = sin(t.q.x);
    // The wind's way in the tree's frame.
    let w = vec2<f32>(c * frame.wind.x + s * frame.wind.y, -s * frame.wind.x + c * frame.wind.y);
    local += treeWind(local, v.normal.xyz, box.min.w, v.params.y, treeFlutterOf(v.params), v.position.w, vec4<f32>(w, 0.0, frame.wind.w), frame.time.x, t.q.z, t.q.w);
    let scaled = vec3<f32>(local.x * t.q.y, local.y, local.z * t.q.y) * t.p.w;
    let r = vec3<f32>(c * scaled.x + s * scaled.z, scaled.y, -s * scaled.x + c * scaled.z);
    var o: VOut;
    o.world = t.p.xyz + r;
    o.clip = frame.viewProj * vec4<f32>(o.world, 1.0);
    o.n = vec3<f32>(c * v.normal.x + s * v.normal.z, v.normal.y, -s * v.normal.x + c * v.normal.z);
    o.color = v.color; o.params = v.params; o.uv = vec2<f32>(v.uv.x, v.uv.y * 64.0); o.height = local.y * t.p.w; o.scale = t.p.w;
    return o;
}
@vertex fn vs(v: TreeVertexIn, @builtin(instance_index) i: u32) -> VOut { return place(v, i); }
@vertex fn shadowVS(v: TreeVertexIn, @builtin(instance_index) i: u32) -> @builtin(position) vec4<f32> {
    return frame.light * vec4<f32>(place(v, i).world, 1.0);
}
fn shadowAt(world: vec3<f32>) -> f32 {
    let p = frame.light * vec4<f32>(world, 1.0);
    let uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
    if (any(uv <= vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { return 1.0; }
    let texel = 1.0 / vec2<f32>(textureDimensions(shadowMap));
    var s = 0.0;
    for (var k = 0; k < 4; k++) {
        let o = vec2<f32>(f32(k & 1) - 0.5, f32(k >> 1) - 0.5) * texel * 1.2;
        s += textureSampleCompareLevel(shadowMap, shadowSampler, uv + o, p.z - 0.0008);
    }
    return s * 0.25;
}
fn finish(c: vec3<f32>, world: vec3<f32>) -> vec4<f32> {
    let d = length(world - frame.eye.xyz);
    let fog = 1.0 - exp(-d * 0.0035);
    let col = mix(c, frame.ambient.rgb * 1.3, fog);
    let x = col * frame.time.y;
    let t = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
    return vec4<f32>(pow(saturate(t), vec3<f32>(1.0 / 2.2)), 1.0);
}
@fragment fn fs(v: VOut) -> @location(0) vec4<f32> {
    let kind = u32(round(v.params.x * 3.0));
    var albedo = pow(v.color.rgb, vec3<f32>(2.2));
    var ao = v.color.a;
    var n = normalize(v.n);
    let dp1 = dpdx(v.world); let dp2 = dpdy(v.world); let duv1 = dpdx(v.uv); let duv2 = dpdy(v.uv);
    if (kind == 0u) {
        let b = treeBarkSurface(barkStyleOf(v.params), albedo, v.uv, v.height, barkRadiusOf(v.params) * v.scale, treePixelSize(dp1, dp2));
        albedo = b.albedo; ao *= b.cavity;
        n = treeBarkNormal(n, dp1, dp2, duv1, duv2, b.slope);
        // ?debug=1: the bark's shading normal; 2: its slope; 3: albedo.
        if (frame.time.z > 2.5) { return vec4<f32>(sqrt(albedo * 3.0), 1.0); }
        if (frame.time.z > 1.5) { return vec4<f32>(b.slope * 0.5 + 0.5, 0.5, 1.0); }
        if (frame.time.z > 0.5) { return vec4<f32>(n * 0.5 + 0.5, 1.0); }
    }
    if (kind == 2u) {
        let nf = treeNeedleFace(albedo, v.uv, treePixelSize(dp1, dp2), v.params.w > 0.375);
        if (nf.alpha < 0.5) { discard; }
        albedo = nf.albedo;
    }
    if (kind == 1u) {
        let lf = treeLeaf(albedo, v.uv.x - 0.5, v.uv.y, 1.0 / max(max(abs(duv1.y), abs(duv2.y)), 1e-4));
        albedo = lf.albedo;
        n = treeBarkNormal(n, dp1, dp2, duv1, duv2, lf.slope);
    }
    let toEye = normalize(frame.eye.xyz - v.world);
    var L: TreeLightIn;
    L.sunDir = frame.sunDir.xyz; L.sun = frame.sun.rgb; L.ambient = frame.ambient.rgb; L.up = vec3<f32>(0.0, 1.0, 0.0);
    L.land = vec2<f32>(1.0); L.canopySky = 1.0;
    let thin = select(0.0, v.params.w, kind != 0u);
    return finish(treeLight(albedo, n, kind, ao, thin, toEye, shadowAt(v.world), L), v.world);
}
// The floor.
struct GOut { @builtin(position) clip: vec4<f32>, @location(0) world: vec3<f32> };
@vertex fn groundVS(@builtin(vertex_index) i: u32) -> GOut {
    let c = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0));
    var o: GOut; o.world = vec3<f32>(c[i].x * 600.0, 0.0, c[i].y * 600.0);
    o.clip = frame.viewProj * vec4<f32>(o.world, 1.0); return o;
}
@fragment fn groundFS(g: GOut) -> @location(0) vec4<f32> {
    let n = fnoise(g.world.xz * 0.7) * 0.5 + fnoise(g.world.xz * 0.11) * 0.5;
    let albedo = mix(vec3<f32>(0.07, 0.055, 0.035), vec3<f32>(0.06, 0.08, 0.03), n);
    let sun = frame.sun.rgb * max(frame.sunDir.y, 0.0) * shadowAt(g.world);
    return finish(albedo * (sun + frame.ambient.rgb * 0.8), g.world);
}
`;

async function main() {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU unavailable');
    const device = await adapter.requestDevice();
    const canvas = $('c'), context = canvas.getContext('webgpu');
    const format = navigator.gpu.getPreferredCanvasFormat();
    canvas.width = innerWidth; canvas.height = innerHeight;
    context.configure({ device, format, alphaMode: 'opaque' });
    const gpuErrors = [];
    device.addEventListener('uncapturederror', e => gpuErrors.push(e.error.message));

    const timings = {};
    const archetypes = {};
    // Every species' forms (species.js FORMS): archetypes['pine/3'] is an old pine; archetypes['pine'] the ?variant one.
    for (const key of SPECIES_KEYS) {
        const t0 = performance.now();
        for (let v = 0; v < FORMS.length; v++) archetypes[`${key}/${v}`] = buildArchetype(key, v);
        archetypes[key] = archetypes[`${key}/${Number(params.get('variant') ?? 0)}`];
        timings[key] = Math.round(performance.now() - t0);
    }
    $('species').innerHTML = SPECIES_KEYS.map(k => `<option>${k}</option>`).join('');
    if (params.get('species')) $('species').value = params.get('species');
    if (params.get('view')) $('view').value = params.get('view');
    if (params.get('lod')) $('lod').value = params.get('lod');
    if (params.get('sun')) $('sun').value = params.get('sun');

    const meshes = {};
    for (const [key, a] of Object.entries(archetypes)) {
        meshes[key] = a.lods.map((lod, i) => {
            const vb = device.createBuffer({ size: lod.vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(vb, 0, lod.vertices);
            const ib = device.createBuffer({ size: lod.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(ib, 0, lod.indices);
            const box = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(box, 0, new Float32Array([...lod.box.min, a.height, ...lod.box.size, 0]));
            return { vb, ib, box, count: lod.indexCount, lod: i };
        });
    }
    const module = device.createShaderModule({ code: SHADER });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length) throw new Error(errors.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
    const frameBuffer = device.createBuffer({ size: 64 * 2 + 16 * 6, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const shadowSize = 4096;
    const shadowTex = device.createTexture({ size: [shadowSize, shadowSize], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const shadowSampler = device.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' });
    const frameLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
    ] });
    const shadowFrameLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }] });
    const instLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: {} },
    ] });
    const frameGroup = device.createBindGroup({ layout: frameLayout, entries: [
        { binding: 0, resource: { buffer: frameBuffer } }, { binding: 1, resource: shadowTex.createView() }, { binding: 2, resource: shadowSampler }] });
    const shadowFrameGroup = device.createBindGroup({ layout: shadowFrameLayout, entries: [{ binding: 0, resource: { buffer: frameBuffer } }] });
    const depthFormat = 'depth32float';
    const sampleCount = 4;
    const tree = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [frameLayout, instLayout] }),
        vertex: { module, entryPoint: 'vs', buffers: TREE_VERTEX_BUFFERS },
        fragment: { module, entryPoint: 'fs', targets: [{ format }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: sampleCount },
    });
    const ground = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [frameLayout] }),
        vertex: { module, entryPoint: 'groundVS' }, fragment: { module, entryPoint: 'groundFS', targets: [{ format }] },
        depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: sampleCount },
    });
    const shadow = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [shadowFrameLayout, instLayout] }),
        vertex: { module, entryPoint: 'shadowVS', buffers: TREE_VERTEX_BUFFERS },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2 },
    });
    let msaa, depth;
    function targets() {
        msaa?.destroy(); depth?.destroy();
        msaa = device.createTexture({ size: [canvas.width, canvas.height], format, sampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT });
        depth = device.createTexture({ size: [canvas.width, canvas.height], format: depthFormat, sampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    }
    targets();

    // Bark views: side, across the sun (it grazes the bark from the side); across, 30 degrees toward the sun from it.
    function barkView() {
        const az = 0.9, s = [Math.sin(az), 0, Math.cos(az)];
        const side = norm([s[2], 0, -s[0]]);
        return { side, across: norm([side[0] * 0.866 + s[0] * 0.5, 0, side[2] * 0.866 + s[2] * 0.5]) };
    }
    // Instances: a lineup, or a stand of one species with jittered, competing spacing.
    function layout(view, key) {
        const out = [];
        let rng = 12345;
        const R = () => ((rng = Math.imul(rng ^ (rng >>> 15), 2246822507) + 0x9e3779b9 >>> 0) / 4294967296);
        if (view === 'bark' || view === 'barkclose' || view === 'barkup' || view === 'crown' || view === 'needles') return [{ key, p: [0, 0, 0], yaw: 0.6, scale: 1, width: 1 }];
        if (view === 'barkrow') {
            // Every species' trunk in a row across the view, 2.2 m apart (barkView: the camera 30 degrees toward the
            // sun from across it, so no trunk stands in another's shadow).
            const { across } = barkView();
            const row = [across[2], 0, -across[0]];
            return SPECIES_KEYS.map((k, i) => ({ key: k, p: row.map(x => x * (i - (SPECIES_KEYS.length - 1) / 2) * 2.2), yaw: 0.6 + i, scale: 1, width: 1 }));
        }
        if (view === 'forms') {
            // The species' forms in a row: mature, mature, young, old, snag.
            let x = 0;
            for (let v = 0; v < FORMS.length; v++) {
                const r = archetypes[`${key}/${v}`].crownRadius;
                x += r + 1.5;
                out.push({ key: `${key}/${v}`, p: [x, 0, 0], yaw: 0.6, scale: 1, width: 1 });
                x += r + 1.5;
            }
            for (const o of out) o.p[0] -= x / 2;
            return out;
        }
        if (view === 'lineup') {
            let x = 0;
            for (const k of SPECIES_KEYS) {
                const r = archetypes[k].crownRadius;
                x += r + 2;
                out.push({ key: k, p: [x, 0, 0], yaw: 0.6, scale: 1, width: 1 });
                x += r + 2;
            }
            const mid = x / 2;
            for (const o of out) o.p[0] -= mid;
            return out;
        }
        const a = archetypes[`${key}/0`];
        const spacing = Math.max(2.6, a.crownRadius * 1.45);
        // Forms by the species' age shares, as the game places them (forestPlace.wgsl.js forestTreeAt).
        const [young, old, snag] = speciesAges()[SPECIES_KEYS.indexOf(key)];
        const n = Math.ceil(150 / spacing);
        for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
            if (R() < 0.12) continue;
            const p = [(i + (R() - 0.5) * 0.8) * spacing, 0, (j + (R() - 0.5) * 0.8) * spacing];
            if (Math.hypot(p[0], p[2]) < 2.5) continue;
            const u = R(), hu = R();
            let v = R() < 0.5 ? 0 : 1, h = 0.78 + 0.32 * hu;
            if (u < young) { v = 2; h = 0.09 + 0.46 * Math.pow(u / young, 0.8); }
            else if (u < young + snag) { v = 4; h = 0.3 + 0.55 * hu; }
            else if (u < young + snag + old) { v = 3; h = 1 + 0.2 * hu; }
            const A = archetypes[`${key}/${v}`];
            out.push({ key: `${key}/${v}`, p, yaw: R() * 6.283, scale: h * a.height / A.height, width: 0.85 + R() * 0.3 });
        }
        return out;
    }
    let groups = [];
    function rebuild() {
        const view = $('view').value, key = $('species').value, lod = Number($('lod').value);
        const list = layout(view, key);
        groups.forEach(g => g.buffer.destroy());
        groups = [];
        const byKey = new Map();
        for (const t of list) { if (!byKey.has(t.key)) byKey.set(t.key, []); byKey.get(t.key).push(t); }
        for (const [k, trees] of byKey) {
            const data = new Float32Array(trees.length * 8);
            trees.forEach((t, i) => data.set([...t.p, t.scale, t.yaw, t.width, Math.random(), Math.random()], i * 8));
            const buffer = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(buffer, 0, data);
            // Per instance LOD by distance in stands; the chosen LOD everywhere in the lineup.
            const mesh = meshes[k][lod];
            groups.push({ buffer, mesh, count: trees.length,
                group: device.createBindGroup({ layout: instLayout, entries: [{ binding: 0, resource: { buffer } }, { binding: 1, resource: { buffer: mesh.box } }] }) });
        }
        const tris = groups.reduce((s, g) => s + g.count * g.mesh.count / 3, 0);
        status.textContent = `${list.length} trees · ${(tris / 1e6).toFixed(2)} M tris\n` +
            `${key} LOD tris: ${archetypes[key].triangles.map(Math.round).join(' / ')}\nbuild ms: ${JSON.stringify(timings)}`;
    }
    let time = 0;
    function draw() {
        const view = $('view').value, key = $('species').value;
        const elev = Number($('sun').value) * Math.PI / 180, az = 0.9;
        const sunDir = [Math.cos(elev) * Math.sin(az), Math.sin(elev), Math.cos(elev) * Math.cos(az)];
        const a = archetypes[key];
        let eye, at;
        if (view === 'lineup') { eye = [0, 9, -70]; at = [0, 13, 0]; }
        else if (view === 'forms') { eye = [0, 8, -48]; at = [0, 11, 0]; }
        else if (view === 'crown') { const h = a.height; eye = [-10, h * 0.62, -8]; at = [0, h * 0.8, 0]; }
        // Close to the lower crown's branches (a metre or two from the needles).
        else if (view === 'needles') { const h = a.height; const cb = a.crownBase ?? h * 0.5; eye = [-2.2, cb + 1.2, -1.6]; at = [0.6, cb + 2.2, 0.4]; }
        else if (view === 'floor') { eye = [0, 1.7, 0]; at = [sunDir[0] * 30, 1.7 + 7, sunDir[2] * 30]; }
        else if (view === 'edge') { eye = [-sunDir[0] * 0, 3, -175]; at = [0, a.height * 0.45, -100]; }
        else if (view === 'bark' || view === 'barkclose' || view === 'barkup' || view === 'barkrow') {
            const side = view === 'barkrow' ? barkView().across : barkView().side;
            const d = view === 'bark' ? 2.4 : view === 'barkclose' ? 0.95 : view === 'barkup' ? 1.6 : 5.2;
            eye = [side[0] * d, view === 'barkup' ? 1.2 : 1.7, side[2] * d];
            at = view === 'barkup' ? [0, 10, 0] : [0, 1.7, 0];
        }
        else { eye = [-sunDir[0] * 90, 75, -sunDir[2] * 90]; at = [0, 5, 0]; }
        const aspect = canvas.width / canvas.height;
        const viewProj = mul(perspective(66 * Math.PI / 180, aspect, 0.3, 3000), lookAt(eye, at));
        const ext = view === 'lineup' ? 90 : 170;
        const lightView = lookAt(sunDir.map(x => x * 400), [0, 0, 0], Math.abs(sunDir[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0]);
        const light = mul(ortho(-ext, ext, -ext, ext, 1, 900), lightView);
        const f = new Float32Array(frameBuffer.size / 4);
        f.set(viewProj, 0); f.set(light, 16);
        f.set([...eye, 1], 32); f.set([...sunDir, 0], 36);
        f.set([3.2, 2.95, 2.6, 0], 40); f.set([0.2, 0.27, 0.38, 0], 44);
        f.set([0.8, 0.6, 0, 0.5], 48); f.set([time, Number(params.get('exposure') ?? 0.75), Number(params.get('debug') ?? 0), 0], 52);
        device.queue.writeBuffer(frameBuffer, 0, f);
        const enc = device.createCommandEncoder();
        const sp = enc.beginRenderPass({ label: 'Tree lab shadow', colorAttachments: [], depthStencilAttachment: { view: shadowTex.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
        sp.setPipeline(shadow); sp.setBindGroup(0, shadowFrameGroup);
        for (const g of groups) { sp.setBindGroup(1, g.group); sp.setVertexBuffer(0, g.mesh.vb); sp.setIndexBuffer(g.mesh.ib, 'uint32'); sp.drawIndexed(g.mesh.count, g.count); }
        sp.end();
        const pass = enc.beginRenderPass({ label: 'Tree lab', colorAttachments: [{ view: msaa.createView(), resolveTarget: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'discard',
            clearValue: { r: 0.42, g: 0.52, b: 0.62, a: 1 } }],
            depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' } });
        pass.setBindGroup(0, frameGroup);
        pass.setPipeline(ground); pass.draw(6);
        pass.setPipeline(tree);
        for (const g of groups) { pass.setBindGroup(1, g.group); pass.setVertexBuffer(0, g.mesh.vb); pass.setIndexBuffer(g.mesh.ib, 'uint32'); pass.drawIndexed(g.mesh.count, g.count); }
        pass.end();
        device.queue.submit([enc.finish()]);
    }
    for (const id of ['view', 'species', 'lod']) $(id).addEventListener('input', () => { rebuild(); draw(); });
    $('sun').addEventListener('input', draw);
    rebuild(); draw();
    window.treeLab = { device, archetypes, draw, rebuild, gpuErrors, set: (k, v) => { $(k).value = v; }, ready: true };
}
main().catch(e => { status.textContent = String(e.stack ?? e); console.error(e); });
