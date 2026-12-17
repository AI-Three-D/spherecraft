/* global process */
// node forest_lab/capture.mjs OUTPUT_DIR
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
const out = process.argv[2];
if (!out) throw new Error('Provide an output directory');
await mkdir(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--enable-unsafe-webgpu'] });
try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => console.error(e));
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource:')) errors.push(m.text()); });
    await page.setViewport({ width: 1280, height: 760 });
    await page.evaluateOnNewDocument(await readFile(new URL('../tools/perf/terrainDetail/gpuTimer.js', import.meta.url), 'utf8'));
    const url = new URL('/forest_lab/', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8000');
    await page.goto(url.href);
    await page.waitForFunction(() => window.forestLab || document.querySelector('#status').textContent !== 'Initializing WebGPU…', { timeout: 120000 });
    if (!await page.evaluate(() => !!window.forestLab)) throw new Error(await page.$eval('#status', el => el.textContent));
    const results = [];
    for (const mode of ['surface', 'volume']) {
        await page.select('#mode', mode);
        for (const view of ['aerial', 'ridge', 'ground']) {
            await page.select('#view', view);
            await page.evaluate(() => window.forestLab.device.queue.onSubmittedWorkDone());
            await page.screenshot({ path: path.join(out, `${mode}-${view}.png`) });
            const timing = await page.evaluate(async () => {
                const timer = window.__gpuTimer, lab = window.forestLab, samples = [];
                if (!timer.supported) return null;
                for (let i = 0; i < 9; i++) {
                    timer.passes = []; timer.enabled = true;
                    lab.draw(); await lab.device.queue.onSubmittedWorkDone();
                    timer.enabled = false; await timer.drain();
                    const pass = timer.passes.find(p => p.label === 'Forest lab');
                    if (i >= 2 && pass) samples.push((pass.end - pass.begin) / 1e6);
                }
                samples.sort((a, b) => a - b);
                return { samples, medianMs: samples.length ? samples[samples.length >> 1] : null };
            });
            results.push({ mode, view, timing });
            console.log(mode, view, timing?.medianMs ?? 'timestamps unavailable');
        }
    }
    const lab = await page.evaluate(() => ({ gpuErrors: window.forestLab.gpuErrors, gpu: window.forestLab.adapterInfo }));
    errors.push(...lab.gpuErrors);
    await writeFile(path.join(out, 'timings.json'), JSON.stringify({ gpu: lab.gpu, viewport: [1280, 760], results, errors }, null, 2));
    if (errors.length) throw new Error(errors.join('\n'));
} finally { await browser.close(); }
