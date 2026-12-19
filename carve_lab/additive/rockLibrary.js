// The library of rocks: every piece at every level of detail, in one vertex
// and one index buffer. Built once, a mesh at a time; what is there is drawn.

import { checkEdges } from '../../core/world/carve/insert/insertCheck.js';
import { VERTEX_BYTES } from '../../core/world/carve/insert/insertMesh.wgsl.js';
import { LODS, RockMesher, rockGrid } from './rockMesher.js';
import { KINDS, makeRock, ROCKS } from './rockShapes.js';

export const ASSET_BYTES = 32;

export class RockLibrary {
    constructor(device) {
        this.device = device;
        this.pieces = ROCKS.map((rock, i) => {
            const shape = makeRock(rock);
            return { ...rock, shape, index: i, size: Math.max(shape.hi[0] - shape.lo[0], shape.hi[1] - shape.lo[1]), height: shape.hi[2], radius: Math.hypot(...[0, 1, 2].map(k => Math.max(Math.abs(shape.lo[k]), shape.hi[k]))), lods: LODS.map(() => null) };
        });
        const U = GPUBufferUsage;
        this.records = device.createBuffer({ label: 'lab rock meshes', size: ROCKS.length * LODS.length * ASSET_BYTES, usage: U.STORAGE | U.COPY_DST });
        this.vertices = this.indices = null;
        this.vertexCount = this.indexCount = 0;
        this.version = 0;               // changes when a buffer is replaced
        this.built = 0;
        this.error = null;
    }

    get total() { return ROCKS.length * LODS.length; }
    get ready() { return this.built === this.total; }
    get bytes() { return this.vertexCount * VERTEX_BYTES + this.indexCount * 4; }

    /** Build everything, coarse first so that there is something to see. */
    async build() {
        this.started ??= (async () => {
            const mesher = new RockMesher(this.device);
            for (let lod = LODS.length - 1; lod >= 0; lod--) for (const piece of this.pieces) this._add(piece, lod, await mesher.build(piece.shape, lod));
        })().catch((error) => { this.error = error; throw error; });
        return this.started;
    }

    /**
     * Read the meshes back and check that each is closed, except at the bottom of its grid, deep in the ground.
     * @returns {Promise<{ meshes: number, triangles: number, open: number, bad: string[] }>}
     */
    async check() {
        const U = GPUBufferUsage, read = async (buffer, bytes) => {
            const copy = this.device.createBuffer({ label: 'lab rock library (read)', size: bytes, usage: U.MAP_READ | U.COPY_DST }), encoder = this.device.createCommandEncoder();
            encoder.copyBufferToBuffer(buffer, 0, copy, 0, bytes);
            this.device.queue.submit([encoder.finish()]);
            await copy.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(copy.getMappedRange().slice(0));
            copy.destroy();
            return words;
        };
        const vertices = await read(this.vertices, this.vertexCount * VERTEX_BYTES), indices = await read(this.indices, this.indexCount * 4), result = { meshes: 0, triangles: 0, open: 0, bad: [] };
        for (const p of this.pieces) p.lods.forEach((m, lod) => {
            if (!m) return;
            // The lowest vertices are in the grid's first cells.
            const unit = Math.max(...rockGrid(p.shape, lod).cells) / 65535, low = v => (vertices[(m.firstVertex + v) * 3 + 1] & 0xffff) * unit <= 1.001;
            const r = checkEdges(indices.subarray(m.firstIndex, m.firstIndex + m.indexCount), Array.from({ length: m.vertexCount }, (_, i) => i), low);
            result.meshes++;
            result.triangles += r.triangles;
            result.open += r.open;
            if (r.open || m.indexCount < 60) result.bad.push(`${p.kind} ${p.seed} level ${lod}: ${r.open} open edges, ${r.triangles} triangles`);
        });
        return result;
    }

    _room(name, used, more, bytes, usage) {
        const old = this[name], need = (used + more) * bytes;
        if (old && old.size >= need) return;
        const U = GPUBufferUsage, size = Math.max(2 ** 20, 2 ** Math.ceil(Math.log2(need)));
        const bigger = this.device.createBuffer({ label: `lab rock library ${name}`, size, usage: U.STORAGE | U.COPY_DST | U.COPY_SRC | usage });
        if (old) {
            const encoder = this.device.createCommandEncoder({ label: 'lab rock library growth' });
            encoder.copyBufferToBuffer(old, 0, bigger, 0, used * bytes);
            this.device.queue.submit([encoder.finish()]);
            old.destroy();
        }
        this[name] = bigger;
        this.version++;
    }

    _add(piece, lod, mesh) {
        this._room('vertices', this.vertexCount, mesh.vertexCount, VERTEX_BYTES, 0);
        this._room('indices', this.indexCount, mesh.indexCount, 4, GPUBufferUsage.INDEX);
        const encoder = this.device.createCommandEncoder({ label: 'lab rock library' });
        encoder.copyBufferToBuffer(mesh.vertices, 0, this.vertices, this.vertexCount * VERTEX_BYTES, mesh.vertexCount * VERTEX_BYTES);
        encoder.copyBufferToBuffer(mesh.indices, 0, this.indices, this.indexCount * 4, mesh.indexCount * 4);
        this.device.queue.submit([encoder.finish()]);
        mesh.vertices.destroy();
        mesh.indices.destroy();
        const record = new ArrayBuffer(ASSET_BYTES);
        new Float32Array(record).set([...mesh.lo, mesh.unit, piece.shape.bed, KINDS.indexOf(piece.kind)]);
        this.device.queue.writeBuffer(this.records, (piece.index * LODS.length + lod) * ASSET_BYTES, record);
        piece.lods[lod] = { firstVertex: this.vertexCount, firstIndex: this.indexCount, vertexCount: mesh.vertexCount, indexCount: mesh.indexCount, cell: mesh.cell };
        this.vertexCount += mesh.vertexCount;
        this.indexCount += mesh.indexCount;
        this.built++;
    }
}
