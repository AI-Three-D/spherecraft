// One bounded global terrain-cut diagnostic; no water or rivers are created.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { breachAuthored } from './breachAuthored.js';
import { routeAuthoredSnapshot } from './authoredFlow.js';

const [input, output, cutArg = '64'] = process.argv.slice(2);
const maxCutM = Number(cutArg);
if (!input || !output || !Number.isFinite(maxCutM) || maxCutM < 0) throw new Error('Use INPUT OUTPUT [MAX_CUT_M]');
const sha = b => createHash('sha256').update(b).digest('hex');
const manifestBytes = await readFile(join(input, 'manifest.json'));
const manifest = JSON.parse(manifestBytes), fields = {};
for (const [name, expected] of Object.entries(manifest.filesSHA256)) {
    const bytes = await readFile(join(input, name));
    if (sha(bytes) !== expected) throw new Error(`Corrupt source field ${name}`);
    fields[name] = bytes;
}
const f32 = name => {const b = fields[name]; return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset+b.byteLength));};
const height = f32('height.f32'), runoff = f32('runoff.f32'), waterLevel = f32('stage.f32'), waterKind = fields['kind.u8'];
const start = performance.now();
const proposal = breachAuthored({N: manifest.faceSize, height, waterKind, waterLevel, maxCutM,
    seaLevelM: manifest.seaLevelM ?? null});
const breachSeconds = (performance.now()-start)/1000;
const routed = routeAuthoredSnapshot({N: manifest.faceSize, radiusM: manifest.radiusM,
    height: proposal.height, runoff, waterKind, waterLevel});
const bySink = [0, 0, 0];
for (let i = 0; i < waterKind.length; i++) if (routed.receivers[i] < 0) bySink[waterKind[i]] += routed.discharge[i];
const residual = Math.abs(routed.summary.totalSourceM3PerYear - routed.summary.sinkDischargeM3PerYear);
if (residual > 1e-10 * Math.max(1, routed.summary.totalSourceM3PerYear)) throw new Error('Flow conservation failure');
await mkdir(output, {recursive: false});
const heightBytes = Buffer.from(proposal.height.buffer), receiverBytes = Buffer.from(routed.receivers.buffer), qBytes = Buffer.from(routed.discharge.buffer);
await writeFile(join(output, 'height.f64'), heightBytes);
await writeFile(join(output, 'receiver.i32'), receiverBytes);
await writeFile(join(output, 'discharge.f64'), qBytes);
const paths = ['tools/planet-solve/runBreachAuthored.mjs', 'tools/planet-solve/breachAuthored.js',
    'tools/planet-solve/authoredFlow.js', 'core/world/hydrology/waterGraph.js'];
const sourceSHA256 = Object.fromEntries(await Promise.all(paths.map(async path => [path, sha(await readFile(path))])));
const summary = {scope: 'experimental terrain proposal; static flow, supplied lakes terminal, no rivers generated',
    N: manifest.faceSize, radiusM: manifest.radiusM, maxCutM, inputManifestSHA256: sha(manifestBytes), sourceSHA256,
    filesSHA256: {'height.f64': sha(heightBytes), 'receiver.i32': sha(receiverBytes), 'discharge.f64': sha(qBytes)},
    breach: proposal.summary, routing: routed.summary, sinkFlowM3PerYear: {dry: bySink[0], lake: bySink[1], ocean: bySink[2]},
    conservationAbsoluteErrorM3PerYear: residual, breachSeconds, seconds: (performance.now()-start)/1000,
    peakRssMiB: process.memoryUsage.rss()/1024**2};
await writeFile(join(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
