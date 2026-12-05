// Survey the game's authored lake table on cube-face subcells. This is an
// experimental measurement: finite sub-sampling can miss small lakes and does
// not decide coarse lake connectivity or turn solver depressions into water.
// Usage: node sampleAuthoredWater.mjs OUT [N=206] [SUBSAMPLES=2] [BLOCK=16] [MAX_BLOCKS=all] [--resume]
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const [out, nArg = '206', subArg = '2', blockArg = '16', maxArg = '0', resume] = process.argv.slice(2);
const [N, S, block, limit] = [nArg, subArg, blockArg, maxArg].map(Number);
if (!out || (resume && resume !== '--resume') || ![N, S, block, limit].every(Number.isInteger) || N < 2 || S < 1 || S > 8 || block < 1 || block > N || limit < 0) {
    throw new Error('Use OUT [N>=2] [SUBSAMPLES=1..8] [BLOCK=1..N] [MAX_BLOCKS>=0]');
}
if (!resume) await mkdir(out, { recursive: false });
const sourcePaths = [
    'tools/planet-solve/sampleAuthoredWater.mjs', 'valley_lab/sample.js',
    'core/world/terrain-generator/lakeTable.js', 'templates/terrain-shaders/features/featureLakeCells.wgsl.js',
    'core/world/hydrology/waterGraph.js',
];
const sha = data => createHash('sha256').update(data).digest('hex');
const sources = Object.fromEntries(await Promise.all(sourcePaths.map(async path => [path, sha(await readFile(path))])));
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    page.setDefaultTimeout(300000);
    page.on('console', m => { if (['error', 'warn'].includes(m.type())) console.error('[page]', m.text()); });
    await page.goto(new URL('probe.html', labUrl).href);
    const info = await page.evaluate(async () => {
        const { createValleySampler } = await import('/valley_lab/sample.js');
        const { faceUVToDir } = await import('/core/world/hydrology/waterGraph.js');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        const device = await adapter.requestDevice();
        device.addEventListener('uncapturederror', e => console.error(e.error.message));
        const sampler = await createValleySampler(device);
        window.surveyBlock = async ({ N, S, face, x0, x1, y0, y1 }) => {
            const centre = faceUVToDir(face, (x0+x1)/(2*N), (y0+y1)/(2*N));
            let radiusM = 0;
            for (const x of [x0, x1]) for (const y of [y0, y1]) {
                const dir = faceUVToDir(face, x/N, y/N);
                const dot = Math.min(1, Math.max(-1, dir.reduce((a, v, k) => a + v*centre[k], 0)));
                radiusM = Math.max(radiusM, Math.acos(dot) * sampler.radius);
            }
            if (2 * radiusM > 32800) throw new Error('Survey block exceeds the 32.8 km cap');
            // ensureArea covers the entire cap, not just cell centres.
            const before = sampler.lakeSurveyStats();
            sampler.prepareArea(centre, radiusM + 1);
            const after = sampler.lakeSurveyStats();
            if ((after.evictedRecent ?? 0) !== (before.evictedRecent ?? 0)) {
                throw new Error('Lake table evicted records needed by this survey block');
            }
            const dirs = new Float32Array((x1-x0)*(y1-y0)*S*S*4);
            let p = 0;
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
                for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
                    const dir = faceUVToDir(face, (x+(sx+.5)/S)/N, (y+(sy+.5)/S)/N);
                    dirs.set([...dir, 0], p); p += 4;
                }
            }
            const samples = await sampler.read(dirs);
            const records = await sampler.lakes();
            if (records === null) throw new Error('Lake record read was not completed');
            const used = new Set();
            for (let i = 4; i < samples.length; i += 13) if (samples[i] >= 0) used.add(samples[i]);
            const keys = sampler.lakeRecordKeys().filter(([slot]) => used.has(slot));
            if (keys.length !== used.size) throw new Error('A sampled lake record has no stable key');
            const raw = new Uint8Array(samples.buffer);
            let text = '';
            for (let i = 0; i < raw.length; i += 8192) text += String.fromCharCode(...raw.subarray(i, i+8192));
            return { data: btoa(text), records, keys, radiusM, stats: sampler.lakeSurveyStats() };
        };
        return { radius: sampler.radius, seaLevel: sampler.seaLevel, worldFingerprint: sampler.worldFingerprint, biome: sampler.biome,
            adapter: adapter.info.architecture };
    });
    let report = { scope: 'authored lake subcell survey; not yet a global routing authority', N, S, block,
        layout: 'row, column, subrow, subcolumn, 13 float32 bands (valley_lab/sample.js)',
        sourceSHA256: sources, ...info, blocks: [] };
    if (resume) {
        const previous = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
        if (previous.N !== N || previous.S !== S || previous.block !== block || previous.radius !== info.radius ||
            previous.seaLevel !== info.seaLevel || previous.worldFingerprint !== info.worldFingerprint ||
            JSON.stringify(previous.biome) !== JSON.stringify(info.biome) ||
            JSON.stringify(previous.sourceSHA256) !== JSON.stringify(sources)) {
            throw new Error('Cannot resume: world, settings or source fingerprints changed');
        }
        for (const item of previous.blocks) {
            if (sha(await readFile(join(out, `${item.name}.f32`))) !== item.sha256) throw new Error(`Corrupt block ${item.name}`);
            if (!item.metadataSHA256 || sha(await readFile(join(out, `${item.name}.json`))) !== item.metadataSHA256)
                throw new Error(`Corrupt or unsigned block metadata ${item.name}`);
        }
        report = previous;
    }
    const done = new Set(report.blocks.map(item => item.name));
    let completedThisRun = 0;
    outer: for (let face = 0; face < 6; face++) for (let y0 = 0; y0 < N; y0 += block) for (let x0 = 0; x0 < N; x0 += block) {
        if (limit && completedThisRun >= limit) break outer;
        const region = { N, S, face, x0, x1: Math.min(N, x0+block), y0, y1: Math.min(N, y0+block) };
        const name = `face${face}-y${y0}-x${x0}`;
        if (done.has(name)) continue;
        const start = performance.now();
        const result = await page.evaluate(region => window.surveyBlock(region), region);
        const bytes = Buffer.from(result.data, 'base64');
        const expected = (region.x1-x0)*(region.y1-y0)*S*S*13*4;
        if (bytes.length !== expected) throw new Error('Incomplete GPU sample block');
        await writeFile(join(out, `${name}.f32`), bytes);
        const metadata = JSON.stringify({ ...region, records: result.records, keys: result.keys,
            radiusM: result.radiusM, stats: result.stats, sha256: sha(bytes) });
        await writeFile(join(out, `${name}.json`), metadata);
        report.blocks.push({ ...region, name, sha256: sha(bytes), seconds: (performance.now()-start)/1000,
            metadataSHA256: sha(metadata), activeLakeRecords: result.records.length });
        completedThisRun++;
        report.complete = report.blocks.length;
        report.expectedBlocks = 6*Math.ceil(N/block)**2;
        await writeFile(join(out, 'report.json.tmp'), JSON.stringify(report, null, 2));
        await rename(join(out, 'report.json.tmp'), join(out, 'report.json'));
        console.log(`${name}: ${result.records.length} lakes, ${report.blocks.at(-1).seconds.toFixed(1)} s`);
    }
} finally {
    await browser.close();
}
