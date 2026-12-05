// Bounded-batch launcher for the authored water survey. A fresh browser/table
// per batch avoids evicting records still used by that batch. Each completed
// block is checksummed by the sampler before this launcher resumes it.
import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [folder, n = '206', s = '4', block = '16', mode] = process.argv.slice(2);
if (!folder || (mode && mode !== '--resume')) throw new Error('Use OUTPUT [N] [SUBSAMPLES] [BLOCK] [--resume]');
let exists = true;
try { await access(folder); } catch { exists = false; }
if (exists && mode !== '--resume') throw new Error('Output already exists; use --resume');
if (!exists && mode === '--resume') throw new Error('Cannot resume missing output');
let complete = 0, expected = Infinity, retries = 0;
if (exists) {
    const r = JSON.parse(await readFile(join(folder, 'report.json'), 'utf8'));
    complete = r.complete; expected = r.expectedBlocks;
}
while (complete < expected) {
    const args = ['tools/planet-solve/sampleAuthoredWater.mjs', folder, n, s, block, '128'];
    if (exists) args.push('--resume');
    const status = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, {stdio: ['ignore', 'ignore', 'pipe']});
        let errors = '';
        child.stderr.on('data', part => { errors += part.toString(); });
        child.on('error', reject);
        child.on('close', code => resolve({code, errors}));
    });
    let report;
    try { report = JSON.parse(await readFile(join(folder, 'report.json'), 'utf8')); }
    catch { throw new Error(`Water survey stopped before its first checkpoint: ${status.errors}`); }
    if (report.complete <= complete) {
        if (++retries >= 2) throw new Error(`Water survey made no progress: ${status.errors}`);
    } else retries = 0;
    complete = report.complete; expected = report.expectedBlocks; exists = true;
    console.log(`Authored water survey: ${complete}/${expected} blocks`);
    if (status.code && status.errors) console.warn('Batch stopped after a checkpoint; resuming with a fresh lake table.');
}
console.log('Authored water survey complete.');
