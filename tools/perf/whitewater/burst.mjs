// Water in motion at one camera pose of the game: a burst of frames on a fixed clock, still or moving.
//   node tools/perf/whitewater/burst.mjs OUT px,py,pz lx,ly,lz [query]
// The pose is as the HUD prints it (Position / Look at). The page's clock and requestAnimationFrame are taken over
// (as flicker.mjs), so every frame is one exact step of STEP_MS and runs alone on the GPU.
// Writes OUT.json and, per frame, OUT-fNN.png; OUT-blink.png (where pixels blink) and OUT-who.png (water debug view 6:
// magenta the near simulation, green the field mesh, red the terrain pass) next to it.
// Env:
//   SIMREAD=1 the near simulation read back each frame: how its drawn vertices jump (wwProbe.js wwVertexJumps)
//   FRAMES (40) frames recorded, after WARM (45) frames unrecorded; STEP_MS (33.33: the game's 30 FPS)
//   MOVE m/s along the look direction, level with the planet (0: still); TURN deg/s about the vertical
//   EVAL js run in the page once the camera is placed; WAIT_MS (12000) settle after the field and carve are idle
//   GPU=1 per-pass GPU times (tools/perf/terrainDetail/gpuTimer.js), per frame; KEEP (all) frames written as PNG
// Blink: a pixel whose brightness jumps by more than BLINK (20 of 255) one frame and back the next (the second
// difference against the first): flicker. Smooth motion, a moving pattern, does not count, nor does a pixel that
// changes once. With MOVE the image moves under the pixels; read the moving bursts by eye (the frames), the blinks
// from still ones.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { readPng, writePng } from '../riverMetrics/png.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const [out, posArg, lookArg, query = 'planetCut=4&labNoClouds=1&oracle=t18kcu8r'] = process.argv.slice(2);
const pos = posArg.split(',').map(Number), look = lookArg.split(',').map(Number);
const env = (k, d) => process.env[k] === undefined ? d : Number(process.env[k]);
const FRAMES = env('FRAMES', 40), WARM = env('WARM', 45), STEP = env('STEP_MS', 33.33), MOVE = env('MOVE', 0), TURN = env('TURN', 0);
const BLINK = env('BLINK', 20), KEEP = env('KEEP', FRAMES), GPU = !!env('GPU', 0), SIMREAD = !!env('SIMREAD', 0);
fs.mkdirSync(path.dirname(out), { recursive: true });

