// The forest: one ecological field (core/world/forest/forestField.wgsl.js), drawn at every distance.
//  - near: opaque procedural trees, three mesh LODs by projected size;
//  - middle: octahedral impostors baked from the same meshes (ForestImpostors.js), thinned by nested lattice bands;
//  - far and orbit: the realized canopy the ecology writer makes from the same field (forestCanopy), shaded on the
//    terrain (forestCanopy.wgsl.js);
//  - sun shadows in two cascades every receiver reads (nearShadowAt), Hi-Z occlusion of the last frame (ForestHiZ.js,
//    shared with ground cover), the forest's air and light shafts (ForestAtmosphere.js).
// Placement and culling run on the GPU each frame (forestPlace.wgsl.js) into indirect draws.
import { GroundFrame } from '../../world/ecology/GroundFrame.js';
import { WindField } from '../../world/ecology/WindField.js';
import { Logger } from '../../../shared/Logger.js';
import { buildForestArchetypes, uploadForestArchetypes } from './forestAssets.js';
import { SPECIES_BY_ID, SPECIES_KEYS, VARIANTS, speciesAges } from './trees/species.js';
import { FOREST_ENCLOSURE_BASE, FOREST_FRAME_FLOATS, FOREST_MAX_BUCKETS, FOREST_PACK_WGSL, FOREST_STAND_ROWS, TREE_RECORD_BYTES, buildForestPlaceWGSL } from './forestPlace.wgsl.js';
import { DRAW_FRAME_FLOATS, HOLE_METRES, HOLE_TILE, buildForestDrawWGSL } from './forestDraw.wgsl.js';
import { TREE_VERTEX_BUFFERS } from './forestShading.wgsl.js';
import { FOREST_SHADOW_FLOATS } from './forestShadow.wgsl.js';
import { ForestImpostors } from './ForestImpostors.js';
import { ForestHiZ } from './ForestHiZ.js';
import { ForestAtmosphere } from './ForestAtmosphere.js';
import { FOREST_CANOPY_FULL, FOREST_CANOPY_NEAR } from './forestCanopy.wgsl.js';

export const FOREST_DEFAULTS = Object.freeze({
    enabled: false,
    // Individual trees to reach (m), dithering into the canopy mesh from fadeStart; meshes (not impostors) to geometryEnd.
    reach: 480, fadeStart: 300, geometryEnd: 260,
    // Projected bounding radius in pixels above which a tree takes LOD0, LOD1, LOD2 (below: impostor).
    lodPixels: [280, 110, 45],
    // Trees are placed by the area their crowns hide as drawn (forestTreeAt): 1.15 makes up for trees under the stand's
    // top (smaller crowns) and crowns overlapping.
    density: 1.15, treeCapacity: 196608,
    // Stand masks (forestField.wgsl.js FOREST_FIELD_DEFAULTS).
    standScale: 700, standLow: 0.2, standHigh: 0.42, standDetailScale: 45, standDetailStrength: 0.12,
    // Shadow cascades: half widths (m), map size per cascade, depth range (m), biases (m).
    // The far cascade holds every tree drawn (to reach), so trees cast shadows wherever they stand, also seen from the air
    // (at 240 m the trees beyond stood on unshaded ground: dots on bright grass); texels about half a metre as before.
    shadowNear: 40, shadowFar: 500, shadowMapSize: 2048, shadowFarSize: 2048, shadowFarEvery: 4, shadowDepth: 600,
    shadowBiasNear: 0.06, shadowBiasFar: 0.45,
    impostorAlpha: 0.42,
    // The forest's density: every stand's canopy cover times this (1 as authored in the ecology registry); setDensity.
    densityScale: 1,
});
/** Density choices for the settings (ForestPass.setDensity): the authored stands' cover times scale. */
export const FOREST_DENSITY_TIERS = Object.freeze([
    { name: 'sparse', scale: 0.5 }, { name: 'open', scale: 0.75 }, { name: 'as authored', scale: 1 }, { name: 'dense', scale: 1.3 },
]);
const A_BUCKETS = 7;
/** Per species: shares of young trees, old trees and snags (species.js). */
export const forestAges = () => speciesAges();

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };

export class ForestPass {
    constructor(options) {
        Object.assign(this, options);
        const raw = options.config ?? {};
        this.config = { ...FOREST_DEFAULTS, ...raw };
        this.enabled = this.config.enabled === true;
        this._ready = false;
        this._drawing = false;
        this._time = 0;
        this._frame = new Float32Array(FOREST_FRAME_FLOATS);
        this._frameU = new Uint32Array(this._frame.buffer);
        this._shadowData = new Float32Array(FOREST_SHADOW_FLOATS);
    }
    static supported(device, tileManager, ecology) {
        return !!ecology?.ready && !!tileManager?.quadtreeGPU?.getLoadedTileTableBuffer?.() && !!tileManager.quadtreeGPU._visibleTableBuffer
            && device.limits.maxStorageBuffersPerShaderStage >= 8 && device.limits.maxSampledTexturesPerShaderStage >= 8;
    }
    /** The field's settings, for the ecology writer's realized producer (same masks as the trees). */
    get fieldConfig() {
        const c = this.config;
        return { seed: this.planetConfig.seed >>> 0, standScale: c.standScale, standLow: c.standLow, standHigh: c.standHigh,
            detailScale: c.standDetailScale, detailStrength: c.standDetailStrength };
    }
    /**
     * The forest's density, live: every stand's canopy cover times scale, for the trees, the canopy mesh and (through
     * the ecology's realized field, made again) the baked canopy and the shade under it. Everything follows within a
     * second or two as the ecology's tiles are made again.
     */
    setDensity(scale) {
        const k = Math.max(0.05, Math.min(2, Number(scale) || 1));
        this.config.densityScale = k;
        if (this._stands) this.device.queue.writeBuffer(this._stands, 0, this._standTable());
        this.ecology?.setCoverScale?.(k);
        // The canopy mesh's levels at once (they would follow the ecology's version too, a level every few seconds).
        for (const L of this.canopyLayer?.levels ?? []) { L.version = -1; L.rebuildAt = 0; }
        return k;
    }
    get density() { return this.config.densityScale ?? 1; }

