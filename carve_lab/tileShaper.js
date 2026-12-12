// Changes tile heights after generation, in two steps:
//
//   generated  -> ground   the stand-in landform, once per tile (landform.js)
//   ground     -> height   the current feature, as far as a heightfield can
//                          show it: its uppermost surface
//
// Features are measured from the ground and meshed against it. Height is what
// is drawn. The second step is redone when the feature changes, without
// generating anything. It only concerns tiles no finer than the carve depth:
// finer ones are drawn with the hole cut, and the mesh has the real shape.

import { CUBE_POINT_WGSL } from '../core/renderer/terrain/shaders/webgpu/terrainChunkVertexShaderBuilder.js';
import { buildFeatureWGSL, ORIGINAL_GROUND_WGSL } from './insert/insertMesh.wgsl.js';
import { LANDFORM_WGSL, packLandform, packLandformInfo } from './landform.js';

const STEP = 256;
export const SHAPE_BYTES = 96;
/** Texels per side of the change, one more than the tile all around: normals need the neighbours. */
const EDGE = (size) => size + 2;

const SHAPE_WGSL = /* wgsl */`
struct Shape {
    uv: vec2<f32>, uvSize: f32, face: i32,          // the tile on its face
    origin: vec2<f32>, texel: f32, heightScale: f32,    // its first texel and their spacing, metres (from the patch's corner, or the feature's centre)
    groundOffset: u32, groundW: i32, groundH: i32, groundStep: f32,
    groundX: f32, groundY: f32, below: f32, above: f32,
    halfX: f32, halfY: f32, anchorHeight: f32, samples: i32,
    pad: vec4<f32>,
}
@group(0) @binding(0) var<uniform> build: Shape;
`;

export function buildLandformDeltaWGSL(size = 128) {
    return /* wgsl */`
${SHAPE_WGSL}
${LANDFORM_WGSL}
@group(0) @binding(4) var<storage, read_write> delta: array<f32>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    if (any(id.xy >= vec2<u32>(${EDGE(size)}u))) { return; }
    delta[id.y * ${EDGE(size)}u + id.x] = landformDelta(build.origin + (vec2<f32>(id.xy) - 1.0) * build.texel, build.texel);
}
`;
}

/** The feature's uppermost surface over every texel, as a change from the ground. */
export function buildFeatureDeltaWGSL(generator, size = 128) {
    return /* wgsl */`
${SHAPE_WGSL}
@group(0) @binding(1) var<uniform> feature: FeatureParams;
@group(0) @binding(2) var<storage, read> featureData: array<f32>;
@group(0) @binding(3) var groundTexture: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> delta: array<f32>;
${buildFeatureWGSL(generator)}
${ORIGINAL_GROUND_WGSL}

fn solidAt(xy: vec2<f32>, z: f32, ground: f32, drawn: f32, cell: f32) -> f32 {
    var p: FeaturePoint;
    p.pos = vec3<f32>(xy, z);
    p.ground = ground;
    p.above = z - drawn;
    p.bed = bedZero(xy) - z;
    p.cell = cell;
    return featureSolid(p);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    if (any(id.xy >= vec2<u32>(${EDGE(size)}u))) { return; }
    let at = id.y * ${EDGE(size)}u + id.x;
    delta[at] = 0.0;
    let centre = build.origin + (vec2<f32>(id.xy) - 1.0) * build.texel;
    let half = vec2<f32>(build.halfX, build.halfY);
    if (any(abs(centre) > half + build.texel)) { return; }
    let texel = clamp(vec2<i32>(id.xy) - 1, vec2<i32>(0), vec2<i32>(${size - 1}));
    let fine = textureLoad(groundTexture, texel, 0).r * build.heightScale - build.anchorHeight - originalGround(centre);

    // Averaged over the texel: a gorge narrower than one becomes a shallower dent, not a trench that comes and goes.
    // Few samples: each texel works through them one after another.
    let n = build.samples;
    let cell = build.texel / f32(n);
    var sum = 0.0;
    for (var s = 0; s < n * n; s++) {
        let xy = centre + (vec2<f32>(f32(s % n), f32(s / n)) + 0.5 - 0.5 * f32(n)) * cell;
        if (any(abs(xy) > half)) { continue; }
        let ground = originalGround(xy);
        let drawn = ground + fine;
        if (solidAt(xy, drawn - 0.2, ground, drawn, cell) < 0.0 && solidAt(xy, drawn + 0.2, ground, drawn, cell) > 0.0) { continue; }
        let top = drawn + build.above;
        let step = (build.above + build.below + 2.0) / 20.0;
        var z = top;
        for (var k = 0; k < 20 && solidAt(xy, z, ground, drawn, cell) > 0.0; k++) { z -= step; }
        var lo = z;
        var hi = z + step;
        for (var k = 0; k < 5; k++) {
            let m = 0.5 * (lo + hi);
            if (solidAt(xy, m, ground, drawn, cell) > 0.0) { hi = m; } else { lo = m; }
        }
        sum += lo - drawn;
    }
    delta[at] = sum / f32(n * n);
}
`;
}

