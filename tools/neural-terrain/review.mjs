import process from 'node:process';
import { launchTerrainLab, labUrl } from './browser.mjs';

const browser = await launchTerrainLab();
const screenshot = process.argv[2];
try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', message => {
        if (message.type() === 'error' && !message.text().includes('favicon')) console.error(message.text());
    });
    await page.goto(labUrl, { waitUntil: 'domcontentloaded' });
    const waitReady = async () => {
        try {
            await page.waitForFunction(() => window.neuralTerrainLab, { timeout: 20000 });
        } catch (error) {
            throw new Error(`Lab failed to load. ${await page.$eval('#status', el => el.textContent)} ${errors.join('; ')}`, { cause: error });
        }
    };
    const read = () => page.evaluate(() => {
        const { timing, scores, guide, sediment, result, site } = window.neuralTerrainLab;
        return { site, timing, scores, guide: guide.scores, sediment, basins: result.teacher.basins.length };
    });
    await waitReady();
    const parity = await page.evaluate(async () => {
        const { createGrid, drainage, MODEL_SPACING, DEFAULT_AGE } = await import('/neural_terrain_lab/landscape.js');
        const { createPredictor, terrainFeatures, FEATURE_COUNT, setAge } = await import('/neural_terrain_lab/model.js');
        const model = await fetch('/neural_terrain_lab/model-v3.json').then(response => response.json());
        const { proto, student } = window.neuralTerrainLab.result;
        const size = Math.sqrt(proto.height.length);
        const grid = createGrid(size, MODEL_SPACING, window.neuralTerrainLab.seaLevel);
        const input = terrainFeatures(grid, proto.height, drainage(grid, proto.height, undefined, true));
        setAge(input, DEFAULT_AGE);
        const evaluate = createPredictor(model), output = new Float32Array(2);
        let maxError = 0;
        for (let i = 0; i < grid.count; i++) {
            evaluate(input, i * FEATURE_COUNT, output, 0);
            maxError = Math.max(maxError, Math.abs(proto.height[i] + output[0] - student.height[i]));
        }
        return maxError;
    });
    if (parity > 0.005) throw new Error(`CPU and GPU predictions differ by up to ${parity} m.`);
    console.log(JSON.stringify(await read(), null, 2));
    if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });
    await page.select('#mode', 'guide');
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-rivers.png'), fullPage: true });
    await page.select('#baselineMode', 'proto');
    await page.select('#site', '5');
    await page.click('#run');
    await page.waitForFunction(() => window.neuralTerrainLab?.site.name === 'Coastal foothills');
    console.log(JSON.stringify(await read(), null, 2));
    await page.select('#age', '0');
    await page.click('#run');
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Zero years of erosion');
    const zero = await read();
    if (zero.scores.student.mae !== 0 || zero.sediment.erodedM3 !== 0) throw new Error('Zero years should keep proto heights.');
    await page.select('#age', '3.2');
    await page.type('#steps', '10000');
    await page.click('#run');
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Evolving terrain'));
    await page.click('#cancel');
    if (!await page.$eval('#run', el => !el.disabled)) throw new Error('Cancel should re-enable the run button.');
    if (errors.length) throw new Error(errors.join('\n'));
} finally {
    await browser.close();
}
