// core/world/quadtree/lodSegments.js
//
// Grid segments per side for each geometry LOD: baseSegments at LOD 0,
// halved per level, never below minSegments. The quadtree uses the array's
// length for its maximum geometry LOD; the terrain renderer builds its tile
// grids from the same array.

/**
 * @param {number} baseSegments segments per side at LOD 0
 * @param {number} [maxLOD=6] highest LOD; the array has maxLOD + 1 entries
 * @param {number} [minSegments=4]
 * @returns {number[]}
 */
export function buildSegmentArray(baseSegments, maxLOD = 6, minSegments = 4) {
    const segments = [];
    let current = Math.max(minSegments, Math.floor(baseSegments));
    for (let lod = 0; lod <= maxLOD; lod++) {
        segments.push(Math.max(minSegments, current));
        current = Math.max(minSegments, Math.floor(current / 2));
    }
    return segments;
}
