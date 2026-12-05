// Export directed planet drainage in the valley sampler's east / south metres.
import process from 'node:process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cellDir, dirToCell } from '../../core/world/hydrology/waterGraph.js';

const [sample, solve, samples, output, selection] = process.argv.slice(2);
if (!output) throw new Error('Usage: handoff.mjs PLANET_SAMPLES SOLVE VALLEY_SAMPLES OUTPUT [SITE_ID]');
const summary = JSON.parse(await readFile(join(solve, 'summary.json'), 'utf8'));
const n = summary.N;
const meta = JSON.parse(await readFile(join(sample, `planet-${n}.json`), 'utf8'));
const field = async (path, Type) => {
    const b = await readFile(path);
    return new Type(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const [climate, height, displacement, discharge, receiver, basin, river, water] = await Promise.all([
    field(join(sample, `planet-${n}.f32`), Float32Array),
    field(join(solve, 'height.f32'), Float32Array),
    summary.erosion ? field(join(solve, 'displacement.f32'), Float32Array) : new Float32Array(6 * n * n),
    field(join(solve, 'discharge.f32'), Float32Array),
    ...['receiver', 'basin'].map(key => field(join(solve, key + '.i32'), Int32Array)),
    ...['river', 'water'].map(key => field(join(solve, key + '.u8'), Uint8Array)),
]);
const secondsPerYear = 31557600;
const sites = JSON.parse(await readFile(new URL('../../valley_lab/sites.json', import.meta.url), 'utf8'))
    .filter(site => !selection || site.id === selection);
if (!sites.length) throw new Error('Unknown site.');
await mkdir(output, { recursive: true });

function clip(a, b, half) {
    let lo = 0, hi = 1;
    for (let k = 0; k < 2; k++) {
        const d = b[k] - a[k];
        if (d === 0) {
            if (Math.abs(a[k]) > half) return null;
            continue;
        }
        const enter = (-half - a[k]) / d, leave = (half - a[k]) / d;
        lo = Math.max(lo, Math.min(enter, leave));
        hi = Math.min(hi, Math.max(enter, leave));
    }
    if (hi <= lo) return null;
    const at = t => [0, 1].map(k => Math.max(-half, Math.min(half, a[k] + t * (b[k] - a[k]))));
    return { a: at(lo), b: at(hi), enters: lo > 0, leaves: hi < 1 };
}

for (const site of sites) {
    const fine = JSON.parse(await readFile(join(samples, site.id + '.json'), 'utf8'));
    if (meta.radius !== fine.radius || meta.seaLevel !== fine.seaLevel || fine.lat !== site.lat || fine.lon !== site.lon) {
        throw new Error('Planet and valley samples must describe the same world and projection.');
    }
    const lat = site.lat * Math.PI / 180, lon = site.lon * Math.PI / 180;
    const c = [Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)];
    const e = [-Math.sin(lon), 0, Math.cos(lon)];
    const s = [Math.sin(lat) * Math.cos(lon), -Math.cos(lat), Math.sin(lat) * Math.sin(lon)];
    const dot = (a, b) => a.reduce((sum, x, k) => sum + x * b[k], 0);
    const project = d => [e, s].map(axis => meta.radius * dot(d, axis) / dot(d, c));
    const half = (fine.size - 1) * fine.spacing / 2;
    const segments = [], boundary = [], exits = [];
    for (let cell = 0; cell < receiver.length; cell++) {
        const to = receiver[cell];
        if (to < 0 || to === cell || height[cell] <= meta.seaLevel) continue;
        const direction = cellDir(cell, n);
        if (dot(direction, c) <= Math.cos((Math.SQRT2 * half + 4800) / meta.radius)) continue;
        const a = project(direction), b = project(cellDir(to, n));
        const hit = clip(a, b, half);
        const core = clip(a, b, 4096);
        if (!hit && !core) continue;
        const edge = {
            cell, to, basin: basin[cell], kind: river[cell], discharge: discharge[cell] / secondsPerYear,
            cut: -displacement[cell], height: height[cell], endHeight: height[to], endWater: water[to],
            ocean: height[to] <= meta.seaLevel, core, ...hit,
        };
        if (hit?.enters && edge.discharge > 0) boundary.push(edge);
        if (hit?.leaves && edge.discharge > 0) exits.push(edge);
        if (river[cell] && hit) segments.push(edge);
    }
    const centre = dirToCell(c, n);
    const report = { site, half, spacing: fine.spacing, radius: meta.radius, sea: meta.seaLevel, source: summary.erosion,
        climate: { temperatureC: climate[centre * 4 + 1], humidity: climate[centre * 4 + 2] }, segments, boundary, exits };
    await writeFile(join(output, site.id + '.json'), JSON.stringify(report));
    console.log(site.id, 'arcs', segments.length, 'crossings', segments.filter(edge => edge.enters).length,
        'centre', segments.filter(edge => edge.core?.enters).map(edge => [edge.cell, edge.discharge, edge.kind]));
}
