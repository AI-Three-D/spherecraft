// core/world/terrain-generator/oracleWetness.js
//
// Where the erosion oracle export's ground wetness (tools/erosion-oracle/game/wetness.mjs: wetness.bin.gz, a share per
// atlas node) lies within the ground: the placement planetCutPreview.wgsl.js terrainWetness draws, here in JavaScript
// for the export's own ground (levelGrid.mjs openAtlas: the ground relief gives way to peat where it is wet through,
// groundRelief.js). One set of constants for both.
//
// A node holds the share of its ground wet through (bilinear between nodes on its own face). The share is placed
// within the ground, not spread over it: a world-anchored noise ranks the ground, and the share's worth of it, first in
// the ranking, is wet; the value is how far the share outruns the rank: 0.5 at the wet ground's edge, 1 deep in it, 0
// well out of it.

import { dirToFaceUV } from '../hydrology/waterGraph.js';
import { fbmMetricSphere3D } from '../shaders/webgpu/noiseLibraryJs.js';

// the wet ground's patches: the ranking noise's first wavelength (km) and seed; the share's stretch, so all or none of
// the ground is wet at 1 and 0; and how far the share must outrun the ground's rank for the value to reach 1
export const WET_PLACE = Object.freeze({ patchKm: 0.3, seed: 7311, stretch: 0.12, depth: 0.4 });

const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/**
 * The placed wetness at unit direction d, 0..1 (terrainWetness), or -1 where there is none (bytes null).
 * bytes: the export's wetness.bin (u8 share x 255 per node, face * span^2 + y * span + x); span: nodes to a face's edge
 * + 1; radiusM: the planet's radius.
 */
export function oracleWetnessAt(d, bytes, span, radiusM) {
    if (!bytes) return -1;
    const cells = span - 1, f = dirToFaceUV(d);
    const px = f.u * cells, py = f.v * cells;
    const x = Math.min(Math.max(Math.floor(px), 0), cells - 1), y = Math.min(Math.max(Math.floor(py), 0), cells - 1);
    const tx = Math.min(Math.max(px - x, 0), 1), ty = Math.min(Math.max(py - y, 0), 1);
    const at = (i, j) => bytes[f.face * span * span + j * span + i] / 255;
    const share = (at(x, y) * (1 - tx) + at(x + 1, y) * tx) * (1 - ty) + (at(x, y + 1) * (1 - tx) + at(x + 1, y + 1) * tx) * ty;
    const rank = smoothstep(-0.45, 0.45, fbmMetricSphere3D(d, WET_PLACE.patchKm, 1000, radiusM, 2, WET_PLACE.seed, 2, 0.5));
    const lead = share * (1 + 2 * WET_PLACE.stretch) - WET_PLACE.stretch - rank;
    return Math.min(1, Math.max(0, 0.5 + 0.5 * lead / WET_PLACE.depth));
}
