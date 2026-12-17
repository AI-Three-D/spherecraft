/* global process */
// Compare the existing streamer against the same scene with assets disabled.
// node tools/perf/forest/review.mjs OUTPUT_DIR [off|all]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const [out, mode = 'all'] = process.argv.slice(2);
if (!out || !['off', 'all'].includes(mode)) throw new Error('Pass an output directory and off or all');
await mkdir(out, { recursive: true });
const url = new URL('/wizard_game/standalone.html', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8000');
if (mode === 'all') url.searchParams.set('propReview', 'all');
const dir = [-0.47547777, 0.08958277, -0.87515474];
const poses = [
    { name: 'forest-floor', dir, eye: 2, down: 0.12, bearing: 5 },
    { name: 'forest-aerial', dir, eye: 500, down: 0.65, bearing: 5 },
    { name: 'forest-orbit', dir, eye: 30000, down: 2, bearing: 5 },
];
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
const report = { mode, url: url.href, cases: [], errors: [] };
try {
    const page = await browser.newPage();
    page.on('pageerror', e => report.errors.push(String(e)));
    page.on('console', message => {
        if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) report.errors.push(message.text());
        if (/Asset streamer init failed|device lost/i.test(message.text())) report.errors.push(message.text());
    });
    await page.setViewport({ width: 1280, height: 760, deviceScaleFactor: 1 });
    for (const file of ['../lakeRecovery/pageInstrument.js', '../terrainDetail/gpuTimer.js']) {
        await page.evaluateOnNewDocument(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    const start = performance.now();
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.gameEngine?.getLoadingStatus?.()?.complete, { timeout: 120000, polling: 250 });
    report.startupMs = performance.now() - start;
    report.setup = await page.evaluate(() => {
        const g = window.gameEngine, adapter = g.renderer.backend.adapter?.info;
        return { error: g.getLoadingStatus().error, streamerReady: !!g.renderer.assetStreamer,
            features: g.engineConfig.features, gpu: { vendor: adapter?.vendor, architecture: adapter?.architecture },
            timestamps: window.__gpuTimer.supported };
    });
    if (report.setup.error || (mode === 'all' && !report.setup.streamerReady)) throw new Error('Streamer or game failed to initialize');
    if (!report.setup.timestamps) throw new Error('GPU timestamp queries are unavailable');
    await page.addStyleTag({ content: 'body > *:not(#gameCanvas){visibility:hidden !important}' });
    await page.evaluate(() => {
        const g = window.gameEngine, w = g.renderer.weatherController;
        w._pickNewWeatherTarget = () => {};
        w.setWeather('clear', true);
        g.gameTime.setFrozen(true);
        Object.assign(g.adaptiveQuality.rendering.adaptive, {
            stationaryPixelRatio: 1, motionPixelRatio: 1, fastMotionPixelRatio: 1,
        });
    });
    for (const pose of poses) {
        console.log(mode, pose.name);
        const scene = await page.evaluate(async pose => {
            const { setPose } = await import('/tools/perf/biomeLandscape/scene.js');
            return setPose(pose);
        }, pose);
        await page.screenshot({ path: path.join(out, `${mode}-${pose.name}.png`) });
        const measurement = await page.evaluate(async () => {
            const { fencedFrames } = await import('/tools/perf/terrainDetail/scene.js');
            const result = await fencedFrames(20, 8);
            const s = window.gameEngine.renderer.assetStreamer;
            const cache = c => c && ({ active: c.activeLayerCount, resident: c.totalActiveLayerCount, pending: c.pendingBakes });
            return { ...result, sources: { trees: cache(s?._treeSourceCache), farTrees: cache(s?._farTreeSourceCache) } };
        });
        report.cases.push({ pose, scene, measurement });
        console.log(JSON.stringify({ pose: pose.name, settled: scene.settled, gpu: measurement.gpuSpanMs, sources: measurement.sources }));
    }
    report.gpuErrors = await page.evaluate(() => window.__lr.gpuErrors);
    if (report.errors.length || report.gpuErrors.length || report.cases.some(c => !c.scene.settled)) process.exitCode = 1;
} catch (error) {
    report.errors.push(String(error));
    process.exitCode = 1;
} finally {
    await writeFile(path.join(out, `${mode}.json`), JSON.stringify(report, null, 2));
    await browser.close();
}
