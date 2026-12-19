// core/world/terrain-generator/storedDetailCache.js
//
// The stored level below L1 at runtime (docs/erosion_review/CODEC_2026-12-19.md): an export's detail.json and
// detail.bin hold the oracle's finer level less L1's ground (metres, quantised to `step`) for the whole planet, in
// pages of P x P cells of the face grid N with an apron of `apron` cells a side, each coded alone
// (storedDetailCodec.js). The whole coded planet is kept (about 20 MB); pages are decoded on demand (workers) into
// slots of a GPU atlas, with a page table (slot + 1 a page, 0 = none) the height shader reads
// (planetCutPreview.wgsl.js storedDetail_d). Least recently used pages leave first.
//
// A tile asks for the pages under its footprint before its passes are encoded (ensureTile), and holds them until it
// has submitted (the release it is given): after that the queue's order keeps a later overwrite of a slot behind
// the tile's work. Tiles coarser than WEIGHT_TEXEL_M[1] draw no stored detail (the shader's weight), so they need
// no pages and the coarse levels are the same whatever is resident.
//
// detail.bin: int32 table[6 * T * T] (page index, -1 none; T = N / P), uint32 offsets[pages + 1] (bytes into the
// codes), the codes.

import { decodePage } from './storedDetailCodec.js';
import { dirToFaceUV, faceUVToDir } from '../hydrology/waterGraph.js';

/** Texel sizes (m) over which the stored detail comes in: all of it at [0] and finer, none at [1] and coarser. */
export const STORED_DETAIL_WEIGHT_TEXEL_M = Object.freeze([12.6, 50.3]);

export class StoredDetailCache {
    /** The export's stored level, or null when it has none (or ?storedDetail=0). */
    static async load(device, exportUrl, { radius, stored = null, search = globalThis.location?.search ?? '', slots = 1024, workers = 2 } = {}) {
        // stored: the export's oracle.json `stored` ('detail.json' when it has a stored level)
        if (!stored || new URLSearchParams(search).get('storedDetail') === '0') return null;
        const metaResponse = await fetch(new URL(stored, exportUrl));
        if (!metaResponse.ok) return null;
        const meta = await metaResponse.json();
        if (meta.format !== 'oracle-stored-detail-v2' || meta.radius !== radius || meta.N % meta.P !== 0) {
            throw new Error('The stored detail belongs to a different export or format.');
        }
        const response = await fetch(new URL('detail.bin', exportUrl));
        if (!response.ok) throw new Error('The stored detail is unavailable.');
        return new StoredDetailCache(device, meta, new Uint8Array(await response.arrayBuffer()), { radius, slots, workers });
    }

