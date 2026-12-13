// @ts-nocheck
// The forest floor's plants the grass system builds (grassWgsl.js FLOOR), by the ground type names an ecosystem lists
// (core/world/ecology/ecologyRegistry.js; a game's ecology.json): the community table each stand's floor draws from.
// Ground types the terrain draws (moss, litter, lichen: forestFloor.js) and those of open ground (the landscape's own
// grass) are not here.

import { FLOOR_SURFACES, floorOpenWord } from './floorLayers.js';

/** Floor plant kinds, as the grass's KIND numbering continues them (grassWgsl.js). */
export const FLOOR = Object.freeze({ BILBERRY: 16, LINGONBERRY: 17, FERN: 18, UNDERSTORY: 19, FOREST_GRASS: 20, BRACKEN: 21, ANEMONE: 22, BRAMBLE: 23, AROID: 24, PALMLET: 25, BLUEBELL: 26, IVY: 27, SEEDLING: 28,
    COTTONGRASS: 29, MARIGOLD: 30, CATTAIL: 31, SAGEBRUSH: 32, CREOSOTE: 33, AGAVE: 34, DESERT_FLOWER: 35, REED: 36, SEDGE: 37, DUNE_GRASS: 38 });
/** Stands and entries the community table holds (GrassPass.js floorCommunity). */
export const FLOOR_STANDS = 64;
export const FLOOR_ENTRIES = 256;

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
    'cotton-grass': FLOOR.COTTONGRASS,
    'marsh-marigold': FLOOR.MARIGOLD,
    cattail: FLOOR.CATTAIL,
    reed: FLOOR.REED,
    sedge: FLOOR.SEDGE,
    sagebrush: FLOOR.SAGEBRUSH,
    creosote: FLOOR.CREOSOTE,
    agave: FLOOR.AGAVE,
    'desert-flower': FLOOR.DESERT_FLOWER,
    'dune-grass': FLOOR.DUNE_GRASS,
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
    'cotton-grass': { colour: [0.15, 0.15, 0.075], cover: 0.4 },
    'marsh-marigold': { colour: [0.08, 0.13, 0.03], cover: 0.5 },
    cattail: { colour: [0.07, 0.12, 0.035], cover: 0.55 },
    reed: { colour: [0.10, 0.12, 0.05], cover: 0.7 },
    sedge: { colour: [0.10, 0.11, 0.045], cover: 0.6 },
    sagebrush: { colour: [0.15, 0.17, 0.13], cover: 0.4 },
    creosote: { colour: [0.05, 0.08, 0.025], cover: 0.35 },
    agave: { colour: [0.10, 0.14, 0.11], cover: 0.5 },
    'desert-flower': { colour: [0.25, 0.22, 0.06], cover: 0.3 },
    'dune-grass': { colour: [0.20, 0.18, 0.10], cover: 0.35 },
});

/** Bytes of the community uniform: a header, the stands, the entries, the stands' extras (all vec4). */
export const FLOOR_COMMUNITY_BYTES = 16 * (1 + FLOOR_STANDS + FLOOR_ENTRIES + FLOOR_STANDS);

/**
 * The community table from a compiled registry: per stand, its floor plants, each (code, weight, light from, light to).
 * A stand with trees takes its ecosystem's ground types "under" the canopy; an open one (a heath, a mire, a desert's
 * scrub: no trees) those "open", and holds its ecosystem's cover class + 1 (the landscape's share of it is where it
 * grows: grassWgsl.js floorOpenShare). Ground types for that stand or for all; a stand's extras: (its pools' share of
 * the ground, 0, 0, 0). Returns { data: ArrayBuffer, stands,
 * entries, unknown: names no plant or surface is made for }.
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
            // (A few trees on a mire's own ground, "floor": "open": its floor is the open one.)
            const open = !stand.trees?.length || stand.extra?.floor === 'open';
            let pool = 0;
            for (const g of eco.ground ?? []) {
                if (Array.isArray(g?.stands) && !g.stands.includes(stand.id)) continue;
                // Open water: its share of the ground (floorLayers.js floorPool), in the stand's extras, under trees or not.
                if (g?.type === 'pool') { pool += Number.isFinite(g.cover) ? Math.max(0, g.cover) : 0.2; continue; }
                if ((g?.where === 'open') !== open) continue;
                const code = FLOOR_TYPES[g?.type];
                // (The landscape's own grass stays where nothing replaces it.)
                if (code === undefined) { if (!FLOOR_SURFACES[g?.type] && g?.type !== 'grass') unknown.add(g?.type); continue; }
                if (entries >= FLOOR_ENTRIES) break;
                const light = Array.isArray(g.light) && g.light.length === 2 ? g.light : [-1, 2];
                const o = 4 * (1 + FLOOR_STANDS + entries);
                f.set([code, Number.isFinite(g.weight) ? g.weight : 1, light[0], light[1]], o);
                entries++;
            }
            u.set([stand.numericId, first, entries - first, open ? floorOpenWord(eco) : 0], 4 * (1 + stands));
            f.set([pool, 0, 0, 0], 4 * (1 + FLOOR_STANDS + FLOOR_ENTRIES + stands));
            stands++;
        }
    }
    u.set([stands, entries, 0, 0], 0);
    return { data, stands, entries, unknown: [...unknown] };
}
