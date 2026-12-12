// @ts-nocheck
// A stand's floor as the terrain draws it (terrainPass.wgsl.js floorSurfaceOf, floorOpenOf, floorPlantsOf): its ground
// layers' shares (floorLayers.js), by the ground type names an ecosystem lists (core/world/ecology/ecologyRegistry.js; a
// game's ecology.json), under trees or on open ground. The plants on it are the grass system's (grass/floorPlants.js);
// the terrain takes their colour where they thin away.

import { FLOOR_LOOKS } from '../../grass/floorPlants.js';
import { FLOOR_SURFACES } from './floorLayers.js';
import { standPoolShare } from '../../../world/ecology/ecologyRegistry.js';
export { FLOOR_LAYERS, FLOOR_SURFACES } from './floorLayers.js';

/**
 * Per stand with any floor surface or plant: { stand: numeric id, open, shares, plants }.
 * - A stand of trees takes its ecosystem's ground types "under" its canopy; an open community (no trees: a mire, a
 *   desert's scrub) those "open", and open is its ecosystem's cover class + 1 (0 for trees); from, the share of that
 *   class where its habitat begins (its floor grows in from there: floorLayers.js floorOpenWord).
 * - shares: per FLOOR_LAYERS name, the share of the floor it covers (an entry's `cover`, 1 when not given). Under trees
 *   needle litter takes what they leave; stands of trees not listed are all needle litter. An open community takes only
 *   its shares, the landscape's own ground the rest.
 * - pool: the share of its ground under open water (ground type "pool": floorLayers.js floorPool).
 * - plants: { colour, cover }, its floor plants on the whole from above (FLOOR_LOOKS, by their weights; their cover less
 *   where their weights are small).
 */
export function forestFloorSurfaces(compiled) {
    const out = [];
    for (const eco of compiled?.ecosystems ?? []) {
        for (const stand of eco.stands) {
            // (A stand of a few trees on a mire's own ground, "floor": "open" in the registry: its floor is the open one.)
            const open = !stand.trees?.length || stand.extra?.floor === 'open';
            const s = { stand: stand.numericId, open: open ? eco.cover + 1 : 0, from: eco.minShare ?? 0.2, shares: {},
                pool: standPoolShare(eco, stand.id), plants: { colour: [0, 0, 0], cover: 0 } };
            let weights = 0, cover = 0, any = s.pool > 0;
            const colour = [0, 0, 0];
            for (const g of eco.ground ?? []) {
                if (Array.isArray(g?.stands) && !g.stands.includes(stand.id)) continue;
                // Open water (floorLayers.js floorPool): its share of the ground, under trees or not (standPoolShare).
                if (g?.type === 'pool') continue;
                if ((g?.where === 'open') !== open) continue;
                const layer = FLOOR_SURFACES[g?.type];
                if (layer) { s.shares[layer] = (s.shares[layer] ?? 0) + (Number.isFinite(g.cover) ? Math.max(0, g.cover) : 1); any = true; }
                const look = FLOOR_LOOKS[g?.type];
                if (look) {
                    const w = Number.isFinite(g.weight) ? Math.max(0, g.weight) : 1;
                    weights += w;
                    cover += w * look.cover;
                    look.colour.forEach((c, i) => { colour[i] += w * c; });
                }
            }
            if (weights > 0) s.plants = { colour: colour.map(c => c / weights), cover: Math.min(0.8, cover / Math.max(weights, 1)) };
            if (any || s.plants.cover > 0) out.push(s);
        }
    }
    return out;
}