    constructor(device, meta, bin, { radius, slots = 1024, workers = 2 } = {}) {
        this.device = device;
        this.meta = meta;
        this.radius = radius;
        const { N, P, apron = 2, pages } = meta;
        this.N = N; this.P = P; this.apron = apron; this.step = meta.step;
        this.T = N / P;
        this.S = P + 2 * apron;
        const tableCount = 6 * this.T * this.T;
        this.pageOf = new Int32Array(bin.buffer, bin.byteOffset, tableCount);
        this.offsets = new Uint32Array(bin.buffer, bin.byteOffset + tableCount * 4, pages + 1);
        this.codes = bin.subarray(tableCount * 4 + (pages + 1) * 4);
        if (this.offsets[pages] !== this.codes.length) throw new Error('Invalid stored detail extent.');
        this.byteLength = bin.byteLength;
        this.slots = slots;
        this.perRow = Math.max(1, Math.floor(Math.min(device.limits.maxTextureDimension2D, 8192) / this.S));
        const rows = Math.ceil(slots / this.perRow);
        this.atlas = device.createTexture({ label: 'stored detail pages', size: [this.perRow * this.S, rows * this.S],
            format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        this.table = device.createTexture({ label: 'stored detail table', size: [this.T, this.T, 6], format: 'r32uint',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        this.slotKey = new Int32Array(slots).fill(-1);     // the page key (face T^2 + j T + i) in each slot
        this.slotUse = new Float64Array(slots);
        this.slotPins = new Uint32Array(slots);
        this.slotOf = new Map();                            // key -> slot, resident pages
        this.pending = new Map();                           // key -> promise of its slot, pages being decoded
        this.clock = 0;
        this.stats = { decoded: 0, evicted: 0, decodeMs: 0 };
        this._workers = [];
        if (typeof Worker !== 'undefined' && workers > 0) {
            for (let k = 0; k < workers; k++) {
                const w = new Worker(new URL('./storedDetailWorker.js', import.meta.url), { type: 'module' });
                w.jobs = new Map();
                w.onmessage = e => { const j = w.jobs.get(e.data.id); w.jobs.delete(e.data.id); j(e.data.q); };
                this._workers.push(w);
            }
        }
        this._jobId = 0;
    }

    /** Group 2 bindings 8 and 9 (regionalTerrain.js). */
    get bindings() {
        return { atlas: this.atlas, table: this.table };
    }

    /** The shader's parameters (planetCutPreview.wgsl.js storedDetailWgsl). */
    get shaderParams() {
        return { N: this.N, P: this.P, apron: this.apron, perRow: this.perRow, weightTexelM: STORED_DETAIL_WEIGHT_TEXEL_M,
            faceM: Math.PI / 2 * this.radius };
    }

    /** Page keys under a tile (face, depth, x, y; textureSize texels), its sampling margins included; [] if it draws none. */
    tilePages(addr, textureSize = 128) {
        const n = 1 << addr.depth, texelM = Math.PI / 2 * this.radius / (n * textureSize);
        if (texelM >= STORED_DETAIL_WEIGHT_TEXEL_M[1]) return [];
        const margin = 24 / textureSize;      // the base height's apron and the splat padding, with room to spare
        const dirs = [];
        const K = 9;
        for (let b = 0; b <= K; b++) {
            for (let a = 0; a <= K; a++) {
                const u = (addr.x + (a / K) * (1 + 2 * margin) - margin) / n, v = (addr.y + (b / K) * (1 + 2 * margin) - margin) / n;
                dirs.push(faceUVToDir(addr.face, u, v));
            }
        }
        return this._pagesOfDirs(dirs);
    }

    _pagesOfDirs(dirs) {
        // per face the rectangle of pages the points' stencils fall in (the shader: page = floor((cell + 1) / P))
        const box = new Map();
        for (const d of dirs) {
            const r = dirToFaceUV(Array.isArray(d) ? d : [d[0], d[1], d[2]]);
            const face = r.face ?? r[0], u = r.u ?? r[1], v = r.v ?? r[2];
            const pi = Math.floor((Math.floor(u * this.N - 0.5) + 1) / this.P), pj = Math.floor((Math.floor(v * this.N - 0.5) + 1) / this.P);
            const b = box.get(face) ?? [Infinity, Infinity, -Infinity, -Infinity];
            box.set(face, [Math.min(b[0], pi), Math.min(b[1], pj), Math.max(b[2], pi), Math.max(b[3], pj)]);
        }
        const keys = [];
        for (const [face, [i0, j0, i1, j1]] of box) {
            for (let j = Math.max(0, j0); j <= Math.min(this.T - 1, j1); j++) {
                for (let i = Math.max(0, i0); i <= Math.min(this.T - 1, i1); i++) {
                    const key = (face * this.T + j) * this.T + i;
                    if (this.pageOf[key] >= 0) keys.push(key);
                }
            }
        }
        return keys;
    }

    /** Make a tile's pages resident; resolves to a release (call it once the tile's passes are submitted). */
    async ensureTile(addr, textureSize = 128) {
        return this.ensurePages(this.tilePages(addr, textureSize));
    }

    /** Pages under points (unit directions, [x, y, z] or a Float32Array of xyzw), for samplers outside tiles. */
    async ensureDirs(dirs) {
        const list = [];
        if (dirs instanceof Float32Array) {
            for (let k = 0; k < dirs.length; k += 4) list.push([dirs[k], dirs[k + 1], dirs[k + 2]]);
        } else list.push(...dirs);
        // one stencil reaches 2 cells: the points with a cell's margin in each direction are enough at these spacings
        return this.ensurePages(this._pagesOfDirs(list));
    }

    async ensurePages(keys) {
        if (keys.length > this.slots / 2) throw new Error(`stored detail: ${keys.length} pages asked at once for ${this.slots} slots`);
        const now = ++this.clock;
        const slots = await Promise.all(keys.map(key => this._slotFor(key, now)));
        for (const s of slots) { this.slotPins[s]++; this.slotUse[s] = now; }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            for (const s of slots) this.slotPins[s]--;
        };
    }

    _slotFor(key, now) {
        const s = this.slotOf.get(key);
        if (s !== undefined) { this.slotUse[s] = now; return s; }
        let p = this.pending.get(key);
        if (!p) {
            p = this._load(key).finally(() => this.pending.delete(key));
            this.pending.set(key, p);
        }
        return p;
    }

    async _load(key) {
        const page = this.pageOf[key];
        const bytes = this.codes.subarray(this.offsets[page], this.offsets[page + 1]);
        const t = performance.now();
        const q = await this._decode(bytes);
        this.stats.decodeMs += performance.now() - t;
        this.stats.decoded++;
        const slot = this._freeSlot();
        const values = new Float32Array(q.length);
        for (let k = 0; k < q.length; k++) values[k] = q[k] * this.step;
        this.device.queue.writeTexture({ texture: this.atlas, origin: [(slot % this.perRow) * this.S, Math.floor(slot / this.perRow) * this.S] },
            values, { bytesPerRow: this.S * 4, rowsPerImage: this.S }, [this.S, this.S]);
        this._writeTable(key, slot + 1);
        this.slotKey[slot] = key;
        this.slotUse[slot] = this.clock;
        this.slotOf.set(key, slot);
        return slot;
    }

    _decode(bytes) {
        if (!this._workers.length) return Promise.resolve(decodePage(bytes, this.S));
        const w = this._workers[this._jobId % this._workers.length], id = ++this._jobId;
        const copy = bytes.slice();
        return new Promise(resolve => {
            w.jobs.set(id, resolve);
            w.postMessage({ id, bytes: copy, S: this.S }, [copy.buffer]);
        });
    }

    _freeSlot() {
        let best = -1;
        for (let s = 0; s < this.slots; s++) {
            if (this.slotKey[s] < 0) return s;
            if (this.slotPins[s] === 0 && (best < 0 || this.slotUse[s] < this.slotUse[best])) best = s;
        }
        if (best < 0) throw new Error('stored detail: every slot is held');
        this.slotOf.delete(this.slotKey[best]);
        this._writeTable(this.slotKey[best], 0);
        this.stats.evicted++;
        return best;
    }

    _writeTable(key, value) {
        const face = Math.floor(key / (this.T * this.T)), rest = key % (this.T * this.T);
        this.device.queue.writeTexture({ texture: this.table, origin: [rest % this.T, Math.floor(rest / this.T), face] },
            new Uint32Array([value]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 1]);
    }

    destroy() {
        this.atlas.destroy();
        this.table.destroy();
        for (const w of this._workers) w.terminate();
    }
}
