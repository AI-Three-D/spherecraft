import { biomeCoverWGSL } from '../../core/world/common/biomeCover.wgsl.js';

const n = value => Number(value).toFixed(7);
const normalizedC = c => (c + 30) / 70;

export function biomeLandscapeWGSL(cfg) {
    if (!cfg?.enabled) return '';
    const angle = cfg.duneWindDegrees * Math.PI / 180;
    const wind = [Math.cos(angle), 0, Math.sin(angle)];
    const vec = a => `vec3<f32>(${a.map(n).join(', ')})`;
    return biomeCoverWGSL(cfg) + /* wgsl */`
var<private> gLandscapeClimate: vec2<f32>;
var<private> gLandscapeClimateValid: bool;
struct BiomeClimateD { temperature: vec4<f32>, humidity: vec4<f32> };
var<private> gLandscapeSeaClimate: BiomeClimateD;
var<private> gLandscapeSeaClimateValid: bool;

fn biomeGlacierClimate(temperature: f32, humidity: f32, heightAboveSeaM: f32, slope: f32) -> f32 {
    let cold = 1.0 - smoothstep(${n(normalizedC(cfg.glacierTemperatureC - 4))}, ${n(normalizedC(cfg.glacierTemperatureC + 3))}, temperature);
    return cold * smoothstep(0.29, 0.49, humidity) * smoothstep(730.0, 1300.0, heightAboveSeaM)
        * (1.0 - smoothstep(0.49, 0.77, slope));
}

fn biomeSeaClimate_d(dir: vec3<f32>, seed: i32) -> BiomeClimateD {
    // Sine latitude, a wet equatorial belt, a subtropical dry belt, and
    // a secondary storm track. Regional noise breaks up the belts.
    if (uniforms.climateParams.w < 0.5) { return BiomeClimateD(dConst(0.5), dConst(0.5)); }
    let y = dClamp(vec4<f32>(dir.y, 0.0, 1.0, 0.0), -0.9999, 0.9999);
    let lat = dSmoothAbs(y, 0.015);
    let region = fbmAuto_d(dir, ${n(cfg.humidityRegionM / 1000)}, 2, seed + 5071, 2.0, 0.47);
    let local = fbmAuto_d(dir, ${n(cfg.humidityLocalM / 1000)}, 1, seed + 5127, 2.0, 0.5);
    let t = dConst(uniforms.climateParams.y + ${n(cfg.temperatureOffsetC + 30)})
        - dSmoothstep(0.10, 0.97, lat) * ${n(cfg.temperatureContrastC)}
        + region * ${n(cfg.temperatureNoiseC)};
    let belt = dClamp(lat + region * 0.115, 0.0, 1.0);
    let subtropical = dMul(dSmoothstep(0.13, 0.42, belt), dConst(1.0) - dSmoothstep(0.49, 0.67, belt));
    let storm = dMul(dSmoothstep(0.48, 0.78, belt), dConst(1.0) - dSmoothstep(0.86, 0.99, belt));
    let m = dConst(${n(0.56 + cfg.humidityOffset)}) - subtropical * 0.29 + storm * 0.14
        + region * ${n(cfg.humidityContrast)} + local * ${n(cfg.humidityContrast * 0.32)};
    return BiomeClimateD(t / 70.0, m);
}

fn biomeAtElevation_d(sea: BiomeClimateD, h: vec4<f32>) -> BiomeClimateD {
    if (uniforms.climateParams.w < 0.5) { return sea; }
    let metres = h * maxTerrainHeightM();
    let temperature = sea.temperature + metres * (uniforms.climateParams.x / 70000.0);
    let humidity = sea.humidity - dSmoothstep(500.0, 3700.0, metres) * ${n(cfg.elevationDrying)};
    return BiomeClimateD(dClamp(temperature, 0.0, 1.0), dClamp(humidity, 0.0, 1.0));
}

fn biomeClimateAt(dir: vec3<f32>, h: f32, seed: i32) -> vec2<f32> {
    if (gLandscapeClimateValid) { return gLandscapeClimate; }
    let climate = biomeAtElevation_d(biomeSeaClimate_d(dir, seed), dConst(h));
    return vec2<f32>(climate.temperature.x, climate.humidity.x);
}
fn biomeProvince_d(dir: vec3<f32>, seed: i32) -> vec4<f32> {
    let field = fbmAuto_d(dir, ${n(cfg.bedrockRegionM / 1000)}, 2, seed + 7300, 2.0, 0.45);
    return dClamp(dConst(0.50) + field * ${n(cfg.bedrockContrast)}, 0.0, 1.0);
}

fn biomeErosionStyle(province: vec4<f32>) -> vec4<f32> {
    let enter = dSmoothstep(${n(0.20 - cfg.graniteBias * 0.46)}, ${n(0.43 - cfg.graniteBias * 0.46)}, province);
    let exit = dSmoothstep(${n(0.56 + cfg.graniteBias * 0.60 - cfg.sandstoneBias)}, ${n(0.79 + cfg.graniteBias * 0.60 - cfg.sandstoneBias)}, province);
    return dMul(enter, dConst(1.0) - exit);
}

fn biomeWeathering(humidity: vec4<f32>) -> vec4<f32> {
    return (dConst(1.0) + (humidity - dConst(0.5)) * ${n(cfg.weatheringContrast * 2)}) * ${n(cfg.erosion)};
}
` + (cfg.duneHeightM > 0 ? /* wgsl */`
fn biomeDunes_d(dir: vec3<f32>, seed: i32, climate: BiomeClimateD, land: vec4<f32>, relief: vec4<f32>) -> vec4<f32> {
    let dry = dConst(1.0) - dSmoothstep(${n(cfg.desertHumidity - cfg.transitionWidth * 1.25)}, ${n(cfg.desertHumidity - cfg.transitionWidth * 0.75)}, climate.humidity);
    let hot = dSmoothstep(0.59, 0.69, climate.temperature);
    let sea = uniforms.waterParams.y * maxTerrainHeightM();
    let aboveShore = dSmoothstep(sea + 14.0, sea + 65.0, land * maxTerrainHeightM());
    let lowRelief = dConst(1.0) - dSmoothstep(30.0, 150.0, relief * maxTerrainHeightM());
    // The inherited inclination is a placement gate. Its derivative would
    // require second derivatives of all underlying landforms.
    let grade = length(terrainSurfaceGradient(land, dir)) * maxTerrainHeightM();
    let flat = 1.0 - smoothstep(0.045, 0.13, grade);
    let deposition = dMul(dMul(dry, hot), dMul(aboveShore, lowRelief)) * flat;
    if (deposition.x <= 0.001) { return dConst(0.0); }

    let field = fbmAuto_d(dir, ${n(cfg.duneFieldM / 1000)}, 2, seed + 13419, 2.0, 0.46);
    let sheet = dSmoothstep(-0.02, 0.26, field);
    if (sheet.x <= 0.001) { return dConst(0.0); }

    // Individual crescent dunes have finite support in both directions.
    // The toes taper away before crossing the edge of each staggered cell.
    let warp = fbmAuto_d(dir, ${n(cfg.duneSpacingM * 0.004)}, 2, seed + 13463, 2.0, 0.43);
    let wind = ${vec(wind)};
    let crosswind = vec3<f32>(-wind.z, 0.0, wind.x);
    let along = wind * (noiseReferenceRadiusM() / ${n(cfg.duneSpacingM)});
    let across = crosswind * (noiseReferenceRadiusM() / ${n(cfg.duneSpacingM * 1.5)});
    let y = vec4<f32>(dot(dir, across), across) - warp * 0.40;
    let row = floor(y.x);
    let x = vec4<f32>(dot(dir, along), along) + warp * 0.36 + dConst(row * 0.39);
    let column = floor(x.x);
    let cell = vec2<i32>(i32(column), i32(row));
    let rand = hashToVec3_01(hash2d(cell, seed + 13513));
    if (rand.x < 0.24) { return dConst(0.0); }
    let width = mix(0.22, 0.41, rand.y);
    let v = (y - dConst(row + 0.5 + 0.12 * (rand.z - 0.5))) / width;
    let v2 = dMul(v, v);
    let taper = dConst(1.0) - dSmoothstep(0.03, 1.0, v2);
    let crest = v2 * (0.12 + 0.07 * rand.z) + v * (rand.x - 0.6) * 0.07;
    let u = x - dConst(column + 0.5 + (rand.y - 0.5) * 0.105) - crest;
    let stoss = dSmoothstep(-0.37, 0.0, u);
    let leeWidth = mix(0.12, 0.17, rand.z);
    let lee = dConst(1.0) - dSmoothstep(0.0, leeWidth, u);
    // Cap relief against the width of the slip face to keep loose sand below
    // its angle of repose, including when a preset requests taller dunes.
    let height = min(${n(cfg.duneHeightM)}, leeWidth * ${n(0.32 * cfg.duneSpacingM)}) * mix(0.42, 1.0, rand.x);
    let mound = dMul(taper, dMul(stoss, lee));
    return dMul(dMul(deposition, sheet), mound) * height / maxTerrainHeightM();
}
` : '') + (cfg.rockReliefM > 0 ? /* wgsl */`
fn biomeBedrockRelief_d(dir: vec3<f32>, seed: i32, land: vec4<f32>, relief: vec4<f32>, province: vec4<f32>) -> vec4<f32> {
    let mountain = dSmoothstep(170.0, 790.0, relief * maxTerrainHeightM());
    if (mountain.x <= 0.001) { return dConst(0.0); }
    let basalt = dConst(1.0) - dSmoothstep(${n(0.20 - cfg.graniteBias * 0.46)}, ${n(0.43 - cfg.graniteBias * 0.46)}, province);
    let sediment = dMul(dSmoothstep(${n(0.56 + cfg.graniteBias * 0.60 - cfg.sandstoneBias)}, ${n(0.79 + cfg.graniteBias * 0.60 - cfg.sandstoneBias)}, province), dConst(1.0) - basalt);
    let grain = fbmAuto_d(dir, 0.46, 2, seed + 7357, 2.07, 0.43);
    let granite = (dConst(0.49) - dSmoothAbs(grain, 0.105)) * 1.55; // jointed ridges and tors
    let joint = dSmoothstep(-0.33, 0.12, grain) - dConst(0.5); // broad blocky traps
    let dip = vec3<f32>(0.19, -0.12, 0.23) * noiseReferenceRadiusM();
    let bed = land * maxTerrainHeightM() + vec4<f32>(dot(dir, dip), dip);
    let outcrop = dSmoothstep(0.14, 0.39, grain);
    let phase = bed * ${n(2 * Math.PI / cfg.beddingThicknessM)} + grain * 3.8;
    let ledge = (dSmoothstep(0.05, 0.80, dCos(phase)) - dConst(0.28)) * 0.58;
    let strata = grain * 0.33 + dMul(outcrop, ledge);
    let rock = dMix(dMix(granite * 0.75, joint, basalt), strata, sediment);
    return dMul(mountain, dClamp(rock, -1.0, 1.0)) * ${n(cfg.rockReliefM)} / maxTerrainHeightM();
}
` : '');
}