const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--enable-gpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
});
const errors = [];
try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error' || process.env.CONSOLE_ALL || /river field|Water\]/.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
    if (GPU) await page.evaluateOnNewDocument(fs.readFileSync(path.join(root, 'tools/perf/terrainDetail/gpuTimer.js'), 'utf8'));
    await page.setViewport({ width: env('W', 1320), height: env('H', 820), deviceScaleFactor: 1 });
    await page.goto(new URL('/planet/index.html?detail=high&' + query, process.env.LAB_URL ?? 'http://127.0.0.1:8000').href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer && window.qtDiag?.regional?.camera?.(), { timeout: 240000 });
    await page.waitForFunction(() => window.gameEngine.getLoadingStatus()?.complete, { timeout: 240000 });
    await page.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui { display: none !important; } body > *:not(#gameCanvas) { visibility: hidden !important; }' });
    // The camera at a pose; daylight as pose.mjs (the sun well up over it). __pose(t): the pose t seconds on.
    await page.evaluate((pos, look, move, turn) => {
        const e = window.gameEngine, o = e.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        e.setDayNightFrozen(true);
        const l = Math.hypot(...pos), up = pos.map(x => x / l), v = a => ({ x: o.x + a[0], y: o.y + a[1], z: o.z + a[2] });
        const stars = e.starSystem, body = stars.currentBody;
        stars.paused = true; stars.useGameTimeRotation = false;
        let rotation = body.currentRotation, best = Infinity;
        for (let i = 0; i < 360; i++) {
            body.currentRotation = i * Math.PI / 180;
            const s = body.getStarDirection(stars.primaryStar).direction;
            const err = Math.abs(s.x * up[0] + s.y * up[1] + s.z * up[2] - 0.62);
            if (err < best) { best = err; rotation = body.currentRotation; }
        }
        body.currentRotation = rotation;
        const d = look.map((x, i) => x - pos[i]), dl = Math.hypot(...d), dn = d.map(x => x / dl);
        const flat = dn.map((x, i) => x - up[i] * (dn[0] * up[0] + dn[1] * up[1] + dn[2] * up[2])), fl = Math.hypot(...flat) || 1;
        const fwd = flat.map(x => x / fl), side = [up[1] * fwd[2] - up[2] * fwd[1], up[2] * fwd[0] - up[0] * fwd[2], up[0] * fwd[1] - up[1] * fwd[0]];
        window.__pose = (t) => {
            const p0 = pos.map((x, i) => x + fwd[i] * move * t), r = Math.hypot(...p0), p = p0.map(x => x * l / r), u = p.map(x => x / l);
            const a = turn * t * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
            const dd = dn.map((x, i) => x * ca + side[i] * sa * (dn[0] * fwd[0] + dn[1] * fwd[1] + dn[2] * fwd[2]));
            window.qtDiag.regional.useCamera({ position: v(p), target: v(p.map((x, i) => x + dd[i] * dl)), up: v(u), fov: 60 });
        };
        window.__pose(0);
    }, pos, look, MOVE, TURN);
    if (process.env.EVAL) await page.evaluate(process.env.EVAL);
    await page.waitForFunction(() => { const s = window.gameEngine?.renderer?.getInitialLoadStatus(); return s?.visibleTiles > 0 && s?.residentVisibleRatio >= .98 && s?.exactVisibleRatio >= .98; }, { timeout: 90000 }).catch(() => {});
    const fieldIdle = await page.waitForFunction(() => { const f = window.gameEngine.riverFieldService; return f && f.bakedAt && !f.busy && f.isIdle; }, { timeout: 120000 }).then(() => true, () => false);
    const carved = await page.waitForFunction(() => {
        const r = window.gameEngine.waterCarveStatus?.()?.regeneration, now = performance.now(), g = (window.__carveWait ??= { t0: now, quiet: null });
        if (!r || r.pending > 0) { g.quiet = null; return false; }
        g.quiet ??= now;
        return now - g.quiet > 5000 && now - g.t0 > 8000;
    }, { timeout: 240000, polling: 200 }).then(() => true, () => false);
    await new Promise(r => setTimeout(r, env('WAIT_MS', 12000)));
    // The clock: from here frames are exact steps, each alone on the GPU.
    await page.evaluate(async () => {
        const real = performance.now.bind(performance);
        let virt = real(), pending = null;
        performance.now = () => virt;
        window.requestAnimationFrame = (cb) => { pending = cb; return 1; };
        window.cancelAnimationFrame = () => { pending = null; };
        while (!pending) await new Promise(r => setTimeout(r, 5));
        const g = window.gameEngine, queue = g.renderer.backend.device.queue;
        window.__ff = { t: 0, step: async (ms) => {
            virt += ms; window.__ff.t += ms / 1000;
            window.__pose?.(window.__ff.t);
            const cb = pending; pending = null;
            const t0 = real(); cb(virt); const cpu = real() - t0;
            while (!pending || g._renderInFlight) await new Promise(r => setTimeout(r, 1));
            await queue.onSubmittedWorkDone();
            return { cpu, total: real() - t0 };
        } };
    });
    const frameStats = [], gpuFrames = [], ims = [];
    const step = async () => {
        if (GPU) await page.evaluate(() => { window.__gpuTimer.passes.length = 0; window.__gpuTimer.enabled = true; });
        const r = await page.evaluate(ms => window.__ff.step(ms), STEP);
        if (GPU) {
            const passes = await page.evaluate(async () => { const G = window.__gpuTimer; G.enabled = false; await G.drain(); return G.passes.splice(0); });
            const span = passes.length ? (Math.max(...passes.map(p => p.end)) - Math.min(...passes.map(p => p.begin))) / 1e6 : 0;
            const by = {};
            for (const p of passes) by[p.label] = (by[p.label] ?? 0) + (p.end - p.begin) / 1e6;
            gpuFrames.push({ span, by });
        }
        frameStats.push(r);
    };
    for (let i = 0; i < WARM; i++) await step();
    frameStats.length = 0; gpuFrames.length = 0;
    // AB_ON / AB_OFF (js): a same-session A/B of what they switch, batches of 10 frames each way, AB_ROUNDS times, with
    // GPU=1 (e.g. the near simulation's surface drawn or not: whitewater.debugOff), before the recorded burst.
    let ab = null;
    if (process.env.AB_ON && process.env.AB_OFF && GPU) {
        const spans = { on: [], off: [] };
        for (let r = 0; r < env('AB_ROUNDS', 6); r++) for (const arm of ['on', 'off']) {
            await page.evaluate(arm === 'on' ? process.env.AB_ON : process.env.AB_OFF);
            for (let i = 0; i < 3; i++) await step();
            gpuFrames.length = 0;
            for (let i = 0; i < 10; i++) await step();
            spans[arm].push(...gpuFrames.map(f => f.span));
        }
        await page.evaluate(process.env.AB_ON);
        const med = a => { const s = [...a].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(3); };
        ab = { onP50: med(spans.on), offP50: med(spans.off), diff: +(med(spans.on) - med(spans.off)).toFixed(3), n: spans.on.length };
        frameStats.length = 0; gpuFrames.length = 0;
    }
    const sim = [], jumps = [];
    if (SIMREAD) await page.evaluate(async () => (await import('/tools/perf/whitewater/wwProbe.js')).wwVertexJumps());
    for (let t = 0; t < FRAMES; t++) {
        await step();
        const buf = await (await page.$('#gameCanvas')).screenshot({ type: 'png' });
        ims.push(readPng(Buffer.from(buf)));
        if (t < KEEP) fs.writeFileSync(`${out}-f${String(t).padStart(2, '0')}.png`, buf);
        sim.push(await page.evaluate(() => window.gameEngine.whitewater?.summary?.() ?? null));
        if (SIMREAD) jumps.push(await page.evaluate(async () => (await import('/tools/perf/whitewater/wwProbe.js')).wwVertexJumps()));
    }
    // Who draws: one more frame in water debug view 6.
    await page.evaluate(() => { window.gameEngine.waterGpuData.debugMode = 6; });
    await step();
    fs.writeFileSync(`${out}-who.png`, await (await page.$('#gameCanvas')).screenshot({ type: 'png' }));
    await page.evaluate(() => { window.gameEngine.waterGpuData.debugMode = 0; });
    const state = await page.evaluate(() => {
        const f = window.gameEngine.riverFieldService, w = window.gameEngine.whitewater;
        return { field: f && { stage: f.stage ?? null, baked: f.rivers?.size, stats: f.stats ?? null, error: String(f.lastError ?? '') },
            whitewater: w ? { ...w.summary(), config: { stepM: w.config.stepM, drawM: w.config.drawM }, camH: w._camH } : null };
    });
    // Blinks per pixel (second difference against the first: up one frame, down the next, both over BLINK).
    const { w, h } = ims[0], n = w * h, L = ims.map(im => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = 0.2126 * im.px[i * 3] + 0.7152 * im.px[i * 3 + 1] + 0.0722 * im.px[i * 3 + 2]; return a; });
    const blinks = new Uint16Array(n);
    let events = 0;
    for (let t = 1; t < L.length - 1; t++) for (let i = 0; i < n; i++) {
        const d1 = L[t][i] - L[t - 1][i], d2 = L[t + 1][i] - L[t][i];
        if (Math.abs(d1) > BLINK && Math.abs(d2) > BLINK && Math.sign(d1) !== Math.sign(d2)) { blinks[i]++; events++; }
    }
    // Water pixels: those view 6 colours (any channel at the owner level), to rate blinks over water.
    const who = readPng(fs.readFileSync(`${out}-who.png`));
    let water = 0, waterBlinks = 0, simPx = 0, fieldPx = 0, terrPx = 0;
    const heat = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
        const r = who.px[i * 3], g = who.px[i * 3 + 1], b = who.px[i * 3 + 2], wet = r > 200 || g > 200 || b > 200;
        if (wet) { water++; waterBlinks += blinks[i]; if (r > 200 && b > 200) simPx++; else if (g > 200) fieldPx++; else if (r > 200) terrPx++; }
        const k = Math.min(255, blinks[i] * 40), base = ims[0].px;
        heat[i * 3] = Math.max(k, base[i * 3] * 0.35); heat[i * 3 + 1] = base[i * 3 + 1] * 0.35; heat[i * 3 + 2] = wet ? Math.max(60, base[i * 3 + 2] * 0.35) : base[i * 3 + 2] * 0.35;
    }
    fs.writeFileSync(`${out}-blink.png`, writePng(w, h, heat));
    // The waterline band: pixels within SHORE_PX of the boundary between water and the rest in view 6. Oscillation
    // there at lags 1-3 frames (up by more than BLINK over k frames and back over the next k): the waterline's flicker.
    const R = env('SHORE_PX', 10), wetM = new Uint8Array(n);
    for (let i = 0; i < n; i++) wetM[i] = who.px[i * 3] > 200 || who.px[i * 3 + 1] > 200 || who.px[i * 3 + 2] > 200 ? 1 : 0;
    const edge = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x; if (wetM[i] !== wetM[i + 1] || wetM[i] !== wetM[i + w]) edge[i] = 1; }
    const band = new Uint8Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (edge[y * w + x]) for (let v = -R; v <= R; v++) for (let u = -R; u <= R; u++) { const yy = y + v, xx = x + u; if (yy >= 0 && yy < h && xx >= 0 && xx < w) band[yy * w + xx] = 1; }
    let bandPx = 0; for (let i = 0; i < n; i++) bandPx += band[i];
    const shoreOsc = {};
    for (const k of [1, 2, 3]) {
        let ev = 0, slots = 0;
        for (let t = k; t + k < L.length; t++) { slots++; for (let i = 0; i < n; i++) if (band[i]) { const d1 = L[t][i] - L[t - k][i], d2 = L[t + k][i] - L[t][i]; if (Math.abs(d1) > BLINK && Math.abs(d2) > BLINK && Math.sign(d1) !== Math.sign(d2)) ev++; } }
        shoreOsc['lag' + k] = +(100 * ev / Math.max(1, bandPx * slots)).toFixed(4);
    }
    const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2); };
    const res = {
        out, pos, look, query, move: MOVE, turn: TURN, stepMs: STEP, frames: FRAMES, fieldIdle, carved, ...state,
        shore: { bandPx, oscPctPerFrame: shoreOsc }, ab,
        blinks: { events, perFrameWaterPct: +(100 * waterBlinks / Math.max(1, water) / (L.length - 2)).toFixed(3), waterPx: water, pxWithBlinks: blinks.reduce((s, x) => s + (x > 0 ? 1 : 0), 0), simPx, fieldPx, terrPx },
        cpuMs: { p50: q(frameStats.map(f => f.cpu), 0.5), p95: q(frameStats.map(f => f.cpu), 0.95), max: q(frameStats.map(f => f.cpu), 1) },
        gpu: GPU ? { spanP50: q(gpuFrames.map(f => f.span), 0.5), spanP95: q(gpuFrames.map(f => f.span), 0.95), byLabel: Object.fromEntries(Object.keys(gpuFrames.at(-1)?.by ?? {}).map(k => [k, q(gpuFrames.map(f => f.by[k] ?? 0), 0.5)])) } : null,
        simActive: sim.map(s => s?.active ?? null),
        // per frame and shore band: cells whose drawn vertex moved > 2/5/10 cm, changed wet/dry or rule (wwProbe.js)
        vertexJumps: SIMREAD ? jumps.reduce((acc, f) => { for (const [k, o] of Object.entries(f.byShore ?? {})) { const a = acc[k] ??= {}; for (const [m, v] of Object.entries(o)) a[m] = (a[m] ?? 0) + v / jumps.length; } return acc; }, {}) : null,
        errors: errors.slice(0, Number(process.env.ERRORS_MAX ?? 20)),
    };
    fs.writeFileSync(`${out}.json`, JSON.stringify(res, null, 1));
    console.log(JSON.stringify({ ...res, simActive: [Math.min(...res.simActive), Math.max(...res.simActive)] }, null, 1).slice(0, 4000));
} finally {
    await Promise.race([browser.close().catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
}
process.exit(0);
