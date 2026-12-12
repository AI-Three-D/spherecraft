// @ts-nocheck
// The ground layer's props (ECOLOGY_FOUNDATION_PLAN.md F10): mushrooms, stones, boulders, fallen logs, stumps and
// anthills under each stand, from its ecosystem's densities in the registry (ecology.json: rocks, deadfall, fungi,
// fauna). Instanced meshes in shared buffers (propMeshes.js); scattered each frame over the grass's patches by
// propsMain (groundProps.wgsl.js, in the grass's compute module) into one indirect draw per mesh and level of detail.

import { buildPropMeshes, PROP_LODS, PROP_MESHES, PROP_VERTEX_BYTES } from './propMeshes.js';
import { buildPropsDrawWGSL, PROP_CAP, PROP_INSTANCE_BYTES, PROP_STANDS } from './groundProps.wgsl.js';

/** Bytes of the props table (a header, three vec4 per stand). */
export const PROP_TABLE_BYTES = 16 * (1 + 3 * PROP_STANDS);
/** Bark a registry may name (deadfall.bark), as groundProps.wgsl.js barkAlbedo paints them. */
export const PROP_BARK = Object.freeze({ spruce: 0, pine: 1, birch: 2, beech: 3, oak: 4, tropical: 5, bleached: 6 });
/** Mushrooms a registry may name (fungi.kinds), in propMeshes.js order from the bolete. */
export const PROP_FUNGI = Object.freeze({ bolete: 0, 'fly-agaric': 1, chanterelle: 2, russula: 3 });

const density = x => (Number.isFinite(x) && x > 0 ? x : 0);
// The kinds named, as bits of a mask (all of them when none are named).
const maskOf = (names, table) => {
    const known = (Array.isArray(names) ? names : []).map(n => table[n]).filter(b => b !== undefined);
    return (known.length ? known : Object.values(table)).reduce((m, b) => m | (1 << b), 0);
};

/**
 * The props table from a compiled registry: per stand with trees, and per stand of an ecosystem with none (an open
 * community: a mire, a desert's scrub), its ecosystem's densities per square metre: mushrooms (fungi.mushrooms), stones
 * and boulders (rocks), logs and stumps (deadfall), mounds (fauna.anthills or fauna.termiteMounds), cacti
 * (succulents.cacti); and its kinds: deadfall.bark (PROP_BARK names; a stand's own deadfall.bark first), fungi.kinds
 * (PROP_FUNGI names).
 */
export function buildPropTable(compiled) {
    const data = new ArrayBuffer(PROP_TABLE_BYTES);
    const u = new Uint32Array(data), f = new Float32Array(data);
    let stands = 0;
    for (const eco of compiled?.ecosystems ?? []) {
        const x = eco.extra ?? {};
        const ants = density(x.fauna?.anthills), termites = density(x.fauna?.termiteMounds);
        const row = [density(x.fungi?.mushrooms), density(eco.rocks?.stones), density(eco.rocks?.boulders),
            density(eco.deadfall?.logs), density(eco.deadfall?.stumps), ants + termites, density(x.succulents?.cacti)];
        if (!row.some(v => v > 0)) continue;
        // (A forest's clearings keep to its stands of trees; an ecosystem without trees has its props everywhere.)
        const open = !eco.stands.some(s => s.trees?.length);
        const kinds = [maskOf(eco.deadfall?.bark, PROP_BARK), maskOf(x.fungi?.kinds, PROP_FUNGI), termites > ants ? 1 : 0, open ? 1 : 0];
        for (const stand of eco.stands) {
            if (stands >= PROP_STANDS) break;
            if (!stand.trees?.length && !open) continue;
            const o = 4 * (1 + 3 * stands);
            f.set([stand.numericId, row[0], row[1], row[2], row[3], row[4], row[5], row[6]], o);
            // A stand may name its own deadfall's bark (its trees': an oak-pine wood's logs are oak and pine).
            const standBark = stand.extra?.deadfall?.bark;
            u.set(standBark ? [maskOf(standBark, PROP_BARK), ...kinds.slice(1)] : kinds, o + 8);
            stands++;
        }
    }
    u.set([stands, 0, 0, 0], 0);
    return { data, stands };
}

export class GroundProps {
    /** o: device, backend, ecology (EcologyField), frameWGSL (the grass's Frame struct). */
    constructor(o) {
        Object.assign(this, o);
        this.enabled = true;
        this._ready = false;
    }

