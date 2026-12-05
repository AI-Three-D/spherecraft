import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { parseArgs } from 'node:util';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    origin: { type: 'string' },
    'table-width': { type: 'string' },
} });
const [out, selection = '', sizeArg = '641', spacingArg = '32'] = positionals;
if (!out || positionals.length > 4) {
    throw new Error('Usage: collect.mjs OUTPUT [SITE_ID] [SIZE] [SPACING_METRES] [--origin=SOUTH,EAST] [--table-width METRES]');
}
const size = Number(sizeArg), spacing = Number(spacingArg);
if (!Number.isInteger(size) || size < 3 || size % 2 === 0 || !Number.isFinite(spacing) || spacing <= 0) {
    throw new Error('Use an odd grid size and positive spacing.');
}
const originSouthEastM = values.origin?.split(',').map(Number);
const tableWidth = Number(values['table-width'] ?? 0);
if (originSouthEastM && (originSouthEastM.length !== 2 || !originSouthEastM.every(Number.isFinite))) {
    throw new Error('The origin requires two finite south and east offsets in metres.');
}
if (!Number.isFinite(tableWidth) || tableWidth < 0) throw new Error('Use a nonnegative lake table width.');
const sites = JSON.parse(await readFile(new URL('../../valley_lab/sites.json', import.meta.url)))
    .filter(site => !selection || site.id === selection);
if (!sites.length) throw new Error('Unknown site.');
await mkdir(out, { recursive: true });
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    page.setDefaultTimeout(120000);
    page.on('console', message => {
        if (message.type() === 'error' || message.type() === 'warn') console.error(message.text());
    });
    await page.goto(new URL('probe.html', labUrl).href);
    const meta = await page.evaluate(async () => {
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        const device = await adapter.requestDevice();
        device.addEventListener('uncapturederror', e => console.error(e.error.message));
        const sampler = await createValleySampler(device);
        let directions;
        window.prepareValley = async (site, size, spacing, tableWidth) => {
            if (tableWidth) sampler.prepare({ ...site, originSouthEastM: [0, 0] }, 3, tableWidth / 2);
            directions = sampler.prepare(site, size, spacing);
            return (await sampler.lakes()).length;
        };
        window.readValley = async (lo, hi) => {
            const output = await sampler.read(directions.subarray(lo * 4, hi * 4));
            const bytes = new Uint8Array(output.buffer);
            let data = '';
            for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
            return btoa(data);
        };
        return { radius: sampler.radius, seaLevel: sampler.seaLevel, worldFingerprint: sampler.worldFingerprint,
            biome: sampler.biome, adapter: adapter.info.architecture };
    });
    for (const record of sites) {
        const site = originSouthEastM ? { ...record, originSouthEastM } : record;
        const start = performance.now();
        const active = await page.evaluate(({ site, size, spacing, tableWidth }) => window.prepareValley(site, size, spacing, tableWidth),
            { site, size, spacing, tableWidth });
        const rows = [];
        for (let lo = 0; lo < size ** 2; lo += 24576) {
            const bytes = await page.evaluate((a, b) => window.readValley(a, b), lo, Math.min(size ** 2, lo + 24576));
            rows.push(Buffer.from(bytes, 'base64'));
        }
        const data = Buffer.concat(rows);
        const samplingSeconds = (performance.now() - start) / 1000;
        await writeFile(join(out, `${site.id}.f32`), data);
        await writeFile(join(out, `${site.id}.json`), JSON.stringify({ ...meta, ...site, size, spacing, active, samplingSeconds }, null, 2));
        console.log(`${site.id} ${active} active lake records ${samplingSeconds.toFixed(1)} s`);
    }
} finally {
    await browser.close();
}
