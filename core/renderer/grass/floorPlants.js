// @ts-nocheck
// The forest floor's plants the grass system builds (grassWgsl.js FLOOR), by the ground type names an ecosystem lists
// (core/world/ecology/ecologyRegistry.js; a game's ecology.json): the community table each stand's floor draws from.
// Ground types the terrain draws (moss, litter, lichen: forestFloor.js) and those of open ground (the landscape's own
// grass) are not here.

import { FLOOR, FLOOR_ENTRIES, FLOOR_STANDS } from './grassWgsl.js';
import { FLOOR_SURFACES } from '../terrain/materials/forestFloor.js';

/** Ground type names a registry may use, and the plant the grass system builds for each. */
export const FLOOR_TYPES = Object.freeze({
    bilberry: FLOOR.BILBERRY,
    lingonberry: FLOOR.LINGONBERRY,
    fern: FLOOR.FERN,
    'broadleaf-understory': FLOOR.UNDERSTORY,
    'forest-grass': FLOOR.FOREST_GRASS,
    bracken: FLOOR.BRACKEN,
    'wood-anemone': FLOOR.ANEMONE,
    bramble: FLOOR.BRAMBLE,
    aroid: FLOOR.AROID,
    'palm-seedling': FLOOR.PALMLET,
    bluebell: FLOOR.BLUEBELL,
    ivy: FLOOR.IVY,
    'tree-seedling': FLOOR.SEEDLING,
});

/**
 * How each plant looks from above as part of the floor, for the terrain where the plants thin away (forestFloor.js): its
 * leaves' colour on the whole (linear albedo, as floorForm's) and the share of the ground a stand of it covers.
 */
export const FLOOR_LOOKS = Object.freeze({
    bilberry: { colour: [0.085, 0.18, 0.035], cover: 0.55 },
    lingonberry: { colour: [0.04, 0.10, 0.025], cover: 0.5 },
    fern: { colour: [0.065, 0.15, 0.03], cover: 0.45 },
    bracken: { colour: [0.10, 0.19, 0.035], cover: 0.6 },
    'wood-anemone': { colour: [0.085, 0.15, 0.06], cover: 0.55 },
    bramble: { colour: [0.035, 0.09, 0.02], cover: 0.55 },
    aroid: { colour: [0.025, 0.085, 0.018], cover: 0.6 },
    'palm-seedling': { colour: [0.045, 0.11, 0.025], cover: 0.45 },
    'broadleaf-understory': { colour: [0.05, 0.11, 0.03], cover: 0.4 },
    'forest-grass': { colour: [0.07, 0.09, 0.03], cover: 0.5 },
    bluebell: { colour: [0.06, 0.10, 0.12], cover: 0.5 },
    ivy: { colour: [0.02, 0.06, 0.015], cover: 0.7 },
    'tree-seedling': { colour: [0.06, 0.14, 0.03], cover: 0.25 },
});

/** Bytes of the community uniform: a header, the stands, the entries (all vec4). */
export const FLOOR_COMMUNITY_BYTES = 16 * (1 + FLOOR_STANDS + FLOOR_ENTRIES);

/**
 * The community table from a compiled registry: per stand, its floor plants (ground types "under" the canopy, of its
 * ecosystem, for that stand or for all), each (code, weight, light from, light to). Returns { data: ArrayBuffer,
 * stands, entries, unknown: names no plant is built for }.
 */
export function buildFloorCommunity(compiled) {
    const data = new ArrayBuffer(FLOOR_COMMUNITY_BYTES);
    const u = new Uint32Array(data), f = new Float32Array(data);
    const unknown = new Set();
    let stands = 0, entries = 0;
    for (const eco of compiled?.ecosystems ?? []) {
        for (const stand of eco.stands) {
            if (stands >= FLOOR_STANDS) break;
            const first = entries;
            for (const g of eco.ground ?? []) {
                if (g?.where === 'open') continue;
                if (Array.isArray(g?.stands) && !g.stands.includes(stand.id)) continue;
                const code = FLOOR_TYPES[g?.type];
                if (code === undefined) { if (!FLOOR_SURFACES[g?.type]) unknown.add(g?.type); continue; }
                if (entries >= FLOOR_ENTRIES) break;
                const light = Array.isArray(g.light) && g.light.length === 2 ? g.light : [-1, 2];
                const o = 4 * (1 + FLOOR_STANDS + entries);
                f.set([code, Number.isFinite(g.weight) ? g.weight : 1, light[0], light[1]], o);
                entries++;
            }
            u.set([stand.numericId, first, entries - first, 0], 4 * (1 + stands));
            stands++;
        }
    }
    u.set([stands, entries, 0, 0], 0);
    return { data, stands, entries, unknown: [...unknown] };
}
