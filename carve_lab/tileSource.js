// Production terrain tiles for the lab: the game's world config, generator
// and TileGenerator (built as GameEngine builds them), a small array-texture
// pool laid out like production's (one layer per tile), a generation queue,
// and CPU copies of tile heights for camera speed, placement and LOD.

import { Logger } from '../shared/Logger.js';
import { WorldConfigLoader } from '../planet/WorldConfigLoader.js';
import { PlanetConfig } from '../templates/configs/planetConfig.js';
import { createTerrainThemeForPlanet } from '../planet/TerrainThemeFactory.js';
import { TERRAIN_THEME } from '../planet/terrainShaderBundle.js';
import { TextureCache } from '../core/texture/textureCache.js';
import { WebGPUTerrainGenerator } from '../core/world/webgpuTerrainGenerator.js';
import { TileGenerator } from '../core/world/quadtree/tileGenerator.js';
import { TileAddress } from '../core/world/quadtree/tileAddress.js';
import { OUTPUT_PRESETS } from '../core/world/quadtree/terrainOutputs.js';
import { applyPlanetCut } from '../planet/oracleTerrainConfig.js';

/**
 * Per tile: what is drawn (height, normal, tile), and the ground without the
 * feature, which features are measured from and meshed against.
 */
const POOL_FORMATS = { height: 'height', normal: 'normal', tile: 'tile', ground: 'height', groundNormal: 'normal' };
/** Generated outputs and where they are copied to; tileShaper.js makes the rest. */
const COPIES = [['height', 'ground'], ['normal', 'groundNormal'], ['tile', 'tile']];

/** Load the game's world config and build its terrain generator. */
export async function createWorld(device, { worldDir = '../planet/world' } = {}) {
    Logger.setLevel?.(2);
    const { engineConfig, gameDataConfig } = await new WorldConfigLoader(worldDir).load();
    // ?planetCut=4&oracle=NAME: the erosion oracle's ground (and its stored level, if the export has one), as the game
    // draws it (planet/oracleTerrainConfig.js); the lab has no water service, so no rivers' carve and no lakes
    const planetCut = Number(new URLSearchParams(location.search).get('planetCut')) || 0;
    applyPlanetCut(gameDataConfig, planetCut, { water: false });
    const planet = gameDataConfig.planets.find(p => p.enabled);
    const planetConfig = new PlanetConfig({
        ...gameDataConfig.buildPlanetOptions({ surfaceChunkSize: engineConfig.chunkSizeMeters }, planet.id),
        engineConfig,
    });
    const terrainTheme = createTerrainThemeForPlanet(TERRAIN_THEME, planetConfig);
    const generator = new WebGPUTerrainGenerator(device, engineConfig.seed, engineConfig.chunkSizeMeters,
        engineConfig.macroConfig, engineConfig.splatConfig, new TextureCache(), { planetConfig, terrainTheme });
    const t0 = performance.now();
    await generator.initialize();
    const initMs = performance.now() - t0;
    const qt = engineConfig.gpuQuadtree ?? {};
    const radius = planetConfig.radius;
    const maxDepth = TileAddress.computeMaxDepth(radius, qt.minTileSizeMeters ?? engineConfig.chunkSizeMeters);
    const tileSize = qt.tileTextureSize ?? 128;
    const formats = { height: 'r32float', normal: 'rgba8unorm', tile: 'r8unorm', ...(qt.textureFormats ?? {}) };
    const tileGenerator = new TileGenerator(generator, {
        textureSize: tileSize,
        requiredTypes: [...OUTPUT_PRESETS.GEOMETRY.filter(t => t !== 'coarseColor')],
        textureFormats: formats,
        quadtreeMaxDepth: maxDepth,
        enableSplat: false,
    });
    return {
        engineConfig, planetConfig, generator, tileGenerator, initMs,
        radius, heightScale: planetConfig.heightScale, maxDepth, tileSize, formats,
        faceSizeM: 2 * radius, lodThreshold: qt.lodErrorThreshold ?? 512,
    };
}

/** One texture array per output type; a layer per tile; least recently used layers are reused. */
export class TilePool {
    constructor(device, { tileSize, formats, layers = 512 }) {
        this.device = device;
        this.tileSize = tileSize;
        this.layers = layers;
        this.formats = formats;
        this.textures = new Map(Object.entries(POOL_FORMATS).map(([type, format]) => [type, device.createTexture({
            label: `lab pool ${type}`,
            size: [tileSize, tileSize, layers],
            format: formats[format],
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | (format === 'tile' ? 0 : GPUTextureUsage.STORAGE_BINDING),
        })]));
        this.views = new Map([...this.textures].map(([type, t]) => [type, t.createView({ dimension: '2d-array' })]));
        this.entries = new Map();          // key -> { layer, used }
        this.free = Array.from({ length: layers }, (_, i) => layers - 1 - i);
        this.version = 0;                  // bumps when a layer changes owner
        this.evictions = 0;
    }

