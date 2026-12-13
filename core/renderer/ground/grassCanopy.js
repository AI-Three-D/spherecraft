// core/renderer/ground/grassCanopy.js
//
// The grass canopy's optics, shared by the blades (grassWgsl.js) and the terrain's far grass
// (terrainPass.wgsl.js) so that one hands over to the other unchanged.

/**
 * The grass canopy past the blades (GrassPass.js): how deep a sight line sees into it (blade area met per unit of
 * grass share, Beer-Lambert), and its brightness against the ground's grass colour. Fitted to the blades so that the
 * ground they hand over to looks as they do (tools/perf/grass/).
 */
export const GRASS_CANOPY = Object.freeze({
    // Optical depth of the canopy straight down where it is all grass; the blades' ramp (1 - ramp (1 - t)); the blades'
    // albedo against the ground's grass mean (which holds their shade and soil); the ground under standing blades.
    depth: 2.0, ramp: 0.78, gain: 1.5, lower: 1.0,
    // Light through the blades: from behind (by the facing), toward the sun, its tint, and its strength.
    back: 0.55, toward: 0.45, tint: [1.1, 1.2, 0.8], glow: 0.6,
});
