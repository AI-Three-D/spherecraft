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

/**
 * Whether a mire's pools (ground type "pool") are drawn: off (owner 2026-12-17: drawn as open water in the ground's
 * material they stood pasted on the land; to be made again, better, as the terrain's own small basins). The terrain
 * draws none (terrainPass.wgsl.js marshWater), and nothing may leave room for them either: the grass and the props
 * still left the pools' ground bare, blotches of bare ground over every mire (owner 2026-12-18: "mires look like ugly
 * patches").
 */
export const MIRE_POOLS = false;

/**
 * Open water in a mire, a fen or a carr: the pools a stand's ground type "pool" asks for (its cover: the share of the
 * ground under water), from planet-fixed noise (23, 8 and 2.7 m), so the terrain draws them where the grass and the
 * props leave them free. noise: the value noise to use (the lattice's ecoNoise3, or its bit-identical copy fpNoise3).
 * floorPool(world: a point on the sphere at sea level, m; share; footprint: metres a pixel spans) -> (water 0..1, wet
 * shore 0..1). The threshold is the noise sum's quantile (a normal of sd 0.115 about 0.5, Shore's probit), so the share
 * holds; octaves finer than the footprint give way to their mean, and far off the water goes to its share.
 */
export const floorPoolWGSL = noise => /* wgsl */`
fn floorPool(world: vec3<f32>, share: f32, footprint: f32) -> vec2<f32> {
    if (share <= 0.001) { return vec2<f32>(0.0); }
    let f2 = 1.0 - smoothstep(2.0, 5.0, footprint);
    let f3 = 1.0 - smoothstep(0.5, 1.5, footprint);
    let n = ${noise}(world / 23.0, 0x5D1u) * 0.5 + mix(0.5, ${noise}(world / 8.0, 0x5D3u), f2) * 0.3
        + mix(0.5, ${noise}(world / 2.7, 0x5D5u), f3) * 0.2;
    let p = clamp(1.0 - share, 0.01, 0.99);
    let t = 0.5 + 0.115 * 4.91 * (pow(p, 0.14) - pow(1.0 - p, 0.14));
    let w = clamp(footprint * 0.015, 0.006, 0.08);
    let far = smoothstep(6.0, 20.0, footprint);
    let water = mix(smoothstep(t - w, t + w, n), share, far);
    let shore = mix(smoothstep(t - 0.075 - w, t, n), min(1.0, share * 1.6), far);
    return vec2<f32>(water, shore);
}`;
