// Re-sample the same sphere positions using a differently centred lake-table
// request, comparing stable keys and water/terrain fields with a saved survey.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { faceUVToDir } from '../../core/world/hydrology/waterGraph.js';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const [folder, output, ...names] = process.argv.slice(2);
if (!folder || !output || !names.length) throw new Error('Use SURVEY_DIR OUTPUT_JSON BLOCK...');
const report = JSON.parse(await readFile(join(folder, 'report.json'), 'utf8'));
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    await page.goto(new URL('probe.html', labUrl).href);
    const info = await page.evaluate(async () => {
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        const sampler = await createValleySampler(await adapter.requestDevice());
        window.resampleWater = async ({centre, radius, directions}) => {
            sampler.prepareArea(centre, radius);
            const data = await sampler.read(new Float32Array(directions));
            const keys = sampler.lakeRecordKeys();
            return { data: Array.from(data), keys };
        };
        return {radius: sampler.radius, seaLevel: sampler.seaLevel};
    });
    if (info.radius !== report.radius || info.seaLevel !== report.seaLevel) throw new Error('world mismatch');
    const results = [];
    for (const name of names) {
        const item = report.blocks.find(b => b.name === name);
        if (!item) throw new Error(`Missing block ${name}`);
        const meta = JSON.parse(await readFile(join(folder, `${name}.json`), 'utf8'));
        const bytes = await readFile(join(folder, `${name}.f32`));
        const old = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset+bytes.byteLength));
        const slots = new Map(meta.keys);
        const count = old.length / 13;
        const picked = [];
        for (let i = 0; i < count; i++) {
            const wet = old[13*i+4] >= 0 && old[13*i+3] < 1 && old[13*i+1] < old[13*i+2];
            if (i % 23 === 0 || wet) picked.push(i);
        }
        const centre = faceUVToDir(item.face, (item.x0+item.x1+1)/(2*item.N), (item.y0+item.y1-1)/(2*item.N));
        const directions = [];
        let radius = 0;
        const w = item.x1-item.x0, s = item.S;
        for (const index of picked) {
            const cell = Math.floor(index/(s*s)), sub = index%(s*s);
            const x = item.x0+(cell%w)+(sub%s+.5)/s;
            const y = item.y0+Math.floor(cell/w)+(Math.floor(sub/s)+.5)/s;
            const d = faceUVToDir(item.face, x/item.N, y/item.N);
            directions.push(...d, 0);
            const dot = Math.min(1, Math.max(-1, d.reduce((v, a, k) => v+a*centre[k], 0)));
            radius = Math.max(radius, Math.acos(dot)*info.radius);
        }
        const result = await page.evaluate(input => window.resampleWater(input), {centre, radius: radius+100, directions});
        const currentSlots = new Map(result.keys);
        let maxHeight = 0, maxStage = 0, ownerMismatch = 0, waterMismatch = 0;
        const kind = d => d[1] <= info.seaLevel ? 2 : d[4] >= 0 && d[3] < 1 && d[1] < d[2] ? 1 : 0;
        for (let j = 0; j < picked.length; j++) {
            const a = old.subarray(13*picked[j], 13*picked[j]+13), b = result.data.slice(13*j, 13*j+13);
            maxHeight = Math.max(maxHeight, Math.abs(a[1]-b[1]));
            if (kind(a) !== kind(b)) waterMismatch++;
            if (kind(a) === 1 && kind(b) === 1) {
                maxStage = Math.max(maxStage, Math.abs(a[2]-b[2]));
                if (slots.get(a[4]) !== currentSlots.get(b[4])) ownerMismatch++;
            }
        }
        results.push({name, samples: picked.length, maxAuthoredHeightDifferenceM: maxHeight,
            maxLakeStageDifferenceM: maxStage, waterKindMismatches: waterMismatch, lakeOwnerMismatches: ownerMismatch});
    }
    await writeFile(output, JSON.stringify({scope: 'independent lake-table request on identical sampled positions', results}, null, 2));
    console.log(JSON.stringify(results, null, 2));
} finally {
    await browser.close();
}
