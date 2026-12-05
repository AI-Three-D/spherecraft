import process from 'node:process';
import { Buffer } from 'node:buffer';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from './browser.mjs';
import { PATCH_SIZE } from '../../neural_terrain_lab/sites.js';
import { MODEL_SPACING } from '../../neural_terrain_lab/landscape.js';

const [destination, patchFlag, ...patchArgs] = process.argv.slice(2);
if (!destination) throw new Error('Provide the dataset directory.');
await mkdir(destination, { recursive: true });
let regions = JSON.parse(await readFile(new URL('./regions.json', import.meta.url)));
let size = PATCH_SIZE, spacing = MODEL_SPACING;
if (patchFlag) {
    const [lat, lon, n, metres] = patchArgs.map(Number);
    if (patchFlag !== '--patch' || patchArgs.length !== 4 || ![lat, lon, metres].every(Number.isFinite)
        || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !Number.isInteger(n) || n < 17 || n > 1025 || metres <= 0) {
        throw new Error('Use --patch LAT LON GRID_SIZE SPACING_METRES. Grid size must be 17 to 1025.');
    }
    regions = { custom: [{ lat, lon }] };
    size = n;
    spacing = metres;
}
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const metadata = await page.evaluate(async () => {
        const { createLabDevice, createPlanetSampler, patchDirections } = await import('/neural_terrain_lab/gpu.js');
        const { device, adapter } = await createLabDevice();
        const sampler = await createPlanetSampler(device);
        window.collectPatch = async (site, baseline) => {
            const { heights } = await sampler.sample(patchDirections(site, sampler.radius), { baseline });
            const bytes = new Uint8Array(heights.buffer);
            let binary = '';
            for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
            return btoa(binary);
        };
        return { adapter, radius: sampler.radius, seaLevel: sampler.seaLevel };
    });
    for (const [split, sites] of Object.entries(regions)) {
        for (const [i, site] of sites.entries()) {
            const name = `${split}-${i}`;
            const patch = { ...site, size, spacing };
            const grid = await page.evaluate(p => window.collectPatch(p, false), patch);
            await writeFile(join(destination, `${name}.f32`), Buffer.from(grid, 'base64'));
            if (split === 'holdout') {
                const baseline = await page.evaluate(p => window.collectPatch(p, true), patch);
                await writeFile(join(destination, `${name}-runevision.f32`), Buffer.from(baseline, 'base64'));
            }
            console.log(name, site.lat, site.lon);
        }
    }
    await writeFile(join(destination, 'metadata.json'), JSON.stringify({
        ...metadata, size, spacing, regions,
    }, null, 2));
} finally {
    await browser.close();
}
