// The forest's air: humid haze among the trees and the sun's shafts through the canopy. A ray march from the camera
// to the scene's depth (to a limit) through the forest's shadow cascades: each step adds sunlight where the sun reaches
// (Henyey-Greenstein, forward) and sky light under the canopy (green-tinted), attenuated by the haze. Its density
// follows the forest about the camera, by direction (forestPlace.wgsl.js counts trees in 8 sectors and 3 rings): thick
// looking into a deep stand, thin looking out past a stand's edge, none outside the forest; it starts a few metres out
// and thins toward the crowns. Composited over the HDR scene: scene * T + inscatter.
import { buildForestShadowWGSL } from './forestShadow.wgsl.js';

export const ATMOSPHERE_DEFAULTS = Object.freeze({
    // Haze extinction deep in a stand (1/m), where it starts (m from the camera), the march's reach (m), steps; the sun's
    // forward scattering, its strength in the shafts, the sky's share and tint under the canopy; height (m over the
    // camera) where the haze starts to thin and is gone (the crowns' air is clearer than the trunks').
    forest: 0.0085, start: 4, reach: 200, steps: 16, anisotropy: 0.72, shafts: 1.25, sky: 0.12,
    skyTint: [0.78, 0.96, 0.74], thinFrom: 10, thinTo: 28,
});
const FLOATS = 56;

const WGSL = /* wgsl */`
struct AtmosphereFrame {
    invClip: mat4x4<f32>,
    sunDir: vec4<f32>, sun: vec4<f32>, ambient: vec4<f32>,
    params: vec4<f32>,   // extinction deep in a stand, start (m), reach (m), steps
    look: vec4<f32>,     // anisotropy, shafts, sky share, frame index
    size: vec4<f32>,     // width, height
    up: vec4<f32>,       // the camera's up, thinning from (m)
    east: vec4<f32>,     // its east (sector 0), thinning to (m)
    tint: vec4<f32>,     // the sky's tint under the canopy
};
@group(0) @binding(0) var<uniform> atm: AtmosphereFrame;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(0) @binding(5) var<storage, read> ambience: array<f32>;
${buildForestShadowWGSL({ frame: [0, 2], map: [0, 3], sampler: [0, 4] })}

struct VOut { @builtin(position) p: vec4<f32>, @location(0) ndc: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
    let c = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
    var o: VOut; o.p = vec4<f32>(c[i], 0.0, 1.0); o.ndc = c[i]; return o;
}
fn ign(p: vec2<f32>, frame: f32) -> f32 {
    let q = p + 5.588238 * frame;
    return fract(52.9829189 * fract(dot(q, vec2<f32>(0.06711056, 0.00583715))));
}
@fragment fn fs(i: VOut) -> @location(0) vec4<f32> {
    let among = ambience[0];
    if (atm.params.x <= 1e-5 || among < 0.02) { discard; }
    // Half resolution: the nearest of the four full-resolution depths (no haze over a trunk's edge).
    let full = vec2<i32>(textureDimensions(sceneDepth)) - 1;
    let px = vec2<i32>(i.p.xy) * 2;
    var depth = 1.0;
    for (var k = 0; k < 4; k++) { depth = min(depth, textureLoad(sceneDepth, min(px + vec2<i32>(k & 1, k >> 1), full), 0)); }
    let ndc = vec2<f32>(i.ndc.x, i.ndc.y);
    let far = atm.invClip * vec4<f32>(ndc, depth, 1.0);
    let farRel = far.xyz / far.w;
    var dist = length(farRel);
    if (depth >= 1.0) { dist = atm.params.z; }
    let dir = normalize((atm.invClip * vec4<f32>(ndc, 0.5, 1.0)).xyz / (atm.invClip * vec4<f32>(ndc, 0.5, 1.0)).w);
    // This direction's enclosure (sectors about the camera's up, interpolated; straight up or down: their mean).
    let up = atm.up.xyz;
    let east = atm.east.xyz;
    let north = cross(up, east);
    let dh = dir - up * dot(dir, up);
    var enclosed = 0.0;
    for (var s = 1u; s <= 8u; s++) { enclosed += ambience[s] * 0.125; }
    if (length(dh) > 1e-3) {
        let fs = (atan2(dot(dh, north), dot(dh, east)) / 6.2831853 + 0.5) * 8.0 - 0.5;
        let i0 = (i32(floor(fs)) % 8 + 8) % 8;
        let flat = mix(ambience[1u + u32(i0)], ambience[1u + u32((i0 + 1) % 8)], fs - floor(fs));
        enclosed = mix(enclosed, flat, saturate(length(dh) * 1.4));
    }
    let sigma = atm.params.x * among * enclosed;
    if (sigma <= 1e-6) { discard; }
    let start = atm.params.y;
    let reach = min(dist, atm.params.z);
    if (reach <= start) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    let steps = i32(atm.params.w);
    let dt = (reach - start) / f32(steps);
    let jitter = ign(i.p.xy, atm.look.w);
    let cosT = dot(dir, atm.sunDir.xyz);
    let g = atm.look.x;
    let hg = (1.0 - g * g) / (4.0 * 3.14159 * pow(max(1.0 + g * g - 2.0 * g * cosT, 1e-4), 1.5));
    let sunPhase = mix(0.0796, hg, 0.85) * atm.look.y;
    let skyLight = atm.ambient.rgb * atm.look.z * atm.tint.rgb;
    var T = 1.0;
    var inscatter = vec3<f32>(0.0);
    for (var k = 0; k < steps; k++) {
        let t = start + (f32(k) + jitter) * dt;
        let x = dir * t;
        // Thinner toward the crowns (height over the camera, which stands near the ground among trees).
        let thin = 1.0 - smoothstep(atm.up.w, atm.east.w, dot(x, up));
        let stepT = exp(-sigma * thin * dt);
        let vis = forestShadowAir(x);
        let lin = atm.sun.rgb * vis * sunPhase + skyLight;
        inscatter += T * lin * (1.0 - stepT);
        T *= stepT;
    }
    return vec4<f32>(inscatter, T);
}
`;
const COMPOSITE_WGSL = /* wgsl */`
@group(0) @binding(0) var air: texture_2d<f32>;
@group(0) @binding(1) var airSampler: sampler;
struct VOut { @builtin(position) p: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
    let c = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
    var o: VOut; o.p = vec4<f32>(c[i], 0.0, 1.0); o.uv = vec2<f32>(c[i].x * 0.5 + 0.5, 0.5 - c[i].y * 0.5); return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4<f32> { return textureSampleLevel(air, airSampler, i.uv, 0.0); }
`;

