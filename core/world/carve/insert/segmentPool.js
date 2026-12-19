// Where segments live: one vertex buffer, one index buffer, one record and
// one indirect draw per segment, shared by every feature and depth. Nothing
// is bound per segment, so segments can later be culled and drawn by the GPU.

import { SEGMENT_BYTES, VERTEX_BYTES } from './insertMesh.wgsl.js';

const INDEX_BYTES = 2;
const DRAW_BYTES = 20;

/** First-fit allocator over [0, size); neighbouring free ranges merge. */
export class RangeAllocator {
    constructor(size) { this.size = size; this.free = size > 0 ? [[0, size]] : []; this.used = 0; }

    /** Start of a free range of `count`, or -1. */
    allocate(count) {
        for (let i = 0; i < this.free.length; i++) {
            const [start, length] = this.free[i];
            if (length < count) continue;
            if (length === count) this.free.splice(i, 1); else this.free[i] = [start + count, length - count];
            this.used += count;
            return start;
        }
        return -1;
    }

    release(start, count) {
        if (!count) return;
        let i = this.free.findIndex(f => f[0] > start);
        if (i < 0) i = this.free.length;
        this.free.splice(i, 0, [start, count]);
        this.used -= count;
        const merge = (k) => {
            const a = this.free[k], b = this.free[k + 1];
            if (a && b && a[0] + a[1] === b[0]) this.free.splice(k, 2, [a[0], a[1] + b[1]]);
        };
        merge(i);
        merge(i - 1);
    }

    grow(size) {
        const from = this.size;
        this.size = size;
        this.used += size - from;       // release() takes it back
        this.release(from, size - from);
    }
}

export class SegmentPool {
    constructor(device, { vertices = 2 ** 18, indices = 3 * 2 ** 19, segments = 4096 } = {}) {
        this.device = device;
        this.vertexRanges = new RangeAllocator(vertices);
        this.indexRanges = new RangeAllocator(indices);
        this.slots = new RangeAllocator(segments);
        this.version = 0;               // changes when a buffer is replaced
        const U = GPUBufferUsage;
        this.vertices = this._create('vertices', vertices * VERTEX_BYTES);
        this.indices = this._create('indices', indices * INDEX_BYTES);
        this.records = device.createBuffer({ label: 'lab segment records', size: segments * SEGMENT_BYTES, usage: U.STORAGE | U.COPY_DST });
        this.draws = device.createBuffer({ label: 'lab segment draws', size: segments * DRAW_BYTES, usage: U.INDIRECT | U.STORAGE | U.COPY_DST });
        // Without this, indirect draws ignore firstInstance, which carries the segment's number.
        this.indirect = device.features.has('indirect-first-instance');
    }

    _create(name, size) {
        const U = GPUBufferUsage;
        const usage = U.STORAGE | U.COPY_DST | U.COPY_SRC | (name === 'indices' ? U.INDEX : 0);
        return this.device.createBuffer({ label: `lab segment ${name}`, size, usage });
    }

    _allocate(name, ranges, count, bytes) {
        let start = ranges.allocate(count);
        if (start >= 0) return start;
        let size = ranges.size * 2;
        while (size - ranges.size < count) size *= 2;
        if (size * bytes > this.device.limits.maxStorageBufferBindingSize) throw new Error(`segments: ${name} no longer fit this device's storage buffers`);
        const bigger = this._create(name, size * bytes);
        const encoder = this.device.createCommandEncoder({ label: 'lab segment pool growth' });
        encoder.copyBufferToBuffer(this[name], 0, bigger, 0, this[name].size);
        this.device.queue.submit([encoder.finish()]);
        this[name].destroy();
        this[name] = bigger;
        this.version++;
        ranges.grow(size);
        start = ranges.allocate(count);
        return start;
    }

    /**
     * Room for one segment, with its record and draw written. Its vertices
     * and indices are for the caller to copy in.
     * @param {{ vertexCount: number, indexCount: number, originX: number, originY: number, level: number, cellFine: number, cell: number, depth: number }} s
     */
    add(s) {
        const slot = this.slots.allocate(1);
        if (slot < 0) throw new Error(`segments: more than ${this.slots.size}`);
        const firstVertex = this._allocate('vertices', this.vertexRanges, s.vertexCount, VERTEX_BYTES);
        const firstIndex = this._allocate('indices', this.indexRanges, s.indexCount, INDEX_BYTES);
        const record = new ArrayBuffer(SEGMENT_BYTES);
        new Int32Array(record).set([s.originX, s.originY, s.level, firstVertex, 0, 0, s.depth, 0]);
        new Float32Array(record).set([s.cellFine, s.cell], 4);
        this.device.queue.writeBuffer(this.records, slot * SEGMENT_BYTES, record);
        this.device.queue.writeBuffer(this.draws, slot * DRAW_BYTES, new Uint32Array([s.indexCount, 1, firstIndex, firstVertex, slot]));
        return { ...s, slot, firstVertex, firstIndex, bytes: s.vertexCount * VERTEX_BYTES + s.indexCount * INDEX_BYTES };
    }

    remove(segment) {
        this.slots.release(segment.slot, 1);
        this.vertexRanges.release(segment.firstVertex, segment.vertexCount);
        this.indexRanges.release(segment.firstIndex, segment.indexCount);
    }

    /** Draw one segment with the index buffer bound. */
    draw(pass, s) {
        if (this.indirect) pass.drawIndexedIndirect(this.draws, s.slot * DRAW_BYTES);
        else pass.drawIndexed(s.indexCount, 1, s.firstIndex, s.firstVertex, s.slot);
    }

    get bytes() { return this.vertices.size + this.indices.size + this.records.size + this.draws.size; }
    get usedBytes() { return this.vertexRanges.used * VERTEX_BYTES + this.indexRanges.used * INDEX_BYTES; }
}
