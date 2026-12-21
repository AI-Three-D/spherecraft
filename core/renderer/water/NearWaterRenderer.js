// core/renderer/water/NearWaterRenderer.js
//
// Surface of the lakes and rivers near the camera (WaterGpuData.near), the
// same approach for both: flat water at its level, cut by the ground (the
// terrain's depth hides it where the ground rises above the level, so the
// shoreline is where the water meets the ground at any tile LOD, the owner's
// earlier plane lakes), with the same look. Shaders: nearWaterSurface.wgsl.js.
// - Lakes: one grid mesh drawn once per lake whose solved patch comes within
//   the near range, in one instanced draw.
// - Rivers, and lakes inside the river field's pages: one small grid per
//   field page with water (fieldWaterSurface.wgsl.js), in one instanced draw.
// - The sea (WaterGpuData.sea): the part of the screen it can be in, each pixel's ray
//   meeting the sea's sphere (seaSurface.wgsl.js). It draws the sea close by as
//   the lake sheets draw lakes, and at any distance where the sea is clearly deep.
// Farther away the terrain shader draws the water. Near geometry uses the
// existing water colour and surface terms; it fades to that terrain shading
// over the handover range. Depth test on, no depth write, drawn after opaque
// meshes. Binds WaterGpuData and the terrain's lighting/atmosphere uniforms.


import { Material } from '../resources/material.js';
import { Geometry } from '../resources/geometry.js';
import { WATER_BINDINGS, WATER_DEBUG_DRY } from '../../world/water/waterWgsl.js';
import { gridIndices } from './waterGrid.js';
import { buildFieldWaterFragmentShader, buildFieldWaterVertexShader, FIELD_WATER_BINDINGS, FIELD_WATER_GRID } from './fieldWaterSurface.wgsl.js';
import { fillNearWaterUniforms } from './nearWaterUniforms.js';
import { WHITE_UNIFORM_FLOATS } from './whitewaterLook.wgsl.js';
import { buildWhitewaterFragmentShader, buildWhitewaterVertexShader, WHITE_GRID } from './whitewaterSurface.wgsl.js';
import { buildRockFragmentShader, buildRockVertexShader, buildSprayFragmentShader, buildSprayVertexShader, ROCK_GRID } from './whitewaterProps.wgsl.js';
import { buildSeaFragmentShader, buildSeaVertexShader } from './seaSurface.wgsl.js';
import { buildFallFragmentShader, buildFallMistFragmentShader, buildFallMistVertexShader, buildFallVertexShader, FALL_FLOATS, FALL_GRID, FALL_MIST } from './fallCurtain.wgsl.js';
import { SEA_VIEW_ONE } from '../terrain/draw/terrainDrawList.wgsl.js';
import { aerialFadeRange } from '../terrain/shaders/webgpu/terrainChunkFragmentShaderBuilder.js';
import {
    NEAR_WATER_MAX_LAKES, NEAR_WATER_SAMPLER_BINDING, NEAR_WATER_TRANSMITTANCE_BINDING, NEAR_WATER_SCENE_DEPTH_BINDING, NEAR_WATER_UNIFORM_FLOATS,
    buildNearWaterFragmentShader, buildNearWaterVertexShader,
} from './nearWaterSurface.wgsl.js';

// Grid vertices per side (odd: a row and a column through the camera). At
// The grid is densest near the camera and gets coarser toward its extent.
const GRID_N = 97;
// Lakes and river stretches are listed again when the camera has moved this
// far (m), and this much beyond the range.
const RELIST_M = 10;


export class NearWaterRenderer {
    constructor({ backend, uniformManager, planetConfig, engineConfig }) {
        this.backend = backend;
        this.uniformManager = uniformManager;
        this.planetConfig = planetConfig;
        this.apFade = aerialFadeRange(engineConfig?.rendering?.terrainShader);
        this.water = null;
        this._uniforms = new Float32Array(NEAR_WATER_UNIFORM_FLOATS);
        this._lakeGeometry = null;
        this._lakeMaterial = null;
        this._lakes = [];
        this._listedAt = null;
        this._listedVersion = -1;
        // River field water (fieldWaterSurface.wgsl.js): pages listed near the camera.
        this._fieldMaterial = null;
        this._fieldGeometry = null;
        this._fieldPages = null;
        this._fieldCount = 0;
        this._fieldVersion = -1;
    }

