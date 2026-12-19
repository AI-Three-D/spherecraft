// Index lists for tiles that contain part of a hole.
//
// A cut tile draws with the shared grid's vertices and vertex shader; only
// its index list differs: the same cells in the same order as production's
// grid (TerrainPass.js, stripGridIndices: vertical strips of 14 columns),
// with each removed cell's two triangles written as degenerate (0, 0, 0).
// The complementary "removed" list draws only the hole's cells, for the
// lab's ghost view. Built on the GPU in one dispatch for all tiles that need
// it (lab pass name "lab hole index").

export const STRIP = 14;
export const WORDS_PER_CELL = 3; // six uint16 indices

/** Position of cell (x, y) in production's strip order. */
export function stripSlot(x, y, n = 128, strip = STRIP) {
    const x0 = Math.floor(x / strip) * strip;
    const width = Math.min(n, x0 + strip) - x0;
    return x0 * n + y * width + (x - x0);
}

/** The six indices of cell (x, y), as stripGridIndices writes them. */
export function cellIndices(x, y, n = 128) {
    const a = y * (n + 1) + x, b = a + n + 1;
    return [a, b, a + 1, a + 1, b, b + 1];
}

/**
 * CPU reference of the GPU build: a Uint16Array of the kept list (or the
 * removed list when `removed` is true) for a tile's removed-cell flags.
 */
export function holeIndicesCPU(cells, n = 128, removed = false) {
    const out = new Uint16Array(n * n * 6);
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            const inHole = cells[y * n + x] === 1;
            if (inHole !== removed) continue;
            out.set(cellIndices(x, y, n), stripSlot(x, y, n) * 6);
        }
    }
    return out;
}

/** removed: also write the hole's own cells' list (the lab's ghost view); the game needs only the kept list. */
export function buildHoleIndexWGSL({ segments = 128, strip = STRIP, workgroup = 64, removed = true } = {}) {
    return /* wgsl */`
struct Params {
    maskOrigin: vec2<i32>,  // fine units
    latticeFine: i32,
    tileCount: u32,
    maskSize: vec2<i32>,    // lattice cells
    _pad: vec2<u32>,
}
struct TileJob {
    origin: vec2<i32>,      // the tile's (0, 0) corner, fine units
    cellFine: i32,          // one cell, fine units (no wider than the lattice)
    outWord: u32,           // first u32 of this tile's list in both outputs
}
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> jobs: array<TileJob>;
@group(0) @binding(2) var<storage, read> holeMask: array<u32>;
@group(0) @binding(3) var<storage, read_write> kept: array<u32>;
${removed ? '@group(0) @binding(4) var<storage, read_write> removed: array<u32>;' : ''}

const N: u32 = ${segments}u;
const STRIP: u32 = ${strip}u;

fn inHole(p: vec2<i32>) -> bool {
    let rel = p - params.maskOrigin;
    if (rel.x < 0 || rel.y < 0) {
        return false;
    }
    let cell = rel / params.latticeFine;
    if (cell.x >= params.maskSize.x || cell.y >= params.maskSize.y) {
        return false;
    }
    return holeMask[u32(cell.y * params.maskSize.x + cell.x)] != 0u;
}

@compute @workgroup_size(${workgroup})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let tileIndex = gid.y;
    let cellIndex = gid.x;
    if (tileIndex >= params.tileCount || cellIndex >= N * N) {
        return;
    }
    let job = jobs[tileIndex];
    let x = cellIndex % N;
    let y = cellIndex / N;
    // A cell lies wholly inside one lattice cell: test its first corner.
    let hole = inHole(job.origin + vec2<i32>(i32(x), i32(y)) * job.cellFine);

    let x0 = (x / STRIP) * STRIP;
    let width = min(N, x0 + STRIP) - x0;
    let slot = x0 * N + y * width + (x - x0);
    let at = job.outWord + slot * 3u;

    let a = y * (N + 1u) + x;
    let b = a + N + 1u;
    let w0 = a | (b << 16u);
    let w1 = (a + 1u) | ((a + 1u) << 16u);
    let w2 = b | ((b + 1u) << 16u);
    if (hole) {
        kept[at] = 0u; kept[at + 1u] = 0u; kept[at + 2u] = 0u;
        ${removed ? 'removed[at] = w0; removed[at + 1u] = w1; removed[at + 2u] = w2;' : ''}
    } else {
        kept[at] = w0; kept[at + 1u] = w1; kept[at + 2u] = w2;
        ${removed ? 'removed[at] = 0u; removed[at + 1u] = 0u; removed[at + 2u] = 0u;' : ''}
    }
}
`;
}

