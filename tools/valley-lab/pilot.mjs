import process from 'node:process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const out = process.argv[2], selection = process.argv[3] ?? '';
if (!out) throw new Error('Usage: pilot.mjs OUTPUT [SITE_ID]');
await mkdir(out, { recursive: true });
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    page.setDefaultTimeout(120000);
    page.on('console', message => { if (['error', 'warning'].includes(message.type())) console.error(message.text()); });
    await page.goto(new URL('probe.html', labUrl).href);
    const result = await page.evaluate(async selection => {
        const { createLabDevice } = await import('/neural_terrain_lab/gpu.js');
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const { createStudy } = await import('/valley_lab/study.js');
        const { createValleyFilters } = await import('/valley_lab/filters.js');
        const { checkOverlap, shapeMetrics, compareHeights } = await import('/valley_lab/measure.js');
        const { PRESETS } = await import('/valley_lab/presets.js');
        const { prepareCatchments, prepareInput, SOURCE_FLOATS } = await import('/valley_lab/guide.js');
        const sites = await fetch('/valley_lab/sites.json').then(response => response.json());
        const { device, adapter } = await createLabDevice();
        const errors = [];
        device.addEventListener('uncapturederror', e => errors.push(e.error.message));
        const [sampler, solve] = await Promise.all([createValleySampler(device), createValleyFilters(device)]);
        const report = { adapter, sites: {} };
        for (const site of sites) {
            if (selection && selection !== site.id) continue;
            const study = await createStudy(sampler, site, undefined, { rounds: 16, fitBanks: true });
            const any = { times: study.times, results: {}, alternatives: {} };
            for (const method of ['raw', 'runev', 'single', 'split', 'droplets', 'profile', 'hybrid', 'screened']) {
                const steps = method === 'droplets' ? 3 : 12;
                const cfg = { method, steps, seaLevel: study.seaLevel, knobs: PRESETS.mapped };
                const { heights, ...time } = await solve(study.input, cfg);
                const metrics = shapeMetrics(study, heights);
                const seam = ['raw', 'runev'].includes(method) ? null : await checkOverlap(solve, study.input, cfg);
                const convergence = ['single', 'split', 'droplets', 'hybrid'].includes(method)
                    ? compareHeights(heights, (await solve(study.input, { ...cfg, steps: steps * 2 })).heights, study.size, study.halo)
                    : null;
                any.results[method] = { metrics, seam, convergence, time };
            }
            const baseCfg = { method: 'hybrid', steps: 12, seaLevel: study.seaLevel, knobs: PRESETS.mapped };
            const alternative = async (name, region, changes, testTile = false) => {
                const cfg = { ...baseCfg, ...changes };
                const { heights, ...timing } = await solve(region.input, cfg);
                any.alternatives[name] = {
                    metrics: shapeMetrics(region, heights), timing,
                    tile: testTile ? await checkOverlap(solve, region.input, cfg) : null,
                };
            };
            const variantStudy = (stride, rounds, fitBanks, soft = true, irregular = false) => {
                const flow = prepareCatchments(study.coarse, stride, { rounds, fitBanks, irregular });
                return { ...study, flow, input: prepareInput(study.fine, flow, { soft }) };
            };
            await alternative('Sampled 64 m', variantStudy(2, 0, false), {});
            await alternative('Evolved 64 m', variantStudy(2, 16, false), {});
            await alternative('Evolved 128 m', variantStudy(4, 16, false), {});
            await alternative('Nearest reach', { ...study, input: prepareInput(study.fine, study.flow, { soft: false }) }, {});
            await alternative('Unpolished', study, { polish: 0 });
            await alternative('Broad only', study, { method: 'profile', depth: 1 }, true);
            await alternative('Broad and floor', study, { depth: 2 }, true);
            await alternative('Four transport steps', study, { steps: 4 }, true);
            await alternative('Fine RuneVision', study, { finest: 0.34 }, true);
            await alternative('Stronger fine RuneVision', study, { finest: 0.7 }, true);
            await alternative('Soft profiles + fine RuneVision', study, { method: 'screened', finest: 0.48 }, true);
            const irregular = variantStudy(2, 16, true, true, true);
            await alternative('Irregular routing + soft profiles', irregular, { method: 'screened', finest: 0.48 }, true);
            await alternative('Stronger droplets', study, { method: 'droplets', steps: 4, years: 380000, dropletSteps: 16 });
            const size = (study.size - 1) / 2 + 1, spacing = study.spacing * 2;
            const samples = new Float32Array(size ** 2 * SOURCE_FLOATS);
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    const from = (y * 2 * study.size + x * 2) * SOURCE_FLOATS;
                    samples.set(study.fine.samples.subarray(from, from + SOURCE_FLOATS), (y * size + x) * SOURCE_FLOATS);
                }
            }
            const input = prepareInput({ samples, size, spacing, seaLevel: study.seaLevel }, study.flow);
            await alternative('16 m working grid', { ...study, input, size, spacing, halo: study.halo / 2 }, {}, true);
            report.sites[site.id] = any;
        }
        if (errors.length) throw new Error(errors.join('\n'));
        return report;
    }, selection);
    await writeFile(join(out, 'pilot.json'), JSON.stringify(result, null, 2) + '\n');
    for (const [site, values] of Object.entries(result.sites)) {
        console.log(site, values.times);
        console.table(Object.fromEntries(Object.entries(values.results).map(([key, { metrics: m, seam, convergence }]) => [key, {
            small: m.relief[0].toFixed(2), medium: m.relief[1].toFixed(2), large: m.relief[2].toFixed(2),
            ringing: m.ringing.toFixed(3), depth: m.depth?.toFixed(1), beside: m.lowerSideShare?.toFixed(2),
            tileMs: seam?.gpuMs?.toFixed(2), seam: seam?.max, stepChange: convergence?.mean.toFixed(2),
        }])));
    }
} finally {
    await browser.close();
}
