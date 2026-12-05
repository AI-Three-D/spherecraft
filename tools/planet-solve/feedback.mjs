// Return an evolved watershed and its fine spill levels to the planet solver.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { cellDir, faceUVToDir } from '../../core/world/hydrology/waterGraph.js';

const [directory, resolution, nativeSample, evolvedHeight, output, planetHeight, authorityFile] = process.argv.slice(2);
if (!output) throw new Error('Usage: feedback.mjs PLANET_SAMPLES N FINE_SAMPLE EVOLVED_HEIGHT OUTPUT [PLANET_HEIGHT] [HANDOFF]');
const n = Number(resolution);
const globe = `planet-${n}`;
const localName = 'evolved.f32';
const floats = async path => {
    const bytes = await readFile(path);
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
};
const [meta, site, planet, native, height, baseline, authority] = await Promise.all([
    readFile(join(directory, globe + '.json'), 'utf8').then(JSON.parse),
    readFile(nativeSample.replace(/\.f32$/, '.json'), 'utf8').then(JSON.parse),
    floats(join(directory, globe + '.f32')),
    floats(nativeSample), floats(evolvedHeight),
    planetHeight ? floats(planetHeight) : null,
    authorityFile ? readFile(authorityFile, 'utf8').then(JSON.parse) : null,
]);
const width = site.size;
if (site.radius !== meta.radius || site.seaLevel !== meta.seaLevel ||
    planet.length !== 6 * n * n * 4 || native.length !== width ** 2 * 13 ||
    height.length !== width ** 2 || (baseline && baseline.length * 4 !== planet.length)) {
    throw new Error('The evolved terrain, native watershed and planet must have aligned samples.');
}
const [lat, lon] = [site.lat, site.lon].map(angle => angle * Math.PI / 180);
const centre = [Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)];
const east = [-Math.sin(lon), 0, Math.cos(lon)];
const south = [Math.sin(lat) * Math.cos(lon), -Math.cos(lat), Math.sin(lat) * Math.sin(lon)];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const half = (width - 1) / 2;
if (authority && (authority.site.id !== site.id || authority.radius !== site.radius || authority.half !== half * site.spacing)) {
    throw new Error('The protected drainage must describe the evolved watershed.');
}
const trunks = authority?.segments.filter(edge => edge.kind === 2 && edge.discharge >= 1) ?? [];
const displacement = new Float32Array(height.length);
function beyondTrunk(x, y) {
    let distance = Infinity;
    for (const { a, b } of trunks) {
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const span = dx*dx + dy*dy;
        const t = span > 0 ? Math.max(0, Math.min(1, ((x-a[0])*dx+(y-a[1])*dy)/span)) : 0;
        distance = Math.min(distance, Math.hypot(x-a[0]-t*dx, y-a[1]-t*dy));
    }
    const t = Math.max(0, Math.min(1, (distance-420)/1350));
    return t*t*(3-2*t);
}
let held = 0;
for (let i = 0; i < height.length; i++) {
    const start = i * 13;
    const drawn = native[start + 1], lake = native[start + 2];
    const containment = native[start + 3], owner = native[start + 4];
    const authoredWater = drawn <= site.seaLevel || (owner >= 0 && containment < 1 && drawn < lake);
    if (authoredWater) {
        height[i] = drawn <= site.seaLevel ? site.seaLevel : lake;
        held++;
    } else {
        // A silhouette change may not reclassify an authored dry cell as wet.
        const rim = Math.max(0, Math.min(1, (containment - 1.02)/.22));
        const shore = owner < 0 ? 0 : 1-rim*rim*(3-2*rim);
        const before = Math.fround(native[start] + (drawn-native[start])*shore);
        if (trunks.length) {
            const x = (i % width - half) * site.spacing, y = (Math.floor(i / width) - half) * site.spacing;
            height[i] = before + (height[i] - before) * beyondTrunk(x, y);
        }
        height[i] = Math.max(height[i], site.seaLevel + .01, owner >= 0 && containment < 1 ? lake : -Infinity);
        displacement[i] = height[i] - before;
        native[start] = native[start + 1] = height[i];
    }
}
const sample = dir => {
    const scale = meta.radius / (site.spacing * dot(dir, centre));
    const x = dot(dir, east) * scale + half, y = dot(dir, south) * scale + half;
    const border = Math.min(x, width - 1 - x, y, width - 1 - y);
    if (border <= 0) return [0, 0];
    const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j;
    const at = j * width + i;
    const h = (displacement[at] * (1-u) + displacement[at+1]*u) * (1-v) +
        (displacement[at+width]*(1-u) + displacement[at+width+1]*u) * v;
    const t = Math.min(1, border * site.spacing / 2800);
    return [h, t*t*(3-2*t)];
};
const cap = Math.cos((Math.SQRT2 * half * site.spacing + 4500) / site.radius);
let changed = 0, maxDifference = 0;
for (let cell = 0; cell < planet.length / 4; cell++) {
    const at = 4 * cell;
    if (baseline) planet[at] = baseline[cell];
    const h0 = planet[at];
    if (h0 <= site.seaLevel || dot(cellDir(cell, n), centre) < cap) continue;
    const face = Math.floor(cell / (n*n)), local = cell % (n*n);
    const i = local % n, j = Math.floor(local / n);
    let delta = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const [difference, blend] = sample(faceUVToDir(face, (i + (sx+.5)/4)/n, (j + (sy+.5)/4)/n));
        delta += difference * blend / 16;
    }
    if (Math.abs(delta) < .001) continue;
    planet[at] = Math.max(site.seaLevel + .01, h0 + delta);
    changed++;
    maxDifference = Math.max(maxDifference, Math.abs(planet[at] - h0));
}
await mkdir(output, { recursive: true });
await Promise.all([
    writeFile(join(output, globe + '.json'), JSON.stringify(meta)),
    writeFile(join(output, globe + '.f32'), Buffer.from(planet.buffer, planet.byteOffset, planet.byteLength)),
    writeFile(join(output, localName.replace('.f32', '.json')), JSON.stringify(site)),
    writeFile(join(output, localName), Buffer.from(native.buffer, native.byteOffset, native.byteLength)),
    writeFile(join(output, 'feedback.json'), JSON.stringify({
        site: site.id, changed, maxDifferenceM: maxDifference, held, protectedTrunkSegments: trunks.length,
    }, null, 2)),
]);
console.log({ site: site.id, changed, maxDifference, held });