    has(key) { return this.entries.has(key); }
    layerOf(key) { return this.entries.get(key)?.layer ?? -1; }
    touch(key, frame) { const e = this.entries.get(key); if (e) e.used = frame; }
    get used() { return this.entries.size; }

    /** A layer for `key`, evicting the least recently used tile not in `retain`. */
    allocate(key, frame, retain) {
        let layer = this.free.pop();
        if (layer === undefined) {
            let victim = null;
            for (const [k, e] of this.entries) {
                if (retain.has(k)) continue;
                if (!victim || e.used < victim[1].used) victim = [k, e];
            }
            if (!victim) return -1;
            this.entries.delete(victim[0]);
            layer = victim[1].layer;
            this.evictions++;
        }
        this.entries.set(key, { layer, used: frame });
        this.version++;
        return layer;
    }

    copyIn(encoder, textures, layer) {
        for (const [from, type] of COPIES) {
            const src = textures[from]?._gpuTexture?.texture;
            if (!src) continue;
            encoder.copyTextureToTexture({ texture: src }, { texture: this.textures.get(type), origin: { x: 0, y: 0, z: layer } },
                { width: this.tileSize, height: this.tileSize, depthOrArrayLayers: 1 });
        }
    }

    layerView(type, layer) { return this.textures.get(type).createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }); }

    copyLayer(encoder, from, to, layer) {
        const at = type => ({ texture: this.textures.get(type), origin: { x: 0, y: 0, z: layer } });
        encoder.copyTextureToTexture(at(from), at(to), { width: this.tileSize, height: this.tileSize, depthOrArrayLayers: 1 });
    }

    clear() {
        this.entries.clear();
        this.free = Array.from({ length: this.layers }, (_, i) => this.layers - 1 - i);
        this.version++;
    }

    destroy() { for (const t of this.textures.values()) t.destroy(); }
}

export function destroyTextures(textures) {
    for (const t of Object.values(textures ?? {})) {
        try { t?._gpuTexture?.texture?.destroy(); } catch { /* already gone */ }
        try { t?.dispose?.(); } catch { /* already gone */ }
    }
}

