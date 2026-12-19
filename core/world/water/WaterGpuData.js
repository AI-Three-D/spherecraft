// core/world/water/WaterGpuData.js
//
// GPU copy of the lakes and rivers for shaders (layout: waterWgsl.js), kept
// in sync with a WaterService:
// - index, two halves of 6 x N x N u32: (1) two lake slots per grid cell +
//   the graph-river debug bit; a lake first covers its graph cells, once
//   refined the cells under its 16 m mask; (2) per cell, the traced river
//   segments listed in it (first << 8 | count). Uploads only changed rows;
// - river segments: rebuilt whenever traced rivers change (160 bytes each,
//   a segment repeated in every cell its water can reach);
// - lake table: level, mask layer, tangent-plane frame (whole table per
//   change, 64 bytes a lake);
// - mask atlas: r8 layers of maskLayerSize^2, one per refined lake (max-
//   pooled when the lake's mask is larger); when full, the lake farthest
//   from the camera gives its layer up and falls back to level-only;
// - params uniform: switches and look, written every frame (time);

import { lakeMaskSdf, lakeSdfSmoothAt, resampleLakeMaskSdf } from './lakeMaskSdf.js';
import { LAKE_PARAMS_FLOATS, LAKE_RECORD_FLOATS, NARROW_RIVER_DRAW_M, NARROW_RIVER_HW_M, RIVER_MAX_SEGS_PER_CELL, RIVER_SEG_FLOATS, RIVER_SUB } from './waterWgsl.js';
import { dirToCell } from '../hydrology/waterGraph.js';
import { planeToDir, tangentBasis } from '../hydrology/lakeRefine.js';
import {resampleLakeSurfaceMask} from './lakeSurfaceField.js';
import {WATER_GPU_CAPACITY_DEFAULTS as CAPACITY} from './structuredWaterGpuCapacity.js';
import { RIVER_CARVE_DEFAULTS } from './riverShapeNoise.js';
import { riverMouths, riverMouthAt, riverWaterLevels } from './riverMouth.js';

export const WATER_LOOK_DEFAULTS = Object.freeze({
    deepColor: [0.02, 0.07, 0.082],   // albedo of shallow water (lit by sky + sun); toned from Whitewater's cyan by the owner
    openColor: [0.010, 0.026, 0.045], // albedo of open water, where no bed shows
    // The sky as the sky pass draws it at full day, before tone mapping (measured
    // over this atmosphere: sRGB 140 177 196 at exposure 0.75).
    skyColor: [0.24, 0.405, 0.55],
    reflection: 1,                    // sky reflection strength (x skyColor)
    sunGlitterGain: 3,               // shared across near and distant water
    moonGlitterGain: 16,             // visible moon reflection from the host's night-light intensity
    nightSkyFloorClear: 0.1,         // reflected sky on a clear moonless night
    nightSkyFloorCloudy: 0.035,      // reflected sky beneath complete cloud cover
    wind: 1,                          // scales the slopes wind gives the water (waterWgsl.js waterWind)
    distantMotionFadeStartM: 12000,    // camera altitude at which distant wind motion starts fading
    distantMotionFadeEndM: 30000,      // orbital water is stationary beyond this altitude
    // Per metre of water path (r, g, b). Keep the wet toe visible, but
    // attenuate the broad brown bed in shallow lake mouths (2026-10-29).
    // qtDiag.water.look({ absorption }) tunes the existing body treatment.
    absorption: [0.6, 0.26, 0.2],
    // Level of detail of still water: closer than this (m) it has the surface moving water
    // has (whitewaterLook.wgsl.js), fading into the distant water's statistics from 55 % of it.
    // Under the near meshes' fadeStartM: the terrain shading draws only the distant surface.
    lakeDetailM: 2000,
    // Close still water: how ruffled, and how much lace it shows in the gusts, 0..1.
    closeRuffle: 0.35,
    closeLace: 0,
    shoreSoftM: 0.06,                 // waterline fade-in depth: crisp, the ground draws the shore
    shoreTintDepthM: 3.0,             // depth over which the lake bed affects the water colour
    shoreTintFadeM: 2500,             // fade the shallow-water tint at distant LODs
    // Lakes whose shore is not solved yet are hidden closer than this (m).
    unsolvedLakeHideM: 2500,
    structuredRiverSurface: true,
    structuredRiverBody: true,
    structuredRiverSurfaceStartM: 1600,
    // Past the near meshes, which ground is under water comes from the tiles'
    // height texture, not their triangles (waterWgsl.js waterCoverHeight): far
    // tiles have a few triangles over a hundred texels, and the lake beds' and
    // shallows' mud showed from high up where the triangles stood above the water.
    farTexelCover: true,
});

// The sea: its level (m above the sphere). Set from the planet's oceanLevel
// (gameEngine.js _createWaterGpuData).
export const WATER_SEA_DEFAULTS = Object.freeze({
    levelM: 0,
    enabled: true,
});

// Near water (core/renderer/water/NearWaterRenderer.js): lakes and rivers
// closer than fadeEndM get a surface mesh at their level, and the terrain
// shading keeps only the water's body there (waterWgsl.js applyWater),
// handing over from fadeStartM. Off (qtDiag.water.nearMesh(false)): the
// terrain shading draws all water. Range: the owner (2026-10-06) wants the
// mesh about 4x as far as 400 m; beyond the aerial perspective's start
// (rendering.terrainShader.aerialFadeStartMeters, 400) the mesh applies it.
export const WATER_NEAR_DEFAULTS = Object.freeze({
    enabled: true,
    fadeStartM: 2000,
    fadeEndM: 3000,
});

// lakeEdgeAt: past this far (m) inside a drawn edge, distance no longer decides.
const LAKE_EDGE_RANK_M = 16;
const SLOT_MASK = 0x7fff;
const RIVER_BIT = 1 << 30;
// The cell's second word: its river block (+1) below bit 17, a third lake's
// slot above. Two lakes per cell dropped 161 cells of 112 lakes, ponds at
// river starts among them (owner 2026-10-13, water-look v80, v91).
const BLOCK_MASK = 0x1ffff;
const SLOT3_SHIFT = 17;
const LAKE_OVERFLOW_BIT = 0x80000000;
const LAKE_OVERFLOW_OFFSET_MASK = 0x3fffffff;

