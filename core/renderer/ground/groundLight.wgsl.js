// core/renderer/ground/groundLight.wgsl.js
//
// Daylight on the ground, shared by the terrain pass and the grass blades far off.

/** The ground's daylight, in the shader's floats h, h2, h3 (the grass blades far off take it too: grassWgsl.js). Needs step3. */
export const GROUND_LIGHT_WGSL = /* wgsl */`
// Daylight on the ground (terrainChunkFragmentShaderBuilder.js terrainLight).
fn lightAt(n: h3, shape: h3, up: h3, sunDir: h3, sun: h3, ambient: h3, open: h, leaf: h, land: h2) -> h3 {
    let sunUp = dot(up, sunDir);
    let day = step3(-0.10, 0.20, sunUp);
    let facing = dot(n, sunDir);
    var direct = max(facing, 0.0) * saturate(facing + 2.0 * open - 1.0);
    direct = mix(direct, max((facing + 0.35) / 1.35, 0.0) * mix(h(0.75), 1.0, open), 0.6 * leaf);
    direct *= step3(-0.06, 0.18, dot(shape, sunDir)) * land.x;
    let skyTint = ambient / max(dot(ambient, h3(0.333)), 1.0e-4);
    let overhead = 0.5 + 0.5 * dot(n, up);
    let sky = dot(sun, h3(0.333)) * 0.34 * day * mix(h3(1.0), skyTint, 0.8);
    let covered = 1.0 - land.y;
    let bounce = sun * max(sunUp, 0.0) * h3(0.115, 0.105, 0.070) * mix(h(0.55), 1.0, land.x) * (covered + (1.0 - overhead) * 0.8);
    let hollow = mix(open, 1.0, 0.45);
    let light = sun * direct + (ambient + sky * overhead * land.y + bounce) * hollow;
    return max(light, h3(mix(h(0.30), 0.06, day) * mix(1.0, hollow, day)));
}
`;
