// core/world/hydrology/HydrologyGrid.js
//
// Terrain sampling for the water system, on the GPU with the production
// terrain shader, read back to the CPU:
// - the topology grid for the water graph (IMPLEMENTATION_PLAN 6.1): height
//   (metres) and precipitation on 6 x N x N cube-sphere cells;
// - local patches for the fine lake solve (lakeRefine.js): height on a
//   gnomonic tangent-plane grid around a centre direction.
//
// Grid cell layout matches waterGraph.js: id = face * N * N + j * N + i, cell
// centre at face UV ((i + 0.5) / N, (j + 0.5) / N). Grid heights are the mean
// of 2 x 2 samples inside the cell (less aliasing of sub-cell detail). Patch
// cell (i, j) sits at tangent-plane point x0 + (i + 0.5) * spacing,
// y0 + (j + 0.5) * spacing (see lakeRefine.js), one sample each.
// The water system finds lakes and rivers on the terrain without the river
// carve (riverCarve.wgsl.js). Patches can also be sampled carved (the water
// simulation's bed), once setWaterCarveResources gave the river data.

import { createAdvancedTerrainComputeShader } from '../shaders/webgpu/advancedTerrainCompute.wgsl.js';
import { hashParts } from './waterCache.js';
import { Logger } from '../../../shared/Logger.js';
import { RIVER_CARVE_BINDINGS } from '../water/riverCarve.wgsl.js';
import { RIVER_FIELD_BINDINGS } from '../water/riverField.wgsl.js';

function hydrologyEntryPoints({ gridParams, gridOut, patchParams, patchOut, dirsParams, dirsIn, dirsOut }) {
    return `
struct HydroGridParams {
    n: u32,
    face: u32,
    rowOffset: u32,
    maxH: f32,
}
@group(0) @binding(${gridParams}) var<uniform> hydroGrid: HydroGridParams;
@group(0) @binding(${gridOut}) var<storage, read_write> hydroGridOut: array<vec2<f32>>;

@compute @workgroup_size(8, 8)
fn hydroGridMain(@builtin(global_invocation_id) gid: vec3<u32>) {
    let n = hydroGrid.n;
    let face = hydroGrid.face;
    let cell = vec2<u32>(gid.x, hydroGrid.rowOffset + gid.y);
    if (cell.x >= n || cell.y >= n) { return; }
    var hSum = 0.0;
    for (var s = 0u; s < 4u; s++) {
        let o = vec2<f32>(f32(s & 1u), f32(s >> 1u)) * 0.5 + 0.25;
        let uv = (vec2<f32>(cell) + o) / f32(n);
        let dir = getSpherePoint(i32(face), uv.x, uv.y);
        hSum += calculateTerrainHeight(dir.x, dir.z, uniforms.seed, dir);
    }
    let h = hSum * 0.25;
    let uvC = (vec2<f32>(cell) + 0.5) / f32(n);
    let dirC = getSpherePoint(i32(face), uvC.x, uvC.y);
    let climate = getClimate(dirC.x, dirC.z, dirC, h, uniforms.seed);
    hydroGridOut[gid.y * n + gid.x] = vec2<f32>(h * hydroGrid.maxH, climate.precipitation);
}

struct HydroPatchParams {
    c: vec3<f32>, spacing: f32,
    e1: vec3<f32>, x0: f32,
    e2: vec3<f32>, y0: f32,
    nx: u32, ny: u32, maxH: f32, invR: f32,
}
@group(0) @binding(${patchParams}) var<uniform> hydroPatch: HydroPatchParams;
@group(0) @binding(${patchOut}) var<storage, read_write> hydroPatchOut: array<f32>;

@compute @workgroup_size(8, 8)
fn hydroPatchMain(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= hydroPatch.nx || gid.y >= hydroPatch.ny) { return; }
    let x = hydroPatch.x0 + (f32(gid.x) + 0.5) * hydroPatch.spacing;
    let y = hydroPatch.y0 + (f32(gid.y) + 0.5) * hydroPatch.spacing;
    let dir = normalize(hydroPatch.c + (x * hydroPatch.e1 + y * hydroPatch.e2) * hydroPatch.invR);
    hydroPatchOut[gid.y * hydroPatch.nx + gid.x] = calculateTerrainHeight(dir.x, dir.z, uniforms.seed, dir) * hydroPatch.maxH;
}

struct HydroDirsParams { count: u32, maxH: f32, _p0: u32, _p1: u32, }
@group(0) @binding(${dirsParams}) var<uniform> hydroDirs: HydroDirsParams;
@group(0) @binding(${dirsIn}) var<storage, read> hydroDirsIn: array<vec4<f32>>;
@group(0) @binding(${dirsOut}) var<storage, read_write> hydroDirsOut: array<f32>;

@compute @workgroup_size(64)
fn hydroDirsMain(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= hydroDirs.count) { return; }
    let dir = normalize(hydroDirsIn[gid.x].xyz);
    hydroDirsOut[gid.x] = calculateTerrainHeight(dir.x, dir.z, uniforms.seed, dir) * hydroDirs.maxH;
}
`;
}

