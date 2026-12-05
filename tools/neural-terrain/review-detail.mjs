import process from 'node:process';
import { launchTerrainLab, labUrl } from './browser.mjs';

const browser = await launchTerrainLab();
const screenshot = process.argv[2];
try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1100 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(new URL('detail.html', labUrl).href, { waitUntil: 'domcontentloaded' });
    try {
        await page.waitForFunction(() => window.terrainDetailLab, { timeout: 18000 });
    } catch (error) {
        throw new Error([await page.$eval('#status', el => el.textContent), ...errors].join('\n'), { cause: error });
    }
    const read = () => page.evaluate(() => {
        const { source, atlas, timings, results, baselineMs } = window.terrainDetailLab;
        const scores = Object.fromEntries(Object.entries(results).map(([name, result]) => [name, result.scores]));
        const expected = atlas.holdout.find(row => row.site === 1 && row.target === source);
        // Python aggregates the whole central region, while the lab excludes
        // cells where both heights are under the sea. This site is inland.
        for (const name of Object.keys(scores)) {
            const python = expected[name === 'learned' ? 'decoder' : name].mae;
            if (Math.abs(scores[name].mae - python) > 0.008) {
                throw new Error(`${name} does not match the fitted reference: ${scores[name].mae} vs ${python}`);
            }
        }
        return { source, baselineMs, timings, scores };
    });
    console.log(JSON.stringify(await read(), null, 2));
    if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });
    await page.select('#mode', 'change');
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-error.png'), fullPage: true });
    await page.select('#decoder', 'upsampled64');
    await page.select('#source', 'runevision');
    await page.click('#run');
    await page.waitForFunction(() => window.terrainDetailLab?.source === 'runevision');
    console.log(JSON.stringify(await read(), null, 2));
    console.log(JSON.stringify(await page.evaluate(() => window.terrainDetailBench()), null, 2));
    if (process.argv.includes('--all')) {
        const all = await page.evaluate(() => window.terrainDetailEvaluate());
        const summary = {};
        for (const target of ['teacher', 'runevision']) {
            summary[target] = {};
            const regions = all.filter(r => r.target === target);
            for (const method of Object.keys(regions[0].scores)) {
                const stats = regions.map(r => r.scores[method]);
                summary[target][method] = Object.fromEntries(Object.keys(stats[0]).map(metric => {
                    const values = stats.map(s => s[metric]).filter(s => s !== null);
                    return [metric, values.length ? values.reduce((sum, x) => sum + x, 0) / values.length : null];
                }));
            }
        }
        console.log(JSON.stringify(summary, null, 2));
    }
    if (errors.length) throw new Error(errors.join('\n'));
} finally {
    await browser.close();
}
