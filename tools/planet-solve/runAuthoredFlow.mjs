// Run a conservative, single-time drainage snapshot on surveyed game water.
// The output has no visible river mask and all lakes are terminal; it is not
// the complete hierarchical planet authority.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { routeAuthoredSnapshot } from './authoredFlow.js';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Use INPUT_DIR OUTPUT_DIR');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestBytes = await readFile(join(input, 'manifest.json'));
const manifest = JSON.parse(manifestBytes);
const fields = {};
for (const [name, expected] of Object.entries(manifest.filesSHA256)) {
    const bytes = await readFile(join(input, name));
    if (sha(bytes) !== expected) throw new Error(`Corrupt source field ${name}`);
    fields[name] = bytes;
}
const f32 = name => {
    const b = fields[name];
    return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset+b.byteLength));
};
const start = performance.now();
const kind = fields['kind.u8'];
const result = routeAuthoredSnapshot({N: manifest.faceSize, radiusM: manifest.radiusM,
    height: f32('height.f32'), runoff: f32('runoff.f32'), waterKind: kind, waterLevel: f32('stage.f32')});
const bySink = [0, 0, 0];
for (let i = 0; i < kind.length; i++) if (result.receivers[i] < 0) bySink[kind[i]] += result.discharge[i];
const residual = Math.abs(result.summary.totalSourceM3PerYear-result.summary.sinkDischargeM3PerYear);
if (residual > 1e-10 * Math.max(1, result.summary.totalSourceM3PerYear)) throw new Error('Flow conservation failure');
await mkdir(output, {recursive: false});
const receiverBytes = Buffer.from(result.receivers.buffer);
const dischargeBytes = Buffer.from(result.discharge.buffer);
await writeFile(join(output, 'receiver.i32'), receiverBytes);
await writeFile(join(output, 'discharge.f64'), dischargeBytes);
const sources = ['tools/planet-solve/runAuthoredFlow.mjs', 'tools/planet-solve/authoredFlow.js',
    'core/world/hydrology/waterGraph.js'];
const sourceSHA256 = Object.fromEntries(await Promise.all(sources.map(async path => [path, sha(await readFile(path))])));
const summary = {scope: 'provisional static flow; all supplied lakes terminal; no rivers generated',
    N: manifest.faceSize, radiusM: manifest.radiusM, inputManifestSHA256: sha(manifestBytes), sourceSHA256,
    filesSHA256: {'receiver.i32': sha(receiverBytes), 'discharge.f64': sha(dischargeBytes)},
    ...result.summary, conservationAbsoluteErrorM3PerYear: residual,
    sinkFlowM3PerYear: {dry: bySink[0], lake: bySink[1], ocean: bySink[2]},
    seconds: (performance.now()-start)/1000, peakRssMiB: process.memoryUsage.rss()/1024**2};
await writeFile(join(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
