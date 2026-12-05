// Offline teacher for longer or larger runs. Restore a checkpoint by repeating
// the original command with the same output prefix and simulation parameters.
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGrid, evolve, MAX_STEP_MYR, TEACHER_VERSION, waterFeatures } from '../../neural_terrain_lab/landscape.js';

const [directory, region, prefix, yearsArg, stepsArg, upliftArg = '0'] = process.argv.slice(2);
const age = Number(yearsArg) / 1e6;
const steps = stepsArg === 'auto' ? Math.max(1, Math.ceil(age / MAX_STEP_MYR)) : Number(stepsArg);
const uplift = Number(upliftArg);
if (!directory || !region || !prefix || !Number.isFinite(age) || age <= 0
    || !Number.isSafeInteger(steps) || steps < 1 || !Number.isFinite(uplift)) {
    throw new Error('Usage: evolve.mjs DATASET REGION OUTPUT_PREFIX YEARS STEPS|auto [UPLIFT_METRES_PER_MILLION_YEARS]');
}
const { size, spacing, seaLevel } = JSON.parse(readFileSync(join(directory, 'metadata.json'), 'utf8'));
const bytes = readFileSync(join(directory, `${region}.f32`));
const fromBytes = b => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
const initial = fromBytes(bytes);
const grid = createGrid(size, spacing, seaLevel);
if (initial.length !== grid.count || !initial.every(Number.isFinite)) throw new Error('Source height grid is incomplete.');
const settings = { size, spacing, age, steps, uplift, seaLevel, teacherVersion: TEACHER_VERSION };
const key = createHash('sha256').update(bytes).update(JSON.stringify(settings)).digest('hex');

const checkpoint = `${prefix}.checkpoint.json`;
let resume;
if (existsSync(checkpoint)) {
    const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
    if (saved.key !== key) throw new Error('Checkpoint source grid or simulation parameters differ. Choose a new output prefix.');
    resume = { ...saved, height: fromBytes(Buffer.from(saved.height, 'base64')) };
    console.log(`Resuming from step ${resume.step}/${steps}`);
}
let last = Date.now();
const result = evolve(grid, initial, {
    age, steps, uplift, resume,
    onStep(step, total, height, sediment) {
        if (step !== total && Date.now() - last < 20000) return;
        const snapshot = { key, step, ...sediment, height: Buffer.from(height.buffer).toString('base64') };
        writeFileSync(`${checkpoint}.tmp`, JSON.stringify(snapshot));
        renameSync(`${checkpoint}.tmp`, checkpoint);
        last = Date.now();
        console.log(`Teacher ${step}/${total} (${(100 * step / total).toFixed(2)}%)`);
    },
});
const water = waterFeatures(grid, result.height, result.flow);
writeFileSync(`${prefix}.f32`, Buffer.from(result.height.buffer));
writeFileSync(`${prefix}.rivers.u8`, Buffer.from(water.river.buffer));
writeFileSync(`${prefix}.receiver.i32`, Buffer.from(result.flow.receiver.buffer));
writeFileSync(`${prefix}.water-level.f32`, Buffer.from(water.level.buffer));
writeFileSync(`${prefix}.json`, JSON.stringify({
    ...settings, source: region, sediment: result.sediment, basins: water.basins,
}, null, 2) + '\n');