/** Adds the change to heights and turns the normals with it. */
export function buildApplyDeltaWGSL(size = 128, normalFormat = 'rgba8unorm') {
    return /* wgsl */`
${SHAPE_WGSL}
@group(0) @binding(1) var heightIn: texture_2d<f32>;
@group(0) @binding(2) var normalIn: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> delta: array<f32>;
@group(0) @binding(4) var heightOut: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var normalOut: texture_storage_2d<${normalFormat}, write>;
${CUBE_POINT_WGSL}

fn changeAt(x: u32, y: u32) -> f32 { return delta[y * ${EDGE(size)}u + x]; }

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    if (any(id.xy >= vec2<u32>(${size}u))) { return; }
    let x = id.x + 1u;
    let y = id.y + 1u;
    let height = textureLoad(heightIn, id.xy, 0).r;
    textureStore(heightOut, id.xy, vec4<f32>(height + changeAt(x, y) / build.heightScale, 0.0, 0.0, 0.0));

    // The generator's normals: hemisphere-octahedral in a frame built from the up direction (labTerrain.wgsl.js).
    let stored = textureLoad(normalIn, id.xy, 0);
    let e = stored.rg * 2.0 - 1.0;
    let uv = build.uv + vec2<f32>(id.xy) / ${size - 1}.0 * build.uvSize;
    let c = getCubePoint(build.face, uv);
    let up = normalize(c);
    var reference = vec3<f32>(0.0, 1.0, 0.0);
    if (abs(dot(up, reference)) > 0.99) { reference = vec3<f32>(1.0, 0.0, 0.0); }
    let tangent = normalize(cross(up, reference));
    let bitangent = normalize(cross(up, tangent));
    let local = normalize(vec3<f32>(e, 1.0 - abs(e.x) - abs(e.y)));
    let n = tangent * local.x + bitangent * local.y + up * max(local.z, 0.02);

    // A surface's normal is its up minus its gradient: add the change's gradient along the face's axes.
    let eu = normalize(getCubePoint(build.face, vec2<f32>(1.0, 0.5)) - getCubePoint(build.face, vec2<f32>(0.5, 0.5)));
    let ev = normalize(getCubePoint(build.face, vec2<f32>(0.5, 1.0)) - getCubePoint(build.face, vec2<f32>(0.5, 0.5)));
    let tu = (eu - up * dot(up, eu)) / length(c);
    let tv = (ev - up * dot(up, ev)) / length(c);
    let d = vec2<f32>(changeAt(x + 1u, y) - changeAt(x - 1u, y), changeAt(x, y + 1u) - changeAt(x, y - 1u)) / (2.0 * build.texel);
    let uu = dot(tu, tu);
    let uw = dot(tu, tv);
    let ww = dot(tv, tv);
    let g = (tu * (d.x * ww - d.y * uw) + tv * (d.y * uu - d.x * uw)) / (uu * ww - uw * uw);
    let m = normalize(n / dot(n, up) - g);
    let t = vec3<f32>(dot(m, tangent), dot(m, bitangent), dot(m, up));
    textureStore(normalOut, id.xy, vec4<f32>(t.xy / (abs(t.x) + abs(t.y) + abs(t.z)) * 0.5 + 0.5, stored.ba));
}
`;
}

