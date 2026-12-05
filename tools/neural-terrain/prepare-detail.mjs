import process from 'node:process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGrid, DEFAULT_AGE, evolve } from '../../neural_terrain_lab/landscape.js';

const [source, output] = process.argv.slice(2);
if (!source || !output) throw new Error('Provide the sampled dataset and an output directory.');
const meta = JSON.parse(await readFile(join(source, 'metadata.json'), 'utf8'));
const grid = createGrid(meta.size, meta.spacing, meta.seaLevel);
await mkdir(output, { recursive: true });
for (const [split, regions] of Object.entries(meta.regions)) {
    for (let i = 0; i < regions.length; i++) {
        const name = `${split}-${i}`, input = join(source, `${name}.f32`);
        const bytes = await readFile(input);
        if (bytes.length !== grid.count * 4) throw new Error(`Invalid source grid ${name}.`);
        const proto = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        const teacher = evolve(grid, proto, { age: DEFAULT_AGE });
        await writeFile(join(output, `${name}-teacher.f32`), new Uint8Array(teacher.height.buffer));
        await copyFile(input, join(output, `${name}-proto.f32`));
        if (split === 'holdout') {
            await copyFile(join(source, `${name}-runevision.f32`), join(output, `${name}-runevision.f32`));
        }
        console.log(name);
    }
}
await writeFile(join(output, 'metadata.json'), JSON.stringify({ ...meta, age: DEFAULT_AGE }, null, 2) + '\n');
