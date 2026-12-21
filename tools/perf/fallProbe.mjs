// River falls in the game (?falls=1, core/world/hydrology/riverFeatures.js baked into the oracle's river records): the
// camera downstream of each fall, looking up at it; and the same without the falls (BASELINE=1).
//   node tools/perf/fallProbe.mjs FALLS_JSON OUT_PREFIX [INDICES=0,1,2]   FALLS_JSON: [{ dir, down }] (unit direction of
//   the lip, a vector downstream);  env: ORACLE, DIST_M (45), UP_M (6), WAIT_MS (25000), BASELINE=1, EXTRA (URL switches),
//   SIDE=1 (from beside the river, square to it), DEBUG_MODES=12,11 (the water's debug views too), VARIANTS (see below)
/* global process */
import puppeteer from 'puppeteer-core';
import { labUrl } from '../neural-terrain/browser.mjs';
import fs from 'node:fs';

const [file, outPrefix, idx = '0,1,2'] = process.argv.slice(2);
const falls = JSON.parse(fs.readFileSync(file, 'utf8'));
const baseline = process.env.BASELINE === '1';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'] });
const p = await b.newPage();
await p.setViewport({ width: 1280, height: 760 });
p.on('pageerror', e => console.log('PAGEERROR', e.message.slice(0, 400)));
await p.goto(new URL(`../planet/index.html?detail=high&planetCut=4&labNoClouds=1&oracle=${process.env.ORACLE ?? 't18kcu9s'}${baseline ? '' : '&falls=1'}${process.env.EXTRA ?? ''}`, labUrl), { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete && window.qtDiag?.regional?.camera?.(), { timeout: 300000, polling: 1000 });
await p.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui, .settings-panel, #settings { display: none !important; }' });
// PRE: code run in the page once it has loaded, before any camera is placed (e.g. to keep one cascade only)
if (process.env.PRE) await p.evaluate(c => { (0, eval)(c); }, process.env.PRE);
// FIT=1 / LEVELS=1 read the game's falls measurements, which it keeps only when asked
if (process.env.FIT === '1' || process.env.LEVELS === '1') await p.evaluate(() => { globalThis.__fallsDebug = true; });
const cams = (process.env.CAM ?? '').split('|').filter(Boolean);
for (const i of idx.split(',').map(Number)) {
  const f = falls[i];
  for (let ci = 0; ci < Math.max(1, cams.length); ci++) {
    const shot = cams.length > 1 ? `${outPrefix}-${i}-c${ci}.jpg` : `${outPrefix}-${i}.jpg`;
    await p.evaluate(async (dir, down, dist, up, side, cam2, fov) => {
        const ge = window.gameEngine, R = ge.planetConfig.radius, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        window._probeSampler ??= await (await import('/core/world/hydrology/HydrologyGrid.js')).createHydrologySampler({ device: ge.waterService.device, terrainGenerator: ge.waterService.terrainGenerator, eagerCarved: false });
        const n = a => { const l = Math.hypot(...a); return a.map(x => x / l); };
        dir = n(dir);
        if (side) down = [dir[1] * down[2] - dir[2] * down[1], dir[2] * down[0] - dir[0] * down[2], dir[0] * down[1] - dir[1] * down[0]];
        const dl = Math.hypot(...down), cam = n(dir.map((x, k) => x + down[k] / dl * dist / R));
        const hs = await window._probeSampler.sampleDirsNatural(new Float32Array([...dir, 0, ...cam, 0]));
        const [g, gc] = hs.heights ?? hs;
        ge.setDayNightFrozen(true);
        const stars = ge.starSystem, body = stars.currentBody;
        stars.paused = true; stars.useGameTimeRotation = false;
        let rotation = body.currentRotation, best = Infinity;
        for (let k = 0; k < 360; k++) {
            body.currentRotation = k * Math.PI / 180;
            const sd = body.getStarDirection(stars.primaryStar).direction;
            const err = Math.abs(sd.x * dir[0] + sd.y * dir[1] + sd.z * dir[2] - 0.62);
            if (err < best) { best = err; rotation = body.currentRotation; }
        }
        body.currentRotation = rotation;
        const rc = R + gc + up;
        window.qtDiag.regional.useCamera({ position: { x: o.x + cam[0] * rc, y: o.y + cam[1] * rc, z: o.z + cam[2] * rc },
            target: { x: o.x + dir[0] * (R + g - 4), y: o.y + dir[1] * (R + g - 4), z: o.z + dir[2] * (R + g - 4) }, up: { x: dir[0], y: dir[1], z: dir[2] }, fov: 60 });
        // CAM='a,c,u;ta,tc,tu': the camera and its target in metres from the lip (a downstream, c across to the right
        // of the flow, u over the natural ground at the lip)
        if (cam2) {
            const [e, t] = cam2.split(';').map(q => q.split(',').map(Number)), dd = down[0] * dir[0] + down[1] * dir[1] + down[2] * dir[2], dn = n(down.map((x, k) => x - dir[k] * dd));
            const right = n([dn[1] * dir[2] - dn[2] * dir[1], dn[2] * dir[0] - dn[0] * dir[2], dn[0] * dir[1] - dn[1] * dir[0]]);
            const at = (q) => { const d = n(dir.map((x, k) => x + (dn[k] * q[0] + right[k] * q[1]) / R)); const r = R + g + q[2]; return { x: o.x + d[0] * r, y: o.y + d[1] * r, z: o.z + d[2] * r }; };
            window.qtDiag.regional.useCamera({ position: at(e), target: at(t), up: { x: dir[0], y: dir[1], z: dir[2] }, fov: Number(fov) });
        }
    }, f.dir, f.down, Number(process.env.DIST_M ?? 45), Number(process.env.UP_M ?? 6), process.env.SIDE === '1', cams[ci] ?? null, process.env.FOV ?? 60);
    // VIEW=cave|floor|bridge: then the nearest drawn falls feature's own view (features/falls.js views)
    if (process.env.VIEW) {
        await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 25000)));
        await p.evaluate(async (name, lipDir) => {
            const { framePosition } = await import('/core/world/carve/patchFrame.js');
            const ge = window.gameEngine, carve = ge.renderer.terrainModule.carve, o = ge.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
            const fs = carve.features.filter(e => e.feature?.generator?.id === 'falls' && e.feature.frame);
            const dist = e => { const a = e.feature.frame.dir0; return -(a[0] * lipDir[0] + a[1] * lipDir[1] + a[2] * lipDir[2]); };
            const f = fs.sort((a, b) => dist(a) - dist(b))[0].feature, v = f.generator.views(f.values)[name], fr = f.frame, m = f.tree.fineMeters;
            const at = q => { const d = framePosition(fr, q[0] / m, q[1] / m, q[2]); return { x: o.x + fr.anchor[0] + d[0], y: o.y + fr.anchor[1] + d[1], z: o.z + fr.anchor[2] + d[2] }; };
            window.qtDiag.regional.useCamera({ position: at(v.eye), target: at(v.target), up: { x: fr.dir0[0], y: fr.dir0[1], z: fr.dir0[2] }, fov: 70 });
            return { eye: v.eye, target: v.target, measured: !!f.values.measured, anchorM: f.values.anchorM, heightM: fr.heightM, course0: f.values.course?.[0], steps: f.values.steps?.map(st => st.slice(0, 4)) };
        }, process.env.VIEW, f.dir).then(r => console.log('VIEW', JSON.stringify(r)));
    }
    await new Promise(r => setTimeout(r, ci ? Number(process.env.CAM_WAIT_MS ?? 12000) : Number(process.env.WAIT_MS ?? 25000)));
    await (await p.$('#gameCanvas')).screenshot({ path: shot, type: 'jpeg', quality: 88 });
  }
    // VARIANTS='norock=window.gameEngine.whitewater.config.rockDrawM=0;nospray=...': more shots, each after its code has
    // run in the page (cumulative, in order), OUT-i-name.jpg
    for (const v of (process.env.VARIANTS ?? '').split(';').filter(Boolean)) {
        const k = v.indexOf('='), name = v.slice(0, k), code = v.slice(k + 1);
        await p.evaluate(c => { (0, eval)(c); }, code);
        await new Promise(r => setTimeout(r, Number(process.env.VARIANT_WAIT_MS ?? 4000)));
        await (await p.$('#gameCanvas')).screenshot({ path: `${outPrefix}-${i}-${name}.jpg`, type: 'jpeg', quality: 88 });
    }
    // DEBUG_MODES=12,11: also the water's debug views (gameEngine.setWaterDebugMode: 11 speed, 12 foam, 13 turbulence)
    for (const mode of (process.env.DEBUG_MODES ?? '').split(',').filter(Boolean).map(Number)) {
        await p.evaluate(m => window.gameEngine.setWaterDebugMode(m), mode);
        await new Promise(r => setTimeout(r, 1500));
        await (await p.$('#gameCanvas')).screenshot({ path: `${outPrefix}-${i}-d${mode}.jpg`, type: 'jpeg', quality: 88 });
        await p.evaluate(() => window.gameEngine.setWaterDebugMode(0));
    }
    // CHECK=1: each drawn insert's segments read back and checked as one mesh (insertCheck.js): open edges are cracks
    if (process.env.CHECK === '1') console.log(JSON.stringify(await p.evaluate(async () => {
        const { checkSegments } = await import('/core/world/carve/insert/insertCheck.js');
        const { VERTEX_BYTES } = await import('/core/world/carve/insert/insertMesh.wgsl.js');
        const c = window.gameEngine.renderer?.terrainModule?.carve, device = c.device, pool = c.segmentPool;
        const read = async (buffer, ranges) => {
            ranges = ranges.map(([o, b]) => [o - (o % 4), Math.ceil((b + (o % 4)) / 4) * 4, o % 4]);
            const size = ranges.reduce((a, r) => a + r[1], 0), out = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const enc = device.createCommandEncoder(); let at = 0;
            const starts = ranges.map(([o, b]) => { enc.copyBufferToBuffer(buffer, o, out, at, b); at += b; return at - b; });
            device.queue.submit([enc.finish()]); await out.mapAsync(GPUMapMode.READ);
            const all = out.getMappedRange().slice(0); out.destroy();
            return ranges.map(([, b, skew], i) => all.slice(starts[i] + skew, starts[i] + b));
        };
        const res = [];
        for (const entry of c._drawn) {
            const f = entry.feature, segs = f.segments;
            if (!segs?.length) continue;
            const v = await read(pool.vertices, segs.map(g => [g.firstVertex * VERTEX_BYTES, g.vertexCount * VERTEX_BYTES]));
            const ix = await read(pool.indices, segs.map(g => [g.firstIndex * 2, g.indexCount * 2]));
            const r = checkSegments(segs.map((g, i) => ({ ...g, words: new Uint32Array(v[i]), indices: new Uint16Array(ix[i], 0, g.indexCount) })));
            // the hole's outline in rim edges at each piece's depth (all one depth here): more drawn means rims inside it
            const { rimEdges } = await import('/core/world/carve/insert/segmentCut.js');
            const outline = rimEdges(f.hole), expected = outline.length * f.hole.latticeFine / f.tree.cellFine(segs[0].depth);
            res.push({ expectedRim: expected, holeCells: f.hole.mask.reduce((a, b) => a + b, 0), hole: [f.hole.width, f.hole.height, f.hole.latticeFine] });
            res.push({ id: f.generator.id, pieces: segs.length, depths: [...new Set(segs.map(g => g.depth))].join(' '), triangles: r.triangles, open: r.open, rimEdges: r.rimEdges, shared: r.shared, openAt: r.openAt.slice(0, 6) });
        }
        return res;
    })));
    const carve = await p.evaluate(() => { const c = window.gameEngine.renderer?.terrainModule?.carve; return c ? { ...c.stats, error: c.lastError ? String(c.lastError.message ?? c.lastError).slice(0, 200) : null, falls: c.features.filter(e => e.fall).length } : null; });
    const white = await p.evaluate(() => window.gameEngine.whitewater?.summary?.() ?? null);
    if (process.env.FIT === '1') console.log('FIT', JSON.stringify(await p.evaluate(() => (globalThis.__fallsFit ?? []).slice(-8))));
    if (process.env.LEVELS === '1') console.log('LEVELS', JSON.stringify(await p.evaluate(() => [...new Map((globalThis.__fallsLevels ?? []).map(x => [x.recLip.toFixed(2), x])).values()].slice(-12))));
    console.log(JSON.stringify({ fall: i, drop: f.drop, q: f.q, hw: f.hw, carve, white }));
}
await Promise.race([b.close(), new Promise(r => setTimeout(r, 8000))]);
process.exit(0);
