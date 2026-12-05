import { WebGPUTerrainGenerator } from '../core/world/webgpuTerrainGenerator.js';
import { createAdvancedTerrainComputeShader } from '../core/world/shaders/webgpu/advancedTerrainCompute.wgsl.js';
import { PlanetConfig } from '../templates/configs/planetConfig.js';
import { WorldConfigLoader } from '../wizard_game/WorldConfigLoader.js';
import { TERRAIN_THEME } from '../wizard_game/TerrainTheme.js';
import { createTerrainThemeForPlanet } from '../wizard_game/TerrainThemeFactory.js';

export async function createLabDevice() {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('Open the lab in a browser with WebGPU support.');
    const device = await adapter.requestDevice({
        requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
    });
    return { device, adapter: adapter.info.description || [adapter.info.vendor, adapter.info.architecture].join(' ') };
}

export function patchDirections({ lat, lon, size, spacing, originSouthEastM = [0, 0] }, radius) {
    const radians = Math.PI / 180;
    const a = lat * radians, b = lon * radians;
    const center = [Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)];
    const east = [-Math.sin(b), 0, Math.cos(b)];
    const north = [-Math.sin(a) * Math.cos(b), Math.cos(a), -Math.sin(a) * Math.sin(b)];
    const directions = new Float32Array(size * size * 4);
    const half = (size - 1) * 0.5;
    const [south, offsetEast] = originSouthEastM;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = ((x - half) * spacing + offsetEast) / radius;
            const v = ((half - y) * spacing - south) / radius;
            const inv = 1 / Math.hypot(1, u, v), j = (y * size + x) * 4;
            for (let k = 0; k < 3; k++) directions[j + k] = (center[k] + east[k] * u + north[k] * v) * inv;
        }
    }
    return directions;
}

export function upload(device, data, usage) {
    const buffer = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
    new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    buffer.unmap();
    return buffer;
}

export async function compile(device, code, entryPoint, label) {
    const module = device.createShaderModule({ label, code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(message => message.type === 'error');
    if (errors.length) throw new Error(errors.map(e => `${label}:${e.lineNum} ${e.message}`).join('\n'));
    return device.createComputePipelineAsync({ label, layout: 'auto', compute: { module, entryPoint } });
}

// Warm the pipeline, then measure repeated dispatches when timestamps are available.
export async function runGrid(device, pipeline, inputs, count, repeats = 1, stride = 1,
    workgroups = [Math.ceil(count / 64)]) {
    const output = device.createBuffer({ size: count * stride * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: output.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const timed = repeats > 1 && device.features.has('timestamp-query');
    const query = timed ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null;
    const stamp = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
    const timeRead = timed ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null;
    try {
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [...inputs, { binding: 6, resource: { buffer: output } }],
        });
        const dispatch = pass => {
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(...workgroups);
        };
        const encoder = device.createCommandEncoder();
        if (timed) {
            const warm = encoder.beginComputePass();
            dispatch(warm);
            warm.end();
            const pass = encoder.beginComputePass({
                timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
            });
            for (let i = 0; i < repeats; i++) dispatch(pass);
            pass.end();
            encoder.resolveQuerySet(query, 0, 2, stamp, 0);
            encoder.copyBufferToBuffer(stamp, 0, timeRead, 0, 16);
        } else {
            const pass = encoder.beginComputePass();
            dispatch(pass);
            pass.end();
        }
        encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
        device.queue.submit([encoder.finish()]);
        await Promise.all([readback.mapAsync(GPUMapMode.READ), timeRead?.mapAsync(GPUMapMode.READ)]);
        const heights = new Float32Array(readback.getMappedRange().slice(0));
        const stamps = timeRead && new BigUint64Array(timeRead.getMappedRange());
        return { heights, gpuMs: stamps ? Number(stamps[1] - stamps[0]) / repeats / 1e6 : null };
    } finally {
        for (const resource of [output, readback, query, stamp, timeRead]) resource?.destroy();
    }
}

const heightEntry = /* wgsl */ `
@group(0) @binding(5) var<storage, read> labDirections: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> labHeight: array<f32>;
@compute @workgroup_size(64)
fn labSample(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= arrayLength(&labHeight)) { return; }
    labHeight[id.x] = calculateTerrainHeight(0.0, 0.0, uniforms.seed, labDirections[id.x].xyz)
        * maxTerrainHeightM();
}
`;

export async function createPlanetSampler(device) {
    const world = new WorldConfigLoader(new URL('../wizard_game/world', import.meta.url).href);
    const { engineConfig: engine, gameDataConfig: game } = await world.load();
    const active = game.planets.find(planet => planet.enabled);
    // Match the standalone game's default analytic height path.
    active.terrain.baseGenerator = 'lakeLand';
    const planet = new PlanetConfig({
        ...game.buildPlanetOptions({ surfaceChunkSize: engine.chunkSizeMeters }, active.id),
        engineConfig: engine,
    });
    const gen = new WebGPUTerrainGenerator(device, engine.seed, engine.chunkSizeMeters,
        engine.macroConfig, engine.splatConfig, {}, {
            planetConfig: planet, terrainTheme: createTerrainThemeForPlanet(TERRAIN_THEME, planet),
        });
    gen._terrainUniformScratch = new ArrayBuffer(1024);
    // Let the teacher's drainage determine the rivers and basins in every comparison.
    gen._applyTerrainFeatures({ lakeBasins: false, erosionSeeds: false, riverCarve: false }, gen.terrainFeatures);
    gen._fillTerrainUniformScratch(0, 0, 1, 1, 0);
    const uniform = upload(device, new Uint8Array(gen._terrainUniformScratch), GPUBufferUsage.UNIFORM);
    const options = gen._getAdvancedTerrainShaderOptions({
        includeMain: false, waterCarve: false, regionalTerrain: false, lakeTable: null,
    });
    const build = proceduralErosion => compile(device,
        createAdvancedTerrainComputeShader({ ...options, proceduralErosion }) + heightEntry,
        'labSample', proceduralErosion ? 'RuneVision height' : 'Proto-planet height');
    const [proto, current] = await Promise.all([build(false), build(true)]);
    return {
        radius: planet.radius,
        seaLevel: planet.terrainGeneration.water.oceanLevel * planet.heightScale,
        async sample(directions, { baseline = false, repeats = 1 } = {}) {
            const input = upload(device, directions, GPUBufferUsage.STORAGE);
            try {
                return await runGrid(device, baseline ? current : proto, [
                    { binding: 0, resource: { buffer: uniform } }, { binding: 5, resource: { buffer: input } },
                ], directions.length / 4, repeats);
            } finally {
                input.destroy();
            }
        },
    };
}
