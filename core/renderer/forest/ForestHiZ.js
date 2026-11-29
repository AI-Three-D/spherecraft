// Hierarchical depth of the last frame for occlusion culling (trees, ground cover, props): built after the opaque scene
// (farthest depth per texel, half resolution and down), tested next frame against the camera that drew it. Objects
// newly uncovered appear one frame late; nothing visible is culled while the camera is still.
//
// Consumers: bind `resources` ([frame uniform, mip chain view]) and include buildHiZWGSL({ frame, map }); then
// `hizOccluded(centre, radius)` with the centre from this frame's camera (m). Call `frame(cameraNow)` once a frame.

export const HIZ_FRAME_FLOATS = 24;

export function buildHiZWGSL({ frame, map }) {
    const at = ([g, b]) => `@group(${g}) @binding(${b})`;
    return /* wgsl */`
struct HizFrame { clip: mat4x4<f32>, offset: vec4<f32>, info: vec4<f32> };
${at(frame)} var<uniform> hizFrame: HizFrame;
${at(map)} var hizMap: texture_2d<f32>;
// True when a sphere (centre from this frame's camera, m) lay wholly behind the last frame's depth.
fn hizOccluded(c: vec3<f32>, r: f32) -> bool {
    if (hizFrame.offset.w < 0.5) { return false; }
    let p = c + hizFrame.offset.xyz;
    let d = length(p);
    if (d < r * 1.5 + 1.0) { return false; }
    let clip = hizFrame.clip * vec4<f32>(p, 1.0);
    if (clip.w <= r) { return false; }
    let ndc = clip.xy / clip.w;
    let scale = max(length(hizFrame.clip[0].xyz), length(hizFrame.clip[1].xyz));
    let rn = r * scale / (clip.w - r);
    let size = hizFrame.info.xy;
    let lo = (vec2<f32>(ndc.x - rn, -ndc.y - rn) * 0.5 + 0.5) * size;
    let hi = (vec2<f32>(ndc.x + rn, -ndc.y + rn) * 0.5 + 0.5) * size;
    if (any(hi < vec2<f32>(0.0)) || any(lo > size)) { return false; }
    // Partly off the last frame's screen: no depth there to hide it behind.
    if (any(lo < vec2<f32>(0.0)) || any(hi > size)) { return false; }
    let extent = max(hi.x - lo.x, hi.y - lo.y);
    let mipF = clamp(ceil(log2(max(extent, 1.0))), 0.0, hizFrame.info.z - 1.0);
    let m = u32(mipF);
    let dims = vec2<i32>(textureDimensions(hizMap, m));
    let ia = clamp(vec2<i32>(lo / exp2(mipF)), vec2<i32>(0), dims - 1);
    let ib = clamp(vec2<i32>(hi / exp2(mipF)), vec2<i32>(0), dims - 1);
    var far = 0.0;
    for (var y = ia.y; y <= ib.y; y++) { for (var x = ia.x; x <= ib.x; x++) { far = max(far, textureLoad(hizMap, vec2<i32>(x, y), m).r); } }
    let near = forestHizNear(p, d, r);
    return near > far;
}
fn forestHizNear(p: vec3<f32>, d: f32, r: f32) -> f32 {
    let q = hizFrame.clip * vec4<f32>(p - p / d * r, 1.0);
    return q.z / q.w;
}
`;
}

const BUILD_WGSL = /* wgsl */`
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn first(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(dst);
    if (id.x >= size.x || id.y >= size.y) { return; }
    let src = vec2<i32>(textureDimensions(depth)) - 1;
    let p = vec2<i32>(id.xy) * 2;
    var m = 0.0;
    for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) { m = max(m, textureLoad(depth, min(p + vec2<i32>(x, y), src), 0)); } }
    textureStore(dst, vec2<i32>(id.xy), vec4<f32>(m));
}
`;
const DOWN_WGSL = /* wgsl */`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn down(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(dst);
    if (id.x >= size.x || id.y >= size.y) { return; }
    let last = vec2<i32>(textureDimensions(src)) - 1;
    let p = vec2<i32>(id.xy) * 2;
    var m = 0.0;
    // Odd sizes: the extra row and column go to the last texel.
    let wide = select(1, 2, (u32(last.x) & 1u) == 0u && id.x == size.x - 1u);
    let tall = select(1, 2, (u32(last.y) & 1u) == 0u && id.y == size.y - 1u);
    for (var y = 0; y <= tall; y++) { for (var x = 0; x <= wide; x++) { m = max(m, textureLoad(src, min(p + vec2<i32>(x, y), last), 0).r); } }
    textureStore(dst, vec2<i32>(id.xy), vec4<f32>(m));
}
`;

