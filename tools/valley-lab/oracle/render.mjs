import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { launchTerrainLab, labUrl } from '../../neural-terrain/browser.mjs';

const [work, output, ...selected] = process.argv.slice(2);
if (!work || !output) throw new Error('Usage: render.mjs PREPARED_TERRAIN OUTPUT [SERIES...]');
const metrics = JSON.parse(await readFile(join(work, 'metrics.json'), 'utf8'));
if (selected.some(key => !Object.hasOwn(metrics.series, key))) throw new Error('Unknown terrain series');
await mkdir(output, { recursive: true });
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1600, height: 900, deviceScaleFactor: 1 });
    await page.goto(new URL('probe.html', labUrl).href);
    await page.exposeFunction('oracleHeightField', async key => {
        if (!Object.hasOwn(metrics.series, key)) throw new Error('Unknown terrain series');
        const source = metrics.series[key].source ?? key;
        if (!Object.hasOwn(metrics.series, source)) throw new Error('Unknown terrain data source');
        return (await readFile(join(work, `${source}.f32`))).toString('base64');
    });
    await page.evaluate(async ({ biome, radius, siteId, groundPose, detailFocus, overviewWidth }) => {
        const { makeValleyRenderer } = await import('/valley_lab/render.js');
        const { INPUT_FLOATS } = await import('/valley_lab/guide.js');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter) throw new Error('No WebGPU adapter');
        const device = await adapter.requestDevice();
        let gpuError;
        device.addEventListener('uncapturederror', event => { gpuError = event.error.message; });
        document.body.replaceChildren();
        document.body.style.margin = '0';
        const canvas = document.createElement('canvas');
        document.body.append(canvas);
        const viewport = (await makeValleyRenderer(device, biome, radius))(canvas);
        window.drawOracle = async ({ key, size, spacing, matchedGroundPose, matchedDetailFocus }) => {
            const data = Uint8Array.from(atob(await window.oracleHeightField(key)), c => c.charCodeAt(0));
            const values = new Float32Array(data.buffer);
            if (values.length !== size ** 2 * 5) throw new Error('Invalid render grid length');
            const input = new Float32Array(size ** 2 * INPUT_FLOATS);
            const heights = new Float32Array(size ** 2);
            for (let i = 0; i < heights.length; i++) {
                const from = i * 5, to = i * INPUT_FLOATS;
                heights[i] = values[from];
                input[to + 2] = values[from + 1];
                input[to + 14] = values[from + 2];
                input[to + 13] = values[from + 3];
                input[to + 6] = values[from + 4];
            }
            viewport.set({ size, spacing, halo: 1, input: { values: input, style: new Uint8Array(heights.length) },
                flow: { paths: [] } }, heights);
            const sample = (x, z) => heights[(Math.round(z / spacing) + (size - 1) / 2) * size +
                Math.round(x / spacing) + (size - 1) / 2];
            const lakeDistrict = siteId === 'lakes';
            const gamePoses = { lakes: [-.2, 1360, -1780, 1230], coast: [-1.5, 2450, 500, -280],
                lowland: [1.8, 2400, 400, 0], plateau: [1.85, 2800, 200, 0] };
            const poses = { proto: groundPose ?? gamePoses[siteId] ?? [2.5, 2950, 250, 200], earth: [-.8, 2440, 850, 0],
                'earth-verdon': [-.42, 2100, 700, -180], 'earth-canyonlands': [1.8, 2200, -180, 0],
                'earth-badlands': [1.59, 1200, -1310, 100], 'earth-annecy': [-1.68, 2450, 540, -320],
                'earth-big-sur': [-1.5, 2400, 570, -290], 'earth-powder': [-1.3, 1900, 200, 100],
                'earth-geiranger': [-1.9, 2700, 560, 230] };
            const camera = ([yaw, range, x, z, clearance]) => ({
                    range, yaw,
                    eyeHeight: sample(x + Math.sin(yaw) * range, z + Math.cos(yaw) * range) +
                        (clearance ?? (key === 'earth-badlands' ? 90 : lakeDistrict ? 170 : 130)),
                    focus: [x, sample(x, z) + (key === 'earth-badlands' || lakeDistrict ? 20 : 60), z],
            });
            if (Object.hasOwn(poses, key)) {
                window.oracleGroundPose = camera(poses[key]);
            }
            const pose = matchedGroundPose ? camera(matchedGroundPose) : window.oracleGroundPose;
            window.drawOracleView = async name => {
                const overhead = name === 'overhead' || name === 'detail' || name === 'overview';
                canvas.style.width = name === 'overview' ? '900px' : overhead ? '760px' : '1200px';
                canvas.style.height = name === 'overview' ? '900px' : overhead ? '760px' : '720px';
                const current = name === 'massif' ? camera(gamePoses.lakes) : pose;
                const view = { ...current, overhead, material: overhead ? 0 : 1, water: true, paths: false,
                    mapWidth: name === 'overview' ? overviewWidth : name === 'detail' ? 4300 : 8192 };
                const centre = matchedDetailFocus ?? detailFocus;
                if (overhead) view.focus = name === 'detail' && centre ? [centre[0], 0, centre[1]] : [0, 0, 0];
                viewport.render(view);
                await device.queue.onSubmittedWorkDone();
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                if (gpuError) throw new Error(gpuError);
            };
        };
    }, { biome: metrics.biome, radius: metrics.radius, siteId: metrics.siteId, groundPose: metrics.groundPose,
        detailFocus: metrics.detailFocus, overviewWidth: metrics.overviewWidth });
    const canvas = await page.$('canvas');
    const keys = ['proto', ...(selected.length ? selected : Object.keys(metrics.series)).filter(key => key !== 'proto')];
    const views = ['overhead', 'detail', 'ground'];
    if (metrics.massifView) views.push('massif');
    if (metrics.overviewWidth) views.push('overview');
    for (const key of keys) {
        await page.evaluate(options => window.drawOracle(options), {
            key, ...metrics.series[key].render, matchedGroundPose: metrics.series[key].groundPose,
            matchedDetailFocus: metrics.series[key].detailFocus,
        });
        if (selected.length && !selected.includes(key)) continue;
        for (const name of metrics.series[key].views ?? views) {
            await page.evaluate(view => window.drawOracleView(view), name);
            await canvas.screenshot({ path: join(output, `${key}-${name}.jpg`), type: 'jpeg', quality: 91 });
        }
        console.log(`Rendered ${key}`);
    }
    if (errors.length) throw new Error(errors.join('\n'));
    if (metrics.section) await copyFile(join(work, metrics.section), join(output, metrics.section));
    await writeFile(join(output, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
} finally {
    await browser.close();
}
