// @ts-nocheck
// The floor's surfaces by name: the ground layers (groundMaterials.js) a stand's floor is drawn with, and the ground
// type names a registry may use for them (ecology.json). No imports: the terrain, the grass and forestFloor.js all read it.

/** The floor's layers, in the order the terrain's floorSurfaceOf gives their shares (ground layers by name). */
export const FLOOR_LAYERS = Object.freeze(['moss', 'forest', 'lichen', 'leafLitter', 'sphagnum', 'sand', 'desertPavement', 'gravel']);
/** Ground type names a registry may use for the floor itself, and the ground layer each is drawn with. */
export const FLOOR_SURFACES = Object.freeze({
    moss: 'moss', 'needle-litter': 'forest', lichen: 'lichen', 'leaf-litter': 'leafLitter', sphagnum: 'sphagnum',
    sand: 'sand', 'desert-pavement': 'desertPavement', gravel: 'gravel',
});

/**
 * An open community's word (grassWgsl.js floorOpenClass, terrainPass.wgsl.js floorOpenOf): its ecosystem's cover class + 1
 * in the low 4 bits, and the share of it where its habitat begins (ecologyRegistry.js minShare) in hundredths above. Its
 * floor grows in from there (floorFrom), so that it meets the land about it without an edge on the habitat's texels.
 */
export function floorOpenWord(eco) {
    return ((eco.cover + 1) & 15) | (Math.round(Math.min(1, Math.max(0, eco.minShare ?? 0.2)) * 100) << 4);
}
// The WGSL to take the word apart: its class + 1, and the share its floor grows in from to the full over 0.2.
export const FLOOR_OPEN_WGSL = /* wgsl */`
fn floorOpenClassOf(word: u32) -> u32 { return word & 15u; }
fn floorFrom(word: u32, share: f32) -> f32 {
    let t = saturate((share - f32(word >> 4u) / 100.0) / 0.2);
    return t * t * (3.0 - 2.0 * t);
}`;
