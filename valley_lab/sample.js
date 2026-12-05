import { compile, patchDirections, upload } from '../neural_terrain_lab/gpu.js';
import { createAdvancedTerrainComputeShader } from '../core/world/shaders/webgpu/advancedTerrainCompute.wgsl.js';
import { LakeTable } from '../core/world/terrain-generator/lakeTable.js';
import { LakeCellRivers } from '../core/world/hydrology/lakeCellRivers.js';
import { WebGPUTerrainGenerator } from '../core/world/webgpuTerrainGenerator.js';
import { PlanetConfig } from '../templates/configs/planetConfig.js';
import { WorldConfigLoader } from '../wizard_game/WorldConfigLoader.js';
import { TERRAIN_THEME } from '../wizard_game/TerrainTheme.js';
import { createTerrainThemeForPlanet } from '../wizard_game/TerrainThemeFactory.js';

const source = /* wgsl */ `
@group(2) @binding(0) var<storage, read> dirs: array<vec4f>;
@group(2) @binding(1) var<storage, read_write> samples: array<vec4f>;
@compute @workgroup_size(64)
fn sampleValley(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if (i >= arrayLength(&dirs)) { return; }
    let d = normalize(dirs[i].xyz);
    let seed = uniforms.seed;
    let b = landBands_d(seed, d);
    let lake = lakeFind(seed, d, b);
    let h = calculateTerrainHeightD(seed, d).x;
    let climate = biomeAtElevation_d(biomeSeaClimate_d(d, seed), dConst(h));
    let province = biomeProvince_d(d, seed).x;
    let lith = biomeLithology(province);
    let convergence = tectonicConvergence_d(d).x;
    var record = -1;
    if (lake.found) { record = lakeTableFind(lake.tier, lake.cell); }
    samples[i * 3u] = vec4f(h * maxTerrainHeightM(), select(-1e9, lake.level, lake.found),
        select(9.0, lake.rel, lake.found), f32(record));
    samples[i * 3u + 1u] = vec4f(climate.humidity.x, climate.temperature.x, province, convergence);
    samples[i * 3u + 2u] = vec4f(lith, select(0.0, lake.ringW, lake.found));
}
`;

const bareSource = /* wgsl */ `
@group(2) @binding(0) var<storage, read> dirs: array<vec4f>;
@group(2) @binding(1) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(64)
fn sampleValley(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= arrayLength(&dirs)) { return; }
    let d = normalize(dirs[id.x].xyz);
    out[id.x] = calculateTerrainHeightD(uniforms.seed, d).x * maxTerrainHeightM();
}
`;

const tectonicSource = /* wgsl */ `
@group(2) @binding(0) var<storage, read> dirs: array<vec4f>;
@group(2) @binding(1) var<storage, read_write> samples: array<vec4f>;
@compute @workgroup_size(64)
fn sampleValley(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= arrayLength(&dirs)) { return; }
    let d = normalize(dirs[id.x].xyz);
    let b = landBands_d(uniforms.seed, d);
    let h = (b.b0.x + b.b1.x + b.b2.x + b.b3.x) * maxTerrainHeightM();
    samples[id.x] = vec4f(h, tectonicConvergence_d(d).x, b.landBlend.x, 0.0);
}
`;

