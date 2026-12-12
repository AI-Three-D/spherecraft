// Builds tree archetypes off the main thread. Message: { keys: [species], variants }. Reply per archetype:
// { index, key, variant, height, crownRadius, crownBase, center, sphere, trunkRadius, lods: [{ vertices, indices, box,
// vertexCount, indexCount }] } with the buffers transferred; then { done: true }.
import { buildArchetype } from './treeGenerator.js';

self.onmessage = ({ data }) => {
    const { keys, variants } = data;
    let index = 0;
    try {
        for (const key of keys) for (let variant = 0; variant < variants; variant++) {
            const a = buildArchetype(key, variant);
            const out = {
                index: index++, key, variant, height: a.height, crownRadius: a.crownRadius, crownFill: a.crownFill, crownBase: a.crownBase,
                center: a.center, sphere: a.sphere, trunkRadius: a.species.params.trunkRadius,
                lods: a.lods.map(l => ({ vertices: l.vertices, indices: l.indices, box: l.box, vertexCount: l.vertexCount, indexCount: l.indexCount, parts: l.parts })),
            };
            self.postMessage(out, out.lods.flatMap(l => [l.vertices, l.indices.buffer]));
        }
        self.postMessage({ done: true });
    } catch (error) {
        self.postMessage({ error: String(error?.stack ?? error) });
    }
};
