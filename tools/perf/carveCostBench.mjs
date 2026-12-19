// What carved features cost to draw: GPU time of whole frames with the carving and without (CarveSystem.suspended),
// in one session, the arms interleaved; frames timed as tools/perf/terrainDetail/terrainPassBench.mjs times them (a
// steady load before each, so that the clock does not drop; pass timestamps).
//   node tools/perf/carveCostBench.mjs FACE,U,V [EXTRA_QUERY=&outcrops=1] [ROUNDS=4]   env: ORACLE, BACK_M (300), UP_M (60)
/* global process */
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';

const [at, extra = '&outcrops=1', roundsArg = '4'] = process.argv.slice(2);
const [face, u, v] = at.split(',').map(Number);
const dir = Array.from(faceUVToDir(face, u, v));
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-features=BatterySaverModeOn'] });
const p = await b.newPage();
await p.setViewport({ width: 1728, height: 900, deviceScaleFactor: 1 });
for (const file of ['./lakeRecovery/pageInstrument.js', './terrainDetail/gpuTimer.js']) await p.evaluateOnNewDocument(await readFile(new URL(file, import.meta.url), 'utf8'));
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 300)));
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}${extra}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.evaluate(async (dir, up, back) => {
    const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
    const s = await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
    let t = [-dir[1], dir[0], 0]; const tl = Math.hypot(...t) || 1; t = t.map(x => x / tl);
    const cam = (() => { const c = dir.map((x, k) => x - t[k] * back / R), l = Math.hypot(...c); return c.map(x => x / l); })();
    const hs = await s.sampleDirsNatural(new Float32Array([...dir, 0, ...cam, 0])), [g, gc] = hs.heights ?? hs;
    const r = R + Math.max(g, gc) + up;
    ge.setDayNightFrozen(true);
    window.qtDiag.regional.useCamera({ position: { x: o.x + cam[0] * r, y: o.y + cam[1] * r, z: o.z + cam[2] * r },
        target: { x: o.x + dir[0] * (R + g), y: o.y + dir[1] * (R + g), z: o.z + dir[2] * (R + g) }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
    // The frame timer, as terrainPassBench.mjs's.
    const r0 = ge.renderer, device = r0.backend.device, T = window.__gpuTimer;
    const heat = device.createComputePipeline({ layout: 'auto', compute: { entryPoint: 'main', module: device.createShaderModule({ code: `
        @group(0) @binding(0) var<storage, read_write> b: array<f32>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
            var x = f32(id.x) * 0.001; for (var i = 0; i < 700; i++) { x = sin(x) * 1.01 + 0.3; } b[id.x % 65536u] = x; }` }) } });
    const heatBuffer = device.createBuffer({ size: 65536 * 4, usage: GPUBufferUsage.STORAGE });
    const heatGroup = device.createBindGroup({ layout: heat.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: heatBuffer } }] });
    let heatRuns = 2;
    const load = () => { const e = device.createCommandEncoder(), q = e.beginComputePass({ label: 'load' }); q.setPipeline(heat); q.setBindGroup(0, heatGroup); for (let i = 0; i < heatRuns; i++) q.dispatchWorkgroups(1024); q.end(); device.queue.submit([e.finish()]); };
    const core = r0.rendererCore, render = core.render;
    core.render = function (frame) { T.passLabel = 'scene'; try { return render.call(this, frame); } finally { T.passLabel = undefined; } };
    window.__measure = async (frames, warm) => {
        const go = ge.render, spans = [], scenes = [];
        ge.render = async () => {};
        const ms = x => x / 1e6;
        try {
            while (ge._renderInFlight) await new Promise(res => setTimeout(res, 3));
            for (let i = 0; i < warm + frames; i++) {
                T.passes = []; T.enabled = true; load();
                await go.call(ge, 1 / 60);
                await device.queue.onSubmittedWorkDone();
                T.enabled = false; await T.drain();
                const own = T.passes.filter(x => x.label === 'load'), rest = T.passes.filter(x => x.label !== 'load');
                const end = Math.max(...own.map(x => x.end)), length = ms(end - Math.min(...own.map(x => x.begin)));
                if (i < 6) heatRuns = Math.max(1, Math.min(400, Math.round(heatRuns * 9 / Math.max(length, 0.2))));
                if (i < warm) continue;
                spans.push(ms(Math.max(...rest.map(x => x.end)) - Math.max(end, Math.min(...rest.map(x => x.begin)))));
                const scene = rest.filter(x => x.label === 'scene');
                if (scene.length) scenes.push(ms(Math.max(...scene.map(x => x.end)) - Math.min(...scene.map(x => x.begin))));
            }
        } finally { T.enabled = false; ge.render = go; }
        const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
        return { span: median(spans), scene: median(scenes) };
    };
}, dir, Number(process.env.UP_M ?? 60), Number(process.env.BACK_M ?? 300));
// Everything near the view built and drawn first.
await new Promise(r => setTimeout(r, 70000));
const carve = () => p.evaluate(() => { const c = window.gameEngine.renderer.terrainModule.carve; return { ...c.stats }; });
console.log('settled', JSON.stringify(await carve()));
const arms = { with: false, without: true }, result = { with: [], without: [] };
for (let r = 0; r < Number(roundsArg); r++) {
    for (const [name, suspended] of Object.entries(r % 2 ? Object.entries(arms).reverse() : Object.entries(arms))) {
        await p.evaluate(s => { window.gameEngine.renderer.terrainModule.carve.suspended = s; }, suspended);
        await new Promise(res => setTimeout(res, 3000));
        const t = await p.evaluate(() => window.__measure(24, 12));
        result[name].push(t);
        console.log(`round ${r} ${name.padEnd(8)} gpu ${t.span.toFixed(3)} scene ${t.scene?.toFixed(3)}  ${JSON.stringify(await carve())}`);
    }
}
const med = a => [...a].sort((x, y) => x - y)[a.length >> 1];
const w = med(result.with.map(x => x.span)), wo = med(result.without.map(x => x.span));
console.log(`median gpu: with ${w.toFixed(3)} ms, without ${wo.toFixed(3)} ms, difference ${(w - wo).toFixed(3)} ms`);
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
