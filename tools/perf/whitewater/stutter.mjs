// Frame pacing in real time while the camera moves along: node tools/perf/whitewater/stutter.mjs OUT px,py,pz lx,ly,lz [query]
// The pose as the HUD prints it; the camera moves MOVE m/s (default 1.5) along the look direction, level with the
// planet, for SECONDS (30), after the field and the carve are idle. Records every frame's interval (requestAnimationFrame
// timestamps), main-thread long tasks (PerformanceObserver), and per frame the river field service's stage and the tile
// regeneration queue, so a hitch can be put down to what ran in it. LAB_URL picks the server (another checkout's).
// OUT.json: intervals' percentiles, frames over 50 / 100 ms, long tasks, and the hitches with what was busy.
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const [out, posArg, lookArg, query = 'planetCut=4&labNoClouds=1&oracle=t18kcu8r'] = process.argv.slice(2);
const pos = posArg.split(',').map(Number), look = lookArg.split(',').map(Number);
const MOVE = Number(process.env.MOVE ?? 1.5), SECONDS = Number(process.env.SECONDS ?? 30);
fs.mkdirSync(path.dirname(out), { recursive: true });
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
    args: ['--enable-unsafe-webgpu', '--enable-gpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
});
try {
    const page = await browser.newPage();
    await page.setViewport({ width: Number(process.env.W ?? 1320), height: Number(process.env.H ?? 767), deviceScaleFactor: Number(process.env.DPR ?? 1) });
    await page.goto(new URL('/planet/index.html?detail=high&' + query, process.env.LAB_URL ?? 'http://127.0.0.1:8000').href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer && window.qtDiag?.regional?.camera?.(), { timeout: 240000 });
    await page.waitForFunction(() => window.gameEngine.getLoadingStatus()?.complete, { timeout: 240000 });
    await page.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui { display: none !important; }' });
    await page.evaluate((pos, look) => {
        const e = window.gameEngine, o = e.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        e.setDayNightFrozen(true);
        const l = Math.hypot(...pos), up = pos.map(x => x / l), v = a => ({ x: o.x + a[0], y: o.y + a[1], z: o.z + a[2] });
        const d = look.map((x, i) => x - pos[i]), dl = Math.hypot(...d), dn = d.map(x => x / dl);
        const flat = dn.map((x, i) => x - up[i] * (dn[0] * up[0] + dn[1] * up[1] + dn[2] * up[2])), fl = Math.hypot(...flat) || 1, fwd = flat.map(x => x / fl);
        window.__pose = (t, move) => {
            const p0 = pos.map((x, i) => x + fwd[i] * move * t), r = Math.hypot(...p0), p = p0.map(x => x * l / r), u = p.map(x => x / l);
            window.qtDiag.regional.useCamera({ position: v(p), target: v(p.map((x, i) => x + dn[i] * dl)), up: v(u), fov: 60 });
        };
        window.__pose(0, 0);
    }, pos, look);
    await page.waitForFunction(() => { const f = window.gameEngine.riverFieldService; return f && f.bakedAt && !f.busy && f.isIdle; }, { timeout: 180000 }).catch(() => {});
    await page.waitForFunction(() => {
        const r = window.gameEngine.waterCarveStatus?.()?.regeneration, now = performance.now(), g = (window.__carveWait ??= { t0: now, quiet: null });
        if (!r || r.pending > 0) { g.quiet = null; return false; }
        g.quiet ??= now;
        return now - g.quiet > 5000 && now - g.t0 > 8000;
    }, { timeout: 240000, polling: 200 }).catch(() => {});
    await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 8000)));
    const rec = await page.evaluate(async (move, seconds) => {
        const g = window.gameEngine, f = g.riverFieldService, ts = g.renderer?.quadtreeTileManager?.tileStreamer;
        const longTasks = [];
        const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) longTasks.push({ t: e.startTime, ms: e.duration }); });
        try { obs.observe({ type: 'longtask', buffered: false }); } catch { /* not supported */ }
        const frames = [], renders = [], maps = [];
        // GPU readbacks while it runs: which buffer, when, how long its mapAsync waited (a render that awaits one waits
        // for every frame queued before it).
        const mapAsync = GPUBuffer.prototype.mapAsync;
        GPUBuffer.prototype.mapAsync = async function (...a) {
            const t = performance.now(), stack = (new Error().stack ?? '').split('\n').slice(2, 5).map(x => x.trim().replace(/^at /, '').replace(/https?:\/\/[^/]+/, '')).join(' < ');
            try { return await mapAsync.apply(this, a); } finally { maps.push({ t, ms: performance.now() - t, label: this.label ?? '', size: this.size, stack }); }
        };
        // Each render that ran (not skipped while one is in flight): its start and duration (it awaits the GPU's frame).
        const render = g.render.bind(g);
        g.render = async (dt) => {
            if (g._renderInFlight) return render(dt);
            const a = performance.now();
            await render(dt);
            renders.push({ t: a, ms: performance.now() - a });
        };
        // The frame's own GPU waits: the periodic validation scope (frontend.js) resolves only when the queue is done.
        const pops = [], device = g.renderer.backend.device, pop = device.popErrorScope.bind(device);
        device.popErrorScope = async () => { const a = performance.now(); try { return await pop(); } finally { pops.push({ t: a, ms: performance.now() - a }); } };
        const t0 = performance.now();
        await new Promise(resolve => {
            let last = null;
            const tick = (now) => {
                const t = (now - t0) / 1000;
                window.__pose(t, move);
                const regen = ts?.getRegenerationStats?.();
                frames.push({ t: now - t0, dt: last === null ? 0 : now - last, stage: f?.stage ?? null, busy: !!f?.busy, regen: regen?.pending ?? null, sim: g.whitewater?.activeCount ?? null });
                last = now;
                if (t < seconds) requestAnimationFrame(tick); else resolve();
            };
            requestAnimationFrame(tick);
        });
        obs.disconnect();
        g.render = render;
        GPUBuffer.prototype.mapAsync = mapAsync;
        device.popErrorScope = pop;
        return { frames, renders: renders.map(r => ({ t: r.t - t0, ms: r.ms })), maps: maps.map(m => ({ ...m, t: m.t - t0 })), pops: pops.map(p => ({ t: p.t - t0, ms: p.ms })), longTasks, field: f?.stats ?? null };
    }, MOVE, SECONDS);
    const dts = rec.frames.slice(2).map(f => f.dt).sort((a, b) => a - b), q = p => +dts[Math.min(dts.length - 1, Math.floor(p * dts.length))].toFixed(1);
    const hitches = rec.frames.filter(f => f.dt > 50).map(f => ({ t: +(f.t / 1000).toFixed(2), ms: +f.dt.toFixed(1), stage: f.stage, busy: f.busy, regen: f.regen,
        long: rec.longTasks.filter(l => l.t <= f.t && l.t + l.ms >= f.t - f.dt).map(l => +l.ms.toFixed(0)) }));
    // Rendered frames: the intervals between their starts, and how long each took (to its GPU work done).
    const rs = rec.renders, gaps = rs.slice(1).map((r, i) => r.t - rs[i].t).sort((a, b) => a - b), durs = rs.map(r => r.ms).sort((a, b) => a - b);
    const qq = (a, p) => a.length ? +a[Math.min(a.length - 1, Math.floor(p * a.length))].toFixed(1) : null;
    const rendered = { count: rs.length, gapMs: { p50: qq(gaps, 0.5), p90: qq(gaps, 0.9), p99: qq(gaps, 0.99), max: qq(gaps, 1) }, gapsOver50: gaps.filter(x => x > 50).length,
        durationMs: { p50: qq(durs, 0.5), p90: qq(durs, 0.9), p99: qq(durs, 0.99), max: qq(durs, 1) },
        slowest: [...rs].sort((a, b) => b.ms - a.ms).slice(0, 8).map(r => ({ t: +(r.t / 1000).toFixed(2), ms: +r.ms.toFixed(1), stage: rec.frames.find(f => f.t >= r.t)?.stage ?? null, regen: rec.frames.find(f => f.t >= r.t)?.regen ?? null,
            // readbacks that began within the render and waited long
            maps: rec.maps.filter(m => m.t >= r.t - 1 && m.t <= r.t + r.ms && m.ms > 10).map(m => ({ ms: +m.ms.toFixed(0), label: m.label, size: m.size, stack: m.stack })),
            popErrorScopeMs: rec.pops.filter(p => p.t >= r.t && p.t <= r.t + r.ms).map(p => +p.ms.toFixed(1)) })) };
    rendered.popErrorScope = { count: rec.pops.length, ms: rec.pops.map(p => +p.ms.toFixed(1)) };
    rendered.readbacks = Object.entries(rec.maps.reduce((a, m) => { const k = m.label || m.stack.split(' < ')[0]; (a[k] ??= { n: 0, maxMs: 0 }); a[k].n++; a[k].maxMs = Math.max(a[k].maxMs, Math.round(m.ms)); return a; }, {})).sort((a, b) => b[1].maxMs - a[1].maxMs).slice(0, 12);
    const res = { out, pos, look, move: MOVE, seconds: SECONDS, server: process.env.LAB_URL ?? 'http://127.0.0.1:8000', frames: rec.frames.length, rendered,
        intervalMs: { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: q(1) }, over50: dts.filter(x => x > 50).length, over100: dts.filter(x => x > 100).length,
        longTasks: { count: rec.longTasks.length, totalMs: Math.round(rec.longTasks.reduce((s, l) => s + l.ms, 0)), max: Math.round(Math.max(0, ...rec.longTasks.map(l => l.ms))) },
        hitches: hitches.slice(0, 40), fieldStats: rec.field };
    fs.writeFileSync(`${out}.json`, JSON.stringify(res, null, 1));
    console.log(JSON.stringify({ ...res, hitches: hitches.length }, null, 1).slice(0, 2500));
} finally {
    await Promise.race([browser.close().catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
}
process.exit(0);