export class TileShaper {
    constructor(device, { pool, size = 128 }) {
        Object.assign(this, { device, pool, size });
        const U = GPUBufferUsage;
        this.delta = device.createBuffer({ label: 'lab shape change', size: EDGE(size) ** 2 * 4, usage: U.STORAGE });
        const pipeline = (label, code) => device.createComputePipeline({ label: `lab ${label}`, layout: 'auto', compute: { module: device.createShaderModule({ label: `lab ${label}`, code }), entryPoint: 'main' } });
        this.landformPipeline = pipeline('landform', buildLandformDeltaWGSL(size));
        this.applyPipeline = pipeline('apply shape', buildApplyDeltaWGSL(size, pool.formats.normal));
        this.featurePipelines = new Map();      // generator id -> pipeline
        this.createPipeline = pipeline;
        this.landform = null;
        this.shaped = new Map();                // tile key -> { layer, feature } of tiles whose height is not the ground
    }

    /** The landform for tiles copied into the pool from now on; null for none. */
    setLandform(landform, tree) {
        for (const b of this.landform ? [this.landform.data, this.landform.info] : []) b.destroy();
        this.landform = null;
        if (!landform) return;
        const U = GPUBufferUsage, upload = (label, data, usage) => {
            const buffer = this.device.createBuffer({ label: `lab ${label}`, size: data.byteLength, usage: usage | U.COPY_DST });
            this.device.queue.writeBuffer(buffer, 0, data);
            return buffer;
        };
        this.landform = { tree, data: upload('landform data', packLandform(landform), U.STORAGE), info: upload('landform info', packLandformInfo(landform), U.UNIFORM) };
    }

    _uniforms(tree, t, heightScale, origin, extra = null) {
        const data = new ArrayBuffer(SHAPE_BYTES), f = new Float32Array(data), i = new Int32Array(data), grid = 2 ** t.depth, m = tree.fineMeters;
        f.set([t.x / grid, t.y / grid, 1 / grid], 0);
        i[3] = tree.face;
        f.set([(t.x0 - origin.x) * m, (t.y0 - origin.y) * m, (t.x1 - t.x0) * m / (this.size - 1), heightScale], 4);
        extra?.(f, i);
        const buffer = this.device.createBuffer({ label: 'lab shape', size: STEP, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.device.queue.writeBuffer(buffer, 0, data);
        return buffer;
    }

    _group(pipeline, resources) {
        return this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: Object.entries(resources).map(([binding, r]) => ({ binding: Number(binding), resource: r instanceof GPUBuffer ? { buffer: r } : r })),
        });
    }

