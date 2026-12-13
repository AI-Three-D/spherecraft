// core/world/common/biomeCover.wgsl.js
//
// How the terrain generator packs the biome landscape into the climate texture,
// and how its readers decode it: the cover classes (biomeCoverWGSL) and the
// glacier ice shared with the vegetation channel. Read by the ecology writer,
// the terrain pass, the ground surfaces and the grass. The generator's own
// landscape shading stays in templates/terrain-shaders/biomeLandscape.wgsl.js.

const n = value => Number(value).toFixed(7);
const normalizedC = c => (c + 30) / 70;

// Reuse the vegetation channel for glacier ice where vegetation is absent.
// The shared UNORM neutral preserves the zero at quantized tile boundaries.
export const BIOME_SURFACE_NEUTRAL = 128 / 255;
export const unpackBiomeIceWGSL = `clamp(1.0 - climate.b * (255.0 / 128.0), 0.0, 1.0)`;
export function decodeBiomeSurface(blue) {
    return {
        vegetation: Math.max(0, (blue - BIOME_SURFACE_NEUTRAL) / (1 - BIOME_SURFACE_NEUTRAL)),
        glacierIce: Math.max(0, 1 - blue / BIOME_SURFACE_NEUTRAL),
    };
}

export function biomeCoverWGSL(cfg) {
    const width = cfg.transitionWidth;
    return /* wgsl */`
struct BiomeCover {
    grass: f32, forest: f32, marsh: f32, tundra: f32, snow: f32, sand: f32, rock: f32,
};
fn biomeAridity(temperature: f32, humidity: f32) -> f32 {
    return (1.0 - smoothstep(${n(cfg.desertHumidity - width)}, ${n(cfg.desertHumidity + width)}, humidity))
        * smoothstep(0.56, 0.68, temperature);
}

fn biomeCover(temperature: f32, humidity: f32, slope: f32, elevationM: f32, detail: f32) -> BiomeCover {
    let temp = temperature + detail * 0.026;
    let moist = humidity + detail * 0.075;
    let desert = biomeAridity(temp, moist);
    let freezing = 1.0 - smoothstep(${n(normalizedC(cfg.snowTemperatureC - 5))}, ${n(normalizedC(cfg.snowTemperatureC + 4))}, temp);
    let deepCold = 1.0 - smoothstep(${n(normalizedC(cfg.snowTemperatureC - 13))}, ${n(normalizedC(cfg.snowTemperatureC - 3))}, temp);
    let woods = smoothstep(${n(cfg.forestHumidity - width)}, ${n(cfg.forestHumidity + width)}, moist)
        * smoothstep(${n(normalizedC(cfg.treelineTemperatureC - 3))}, ${n(normalizedC(cfg.treelineTemperatureC + 6))}, temp);
    let treeline = 1.0 - smoothstep(${n(normalizedC(cfg.treelineTemperatureC - 4))}, ${n(normalizedC(cfg.treelineTemperatureC + 7))}, temp);
    // Deep snow settles across colder slopes. The steepest rock faces and
    // wind-scoured margins can still emerge from the snowpack.
    let threshold = 0.49 + 0.08 * desert + 0.17 * freezing + 0.15 * deepCold + 0.12 * woods + detail * 0.15;
    let rock = smoothstep(threshold - 0.16, threshold + 0.16, slope);
    let soil = 1.0 - rock;
    let snow = freezing * soil;
    let sand = smoothstep(0.62, 0.97, desert) * (1.0 - smoothstep(0.32, 0.62, slope)) * (soil - snow);
    let growing = soil - (snow + sand);
    // Wet flat ground: in the lowlands, and in a cool climate on uplands too (where little evaporates, peat builds on
    // any flat wet ground: the north's raised bogs and upland mires).
    let cool = 1.0 - smoothstep(${n(normalizedC(19))}, ${n(normalizedC(25))}, temp);
    let wetLowland = smoothstep(${n(cfg.marshHumidity - 0.065)}, ${n(cfg.marshHumidity + 0.035)}, moist)
        * (1.0 - smoothstep(0.025, 0.115, slope))
        * mix(1.0 - smoothstep(120.0, 1050.0, elevationM), 1.0 - smoothstep(2600.0, 4000.0, elevationM), cool);
    let marsh = growing * wetLowland * (1.0 - treeline * 0.72);
    let upland = growing - marsh;
    let tundra = treeline * upland;
    let forest = woods * (upland - tundra);
    return BiomeCover(max(upland - tundra - forest, 0.0), forest, marsh, tundra, snow, sand, rock);
}

// A continuous bedrock province coordinate, with granite between basalt
// and the sedimentary end. Weights travel together through material LODs.
fn biomeLithology(province: f32) -> vec3<f32> {
    let basalt = 1.0 - smoothstep(${n(0.20 - cfg.graniteBias * 0.46)}, ${n(0.43 - cfg.graniteBias * 0.46)}, province);
    let sediment = smoothstep(${n(0.56 + cfg.graniteBias * 0.60 - cfg.sandstoneBias)}, ${n(0.79 + cfg.graniteBias * 0.60 - cfg.sandstoneBias)}, province) * (1.0 - basalt);
    return vec3<f32>(basalt, 1.0 - basalt - sediment, sediment);
}
`;
}
