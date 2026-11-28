// @ts-nocheck
// The forest floor's surfaces the terrain draws under a stand's canopy (terrainPass.wgsl.js floorSurfaceOf: the ground
// layers moss, forest for litter, lichen), by the ground type names an ecosystem lists (core/world/ecology/
// ecologyRegistry.js; a game's ecology.json). The plants on the floor are the grass system's (grass/floorPlants.js);
// the terrain takes their colour where they thin away (floorPlantsOf).

import { FLOOR_LOOKS } from '../../grass/floorPlants.js';

/** Ground type names a registry may use for the floor itself, and the surface each is drawn with. */
export const FLOOR_SURFACES = Object.freeze({ moss: 'moss', 'leaf-litter': 'leafLitter', 'needle-litter': 'litter', lichen: 'lichen' });

/**
 * Per stand with any floor surface or plant "under" its canopy: { stand: numeric id, moss, litter, lichen, leafLitter,
 * plants }. moss, litter (needles, the forest layer), lichen, leafLitter (broadleaves): the share of the floor each covers (an entry's `cover`, 1 when not given); litter takes what
 * they leave; stands not listed are all litter. plants: { colour, cover }, its floor plants on the whole from above
 * (FLOOR_LOOKS, by their weights; their cover less where their weights are small).
 */
export function forestFloorSurfaces(compiled) {
    const out = [];
    for (const eco of compiled?.ecosystems ?? []) {
        for (const stand of eco.stands) {
            const s = { stand: stand.numericId, moss: 0, litter: 0, lichen: 0, leafLitter: 0, plants: { colour: [0, 0, 0], cover: 0 } };
            let weights = 0;
            const colour = [0, 0, 0];
            let cover = 0;
            for (const g of eco.ground ?? []) {
                if (g?.where === 'open') continue;
                if (Array.isArray(g?.stands) && !g.stands.includes(stand.id)) continue;
                const surface = FLOOR_SURFACES[g?.type];
                if (surface) s[surface] += Number.isFinite(g.cover) ? Math.max(0, g.cover) : 1;
                const look = FLOOR_LOOKS[g?.type];
                if (look) {
                    const w = Number.isFinite(g.weight) ? Math.max(0, g.weight) : 1;
                    weights += w;
                    cover += w * look.cover;
                    look.colour.forEach((c, i) => { colour[i] += w * c; });
                }
            }
            if (weights > 0) s.plants = { colour: colour.map(c => c / weights), cover: Math.min(0.8, cover / Math.max(weights, 1)) };
            if (s.moss + s.litter + s.lichen + s.leafLitter + s.plants.cover > 0) out.push(s);
        }
    }
    return out;
}