/**
 * Terrain evaluations per dispatch (one grid cell is 5: 4 heights + climate).
 * Keeps each dispatch to a few ms of GPU, so background sampling never
 * stalls a frame for long.
 */
const DEFAULT_SAMPLES_PER_DISPATCH = 131072;

/**
 * Compiles the sampling pipelines once. Returns
 * { sampleGrid(N), samplePatch(frame, R), maxH, seaLevelM, terrainKey, destroy() }.
 * Work is split into dispatches of at most samplesPerDispatch terrain
 * evaluations; yieldBetween (e.g. one animation frame) runs between them.
 */
// lakeTable: the lake table its samples read (lake terrain; default the
// generator's): lake-cell rivers pass their own, which covers their areas.
export async function createHydrologySampler({ device, terrainGenerator, samplesPerDispatch = DEFAULT_SAMPLES_PER_DISPATCH, yieldBetween = null, directionsOnly = false, eagerCarved = true, lakeTable = terrainGenerator.lakeTable }) {
    // The natural terrain, before the rivers (the water graph, lakes and
    // river traces are found on it).
    const usesRegionalTerrain = terrainGenerator.regionalTerrainActive === true;
    const regionalSourceKey = usesRegionalTerrain ? terrainGenerator.regionalTerrain.sourceKey : null;
    const baseSource = createAdvancedTerrainComputeShader(terrainGenerator._getAdvancedTerrainShaderOptions({ waterCarve: false }));
    const used = new Set();
    for (const m of baseSource.matchAll(/@group\(0\)\s*@binding\((\d+)\)/g)) used.add(Number(m[1]));
    const free = [];
    for (let b = 0; free.length < 7; b++) if (!used.has(b)) free.push(b);
    const [gridParams, gridOut, patchParams, patchOut, dirsParams, dirsIn, dirsOut] = free;
    const entryPoints = hydrologyEntryPoints({ gridParams, gridOut, patchParams, patchOut, dirsParams, dirsIn, dirsOut });

    const module = device.createShaderModule({ label: 'HydrologySampler', code: baseSource + entryPoints });
    const [gridPipeline, patchPipeline] = directionsOnly ? [null,null] : await Promise.all([
        device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'hydroGridMain' } }),
        device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'hydroPatchMain' } }),
    ]);
    // Carved patches (same group 0 bindings; the carve's data in group 1),
    // compiled on first use.
    let carvedPipeline = null, carvedDirsPipeline = null;
    let carvedPromise = null;
    let carveGroup = null, carveDirsGroup = null, lakeMaskSampler = null;
    const carvedReady = () => {
        if (terrainGenerator.waterCarve !== true) return Promise.resolve(null);
        carvedPromise ??= (async () => {
            const src = createAdvancedTerrainComputeShader(terrainGenerator._getAdvancedTerrainShaderOptions({ waterCarve: true, regionalTerrain: usesRegionalTerrain }));
            const m = device.createShaderModule({ label: 'HydrologySampler-carved', code: src + entryPoints });
            [carvedPipeline, carvedDirsPipeline] = await Promise.all([
                directionsOnly ? null : device.createComputePipelineAsync({ layout: 'auto', compute: { module: m, entryPoint: 'hydroPatchMain' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: m, entryPoint: 'hydroDirsMain' } }),
            ]);
            return carvedDirsPipeline;
        })();
        return carvedPromise;
    };

    // face 0: any face >= 0 selects the sphere terrain path; the entry
    // points pass their own directions.
    // Grid size 2^20: the lake cells' LOD rule (featureLakeCells.wgsl.js, the
    // only reader) keeps every lake tier. At 1 a texel was ~1.6 km and all but
    // the giant and big lakes were left out of the river field's ground: no
    // lake water in its pages (half a lake missing near a river), river ends
    // short of their lakes (owner 2026-11-09; lakeRiverEndCheck.mjs).
    terrainGenerator._fillTerrainUniformScratch(0, 0, 128, 1 << 20, 0);
    const uniformBytes = terrainGenerator._terrainUniformScratch.slice(0);
    const uniformBuffer = device.createBuffer({ label: 'Hydro-Uniforms', size: uniformBytes.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(uniformBuffer, 0, uniformBytes);
    // Same values the shader uses: maxTerrainHeightM() = _pad2.z (offset 184),
    // ocean level = waterParams.y (offset 116, normalized height).
    const uv = new DataView(uniformBytes);
    const maxH = Math.max(uv.getFloat32(184, true), 1.0);
    const seaLevelM = uv.getFloat32(116, true) * maxH;

    const regionalGroups = new Map();
    const assertRegionalCurrent = () => {
        if (!usesRegionalTerrain) return;
        const inputs = terrainGenerator.regionalTerrain;
        if (terrainGenerator._regionalTerrainDirty || inputs?.sourceKey !== regionalSourceKey) {
            throw new Error('Regional terrain source changed; recreate hydrology sampling and water records before continuing');
        }
    };
    const setRegional = (pass, pipeline) => {
        if (!usesRegionalTerrain) return;
        assertRegionalCurrent();
        const inputs = terrainGenerator.regionalTerrain;
        let record = regionalGroups.get(pipeline);
        if (record?.inputs !== inputs) {
            // An entry this pipeline's own layout lacks makes the group invalid, and every sample then reads 0 m
            // without a word (the wetness at binding 7 did: regionalTerrain.js): said here instead.
            const scoped = typeof device.pushErrorScope === 'function';
            if (scoped) device.pushErrorScope('validation');
            record = { inputs, group: device.createBindGroup({
                layout: pipeline.getBindGroupLayout(2), entries: inputs.bindGroupEntries,
            }) };
            if (scoped) device.popErrorScope().then(e => { if (e) Logger.error(`[Water] terrain sampler: the regional inputs do not bind (${e.message}); its samples are invalid`); });
            regionalGroups.set(pipeline, record);
        }
        pass.setBindGroup(2, record.group);
    };
    // The lake table (lakeLand terrain) through this pipeline's own layout:
    // the carved variants read it too.
    const setLakeTable = (pass, pipeline) => { if (lakeTable) pass.setBindGroup(3, lakeTable.bindGroupFor(pipeline)); };
    const setBiome = (pass, pipeline) => {
        setRegional(pass, pipeline);
        setLakeTable(pass, pipeline);
        try { terrainGenerator._setTerrainBiomeBindGroup(pass, { regional: false, lakes: false }); return true; } catch { return false; /* entry point may not use group 1 */ }
    };

    async function sampleGrid(N) {
        assertRegionalCurrent();
        const heights = new Float32Array(6 * N * N);
        const precip = new Float32Array(6 * N * N);
        // Rows per dispatch: a multiple of 8 (the workgroup height).
        const rowsPer = Math.max(8, Math.floor(samplesPerDispatch / (5 * N) / 8) * 8);
        const chunkBytes = N * rowsPer * 8;
        const out = device.createBuffer({ label: 'HydroGrid-Out', size: chunkBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const params = device.createBuffer({ label: 'HydroGrid-Params', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const bindGroup = device.createBindGroup({
            layout: gridPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: uniformBuffer } },
                { binding: gridParams, resource: { buffer: params } },
                { binding: gridOut, resource: { buffer: out } },
            ],
        });
        let biomeBindGroupSet = false;
        for (let face = 0; face < 6; face++) {
            for (let j0 = 0; j0 < N; j0 += rowsPer) {
                const rows = Math.min(rowsPer, N - j0);
                const p = new ArrayBuffer(16);
                const pv = new DataView(p);
                pv.setUint32(0, N, true); pv.setUint32(4, face, true); pv.setUint32(8, j0, true); pv.setFloat32(12, maxH, true);
                device.queue.writeBuffer(params, 0, p);
                const bytes = N * rows * 8;
                const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                const enc = device.createCommandEncoder({ label: `HydroGrid-face${face}` });
                const pass = enc.beginComputePass();
                pass.setPipeline(gridPipeline);
                pass.setBindGroup(0, bindGroup);
                biomeBindGroupSet = setBiome(pass, gridPipeline) || biomeBindGroupSet;
                pass.dispatchWorkgroups(Math.ceil(N / 8), Math.ceil(rows / 8), 1);
                pass.end();
                enc.copyBufferToBuffer(out, 0, readback, 0, bytes);
                device.queue.submit([enc.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                const data = new Float32Array(readback.getMappedRange());
                const base = face * N * N + j0 * N;
                for (let k = 0; k < N * rows; k++) {
                    heights[base + k] = data[k * 2];
                    precip[base + k] = data[k * 2 + 1];
                }
                readback.unmap();
                readback.destroy();
                if (yieldBetween) await yieldBetween();
            }
        }
        out.destroy(); params.destroy();
        return { N, heights, precip, seaLevelM, biomeBindGroupSet };
    }

    /**
     * Heights (metres) on a tangent-plane patch, frame from lakeRefine.js:
     * { c, e1, e2, x0, y0, spacing, nx, ny }. Row-major Float32Array.
     */
    // The export's stored level below L1 (storedDetailCache.js): the pages under what is sampled are made resident first
    // and held until the work is submitted (the sampler's grid is fine: it draws all of the stored detail).
    const holdStored = dirs => terrainGenerator.regionalTerrain?.storedDetail?.ensureDirs(dirs) ?? (() => {});
    const patchDirs = (frame, R) => {
        const out = [], K = 16;
        for (let b = 0; b <= K; b++) {
            for (let a = 0; a <= K; a++) {
                const x = frame.x0 + (a / K) * frame.nx * frame.spacing, y = frame.y0 + (b / K) * frame.ny * frame.spacing;
                const d = [frame.c[0] + (x * frame.e1[0] + y * frame.e2[0]) / R, frame.c[1] + (x * frame.e1[1] + y * frame.e2[1]) / R,
                    frame.c[2] + (x * frame.e1[2] + y * frame.e2[2]) / R];
                const l = Math.hypot(d[0], d[1], d[2]);
                out.push([d[0] / l, d[1] / l, d[2] / l]);
            }
        }
        return out;
    };

    async function samplePatch(frame, R, { carved = false } = {}) {
        assertRegionalCurrent();
        const releaseStored = await holdStored(patchDirs(frame, R));
        try {
            return await samplePatchHeld(frame, R, { carved });
        } finally { releaseStored(); }
    }

    async function samplePatchHeld(frame, R, { carved = false } = {}) {
        const { nx, ny } = frame;
        if (carved) await ensureCarveGroups();
        const carve = carved && carvedPipeline && carveGroup;
        const pipeline = carve ? carvedPipeline : patchPipeline;
        const heights = new Float32Array(nx * ny);
        const rowsPer = Math.max(8, Math.min(Math.ceil(ny / 8) * 8, Math.floor(samplesPerDispatch / nx / 8) * 8));
        const bytes = nx * rowsPer * 4;
        const out = device.createBuffer({ label: 'HydroPatch-Out', size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const params = device.createBuffer({ label: 'HydroPatch-Params', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: uniformBuffer } },
                { binding: patchParams, resource: { buffer: params } },
                { binding: patchOut, resource: { buffer: out } },
            ],
        });
        for (let j0 = 0; j0 < ny; j0 += rowsPer) {
            const rows = Math.min(rowsPer, ny - j0);
            const p = new ArrayBuffer(64);
            const f = new Float32Array(p), u = new Uint32Array(p);
            f.set([frame.c[0], frame.c[1], frame.c[2], frame.spacing], 0);
            f.set([frame.e1[0], frame.e1[1], frame.e1[2], frame.x0], 4);
            f.set([frame.e2[0], frame.e2[1], frame.e2[2], frame.y0 + j0 * frame.spacing], 8);
            u[12] = nx; u[13] = rows; f[14] = maxH; f[15] = 1 / R;
            device.queue.writeBuffer(params, 0, p);
            const readback = device.createBuffer({ size: nx * rows * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const enc = device.createCommandEncoder({ label: 'HydroPatch' });
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            if (carve) {
                pass.setBindGroup(1, carveGroup);
                setRegional(pass, pipeline);
            }
            else setBiome(pass, pipeline);
            pass.dispatchWorkgroups(Math.ceil(nx / 8), Math.ceil(rows / 8), 1);
            pass.end();
            enc.copyBufferToBuffer(out, 0, readback, 0, nx * rows * 4);
            device.queue.submit([enc.finish()]);
            await readback.mapAsync(GPUMapMode.READ);
            heights.set(new Float32Array(readback.getMappedRange()), j0 * nx);
            readback.unmap();
            readback.destroy();
            if (yieldBetween) await yieldBetween();
        }
        out.destroy(); params.destroy();
        return heights;
    }

    /**
     * River carve data for carved samples (WaterGpuData resources, or null),
     * and the river field (RiverFieldService; the generator's placeholder
     * until set). Carved samples are the terrain as the tiles show it.
     */
    // eagerCarved false: the carved variant (a second full terrain pipeline,
    // ~20 s cold) compiles on the first carved sample instead of as soon as
    // the river data arrives; nothing samples it while the simulation is off.
    let carveRes = null, fieldRes = null, carveGroupsStale = true;
    async function ensureCarveGroups() {
        await carvedReady();
        if (carveGroupsStale) await rebuildCarveGroups();
    }
    async function rebuildCarveGroups() {
        carveGroupsStale = false;
        if (!carveRes) { carveGroup = carveDirsGroup = null; return; }
        if (!(await carvedReady())) return;
        // The height alone reads the field: 'auto' layouts drop every other binding.
        const V = RIVER_FIELD_BINDINGS, v = fieldRes ?? terrainGenerator._riverFieldPlaceholder;
        const entries = [
            { binding: V.table, resource: { buffer: v.pages } },
            { binding: V.texels, resource: { buffer: v.texels } },
            { binding: V.params, resource: { buffer: v.params } },
        ];
        // With the shore materials compiled (bankDetail) the height reads the lakes too: their beds
        // (riverCarve.wgsl.js LAKE_BED), the same ground the tiles draw.
        if (terrainGenerator.terrainConfig?.waterGraph?.carve?.bankDetail > 0) {
            const C = RIVER_CARVE_BINDINGS;
            lakeMaskSampler ??= device.createSampler({ label: 'HydroDirs-lake-masks', magFilter: 'linear', minFilter: 'linear' });
            entries.push({ binding: C.index, resource: { buffer: carveRes.index } }, { binding: C.params, resource: { buffer: carveRes.params } },
                { binding: C.lakes, resource: { buffer: carveRes.lakes } }, { binding: C.masks, resource: carveRes.masks },
                { binding: C.sampler, resource: lakeMaskSampler });
        }
        if(carvedPipeline)carveGroup = device.createBindGroup({ label: 'HydroPatch-carve', layout: carvedPipeline.getBindGroupLayout(1), entries });
        carveDirsGroup = device.createBindGroup({ label: 'HydroDirs-carve', layout: carvedDirsPipeline.getBindGroupLayout(1), entries });
    }
    const refreshCarveGroups = async () => { carveGroupsStale = true; if (eagerCarved || carvedPromise) await rebuildCarveGroups(); };
    async function setWaterCarveResources(res) { carveRes = res ?? null; await refreshCarveGroups(); }
    async function setRiverFieldResources(res) { fieldRes = res ?? null; await refreshCarveGroups(); }

    /**
     * Carved terrain heights (m) at unit directions (Float32Array, 4 floats
     * per direction: x, y, z, unused), or null when the carve is not ready.
     * One dispatch (callers keep it to tens of thousands of directions).
     */
    let naturalDirsPipeline = null;
    async function sampleDirs(dirs4, { carved = false } = {}) {
        assertRegionalCurrent();
        if (carved) {
            await ensureCarveGroups();
            if (!carvedDirsPipeline || !carveDirsGroup) return null;
        } else {
            naturalDirsPipeline ??= device.createComputePipelineAsync({ layout: 'auto',
                compute: { module, entryPoint: 'hydroDirsMain' } });
        }
        const pipeline = carved ? carvedDirsPipeline : await naturalDirsPipeline;
        const releaseStored = await holdStored(dirs4);
        const count = dirs4.length / 4;
        const inBuf = device.createBuffer({ label: 'HydroDirs-In', size: Math.max(16, dirs4.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        const out = device.createBuffer({ label: 'HydroDirs-Out', size: Math.max(16, count * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const params = device.createBuffer({ label: 'HydroDirs-Params', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const readback = device.createBuffer({ size: Math.max(16, count * 4), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        device.queue.writeBuffer(inBuf, 0, dirs4);
        const p = new ArrayBuffer(16), pv = new DataView(p);
        pv.setUint32(0, count, true); pv.setFloat32(4, maxH, true);
        device.queue.writeBuffer(params, 0, p);
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: uniformBuffer } },
                { binding: dirsParams, resource: { buffer: params } },
                { binding: dirsIn, resource: { buffer: inBuf } },
                { binding: dirsOut, resource: { buffer: out } },
            ],
        });
        const enc = device.createCommandEncoder({ label: 'HydroDirs' });
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        if (carved) {
            pass.setBindGroup(1, carveDirsGroup);
            setRegional(pass, pipeline);
            setLakeTable(pass, pipeline);
        } else setBiome(pass, pipeline);
        pass.dispatchWorkgroups(Math.ceil(count / 64));
        pass.end();
        enc.copyBufferToBuffer(out, 0, readback, 0, count * 4);
        device.queue.submit([enc.finish()]);
        releaseStored();
        await readback.mapAsync(GPUMapMode.READ);
        const heights = new Float32Array(readback.getMappedRange().slice(0, count * 4));
        readback.unmap();
        for (const b of [readback, inBuf, out, params]) b.destroy();
        return heights;
    }

    /**
     * Carved heights without a readback, for consumers on the GPU: encode(enc,
     * count) samples the first count directions of `dirs` (vec4) into `heights`
     * (f32). ready() false: the river field is being rebound, try next frame.
     */
    async function carvedDirsEncoder({ dirs, heights }) {
        await ensureCarveGroups();
        if (!carvedDirsPipeline) return null;
        const params = device.createBuffer({ label: 'HydroDirs-GpuParams', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const bindGroup = device.createBindGroup({
            layout: carvedDirsPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: uniformBuffer } },
                { binding: dirsParams, resource: { buffer: params } },
                { binding: dirsIn, resource: { buffer: dirs } },
                { binding: dirsOut, resource: { buffer: heights } },
            ],
        });
        const p = new ArrayBuffer(16), pv = new DataView(p);
        return {
            ready: () => !carveGroupsStale && !!carveDirsGroup,
            encode(enc, count) {
                if (carveGroupsStale || !carveDirsGroup) return false;
                pv.setUint32(0, count, true); pv.setFloat32(4, maxH, true);
                device.queue.writeBuffer(params, 0, p);
                const pass = enc.beginComputePass({ label: 'HydroDirs-Gpu' });
                pass.setPipeline(carvedDirsPipeline);
                pass.setBindGroup(0, bindGroup);
                pass.setBindGroup(1, carveDirsGroup);
                setRegional(pass, carvedDirsPipeline);
                setLakeTable(pass, carvedDirsPipeline);
                pass.dispatchWorkgroups(Math.ceil(count / 64));
                pass.end();
                return true;
            },
        };
    }

    return {
        sampleGrid, samplePatch, carvedDirsEncoder,
        sampleDirsNatural: dirs => sampleDirs(dirs),
        sampleDirsCarved: dirs => sampleDirs(dirs, { carved: true }),
        setWaterCarveResources, setRiverFieldResources, maxH, seaLevelM,
        // Compiles the carved variant ahead of its first use (background).
        warmCarved: ensureCarveGroups,
        // Everything the samples depend on: the terrain shader and its uniforms.
        terrainKey: hashParts([baseSource, uniformBytes, ...(usesRegionalTerrain ? [regionalSourceKey] : [])]),
        destroy() { uniformBuffer.destroy(); },
    };
}

/**
 * Samples the topology grid. Returns { N, heights (Float32Array, metres),
 * precip (Float32Array), seaLevelM }.
 */
export async function sampleHydrologyGrid({ device, terrainGenerator, N = 512 }) {
    const sampler = await createHydrologySampler({ device, terrainGenerator });
    try {
        return await sampler.sampleGrid(N);
    } finally {
        sampler.destroy();
    }
}