const invert = m => {
    const inv = new Float64Array(16);
    inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
    inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
    inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
    inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
    inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
    inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
    inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
    inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
    inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
    inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
    inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
    inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
    inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
    inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
    inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
    inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
    const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
    return Float32Array.from(inv, x => x / (det || 1));
};

export class ForestAtmosphere {
    /** shadowResources: [frame buffer, map view, comparison sampler]; ambience: the forest's smoothed presence (storage). */
    constructor(device, { format, shadowResources, ambience, config = {} }) {
        this.device = device;
        this.config = { ...ATMOSPHERE_DEFAULTS, ...config };
        this._data = new Float32Array(FLOATS);
        this._buffer = device.createBuffer({ label: 'Forest air frame', size: FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this._shadow = shadowResources;
        this._ambience = ambience;
        const F = GPUShaderStage.FRAGMENT;
        this._layout = device.createBindGroupLayout({ label: 'Forest air', entries: [
            { binding: 0, visibility: F, buffer: { type: 'uniform' } }, { binding: 1, visibility: F, texture: { sampleType: 'depth' } },
            { binding: 2, visibility: F, buffer: { type: 'uniform' } }, { binding: 3, visibility: F, texture: { sampleType: 'depth' } },
            { binding: 4, visibility: F, sampler: { type: 'comparison' } }, { binding: 5, visibility: F, buffer: { type: 'read-only-storage' } }] });
        const module = device.createShaderModule({ label: 'Forest air', code: WGSL });
        this._pipeline = device.createRenderPipeline({ label: 'Forest air', layout: device.createPipelineLayout({ bindGroupLayouts: [this._layout] }),
            vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
            primitive: { topology: 'triangle-list' } });
        const composite = device.createShaderModule({ label: 'Forest air composite', code: COMPOSITE_WGSL });
        this._compositeLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: F, texture: { sampleType: 'float' } }, { binding: 1, visibility: F, sampler: { type: 'filtering' } }] });
        this._composite = device.createRenderPipeline({ label: 'Forest air composite', layout: device.createPipelineLayout({ bindGroupLayouts: [this._compositeLayout] }),
            vertex: { module: composite, entryPoint: 'vs' },
            fragment: { module: composite, entryPoint: 'fs', targets: [{ format, blend: {
                color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
                alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } }] },
            primitive: { topology: 'triangle-list' } });
        this._sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
        this._read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        this.active = true;
        this._frame = 0;
    }

    /** Per frame, from ForestPass.compute: the camera-relative clip and the light. */
    update({ clip, sun, sunColor, ambient, up = [0, 1, 0], east = [1, 0, 0] }) {
        const c = this.config, f = this._data;
        f.fill(0);
        f.set(invert(clip), 0);
        f.set([...sun, 0], 16); f.set([...sunColor, 0], 20); f.set([...ambient, 0], 24);
        f.set([c.forest, c.start, c.reach, c.steps], 28);
        f.set([...up, c.thinFrom], 40); f.set([...east, c.thinTo], 44); f.set([...c.skyTint, 0], 48);
        f.set([c.anisotropy, c.shafts, c.sky, (this._frame++) % 64], 32);
        this.device.queue.writeBuffer(this._buffer, 0, f);
        this._ready = true;
    }

    render(encoder, { colorView, depthView, width, height }) {
        if (!this._ready || !colorView || !depthView) return;
        // Now and then, whether any forest stands about the camera (no air to march otherwise).
        if (this._frame % 30 === 1 && !this._reading) {
            this._reading = true;
            encoder.copyBufferToBuffer(this._ambience, 0, this._read, 0, 16);
            this._pendingRead = true;
        }
        if (!this.active) return;
        const w = Math.max(1, Math.ceil(width / 2)), h = Math.max(1, Math.ceil(height / 2));
        if (!this._half || this._half.width !== w || this._half.height !== h) {
            this._half?.destroy();
            this._half = this.device.createTexture({ label: 'Forest air (half)', size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
            this._halfView = this._half.createView();
            this._compositeGroup = this.device.createBindGroup({ layout: this._compositeLayout, entries: [{ binding: 0, resource: this._halfView }, { binding: 1, resource: this._sampler }] });
        }
        if (this._depthOf !== depthView) {
            this._depthOf = depthView;
            this._group = this.device.createBindGroup({ layout: this._layout, entries: [
                { buffer: this._buffer }, depthView, { buffer: this._shadow[0] }, this._shadow[1], this._shadow[2], { buffer: this._ambience },
            ].map((resource, binding) => ({ binding, resource })) });
        }
        const march = encoder.beginRenderPass({ label: 'Forest air', colorAttachments: [{ view: this._halfView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
        march.setPipeline(this._pipeline);
        march.setBindGroup(0, this._group);
        march.draw(3);
        march.end();
        const comp = encoder.beginRenderPass({ label: 'Forest air composite', colorAttachments: [{ view: colorView, loadOp: 'load', storeOp: 'store' }] });
        comp.setPipeline(this._composite);
        comp.setBindGroup(0, this._compositeGroup);
        comp.draw(3);
        comp.end();
    }

    /** After the frame's submit: finish a presence readback. */
    afterSubmit() {
        if (!this._pendingRead) return;
        this._pendingRead = false;
        this._read.mapAsync(GPUMapMode.READ).then(() => {
            this.active = new Float32Array(this._read.getMappedRange())[0] > 0.02;
            this._read.unmap();
        }).catch(() => {}).finally(() => { this._reading = false; });
    }

    destroy() { this._buffer.destroy(); this._half?.destroy(); this._read?.destroy(); }
}

/** The air's march shader, for validation in tests. */
export const FOREST_AIR_WGSL = WGSL;