export async function createValleySampler(device) {
    const loader = new WorldConfigLoader(new URL('../wizard_game/world', import.meta.url).href);
    const { engineConfig: engine, gameDataConfig: game } = await loader.load();
    const active = game.planets.find(planet => planet.enabled);
    active.terrain.baseGenerator = 'lakeLand';
    const planet = new PlanetConfig({
        ...game.buildPlanetOptions({ surfaceChunkSize: engine.chunkSizeMeters }, active.id),
        engineConfig: engine,
    });
    const gen = new WebGPUTerrainGenerator(device, engine.seed, engine.chunkSizeMeters,
        engine.macroConfig, engine.splatConfig, {}, { planetConfig: planet, terrainTheme: createTerrainThemeForPlanet(TERRAIN_THEME, planet) });
    gen.waterCarve = false;
    gen._terrainUniformScratch = new ArrayBuffer(1024);
    gen.biomeBindGroupLayout = device.createBindGroupLayout({ entries: [] });
    gen.biomeBindGroup = device.createBindGroup({ layout: gen.biomeBindGroupLayout, entries: [] });
    const table = new LakeTable(gen);
    gen._fillTerrainUniformScratch(0, 0, 128, 1 << 20, 0);
    const uniform = upload(device, new Uint8Array(gen._terrainUniformScratch), GPUBufferUsage.UNIFORM);
    const shader = (proceduralErosion, entry) => createAdvancedTerrainComputeShader(gen._getAdvancedTerrainShaderOptions({
        proceduralErosion, includeMain: false, lakeTable: 'read', waterCarve: false, regionalTerrain: false,
    })) + entry;
    const build = (proceduralErosion, entry) => compile(device, shader(proceduralErosion, entry), 'sampleValley',
        proceduralErosion ? 'Authored terrain and lakes' : 'Unfiltered land with same lake records');
    const authoredCode = shader(true, source), unfilteredCode = shader(false, bareSource);
    const lakeSourceResponse = await fetch(new URL('../core/world/terrain-generator/lakeTable.js', import.meta.url));
    if (!lakeSourceResponse.ok) throw new Error('Cannot fingerprint the lake table source');
    const lakeSource = await lakeSourceResponse.text();
    const textBytes = new TextEncoder().encode(JSON.stringify({version: 1, authoredCode, unfilteredCode, lakeSource}));
    const identityBytes = new Uint8Array(textBytes.length + gen._terrainUniformScratch.byteLength);
    identityBytes.set(textBytes);
    identityBytes.set(new Uint8Array(gen._terrainUniformScratch), textBytes.length);
    const worldFingerprint = [...new Uint8Array(await crypto.subtle.digest('SHA-256', identityBytes))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
    const [reference, unfiltered] = await Promise.all([
        compile(device, authoredCode, 'sampleValley', 'Authored terrain and lakes'),
        compile(device, unfilteredCode, 'sampleValley', 'Unfiltered land with same lake records'),
        table.initialize(),
    ]);
    async function sample(pipeline, directions, stride, withLakeTable = true) {
        const bytes = directions.length / 4 * stride * 4;
        const input = upload(device, directions, GPUBufferUsage.STORAGE);
        const output = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const group = (index, buffers) => device.createBindGroup({
            layout: pipeline.getBindGroupLayout(index),
            entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
        try {
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group(0, [uniform]));
            pass.setBindGroup(2, group(2, [input, output]));
            if (withLakeTable) pass.setBindGroup(3, table.bindGroupFor(pipeline));
            pass.dispatchWorkgroups(Math.ceil(directions.length / 256));
            pass.end();
            encoder.copyBufferToBuffer(output, 0, read, 0, bytes);
            device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            return new Float32Array(read.getMappedRange().slice(0));
        } finally {
            input.destroy();
            output.destroy();
            read.destroy();
        }
    }
    let tectonics;
    return {
        radius: planet.radius,
        worldFingerprint,
        seaLevel: planet.terrainGeneration.water.oceanLevel * planet.heightScale,
        biome: planet.terrainGeneration.biomeLandscape,
        prepare(site, size, spacing) {
            const dir = patchDirections({ ...site, size: 1, spacing }, planet.radius);
            table.ensureArea(dir.subarray(0, 3), (size - 1) * spacing / Math.SQRT2 + spacing);
            return patchDirections({ ...site, size, spacing }, planet.radius);
        },
        // For an explicitly bounded survey whose directions are prepared by
        // the caller (for example a cube-face tile of the whole planet).
        prepareArea(dir, radiusM) {
            if (!Array.isArray(dir) || dir.length !== 3 || !dir.every(Number.isFinite) ||
                !Number.isFinite(radiusM) || radiusM < 0) throw new Error('Invalid lake survey area');
            if (!table.ensureArea(dir, radiusM)) throw new Error('Lake table is not ready');
        },
        lakeRecordKeys() {
            return [...table.index].filter(([, entry]) => entry.complete)
                .map(([key, entry]) => [entry.rec, key]);
        },
        lakeSurveyStats() { return { ...table.stats, capacity: table.capacity }; },
        createRiverPlanner(options = {}) {
            return new LakeCellRivers({ device, gen, table, options });
        },
        lakes() { return table.readLakes(); },
        async surveyTectonics(directions) {
            tectonics ??= build(false, tectonicSource);
            return sample(await tectonics, directions, 4, false);
        },
        async read(directions) {
            const a = await sample(reference, directions, 12);
            const b = await sample(unfiltered, directions, 1);
            const out = new Float32Array(b.length * 13);
            for (let i = 0; i < b.length; i++) {
                out[i * 13] = b[i];
                out.set(a.subarray(i * 12, i * 12 + 12), i * 13 + 1);
            }
            return out;
        },
    };
}
