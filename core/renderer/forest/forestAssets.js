// The forest's archetypes on the GPU: every species x variant x LOD mesh in one vertex and one index buffer, a mesh
// table (box, index range) and an archetype table for placement. Built in a worker (trees/treeWorker.js), or on this
// thread where workers are unavailable (tests).
import { SPECIES, SPECIES_KEYS, VARIANTS } from './trees/species.js';
import { TREE_LODS, buildArchetype } from './trees/treeGenerator.js';

/**
 * Floats per archetype record (placement): height, crown fill radius, sphere centre y, sphere radius, trunk radius,
 * species, crown reach, crown cover radius (the disc with the area it hides from above as drawn: ForestImpostors topView;
 * its fill radius until the impostors are baked).
 */
export const ARCHETYPE_FLOATS = 8;

export async function buildForestArchetypes({ keys = SPECIES_KEYS, variants = VARIANTS, worker = true } = {}) {
    const list = [];
    if (worker && typeof Worker !== 'undefined') {
        const w = new Worker(new URL('./trees/treeWorker.js', import.meta.url), { type: 'module' });
        try {
            await new Promise((resolve, reject) => {
                w.onmessage = ({ data }) => {
                    if (data.error) reject(new Error(data.error));
                    else if (data.done) resolve();
                    else list[data.index] = data;
                };
                w.onerror = e => reject(new Error(e.message ?? 'tree worker failed'));
                w.postMessage({ keys, variants });
            });
        } finally { w.terminate(); }
    } else {
        let index = 0;
        for (const key of keys) for (let variant = 0; variant < variants; variant++) {
            const a = buildArchetype(key, variant);
            list.push({ index: index++, key, variant, height: a.height, crownRadius: a.crownRadius, crownFill: a.crownFill, crownBase: a.crownBase,
                center: a.center, sphere: a.sphere, trunkRadius: a.species.params.trunkRadius, lods: a.lods });
        }
    }
    return list;
}

/** Upload: { vertexBuffer, indexBuffer, meshes: [{ firstIndex, baseVertex, indexCount, box }], archetypes, archetypeTable }. */
export function uploadForestArchetypes(device, list) {
    let vertices = 0, indices = 0;
    for (const a of list) for (const l of a.lods) { vertices += l.vertices.byteLength; indices += l.indices.length; }
    const vertexBuffer = device.createBuffer({ label: 'Forest tree vertices', size: vertices, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    const indexBuffer = device.createBuffer({ label: 'Forest tree indices', size: indices * 4, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    const meshes = [];
    let vOffset = 0, iOffset = 0;
    for (const a of list) {
        for (const l of a.lods) {
            device.queue.writeBuffer(vertexBuffer, vOffset, l.vertices);
            device.queue.writeBuffer(indexBuffer, iOffset * 4, l.indices);
            meshes.push({ firstIndex: iOffset, baseVertex: vOffset / 24, indexCount: l.indexCount, parts: l.parts ?? [l.indexCount, 0, 0], box: l.box, archetype: a.index });
            vOffset += l.vertices.byteLength;
            iOffset += l.indices.length;
        }
    }
    const table = new Float32Array(Math.max(1, list.length) * ARCHETYPE_FLOATS);
    list.forEach((a, i) => table.set([a.height, a.crownFill ?? a.crownRadius, a.center[1], a.sphere, a.trunkRadius, SPECIES_KEYS.indexOf(a.key), a.crownRadius, a.crownFill ?? a.crownRadius], i * ARCHETYPE_FLOATS));
    const archetypeTable = device.createBuffer({ label: 'Forest archetypes', size: table.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(archetypeTable, 0, table);
    return { vertexBuffer, indexBuffer, meshes, archetypes: list, archetypeTable, bytes: vertices + indices * 4, lods: TREE_LODS };
}

/** Species keys in archetype order, and the species index of an archetype. */
export function speciesIndexOf(key) { return SPECIES_KEYS.indexOf(key); }
export { SPECIES, SPECIES_KEYS, VARIANTS };
