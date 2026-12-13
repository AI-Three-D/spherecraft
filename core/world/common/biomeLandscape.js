// core/world/common/biomeLandscape.js
//
// Whether a terrain configuration uses the biome landscape. Shared by the
// terrain generator, the quadtree and the renderer; the presets and their
// normalization stay in terrain-generator/biomeLandscapeConfig.js.

export function usesBiomeLandscape(terrain, baseGenerator = terrain?.baseGenerator ?? 'earthLike') {
    return terrain?.biomeLandscape?.enabled === true && ['earthLike', 'lakeLand'].includes(baseGenerator);
}
