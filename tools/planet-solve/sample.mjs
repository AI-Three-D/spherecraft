// Sample the game's planet on the cube-sphere grid used by waterGraph.js:
// height (mean of S x S sub-samples per cell, metres), temperature (deg C) and
// humidity (0..1) at the cell centre, from the production terrain shader.
//
//   node tools/planet-solve/sample.mjs N OUT_DIR [S=4]
//
// Needs `python3 server.py` on port 8000 and Chrome. Writes
// OUT_DIR/planet-N.f32 (6*N*N x [h, tempC, humidity, 0]) and planet-N.json.
import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const N = Number(process.argv[2] ?? 206);
const out = process.argv[3] ?? '.';
const S = Number(process.argv[4] ?? 4);
mkdirSync(out, { recursive: true });

const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis'],
    protocolTimeout: 1800000,
});
const page = await browser.newPage();
page.on('console', m => { if (m.type() === 'error') console.error('[page]', m.text()); });
await page.goto('http://127.0.0.1:8000/neural_terrain_lab/probe.html');
const t0 = Date.now();
const meta = await page.evaluate(async (N, S) => {
    const { createLabDevice, upload, compile } = await import('/neural_terrain_lab/gpu.js');
    const { WebGPUTerrainGenerator } = await import('/core/world/webgpuTerrainGenerator.js');
    const { createAdvancedTerrainComputeShader } = await import('/core/world/shaders/webgpu/advancedTerrainCompute.wgsl.js');
    const { PlanetConfig } = await import('/templates/configs/planetConfig.js');
    const { WorldConfigLoader } = await import('/wizard_game/WorldConfigLoader.js');
    const { TERRAIN_THEME } = await import('/wizard_game/TerrainTheme.js');
    const { createTerrainThemeForPlanet } = await import('/wizard_game/TerrainThemeFactory.js');
    const { device } = await createLabDevice();
    const world = new WorldConfigLoader('/wizard_game/world');
    const { engineConfig: engine, gameDataConfig: game } = await world.load();
    const active = game.planets.find(p => p.enabled);
    active.terrain.baseGenerator = 'lakeLand';
    const planet = new PlanetConfig({ ...game.buildPlanetOptions({ surfaceChunkSize: engine.chunkSizeMeters }, active.id), engineConfig: engine });
    const gen = new WebGPUTerrainGenerator(device, engine.seed, engine.chunkSizeMeters, engine.macroConfig, engine.splatConfig, {}, {
        planetConfig: planet, terrainTheme: createTerrainThemeForPlanet(TERRAIN_THEME, planet),
    });
    gen._terrainUniformScratch = new ArrayBuffer(1024);
    // The top solve finds its own lakes and rivers: no authored basins, seeds or carve.
    gen._applyTerrainFeatures({ lakeBasins: false, erosionSeeds: false, riverCarve: false }, gen.terrainFeatures);
    gen._fillTerrainUniformScratch(0, 0, 1, 1, 0);
    const uniform = upload(device, new Uint8Array(gen._terrainUniformScratch), GPUBufferUsage.UNIFORM);
    const options = gen._getAdvancedTerrainShaderOptions({ includeMain: false, waterCarve: false, regionalTerrain: false, lakeTable: null });
    const base = createAdvancedTerrainComputeShader({ ...options, proceduralErosion: false });
    const landscape = base.includes('fn biomeClimateAt');
    const climate = landscape
        ? 'let c = biomeClimateAt(dirC, hc, uniforms.seed); let tempC = c.x * 70.0 - 30.0; let hum = c.y;'
        : 'let c = getClimate(dirC.x, dirC.z, dirC, hc, uniforms.seed); let tempC = c.temperature * 70.0 - 30.0; let hum = c.precipitation;';
    const entry = /* wgsl */`
@group(0) @binding(5) var<storage, read> psParams: array<u32>;
@group(0) @binding(6) var<storage, read_write> psOut: array<vec4f>;
@compute @workgroup_size(64)
fn planetSample(@builtin(global_invocation_id) id: vec3u) {
    let n = psParams[0]; let face = psParams[1]; let row0 = psParams[2]; let rows = psParams[3]; let s = psParams[4];
    if (id.x >= n * rows) { return; }
    let i = id.x % n; let j = row0 + id.x / n;
    var hSum = 0.0;
    for (var a = 0u; a < s * s; a++) {
        let o = (vec2f(f32(a % s), f32(a / s)) + 0.5) / f32(s);
        let uv = (vec2f(f32(i), f32(j)) + o) / f32(n);
        let d = getSpherePoint(i32(face), uv.x, uv.y);
        hSum += calculateTerrainHeight(d.x, d.z, uniforms.seed, d);
    }
    let uvC = (vec2f(f32(i), f32(j)) + 0.5) / f32(n);
    let dirC = getSpherePoint(i32(face), uvC.x, uvC.y);
    let hc = calculateTerrainHeight(dirC.x, dirC.z, uniforms.seed, dirC);
    ${climate}
    psOut[id.x] = vec4f(hSum / f32(s * s) * maxTerrainHeightM(), tempC, hum, hc * maxTerrainHeightM());
}`;
    const pipeline = await compile(device, base + entry, 'planetSample', 'Planet sample');
    const rowsPer = Math.max(1, Math.floor(262144 / N));
    const all = new Float32Array(6 * N * N * 4);
    for (let face = 0; face < 6; face++) {
        for (let row0 = 0; row0 < N; row0 += rowsPer) {
            const rows = Math.min(rowsPer, N - row0);
            const count = rows * N;
            const params = upload(device, new Uint32Array([N, face, row0, rows, S, 0, 0, 0]), GPUBufferUsage.STORAGE);
            const output = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const read = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: uniform } },
                { binding: 5, resource: { buffer: params } },
                { binding: 6, resource: { buffer: output } }] });
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(count / 64)); pass.end();
            enc.copyBufferToBuffer(output, 0, read, 0, count * 16);
            device.queue.submit([enc.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            all.set(new Float32Array(read.getMappedRange()), (face * N * N + row0 * N) * 4);
            read.unmap(); for (const b of [params, output, read]) b.destroy();
        }
    }
    window.__planet = all;
    return { radius: planet.radius, seaLevel: planet.terrainGeneration.water.oceanLevel * planet.heightScale, landscape, seed: engine.seed };
}, N, S);
// Pull the array out in chunks (base64) to stay under the protocol limit.
const total = 6 * N * N * 4 * 4;
const chunks = [];
for (let off = 0; off < total; off += 32 << 20) {
    const b64 = await page.evaluate((off, len) => {
        const by = new Uint8Array(window.__planet.buffer, off, Math.min(len, window.__planet.byteLength - off));
        let s = ''; for (let i = 0; i < by.length; i += 8192) s += String.fromCharCode(...by.subarray(i, i + 8192));
        return btoa(s);
    }, off, 32 << 20);
    chunks.push(Buffer.from(b64, 'base64'));
}
writeFileSync(`${out}/planet-${N}.f32`, Buffer.concat(chunks));
writeFileSync(`${out}/planet-${N}.json`, JSON.stringify({ N, S, ...meta, layout: '[h mean, tempC, humidity, h centre]', seconds: (Date.now() - t0) / 1000 }, null, 2));
console.log(JSON.stringify({ N, ...meta, seconds: (Date.now() - t0) / 1000 }));
await browser.close();
