// Probe the game's own lake-to-river planner with globally surveyed lake
// records. This is not yet the runtime authority: global planning order differs
// from the game's camera-driven order and the full network is not frozen.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchTerrainLab, labUrl } from '../neural-terrain/browser.mjs';

const [water, output, countArg = '3'] = process.argv.slice(2);
const count = Number(countArg);
if (!water || !output || !Number.isInteger(count) || count < 1) throw new Error('Use AUTHORED_WATER_EXPORT OUTPUT NUM_LAKES');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestBytes = await readFile(join(water, 'manifest.json'));
const manifest = JSON.parse(manifestBytes);
const lakeBytes = await readFile(join(water, 'lakes.json'));
if (sha(lakeBytes) !== manifest.filesSHA256['lakes.json']) throw new Error('Lake records changed');
const lakes = JSON.parse(lakeBytes);
await mkdir(output, {recursive: false});
const browser = await launchTerrainLab();
try {
    const page = await browser.newPage();
    page.setDefaultTimeout(300000);
    page.on('console', m => { if (['error','warn'].includes(m.type())) console.error('[page]', m.text()); });
    await page.goto(new URL('probe.html', labUrl).href);
    const info = await page.evaluate(async lakes => {
        const {createValleySampler} = await import('/valley_lab/sample.js');
        const adapter = await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        const device = await adapter.requestDevice();
        device.addEventListener('uncapturederror', e => console.error(e.error.message));
        const sampler = await createValleySampler(device);
        const planner = sampler.createRiverPlanner();
        window.nativeLakePlan = async () => {
            const encode = v => JSON.parse(JSON.stringify(v, (_k, x) => ArrayBuffer.isView(x) ? Array.from(x) : x));
            const next = lakes.filter(l => !planner.byKey.has(l.key)).sort((a,b) => b.level-a.level)[0];
            if (next && next.shape.extent >= planner.options.minLakeExtentM) {
                const o = planner.options, q = planner._q(next);
                const length = Math.min(o.maxLengthM, Math.max(o.minLengthM, o.lengthPerSqrtQ * Math.sqrt(q)));
                // A whole tile can be sampled past the path; stop before a
                // local flood's conservative diameter exceeds 32.8 km.
                const tileMargin = Math.SQRT2 * o.tileCells * o.cellM + 1024;
                const radiusBound = next.shape.extent + length + tileMargin;
                if (2 * radiusBound > 32800) return {done:0, added:[], stoppedForWindowCap:true,
                    nextKey:next.key, conservativeDiameterM:2*radiusBound, stats:encode(planner.stats),
                    records:encode(planner.recordsFor(new Map(lakes.map((lake,i) => [lake.key,i])), lakes)),
                    elapsedSeconds:0, lakeTableStats:sampler.lakeSurveyStats()};
            }
            const prior = new Set(planner.byKey.keys());
            const began = performance.now();
            const done = await planner.plan(lakes, 1, null);
            const added = [...planner.byKey].filter(([key]) => !prior.has(key)).map(([key,v]) => ({
                key, none:v.none ?? null, failed:Boolean(v.failed), dest:v.dest ?? null,
                lengthM:v.river?.lengthM ?? null, q:v.q ?? null}));
            const idOf = new Map(lakes.map((lake, i) => [lake.key, i]));
            const records = planner.recordsFor(idOf, lakes);
            return {done, added, stats:encode(planner.stats), records:encode(records),
                elapsedSeconds:(performance.now()-began)/1000, lakeTableStats:sampler.lakeSurveyStats()};
        };
        return {radius: sampler.radius, seaLevel: sampler.seaLevel, worldFingerprint: sampler.worldFingerprint,
            adapter: adapter.info.architecture};
    }, lakes);
    if (!manifest.worldFingerprint || info.worldFingerprint !== manifest.worldFingerprint ||
        info.radius !== manifest.radiusM || info.seaLevel !== manifest.seaLevelM) {
        throw new Error('Lake export does not match this world');
    }
    const sources = ['tools/planet-solve/probeNativeRivers.mjs','valley_lab/sample.js',
        'core/world/hydrology/lakeCellRivers.js','core/world/terrain-generator/lakeTable.js',
        'core/world/hydrology/waterGraph.js'];
    const sourceSHA256 = Object.fromEntries(await Promise.all(sources.map(async p => [p, sha(await readFile(p))])));
    const report = {scope:'native planner pilot; global high-to-low order differs from camera-driven runtime',
        lakeManifestSHA256:sha(manifestBytes), sourceSHA256, ...info, requested:count, steps:[]};
    for (let i = 0; i < count; i++) {
        const step = await page.evaluate(() => window.nativeLakePlan());
        const records = JSON.stringify(step.records);
        await writeFile(join(output, 'rivers.json'), records);
        delete step.records;
        step.riversSHA256 = sha(records);
        report.steps.push(step);
        await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
        console.log(`planned ${i+1}/${count}: ${JSON.stringify(step.added)} in ${step.elapsedSeconds.toFixed(1)} s`);
        if (!step.done) break;
    }
} finally {
    await browser.close();
}
