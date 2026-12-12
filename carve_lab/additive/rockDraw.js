// Draws rocks as instances: one draw per piece and level of detail. The shader
// is added to the lab's terrain module, for its lighting, fog and ground colours.

import { GROUND } from './rockPlacement.js';

export const INSTANCE_BYTES = 64;
export const GROUND_FLOATS = GROUND * GROUND;

export const ROCK_DRAW_WGSL = /* wgsl */`
struct RockInstance {
    at: vec3<f32>, scale: f32,          // origin relative to the camera
    x: vec3<f32>, seed: f32,            // its axes
    y: vec3<f32>, ground: u32,          // and where its ground heights start
    reach: vec2<f32>, mesh: u32, lod: u32,
}
struct RockMesh { lo: vec3<f32>, unit: f32, bed: f32, kind: f32, pad0: f32, pad1: f32 }
struct RockStyle { theme: f32, grass: f32, mode: f32, pad: f32 }
@group(2) @binding(0) var<storage, read> rockInstances: array<RockInstance>;
@group(2) @binding(1) var<storage, read> rockMeshes: array<RockMesh>;
@group(2) @binding(2) var<storage, read> rockVertices: array<u32>;
@group(2) @binding(3) var<storage, read> rockGround: array<f32>;
@group(2) @binding(4) var<uniform> rockStyle: RockStyle;

struct RockOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) rel: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) own: vec4<f32>,            // in the rock's coordinates; height over the ground
    @location(3) parts: vec3<f32>,          // openness, soil, tint
    @location(4) @interpolate(flat) info: vec2<u32>,   // instance, mesh
}

// Height of the ground in the rock's coordinates.
fn groundUnder(r: RockInstance, own: vec2<f32>) -> f32 {
    let g = clamp((own / r.reach * 0.5 + 0.5) * ${GROUND - 1}.0, vec2<f32>(0.0), vec2<f32>(${GROUND - 1}.0 - 0.001));
    let i = vec2<u32>(g);
    let f = fract(g);
    let a = r.ground + i.y * ${GROUND}u + i.x;
    let b = a + ${GROUND}u;
    return mix(mix(rockGround[a], rockGround[a + 1u], f.x), mix(rockGround[b], rockGround[b + 1u], f.x), f.y);
}

@vertex
fn vsRock(@builtin(vertex_index) index: u32, @builtin(instance_index) instance: u32) -> RockOut {
    let r = rockInstances[instance];
    let mesh = rockMeshes[r.mesh];
    let w = vec3<u32>(rockVertices[index * 3u], rockVertices[index * 3u + 1u], rockVertices[index * 3u + 2u]);
    let own = mesh.lo + vec3<f32>(f32(w.x & 0xffffu), f32(w.x >> 16u), f32(w.y & 0xffffu)) * mesh.unit;
    // The foot follows the ground: the lower part slides up or down with it. Rock goes straight down there, so only the
    // earth around it changes shape. Further up it is stretched less and less, over a height that keeps it in order.
    let ground = groundUnder(r, own.xy);
    var slide = ground * (1.0 - smoothstep(0.35, 0.9 + 2.4 * abs(ground), own.z));
    if (mesh.kind > 3.5) { slide = 0.0; }      // loose blocks have no foot
    let at = own + vec3<f32>(0.0, 0.0, slide);
    let axes = mat3x3<f32>(r.x, r.y, cross(r.x, r.y));
    var out: RockOut;
    out.rel = r.at + axes * (at * r.scale);
    out.clip = toClip(out.rel);
    out.normal = axes * octDecode(vec2<f32>(f32(w.z & 4095u), f32((w.z >> 12u) & 4095u)) / 4095.0 * 2.0 - 1.0);
    out.own = vec4<f32>(own, (at.z - ground) * r.scale);
    out.parts = vec3<f32>(f32((w.y >> 16u) & 255u), f32(w.y >> 24u), f32(w.z >> 24u)) / 255.0;
    out.info = vec2<u32>(instance, r.mesh);
    return out;
}

fn rockRoughness(q: vec3<f32>, footprint: f32) -> f32 {
    // Coarse and fine patches: some faces are broken, others worn.
    let worn = 0.35 + 0.65 * smoothstep(-0.2, 0.4, noise3(q * 0.6 + 3.0));
    return worn * (0.045 * noise3(q * 1.9) * bandLimit(0.53, footprint) + 0.02 * noise3(q * vec3<f32>(4.3, 4.3, 6.1)) * bandLimit(0.2, footprint) + 0.009 * noise3(q * 11.0) * bandLimit(0.09, footprint))
        + 0.003 * noise3(q * 27.0) * bandLimit(0.037, footprint);
}

fn shadeRock(v: RockOut) -> vec3<f32> {
    let geometric = normalize(cross(dpdx(v.rel), dpdy(v.rel)));
    let r = rockInstances[v.info.x];
    let mesh = rockMeshes[v.info.y];
    let q = v.own.xyz * r.scale;
    let footprint = length(fwidth(q));
    let axes = mat3x3<f32>(r.x, r.y, cross(r.x, r.y));
    let up = normalize(uniforms.camera + v.rel);
    let mode = uniforms.debug.x;
    let open = v.parts.x;

    var n = normalize(v.normal);
    if (mode == 2u) { n = select(-geometric, geometric, dot(geometric, v.rel) < 0.0); }
    let smoothUp = dot(n, up);
    // Soil and what grows on it, decided here rather than per vertex.
    let s1 = r.seed * 17.0;
    let blotch = 0.6 * noise3(q * 0.7 + s1) + 0.4 * noise3(q * 2.3 + s1) * bandLimit(0.43, footprint);
    let soil = smoothstep(0.44, 0.56, v.parts.y + 0.1 * blotch);
    let above = v.own.w;

    // Earth at the foot lies as the ground does: it takes the ground's normal where it meets it.
    let h = 0.25 * r.reach.x;
    let tilt = vec2<f32>(groundUnder(r, v.own.xy + vec2<f32>(h, 0.0)) - groundUnder(r, v.own.xy - vec2<f32>(h, 0.0)), groundUnder(r, v.own.xy + vec2<f32>(0.0, h)) - groundUnder(r, v.own.xy - vec2<f32>(0.0, h))) / (2.0 * h);
    let below = normalize(axes * vec3<f32>(-tilt, 1.0));
    let low = soil * (1.0 - smoothstep(0.08, 0.5, above));
    if (mode != 2u) { n = normalize(mix(n, below, 0.9 * low)); }

    // Relief finer than the mesh, where it can be seen.
    if (mode != 2u && footprint < 0.28) {
        let e = 0.025;
        let here = rockRoughness(q + s1, footprint);
        let d = vec3<f32>(rockRoughness(q + s1 + vec3<f32>(e, 0.0, 0.0), footprint), rockRoughness(q + s1 + vec3<f32>(0.0, e, 0.0), footprint), rockRoughness(q + s1 + vec3<f32>(0.0, 0.0, e), footprint)) - here;
        let slope = axes * (d / e);
        n = normalize(n - (1.0 - 0.85 * soil) * mix(1.15, 0.8, smoothstep(0.6, 0.95, smoothUp)) * (slope - n * dot(slope, n)));
    }

    // Rock: each block a little different, speckled, stained under ledges.
    let grain = noise3(q * 9.0 + s1) * bandLimit(0.11, footprint);
    let mottle = 0.5 * noise3(q * 0.9 + s1) + 0.35 * noise3(q * 3.1 + s1) * bandLimit(0.32, footprint);
    let tone = clamp(0.5 + 0.5 * (v.parts.z - 0.5) + 0.35 * mottle + 0.16 * grain, 0.0, 1.0);
    var rock = mix(vec3<f32>(0.115, 0.112, 0.108), vec3<f32>(0.31, 0.298, 0.278), tone);
    if (rockStyle.theme > 0.5) { rock = mix(vec3<f32>(0.15, 0.09, 0.06), vec3<f32>(0.38, 0.28, 0.19), tone); }
    let stain = smoothstep(0.1, 0.7, noise3(vec3<f32>(q.xy * 1.7, q.z * 0.22) + s1)) * smoothstep(0.75, 0.2, smoothUp);
    rock *= 1.0 - 0.38 * stain;
    // Lichen on what the weather reaches, in patches with sharp edges; moss in the corners below.
    let patchy = noise3(q * 1.25 + s1 + 40.0) + 0.5 * noise3(q * 4.7 + s1) * bandLimit(0.21, footprint);
    let lichen = smoothstep(0.34, 0.46, patchy) * smoothstep(0.35, 0.8, open) * smoothstep(-0.1, 0.5, smoothUp);
    rock = mix(rock, mix(vec3<f32>(0.36, 0.37, 0.29), vec3<f32>(0.33, 0.29, 0.13), step(0.2, noise3(q * 0.45 + s1))), 0.55 * lichen);
    rock *= mix(0.72, 1.0, smoothstep(0.1, 0.6, open));

    // Ground: the terrain's own colours, and bare earth where it gets thin.
    let flat = groundAlbedo(normalize(mix(up, below, 1.0 - smoothstep(0.35, 1.1, above))), up, length(uniforms.camera + v.rel) - uniforms.planetRadius, vec2<f32>(0.0));
    let earth = vec3<f32>(0.125, 0.092, 0.06) * (1.0 + 0.35 * blotch);
    let thick = smoothstep(0.62, 0.95, v.parts.y + 0.18 * blotch) * smoothstep(0.72, 0.9, smoothUp);
    let turf = flat * (1.0 + 0.22 * blotch * (1.0 - low));
    var albedo = mix(rock, mix(earth, turf, max(rockStyle.grass * thick, low)), soil);
    let moss = smoothstep(0.15, 0.6, blotch + 0.25) * smoothstep(0.6, 0.9, smoothUp) * smoothstep(0.95, 0.5, open) * (1.0 - soil);
    albedo = mix(albedo, flat * 0.75, 0.6 * moss * rockStyle.grass);
    // At the foot earth and grass climb a little way up.
    let foot = 1.0 - smoothstep(0.05, 0.42, above + 0.22 * blotch - 0.12 * smoothUp);
    albedo = mix(albedo, mix(earth, flat, smoothstep(0.25, 0.75, smoothUp)), foot * (1.0 - soil));
    // Snow lies where it lies on the terrain.
    let height = length(uniforms.camera + v.rel) - uniforms.planetRadius;
    albedo = mix(albedo, vec3<f32>(0.80, 0.82, 0.86), smoothstep(2600.0, 3000.0, height + 60.0 * blotch) * smoothstep(0.55, 0.8, smoothUp));

    if (mode == 3u) { albedo = depthColor(r.lod + 2u) * 0.6; }
    if (mode == 6u) { albedo = mix(vec3<f32>(0.85, 0.45, 0.15), vec3<f32>(0.2, 0.55, 0.3), soil) * 0.8; }
    if (mode == 7u) { albedo = 0.15 + 0.6 * hash3u(v.info.y); }
    let shade = mix(mix(0.16, 1.0, open) * mix(0.65, 1.0, smoothstep(0.0, 1.2, above)), 1.0, 0.7 * low);
    return foggedColor(litOpen(albedo, n, up, shade), v.rel);
}

@fragment
fn fsRock(v: RockOut) -> @location(0) vec4<f32> {
    let color = shadeRock(v);
    if (uniforms.debug.x == 5u) { return vec4<f32>(0.5, 0.5, 0.5, 1.0); }
    return vec4<f32>(tonemap(color), 1.0);
}
`;