/**
 * GPU-side store: two big index buffers (kept and removed) with one slot per
 * cut tile, rebuilt when the cut set or the hole changes.
 */
export class HoleIndexBuilder {
    /** removed: keep the removed list too (the lab's ghost view). capacity: cut tiles to start with (it grows). */
    constructor(device, { segments = 128, capacity = 96, maxMaskCells = 512 * 512, removed = true } = {}) {
        this.device = device;
        this.segments = segments;
        this.withRemoved = removed;
        this.tileBytes = segments * segments * WORDS_PER_CELL * 4;
        this.indexCount = segments * segments * 6;
        this.params = device.createBuffer({ label: 'lab hole index params', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.maxMaskCells = maxMaskCells;
        this.mask = device.createBuffer({ label: 'lab hole mask', size: 4 * maxMaskCells, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.pipeline = device.createComputePipeline({
            label: 'lab hole index',
            layout: 'auto',
            compute: { module: device.createShaderModule({ label: 'lab hole index', code: buildHoleIndexWGSL({ segments, removed }) }), entryPoint: 'main' },
        });
        this._reserve(capacity);
        this.slots = new Map(); // tile key -> slot
        this._signature = '';
        this.overflow = 0;
        this.builds = 0;
    }

    /** Buffers for `capacity` cut tiles. */
    _reserve(capacity) {
        const { device } = this, U = GPUBufferUsage, size = this.tileBytes * capacity;
        for (const b of this.kept ? [this.kept, this.removed, this.jobs] : []) b?.destroy();
        this.capacity = capacity;
        this.kept = device.createBuffer({ label: 'lab hole kept indices', size, usage: U.INDEX | U.STORAGE });
        this.removed = this.withRemoved ? device.createBuffer({ label: 'lab hole removed indices', size, usage: U.INDEX | U.STORAGE }) : null;
        this.jobs = device.createBuffer({ label: 'lab hole index jobs', size: 16 * capacity, usage: U.STORAGE | U.COPY_DST });
        this.bindGroup = device.createBindGroup({
            layout: this.pipeline.getBindGroupLayout(0),
            entries: [this.params, this.jobs, this.mask, this.kept, this.removed].filter(Boolean).map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
    }

    /** Upload the hole's mask. Returns false when it does not fit. */
    setHole(hole) {
        this.hole = hole;
        this._signature = '';
        if (!hole) return true;
        if (hole.width * hole.height > this.maxMaskCells) return false;
        this.device.queue.writeBuffer(this.mask, 0, Uint32Array.from(hole.mask));
        return true;
    }

    /**
     * Make sure every cut tile has its lists. `tiles` are drawn tiles with
     * cutsHole; returns Map key -> byte offset into kept/removed.
     */
    update(encoder, tiles, tree) {
        const hole = this.hole;
        const signature = tiles.map(t => t.key).sort().join(',');
        if (!hole || signature === this._signature) return this._offsets ?? new Map();
        this._signature = signature;
        this.slots.clear();
        if (tiles.length > this.capacity) {
            const most = Math.floor(this.device.limits.maxStorageBufferBindingSize / this.tileBytes);
            const capacity = Math.min(Math.max(tiles.length, this.capacity * 2), most);
            if (capacity > this.capacity) this._reserve(capacity);
        }
        const jobs = [];
        this.overflow = 0;
        for (const t of tiles) {
            if (this.slots.size >= this.capacity) { this.overflow++; continue; }
            const slot = this.slots.size;
            this.slots.set(t.key, slot);
            jobs.push(t.x0, t.y0, tree.cellFine(t.depth), slot * this.tileBytes / 4);
        }
        this._offsets = new Map([...this.slots].map(([key, slot]) => [key, slot * this.tileBytes]));
        if (!jobs.length) return this._offsets;
        const params = new Int32Array([hole.originX, hole.originY, hole.latticeFine, jobs.length / 4, hole.width, hole.height, 0, 0]);
        this.device.queue.writeBuffer(this.params, 0, params);
        this.device.queue.writeBuffer(this.jobs, 0, Int32Array.from(jobs));
        const pass = encoder.beginComputePass({ label: 'lab hole index' });
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, this.bindGroup);
        pass.dispatchWorkgroups(Math.ceil(this.segments * this.segments / 64), jobs.length / 4);
        pass.end();
        this.builds++;
        return this._offsets;
    }

    /** Force the next update to rebuild every list (benchmarks). */
    invalidate() { this._signature = ''; }

    destroy() {
        for (const b of [this.kept, this.removed, this.params, this.jobs, this.mask]) b?.destroy();
    }
}
