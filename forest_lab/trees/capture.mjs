/* global process */
// node forest_lab/trees/capture.mjs OUTPUT_DIR "view:species:lod:sun,..."  (FOREST_REVIEW_URL, CHROME_PATH)
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
const [out, list = 'lineup:spruce:0:35'] = process.argv.slice(2);
await mkdir(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--enable-unsafe-webgpu'] });
try {
    const page = await browser.newPage();
    page.on('console', m => { if (m.type() === 'error') console.log('page error:', m.text()); });
    page.on('pageerror', e => console.log('page error:', String(e)));
    await page.setViewport({ width: 1280, height: 760 });
    await page.goto(new URL('/forest_lab/trees/', process.env.FOREST_REVIEW_URL ?? 'http://127.0.0.1:8780').href);
    await page.waitForFunction(() => window.treeLab?.ready || /Error/.test(document.querySelector('#status').textContent), { timeout: 120000 });
    const st = await page.$eval('#status', el => el.textContent);
    console.log(st);
    if (!(await page.evaluate(() => !!window.treeLab))) process.exit(1);
    for (const item of list.split(',')) {
        const [view, species, lod, sun] = item.split(':');
        await page.evaluate((view, species, lod, sun) => {
            const t = window.treeLab; t.set('view', view); t.set('species', species); t.set('lod', lod); t.set('sun', sun); t.rebuild(); t.draw();
            return t.device.queue.onSubmittedWorkDone();
        }, view, species, lod ?? '0', sun ?? '35');
        await page.addStyleTag({ content: '#ui{display:none}' });
        const file = path.join(out, `${view}-${species}-lod${lod ?? 0}.png`);
        await page.screenshot({ path: file });
        await page.addStyleTag({ content: '#ui{display:block}' });
        console.log('saved', file, await page.$eval('#status', el => el.textContent.split('\n')[0]));
    }
    console.log('gpu errors', await page.evaluate(() => window.treeLab.gpuErrors));
} finally { await browser.close(); }
