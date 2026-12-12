/* global carveLab */
// Drive carve_lab/ in Chrome: wait for streaming to settle, capture views,
// run the generation, hole-index and insert-meshing benchmarks, write the results as JSON.
//
//   node tools/perf/carveLabBench.mjs [URL] [OUTPUT_DIR]
//
// URL defaults to http://localhost:8000/carve_lab/index.html (serve the repo
// root, e.g. python3 server.py). Lab URL parameters pass through (face, u, v,
// search=0, lattice, patchDepth, feature and its controls such as patchLength
// or topWidth; see carve_lab/README.md).
// Environment:
//   CARVE_BENCH_VIEWS=overview,rim     views to screenshot after settling ('' for none)
//   CARVE_BENCH_PRESETS=GEOMETRY       generation output presets to benchmark ('' to skip)
//   CARVE_BENCH_TILES=6                tiles per depth
//   CARVE_BENCH_HOLE_BUILDS=50         hole index rebuilds ('0' to skip)
//   CARVE_BENCH_INSERT_BUILDS=5        insert meshings per depth ('0' to skip)
//   CARVE_BENCH_HEADFUL=1              show the browser
//   CHROME_PATH                        Chrome binary
// Exact pass timings need unquantized timestamps; the script enables WebGPU
// developer features for that.
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import puppeteer from 'puppeteer-core';

const url = process.argv[2] ?? 'http://localhost:8000/carve_lab/index.html';
const outDir = process.argv[3] ?? null;
const views = (process.env.CARVE_BENCH_VIEWS ?? 'overview,rim,floor,bridge').split(',').filter(Boolean);
const presets = (process.env.CARVE_BENCH_PRESETS ?? 'GEOMETRY').split(',').filter(Boolean);
const tilesPerDepth = Number(process.env.CARVE_BENCH_TILES ?? 6);
const holeBuilds = Number(process.env.CARVE_BENCH_HOLE_BUILDS ?? 50);
const insertBuilds = Number(process.env.CARVE_BENCH_INSERT_BUILDS ?? 5);
const width = Number(process.env.CARVE_BENCH_WIDTH ?? 1280);
const height = Number(process.env.CARVE_BENCH_HEIGHT ?? 800);

const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: process.env.CARVE_BENCH_HEADFUL !== '1',
    args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=BatterySaverModeOn'],
    defaultViewport: { width, height },
});
const errors = [];
try {
    const page = await browser.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        const text = message.text();
        if (message.type() === 'error') errors.push(text);
        if (process.env.CARVE_BENCH_VERBOSE === '1' || message.type() === 'error') console.log(`[page:${message.type()}] ${text}`);
    });
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.carveLab?.ready || window.carveLab?.error, { timeout: 180000 });
    const failure = await page.evaluate(() => window.carveLab.error ?? null);
    if (failure) throw new Error(`lab failed to start: ${failure}`);

    const report = { url, at: new Date().toISOString(), site: await page.evaluate(() => carveLab.site), views: [], benchmarks: [] };
    for (const view of views) {
        await page.evaluate(v => carveLab.goTo(v), view);
        const settled = await page.evaluate(() => carveLab.settle({ timeoutMs: 60000 }));
        await new Promise(r => setTimeout(r, 300));
        const state = await page.evaluate(() => ({
            hole: carveLab.selection?.hole, drawn: carveLab.selection?.drawn.length,
            cut: carveLab.selection?.drawn.filter(t => t.cutsHole).length, pool: carveLab.pool.used,
            hud: document.querySelector('#hud').innerText,
        }));
        const entry = { view, settled, ...state };
        if (outDir) {
            await fs.mkdir(outDir, { recursive: true });
            entry.screenshot = path.join(outDir, `carve-${view}.png`);
            await page.screenshot({ path: entry.screenshot });
        }
        report.views.push(entry);
        entry.check = await page.evaluate(() => carveLab.checkInsert());
        if (entry.check && !entry.check.ok) errors.push(`${view}: insert mesh is not closed: ${JSON.stringify(entry.check)}`);
        console.log(`${view}: settled=${settled} drawn=${state.drawn} cut=${state.cut} | ${state.hud.replace(/\n/g, ' | ')}`);
    }
    for (const preset of presets) {
        const result = await page.evaluate((outputs, n) => carveLab.benchGeneration({ outputs, tilesPerDepth: n }), preset, tilesPerDepth);
        report.benchmarks.push(result);
        console.log(`\n${preset} generation (${result.tiles} tiles${result.quantized ? ', timestamps quantized' : ''}):`);
        console.table(result.byDepth.map(r => ({ depth: r.depth, tileM: r.tileMeters, n: r.count, gpuAvg: +r.gpuMs.avg.toFixed(3), gpuP95: +r.gpuMs.p95.toFixed(3), cpuAvg: +r.cpuMs.avg.toFixed(2), latency: +r.latencyMs.avg.toFixed(2) })));
        console.table(result.passesPerTile.slice(0, 12).map(p => ({ pass: p.name, msPerTile: +p.avgMsPerTile.toFixed(3), runs: p.count })));
    }
    if (holeBuilds > 0) {
        await page.evaluate(() => carveLab.goTo('rim'));
        await page.evaluate(() => carveLab.settle({ timeoutMs: 60000 }));
        const result = await page.evaluate(n => carveLab.benchHoleIndex({ builds: n }), holeBuilds);
        report.benchmarks.push(result);
        if (result?.gpuMs) console.log(`\nhole index: ${result.tiles} tiles, ${result.gpuMs.avg.toFixed(3)} ms avg, ${result.gpuMs.p95.toFixed(3)} ms p95 per build`);
    }
    if (insertBuilds > 0) {
        await page.evaluate(() => carveLab.goTo('rim'));
        await page.evaluate(() => carveLab.settle({ timeoutMs: 60000 }));
        const result = await page.evaluate(n => carveLab.benchInsert({ builds: n }), insertBuilds);
        if (result) {
            report.benchmarks.push(result);
            console.log(`\ninsert meshing (${result.generator}):`);
            console.table(result.rows.map(r => ({ depth: r.depth, cellM: r.cellM, gpuMs: +r.gpuMs.toFixed(2), wallMs: +r.wallMs.toFixed(1), segments: r.segments, triangles: r.triangles, MiB: +(r.bytes / 2 ** 20).toFixed(2) })));
        }
    }
    report.errors = errors;
    if (outDir) {
        const file = path.join(outDir, 'carve-lab-report.json');
        await fs.writeFile(file, JSON.stringify(report, null, 2));
        console.log(`\nwrote ${file}`);
    }
    if (errors.length) {
        console.error(`\n${errors.length} page error(s):`);
        for (const e of errors.slice(0, 20)) console.error(`  ${e}`);
        process.exitCode = 1;
    }
} finally {
    await browser.close();
}
