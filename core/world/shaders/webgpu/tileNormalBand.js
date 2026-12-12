// @ts-nocheck
// The ground's own slope, beside the light's normal, in a tile's normal texture.
//
// The generator (advancedTerrainCompute.wgsl.js computeNormalSlopeFromHeightMapSphere) fades a tile's normals to the
// smooth base heights within TILE_NORMAL_EDGE_TEXELS texels of its edges: the stored micro heights differ a little
// between two tiles there, and normals made from them would light the edge as a seam. The faded normals are flatter
// than the ground, so whatever read the ground's slope from them to decide what it is made of (marsh, grass, rock, a
// mire's pools) found level ground along every tile's edge and drew a line there (a cross where four tiles meet).
//
// So the texture holds both: rg the light's normal (faded at the edges), b its slope (as before), a the ground's own
// slope, from the tile's stored heights alone (central differences, one-sided on its edges): what the terrain's
// materials, the grass and the ecology field read (groundSineOf). Two tiles' own slopes on their shared edge are made
// from the same ground, a texel apart, so nothing steps there.
//
// Stored as the square root of the slope's sine: the 8 bits resolve the gentle slopes where marsh, pools and grass
// are decided (a sine of 0.03 is 44 of 255).

/** Texels from a tile's edge in which its light's normals fade to the base heights (the generator's band). */
export const TILE_NORMAL_EDGE_TEXELS = 2;

/** WGSL: encode (the generator) and decode (the readers) the ground's own slope in the normal texture's alpha. */
export const GROUND_SINE_WGSL = /* wgsl */`
fn groundSineEncode(n: vec3<f32>, up: vec3<f32>) -> f32 {
    let c = dot(normalize(n), normalize(up));
    return sqrt(sqrt(max(1.0 - c * c, 0.0)));
}
// The sine of the ground's own slope, from a sample of a tile's normal texture.
fn groundSineOf(normalSample: vec4<f32>) -> f32 { return normalSample.a * normalSample.a; }
`;
