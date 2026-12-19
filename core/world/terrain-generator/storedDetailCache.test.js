import { describe, expect, it } from 'vitest';
import { StoredDetailCache } from './storedDetailCache.js';
import { encodePage } from './storedDetailCodec.js';
import { TileAddress } from '../quadtree/tileAddress.js';

globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, COPY_DST: 2 };

function fakeDevice() {
    const writes = [];
    return {
        writes,
        limits: { maxTextureDimension2D: 8192 },
        createTexture: d => ({ label: d.label, size: d.size, destroy() {} }),
        queue: { writeTexture: (dst, data, layout, size) => writes.push({ label: dst.texture.label, origin: dst.origin, data, size }) },
    };
}

// a planet with pages on face 2 only: pages (i, j) for i, j in 0..T-1 hold the constant i + 100 j
function planet({ N = 512, P = 64, apron = 2 } = {}) {
    const T = N / P, S = P + 2 * apron;
    const table = new Int32Array(6 * T * T).fill(-1), codes = [];
    for (let j = 0; j < T; j++) for (let i = 0; i < T; i++) {
        table[(2 * T + j) * T + i] = codes.length;
        codes.push(encodePage(new Int32Array(S * S).fill(i + 100 * j), S));
    }
    const offsets = new Uint32Array(codes.length + 1);
    codes.forEach((c, k) => { offsets[k + 1] = offsets[k] + c.length; });
    const bin = new Uint8Array(table.byteLength + offsets.byteLength + offsets[codes.length]);
    bin.set(new Uint8Array(table.buffer), 0);
    bin.set(new Uint8Array(offsets.buffer), table.byteLength);
    let at = table.byteLength + offsets.byteLength;
    for (const c of codes) { bin.set(c, at); at += c.length; }
    return { meta: { format: 'oracle-stored-detail-v2', N, P, apron, step: 2, pages: codes.length }, bin };
}

describe('stored detail cache', () => {
    const radius = 131072;

    it('asks no pages for coarse tiles, and the pages under a fine tile', () => {
        const { meta, bin } = planet();
        const cache = new StoredDetailCache(fakeDevice(), meta, bin, { radius, slots: 64, workers: 0 });
        expect(cache.tilePages(new TileAddress(2, 4, 3, 3))).toEqual([]);       // 100 m texels: none
        const fine = cache.tilePages(new TileAddress(2, 8, 100, 60));
        expect(fine.length).toBeGreaterThan(0);
        expect(fine.length).toBeLessThanOrEqual(4);
        expect(new Set(fine.map(k => Math.floor(k / (cache.T * cache.T))))).toEqual(new Set([2]));
    });

    it('decodes pages into slots with the step applied, and leaves the least recently used first', async () => {
        const { meta, bin } = planet();
        const device = fakeDevice();
        const cache = new StoredDetailCache(device, meta, bin, { radius, slots: 4, workers: 0 });
        const key = (i, j) => (2 * cache.T + j) * cache.T + i;
        const release = await cache.ensurePages([key(1, 0), key(2, 0)]);
        const page = device.writes.find(w => w.label === 'stored detail pages');
        expect(page.data[0]).toBe(2);                                          // page (1, 0): 1 x step 2
        release();
        await (await cache.ensurePages([key(3, 0), key(4, 0)]))();
        await (await cache.ensurePages([key(1, 0)]))();                         // used again: stays
        await (await cache.ensurePages([key(5, 0)]))();                         // evicts (2, 0), the oldest
        expect(cache.slotOf.has(key(2, 0))).toBe(false);
        expect(cache.slotOf.has(key(1, 0))).toBe(true);
        expect(cache.stats.evicted).toBe(1);
    });

    it('never evicts a page a tile still holds', async () => {
        const { meta, bin } = planet();
        const cache = new StoredDetailCache(fakeDevice(), meta, bin, { radius, slots: 4, workers: 0 });
        const key = (i, j) => (2 * cache.T + j) * cache.T + i;
        const held = await cache.ensurePages([key(0, 0), key(1, 0)]);
        await (await cache.ensurePages([key(2, 0), key(3, 0)]))();
        await (await cache.ensurePages([key(4, 0), key(5, 0)]))();
        expect(cache.slotOf.has(key(0, 0))).toBe(true);
        expect(cache.slotOf.has(key(1, 0))).toBe(true);
        held();
    });
});