    setEnabled(on) {
        this.enabled = !!on;
        if (on) return;
        this._drawing = false; this._canopyDrawing = false;
        // No shadows of trees that are not drawn.
        if (this._shadowBuffer) { this._shadowData.fill(0); this.device.queue.writeBuffer(this._shadowBuffer, 0, this._shadowData); }
    }

    async initialize() {
        const d = this.device, U = GPUBufferUsage;
        const t0 = performance.now();
        const list = await buildForestArchetypes({ keys: SPECIES_KEYS, variants: VARIANTS });
        this.assets = uploadForestArchetypes(d, list);
        this.impostors = await new ForestImpostors(d).bake(this.assets);
        // Each archetype seen from above as drawn (its impostor's frames about the zenith, through the camera's cut): the
        // canopy mesh's crowns take that size, so its crown levels hide as much ground as the trees.
        // (Its colour too, ForestPass.topColors, is not used: a pine as drawn from a few hundred metres is mostly orange
        // limbs, its needles thinner than the impostors' texels, and pine woods turned brown far off. Until the trees'
        // far forms keep their needles, the canopy keeps its species' foliage colour.)
        const top = await this.impostors.topView(this.assets, this.config.impostorAlpha);
        top.radii.forEach((r, a) => { if (r > 0) d.queue.writeBuffer(this.assets.archetypeTable, (a * 8 + 7) * 4, new Float32Array([r])); });
        this.coverRadii = top.radii;
        this.topColors = top.colors;
        this.archetypeCount = list.length;
        this.bucketCount = A_BUCKETS * this.archetypeCount;
        if (this.bucketCount > FOREST_ENCLOSURE_BASE) throw new Error('too many forest buckets');
        Logger.info(`[forest] ${list.length} archetypes, ${(this.assets.bytes / 1e6).toFixed(1)} MB meshes, impostors ${(this.impostors.bytes / 1e6).toFixed(1)} MB, ${Math.round(performance.now() - t0)} ms`);

        const cap = this.config.treeCapacity;
        this._trees = d.createBuffer({ label: 'Forest trees', size: cap * TREE_RECORD_BYTES, usage: U.STORAGE });
        this._counters = d.createBuffer({ label: 'Forest counters', size: (4 + FOREST_MAX_BUCKETS) * 4, usage: U.STORAGE | U.COPY_DST | U.COPY_SRC });
        this._lists = d.createBuffer({ label: 'Forest draw lists', size: cap * 3 * 4, usage: U.STORAGE });
        this._draws = d.createBuffer({ label: 'Forest draws', size: this.bucketCount * 256, usage: U.STORAGE | U.UNIFORM | U.COPY_DST });
        // Three indirect draws a bucket: a mesh's bark, foliage and needles (treeMesh.js pack parts).
        this._args = d.createBuffer({ label: 'Forest indirect', size: this.bucketCount * 60, usage: U.STORAGE | U.INDIRECT | U.COPY_DST | U.COPY_SRC });
        this._dispatch = d.createBuffer({ label: 'Forest scatter dispatch', size: 16, usage: U.STORAGE | U.INDIRECT });
        this._ambience = d.createBuffer({ label: 'Forest ambience', size: 64, usage: U.STORAGE | U.COPY_SRC });
        this._frameBuffer = d.createBuffer({ label: 'Forest frame', size: FOREST_FRAME_FLOATS * 4, usage: U.UNIFORM | U.COPY_DST });
        this._writeBuckets();
        this._stands = d.createBuffer({ label: 'Forest stands', size: 65536 * FOREST_STAND_ROWS * 16, usage: U.STORAGE | U.COPY_DST });
        d.queue.writeBuffer(this._stands, 0, this._standTable());
        if ((this.config.densityScale ?? 1) !== 1) this.ecology?.setCoverScale?.(this.config.densityScale);
        this._groundFrame = new GroundFrame(d, { label: 'Forest ground frame' });
        this._wind = new WindField(d, { label: 'Forest wind' });
        this.hiz = new ForestHiZ(d);
        // Shadows: two cascades side by side.
        const size = Math.min(this.config.shadowMapSize, Math.floor(d.limits.maxTextureDimension2D / 2));
        const farSize = Math.min(this.config.shadowFarSize, size);
        this._shadowSize = size;
        this._shadowFarSize = farSize;
        // Atlas: the near cascade, and the far one beside it.
        this._shadowTexture = d.createTexture({ label: 'Forest shadows', size: [size + farSize, size], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        this._shadowRects = [[0, 0, size / (size + farSize), 1], [size / (size + farSize), 0, farSize / (size + farSize), farSize / size]];
        this._farFrame = -1;
        this._shadowView = this._shadowTexture.createView();
        this._shadowBuffer = d.createBuffer({ label: 'Forest shadow frame', size: FOREST_SHADOW_FLOATS * 4, usage: U.UNIFORM | U.COPY_DST });
        this._shadowSampler = d.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' });
        this.shadowResources = [this._shadowBuffer, this._shadowView, this._shadowSampler];
        this._dummyDepth = d.createTexture({ size: [1, 1], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
        this._clampSampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
        this._linearSampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
        this._drawFrames = ['camera', 'near cascade', 'far cascade'].map(label => ({
            data: new Float32Array(DRAW_FRAME_FLOATS),
            buffer: d.createBuffer({ label: `Forest draw frame (${label})`, size: DRAW_FRAME_FLOATS * 4, usage: U.UNIFORM | U.COPY_DST }),
        }));
        await this._pipelines();
        this.atmosphere = new ForestAtmosphere(d, { format: this.backend.sceneFormat || this.backend.format, shadowResources: this.shadowResources,
            ambience: this._ambience, config: this.config.atmosphere ?? {} });
        this._ready = true;
    }

    /**
     * Per stand id, FOREST_STAND_ROWS rows: its species (species << 16 | cumulative share in 1/65535, up to 8), its
     * canopy ranges (f32 bits), and its ecosystem's stands (stand id << 16 | cumulative share, up to 8) so a tree can
     * pick its stand at its own place with the ecology writer's noise, whatever tile level the field was read from.
     */
    _standTable() {
        const ROW = FOREST_STAND_ROWS * 4, CANOPY = 8, OTHERS = 12;
        const table = new Uint32Array(65536 * ROW);
        const floats = new Float32Array(table.buffer);
        for (let s = 0; s < 65536; s++) { table.fill(0xFFFFFFFF, s * ROW, s * ROW + CANOPY); table.fill(0xFFFFFFFF, s * ROW + OTHERS, s * ROW + ROW); }
        const compiled = this.ecology.compiled;
        for (const stand of compiled.stands ?? []) {
            const id = stand.numericId;
            if (!Number.isInteger(id) || id <= 0 || id >= 65535) continue;
            const entries = [];
            for (const t of stand.trees ?? []) {
                const key = SPECIES_BY_ID[t.species];
                if (!key) continue;
                entries.push([SPECIES_KEYS.indexOf(key), Number.isFinite(t.share) ? Math.max(0, t.share) : 1]);
            }
            const total = entries.reduce((s, e) => s + e[1], 0);
            if (total) {
                let acc = 0;
                if (entries.length > 8) console.warn(`[Forest] stand ${stand.id}: only its first 8 species are drawn`);
                entries.slice(0, 8).forEach(([species, share], i) => {
                    acc += share / total;
                    table[id * ROW + i] = ((species << 16) | Math.min(65535, Math.round(acc * 65535))) >>> 0;
                });
            }
            const k = this.config.densityScale ?? 1;
            floats.set([Math.min(0.98, stand.canopy.cover[0] * k), Math.min(0.98, stand.canopy.cover[1] * k), stand.canopy.top[0], stand.canopy.top[1]], id * ROW + CANOPY);
        }
        for (const eco of compiled.ecosystems ?? []) {
            const list = eco.stands ?? [];
            const total = list.reduce((s, x) => s + (x.share ?? 0), 0);
            if (!total) continue;
            const row = [];
            let acc = 0;
            if (list.length > 8) console.warn(`[Forest] ecosystem ${eco.id}: only its first 8 stands are picked by trees`);
            for (const x of list.slice(0, 8)) { acc += x.share / total; row.push(((x.numericId << 16) | Math.min(65535, Math.round(acc * 65535))) >>> 0); }
            for (const x of list) if (x.numericId > 0 && x.numericId < 65535) row.forEach((v, i) => { table[x.numericId * ROW + OTHERS + i] = v; });
        }
        return table;
    }

    _writeBuckets() {
        const A = this.archetypeCount, meshes = this.assets.meshes, lods = this.assets.lods;
        const args = new Uint32Array(this.bucketCount * 15);
        const draws = new ArrayBuffer(this.bucketCount * 256);
        const du = new Uint32Array(draws), df = new Float32Array(draws);
        this._bucketKinds = [];
        const set = (b, archetype, lod) => {
            const arch = this.assets.archetypes[archetype];
            const mesh = lod < 3 ? meshes[archetype * lods + lod] : meshes[archetype * lods];
            if (lod < 3) {
                let first = mesh.firstIndex;
                for (let k = 0; k < 3; k++) { args.set([mesh.parts[k], 0, first, mesh.baseVertex, 0], b * 15 + k * 5); first += mesh.parts[k]; }
            } else args.set([6, 0, 0, 0, 0], b * 15);
            const o = b * 64;
            du.set([0, 0, archetype, lod], o);
            df.set([...mesh.box.min, 0], o + 4);
            df.set([...mesh.box.size, arch.height], o + 8);
            df.set([0, arch.center[1], arch.sphere, 0], o + 12);
            this._bucketKinds[b] = { archetype, lod, impostor: lod === 3, parts: lod < 3 ? mesh.parts : [0, 0, 0] };
        };
        for (let a = 0; a < A; a++) {
            for (let lod = 0; lod < 4; lod++) set(a * 4 + lod, a, lod);
            set(4 * A + a, a, 1);
            set(5 * A + a * 2, a, 2);
            set(5 * A + a * 2 + 1, a, 3);
        }
        this.device.queue.writeBuffer(this._args, 0, args);
        this.device.queue.writeBuffer(this._draws, 0, draws);
    }

    async _pipelines() {
        const d = this.device, C = GPUShaderStage.COMPUTE, V = GPUShaderStage.VERTEX, F = GPUShaderStage.FRAGMENT;
        const place = d.createShaderModule({ label: 'Forest place', code: buildForestPlaceWGSL({ field: this.fieldConfig, speciesAges: forestAges(), variants: VARIANTS }) });
        const pack = d.createShaderModule({ label: 'Forest pack', code: FOREST_PACK_WGSL });
        const drawModule = d.createShaderModule({ label: 'Forest draw', code: buildForestDrawWGSL() });
        const issues = (await Promise.all([place, pack, drawModule].map(m => m.getCompilationInfo())))
            .flatMap((info, i) => info.messages.filter(m => m.type === 'error').map(m => `${['place', 'pack', 'draw'][i]} ${m.lineNum}:${m.linePos} ${m.message}`));
        if (issues.length) throw new Error(issues.join('\n'));
        const b = (binding, visibility, rest) => ({ binding, visibility, ...rest });
        const uniform = { buffer: { type: 'uniform' } }, ro = { buffer: { type: 'read-only-storage' } }, rw = { buffer: { type: 'storage' } };
        const array = sampleType => ({ texture: { sampleType, viewDimension: '2d-array' } });
        this._placeLayout = d.createBindGroupLayout({ label: 'Forest place', entries: [
            b(0, C, uniform), b(1, C, uniform), b(2, C, ro), b(3, C, ro), b(4, C, array('unfilterable-float')), b(5, C, array('float')),
            b(6, C, array('uint')), b(7, C, ro), b(8, C, rw), b(9, C, rw), b(10, C, uniform), b(11, C, ro), b(12, C, ro),
            b(13, C, { texture: { sampleType: 'unfilterable-float' } }), b(14, C, uniform), b(15, C, array('float')), b(16, C, uniform),
            b(17, C, array('float')), b(18, C, { sampler: { type: 'filtering' } }), b(19, C, uniform), b(20, C, { texture: { sampleType: 'depth' } }),
            b(21, C, { sampler: { type: 'comparison' } }), b(22, C, uniform),
        ] });
        this._packLayout = d.createBindGroupLayout({ label: 'Forest pack', entries: [
            b(0, C, uniform), b(1, C, rw), b(2, C, ro), b(3, C, rw), b(4, C, rw), b(5, C, rw), b(6, C, rw), b(7, C, rw)] });
        this._drawLayout = d.createBindGroupLayout({ label: 'Forest draw', entries: [
            b(0, V | F, uniform), b(1, V | F, ro), b(2, V, ro), b(3, F, uniform), b(4, F, { texture: { sampleType: 'depth' } }),
            b(5, F, { sampler: { type: 'comparison' } }), b(6, F, array('float')), b(7, F, array('float')), b(8, F, { sampler: { type: 'filtering' } })] });
        this._drawInfoLayout = d.createBindGroupLayout({ label: 'Forest draw info', entries: [b(0, V | F, { buffer: { type: 'uniform', hasDynamicOffset: true } })] });
        const placeLayout = d.createPipelineLayout({ bindGroupLayouts: [this._placeLayout] });
        const packLayout = d.createPipelineLayout({ bindGroupLayouts: [this._packLayout] });
        const drawLayout = d.createPipelineLayout({ bindGroupLayouts: [this._drawLayout, this._drawInfoLayout] });
        const sceneFormat = this.backend.sceneFormat || this.backend.format;
        const depth = { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' };
        const shadowDepth = { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 0, depthBiasSlopeScale: 1.5 };
        const prim = { topology: 'triangle-list', cullMode: 'none' };
        const meshPipe = (label, entryPoint) => d.createRenderPipelineAsync({ label, layout: drawLayout, primitive: prim, depthStencil: depth,
            vertex: { module: drawModule, entryPoint: 'meshVS', buffers: TREE_VERTEX_BUFFERS },
            fragment: { module: drawModule, entryPoint, targets: [{ format: sceneFormat }] } });
        // Shadows: bark depth only (no fragment shader), foliage with the holes the sun comes through.
        [this._mesh, this._leaf, this._needle, this._barkShadow] = await Promise.all([
            meshPipe('Forest bark', 'barkFS'), meshPipe('Forest leaves', 'leafFS'), meshPipe('Forest needles', 'needleFS'),
            d.createRenderPipelineAsync({ label: 'Forest bark shadows', layout: drawLayout, primitive: prim, depthStencil: shadowDepth,
                vertex: { module: drawModule, entryPoint: 'meshDepthVS', buffers: TREE_VERTEX_BUFFERS } }),
        ]);
        [this._place, this._prefix, this._scatter, this._meshShadow, this._impostor, this._impostorShadow] = await Promise.all([
            d.createComputePipelineAsync({ label: 'Forest place', layout: placeLayout, compute: { module: place, entryPoint: 'place' } }),
            d.createComputePipelineAsync({ label: 'Forest prefix', layout: packLayout, compute: { module: pack, entryPoint: 'prefix' } }),
            d.createComputePipelineAsync({ label: 'Forest scatter', layout: packLayout, compute: { module: pack, entryPoint: 'scatter' } }),
            d.createRenderPipelineAsync({ label: 'Forest foliage shadows', layout: drawLayout, primitive: prim, depthStencil: shadowDepth,
                vertex: { module: drawModule, entryPoint: 'meshDepthVS', buffers: TREE_VERTEX_BUFFERS },
                fragment: { module: drawModule, entryPoint: 'foliageShadowFS', targets: [] } }),
            d.createRenderPipelineAsync({ label: 'Forest impostors', layout: drawLayout, primitive: prim, depthStencil: depth,
                vertex: { module: drawModule, entryPoint: 'impostorVS' },
                fragment: { module: drawModule, entryPoint: 'impostorFS', targets: [{ format: sceneFormat }] } }),
            d.createRenderPipelineAsync({ label: 'Forest impostor shadows', layout: drawLayout, primitive: prim, depthStencil: shadowDepth,
                vertex: { module: drawModule, entryPoint: 'impostorVS' }, fragment: { module: drawModule, entryPoint: 'impostorShadowFS', targets: [] } }),
        ]);
        const packGroup = dispatch => d.createBindGroup({ layout: this._packLayout, entries: [
            this._frameBuffer, this._counters, this._trees, this._lists, this._draws, this._args, dispatch, this._ambience,
        ].map((buffer, binding) => ({ binding, resource: { buffer } })) });
        // The scatter reads its dispatch indirectly: it must not also have that buffer bound for writing.
        this._spareDispatch = d.createBuffer({ label: 'Forest spare dispatch', size: 16, usage: GPUBufferUsage.STORAGE });
        this._packGroup = packGroup(this._dispatch);
        const clear = d.createShaderModule({ label: 'Forest shadow clear', code: `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let c = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
    return vec4<f32>(c[i], 0.0, 1.0);
}
@fragment fn fs() -> @builtin(frag_depth) f32 { return 1.0; }` });
        this._shadowClear = await d.createRenderPipelineAsync({ label: 'Forest shadow clear', layout: d.createPipelineLayout({ bindGroupLayouts: [] }),
            vertex: { module: clear, entryPoint: 'vs' }, fragment: { module: clear, entryPoint: 'fs', targets: [] },
            depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' } });
        this._scatterGroup = packGroup(this._spareDispatch);
        const drawGroup = (frame, shadowView) => d.createBindGroup({ layout: this._drawLayout, entries: [
            { buffer: frame.buffer }, { buffer: this._trees }, { buffer: this._lists }, { buffer: this._shadowBuffer }, shadowView,
            this._shadowSampler, this.impostors.colorView, this.impostors.shapeView, this._linearSampler,
        ].map((resource, binding) => ({ binding, resource })) });
        this._cameraGroup = drawGroup(this._drawFrames[0], this._shadowView);
        const dummy = this._dummyDepth.createView();
        this._cascadeGroups = [drawGroup(this._drawFrames[1], dummy), drawGroup(this._drawFrames[2], dummy)];
        this._infoGroup = d.createBindGroup({ layout: this._drawInfoLayout, entries: [{ binding: 0, resource: { buffer: this._draws, size: 64 } }] });
    }

    _bindPlace(wind) {
        const quadtree = this.tileManager.quadtreeGPU;
        const height = this.tileManager.getArrayTextures()?.height?._gpuTexture?.view;
        const land = this.landLight?.resources, air = this.air;
        if (!height || !land?.frame || !land?.map || !air?.frame || !air?.view) return false;
        const resources = [{ buffer: this._frameBuffer }, ...this._groundFrame.resources(quadtree, height), ...this.ecology.resources,
            { buffer: this._trees }, { buffer: this._counters }, { buffer: wind.buffer }, { buffer: this._stands }, { buffer: this.assets.archetypeTable },
            this.hiz.view, { buffer: land.frame }, land.map, { buffer: air.frame }, air.view, this._clampSampler,
            { buffer: this._shadowBuffer }, this._dummyDepth.createView(), this._shadowSampler, { buffer: this.hiz.buffer }];
        const key = resources.map(r => r?.buffer ?? r);
        if (this._placeKey && this._placeKey.length === key.length && this._placeKey.every((x, i) => x === key[i])) return true;
        this._placeKey = key;
        this._placeGroup = this.device.createBindGroup({ layout: this._placeLayout, entries: resources.map((resource, binding) => ({ binding, resource })) });
        return true;
    }

    /** Camera-relative clip (projection x view rotation), column-major. */
    _clip(camera) {
        const view = camera.matrixWorldInverse.elements, projection = camera.projectionMatrix.elements;
        const m = new Float32Array(16);
        for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
            let sum = col === 3 ? projection[row + 12] : 0;
            if (col < 3) for (let k = 0; k < 3; k++) sum += projection[row + k * 4] * view[k + col * 4];
            m[col * 4 + row] = sum;
        }
        return m;
    }

    /**
     * The light's plane for the cascades, from the sun alone. (It was built from the camera's up: then the camera stood
     * at x = 0 in it, so nothing snapped across the sun, and walking turned the plane, so the texels slid over the
     * ground and the shadows crawled.) The reference axis changes only when the sun comes near it.
     */
    _lightPlane(sun) {
        let ref = this._lightRef;
        if (!ref || Math.abs(dot(ref, sun)) > 0.9) {
            ref = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].reduce((a, b) => Math.abs(dot(b, sun)) < Math.abs(dot(a, sun)) ? b : a);
            this._lightRef = ref;
        }
        const right = unit(cross(ref, sun));
        return { right, lightUp: cross(sun, right) };
    }

    _cascades(camRel, up, sun) {
        const c = this.config;
        const { right, lightUp } = this._lightPlane(sun);
        const D = c.shadowDepth;
        this._shadowAnchors ??= [null, null];
        const mod = (v, n) => ((v % n) + n) % n;
        const build = (h, size, slot, viewportX) => {
            const texel = 2 * h / size;
            // Snap the cascade's centre to its texels in the light's plane: shadows do not crawl as the camera moves.
            // The texels are counted from an anchor that follows the camera by whole texels in the plane (and freely
            // along the rays), which leaves the grid where it was. Counted from the planet's centre instead, a turning
            // sun would swing the grid by the planet's radius times the angle: a new fraction of a texel every frame.
            const anchor = this._shadowAnchors[slot] ?? { at: [...camRel], steps: [0, 0] };
            const d = camRel.map((v, i) => v - anchor.at[i]);
            const nx = Math.round(dot(d, right) / texel), ny = Math.round(dot(d, lightUp) / texel), kz = dot(d, sun);
            // The foliage's holes are counted in whole texels from the world (forestDraw.wgsl.js shadowHole), in tiles of
            // HOLE_TILE holes: the anchor's steps are kept to a tile.
            const hole = Math.max(1, Math.round(HOLE_METRES / texel)), tile = hole * HOLE_TILE;
            const steps = [mod(anchor.steps[0] + nx, tile), mod(anchor.steps[1] + ny, tile)];
            const at = anchor.at.map((v, i) => v + right[i] * nx * texel + lightUp[i] * ny * texel + sun[i] * kz);
            this._shadowAnchors[slot] = { at, steps };
            const x = dot(d, right) - nx * texel, y = dot(d, lightUp) - ny * texel;
            const fx = Math.floor(x / texel), fy = Math.floor(y / texel);
            const ox = fx * texel - x, oy = fy * texel - y;
            const m = new Float64Array(16);
            for (let j = 0; j < 3; j++) { m[j * 4] = right[j] / h; m[j * 4 + 1] = lightUp[j] / h; m[j * 4 + 2] = -sun[j] / (2 * D); }
            m[12] = -ox / h; m[13] = -oy / h; m[14] = 0.5; m[15] = 1;
            // A map column plus grid.x (a row plus grid.y; rows run against the light's up) is the same texel of the world.
            const grid = [mod(fx + steps[0], tile), mod(-fy - steps[1], tile), viewportX, hole];
            return { m, texel, grid, camera: [...camRel], sun: [...sun] };
        };
        const near = build(c.shadowNear, this._shadowSize, 0, 0);
        // The far cascade: drawn every few frames, or when the sun turned or the camera went far; in between its
        // matrix is moved by the camera's travel, so it still maps the world it was drawn from.
        const last = this._far;
        const turned = last ? dot(last.sun, sun) < Math.cos(0.15 * Math.PI / 180) : true;
        const moved = last ? Math.hypot(...last.camera.map((v, i) => v - camRel[i])) > c.shadowFar * 0.2 : true;
        this._frameIndex = (this._frameIndex ?? 0) + 1;
        const drawFar = !last || turned || moved || this._frameIndex - this._farFrame >= c.shadowFarEvery;
        if (drawFar) { this._far = build(c.shadowFar, this._shadowFarSize, 1, this._shadowSize); this._farFrame = this._frameIndex; }
        const far = this._far;
        const farNow = Float64Array.from(far.m);
        const shift = [0, 1, 2].map(i => camRel[i] - far.camera[i]);
        for (let r = 0; r < 3; r++) farNow[12 + r] += far.m[r] * shift[0] + far.m[4 + r] * shift[1] + far.m[8 + r] * shift[2];
        const sunUp = dot(up, sun);
        const s = this._shadowData;
        s.fill(0);
        s.set(near.m, 0); s.set(farNow, 16);
        s.set([Math.max(0, Math.min(1, sunUp / 0.08)), c.shadowBiasNear / (2 * D), c.shadowBiasFar / (2 * D), far.texel], 32);
        s.set([c.shadowNear, c.shadowFar, drawFar ? 1 : 0, 0], 36);
        s.set(this._shadowRects[0], 40); s.set(this._shadowRects[1], 44);
        this.device.queue.writeBuffer(this._shadowBuffer, 0, s);
        return { near: { m: Float32Array.from(near.m), texel: near.texel, grid: near.grid }, far: { m: Float32Array.from(farNow), texel: far.texel, grid: far.grid }, drawFar };
    }

    compute(encoder, { u, camera, environment, deltaTime, seaLevel, viewportHeight }) {
        this._drawing = false;
        this._canopyDrawing = false;
        if (!this.enabled || !this._ready || !this.ecology?.ready) return;
        const R = this.planetConfig.radius, origin = u.planetOrigin.value, p = camera.position;
        const camRel = [p.x - origin.x, p.y - origin.y, p.z - origin.z];
        const length = Math.hypot(...camRel) || 1;
        this._camRel = camRel;
        // The canopy mesh reaches about 48 km; from higher up the terrain's baked canopy carries the forest.
        if (length - R > this.planetConfig.maxTerrainHeight + FOREST_CANOPY_FULL) return;
        const up = camRel.map(x => x / length);
        const pole = Math.abs(up[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        const east = unit(cross(pole, up));
        const dt = Math.min(Math.max(deltaTime || 0, 0), 0.1);
        this._time += dt;
        const quadtree = this.tileManager.quadtreeGPU;
        const { faces } = this._groundFrame.update({ camRel, radius: R, heightScale: this.planetConfig.heightScale, quadtree, reach: this.config.reach });
        if (!faces) return;
        this._wind.update({ dt, environment, camRel, up, east });
        if (!this._bindPlace(this._wind)) return;
        this.hiz.frame(camRel);
        const clip = this._clip(camera);
        this._clipNow = clip;
        const sunV = u.sunLightDirection.value, sl = Math.hypot(sunV.x, sunV.y, sunV.z) || 1;
        const sun = [sunV.x / sl, sunV.y / sl, sunV.z / sl];
        const sc = u.sunLightColor.value, si = u.sunLightIntensity.value, ac = u.ambientLightColor.value, ai = u.ambientLightIntensity.value;
        const sunColor = [sc.r * si, sc.g * si, sc.b * si], ambient = [ac.r * ai, ac.g * ai, ac.b * ai];
        const fov = (camera.fov ?? 60) * Math.PI / 180;
        const pixelAngle = 2 * Math.tan(fov / 2) / Math.max(1, viewportHeight || 900);
        const c = this.config;
        // The placement frame.
        const f = this._frame;
        f.fill(0);
        f.set(clip, 0);
        const row = r => [clip[r], clip[4 + r], clip[8 + r], clip[12 + r]];
        const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
        const planes = [r3.map((x, i) => x + r0[i]), r3.map((x, i) => x - r0[i]), r3.map((x, i) => x + r1[i]), r3.map((x, i) => x - r1[i]), r2, r3.map((x, i) => x - r2[i])];
        planes.forEach((pl, i) => { const l = Math.hypot(pl[0], pl[1], pl[2]) || 1; f.set(pl.map(x => x / l), 16 + i * 4); });
        f.set([...camRel, R], 64);
        f.set([...sun, 0], 68); f.set([...sunColor, 0], 72); f.set([...ambient, 0], 76);
        f.set([pixelAngle, ...c.lodPixels], 80);
        // The haze's sun: the atmosphere's (the terrain's sunOnPath: transmittance times its intensity) against the scene's.
        const airScale = (u.atmosphereSunIntensity?.value ?? si) / Math.max(si, 1e-3);
        f.set([c.reach, c.fadeStart, airScale, c.geometryEnd], 84);
        f.set([seaLevel ?? -1e9, c.density, this._time, this._wind.speed ?? 0], 88);
        this._frameU.set([this.archetypeCount, VARIANTS, c.treeCapacity, this.bucketCount], 92);
        this.device.queue.writeBuffer(this._frameBuffer, 0, f);
        // The forest as one mesh past the trees (ForestCanopyLayer.js).
        if (this.canopyLayer?.ready) {
            this.canopyLayer.update(encoder, { camRel, sun });
            this.canopyLayer.prepare({ encoder, clip, camRel, sun, sunColor, ambient, pixelAngle, fadeStart: c.fadeStart, reach: c.reach,
                bakedFrom: FOREST_CANOPY_NEAR, bakedTo: FOREST_CANOPY_FULL });
            this._canopyDrawing = true;
        }
        // The individual trees only while they can be near (else no shadows of theirs left in the map).
        if (length - R > this.planetConfig.maxTerrainHeight + c.reach + 300) {
            this._shadowData.fill(0);
            this.device.queue.writeBuffer(this._shadowBuffer, 0, this._shadowData);
            return;
        }
        const cascades = this._cascades(camRel, up, sun);
        this.atmosphere?.update({ clip, sun, sunColor, ambient, up, east });
        // Draw frames: camera, then the cascades (orthographic, toward the sun).
        const windStrength = Math.min(1, (this._wind.speed ?? 0) / 14);
        const writeDraw = (frame, m, view, misc, grid = [0, 0, 0, 1]) => {
            const g = frame.data;
            g.fill(0);
            g.set(m, 0); g.set([...camRel, R], 16); g.set([...sun, 0], 20); g.set([...sunColor, 0], 24); g.set([...ambient, 0], 28);
            g.set([...this._wind.direction, windStrength], 32); g.set(view, 36); g.set(misc, 40); g.set(grid, 44);
            this.device.queue.writeBuffer(frame.buffer, 0, g);
        };
        writeDraw(this._drawFrames[0], clip, [0, 0, 0, 0], [this._time, 1, c.impostorAlpha, pixelAngle]);
        writeDraw(this._drawFrames[1], cascades.near.m, [...sun, 1], [this._time, 0, c.impostorAlpha, cascades.near.texel], cascades.near.grid);
        writeDraw(this._drawFrames[2], cascades.far.m, [...sun, 1], [this._time, 0, c.impostorAlpha, cascades.far.texel], cascades.far.grid);

        encoder.clearBuffer(this._counters);
        const pass = encoder.beginComputePass({ label: 'Forest place' });
        pass.setBindGroup(0, this._placeGroup);
        pass.setPipeline(this._place);
        // The trees' grid (cells of two patches) on every face near enough.
        const metres = Math.min(...this._groundFrame.faceList.map(x => Math.min(...x.metres)));
        const widest = 2 * (Math.ceil(c.reach / (metres * 2)) + 1) + 1;
        pass.dispatchWorkgroups(Math.ceil(widest * widest / 64), 1, faces);
        pass.end();
        const post = encoder.beginComputePass({ label: 'Forest pack' });
        post.setBindGroup(0, this._packGroup);
        post.setPipeline(this._prefix); post.dispatchWorkgroups(1);
        post.setBindGroup(0, this._scatterGroup);
        post.setPipeline(this._scatter); post.dispatchWorkgroupsIndirect(this._dispatch, 0);
        post.end();
        // Shadows: the near cascade (LOD1 meshes) every frame; the far one (LOD2 meshes, impostors) when due.
        const size = this._shadowSize, farSize = this._shadowFarSize, A = this.archetypeCount;
        const shadow = encoder.beginRenderPass({ label: 'Forest shadows', colorAttachments: [],
            depthStencilAttachment: { view: this._shadowView, depthClearValue: 1, depthLoadOp: this._shadowsMade ? 'load' : 'clear', depthStoreOp: 'store' } });
        this._shadowsMade = true;
        shadow.setViewport(0, 0, size, size, 0, 1);
        shadow.setPipeline(this._shadowClear); shadow.draw(3);
        shadow.setVertexBuffer(0, this.assets.vertexBuffer);
        shadow.setIndexBuffer(this.assets.indexBuffer, 'uint32');
        shadow.setBindGroup(0, this._cascadeGroups[0]);
        // The near cascade: LOD1 casters (4A + a) and LOD2 ones (5A + 2a); bark first, then foliage with its holes.
        shadow.setPipeline(this._barkShadow);
        for (let a = 0; a < A; a++) { this._drawBucket(shadow, 4 * A + a, 0); this._drawBucket(shadow, 5 * A + 2 * a, 0); }
        shadow.setPipeline(this._meshShadow);
        for (let a = 0; a < A; a++) for (const part of [1, 2]) { this._drawBucket(shadow, 4 * A + a, part); this._drawBucket(shadow, 5 * A + 2 * a, part); }
        if (cascades.drawFar) {
            shadow.setViewport(size, 0, farSize, farSize, 0, 1);
            shadow.setPipeline(this._shadowClear); shadow.draw(3);
            shadow.setBindGroup(0, this._cascadeGroups[1]);
            shadow.setPipeline(this._impostorShadow);
            for (let a = 0; a < A; a++) this._drawBucket(shadow, 5 * A + 2 * a + 1);
        }
        shadow.end();
        this._drawing = true;
    }

    /** part: a mesh's bark (0), foliage (1) or needles (2); an impostor has the one. */
    _drawBucket(pass, b, part = 0) {
        const kind = this._bucketKinds[b];
        if (!kind.impostor && !kind.parts[part]) return;
        pass.setBindGroup(1, this._infoGroup, [b * 256]);
        if (kind.impostor) pass.drawIndirect(this._args, b * 60);
        else pass.drawIndexedIndirect(this._args, b * 60 + part * 20);
    }

    draw(pass) {
        // Trees first (nearest): the canopy mesh behind them is rejected by depth.
        if (this._drawing) this._drawTrees(pass);
        if (this._canopyDrawing) this.canopyLayer.draw(pass);
    }

    _drawTrees(pass) {
        const A = this.archetypeCount;
        pass.setBindGroup(0, this._cameraGroup);
        pass.setVertexBuffer(0, this.assets.vertexBuffer);
        pass.setIndexBuffer(this.assets.indexBuffer, 'uint32');
        // Nearest first (LOD-major): what is drawn first hides what is behind it from the fragment shader. The opaque
        // parts (bark, then foliage) of every LOD before the needles, whose discard turns early depth testing off.
        pass.setPipeline(this._mesh);
        for (let lod = 0; lod < 3; lod++) for (let a = 0; a < A; a++) this._drawBucket(pass, a * 4 + lod, 0);
        pass.setPipeline(this._leaf);
        for (let lod = 0; lod < 3; lod++) for (let a = 0; a < A; a++) this._drawBucket(pass, a * 4 + lod, 1);
        pass.setPipeline(this._needle);
        for (let lod = 0; lod < 3; lod++) for (let a = 0; a < A; a++) this._drawBucket(pass, a * 4 + lod, 2);
        pass.setPipeline(this._impostor);
        for (let a = 0; a < A; a++) this._drawBucket(pass, a * 4 + 3);
    }

    /** After the opaque scene, before transparents: the Hi-Z for next frame (and the forest's air: ForestAtmosphere). */
    afterOpaque(encoder, { depthView, colorView, width, height }) {
        if (!this._ready || !this.enabled || !this._clipNow || !depthView) return;
        this.hiz.build(encoder, { depthView, width, height, clip: this._clipNow, camera: this._camRel });
        this.atmosphere?.render(encoder, { colorView, depthView, width, height });
    }

    /** Counts read back (slow; tools). */
    async stats() {
        if (!this._ready) return null;
        const d = this.device;
        const read = d.createBuffer({ size: this.bucketCount * 60 + (4 + FOREST_MAX_BUCKETS) * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const e = d.createCommandEncoder();
        e.copyBufferToBuffer(this._args, 0, read, 0, this.bucketCount * 60);
        e.copyBufferToBuffer(this._counters, 0, read, this.bucketCount * 60, (4 + FOREST_MAX_BUCKETS) * 4);
        d.queue.submit([e.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const u = new Uint32Array(read.getMappedRange().slice(0));
        read.destroy();
        const A = this.archetypeCount;
        const sum = (f) => { let s = 0, tris = 0; for (let b = 0; b < this.bucketCount; b++) if (f(b)) { s += u[b * 15 + 1]; tris += (this._bucketKinds[b].impostor ? 2 : (u[b * 15] + u[b * 15 + 5] + u[b * 15 + 10]) / 3) * u[b * 15 + 1]; } return { trees: s, triangles: Math.round(tris) }; };
        const base = this.bucketCount * 15;
        return {
            canopy: this.canopyLayer?.stats() ?? null,
            // Trees within 40 m of the camera (the enclosure's first ring, all sectors).
            trees: u[base], overflow: u[base + 1], near: [0, 1, 2, 3, 4, 5, 6, 7].reduce((a, k) => a + u[base + 4 + FOREST_ENCLOSURE_BASE + k], 0),
            camera: { lod0: sum(b => b < 4 * A && b % 4 === 0), lod1: sum(b => b < 4 * A && b % 4 === 1), lod2: sum(b => b < 4 * A && b % 4 === 2), impostor: sum(b => b < 4 * A && b % 4 === 3) },
            nearCascade: sum(b => (b >= 4 * A && b < 5 * A) || (b >= 5 * A && (b - 5 * A) % 2 === 0)), farCascade: sum(b => b >= 5 * A && (b - 5 * A) % 2 === 1),
        };
    }

    destroy() {
        this._groundFrame?.destroy(); this._wind?.destroy(); this.hiz?.destroy(); this.impostors?.destroy(); this.atmosphere?.destroy?.(); this.canopyLayer?.destroy();
        for (const x of [this._trees, this._counters, this._lists, this._draws, this._args, this._dispatch, this._frameBuffer, this._stands,
            this._shadowBuffer, this._shadowTexture, this._dummyDepth, this._spareDispatch, this._ambience, this.assets?.vertexBuffer, this.assets?.indexBuffer, this.assets?.archetypeTable,
            ...(this._drawFrames ?? []).map(f => f.buffer)]) x?.destroy();
        this._ready = false; this._drawing = false;
    }
}
