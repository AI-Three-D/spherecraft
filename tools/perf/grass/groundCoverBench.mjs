/* global process */
// The ground cover (GROUND_COVER_FINDINGS.md) priced part by part, in each ecosystem of ecology.json at the first place
// the biome tour finds (wizard_game/ui/BiomeTour.js, the mock forest on). Whole GPU frames with the arms interleaved in
// one session, on the method of grassBench.mjs: a steady load right before each frame (the GPU lowers its clock between
// short frames), a frame counted from where the load ends to its last pass.
// node tools/perf/grass/groundCoverBench.mjs OUT_DIR [--detail high|medium] [--rounds 3] [--biomes boreal,marsh] [--arms bare,floor] [--views standing] [--no-shots]
//
// Arms (the terrain's grass look is on in all of them; it is the grass's, priced by grassBench.mjs):
//   bare     no stand's floor in the terrain (TerrainPass options.floor), no blades, no props
//   code     the terrain's floor terms compiled in, but no stand with a floor of its own (their overhead alone)
//   floor    the terrain's floor terms (surfaces by stand, floor plants' colour far)
//   patches  those with the floor's layers in patches (TerrainPass options.floorPatches)
//   blades   that, and the blades: grass and the floor plants (with their scatter)
//   full     that, and the props (their scatter and draw)
//   split    full with the grass's compute steps in passes of their own (GrassPass.splitPasses), for their times
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const out = process.argv[2];
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
if (!out || out.startsWith('--')) throw new Error('Usage: groundCoverBench.mjs OUT_DIR [--detail high|medium] [--rounds 3] [--biomes a,b] [--no-shots]');
await mkdir(out, { recursive: true });
const root = fileURLToPath(new URL('../../../', import.meta.url));
const PORT = Number(process.env.PORT ?? 8239);
const quality = arg('detail', 'high'), rounds = Number(arg('rounds', 3)), shots = !process.argv.includes('--no-shots');
const wantedBiomes = arg('biomes', null)?.split(',');
const wantedArms = arg('arms', null)?.split(','), wantedViews = arg('views', null)?.split(',');

const ARMS = {
    bare: { floor: false, blades: false, props: false, split: false },
    code: { floor: 'empty', blades: false, props: false, split: false },
    floor: { floor: true, blades: false, props: false, split: false },
    patches: { floor: true, patches: true, blades: false, props: false, split: false },
    blades: { floor: true, blades: true, props: false, split: false },
    full: { floor: true, blades: true, props: true, split: false },
    split: { floor: true, blades: true, props: true, split: true },
};
// [name, eye height (m), pitch, bearing]
const VIEWS = [['standing', 1.7, -8, 90], ['follow camera', 6, -30, 90]].filter(v => !wantedViews || wantedViews.some(w => v[0].includes(w)));
if (wantedArms) for (const n of Object.keys(ARMS)) if (!wantedArms.includes(n)) delete ARMS[n];

