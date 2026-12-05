import process from 'node:process';
import { writeFile } from 'node:fs/promises';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const output = process.argv[2];
if (!output) throw new Error('Usage: uplift.mjs OUTPUT_JSON');
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const report = await page.evaluate(async () => {
        const { createLabDevice } = await import('/neural_terrain_lab/gpu.js');
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const { createStudy } = await import('/valley_lab/study.js');
        const { createValleyFilters } = await import('/valley_lab/filters.js');
        const { compareHeights } = await import('/valley_lab/measure.js');
        const { PRESETS } = await import('/valley_lab/presets.js');
        const { INPUT_FLOATS } = await import('/valley_lab/guide.js');
        const { device } = await createLabDevice();
        const [sampler, solve] = await Promise.all([createValleySampler(device), createValleyFilters(device)]);
        const count = 7200;
        const directions = new Float32Array(count * 4), sites = [];
        for (let i = 0; i < count; i++) {
            const z = 2 * (i + 0.5) / count - 1, phi = (i * 2.399963229728653) % (Math.PI * 2);
            const r = Math.sqrt(1 - z * z);
            directions.set([r * Math.cos(phi), z, r * Math.sin(phi), 0], i * 4);
            sites.push({ lat: Math.asin(z) * 180 / Math.PI, lon: phi * 180 / Math.PI, yaw: 0 });
        }
        const scores = await sampler.surveyTectonics(directions);
        let best = -1, weight = 0;
        for (let i = 0; i < count; i++) {
            const k = i * 4;
            if (scores[k + 2] < 0.99 || scores[k] < 900 || scores[k + 1] <= 0) continue;
            const sum = scores[k + 1] * Math.min(2000, scores[k]);
            if (sum <= weight) continue;
            best = i;
            weight = sum;
        }
        if (best < 0) return { activeMountainSites: 0 };
        const l = scores.subarray(best * 4, best * 4 + 4);
        const study = await createStudy(sampler, { ...sites[best], name: 'Active tectonic belt' }, undefined, { rounds: 16, fitBanks: true });
        const cfg = { method: 'hybrid', seaLevel: study.seaLevel, steps: 4 };
        const results = [];
        for (const uplift of [0, 1, 2]) {
            results.push((await solve(study.input, { ...cfg, knobs: { ...PRESETS.mapped, uplift } })).heights);
        }
        let sum = 0, n = 0, min = Infinity, max = 0;
        const { size, halo, input } = study;
        for (let y = halo; y < size - halo; y++) {
            for (let x = halo; x < size - halo; x++) {
                const i = y * size + x;
                if (input.values[i * INPUT_FLOATS + 3] === 0) continue;
                const d = results[2][i] - results[0][i];
                sum += d; n++; min = Math.min(min, d); max = Math.max(max, d);
            }
        }
        return { surveySamples: count, site: study.site, surveyElevation: l[0], convergence: l[1], meanLift: sum / n, min, max,
            mid: compareHeights(results[0], results[1], size, halo), high: compareHeights(results[0], results[2], size, halo) };
    });
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    console.log(report);
} finally {
    await browser.close();
}
