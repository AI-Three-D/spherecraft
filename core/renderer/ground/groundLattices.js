// core/renderer/ground/groundLattices.js
//
// The ground coordinate's wrap and the pattern lattices laid on it, shared by the terrain
// (groundSurface.wgsl.js, terrainPass.wgsl.js) and the grass (grassWgsl.js).

import { GROUND_LAYERS, GROUND_WIDE } from './groundMaterials.js';

/** Metres after which the ground coordinate repeats, as a share of the cube face: a power of two, so it stays exact. */
export const GROUND_WRAP_SHARE = 1 / 128;

// Whole repeats per wrap along and across, so that the pattern also wraps when turned (groundSurface.wgsl.js).
export function lattices(faceSizeMeters) {
    const wrap = faceSizeMeters * GROUND_WRAP_SHARE;
    const lattice = (period, degrees) => {
        const n = wrap / period, a = degrees * Math.PI / 180;
        return [Math.round(n * Math.cos(a)), Math.round(n * Math.sin(a))];
    };
    // Rounded as groundSurface.wgsl.js prints them: over the planet a last digit moves the patterns by metres.
    const turned = (period, degrees) => [Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180)].map(x => Number((x * wrap / period).toFixed(5)));
    const turns = [11, 37, 23, 68, 52, 0, 17, 74, 31, 58, 42, 65, 29, 47, 61, 13, 79];
    const [mosaic, cliff, fields] = GROUND_WIDE;
    const unit = n => n.map(x => x / Math.hypot(...n));
    return {
        over: n => n.map(x => x / wrap), unit,
        near: GROUND_LAYERS.map((l, i) => lattice(l.periodM, turns[i])),
        far: GROUND_LAYERS.map((l, i) => lattice(l.periodM * 4.7, turns[i] + 33)),
        mosaic: lattice(mosaic.periodM, 20),
        fields: [turned(fields.periodM, -35), turned(fields.periodM * 5.3, 12)],
        cliff: [lattice(cliff.periodM, 0), ...[4.6, 21, 97].map((k, i) => turned(cliff.periodM * k, [7, -5, 4][i]))],
    };
}