    /**
     * module: the grass's compute module (with propsMain); groundLayout: its ground bind group layout; buffers: frame,
     * patches, control, groundFrame (the grass's), loaded and visible (the quadtree's tile tables).
     */
    async initialize({ module, groundLayout, frame, patches, control, groundFrame, loaded, visible, community }) {
        const { device } = this;
        const U = GPUBufferUsage;
        const meshes = buildPropMeshes();
        this.meshes = meshes;
        const buffer = (label, size, usage) => device.createBuffer({ label: `Ground props ${label}`, size, usage });
        this._vertices = buffer('vertices', meshes.vertices.byteLength, U.VERTEX | U.COPY_DST);
        device.queue.writeBuffer(this._vertices, 0, meshes.vertices);
        this._indices = buffer('indices', meshes.indices.byteLength, U.INDEX | U.COPY_DST);
        device.queue.writeBuffer(this._indices, 0, meshes.indices);
        const regions = PROP_MESHES.length * PROP_LODS;
        this._instances = buffer('instances', regions * PROP_CAP * PROP_INSTANCE_BYTES, U.STORAGE);
        this._args = buffer('draws', regions * 20, U.STORAGE | U.INDIRECT | U.COPY_DST | U.COPY_SRC);
        // Each draw as made, with no instances: written before every frame's scatter.
        this._template = new Uint32Array(regions * 5);
        meshes.draws.forEach((d, k) => this._template.set([d.indexCount, 0, d.firstIndex, d.baseVertex, k * PROP_CAP], k * 5));
        const table = buildPropTable(this.ecology.compiled);
        this.table = table;
        this._table = buffer('table', PROP_TABLE_BYTES, U.UNIFORM | U.COPY_DST);
        device.queue.writeBuffer(this._table, 0, table.data);

        const C = GPUShaderStage.COMPUTE, V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT;
        const at = (binding, visibility, rest) => ({ binding, visibility, ...rest });
        const storage = { buffer: { type: 'storage' } };
        // The bindings propsMain uses of the grass's compute module (grassWgsl.js), and its own.
        this._scatterLayout = device.createBindGroupLayout({ label: 'Ground props scatter', entries: [
            at(0, C, { buffer: { type: 'uniform' } }), at(1, C, { buffer: { type: 'read-only-storage' } }), at(2, C, storage), at(3, C, storage),
            at(6, C, { buffer: { type: 'read-only-storage' } }), at(9, C, { buffer: { type: 'uniform' } }),
            at(11, C, { buffer: { type: 'read-only-storage' } }), at(12, C, { buffer: { type: 'uniform' } }), at(13, C, storage), at(14, C, storage),
            at(15, C, { buffer: { type: 'uniform' } }),
        ] });
        this._drawLayout = device.createBindGroupLayout({ label: 'Ground props draw', entries: [
            at(0, V | F, { buffer: { type: 'uniform' } }), at(1, V, { buffer: { type: 'read-only-storage' } }),
        ] });
        const drawModule = device.createShaderModule({ label: 'Ground props', code: buildPropsDrawWGSL({ frameWGSL: this.frameWGSL }) });
        const [scatter, render] = await Promise.all([
            device.createComputePipelineAsync({
                label: 'Ground props scatter', layout: device.createPipelineLayout({ bindGroupLayouts: [this._scatterLayout, groundLayout] }),
                compute: { module, entryPoint: 'propsMain' },
            }),
            device.createRenderPipelineAsync({
                label: 'Ground props',
                layout: device.createPipelineLayout({ bindGroupLayouts: [this._drawLayout] }),
                vertex: { module: drawModule, entryPoint: 'vsMain', buffers: [{ arrayStride: PROP_VERTEX_BYTES, attributes: [
                    { shaderLocation: 0, offset: 0, format: 'float32x3' },
                    { shaderLocation: 1, offset: 12, format: 'float32x3' },
                    { shaderLocation: 2, offset: 24, format: 'unorm8x4' },
                ] }] },
                fragment: { module: drawModule, entryPoint: 'fsMain', targets: [{ format: this.backend.sceneFormat || this.backend.format }] },
                // Open meshes (a hollow log, a cap's rim) are seen from both sides; the shader turns the normal to the eye.
                primitive: { topology: 'triangle-list', cullMode: 'none' },
                depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
            }),
        ]);
        this._scatter = scatter;
        this._render = render;
        this._scatterGroup = device.createBindGroup({ layout: this._scatterLayout, entries: [
            // (12: the floor community, for its pools: no prop stands in open water.)
            [0, frame], [1, loaded], [2, patches], [3, control], [6, visible], [9, groundFrame], [11, this.ecology.layers], [12, community],
            [13, this._instances], [14, this._args], [15, this._table],
        ].map(([binding, b]) => ({ binding, resource: { buffer: b } })) });
        this._drawGroup = device.createBindGroup({ layout: this._drawLayout, entries: [
            { binding: 0, resource: { buffer: frame } }, { binding: 1, resource: { buffer: this._instances } },
        ] });
        this._ready = true;
        this._scattered = false;
    }

    /** Before the grass's compute pass: no instances yet this frame. */
    reset() {
        this._scattered = false;
        if (!this._ready || !this.enabled) return;
        this.device.queue.writeBuffer(this._args, 0, this._template);
    }

    /** In the grass's compute pass, after its patches (patchesMain). groundGroup: the grass's ground bind group. */
    scatter(pass, groundGroup, maxPatches) {
        if (!this._ready || !this.enabled || !this.table.stands) return;
        pass.setPipeline(this._scatter);
        pass.setBindGroup(0, this._scatterGroup);
        pass.setBindGroup(1, groundGroup);
        pass.dispatchWorkgroups(Math.ceil(maxPatches / 64));
        this._scattered = true;
    }

    draw(pass) {
        if (!this._scattered) return;
        pass.setPipeline(this._render);
        pass.setBindGroup(0, this._drawGroup);
        pass.setVertexBuffer(0, this._vertices);
        pass.setIndexBuffer(this._indices, 'uint16');
        for (let k = 0; k < this.meshes.draws.length; k++) pass.drawIndexedIndirect(this._args, k * 20);
    }

    /** For measuring: instances drawn per mesh and level of detail last frame (reads back, slow). */
    async counts() {
        if (!this._ready) return null;
        const read = this.device.createBuffer({ size: this._template.byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const e = this.device.createCommandEncoder();
        e.copyBufferToBuffer(this._args, 0, read, 0, this._template.byteLength);
        this.device.queue.submit([e.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const a = new Uint32Array(read.getMappedRange().slice(0));
        read.destroy();
        const out = {};
        this.meshes.draws.forEach((d, k) => { (out[d.name] ??= [0, 0, 0])[d.lod] = a[k * 5 + 1]; });
        return out;
    }

    destroy() {
        for (const b of [this._vertices, this._indices, this._instances, this._args, this._table]) b?.destroy();
        this._ready = false;
    }
}