export class RockRenderer {
    /**
     * @param {GPUDevice} device
     * @param {string} format
     * @param {object} o
     * @param {GPUShaderModule} o.module         the terrain's, with ROCK_DRAW_WGSL in it
     * @param {GPUBindGroupLayout} o.terrainLayout   and its first bind group's layout
     * @param {import('./rockLibrary.js').RockLibrary} o.library
     */
    constructor(device, format, { module, terrainLayout, library, maxInstances = 24576 }) {
        Object.assign(this, { device, library, maxInstances });
        const V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT, U = GPUBufferUsage, read = { type: 'read-only-storage' };
        const none = device.createBindGroupLayout({ label: 'lab rocks: unused', entries: [] });
        this.none = device.createBindGroup({ layout: none, entries: [] });
        this.layout = device.createBindGroupLayout({ label: 'lab rocks', entries: [
            { binding: 0, visibility: V | F, buffer: read }, { binding: 1, visibility: V | F, buffer: read }, { binding: 2, visibility: V, buffer: read },
            { binding: 3, visibility: V | F, buffer: read }, { binding: 4, visibility: F, buffer: { type: 'uniform' } }] });
        this.pipeline = device.createRenderPipeline({
            label: 'lab rocks',
            layout: device.createPipelineLayout({ bindGroupLayouts: [terrainLayout, none, this.layout] }),
            vertex: { module, entryPoint: 'vsRock' },
            fragment: { module, entryPoint: 'fsRock', targets: [{ format }] },
            primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
            depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
        });
        this.instances = device.createBuffer({ label: 'lab rock instances', size: maxInstances * INSTANCE_BYTES, usage: U.STORAGE | U.COPY_DST });
        this.ground = device.createBuffer({ label: 'lab rock ground', size: maxInstances * GROUND_FLOATS * 4, usage: U.STORAGE | U.COPY_DST });
        this.style = device.createBuffer({ label: 'lab rock style', size: 16, usage: U.UNIFORM | U.COPY_DST });
        this._version = -1;
    }

    /** @param {object} list   rocks.js frame(): instances in draw order and the draws */
    draw(pass, terrainGroup, list, style) {
        const { library, device } = this;
        if (!list?.draws.length || !library.vertices) return;
        if (this._version !== library.version) {
            this._version = library.version;
            this.group = device.createBindGroup({ layout: this.layout, entries: [this.instances, library.records, library.vertices, this.ground, this.style].map((buffer, binding) => ({ binding, resource: { buffer } })) });
        }
        device.queue.writeBuffer(this.instances, 0, list.data, 0, list.count * INSTANCE_BYTES);
        device.queue.writeBuffer(this.style, 0, new Float32Array([style.theme, style.grass ? 1 : 0, 0, 0]));
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, terrainGroup);
        pass.setBindGroup(1, this.none);
        pass.setBindGroup(2, this.group);
        pass.setIndexBuffer(library.indices, 'uint32');
        for (const d of list.draws) pass.drawIndexed(d.mesh.indexCount, d.count, d.mesh.firstIndex, d.mesh.firstVertex, d.first);
    }
}
