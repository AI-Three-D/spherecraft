// One camera pose in the game (?planetCut=4 by default), as the HUD prints it, with the river field's state:
// node tools/erosion-oracle/game/pose.mjs OUT.jpg px,py,pz lx,ly,lz [query]
// With PROBES=file.json ([{dir:[x,y,z], ...}]) it also samples the game's natural and carved ground there.
// With EVAL='js' that runs in the page once the camera is placed (e.g. to switch a subsystem off for a comparison).
// WAIT_MS: how long it waits once the field is idle and the tiles are carved before the shot (default 15000: in a dense
// region, 110 rivers and 12k field pages, 4000 shot rivers 200-500 m from the camera still uncarved and pale as the snow
// beside them, in 4 of 5 runs; 15000 drew them in every run).
import { readFile, writeFile } from 'node:fs/promises';
import { launchTerrainLab, labUrl } from '../../neural-terrain/browser.mjs';
const [out, posArg, lookArg, query = 'planetCut=4&labNoClouds=1'] = process.argv.slice(2);
const pos = posArg.split(',').map(Number), look = lookArg.split(',').map(Number);
const browser = await launchTerrainLab();
const errors = [];
try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error' || /river field|Water\]/.test(m.text())) errors.push(m.text()); });
    await page.setViewport({ width: 1320, height: 820, deviceScaleFactor: 1 });
    const url = new URL('../planet/index.html?detail=high&' + query, labUrl);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer && window.qtDiag?.regional?.camera?.(), { timeout: 240000 });
    await page.waitForFunction(() => window.gameEngine.getLoadingStatus()?.complete, { timeout: 240000 });
    await page.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui { display: none !important; }' });
    await page.evaluate((pos, look) => {
        const e = window.gameEngine, o = e.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        e.setDayNightFrozen(true);
        const l = Math.hypot(...pos), v = a => ({ x: o.x + a[0], y: o.y + a[1], z: o.z + a[2] });
        // daylight: the planet turned so the sun stands well up over the camera (as preview.mjs)
        const stars = e.starSystem, body = stars.currentBody, up = pos.map(x => x / l);
        stars.paused = true; stars.useGameTimeRotation = false;
        let rotation = body.currentRotation, best = Infinity;
        for (let i = 0; i < 360; i++) {
            body.currentRotation = i * Math.PI / 180;
            const s = body.getStarDirection(stars.primaryStar).direction;
            const err = Math.abs(s.x * up[0] + s.y * up[1] + s.z * up[2] - 0.62);
            if (err < best) { best = err; rotation = body.currentRotation; }
        }
        body.currentRotation = rotation;
        window.qtDiag.regional.useCamera({ position: v(pos), target: v(look), up: { x: pos[0] / l, y: pos[1] / l, z: pos[2] / l }, fov: 60 });
    }, pos, look);
    if (process.env.EVAL) await page.evaluate(process.env.EVAL);
    const t0 = Date.now();
    await page.waitForFunction(() => { const s = window.gameEngine?.renderer?.getInitialLoadStatus(); return s?.visibleTiles > 0 && s?.residentVisibleRatio >= .98 && s?.exactVisibleRatio >= .98; }, { timeout: 90000 }).catch(() => {});
    const fieldIdle = await page.waitForFunction(() => { const f = window.gameEngine.riverFieldService; return f && f.bakedAt && !f.busy && f.isIdle; }, { timeout: 120000 }).then(() => true, () => false);
    // the tiles regenerated with the rivers' carve (until then water shows only where the uncarved ground dips under it)
    const tCarve = Date.now();
    // (queued a moment after the field reports idle, and in waves as tiles refine: none pending for 5 s on end, 8 s
    // at least; done never reaches queued where requests merge)
    const carved = await page.waitForFunction(() => {
        const r = window.gameEngine.waterCarveStatus?.()?.regeneration, now = performance.now(), g = (window.__carveWait ??= { t0: now, quiet: null });
        if (!r || r.pending > 0) { g.quiet = null; return false; }
        g.quiet ??= now;
        return now - g.quiet > 5000 && now - g.t0 > 8000;
    }, { timeout: 240000, polling: 200 }).then(() => true, () => false);
    const carveSeconds = (Date.now() - tCarve) / 1000;
    await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 15000)));
    await (await page.$('#gameCanvas')).screenshot({ path: out, type: 'jpeg', quality: 90 });
    // SHOTS=n: n more shots SHOT_GAP_MS apart (OUT-1.png ...), lossless, for what changes frame to frame (flicker)
    for (let k = 1; k <= Number(process.env.SHOTS ?? 0); k++) {
        await new Promise(r => setTimeout(r, Number(process.env.SHOT_GAP_MS ?? 120)));
        await (await page.$('#gameCanvas')).screenshot({ path: out.replace(/\.jpg$/, `-${k}.png`), type: 'png' });
    }
    const state = await page.evaluate(() => {
        const s = window.gameEngine.waterService, f = window.gameEngine.riverFieldService;
        const gen = window.gameEngine.renderer?.quadtreeTileManager?.tileStreamer;
        return { carve: window.gameEngine.waterCarveStatus?.() ?? null, queue: gen?.getStats?.() ?? null, water: s && { state: s.state, lakes: s.lakes?.length, rivers: s.riverRecs?.size, oracle: s._oracleLakes ? (({ lakes, rivers, urls, cap, publishes }) => ({ lakes, rivers, urls, cap, publishes, resident: s.lakes?.length }))(s._oracleLakes) : null, sampler: !!s._sampler },
            field: f && { stage: f.stage ?? null, busy: f.busy, idle: f.isIdle, bakedAt: f.bakedAt, baked: f.rivers?.size, error: String(f.lastError ?? ''), stats: f.stats ?? null } };
    });
    // EVAL_AFTER=js: an expression evaluated once the shot is taken, its value written as state.after (debugging)
    if (process.env.EVAL_AFTER) state.after = await page.evaluate(process.env.EVAL_AFTER).catch(e => String(e));
    let probes = null;
    if (process.env.PROBES) {
        const list = JSON.parse(await readFile(process.env.PROBES, 'utf8'));
        const got = await page.evaluate(async (dirs) => {
            const s = window.gameEngine.waterService._sampler, R = window.gameEngine.waterService.radius;
            const d4 = new Float32Array(dirs.length * 4);
            dirs.forEach((d, i) => d4.set(d, i * 4));
            const nat = await s.sampleDirsNatural(d4), car = await s.sampleDirsCarved(d4);
            const arr = x => x ? Array.from(x.heights ?? x) : null;
            return { nat: arr(nat), car: arr(car), keys: nat ? Object.keys(nat) : null };
        }, list.map(p => p.dir));
        probes = list.map((p, i) => ({ ...p, nat: got.nat?.[i], car: got.car?.[i] }));
        await writeFile(out.replace(/\.jpg$/, '-probes.json'), JSON.stringify({ keys: got.keys, probes }));
    }
    const res = { out, pos, look, seconds: (Date.now() - t0) / 1000, fieldIdle, carved, carveSeconds, ...state, errors: errors.slice(0, 20) };
    await writeFile(out.replace(/\.jpg$/, '.json'), JSON.stringify(res, null, 1));
    console.log(JSON.stringify(res, null, 1).slice(0, 3000));
} finally {
    // Chrome sometimes never answers the close: the shot and its JSON are written by then, and a batch waited on it.
    await Promise.race([browser.close().catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
}
process.exit(0);
