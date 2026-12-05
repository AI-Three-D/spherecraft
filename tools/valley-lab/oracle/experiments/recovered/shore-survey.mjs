import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { launchTerrainLab, labUrl } from '/Users/okkokauhanen/work/sphere/spherecraft/tools/neural-terrain/browser.mjs';

const source = '/private/tmp/spherecraft-spawn/outer-32km/lakes.json';
const site = JSON.parse(await readFile(source, 'utf8'));
const output = '/private/tmp/spherecraft-spawn/shore-survey';
const patches = [{ name: 'lake6', x: 11456, y: -6176 }, { name: 'lake18', x: -2208, y: 4400 }];
await mkdir(output, { recursive: true });
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const result = await page.evaluate(async ({ site, patches }) => {
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        const device = await adapter.requestDevice();
        const sampler = await createValleySampler(device);
        sampler.prepare(site, 3, 16384);
        const lakes = await sampler.lakes();
        const radians = Math.PI / 180;
        const a = site.lat * radians, b = site.lon * radians;
        const center = [Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)];
        const east = [-Math.sin(b), 0, Math.cos(b)];
        const north = [-Math.sin(a) * Math.cos(b), Math.cos(a), -Math.sin(a) * Math.sin(b)];
        const size = 129, spacing = 2, half = (size - 1) / 2;
        const outputs = [];
        for (const { name, x, y } of patches) {
            const directions = new Float32Array(size * size * 4);
            for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
                const u = (x + (i - half) * spacing) / sampler.radius;
                const v = (-y + (half - j) * spacing) / sampler.radius;
                const inv = 1 / Math.hypot(1, u, v), at = (j * size + i) * 4;
                for (let k = 0; k < 3; k++) directions[at + k] = (center[k] + east[k] * u + north[k] * v) * inv;
            }
            const values = await sampler.read(directions);
            const bytes = new Uint8Array(values.buffer);
            let data = '';
            for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
            outputs.push({ name, x, y, spacing, size, data: btoa(data) });
        }
        return { lakes: lakes.length, radius: sampler.radius, outputs };
    }, { site, patches });
    for (const { name, data, ...meta } of result.outputs) {
        await writeFile(`${output}/${name}.f32`, Buffer.from(data, 'base64'));
        await writeFile(`${output}/${name}.json`, JSON.stringify(meta, null, 2) + '\n');
    }
    console.log({ lakes: result.lakes, radius: result.radius, patches: result.outputs.length });
} finally {
    await browser.close();
}