/** Read a generated height texture back to the CPU (heights in normalized units, like the texture). */
export async function readHeights(device, texture, size, layer = 0) {
    const bytesPerRow = Math.ceil(size * 4 / 256) * 256;
    const buffer = device.createBuffer({ label: 'lab height readback', size: bytesPerRow * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder({ label: 'lab height readback' });
    encoder.copyTextureToBuffer({ texture, origin: { x: 0, y: 0, z: layer } }, { buffer, bytesPerRow }, { width: size, height: size, depthOrArrayLayers: 1 });
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(buffer.getMappedRange());
    const out = new Float32Array(size * size);
    for (let y = 0; y < size; y++) out.set(raw.subarray(y * bytesPerRow / 4, y * bytesPerRow / 4 + size), y * size);
    buffer.unmap();
    buffer.destroy();
    return out;
}

/**
 * Generates tiles in priority order with a bounded number in flight, copies
 * them into the pool and keeps CPU heights. Telemetry per tile: queue wait,
 * generateTile() (CPU encode and its awaits) and the time until the GPU has
 * finished the tile and its copy.
 */
export class TileStreamer {
    constructor({ device, world, pool, shaper, face, maxInFlight = 4, outputs = null }) {
        Object.assign(this, { device, world, pool, shaper, face, maxInFlight });
        this.outputs = outputs ?? world.tileGenerator.requiredTypes;
        this.queue = [];
        this.queued = new Map();     // key -> request time
        this.inFlight = new Map();   // key -> promise
        this.heights = new Map();    // key -> Float32Array (CPU copy)
        this.oldHeights = new Map(); // the same as generated, without the landform; only tiles up to keepHeightsToDepth
        this.heightOrder = [];
        this.maxHeightTiles = 600;
        this.keepHeightsToDepth = -1;  // CPU heights of tiles this coarse are never dropped
        this.telemetry = [];         // { key, depth, waitMs, encodeMs, gpuMs, totalMs, at }
        this.generated = 0;
        this.failed = 0;
        this.paused = false;
        this.epoch = 0;
        this.onTileReady = null;
    }

    /** Replace the wanted list (highest priority first). Tiles no longer wanted leave the queue. */
    want(requests) {
        const now = performance.now();
        const next = new Map();
        for (const r of requests) {
            if (this.pool.has(r.key) || this.inFlight.has(r.key)) continue;
            next.set(r.key, this.queued.get(r.key) ?? now);
        }
        this.queued = next;
        this.queue = requests.filter(r => next.has(r.key));
    }

    /** Start queued work. `retain` (the current selection's tiles) is never evicted. */
    pump(frame, retain) {
        this.frame = frame;
        this.retain = retain;
        while (!this.paused && this.inFlight.size < this.maxInFlight && this.queue.length) {
            const r = this.queue.shift();
            const requested = this.queued.get(r.key) ?? performance.now();
            this.queued.delete(r.key);
            this._start(r, requested);
        }
    }

    _start(r, requested) {
        const epoch = this.epoch;
        const started = performance.now();
        const address = new TileAddress(this.face, r.depth, r.x, r.y);
        const promise = this.world.tileGenerator.generateTile(address, null, this.outputs).then(async (textures) => {
            const encoded = performance.now();
            if (epoch !== this.epoch) { destroyTextures(textures); return; }
            // The selection may have moved on while this tile was generating.
            const layer = this.pool.allocate(r.key, this.frame, this.retain ?? new Set());
            if (layer < 0) { destroyTextures(textures); this.failed++; return; }
            const encoder = this.device.createCommandEncoder({ label: 'lab pool copy' });
            this.pool.copyIn(encoder, textures, layer);
            const used = this.shaper.shapeGround(encoder, r.key, layer, textures, this.world.heightScale);
            this.device.queue.submit([encoder.finish()]);
            for (const b of used) b.destroy();
            const heights = readHeights(this.device, this.pool.textures.get('ground'), this.world.tileSize, layer);
            const old = this.shaper.landform && r.depth <= this.keepHeightsToDepth ? readHeights(this.device, textures.height._gpuTexture.texture, this.world.tileSize) : null;
            await this.device.queue.onSubmittedWorkDone();
            const done = performance.now();
            this.generated++;
            this.telemetry.push({ key: r.key, depth: r.depth, waitMs: started - requested, encodeMs: encoded - started, gpuMs: done - encoded, totalMs: done - requested, at: done });
            if (this.telemetry.length > 2000) this.telemetry.splice(0, 1000);
            const data = await heights, oldData = await old;
            // A reset while this tile was finishing makes its heights stale.
            if (epoch === this.epoch) {
                this._keepHeights(r.key, data);
                if (oldData) this.oldHeights.set(r.key, oldData);
            }
            destroyTextures(textures);
            this.onTileReady?.(r.key);
        }).catch((error) => {
            this.failed++;
            console.error(`[carve lab] tile ${r.key} failed`, error);
        }).finally(() => this.inFlight.delete(r.key));
        this.inFlight.set(r.key, promise);
    }

    _keepHeights(key, data) {
        const depth = Number(key.slice(0, key.indexOf('/')));
        if (!this.heights.has(key) && depth > this.keepHeightsToDepth) this.heightOrder.push(key);
        this.heights.set(key, data);
        while (this.heightOrder.length > this.maxHeightTiles) this.heights.delete(this.heightOrder.shift());
    }

    /**
     * Ground height (m, without the feature) at a fine-unit point from the finest tile read back,
     * interpolated between texels as the vertex shader does; null if none.
     * With `depth`, only from tiles of that depth. `from`: this.oldHeights for the land without the landform.
     */
    heightAt(tree, x, y, depth = null, from = this.heights) {
        const size = this.world.tileSize;
        for (let d = depth ?? tree.maxDepth; d >= (depth ?? tree.rootDepth); d--) {
            const span = tree.span(d);
            const tx = Math.min(Math.floor(x / span), Math.floor((tree.bounds.x1 - 1) / span));
            const ty = Math.min(Math.floor(y / span), Math.floor((tree.bounds.y1 - 1) / span));
            const data = from.get(tree.key(d, tx, ty));
            if (!data) continue;
            const cx = Math.min(Math.max((x - tx * span) / span, 0), 1) * (size - 1);
            const cy = Math.min(Math.max((y - ty * span) / span, 0), 1) * (size - 1);
            const x0 = Math.min(Math.floor(cx), size - 2), y0 = Math.min(Math.floor(cy), size - 2);
            const fx = cx - x0, fy = cy - y0;
            const at = (i, j) => data[j * size + i];
            const h = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
            return h * this.world.heightScale;
        }
        return null;
    }

    /** Drop everything (the pool too) so every tile generates again. */
    reset() {
        this.epoch++;
        this.queue = [];
        this.queued.clear();
        this.oldHeights.clear();
        this.pool.clear();
    }

    async idle() { while (this.inFlight.size) await Promise.all([...this.inFlight.values()]); }

    /** Recent generation telemetry summary. */
    summary(windowMs = 5000) {
        const since = performance.now() - windowMs;
        const recent = this.telemetry.filter(t => t.at >= since);
        const stat = (key) => {
            const v = recent.map(t => t[key]).sort((a, b) => a - b);
            if (!v.length) return null;
            return { avg: v.reduce((a, b) => a + b, 0) / v.length, p95: v[Math.min(v.length - 1, Math.floor(v.length * 0.95))] };
        };
        return {
            tilesPerSecond: recent.length / (windowMs / 1000),
            queued: this.queue.length, inFlight: this.inFlight.size,
            generated: this.generated, failed: this.failed,
            wait: stat('waitMs'), encode: stat('encodeMs'), gpu: stat('gpuMs'), total: stat('totalMs'),
        };
    }
}