    /** WaterGpuData (or null). */
    setWaterData(water) {
        this.water = water || null;
        this._listedAt = null;
    }

    _material(name,vs,fs,groups=[],field=true) {
        const extras=[...groups];
        while(extras.length<1)extras.push({label:'NearWater-empty-group2',entries:[]});
        if(field)extras.push({label:'NearWater-riverField',entries:[
            {binding:FIELD_WATER_BINDINGS.table,visibility:'vertex|fragment',name:'riverFieldTable',buffer:{type:'read-only-storage'}},
            {binding:FIELD_WATER_BINDINGS.texels,visibility:'vertex|fragment',name:'riverFieldTexels',buffer:{type:'read-only-storage'}},
            {binding:FIELD_WATER_BINDINGS.params,visibility:'vertex|fragment',name:'riverFieldParams',buffer:{type:'uniform'}},
            {binding:FIELD_WATER_BINDINGS.flow,visibility:'vertex|fragment',name:'riverFieldFlow',buffer:{type:'read-only-storage'}},
        ]});
        const m=createNearWaterMaterial(name,vs,fs,this._uniforms,extras);m.depthCompare='less-equal';return m;
    }

    _ensure() {
        if (this._lakeMaterial) return;
        this._lakeMaterial = this._material('NearWaterSurface', buildNearWaterVertexShader(), buildNearWaterFragmentShader(), [{
            label: 'NearWaterSurface-Frame',
            entries: [{ binding: 0, visibility: 'vertex|fragment', name: 'whiteU', buffer: { type: 'uniform' } }],
        }]);
        this._lakeGeometry = new Geometry();
        this._lakeGeometry.setIndex(gridIndices(GRID_N, GRID_N));
        // The sea: the lakes' frame group (the close surface's pattern frame).
        this._seaMaterial = this._material('NearSeaSurface', buildSeaVertexShader(), buildSeaFragmentShader(), [{
            label: 'NearSeaSurface-Frame',
            entries: [
                { binding: 0, visibility: 'vertex|fragment', name: 'whiteU', buffer: { type: 'uniform' } },
                { binding: 1, visibility: 'vertex', name: 'seaView', buffer: { type: 'read-only-storage' } },
            ],
        }]);
        this._seaMaterial.depthCompare = 'always';
        this._seaEverywhere = this.backend.device.createBuffer({ label: 'Sea everywhere', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.backend.device.queue.writeBuffer(this._seaEverywhere, 0, new Int32Array([-SEA_VIEW_ONE, -SEA_VIEW_ONE, SEA_VIEW_ONE, SEA_VIEW_ONE, 1, 0, 0, 0]));
        this._seaGeometry = new Geometry();
        this._seaGeometry.setDrawRange(0, 6);
        this._fieldMaterial = this._material('NearFieldWater', buildFieldWaterVertexShader(), buildFieldWaterFragmentShader(), [{
            label: 'NearFieldWater-Pages',
            entries: [
                { binding: 0, visibility: 'vertex', name: 'fieldWaterPages', buffer: { type: 'read-only-storage' } },
                { binding: 1, visibility: 'vertex|fragment', name: 'whiteU', buffer: { type: 'uniform' } },
                { binding: 2, visibility: 'fragment', name: 'whiteCover', buffer: { type: 'read-only-storage' } },
            ],
        }]);
        this._whiteUniforms = new Float32Array(WHITE_UNIFORM_FLOATS);
        this._whiteCoverNone = this.backend.device.createBuffer({ label: 'NearFieldWater-no-cover', size: 16, usage: GPUBufferUsage.STORAGE });
        this._fieldGeometry = new Geometry();
        this._fieldGeometry.setIndex(gridIndices(FIELD_WATER_GRID, FIELD_WATER_GRID));
        // The near simulation's surface (whitewaterSurface.wgsl.js).
        const ro = { type: 'read-only-storage' };
        this._whiteMaterial = this._material('NearWhitewater', buildWhitewaterVertexShader(), buildWhitewaterFragmentShader(), [{
            label: 'NearWhitewater-Sim',
            entries: [
                { binding: 0, visibility: 'vertex|fragment', name: 'whiteU', buffer: { type: 'uniform' } },
                { binding: 1, visibility: 'vertex', name: 'whiteBlocks', buffer: ro },
                { binding: 2, visibility: 'vertex|fragment', name: 'whiteGrid', buffer: ro },
                { binding: 3, visibility: 'vertex', name: 'whiteStatic', buffer: ro },
                { binding: 4, visibility: 'vertex|fragment', name: 'whiteState', buffer: ro },
                { binding: 5, visibility: 'vertex', name: 'whiteK', buffer: ro },
            ],
        }], false);
        this._whiteGeometry = new Geometry();
        this._whiteGeometry.setIndex(gridIndices(WHITE_GRID, WHITE_GRID));
        // Rocks (opaque, before the water) and spray (after it).
        const air = [
            { binding: 3, visibility: 'fragment', name: 'transmittanceLUT', texture: { sampleType: 'float', viewDimension: '2d' } },
            { binding: 4, visibility: 'fragment', name: 'nearWaterSampler', sampler: { type: 'filtering' } },
        ];
        const prop = (name, vs, fs, buffers, options) => new Material({ name, vertexShader: vs, fragmentShader: fs, vertexLayout: [], side: 'double', depthTest: true, ...options,
            uniforms: { nearWaterUniforms: { value: this._uniforms }, transmittanceLUT: { value: null } },
            bindGroupLayoutSpec: [
                { label: `${name}-Uniforms`, entries: [{ binding: 0, visibility: 'vertex|fragment', name: 'nearWaterUniforms', buffer: { type: 'uniform' } }] },
                { label: `${name}-Data`, entries: [{ binding: 0, visibility: 'vertex|fragment', name: 'whiteU', buffer: { type: 'uniform' } }, ...buffers] },
            ] });
        this._rockMaterial = prop('WhitewaterRocks', buildRockVertexShader(), buildRockFragmentShader(),
            [{ binding: 1, visibility: 'vertex', name: 'whiteRocks', buffer: ro }, { binding: 2, visibility: 'vertex', name: 'whiteRockList', buffer: ro }, ...air], { depthWrite: true, depthCompare: 'less' });
        this._rockGeometry = new Geometry();
        this._rockGeometry.setIndex(gridIndices(ROCK_GRID[0], ROCK_GRID[1]));
        this._sprayMaterial = prop('WhitewaterSpray', buildSprayVertexShader(), buildSprayFragmentShader(),
            [{ binding: 1, visibility: 'vertex', name: 'whiteSpray', buffer: ro }], { transparent: true, depthWrite: false, depthCompare: 'less-equal', blending: 'premultiplied' });
        this._sprayGeometry = new Geometry();
        this._sprayGeometry.setIndex(new Uint32Array([0, 1, 2, 2, 1, 3]));
        // Falls (fallCurtain.wgsl.js): the water leaving each lip and falling free, and the mist at its foot (setFalls).
        const fallData = [{ binding: 1, visibility: 'vertex', name: 'fallData', buffer: ro }];
        const blend = { transparent: true, depthWrite: false, depthCompare: 'less-equal', blending: 'premultiplied' };
        this._fallMaterial = prop('FallCurtain', buildFallVertexShader(), buildFallFragmentShader(), fallData, blend);
        this._fallGeometry = new Geometry();
        // (gridIndices takes vertices a side: the shader's rows are FALL_GRID[0] + 1 long; quads counted, its
        // triangles were skewed a vertex a row, a sawtooth down both edges)
        this._fallGeometry.setIndex(gridIndices(FALL_GRID[0] + 1, FALL_GRID[1] + 1));
        this._mistMaterial = prop('FallMist', buildFallMistVertexShader(), buildFallMistFragmentShader(), fallData, blend);
        this._mistGeometry = new Geometry();
        this._mistGeometry.setIndex(new Uint32Array([0, 1, 2, 2, 1, 3]));
        this._falls = null;
        this._fallCount = 0;
        // tools: parts not drawn ('field', 'white', 'falls')
        this.debugHide = new Set();
    }

    /**
     * The falls near the camera: [{ dir (unit, planet frame), level (m over the radius), down (unit, along the
     * course at the lip), halfWidth (m), drop (m), speed (m/s over the lip), seed }].
     */
    setFalls(list) {
        const device = this.backend.device, n = Math.min(list?.length ?? 0, 256);
        this._fallCount = n;
        if (!n) return;
        const data = new Float32Array(n * FALL_FLOATS);
        list.slice(0, n).forEach((f, i) => data.set([...f.dir, f.level, ...f.down, f.halfWidth, f.drop, f.speed, f.seed, 1], i * FALL_FLOATS));
        if (!this._falls || this._falls.size < data.byteLength) {
            this._falls?.destroy();
            this._falls = device.createBuffer({ label: 'NearWater-falls', size: Math.max(256, 2 ** Math.ceil(Math.log2(data.byteLength))), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        }
        device.queue.writeBuffer(this._falls, 0, data);
    }

    // Lakes and field pages within range of the camera (planet-centred).
    _list(rel, range) {
        this._lakes = this.water.lakesNear(rel, range + RELIST_M, NEAR_WATER_MAX_LAKES);
        this._listField(rel, range);
    }

    // Field pages with water within range of the camera (planet-centred): face, pi, pj, slot.
    _listField(rel, range) {
        const f = this.water.riverField, R = this.water.R, l = Math.hypot(rel.x, rel.y, rel.z) || 1;
        if (!f) { this._fieldCount = 0; return; }
        const c = [rel.x / l, rel.y / l, rel.z / l], cosR = Math.cos((range + 100) / R);
        const list = [];
        for (const p of f.wetPages ?? []) if (p.dir[0] * c[0] + p.dir[1] * c[1] + p.dir[2] * c[2] > cosR) list.push(p.face, p.pi, p.pj, p.slot);
        this._fieldCount = list.length / 4;
        this._fieldVersion = f.version;
        if (!this._fieldCount) return;
        const data = new Uint32Array(list), device = this.backend.device;
        if (!this._fieldPages || this._fieldPages.size < data.byteLength) {
            this._fieldPages?.destroy();
            this._fieldPages = device.createBuffer({ label: 'NearFieldWater-pages', size: Math.max(256, 2 ** Math.ceil(Math.log2(data.byteLength))),
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        }
        device.queue.writeBuffer(this._fieldPages, 0, data);
    }

    render(camera, viewMatrix, projectionMatrix) {
        const water = this.water, near = water?.near;
        // Debug views 1-5 (qtDiag.water.tint) are the terrain shading's alone;
        // in 6 and 7 (who draws the water) these meshes add their colour; the
        // dry view draws no water at all.
        const tintOnly = (water?.debugMode > 0 && water.debugMode < 6) || water?.debugMode === WATER_DEBUG_DRY;
        if (!water?.enabled || !water._ready || tintOnly || !camera?.position) return;
        // The sea is drawn without the near meshes too: its deep water is this pass's alone.
        // Nor the sea where the terrain in view is all over it, and all around too (a few frames late).
        const view = this.seaView?.() ?? null;
        const sea = water.sea?.available && water.sea.enabled && view?.about !== false;
        if (!near?.enabled && !sea) return;
        const o = this.planetConfig?.origin ?? { x: 0, y: 0, z: 0 };
        const cam = camera.position;
        const rel = { x: cam.x - o.x, y: cam.y - o.y, z: cam.z - o.z };
        const range = near?.fadeEndM ?? 0;
        const at = this._listedAt;
        this._ensure();
        if (!near?.enabled) {
            this._lakes = [];
            this._fieldCount = 0;
            this._listedAt = null;
        } else if (!at || water._appliedVersion !== this._listedVersion || Math.hypot(rel.x - at.x, rel.y - at.y, rel.z - at.z) > RELIST_M
            || (water.riverField && water.riverField.version !== this._fieldVersion)) {
            this._list(rel, range);
            this._listedAt = rel;
            this._listedVersion = water._appliedVersion;
        }
        if (!this._lakes.length && !this._fieldCount && !sea) return;

        fillNearWaterUniforms(this._uniforms, {viewMatrix,projectionMatrix,planetConfig:this.planetConfig,
            uniformManager:this.uniformManager,camera,water,lakes:this._lakes,apFade:this.apFade});
        const g=this.uniformManager?.uniforms??{};

        const res = water.resources, white = water.whitewater;
        for (const m of [this._seaMaterial, this._lakeMaterial, this._fieldMaterial, this._whiteMaterial]) {
            m.storageBuffers = { waterIndex: res.index, waterLakes: res.lakes, waterRivers: res.rivers };
            if (water.riverField?.resources) {
                m.storageBuffers.riverFieldTable = water.riverField.resources.pages;
                m.storageBuffers.riverFieldTexels = water.riverField.resources.texels;
                m.storageBuffers.riverFieldFlow = water.riverField.resources.flow;
                m.uniforms.riverFieldParams = { value: water.riverField.paramsData };
            }
            const params = m.uniforms.waterParams;
            if (params.value?.buffer !== water.paramsData) params.value = new Float32Array(water.paramsData);
            m.uniforms.waterLakeMasks.value = res.masks;
            m.uniforms.transmittanceLUT.value = g.transmittanceLUT?.value ?? null;
            m.uniforms.nearWaterSceneDepth.value = this.backend.getDepthTextureView();
        }
        // Rocks first: they are scene depth for the water.
        if (white?.rocksToDraw) {
            const m = this._rockMaterial;
            m.uniforms.whiteU = { value: white.uniforms };
            m.uniforms.transmittanceLUT.value = g.transmittanceLUT?.value ?? null;
            Object.assign(m.storageBuffers, { whiteRocks: white.rocksBuf, whiteRockList: white.rockListBuf });
            this._rockGeometry.instanceCount = white.rocksToDraw;
            this.backend.draw(this._rockGeometry, m);
        }
        this.backend.endRenderPassForCompute();
        this.backend.resumeRenderPass({ depthReadOnly: true });
        if (sea) {
            this._seaMaterial.storageBuffers.seaView = view?.rect ?? this._seaEverywhere;
            this._seaMaterial.uniforms.whiteU = { value: white?.uniforms ?? this._whiteUniforms };
            this.backend.draw(this._seaGeometry, this._seaMaterial);
        }
        if (this._lakes.length) {
            this._lakeMaterial.uniforms.whiteU = { value: white?.uniforms ?? this._whiteUniforms };
            this._lakeGeometry.instanceCount = this._lakes.length;
            this.backend.draw(this._lakeGeometry, this._lakeMaterial);
        }
        if (this._fieldCount && !this.debugHide.has('field')) {
            this._fieldMaterial.storageBuffers.fieldWaterPages = this._fieldPages;
            this._fieldMaterial.uniforms.whiteU = { value: white?.uniforms ?? this._whiteUniforms };
            this._fieldMaterial.storageBuffers.whiteCover = white?.coverBuf ?? this._whiteCoverNone;
            this._fieldGeometry.instanceCount = this._fieldCount;
            this.backend.draw(this._fieldGeometry, this._fieldMaterial);
        }
        if (white?.drawCount && !this.debugHide.has('white')) {
            const m = this._whiteMaterial;
            m.uniforms.whiteU = { value: white.uniforms };
            Object.assign(m.storageBuffers, { whiteBlocks: white.blocksBuf, whiteGrid: white.gridBuf, whiteStatic: white.staticBuf, whiteState: white.stateBufs[0], whiteK: white.kBufs[0] });
            this._whiteGeometry.instanceCount = white.drawCount;
            this.backend.draw(this._whiteGeometry, m);
        }
        if (white?.sprayToDraw) {
            const m = this._sprayMaterial;
            m.uniforms.whiteU = { value: white.uniforms };
            m.storageBuffers.whiteSpray = white.sprayBuf;
            this._sprayGeometry.instanceCount = white.sprayToDraw;
            this.backend.draw(this._sprayGeometry, m);
        }
        if (this._fallCount && this._falls && !this.debugHide.has('falls')) {
            for (const [geometry, m, count] of [[this._fallGeometry, this._fallMaterial, this._fallCount], [this._mistGeometry, this._mistMaterial, this._fallCount * FALL_MIST]]) {
                m.uniforms.whiteU = { value: white?.uniforms ?? this._whiteUniforms };
                m.storageBuffers.fallData = this._falls;
                geometry.instanceCount = count;
                this.backend.draw(geometry, m);
            }
        }
        this.backend.endRenderPassForCompute();
        this.backend.resumeRenderPass();
    }

    dispose() {
        for (const x of [this._lakeGeometry, this._lakeMaterial, this._fieldGeometry, this._fieldMaterial, this._whiteGeometry, this._whiteMaterial,
            this._rockGeometry, this._rockMaterial, this._sprayGeometry, this._sprayMaterial, this._seaGeometry, this._seaMaterial]) x?.dispose?.();
        this._fieldPages?.destroy(); this._fieldPages = null;
        this._falls?.destroy(); this._falls = null;
        this._whiteCoverNone?.destroy(); this._whiteCoverNone = null;
        this._seaEverywhere?.destroy(); this._seaEverywhere = null;
        this._lakeGeometry = this._lakeMaterial = this._fieldGeometry = this._fieldMaterial = this._whiteGeometry = this._whiteMaterial = null;
        this._rockGeometry = this._rockMaterial = this._sprayGeometry = this._sprayMaterial = null;
        this._seaGeometry = this._seaMaterial = null;
    }
}

export function createNearWaterMaterial(name, vertexShader, fragmentShader, uniforms, extraGroups = []) {
        const B = WATER_BINDINGS, VF = 'vertex|fragment';
        return new Material({
            name,
            vertexShader,
            fragmentShader,
            uniforms: {
                nearWaterUniforms: { value: uniforms },
                waterParams: { value: null },
                waterLakeMasks: { value: null },
                transmittanceLUT: { value: null },
                nearWaterSceneDepth: { value: null },
            },
            vertexLayout: [],
            side: 'double',
            transparent: true,
            depthTest: true,
            depthCompare: 'always',
            depthWrite: false,
            blending: 'premultiplied',
            bindGroupLayoutSpec: [
                {
                    label: `${name}-Uniforms`,
                    entries: [{ binding: 0, visibility: VF, name: 'nearWaterUniforms', buffer: { type: 'uniform' } }],
                },
                {
                    label: `${name}-Water`,
                    entries: [
                        { binding: B.index, visibility: VF, name: 'waterIndex', buffer: { type: 'read-only-storage' } },
                        { binding: B.lakes, visibility: VF, name: 'waterLakes', buffer: { type: 'read-only-storage' } },
                        { binding: B.masks, visibility: VF, name: 'waterLakeMasks', texture: { sampleType: 'float', viewDimension: '2d-array' } },
                        { binding: B.params, visibility: VF, name: 'waterParams', buffer: { type: 'uniform' } },
                        { binding: B.rivers, visibility: VF, name: 'waterRivers', buffer: { type: 'read-only-storage' } },
                        { binding: NEAR_WATER_SAMPLER_BINDING, visibility: VF, name: 'nearWaterSampler', sampler: { type: 'filtering' } },
                        { binding: NEAR_WATER_TRANSMITTANCE_BINDING, visibility: 'fragment', name: 'transmittanceLUT', texture: { sampleType: 'float', viewDimension: '2d' } },
                        { binding: NEAR_WATER_SCENE_DEPTH_BINDING, visibility: 'fragment', name: 'nearWaterSceneDepth', texture: { sampleType: 'depth', viewDimension: '2d' } },
                    ],
                },
                ...extraGroups,
            ],
        });
    }
