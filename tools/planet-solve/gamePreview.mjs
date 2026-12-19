import process from 'node:process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const [output, ...modes] = process.argv.slice(2);
if (!output || modes.some(mode => !['0', '1', '2', '3'].includes(mode))) {
    throw new Error('Usage: gamePreview.mjs OUTPUT [0 1 2 3]');
}
await mkdir(output, { recursive: true });
const browser = await launchTerrainLab();
const report = {};
try {
    for (const mode of modes.length ? modes : ['0', '1', '2', '3']) {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', msg => {
            if (msg.type() === 'error') errors.push(msg.text());
        });
        const failed = [];
        page.on('response', response => {
            if (response.status() >= 400) failed.push({ status: response.status(), url: response.url() });
        });
        await page.evaluateOnNewDocument(() => {
            const original = GPUAdapter.prototype.requestDevice;
            window.previewGpuErrors = [];
            GPUAdapter.prototype.requestDevice = async function (...args) {
                const device = await original.apply(this, args);
                device.addEventListener('uncapturederror', event => {
                    if (window.previewGpuErrors.length < 12) window.previewGpuErrors.push(event.error.message);
                });
                return device;
            };
        });
        await page.setViewport({ width: 1320, height: 820, deviceScaleFactor: 1 });
        const url = new URL('../planet/index.html', labUrl);
        url.searchParams.set('detail', 'high');   // past the start screen (planet/detailLevels.js)
        url.searchParams.set('labNoClouds', '1');
        if (mode !== '0') url.searchParams.set('planetCut', mode);
        const started = Date.now();
        try {
            await page.bringToFront();
            await page.goto(url, { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => window.gameEngine?.renderer?.quadtreeTileManager?.tileStreamer
                && window.qtDiag?.regional?.camera?.(), { timeout: 165000 });
            const loading = await page.waitForFunction(() => {
                const status = window.gameEngine.getLoadingStatus();
                return status?.complete && { detail: status.detail, stats: status.stats };
            }, { timeout: 145000 });
            const startup = await loading.jsonValue();
            report[mode] = await page.evaluate(() => {
                const engine = window.gameEngine;
                engine.setDayNightFrozen(true);
                const earth = engine.planetConfig;
                const c = [-7.898522, 160.463363].map(x => x * Math.PI / 180);
                const [a, b] = c;
                const up = [Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)];
                const stars = engine.starSystem;
                const body = stars.currentBody;
                stars.paused = true;
                stars.useGameTimeRotation = false;
                let rotation = body.currentRotation, best = Infinity;
                for (let i = 0; i < 360; i++) {
                    body.currentRotation = i * Math.PI / 180;
                    const sun = body.getStarDirection(stars.primaryStar).direction;
                    const error = Math.abs(sun.x * up[0] + sun.y * up[1] + sun.z * up[2] - .68);
                    if (error < best) { best = error; rotation = body.currentRotation; }
                }
                body.currentRotation = rotation;
                const east = [-Math.sin(b), 0, Math.cos(b)];
                const north = [-Math.sin(a) * Math.cos(b), Math.cos(a), -Math.sin(a) * Math.sin(b)];
                const origin = earth.origin ?? { x: 0, y: 0, z: 0 };
                const vector = value => Object.fromEntries(['x', 'y', 'z'].map((axis, n) => [axis, value[n]]));
                const point = (x, y, altitude) => vector(up.map((v, n) =>
                    origin['xyz'[n]] + v * (earth.radius + altitude) + x * east[n] + y * north[n]));
                const pose = window.qtDiag.regional.useCamera({
                    position: point(-1770, -3200, 1900), target: point(-250, -1000, 680), fov: 53, up: vector(up),
                });
                return { pose, runtimeMode: engine.terrainGenerator.regionalTerrain?.planetCutMode ?? 0 };
            });
            report[mode].initialTerrain = startup;
            await page.addStyleTag({ content: '#loading-screen, #debug-panel, #game-ui { display: none !important; }' });
            report[mode].settled = await page.waitForFunction(() => {
                const stats = window.gameEngine?.renderer?.getInitialLoadStatus();
                return stats?.visibleTiles > 0 && stats?.residentVisibleRatio >= .98 && stats?.exactVisibleRatio >= .98;
            }, { timeout: 40000 }).then(() => true, () => false);
            await new Promise(resolve => setTimeout(resolve, 3600));
            report[mode].scene = await page.evaluate(() => {
                const engine = window.gameEngine;
                const service = engine.waterService;
                return { visible: engine.renderer.getInitialLoadStatus(), waterState: service?.state,
                    riversEnabled: service?.config.rivers.enabled,
                    riverRecords: service?.riverRecs.size, lakes: service?.lakes.length,
                    frameLoopRunning: engine.frameLoop?._running, visibility: document.visibilityState,
                    gpuErrors: window.previewGpuErrors };
            });
            const canvas = await page.$('#gameCanvas');
            await canvas.screenshot({ path: join(output, `mode-${mode}.jpg`), type: 'jpeg', quality: 90 });
            report[mode].wallSeconds = (Date.now() - started) / 1000;
        } catch (error) {
            report[mode] = { ...(report[mode] ?? {}), error: error.message };
        } finally {
            report[mode].errors = errors;
            report[mode].failedRequests = failed;
            await writeFile(join(output, 'game.json'), JSON.stringify(report, null, 2) + '\n');
            console.log(mode, report[mode].runtimeMode, report[mode].error ?? '', errors.slice(0, 2));
            await page.close();
        }
    }
} finally {
    await browser.close();
}