    _run(pass, pipeline, resources, size) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, this._group(pipeline, resources));
        pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8));
    }

    /** A freshly copied tile: apply the landform to its ground, and let its height be the ground for now. */
    shapeGround(encoder, key, layer, textures, heightScale) {
        const { pool } = this;
        this.shaped.delete(key);
        const used = [];
        if (this.landform) {
            const { tree } = this.landform, [depth, x, y] = key.split('/').map(Number), t = tree.tile(depth, x, y);
            const uniforms = this._uniforms(tree, t, heightScale, { x: tree.bounds.x0, y: tree.bounds.y0 });
            used.push(uniforms);
            const pass = encoder.beginComputePass({ label: 'lab landform' });
            this._run(pass, this.landformPipeline, { 1: this.landform.info, 2: this.landform.data, 4: this.delta, 0: uniforms }, EDGE(this.size));
            const raw = type => textures[type]._gpuTexture.texture.createView();
            this._run(pass, this.applyPipeline, { 0: uniforms, 1: raw('height'), 2: raw('normal'), 3: this.delta, 4: pool.layerView('ground', layer), 5: pool.layerView('groundNormal', layer) }, this.size);
            pass.end();
        }
        pool.copyLayer(encoder, 'ground', 'height', layer);
        pool.copyLayer(encoder, 'groundNormal', 'normal', layer);
        return used;
    }

    /** Tiles whose height should show the feature: those on it no finer than the carve depth. */
    _wanted(feature, tree) {
        const out = [];
        // A landform's own cliffs are in the ground already.
        if (!feature?.hasMesh || !feature.cut || feature.generator.land) return out;
        const b = feature.hole.bounds;
        for (const [key, e] of this.pool.entries) {
            const [depth, x, y] = key.split('/').map(Number);
            if (depth > feature.cut.carveDepth) continue;
            const t = tree.tile(depth, x, y);
            if (t.x0 < b.x1 && t.x1 > b.x0 && t.y0 < b.y1 && t.y1 > b.y0) out.push({ ...t, layer: e.layer });
        }
        return out.sort((a, c) => a.depth - c.depth);
    }

    /**
     * Bring drawn heights in line with the feature, a few tiles per call.
     * @returns {number} tiles still to do
     */
    update(encoder, feature, tree, mesher, heightScale, budget = 2) {
        const wanted = this._wanted(feature, tree), keys = new Set(wanted.map(t => t.key));
        for (const [key, s] of this.shaped) {
            const layer = this.pool.layerOf(key);
            if (keys.has(key) && s.layer === layer) continue;
            if (s.layer === layer) {
                this.pool.copyLayer(encoder, 'ground', 'height', layer);
                this.pool.copyLayer(encoder, 'groundNormal', 'normal', layer);
            }
            this.shaped.delete(key);
        }
        const todo = wanted.filter(t => this.shaped.get(t.key)?.feature !== feature);
        if (!todo.length) return 0;
        const { generator, hole, ground, frame, extent, packed } = feature, gpu = mesher.featureBuffers(feature), { pool } = this, m = tree.fineMeters;
        let pipeline = this.featurePipelines.get(generator.id);
        if (!pipeline) this.featurePipelines.set(generator.id, (pipeline = this.createPipeline(`feature in heightfield (${generator.id})`, buildFeatureDeltaWGSL(generator, this.size))));
        const pass = encoder.beginComputePass({ label: 'lab feature in heightfield' });
        this.retired = (this.retired ?? []).filter(b => { b.destroy(); return false; });
        for (const t of todo.slice(0, budget)) {
            const uniforms = this._uniforms(tree, t, heightScale, feature.centre, (f, i) => {
                // At the carve depth one sample: its mesh takes over from here, and the rim must stay plain.
                const texel = f[6], samples = t.depth === feature.cut.carveDepth ? 1 : Math.min(4, Math.max(1, Math.round(texel / 8)));
                i.set([packed.table.length, ground.width, ground.height], 8);
                f.set([ground.step, ground.x, ground.y, extent.below + feature.groundSlackM, extent.above, hole.width * hole.latticeFine * m / 2, hole.height * hole.latticeFine * m / 2, frame.heightM], 11);
                i[19] = samples;
            });
            this.retired.push(uniforms);
            this._run(pass, pipeline, { 0: uniforms, 1: gpu.uniforms, 2: gpu.data, 3: pool.layerView('ground', t.layer), 4: this.delta }, EDGE(this.size));
            this._run(pass, this.applyPipeline, { 0: uniforms, 1: pool.layerView('ground', t.layer), 2: pool.layerView('groundNormal', t.layer), 3: this.delta, 4: pool.layerView('height', t.layer), 5: pool.layerView('normal', t.layer) }, this.size);
            this.shaped.set(t.key, { layer: t.layer, feature });
        }
        pass.end();
        return Math.max(0, todo.length - budget);
    }
}