export class ForestHiZ {
    constructor(device) {
        this.device = device;
        this._data = new Float32Array(HIZ_FRAME_FLOATS);
        this.buffer = device.createBuffer({ label: 'Hi-Z frame', size: HIZ_FRAME_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const C = GPUShaderStage.COMPUTE;
        this._firstLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: C, texture: { sampleType: 'depth' } },
            { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'r32float' } }] });
        this._downLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: C, texture: { sampleType: 'unfilterable-float' } },
            { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'r32float' } }] });
        this._first = device.createComputePipeline({ label: 'Hi-Z first', layout: device.createPipelineLayout({ bindGroupLayouts: [this._firstLayout] }),
            compute: { module: device.createShaderModule({ label: 'Hi-Z first', code: BUILD_WGSL }), entryPoint: 'first' } });
        this._down = device.createComputePipeline({ label: 'Hi-Z down', layout: device.createPipelineLayout({ bindGroupLayouts: [this._downLayout] }),
            compute: { module: device.createShaderModule({ label: 'Hi-Z down', code: DOWN_WGSL }), entryPoint: 'down' } });
        this._built = null;
        this._ensure(2, 2);
    }

    _ensure(width, height) {
        const w = Math.max(1, Math.ceil(width / 2)), h = Math.max(1, Math.ceil(height / 2));
        if (this.texture && this.texture.width === w && this.texture.height === h) return;
        // The old one may be bound in this frame's commands: destroy it a frame later.
        if (this.texture) this._retired = [...(this._retired ?? []), this.texture];
        this.mips = Math.floor(Math.log2(Math.max(w, h))) + 1;
        this.texture = this.device.createTexture({ label: 'Hi-Z', size: [w, h], format: 'r32float', mipLevelCount: this.mips,
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
        this.view = this.texture.createView();
        this._mipViews = Array.from({ length: this.mips }, (_, m) => this.texture.createView({ baseMipLevel: m, mipLevelCount: 1 }));
        this._downGroups = this._mipViews.slice(1).map((view, i) => this.device.createBindGroup({ layout: this._downLayout,
            entries: [{ binding: 0, resource: this._mipViews[i] }, { binding: 1, resource: view }] }));
        this._firstGroup = null;
        this._built = null;
        this.version = (this.version ?? 0) + 1;
    }

    get resources() { return [{ buffer: this.buffer }, this.view]; }

    /** After the opaque scene: depthView (depth24plus, sampled), its size, the camera-relative clip used to draw it,
     * and the camera's position (doubles). */
    build(encoder, { depthView, width, height, clip, camera }) {
        this._ensure(width, height);
        if (this._firstDepth !== depthView || !this._firstGroup) {
            this._firstDepth = depthView;
            this._firstGroup = this.device.createBindGroup({ layout: this._firstLayout, entries: [{ binding: 0, resource: depthView }, { binding: 1, resource: this._mipViews[0] }] });
        }
        const pass = encoder.beginComputePass({ label: 'Hi-Z build' });
        pass.setPipeline(this._first);
        pass.setBindGroup(0, this._firstGroup);
        pass.dispatchWorkgroups(Math.ceil(this.texture.width / 8), Math.ceil(this.texture.height / 8));
        pass.setPipeline(this._down);
        for (let m = 1; m < this.mips; m++) {
            pass.setBindGroup(0, this._downGroups[m - 1]);
            pass.dispatchWorkgroups(Math.ceil(Math.max(1, this.texture.width >> m) / 8), Math.ceil(Math.max(1, this.texture.height >> m) / 8));
        }
        pass.end();
        this._built = { clip: Float32Array.from(clip), camera: [...camera] };
    }

    /** Once a frame, before consumers test: the last build's camera against this one. Off after a jump. */
    frame(cameraNow) {
        for (const t of this._retired?.splice(0) ?? []) t.destroy();
        const f = this._data;
        f.fill(0);
        const b = this._built;
        if (b) {
            const off = [0, 1, 2].map(i => cameraNow[i] - b.camera[i]);
            f.set(b.clip, 0);
            f.set([...off, Math.hypot(...off) < 30 ? 1 : 0], 16);
            f.set([this.texture.width, this.texture.height, this.mips, 0], 20);
        }
        this.device.queue.writeBuffer(this.buffer, 0, f);
        return !!b;
    }

    destroy() { this.texture?.destroy(); this.buffer?.destroy(); }
}