export class WaterGpuData {
    /**
     * @param {GPUDevice} device
     * @param {object} o  gridN, planetRadius, maxLakes, maskLayerSize, maxMaskLayers
     */
    constructor(device, { gridN = 512, planetRadius, maxLakes = CAPACITY.maxLakes, maskLayerSize = CAPACITY.maskLayerSize,
        maxMaskLayers = CAPACITY.maxMaskLayers, maskTilesPerAxis = 1, maxRiverSegs = CAPACITY.maxRiverSegs, maxRiverCells = CAPACITY.maxRiverCells,
        carve = null, structuredRiverSurface = true, maskAtlas = null,
        maxLakeOverlapEntries = maxLakes * 16, sea = null, heightScale = 0 } = {}) {
        this.device = device;
        this.N = gridN;
        this.R = planetRadius;
        this.maxLakes = maxLakes;
        this.S = maskLayerSize;
        this.maxLayers = maxMaskLayers;
        this.maskTilesPerAxis = maskTilesPerAxis;
        // maskAtlas (lakeMaskAtlasPlan): mask slots of several tile sizes,
        // one size per layer of dim^2; a lake takes the smallest tile that
        // holds its mask unpooled, else the largest. Otherwise one size.
        this._slots = null;
        if (maskAtlas) {
            this._slots = [];
            let layer = 0;
            for (const { size, slots } of maskAtlas.classes) {
                const tiles = maskAtlas.dim / size, perLayer = tiles * tiles;
                for (let s = 0; s < slots; s++) {
                    this._slots.push({ size, tiles, layer: layer + Math.floor(s / perLayer), tx: s % tiles, ty: Math.floor(s / tiles) % tiles });
                }
                layer += Math.ceil(slots / perLayer);
            }
            this.maxLayers = this._slots.length;
            this._atlasDim = maskAtlas.dim;
            this._atlasPool = maskAtlas.pool ?? 1;
            this._atlasLayers = Math.max(1, layer);
        }
        this.enabled = true;
        this.debugMode = 0;
        this.look = { ...WATER_LOOK_DEFAULTS,structuredRiverSurface };
        this.near = { ...WATER_NEAR_DEFAULTS };
        // The sea (seaSurface.wgsl.js, waterWgsl.js applyWater): everything under
        // levelM is ocean. available: the planet has a sea; enabled: drawn now
        // (the 'o' key, the old renderer's comparison: PlanetTerrainModule).
        this.sea = { ...WATER_SEA_DEFAULTS, ...(sea ?? {}), available: !!sea };
        this.sea.enabled = this.sea.available && this.sea.enabled !== false;
        // Metres per unit of the tiles' height texture (planetConfig.heightScale; 0 unknown).
        this.heightScale = Number.isFinite(heightScale) ? heightScale : 0;
        // River carve parameters (WaterService config.carve; riverCarve.wgsl.js), or null: no carve.
        this.carve = carve;
        const cells = 6 * gridN * gridN;
        const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
        // COPY_SRC: readable for checks (terrain-lab/lake-gpu-run.mjs).
        this.cells = cells;
        // Two halves of one u32 per cell, then a sub-list block per river cell (waterWgsl.js).
        this.subPerCell = RIVER_SUB * RIVER_SUB;
        this.maxRiverCells = maxRiverCells;
        this._lakeOverflowStart = 2 * cells + maxRiverCells * this.subPerCell;
        const indexLen = this._lakeOverflowStart + maxLakeOverlapEntries;
        this._lakeOverflow = new Map();
        this._lakeOverflowDirty = false;
        this.indexBuffer = device.createBuffer({ label: 'Water-index', size: indexLen * 4, usage: S | GPUBufferUsage.COPY_SRC });
        this.maxRiverSegs = maxRiverSegs;
        this.riversBuffer = device.createBuffer({ label: 'Water-rivers', size: maxRiverSegs * RIVER_SEG_FLOATS * 4, usage: S | GPUBufferUsage.COPY_SRC });
        this.lakesBuffer = device.createBuffer({ label: 'Lake-table', size: maxLakes * LAKE_RECORD_FLOATS * 4, usage: S });
        this.paramsBuffer = device.createBuffer({ label: 'Lake-params', size: LAKE_PARAMS_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.masksTexture = device.createTexture({
            label: 'Lake-masks', size: this._slots ? [this._atlasDim, this._atlasDim, this._atlasLayers]
                : [maskLayerSize*maskTilesPerAxis, maskLayerSize*maskTilesPerAxis, Math.ceil(maxMaskLayers/(maskTilesPerAxis*maskTilesPerAxis))], format: 'r8unorm',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        this.maskBytes = this.masksTexture.width * this.masksTexture.height * this.masksTexture.depthOrArrayLayers;
        this.masksView = this.masksTexture.createView({ dimension: '2d-array' });

        this.index = new Uint32Array(indexLen);
        this._segs = new Float32Array(maxRiverSegs * RIVER_SEG_FLOATS);
        this._appliedRivers = new Map(); // riverId -> traced record in the index
        this._riverCells = new Set();    // cells that list river segments
        this.riverSegCount = 0;
        this._table = new Float32Array(maxLakes * LAKE_RECORD_FLOATS);
        this._tableI32 = new Int32Array(this._table.buffer);
        this._params = new ArrayBuffer(LAKE_PARAMS_FLOATS * 4);
        this._ready = false;
        // Counts the changes of the cells' lakes (WaterCoverage.js).
        this.coverageVersion = 0;
        this._appliedVersion = -1;
        this._applied = new Map();     // lakeId -> refined record already in the index
        this._layerOf = new Map();     // lakeId -> mask layer
        this._layerOwner = new Array(this.maxLayers).fill(-1);
        this._dirtyRows = new Set();   // face * N + j
        this.lakeCount = 0;

    }

    /** True when a lake or a traced river is listed in a grid cell within radiusM of dir (9 probes). */
    hasWaterNear(dir, radiusM) {
        if (!this._ready) return false;
        const frame = { c: dir, ...tangentBasis(dir) };
        for (const [a, b] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const c = dirToCell(planeToDir(a * radiusM, b * radiusM, frame, this.R), this.N);
            if ((this.index[c] & ~RIVER_BIT) || this.index[this.cells + c]) return true;
        }
        return false;
    }

    /** True when river riverId is in the GPU lists (drawn and carved). */
    isRiverDrawn(riverId) {
        return this._inGpu?.has(riverId) ?? false;
    }

    /** Resources for a bind group (see waterWgsl.js WATER_BINDINGS). */
    get resources() {
        return { index: this.indexBuffer, lakes: this.lakesBuffer, masks: this.masksView, params: this.paramsBuffer, rivers: this.riversBuffer };
    }

    _lakeSlots(cell) {
        const overflow = this._lakeOverflow.get(cell);
        if (overflow) return overflow;
        const e = this.index[cell];
        return [e & SLOT_MASK, (e >>> 15) & SLOT_MASK, this.index[this.cells + cell] >>> SLOT3_SHIFT].filter(Boolean);
    }

    _writeLakeSlots(cell, slots) {
        if (slots.length > 3) {
            this._lakeOverflow.set(cell, slots);
            this._lakeOverflowDirty = true;
            return;
        }
        if (this._lakeOverflow.delete(cell)) this._lakeOverflowDirty = true;
        this.index[cell] = ((this.index[cell] & RIVER_BIT) | (slots[0] ?? 0) | ((slots[1] ?? 0) << 15)) >>> 0;
        this.index[this.cells + cell] = ((this.index[this.cells + cell] & BLOCK_MASK) | ((slots[2] ?? 0) << SLOT3_SHIFT)) >>> 0;
        this._dirtyRows.add(Math.floor(cell / this.N));
        this._dirtyRows.add(Math.floor((this.cells + cell) / this.N));
    }

    _setSlot(cell, slot) {
        const slots = this._lakeSlots(cell);
        if (!slots.includes(slot)) this._writeLakeSlots(cell, [...slots, slot]);
    }

    _clearSlot(cell, slot) {
        const slots = this._lakeSlots(cell);
        if (slots.includes(slot)) this._writeLakeSlots(cell, slots.filter(s => s !== slot));
    }

    // Common cells retain the compact three-slot lookup. Only crowded cells
    // use a sparse list in the existing index buffer. A dropped fourth lake
    // used to draw its sheet while rivers could not see it, drawing twice.
    _packLakeOverflow() {
        if (!this._lakeOverflowDirty) return;
        let end = this._lakeOverflowStart;
        for (const slots of this._lakeOverflow.values()) end += 1 + slots.length;
        if (end > this.index.length) throw new Error('Water lake overlap pool exhausted');
        let at = this._lakeOverflowStart;
        for (const [cell, slots] of this._lakeOverflow) {
            this.index[cell] = ((this.index[cell] & RIVER_BIT) | LAKE_OVERFLOW_BIT | (at & LAKE_OVERFLOW_OFFSET_MASK)) >>> 0;
            this.index[this.cells + cell] &= BLOCK_MASK;
            this.index[at++] = slots.length;
            this.index.set(slots, at); at += slots.length;
            this._dirtyRows.add(Math.floor(cell / this.N));
            this._dirtyRows.add(Math.floor((this.cells + cell) / this.N));
        }
        if (end > this._lakeOverflowStart) this.device.queue.writeBuffer(this.indexBuffer, this._lakeOverflowStart * 4,
            this.index, this._lakeOverflowStart, end - this._lakeOverflowStart);
        this._lakeOverflowDirty = false;
    }

    _lakeCellsOf(svc, id) {
        return svc.lakeCells.subarray(svc.lakeCellStart[id], svc.lakeCellStart[id + 1]);
    }

    /** Removes a lake from the index (its mask cells once refined, else its graph cells) and frees its layer. */
    _unapply(svc, id) {
        const rec = this._applied.get(id);
        for (const c of rec ? rec.maskCells : this._lakeCellsOf(svc, id)) this._clearSlot(c, id + 1);
        this._applied.delete(id);
        const layer = this._layerOf.get(id);
        if (layer !== undefined) { this._layerOwner[layer] = -1; this._layerOf.delete(id); }
    }

    _buildInitialIndex(svc) {
        this.index.fill(0);
        this._lakeOverflow.clear();
        this._lakeOverflowDirty = false;
        for (let c = 0; c < this.cells; c++) if (svc.riverOf[c] >= 0) this.index[c] |= RIVER_BIT;
        for (const lake of svc.lakes) {
            const slot = svc.rep(lake.id) + 1;
            for (const c of this._lakeCellsOf(svc, lake.id)) this._setSlot(c, slot);
        }
        this._packLakeOverflow();
        this.device.queue.writeBuffer(this.indexBuffer, 0, this.index);
        this.coverageVersion++;
        this._dirtyRows.clear();
        this.lakeCount = svc.lakes.length;
    }

    _flushRows() {
        this._packLakeOverflow();
        if (!this._dirtyRows.size) return;
        this.coverageVersion++;
        const rows = [...this._dirtyRows].sort((x, y) => x - y);
        // Contiguous row runs, one upload each.
        let start = rows[0], prev = rows[0];
        const flush = (r0, r1) => {
            const off = r0 * this.N, len = Math.min((r1 - r0 + 1) * this.N,this.index.length-off);
            this.device.queue.writeBuffer(this.indexBuffer, off * 4, this.index, off, len);
        };
        for (let k = 1; k < rows.length; k++) {
            if (rows[k] !== prev + 1) { flush(start, prev); start = rows[k]; }
            prev = rows[k];
        }
        flush(start, prev);
        this._dirtyRows.clear();
    }

    _distanceTo(svc, id, camDir) {
        const c = svc.lakes[id].frame.c;
        return Math.acos(Math.max(-1, Math.min(1, camDir[0] * c[0] + camDir[1] * c[1] + camDir[2] * c[2])));
    }

    /** A free mask slot for rec (see maskAtlas), or -1. */
    _freeSlot(rec) {
        if (!this._slots) return this._layerOwner.indexOf(-1);
        const need = Math.max(rec.frame.nx, rec.frame.ny) / (this._atlasPool ?? 1);
        let best = -1;
        for (let s = 0; s < this._slots.length; s++) {
            if (this._layerOwner[s] !== -1) continue;
            const size = this._slots[s].size, cur = best < 0 ? 0 : this._slots[best].size;
            if (best < 0 || (size >= need ? (cur < need || size < cur) : (cur < need && size > cur))) best = s;
        }
        return best;
    }

    _allocLayer(svc, id, camDir, rec) {
        let layer = this._freeSlot(rec);
        if (layer < 0) {
            // Evict the farthest lake that has a layer (if it is farther than this one).
            let far = -1, farD = this._distanceTo(svc, id, camDir);
            for (let l = 0; l < this.maxLayers; l++) {
                const d = this._distanceTo(svc, this._layerOwner[l], camDir);
                if (d > farD) { farD = d; far = l; }
            }
            if (far < 0) return -1;
            this._layerOf.delete(this._layerOwner[far]);
            layer = far;
        }
        this._layerOwner[layer] = id;
        this._layerOf.set(id, layer);
        return layer;
    }

    // Lakes near rivers that changed: their band trimmed again and uploaded.
    _uploadMask(rec, layer, mask = rec.mask) {
        const slot = this._slots?.[layer];
        const { nx, ny } = rec.frame, S = slot ? slot.size : this.S;
        const tiles=this.maskTilesPerAxis,origin=slot?{x:slot.tx*S,y:slot.ty*S,z:slot.layer}
            :{x:layer%tiles*S,y:Math.floor(layer/tiles)%tiles*S,z:Math.floor(layer/(tiles*tiles))};
        if(rec.surfaceDepthMask) {
            const out=resampleLakeSurfaceMask(rec,mask,S);
            this.device.queue.writeTexture({texture:this.masksTexture,origin},out,
                {bytesPerRow:S,rowsPerImage:S},{width:S,height:S,depthOrArrayLayers:1});
            return;
        }
        if (this._sdfMasks(rec)) {
            // Signed distance to the solved water (lakeMaskSdf.js), per record.
            this._sdfCache ??= new WeakMap();
            let F = this._sdfCache.get(rec);
            if (!F) this._sdfCache.set(rec, (F = lakeMaskSdf(rec.mask, nx, ny, rec.frame.spacing)));
            const out = resampleLakeMaskSdf(F, nx, ny, S);
            this.device.queue.writeTexture({ texture: this.masksTexture, origin }, out,
                { bytesPerRow: S, rowsPerImage: S }, { width: S, height: S, depthOrArrayLayers: 1 });
            return;
        }
        const out = new Uint8Array(S * S);
        for (let b = 0; b < S; b++) {
            const j0 = Math.floor(b * ny / S), j1 = Math.max(j0 + 1, Math.floor((b + 1) * ny / S));
            for (let a = 0; a < S; a++) {
                const i0 = Math.floor(a * nx / S), i1 = Math.max(i0 + 1, Math.floor((a + 1) * nx / S));
                let v = 0;
                for (let j = j0; j < j1 && !v; j++) for (let i = i0; i < i1; i++) if (mask[j * nx + i]) { v = 255; break; }
                out[b * S + a] = v;
            }
        }
        this.device.queue.writeTexture({ texture: this.masksTexture, origin }, out,
            { bytesPerRow: S, rowsPerImage: S }, { width: S, height: S, depthOrArrayLayers: 1 });
    }

    /** Masks as signed distances, every solved lake except depth masks: its bed in the terrain is carved from the
     *  distance to its shore (riverCarve.wgsl.js LAKE_BED), with or without the mask atlas. */
    _sdfMasks(rec) {
        return !rec.surfaceDepthMask;
    }

    _writeTable(svc) {
        const t = this._table, ti = this._tableI32, F = LAKE_RECORD_FLOATS;
        for (const lake of svc.lakes) {
            const id = lake.id;
            if (id >= this.maxLakes) break;
            const o = id * F;
            const rec = this._applied.get(id);
            const fr = rec?.frame ?? lake.frame;
            t[o] = rec?.level ?? lake.level;
            ti[o + 1] = rec ? (this._layerOf.get(id) ?? -1) : -1;
            if (ti[o + 1] >= 0 && this._slots) {
                const s = this._slots[ti[o + 1]];
                ti[o + 1] = s.layer | (s.tx << 8) | (s.ty << 12) | (s.tiles << 16);
            } else if(ti[o+1]>=0&&this.maskTilesPerAxis>1) {
                const slot=ti[o+1],tiles=this.maskTilesPerAxis;
                ti[o+1]=Math.floor(slot/(tiles*tiles))|((slot%tiles)<<8)|((Math.floor(slot/tiles)%tiles)<<12)|(tiles<<16);
            }
            t[o + 2] = fr.nx * fr.spacing; t[o + 3] = fr.ny * fr.spacing;
            t.set([fr.c[0], fr.c[1], fr.c[2], fr.x0], o + 4);
            t.set([fr.e1[0], fr.e1[1], fr.e1[2], fr.y0], o + 8);
            // < 0: a signed-distance mask, water within -value metres of the
            // solved water (half a solve cell); > 0: a depth mask's range.
            t.set([fr.e2[0], fr.e2[1], fr.e2[2], rec && this._sdfMasks(rec) ? -0.5 * rec.frame.spacing : rec?.surfaceDepthRangeM ?? 0], o + 12);
        }
        const n = Math.min(svc.lakes.length, this.maxLakes) * F;
        this.device.queue.writeBuffer(this.lakesBuffer, 0, t, 0, n);
    }

    /**
     * Per frame. Syncs lake data when the service changed and writes params.
     * @param {object} svc            WaterService
     * @param {{x,y,z}} cameraPos     world position (planet centred at origin)
     * @param {number} time           seconds
     * @param {{windSpeed?: number, cloudCoverage?: number} | null} environment  live weather, if available
     * @param {object | null} lighting  host lighting uniforms, if available
     */
    update(svc, cameraPos, time = 0, environment = null, lighting = null) {
        if (svc?.state === 'ready' && svc.lakeCells) {
            if (!this._ready) { this._buildInitialIndex(svc); this._ready = true; }
            if (svc.version !== this._appliedVersion) {
                const l = Math.hypot(cameraPos.x, cameraPos.y, cameraPos.z) || 1;
                const camDir = [cameraPos.x / l, cameraPos.y / l, cameraPos.z / l];
                // Lakes the service no longer publishes (streamed out) leave the index and free their layer.
                for (const id of [...this._applied.keys()]) if (!svc.refined.has(id)) this._unapply(svc, id);
                for (const [id, rec] of svc.refined) {
                    if (this._applied.get(id) === rec || !rec.maskCells) continue;
                    // The lake's old footprint, and those of lakes merged into it,
                    // give way to the cells under its mask.
                    this._unapply(svc, id);
                    for (const m of rec.merged ?? []) this._unapply(svc, m);
                    for (const c of rec.maskCells) this._setSlot(c, id + 1);
                    const layer = this._allocLayer(svc, id, camDir, rec);
                    if (layer >= 0) this._uploadMask(rec, layer);
                    this._applied.set(id, rec);
                }
                let riversChanged = false;
                for (const [rid] of this._appliedRivers) {
                    if (svc.riverRecs?.has(rid)) continue;
                    this._appliedRivers.delete(rid);
                    riversChanged = true;
                }
                for (const [rid, rec] of svc.riverRecs ?? []) {
                    if (this._appliedRivers.get(rid) === rec) continue;
                    // The traced river replaces its graph cells in the debug view.
                    for (const c of svc.rivers[rid].cells) {
                        if (svc.riverOf[c] === rid && (this.index[c] & RIVER_BIT)) { this.index[c] &= ~RIVER_BIT; this._dirtyRows.add(Math.floor(c / this.N)); }
                    }
                    this._appliedRivers.set(rid, rec);
                    riversChanged = true;
                }
                if (riversChanged) this._rebuildRivers(camDir);
                this._flushRows();
                this._writeTable(svc);
                this._appliedVersion = svc.version;
            } else if (this._droppedRivers > 0 && this._layoutDir) {
                // Rivers were left out of the full buffer: lay out again once
                // the camera has moved 2 km (nearest rivers first).
                const l = Math.hypot(cameraPos.x, cameraPos.y, cameraPos.z) || 1;
                const camDir = [cameraPos.x / l, cameraPos.y / l, cameraPos.z / l];
                const L = this._layoutDir;
                if (Math.acos(Math.min(1, camDir[0] * L[0] + camDir[1] * L[1] + camDir[2] * L[2])) * this.R > 2000) {
                    this._rebuildRivers(camDir);
                    this._flushRows();
                }
            }
        }
        const p = this._params, u = new Uint32Array(p), f = new Float32Array(p), L = this.look;
        u[0] = this.N; u[1] = this.enabled && this._ready ? 1 : 0; u[2] = this.debugMode >>> 0; u[3] = this._appliedRivers.size;
        f[4] = this.R; f[5] = time; f[6] = L.lakeDetailM; f[7] = L.shoreSoftM;
        f.set([L.deepColor[0], L.deepColor[1], L.deepColor[2], L.reflection], 8);
        f.set([L.absorption[0], L.absorption[1], L.absorption[2], L.closeLace], 12);
        f.fill(0, 16, 24);
        f.set([L.skyColor[0], L.skyColor[1], L.skyColor[2], L.wind], 16);
        f[20] = Math.max(0, L.distantMotionFadeStartM);
        f[21] = Math.max(f[20] + 1, L.distantMotionFadeEndM);
        f[23] = Math.max(0.01, L.shoreTintDepthM);
        f.set([this.whitewaterLook ? 1 : 0, Math.max(1, L.shoreTintFadeM), L.structuredRiverSurfaceStartM, L.unsolvedLakeHideM ?? 2500], 24);
        // River cross-section (waterWgsl.js WaterParams.carve / .bank). The
        // shading uses it too, so it is set even with the carve off.
        const C = { ...RIVER_CARVE_DEFAULTS, ...(this.carve ?? {}) };
        f[22] = Math.min(Math.max(C.bankCutM, 0.5), 24);
        f.set([this.carve?.enabled ? 1 : 0, C.bankW, C.blendW, C.waterFrac], 28);
        f.set([C.bankH, C.bankSoftM, C.bankGrade, Math.min(Math.max(C.bankDetail, 0), 1)], 32);
        f.set([C.widthVar, C.wobble, C.bankVar, C.islandHeightM], 36);
        const nr = this.near;
        f.set(nr.enabled ? [nr.fadeStartM, nr.fadeEndM, 1, 0] : [0, 0, 0, 0], 40);
        // Wind is a normalized weather signal for the far ripple field. Keep a
        // moderate default for hosts that do not provide an environment.
        f[43] = Number.isFinite(environment?.windSpeed)
            ? Math.min(1, Math.max(0, environment.windSpeed / 20)) : 0.4;
        f.set([L.openColor[0], L.openColor[1], L.openColor[2], L.closeRuffle], 44);
        const sea = this.sea;
        f.set([sea.levelM, sea.available && sea.enabled ? 1 : 0, this.heightScale, L.farTexelCover ? 1 : 0], 48);
        const moonDir = lighting?.moonLightDirection?.value;
        const moonIntensity = lighting?.moonLightIntensity?.value;
        const clouds = Number.isFinite(environment?.cloudCoverage) ? Math.min(1, Math.max(0, environment.cloudCoverage)) : 0;
        const validMoon = Number.isFinite(moonDir?.x) && Number.isFinite(moonDir?.y) && Number.isFinite(moonDir?.z) &&
            Math.hypot(moonDir.x, moonDir.y, moonDir.z) > 1e-6;
        f.set(validMoon ? [moonDir.x, moonDir.y, moonDir.z, Math.max(0, Number.isFinite(moonIntensity) ? moonIntensity : 0) * (1 - 0.8 * clouds)] : [0, 1, 0, 0], 52);
        f.set([clouds, Math.max(0, L.moonGlitterGain), Math.max(0, L.nightSkyFloorClear), Math.max(0, L.nightSkyFloorCloudy)], 56);
        f.set([Math.max(0, L.sunGlitterGain), 0, 0, 0], 60);
        this.device.queue.writeBuffer(this.paramsBuffer, 0, p);
    }

    /** This frame's WaterParams (layout: waterWgsl.js), for shaders that bind their own copy. */
    get paramsData() {
        return this._params;
    }

    /**
     * Lakes with a solved shore (mask layer) whose patch comes within rangeM
     * of the camera, nearest first: ids (= lake table slots).
     * @param {{x,y,z}} cameraPos  planet-centred
     */
    lakesNear(cameraPos, rangeM, max = 16) {
        const r = Math.hypot(cameraPos.x, cameraPos.y, cameraPos.z) || 1;
        const d = [cameraPos.x / r, cameraPos.y / r, cameraPos.z / r];
        const found = [];
        for (const [id, rec] of this._applied) {
            if (!(this._layerOf.get(id) >= 0)) continue;
            const fr = rec.frame;
            const k = d[0] * fr.c[0] + d[1] * fr.c[1] + d[2] * fr.c[2];
            if (k <= 0) continue;
            // The camera in the lake's tangent plane, its distance from the patch.
            const px = (d[0] * fr.e1[0] + d[1] * fr.e1[1] + d[2] * fr.e1[2]) / k * this.R;
            const py = (d[0] * fr.e2[0] + d[1] * fr.e2[1] + d[2] * fr.e2[2]) / k * this.R;
            const x1 = fr.x0 + fr.nx * fr.spacing, y1 = fr.y0 + fr.ny * fr.spacing;
            const dx = Math.max(fr.x0 - px, 0, px - x1), dy = Math.max(fr.y0 - py, 0, py - y1);
            const dist = Math.hypot(dx, dy, r - this.R - rec.level);
            if (dist < rangeM) found.push({ id, dist });
        }
        return found.sort((a, b) => a.dist - b.dist).slice(0, max).map(e => e.id);
    }

    /**
     * The lake whose mask (water or shore band) covers a unit direction, as
     * the near water shaders test it (refined, with a mask layer):
     * { id, level }, or null.
     */
    lakeAt(dir) {
        const cell = dirToCell(dir, this.N);
        for (const slot of this._lakeSlots(cell)) {
            const id = slot - 1, rec = slot ? this._applied.get(id) : null;
            if (!rec || !(this._layerOf.get(id) >= 0)) continue;
            const fr = rec.frame;
            const k = dir[0] * fr.c[0] + dir[1] * fr.c[1] + dir[2] * fr.c[2];
            if (k <= 0) continue;
            const i = Math.floor(((dir[0] * fr.e1[0] + dir[1] * fr.e1[1] + dir[2] * fr.e1[2]) / k * this.R - fr.x0) / fr.spacing);
            const j = Math.floor(((dir[0] * fr.e2[0] + dir[1] * fr.e2[1] + dir[2] * fr.e2[2]) / k * this.R - fr.y0) / fr.spacing);
            if (i >= 0 && j >= 0 && i < fr.nx && j < fr.ny && rec.mask[j * fr.nx + i]) return { id, level: rec.level };
        }
        return null;
    }

    /**
     * The lake nearest its drawn edge at a unit direction, by the lake
     * sheets' own rule (signed-distance mask, half a solve cell beyond the
     * solved water): { id, level, inside } (inside: metres inside the drawn
     * edge, negative outside), or null where no lake lists the cell. Beyond
     * LAKE_EDGE_RANK_M inside, the higher of overlapping lakes.
     */
    lakeEdgeAt(dir) {
        let best = null, bestRank = -Infinity;
        for (const slot of this._lakeSlots(dirToCell(dir, this.N))) {
            const id = slot - 1, rec = slot ? this._applied.get(id) : null;
            if (!rec || !(this._layerOf.get(id) >= 0)) continue;
            const fr = rec.frame;
            const k = dir[0] * fr.c[0] + dir[1] * fr.c[1] + dir[2] * fr.c[2];
            if (k <= 0) continue;
            const x = (dir[0] * fr.e1[0] + dir[1] * fr.e1[1] + dir[2] * fr.e1[2]) / k * this.R;
            const y = (dir[0] * fr.e2[0] + dir[1] * fr.e2[1] + dir[2] * fr.e2[2]) / k * this.R;
            let inside;
            if (this._sdfMasks(rec)) {
                this._sdfCache ??= new WeakMap();
                let F = this._sdfCache.get(rec);
                if (!F) this._sdfCache.set(rec, (F = lakeMaskSdf(rec.mask, fr.nx, fr.ny, fr.spacing)));
                inside = lakeSdfSmoothAt(F, fr, x, y) + 0.5 * fr.spacing;
            } else {
                const i = Math.floor((x - fr.x0) / fr.spacing), j = Math.floor((y - fr.y0) / fr.spacing);
                inside = i >= 0 && j >= 0 && i < fr.nx && j < fr.ny && rec.mask[j * fr.nx + i] ? 1 : -1;
            }
            // Well inside two overlapping lakes their masks saturate alike: by
            // distance alone the choice flipped texel by texel between their
            // levels. The higher water is the surface seen there.
            const rank = Math.min(inside, LAKE_EDGE_RANK_M);
            if (rank > bestRank || (rank === bestRank && rec.level > best.level)) {
                // body: over the lake's own cells (not its rings), where the export says (null: it does not)
                let body = null;
                if (rec.body) {
                    const i = Math.floor((x - fr.x0) / fr.spacing), j = Math.floor((y - fr.y0) / fr.spacing);
                    body = i >= 0 && j >= 0 && i < fr.nx && j < fr.ny && rec.body[j * fr.nx + i] === 1;
                }
                best = { id, level: rec.level, inside, body }; bestRank = rank;
            }
        }
        return best;
    }

    /**
     * Lays out every traced river's segments per sub-cell (rec.segCells:
     * cell * SUB^2 + sub, waterGraph.js dirToCellSub): a block of sub-lists
     * per river cell (index half 2 points at it), and uploads them. Nearest
     * rivers first when the buffers are full. Narrow streams only within
     * NARROW_RIVER_DRAW_M (sub-pixel beyond): ~1,400 mountain streams pushed
     * distant big rivers out of the full buffer (lake-recovery run 23).
     */
    _rebuildRivers(camDir) {
        const F = RIVER_SEG_FLOATS, SS = this.subPerCell, lists = new Map(), rowsOf = new Map();
        const narrowCos = Math.cos(NARROW_RIVER_DRAW_M / this.R);
        let beyond = 0;
        // Nearest rivers first, by their nearest point (a river's source can
        // be far while it runs past the camera: lab 2026-10-05).
        const recs = [...this._appliedRivers.entries()].map(([rid, rec]) => {
            const P = rec.points, st = rec.stride, n = P.length / st;
            let cosA = -2;
            for (let k = 0; k < n; k = (k + 4 < n || k === n - 1) ? k + 4 : n - 1) cosA = Math.max(cosA, camDir[0] * P[k * st] + camDir[1] * P[k * st + 1] + camDir[2] * P[k * st + 2]);
            return { rid, rec, far: -cosA };
        }).filter(({ rec, far }) => {
            if (-far >= narrowCos || !this._isNarrow(rec)) return true;
            beyond++;
            return false;
        }).sort((a, b) => a.far - b.far);
        const ridOf = new Map(recs.map(r => [r.rec, r.rid]));
        let total = 0, dropped = 0;
        const inGpu = new Set();
        for (const { rid, rec } of recs) {
            const n = rec.points.length / rec.stride;
            const need = rec.segCells.length;
            if (total + need > this.maxRiverSegs) { dropped++; continue; }
            total += need;
            inGpu.add(rid);
            for (let k = 0; k + 1 < n; k++) {
                for (let m = rec.segCellStart[k]; m < rec.segCellStart[k + 1]; m++) {
                    const c = rec.segCells[m];
                    let list = lists.get(c);
                    if (!list) lists.set(c, (list = []));
                    if (list.length / 2 < RIVER_MAX_SEGS_PER_CELL) list.push(rec, k);
                }
            }
        }
        const subs = [...lists.keys()].sort((a, b) => a - b);
        const blockOf = new Map();   // river cell -> block
        let next = 0, full = 0;
        for (const id of subs) {
            const c = Math.floor(id / SS);
            let block = blockOf.get(c);
            if (block === undefined) {
                if (blockOf.size >= this.maxRiverCells) { full++; continue; }
                block = blockOf.size;
                blockOf.set(c, block);
                const b0 = 2 * this.cells + block * SS;
                this.index.fill(0, b0, b0 + SS);
            }
            const list = lists.get(id), first = next;
            for (let m = 0; m < list.length; m += 2) {
                const rec = list[m], k = list[m + 1], o = next * F;
                let rows = rowsOf.get(rec);
                if (!rows) rowsOf.set(rec, (rows = this._riverRows(rec)));
                this._segs.set(rows.subarray(k * F, (k + 1) * F), o);
                this._segs[o + 22] = ridOf.get(rec) ?? -1;
                next++;
            }
            this.index[2 * this.cells + block * SS + (id % SS)] = (first << 8) | (list.length / 2);
        }
        for (const [c, block] of blockOf) {
            const idx = this.cells + c;
            if ((this.index[idx] & BLOCK_MASK) !== block + 1) { this.index[idx] = ((this.index[idx] & ~BLOCK_MASK) | (block + 1)) >>> 0; this._dirtyRows.add(Math.floor(idx / this.N)); }
        }
        for (const c of this._riverCells) {
            if (blockOf.has(c)) continue;
            const idx = this.cells + c;
            this.index[idx] = (this.index[idx] & ~BLOCK_MASK) >>> 0; this._dirtyRows.add(Math.floor(idx / this.N));
        }
        // The used blocks, whole rows.
        const b0 = 2 * this.cells, b1 = b0 + blockOf.size * SS;
        for (let r = Math.floor(b0 / this.N); r * this.N < b1; r++) this._dirtyRows.add(r);
        this._riverCells = new Set(blockOf.keys());
        if (full) console.warn(`[Water] river cell blocks full: ${full} sub-cells not listed`);
        if (next) this.device.queue.writeBuffer(this.riversBuffer, 0, this._segs, 0, next * F);
        this.riverSegCount = next;
        this._inGpu = inGpu;
        // Left-out rivers are laid out again once the camera has moved (update).
        this._droppedRivers = dropped + beyond;
        this._layoutDir = camDir;
        if (dropped) console.warn(`[Water] river segment buffer full: ${dropped} far rivers not drawn`);
    }

    /**
     * A river's segment rows (WaterRiverSeg, RIVER_SEG_FLOATS each; the
     * river id is the caller's). Cached per record when they depend on it
     * alone: stride >= 20 records carry their water levels (riverWaterLevels);
     * older traces read the applied lakes. Built per segment, not per listing.
     */
    _riverRows(rec) {
        let rows = rec.stride >= 20 ? this._rowCache?.get(rec) : null;
        if (rows) return rows;
        const F = RIVER_SEG_FLOATS, P = rec.points, st = rec.stride, n = P.length / st, arc = this._arcLengths(rec);
        const wl = riverWaterLevels(rec, arc, (d) => this.lakeAt(d)), mouths = riverMouths(rec, arc);
        rows = new Float32Array(Math.max(0, n - 1) * F);
        for (let k = 0; k + 1 < n; k++) {
            const a = k * st, b = (k + 1) * st;
            // WaterRiverSeg (waterWgsl.js): p0, eta0, p1, eta1, hw, thalweg,
            // pool, skew, speed, foam, arc length at both ends, river id,
            // water level, lake guard, island, bend curvature, lake rims (points: waterWorkerCore.js).
            const ext = st >= 12;
            // Water level (points 16 on records that have it, else the design
            // level), eased to the lakes at the river's ends (riverWaterLevels,
            // as the near ribbons have it).
            const wlA = wl[k], wlB = wl[k + 1];
            const mouth=riverMouthAt(mouths,.5*(arc[k]+arc[k+1]));
            rows.set([P[a], P[a + 1], P[a + 2], P[a + 3], P[b], P[b + 1], P[b + 2], P[b + 3],
                P[a + 4], P[b + 4], P[a + 3] - P[a + 5], P[b + 3] - P[b + 5],
                ext ? P[a + 9] : 0, ext ? P[b + 9] : 0, ext ? P[a + 10] : 0, ext ? P[b + 10] : 0,
                P[a + 6], P[b + 6], ext ? P[a + 11] : 0, ext ? P[b + 11] : 0,
                arc[k], arc[k + 1], -1,
                // Distant coverage from the channel profile (waterRiverAtView):
                // the carve cuts every listed segment's wet core to that
                // profile (riverCarveSegment_d), traced or structured, while
                // coarse triangles miss the channel (rivers drew as a brown
                // strip with cyan spots from the air, owner 2026-10-11).
                // 2: structured (opaque far body), 1: traced (ground seen through it).
                this.carve?.enabled===true&&st>=20&&P[a+19]===0&&P[b+19]===0
                    &&Math.max(Math.abs(wlA),Math.abs(wlB),Math.abs(P[a+3]-P[a+5]),Math.abs(P[b+3]-P[b+5]))<=10000
                    ?(rec.structured===true?2:1):0,
                wlA, wlB, st >= 20 ? P[a + 18] : -1e20, st >= 20 ? P[b + 18] : -1e20,
                st >= 20 ? P[a + 19] : 0, st >= 20 ? P[b + 19] : 0, st >= 20 ? P[a + 12] : 0, st >= 20 ? P[b + 12] : 0,
                // Lake rims of the banks (14 left, 15 right; none on older records).
                st >= 20 ? P[a + 14] : -1e4, st >= 20 ? P[b + 14] : -1e4, st >= 20 ? P[a + 15] : -1e4, st >= 20 ? P[b + 15] : -1e4,
                ...(mouth?[mouth.s,mouth.level,mouth.sign*mouth.hw,mouth.landM]:[0,0,0,0])], k * F);
        }
        if (st >= 20) (this._rowCache ??= new WeakMap()).set(rec, rows);
        return rows;
    }

    /** Every point's half-width below NARROW_RIVER_HW_M (cached per record). */
    _isNarrow(rec) {
        this._narrowCache ??= new WeakMap();
        let narrow = this._narrowCache.get(rec);
        if (narrow === undefined) {
            const P = rec.points, st = rec.stride;
            narrow = true;
            for (let o = 4; o < P.length && narrow; o += st) narrow = P[o] < NARROW_RIVER_HW_M;
            this._narrowCache.set(rec, narrow);
        }
        return narrow;
    }

    /** Arc length (m) of each point of a traced river (cached per record). */
    _arcLengths(rec) {
        this._arcCache ??= new WeakMap();
        let arc = this._arcCache.get(rec);
        if (arc) return arc;
        const P = rec.points, st = rec.stride, n = P.length / st;
        arc = new Float64Array(n);
        for (let k = 1; k < n; k++) {
            arc[k] = arc[k - 1] + Math.hypot(P[k * st] - P[(k - 1) * st], P[k * st + 1] - P[(k - 1) * st + 1], P[k * st + 2] - P[(k - 1) * st + 2]) * this.R;
        }
        this._arcCache.set(rec, arc);
        return arc;
    }

    destroy() {
        this.indexBuffer.destroy(); this.lakesBuffer.destroy(); this.paramsBuffer.destroy(); this.masksTexture.destroy(); this.riversBuffer.destroy();
    }
}

/**
 * Mask atlas for a service that solves every lake (refine.precompute):
 * slots per tile size, from each graph lake's patch frame. The solved masks
 * are cropped to the water (waterWorkerCore solveLake crop): the coarse
 * extent is the frame less the solve margins (lakeRefine.lakePatchFrame:
 * max(1500 m, 0.3 x extent) a side), grown 25 % for basins wider at fine scale.
 * 1024^2 layers keep tile coordinates within the shader's 4 bits down to
 * 64^2 tiles (small mountain lakes; reserve: slots for lakes added later).
 * @returns {{ dim: number, classes: { size: number, slots: number }[], bytes: number }}
 */
export function lakeMaskAtlasPlan(lakes, { dim = 1024, sizes = [512, 256, 128, 64], slack = 1.25, pool = 2, reserve = 0 } = {}) {
    const asc = sizes.slice().sort((a, b) => a - b), counts = new Map(asc.map(s => [s, 0]));
    for (const { frame: f } of lakes) {
        const W = Math.max(f.nx, f.ny) * f.spacing, extent = W >= 8000 ? W / 1.6 : Math.max(0, W - 3000);
        const cells = (extent * 1.25) / f.spacing + 8;
        // Up to pool x pooled before taking a larger tile (the 16 m solves
        // drew lakes over 8 km with 512^2 at ~70 m a texel).
        const size = asc.find(s => s * pool >= cells) ?? asc[asc.length - 1];
        counts.set(size, counts.get(size) + 1);
    }
    // reserve: lakes added later (mountain lakes), in the smallest tiles.
    counts.set(asc[0], counts.get(asc[0]) + reserve / slack);
    const classes = asc.slice().reverse().map(size => ({ size, slots: Math.ceil(counts.get(size) * slack) + 4 }));
    const layers = classes.reduce((n, c) => n + Math.ceil(c.slots / (dim / c.size) ** 2), 0);
    return { dim, classes, pool, bytes: layers * dim * dim };
}

/**
 * Predicate (face, depth, x, y) for quadtree tiles touching any of the grid
 * cells (water graph cube grid, N per face side) or within marginCells of
 * one (tile normals read a border beyond the tile). Tile x, y index face U,
 * V at 2^depth tiles per side, as the cells do at N.
 */
export function tilesTouchingCells(cells, N, marginCells = 1) {
    const byFace = new Map();
    for (const c of cells) {
        const face = Math.floor(c / (N * N)), r = c % (N * N);
        let list = byFace.get(face);
        if (!list) byFace.set(face, (list = []));
        list.push(r);
    }
    const sets = new Map([...byFace].map(([f, list]) => [f, new Set(list)]));
    return (face, depth, x, y) => {
        const list = byFace.get(face);
        if (!list) return false;
        const g = 2 ** depth;
        const i0 = Math.max(0, Math.floor((x / g) * N) - marginCells), i1 = Math.min(N - 1, Math.ceil(((x + 1) / g) * N) - 1 + marginCells);
        const j0 = Math.max(0, Math.floor((y / g) * N) - marginCells), j1 = Math.min(N - 1, Math.ceil(((y + 1) / g) * N) - 1 + marginCells);
        if ((i1 - i0 + 1) * (j1 - j0 + 1) <= list.length) {
            const set = sets.get(face);
            for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (set.has(j * N + i)) return true;
            return false;
        }
        return list.some(r => { const i = r % N, j = Math.floor(r / N); return i >= i0 && i <= i1 && j >= j0 && j <= j1; });
    };
}
