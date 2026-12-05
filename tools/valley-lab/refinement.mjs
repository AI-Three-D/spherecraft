import process from 'node:process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const [output, siteId = ''] = process.argv.slice(2);
if (!output) throw new Error('Usage: refinement.mjs OUTPUT [SITE_ID]');
await mkdir(output, { recursive: true });
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const results = await page.evaluate(async siteId => {
        const { createLabDevice } = await import('/neural_terrain_lab/gpu.js');
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const { createStudy } = await import('/valley_lab/study.js');
        const { createValleyFilters } = await import('/valley_lab/filters.js');
        const { shapeMetrics, compareHeights } = await import('/valley_lab/measure.js');
        const { cropInput, prepareInput, refineStations } = await import('/valley_lab/guide.js');
        const { createReachProjector, reachIndex } = await import('/valley_lab/projection.js');
        const sites = await fetch('/valley_lab/sites.json').then(response => response.json());
        const { device, adapter } = await createLabDevice();
        const errors = [];
        device.addEventListener('uncapturederror', e => errors.push(e.error.message));
        const [sampler, solve, prepare] = await Promise.all([
            createValleySampler(device), createValleyFilters(device), createReachProjector(device),
        ]);
        const report = { adapter, sites: {} };
        for (const site of sites) {
            if (siteId && site.id !== siteId) continue;
            const study = await createStudy(sampler, site, undefined, { rounds: 16, fitBanks: true });
            const config = { method: 'hybrid', seaLevel: study.seaLevel, steps: 4 };
            const standard = await solve(study.input, config);
            const flow = refineStations(study.flow, study.fine);
            const refinedStudy = { ...study, flow, input: prepareInput(study.fine, flow) };
            const refined = await solve(refinedStudy.input, config);
            const bare = prepareInput(study.fine, flow, { project: false });
            const index = reachIndex(flow);
            const indexStart = performance.now();
            const projector = prepare(index);
            const indexUploadMs = performance.now() - indexStart;
            const size = 185, x = (study.size - size) / 2, y = x;
            const input = cropInput(bare, x, y, size);
            const begin = performance.now();
            const resident = await projector.project(input, 5);
            const streamed = await solve(resident, { ...config, repeats: 4 });
            const combinedWallMs = performance.now() - begin;
            const reference = await solve(cropInput(refinedStudy.input, x, y, size), config);
            const paired = await projector.project(cropInput(bare, x + 37, y + 43, size));
            const fixed = await solve(paired, config);
            let shared = 0, difference = 0, max = 0;
            const h = streamed.halo;
            for (let iy = h + 43; iy < size - h; iy++) {
                for (let ix = h + 37; ix < size - h; ix++) {
                    const differenceM = Math.abs(streamed.heights[iy * size + ix] - fixed.heights[(iy - 43) * size + ix - 37]);
                    shared++;
                    difference += Number(differenceM !== 0);
                    max = Math.max(max, differenceM);
                }
            }
            report.sites[site.id] = {
                standard: shapeMetrics(study, standard.heights), refined: shapeMetrics(refinedStudy, refined.heights),
                refinedOnOriginalRoute: shapeMetrics(study, refined.heights), stations: flow.stations,
                projection: {
                    uploadMs: indexUploadMs, buildMs: index.prepareMs, bytes: index.bytes, geometryOnlyBytes: index.geometry.byteLength,
                    dispatchMs: resident.gpuMs, wallMs: resident.wallMs, filterMs: streamed.gpuMs, combinedWallMs,
                    side: size, noGuidePrepMs: bare.prepMs, cpuSourcePrepMs: refinedStudy.input.prepMs,
                    errorVsCpu: compareHeights(streamed.heights, reference.heights, size, h),
                    overlap: { shared, difference, max },
                },
            };
            resident.destroy();
            paired.destroy();
            projector.destroy();
        }
        if (errors.length) throw new Error(errors.join('\n'));
        return report;
    }, siteId);
    await writeFile(join(output, 'refinement.json'), JSON.stringify(results, null, 2) + '\n');
    for (const [id, row] of Object.entries(results.sites)) {
        console.log(id, row.stations, row.standard.lowerSideShare, row.refined.lowerSideShare, row.projection);
    }
} finally {
    await browser.close();
}