const server = spawn('python3', [path.join(root, 'tools/perf/lakeRecovery/noCacheServer.py'), String(PORT), root], { stdio: 'ignore' });
let browser;
try {
    await new Promise(r => setTimeout(r, 700));
    browser = await puppeteer.launch({
        executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 1800000,
        args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-features=BatterySaverModeOn'],
    });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e).slice(0, 800)));
    page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource:')) errors.push(m.text().slice(0, 800)); });
    await page.setViewport({ width: 1728, height: 900, deviceScaleFactor: 1 });
    for (const file of ['../lakeRecovery/pageInstrument.js', '../terrainDetail/gpuTimer.js']) await page.evaluateOnNewDocument(await readFile(new URL(file, import.meta.url), 'utf8'));
    await page.goto(`http://127.0.0.1:${PORT}/wizard_game/standalone.html`, { waitUntil: 'domcontentloaded', timeout: 180000 });
    await page.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete, { timeout: 240000, polling: 250 });
    const info = await page.evaluate(async (q) => {
        const R = window.R = await import('/tools/perf/grass/grassRig.js');
        await R.boot();
        window.windMps = 6;
        const g = window.gameEngine, r = g.renderer, device = r.backend.device, T = window.__gpuTimer;
        Object.assign(r.volumetricClouds.settings, { windSpeedKmS: 0, weatherEvolveKmS: 0, boilKmS: 0 });
        const ratio = q === 'high' ? 1.5 : 1;
        Object.assign(g.adaptiveQuality.rendering.adaptive, { stationaryPixelRatio: ratio, motionPixelRatio: ratio, fastMotionPixelRatio: ratio });
        r.volumetricClouds.settings.cloudDetail = q;
        r.volumetricClouds.resetHistory?.();
        const qtr = r.quadtreeTerrainRenderer;
        const { BiomeTour } = await import('/wizard_game/ui/BiomeTour.js');
        window.__tour = new BiomeTour(g, t => { window.__tourStatus = t; });
        const t0 = performance.now();
        while (!window.__tour.field?.ready && performance.now() - t0 < 60000) await R.wait(500);
        await R.wait(6000);
        window.__setArm = async (a) => {
            const pass = qtr.pass, grass = qtr.grass;
            pass.options.floor = a.floor;
            pass.options.floorPatches = a.patches === true;
            await pass.prepare();
            grass.enabled = a.blades;
            grass.drawBlades = a.blades;
            if (grass.props) grass.props.enabled = a.props;
            grass.splitPasses = a.split;
        };
        const heat = device.createComputePipeline({ layout: 'auto', compute: { entryPoint: 'main', module: device.createShaderModule({ code: `
            @group(0) @binding(0) var<storage, read_write> b: array<f32>;
            @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                var x = f32(id.x) * 0.001; for (var i = 0; i < 700; i++) { x = sin(x) * 1.01 + 0.3; } b[id.x % 65536u] = x; }` }) } });
        const heatBuffer = device.createBuffer({ size: 65536 * 4, usage: GPUBufferUsage.STORAGE });
        const heatGroup = device.createBindGroup({ layout: heat.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: heatBuffer } }] });
        let heatRuns = 2;
        const load = () => {
            const e = device.createCommandEncoder(), p = e.beginComputePass({ label: 'load' });
            p.setPipeline(heat);
            p.setBindGroup(0, heatGroup);
            for (let i = 0; i < heatRuns; i++) p.dispatchWorkgroups(1024);
            p.end();
            device.queue.submit([e.finish()]);
        };
        const core = r.rendererCore, render = core.render;
        core.render = function (frame) {
            T.passLabel = 'scene';
            try { return render.call(this, frame); } finally { T.passLabel = undefined; }
        };
        window.__measure = async (frames, warm) => {
            const go = g.render, spans = [], labels = {};
            g.render = async () => {};
            const ms = x => x / 1e6;
            try {
                while (g._renderInFlight) await new Promise(res => setTimeout(res, 3));
                for (let i = 0; i < warm + frames; i++) {
                    T.passes = [];
                    T.enabled = true;
                    load();
                    await go.call(g, 1 / 60);
                    await device.queue.onSubmittedWorkDone();
                    T.enabled = false;
                    await T.drain();
                    const own = T.passes.filter(x => x.label === 'load'), rest = T.passes.filter(x => x.label !== 'load');
                    const end = Math.max(...own.map(x => x.end));
                    const length = ms(end - Math.min(...own.map(x => x.begin)));
                    if (i < 6) { heatRuns = Math.max(1, Math.min(400, Math.round(heatRuns * 9 / Math.max(length, 0.2)))); }
                    if (i < warm) continue;
                    spans.push(ms(Math.max(...rest.map(x => x.end)) - Math.max(end, Math.min(...rest.map(x => x.begin)))));
                    for (const p of rest) if (p.label?.startsWith('Grass') || p.label?.startsWith('Ground') || p.label?.startsWith('Ecology')) (labels[p.label] ??= []).push(ms(p.end - p.begin));
                }
            } finally { T.enabled = false; g.render = go; }
            return { spans, labels };
        };
        return { timestamps: T.supported, grass: !!qtr.grass, props: !!qtr.grass?.props, canvas: [g.canvas.width, g.canvas.height], biomes: window.__tour.biomes.map(b => b.id), gpu: r.backend.adapter?.info ? { ...r.backend.adapter.info } : null };
    }, quality);
    console.log(JSON.stringify(info));
    if (!info.timestamps || !info.grass) throw new Error('needs timestamps and the grass pass');
    const report = { info, quality, chrome: await browser.version(), arms: ARMS, cases: [], errors };
    const save = () => writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
    const med = a => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
    const pct = (a, p) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * p))]; };
    for (const biome of info.biomes.filter(b => !wantedBiomes || wantedBiomes.includes(b))) {
        const status = await page.evaluate(async (id) => {
            const tour = window.__tour;
            await window.__setArm({ floor: true, blades: true, props: true, split: false });
            await tour.choose(tour.biomes.findIndex(b => b.id === id));
            window.__dir = tour._cameraDir();
            return window.__tourStatus;
        }, biome);
        console.log(`${biome}: ${status}`);
        for (const [name, eye, pitch, bearing] of VIEWS) {
            const counts = await page.evaluate(async (view) => {
                const R = window.R;
                window.__view = view;
                await window.__setArm({ floor: true, blades: true, props: true, split: false });
                await R.eyeAt(window.__dir, view);
                await R.settle(60000);
                await R.wait(500);
                return window.gameEngine.renderer.quadtreeTerrainRenderer.grass.counts();
            }, { eye, pitch, bearing });
            const record = { biome, view: name, counts, arms: {} };
            report.cases.push(record);
            const names = Object.keys(ARMS);
            for (const n of names) record.arms[n] = { spans: [], labels: {} };
            for (let round = 0; round < rounds; round++) {
                for (const n of round % 2 ? [...names].reverse() : names) {
                    await page.evaluate(async a => { await window.__setArm(a); await window.R.eyeAt(window.__dir, window.__view); await new Promise(r => setTimeout(r, 450)); }, ARMS[n]);
                    if (shots && round === 0 && (n === 'bare' || n === 'full')) await page.screenshot({ path: path.join(out, `${quality}-${biome}-${name.replaceAll(/[ ,]+/g, '_')}-${n}.png`) });
                    const t = await page.evaluate(() => window.__measure(24, 12));
                    const a = record.arms[n];
                    a.spans.push(...t.spans);
                    for (const [k, v] of Object.entries(t.labels)) (a.labels[k] ??= []).push(...v);
                }
            }
            const line = names.filter(n => n !== 'split').map(n => `${n} ${med(record.arms[n].spans)?.toFixed(2)} (p90 ${pct(record.arms[n].spans, 0.9)?.toFixed(2)})`).join(' | ');
            const steps = Object.entries(record.arms.split?.labels ?? {}).map(([k, v]) => `${k.replace('Grass ', '')} ${med(v).toFixed(2)}`).join(', ');
            const props = counts.props ? Object.values(counts.props).reduce((n, l) => n + l.reduce((x, y) => x + y, 0), 0) : 0;
            console.log(`  ${name}: ${line} | steps: ${steps} | blades ${counts.drawn.join('/')} kept ${counts.kept} props ${props}`);
            await save();
        }
    }
    report.gpuErrors = await page.evaluate(() => window.__lr?.gpuErrors ?? []);
    await save();
    if (errors.length) console.log('page errors:', errors.slice(0, 5));
} finally {
    await browser?.close();
    server.kill();
}
