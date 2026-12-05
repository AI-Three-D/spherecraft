import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { launchTerrainLab, labUrl } from '../../neural-terrain/browser.mjs';

const [output] = process.argv.slice(2);
if (!output?.endsWith('.f32')) throw new Error('Usage: profile.mjs OUTPUT.f32');
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const result = await page.evaluate(async () => {
        const { createLabDevice } = await import('/neural_terrain_lab/gpu.js');
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const { createValleyFilters } = await import('/valley_lab/filters.js');
        const { prepareCatchments, prepareInput, SOURCE_FLOATS } = await import('/valley_lab/guide.js');
        const { PRESETS } = await import('/valley_lab/presets.js');
        const site = (await fetch('/valley_lab/sites.json').then(value => value.json())).find(item => item.id === 'alpine');
        const { device } = await createLabDevice();
        const errors = [];
        device.addEventListener('uncapturederror', event => errors.push(event.error.message));
        const [sampler, solve] = await Promise.all([createValleySampler(device), createValleyFilters(device)]);
        const sampleGrid = async (size, spacing) => {
            const directions = sampler.prepare(site, size, spacing);
            const samples = new Float32Array(size ** 2 * SOURCE_FLOATS);
            for (let start = 0; start < size ** 2; start += 65536) {
                const end = Math.min(size ** 2, start + 65536);
                const output = await sampler.read(directions.subarray(start * 4, end * 4));
                samples.set(output, start * SOURCE_FLOATS);
            }
            return { samples, size, spacing, seaLevel: sampler.seaLevel };
        };
        const coarse = await sampleGrid(641, 32);
        const fine = await sampleGrid(1025, 16);
        const flow = prepareCatchments(coarse, 2, { rounds: 16, fitBanks: true, irregular: true });
        const input = prepareInput(fine, flow);
        const result = await solve(input, {
            method: 'screened', finest: .48, seaLevel: sampler.seaLevel, knobs: PRESETS.gorges,
        });
        if (errors.length) throw new Error(errors.join('\n'));
        const bytes = new Uint8Array(result.heights.buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return btoa(binary);
    });
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, Buffer.from(result, 'base64'));
} finally {
    await browser.close();
}
