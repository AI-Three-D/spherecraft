// js/world/shaders/webgpu/advancedTerrainCompute.wgsl.js
import { usesBiomeLandscape } from '../../terrain-generator/biomeLandscapeConfig.js';
import { biomeLandscapeWGSL } from '../../../../templates/terrain-shaders/biomeLandscape.wgsl.js';
import { createNoiseLibrary } from "./noiseLibrary.wgsl.js";
import { createTerrainFeatureToggleWgsl } from '../../terrain-generator/terrainFeatureToggles.js';
import { createBiomeScoringWGSL } from "./biomeScoring.wgsl.js";
import { createRiverCarveWgsl } from '../../water/riverCarve.wgsl.js';
import { createRegionalTerrainWgsl } from '../../terrain-generator/regionalTerrain.wgsl.js';
import { planetCutPreviewWgsl, terrainWetnessWgsl } from '../../terrain-generator/planetCutPreview.wgsl.js';
import { GROUND_SINE_WGSL, TILE_NORMAL_EDGE_TEXELS } from './tileNormalBand.js';
import { createRegionalShapeWgsl } from '../../terrain-generator/regionalShape.wgsl.js';

function wgslFloat(value, fallback) {
  const n = Number.isFinite(value) ? value : fallback;
  return Number(n).toFixed(6);
}

const wgslNum = (v) => {
  const s = String(Number(v));
  return /[.eE]/.test(s) ? s : `${s}.0`;
};
const wgslVec = (arr) => `vec${arr.length}<f32>(${arr.map(wgslNum).join(', ')})`;

// The game applies the configured RuneVision filter to the spherical land height.
// The lab can compile it out to sample the proto-planet.
function createErosionFilterLandWgsl(cfg, createFeature, biomeLandscape, enabled) {
  if (!cfg || !Number.isFinite(cfg.strength)) {
    throw new Error('createAdvancedTerrainComputeShader requires options.erosionFilter (TerrainGenerationConfig.erosionFilter)');
  }
  const result = `
struct ErosionLandResult {
    // Dual-number height change and local filter amount.
    delta: vec4<f32>,
    amount: vec4<f32>,
}
`;
  // The lab samples the same planet with this filter compiled out. The
  // remaining synthesis bands still run with their regular terrain options.
  if (!enabled) return result + `
const EROSION_MESO_KEEP: f32 = 1.0;
fn erosionFilterLand_d(unitDir: vec3f, land: vec4f, reliefNorm: vec4f, variationFloor: vec4f${biomeLandscape ? ', humidity: vec4f, province: vec4f' : ''}) -> ErosionLandResult {
    return ErosionLandResult(vec4f(0.0), vec4f(0.0));
}
`;
  return result + createFeature() + `
fn erosionConfiguredParams() -> ErosionParams {
    var prm: ErosionParams;
    prm.strength = ${wgslNum(cfg.strength)};
    prm.gullyWeight = ${wgslNum(cfg.gullyWeight)};
    prm.detail = ${wgslNum(cfg.detail)};
    prm.rounding = ${wgslVec(cfg.rounding)};
    prm.onset = ${wgslVec(cfg.onset)};
    prm.assumedSlope = ${wgslVec(cfg.assumedSlope)};
    prm.scale = ${wgslNum(cfg.scale)};
    prm.octaves = ${Math.round(cfg.octaves)};
    prm.lacunarity = ${wgslNum(cfg.lacunarity)};
    prm.gain = ${wgslNum(cfg.gain)};
    prm.cellScale = ${wgslNum(cfg.cellScale)};
    prm.normalization = ${wgslNum(cfg.normalization)};
    prm.normalSquash = ${wgslNum(cfg.normalSquash)};
    prm.seed = ${Math.round(cfg.seed)};
    prm.inputRounding = -1.0;
    return prm;
}

// Fraction of meso2 kept where erosion runs at full amount.
const EROSION_MESO_KEEP: f32 = ${wgslNum(cfg.mesoKeep)};

// Erosion style (dual, 0..1): 0 = rounded, 1 = jagged. A noise field
// with wavelength styleScaleM, shifted by styleBias.
fn terrainStyle_d(unitDir: vec3<f32>) -> vec4<f32> {
    let n = fbmAuto_d(unitDir, ${wgslNum(cfg.styleScaleM / 1000)}, 3, uniforms.seed + 7300, 2.0, 0.5);
    return dSmoothstep(-0.15, 0.15, n + dConst(${wgslNum(cfg.styleBias)}));
}

// Relief ramp (dual, 0..1) of the erosion amount: reliefNorm (normalized
// height of the large landforms) from reliefStartM to reliefFullM.
fn erosionReliefRamp_d(reliefNorm: vec4<f32>) -> vec4<f32> {
    return dSmoothstep(${wgslNum(cfg.reliefStartM)}, ${wgslNum(cfg.reliefFullM)}, reliefNorm * maxTerrainHeightM());
}

// Erodes a slope-continuous landform (dual: normalized height + gradient
// w.r.t. unitDir) and returns the height change. reliefNorm: the summed
// height of the large landforms (foothills, big lone hills, mountains).
// - Amount = variation x mix(lowReliefAmount, 1, relief ramp) x style
//   strength x steepness:
//   variation is a noise field (wavelength variationScaleM) between
//   variationMin and 1, so some regions erode hard and others stay smooth,
//   raised toward 1 by variationFloor (the mountains: always carved);
//   the relief ramp goes from reliefStartM to reliefFullM; steepness ramps
//   with the input slope from sharpSlopeStart to sharpSlopeFull.
//   Strength = strength x amount.
//   Style strength goes from styleStrength[0] (rounded) to [1] (jagged).
// - Rounding: ridge and crease rounding from the style pairs, blended to
//   lowAmountRounding as the amount falls from softAmountNone to
//   softAmountFull.
// - Fade target: relief over fadeRangeM, mapped to [-1, 1].
// - Height offset -fadeTarget * initialFadeWeight removes the initial fade
//   target's whole contribution (it reaches every octave through the stacked
//   masks), leaving the gully structure: flat ground keeps its height and the
//   landform is not reshaped. (Cancelling only (1 - initialMask) * magnitude
//   over-cancelled where later masks were partly open: rings around flat
//   hilltops and valley floors.)
// Slope deltas are the filter's approximate derivatives (as in the
// original), plus the first-order terms of the amount and the offset.
fn erosionFilterLand_d(unitDir: vec3<f32>, land: vec4<f32>, reliefNorm: vec4<f32>, variationFloor: vec4<f32>${biomeLandscape ? ', humidity: vec4<f32>, province: vec4<f32>' : ''}) -> ErosionLandResult {
    var r: ErosionLandResult;
    r.delta = vec4<f32>(0.0);
    r.amount = vec4<f32>(0.0);
    let maxH = maxTerrainHeightM();
    // Steepness: full erosion on steep ground, fading out toward flat ground.
    // Summits, saddles and valley floors are where the gully direction spins
    // around a point (pinches, bowties); this keeps gullies away from them
    // and makes erosion lighter on gentle hills. Its gradient (a second
    // derivative of the landform) is not tracked.
    let slope = terrainSurfaceGradient(land, unitDir) * maxH;
    let steepness = smoothstep(${wgslNum(cfg.sharpSlopeStart)}, ${wgslNum(cfg.sharpSlopeFull)}, length(slope));
    if (steepness <= 0.0) { return r; }
    let style = ${biomeLandscape ? 'biomeErosionStyle(province)' : 'terrainStyle_d(unitDir)'};
    let reliefRamp = erosionReliefRamp_d(reliefNorm);
    let varN = fbmAuto_d(unitDir, ${wgslNum(cfg.variationScaleM / 1000)}, 3, uniforms.seed + 7100, 2.0, 0.5);
    let variationN = dConst(${wgslNum(cfg.variationMin)}) + dSmoothstep(-0.35, 0.35, varN) * (1.0 - ${wgslNum(cfg.variationMin)});
    // variationFloor (0..1) raises it smoothly toward 1: 1 - (1 - v)(1 - floor).
    let variation = dConst(1.0) - dMul(dConst(1.0) - variationN, dConst(1.0) - variationFloor);
    let styleStrength = dConst(${wgslNum(cfg.styleStrength[0])}) + style * ${wgslNum(cfg.styleStrength[1] - cfg.styleStrength[0])};
    let reliefAmount = dMul(dMul(variation, dConst(${wgslNum(cfg.lowReliefAmount)}) + reliefRamp * (1.0 - ${wgslNum(cfg.lowReliefAmount)})), styleStrength);
    let amount = ${biomeLandscape ? 'dMul(reliefAmount, biomeWeathering(humidity))' : 'reliefAmount'} * steepness;
    r.amount = amount;
    if (amount.x <= 0.001) { return r; }
    let R = noiseReferenceRadiusM();
    let relief = reliefNorm * maxH;
    var prm = erosionConfiguredParams();
    prm.strength *= amount.x;
    // Light erosion gets rounded ridges and creases: with the default sharp
    // creases, shallow gullies read as thin etched lines on gentle terrain.
    let soft = 1.0 - smoothstep(${wgslNum(cfg.softAmountFull)}, ${wgslNum(cfg.softAmountNone)}, amount.x);
    let fadeRaw = relief.x / ${wgslNum(cfg.fadeRangeM)} * 2.0 - 1.0;
    let fadeTarget = clamp(fadeRaw, -1.0, 1.0);
    // Input mask (first octave onset): the configured rounding, softened
    // at low amount. The style sets only the octaves' ridge and crease
    // rounding; through the input mask a high rounding also held back the
    // first octave, and rounded mountains lost their big valleys.
    let inputBase = mix(${wgslNum(cfg.rounding[1])}, ${wgslNum(cfg.rounding[0])}, clamp(fadeTarget + 0.5, 0.0, 1.0));
    prm.inputRounding = mix(inputBase, ${wgslNum(cfg.lowAmountRounding)}, soft) * ${wgslNum(cfg.rounding[2])};
    let ridgeRounding = mix(${wgslNum(cfg.styleRidgeRounding[0])}, ${wgslNum(cfg.styleRidgeRounding[1])}, style.x);
    let creaseRounding = mix(${wgslNum(cfg.styleCreaseRounding[0])}, ${wgslNum(cfg.styleCreaseRounding[1])}, style.x);
    prm.rounding.x = mix(ridgeRounding, ${wgslNum(cfg.lowAmountRounding)}, soft);
    prm.rounding.y = mix(creaseRounding, ${wgslNum(cfg.lowAmountRounding)}, soft);
    let e = erosionFilterSphere(unitDir * R, unitDir, land.x * maxH, slope, fadeTarget, prm);
    let keep = e.initialFadeWeight;
    let dh = e.heightDelta - fadeTarget * keep;
    // d(fadeTarget)/d(unitDir) where unclamped.
    let fadeGrad = select(vec3<f32>(0.0), relief.yzw * (2.0 / ${wgslNum(cfg.fadeRangeM)}), abs(fadeRaw) < 1.0);
    // The output scales ~linearly with strength: d(dh)/dx += dh / amount * d(amount)/dx.
    let amountGrad = amount.yzw * (dh / max(amount.x, 1e-3));
    let dGrad = e.slopeDelta * (R / maxH) - fadeGrad * (keep / maxH) + amountGrad / maxH;
    r.delta = vec4<f32>(dh / maxH, dGrad);
    return r;
}
`;
}

export function createAdvancedTerrainComputeShader(options = {}) {
  const shaderBundle = options?.terrainShaderBundle;
  if (!shaderBundle) {
    throw new Error('createAdvancedTerrainComputeShader requires options.terrainShaderBundle');
  }
  const baseGenerators = shaderBundle.baseGenerators;
  if (!baseGenerators) {
    throw new Error('createAdvancedTerrainComputeShader requires options.terrainShaderBundle.baseGenerators');
  }
  const baseId = options?.baseGenerator ?? 'earthLike';
  const base = baseGenerators[baseId] ?? baseGenerators.earthLike;
  const {
    createTerrainCommon,
    createSurfaceCommon,
    createTerrainFeatureContinents,
    createTerrainFeaturePlains,
    createTerrainFeatureHills,
    createTerrainFeatureMountains,
    createTerrainFeatureCanyons,
    createTerrainFeatureLoneHills,
    createTerrainFeatureMicro,
    createTerrainFeatureMesoDetail,
    createTerrainFeatureRivers,
    createTerrainFeatureErosionSeeds,
    createTerrainFeatureErosionFilter,
  } = shaderBundle;
  // Every feature module is part of the shader source (the height function
  // calls them). To switch a feature off use terrain.features or
  // qtDiag.setTerrainFeatures (terrainFeatureToggles.js), not the bundle.
  const missing = [
    'createTerrainCommon', 'createSurfaceCommon', 'createTerrainFeatureContinents',
    'createTerrainFeaturePlains', 'createTerrainFeatureHills', 'createTerrainFeatureMountains',
    'createTerrainFeatureCanyons', 'createTerrainFeatureLoneHills', 'createTerrainFeatureMicro',
    'createTerrainFeatureMesoDetail', 'createTerrainFeatureRivers',
    'createTerrainFeatureErosionSeeds', 'createTerrainFeatureErosionFilter',
  ].filter(name => typeof shaderBundle[name] !== 'function');
  if (missing.length) {
    throw new Error(
      `terrainShaderBundle is missing ${missing.join(', ')}. All feature modules are required; ` +
      'switch features off with terrain.features or qtDiag.setTerrainFeatures instead.'
    );
  }
  const outputFormat = options?.outputFormat ?? 'rgba32float';
  const hasHeightBindings = options?.hasHeightBindings ?? false;
  const hasTileBindings = options?.hasTileBindings ?? false;
  const hasBaseHeightBinding = hasHeightBindings && options?.hasBaseHeightBinding === true;
  const hasSmoothSplatIdsBinding = options?.hasSmoothSplatIdsBinding === true;
  const hasBiomeClimateBinding = options?.hasBiomeClimateBinding === true;
  const hasBiomeHeightBinding = options?.hasBiomeHeightBinding === true;
  const maxBiomes = options?.maxBiomes ?? 16;
  const useFixedMaterialFamilySplats = options?.fixedMaterialFamiliesEnabled === true;
  const landscape = usesBiomeLandscape(options, baseId) ? options.biomeLandscape : null;
  const erosionFilterWgsl = createErosionFilterLandWgsl(
    options.erosionFilter, createTerrainFeatureErosionFilter, landscape, options.proceduralErosion !== false
  );
  const authoredSplatSourceMinProbability = Math.max(
    0.0,
    Math.min(1.0, Number.isFinite(options?.authoredSplatSourceMinProbability)
      ? options.authoredSplatSourceMinProbability
      : 0.18)
  );
  const authoredSplatSourceMinProbabilityFade = Math.max(
    0.001,
    Number.isFinite(options?.authoredSplatSourceMinProbabilityFade)
      ? options.authoredSplatSourceMinProbabilityFade
      : 0.10
  );
  const authoredSplatSourceWinnerSnapStart = Math.max(
    0.0,
    Math.min(1.0, Number.isFinite(options?.authoredSplatSourceWinnerSnapStart)
      ? options.authoredSplatSourceWinnerSnapStart
      : 0.55)
  );
  const authoredSplatSourceWinnerSnapEnd = Math.max(
    authoredSplatSourceWinnerSnapStart + 0.001,
    Math.min(1.0, Number.isFinite(options?.authoredSplatSourceWinnerSnapEnd)
      ? options.authoredSplatSourceWinnerSnapEnd
      : 0.70)
  );

  return [
    base.constants(),
    `
struct Uniforms {
    chunkCoord: vec2<i32>,
    chunkSize: i32,
    chunkGridSize: i32,
    seed: i32,

    biomeScale: f32,
    regionScale: f32,
    detailScale: f32,
    ridgeScale: f32,
    valleyScale: f32,
    plateauScale: f32,

    worldScale: f32,
    outputType: i32,
    face: i32,

    debugMode: i32,
    // Bit set = terrain feature off (terrainFeatureToggles.js, TF_*).
    featureDisableMask: u32,
    uvOffset:  vec2<f32>,

    continentParams: vec4<f32>,
    tectonicParams: vec4<f32>,
    waterParams: vec4<f32>,
    erosionParams: vec4<f32>,
    volcanicParams: vec4<f32>,
    climateParams: vec4<f32>,

    _pad2: vec4<f32>,
    _pad3: vec4<f32>,
    _pad4: vec4<f32>,
    _pad5: vec4<f32>,

    climateZone0: vec4<f32>,
    climateZone0Extra: vec4<f32>,
    climateZone1: vec4<f32>,
    climateZone1Extra: vec4<f32>,
    climateZone2: vec4<f32>,
    climateZone2Extra: vec4<f32>,
    climateZone3: vec4<f32>,
    climateZone3Extra: vec4<f32>,
    climateZone4: vec4<f32>,
    climateZone4Extra: vec4<f32>,

    // River channel (walking-skeleton scope: one fixed straight channel).
    // riverAnchor.xyz = unit direction from planet origin to the channel's
    // centerline anchor point; .w = enabled (0/1).
    // riverChannelDir.xyz = unit tangent direction the channel runs along
    // (must be perpendicular to riverAnchor.xyz); .w unused.
    // riverParams = (halfWidth meters, depth meters, length meters, unused).
    // See templates/terrain-shaders/features/featureRivers.wgsl.js.
    riverAnchor: vec4<f32>,
    riverChannelDir: vec4<f32>,
    riverParams: vec4<f32>,

    // Traced river path (HydrologyPrecompute.js): a polyline in the same
    // (along, across) coordinate space riverAnchor/riverChannelDir define,
    // found by steepest-descent flow routing over the real terrain instead
    // of authored as a straight line. Each point is
    // (along, across, widthScale, depthScale) — widthScale/depthScale scale
    // riverParams.x/.y by how much drainage area passes through that point.
    // riverPathCount == 0 means no path was found; featureRiverHeight()
    // falls back to a straight line through riverAnchor/riverChannelDir in
    // that case. See templates/terrain-shaders/features/featureRivers.wgsl.js.
    riverPathCount: i32,
    _riverPathPad0: i32,
    _riverPathPad1: i32,
    _riverPathPad2: i32,
    riverPath: array<vec4<f32>, 16>,

    // Stage-2 confirmed erosion-seed basins (ErosionSeedVerifier.js): of
    // the (up to 9) level-1 candidates featureErosionSeedsHeight() places
    // near the reference point, the ones verified to actually sit in a
    // real basin get upgraded here instead of staying at the level-1
    // nudge's own small size. Each entry is
    // (regionX, regionY, radiusScale, depthScale); regionX/Y are the same
    // integer region coordinates featureErosionSeedsHeight() computes
    // internally, stored as f32 (exact for the small integers involved).
    // erosionConfirmedCount == 0 means nothing survived verification yet
    // (or it hasn't run) — every candidate stays at level-1 nudge size in
    // that case, which is the correct, self-consistent fallback, not an
    // error state. See templates/terrain-shaders/features/featureErosionSeeds.wgsl.js.
    erosionConfirmedCount: i32,
    _erosionConfirmedPad0: i32,
    _erosionConfirmedPad1: i32,
    _erosionConfirmedPad2: i32,
    erosionConfirmed: array<vec4<f32>, 9>,
};

${createBiomeScoringWGSL({ maxBiomes })}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var outputTexture: texture_storage_2d<${outputFormat}, write>;
${hasHeightBindings ? '@group(0) @binding(2) var heightMap: texture_2d<f32>;' : ''}
${hasTileBindings ? '@group(0) @binding(3) var tileMap: texture_2d<f32>;' : ''}
${hasBaseHeightBinding ? '@group(0) @binding(4) var baseHeightMap: texture_2d<f32>;' : ''}
${hasSmoothSplatIdsBinding ? '@group(0) @binding(5) var smoothSplatIdsTexture: texture_storage_2d<rgba8unorm, write>;' : ''}
${hasBiomeClimateBinding ? '@group(0) @binding(5) var biomeClimateOut: texture_storage_2d<rgba8unorm, write>;' : ''}
${hasBiomeHeightBinding ? '@group(0) @binding(6) var biomeHeightOut: texture_storage_2d<r32float, write>;' : ''}
@group(1) @binding(0) var<uniform> biomeConfigUniforms: BiomeUniforms;

const AUTHORED_SPLAT_SOURCE_MIN_PROBABILITY: f32 = ${wgslFloat(authoredSplatSourceMinProbability, 0.18)};
const AUTHORED_SPLAT_SOURCE_MIN_PROBABILITY_FADE: f32 = ${wgslFloat(authoredSplatSourceMinProbabilityFade, 0.10)};
const AUTHORED_SPLAT_SOURCE_WINNER_SNAP_START: f32 = ${wgslFloat(authoredSplatSourceWinnerSnapStart, 0.55)};
const AUTHORED_SPLAT_SOURCE_WINNER_SNAP_END: f32 = ${wgslFloat(authoredSplatSourceWinnerSnapEnd, 0.70)};
const USE_FIXED_MATERIAL_FAMILY_SPLATS: bool = ${useFixedMaterialFamilySplats ? 'true' : 'false'};

fn getSpherePoint(face: i32, u: f32, v: f32) -> vec3<f32> {
    var cubePos: vec3<f32>;
    let x = u * 2.0 - 1.0;
    let y = v * 2.0 - 1.0;

    if (face == 0) { cubePos = vec3<f32>( 1.0, y, -x); }
    else if (face == 1) { cubePos = vec3<f32>(-1.0, y,  x); }
    else if (face == 2) { cubePos = vec3<f32>( x,  1.0, -y); }
    else if (face == 3) { cubePos = vec3<f32>( x, -1.0,  y); }
    else if (face == 4) { cubePos = vec3<f32>( x,  y,  1.0); }
    else { cubePos = vec3<f32>(-x,  y, -1.0); }

    return normalize(cubePos);
}

    struct NormalSlope {
    n: vec3<f32>,
    slope: f32,
};

${GROUND_SINE_WGSL}
fn slopeFromNormal(nIn: vec3<f32>, upIn: vec3<f32>) -> f32 {
    let n = normalize(nIn);
    let up = normalize(upIn);
    let d = clamp(abs(dot(n, up)), 0.0, 1.0);
    return clamp(sqrt(max(0.0, 1.0 - d * d)), 0.0, 1.0);
}

fn hemiOctEncode(n: vec3<f32>) -> vec2<f32> {
    return n.xy * (1.0 / (abs(n.x) + abs(n.y) + n.z));
}

fn computeNormalSlopeFlat(wx: f32, wy: f32) -> NormalSlope {
    let eps = 1.0;

    let hL = calculateTerrainHeight(wx - eps, wy, uniforms.seed, vec3<f32>(0.0, 1.0, 0.0));
    let hR = calculateTerrainHeight(wx + eps, wy, uniforms.seed, vec3<f32>(0.0, 1.0, 0.0));
    let hD = calculateTerrainHeight(wx, wy - eps, uniforms.seed, vec3<f32>(0.0, 1.0, 0.0));
    let hU = calculateTerrainHeight(wx, wy + eps, uniforms.seed, vec3<f32>(0.0, 1.0, 0.0));

    let dHx = (hR - hL) / (2.0 * eps);
    let dHy = (hU - hD) / (2.0 * eps);

    let heightScale = normalDisplacementScale();
    let n = normalize(vec3<f32>(-dHx * heightScale, 1.0, -dHy * heightScale));

    var ns: NormalSlope;
    ns.n = n;
    ns.slope = slopeFromNormal(n, vec3<f32>(0.0, 1.0, 0.0));
    return ns;
}

// Slope (sine of the tilt from local up) of the displaced sphere
// dir * (1 + h * nd) given the height's tangential surface gradient.
fn slopeFromSurfaceGradient(gSurf: vec3<f32>, h: f32) -> f32 {
    let a = 1.0 + h * normalDisplacementScale();
    let b = length(gSurf) * maxTerrainHeightM();
    return b / max(sqrt(a * a + b * b), 1e-12);
}

struct BaseHeightSlope {
    h: f32,
    slope: f32,
}

// Base height and the slope that drives tile classification and micro detail
// (cached in heightBase.g), from one dual-number evaluation: the exact
// surface gradient, independent of texel size, so the same at every LOD.
fn baseHeightSlopeSphere(face: i32, u: f32, v: f32, unitDir: vec3<f32>) -> BaseHeightSlope {
    var r: BaseHeightSlope;
    let hd = calculateTerrainHeightD(uniforms.seed, unitDir);
    r.h = hd.x;
    r.slope = slopeFromSurfaceGradient(terrainSurfaceGradient(hd, unitDir), hd.x);
    return r;
}

${hasHeightBindings ? `
fn sampleHeightAt(coord: vec2<i32>) -> f32 {
    return textureLoad(heightMap, coord, 0).r;
}

// Consumers of the tile interior skip the base-height apron. The splat
// passes cover the entire padded texture, so their offset is zero.
fn heightInputCoord(coord: vec2<i32>) -> vec2<i32> {
    let d = vec2<i32>(textureDimensions(heightMap)) - vec2<i32>(textureDimensions(outputTexture));
    return coord + max(d / 2, vec2<i32>(0));
}

${landscape ? `
// Less than half a step of the 8-bit climate, the same at a place whichever tile stores it. Temperature and humidity
// change by a step only every few hundred metres; rounded alone, each step would be a line across smooth ground
// (snow fields most of all). With this the steps' edges are fine grain and the filtered field follows the true one.
// A value already on a step keeps it.
fn landscapeClimateDither(dir: vec3<f32>) -> f32 {
    var v = bitcast<vec3<u32>>(dir) * 1664525u + 1013904223u;
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    v ^= v >> vec3<u32>(16u);
    v.x += v.y * v.z;
    return (f32(v.x >> 8u) / 16777216.0 - 0.5) * (0.98 / 255.0);
}

fn packLandscapeClimate(ground: vec4<f32>, cover: BiomeCover, ice: f32, dir: vec3<f32>, seed: i32) -> vec4<f32> {
    let neutral = 128.0 / 255.0;
    let grain = landscapeClimateDither(dir);
    if (ground.r <= uniforms.waterParams.y) { return vec4<f32>(ground.zw + grain, neutral, 0.5); }
    let vegetation = cover.grass + cover.forest + 0.68 * cover.marsh + 0.18 * cover.tundra;
    let coverSignal = neutral + vegetation * (1.0 - ice) * (1.0 - neutral) - ice * neutral;
    return vec4<f32>(ground.zw + grain, coverSignal + grain, biomeProvince_d(dir, seed).x + grain);
}

fn landscapeClimatePayload(ground: vec4<f32>, dir: vec3<f32>, seed: i32) -> vec4<f32> {
    let cover = biomeCover(ground.z, ground.w, ground.g, ground.r * maxTerrainHeightM(), 0.0, terrainWetness(dir));
    let ice = landscapeIceCover(ground.r, ground.g, ground.zw, dir, seed);
    return packLandscapeClimate(ground, cover, ice, dir, seed);
}

fn landscapeMicroM(cover: BiomeCover, dir: vec3<f32>, seed: i32, slope: f32) -> f32 {
    // One continuous displacement at a biome boundary. The mesh gets the
    // metre-scale relief; fine litter, ripples and grains are ground normals.
    let n = fbmAuto(dir.x, dir.z, dir, 0.039, 2, seed + 11241, 2.03, 0.5);
    let mounds = fbmAuto(dir.x, dir.z, dir, 0.125, 1, seed + 11259, 2.0, 0.5);
    let amplitude = 2.5 * cover.grass + 4.8 * cover.forest + 1.0 * cover.marsh + 3.3 * cover.tundra
        + 1.1 * cover.snow + 0.55 * cover.sand + 2.7 * cover.rock;
    return (n * 0.72 + mounds * 0.28) * amplitude * (1.0 - 0.26 * slope);
}

fn landscapeFinalHeight(baseH: f32, slope: f32, cover: BiomeCover, dir: vec3<f32>) -> f32 {
    var micro = 0.0;
    if (baseH > uniforms.waterParams.y && terrainFeatureOn(TF_MICRO_DETAIL)) {
        micro = landscapeMicroM(cover, dir, uniforms.seed, slope);
    }
    let gain = clamp(getTerrainProfile().microGain, 0.0, 5.0);
    let metres = riverCarveMicroAt(dir, baseH * maxTerrainHeightM(), micro * gain * regionalBasinMicroKeep(dir));
    return softClampHeight(baseH + regionalValleyMicro(metres / maxTerrainHeightM(), dir), -1.1, 1.8, 0.25);
}
` : ''}

fn sampleMicroHeightProcedural(face: i32, u: f32, v: f32, du: f32, dv: f32) -> f32 {
    let dir = getSpherePoint(face, u, v);
    let wx = dir.x;
    let wy = dir.z;

    let hs = baseHeightSlopeSphere(face, u, v, dir);
    let baseH = hs.h;
    let slope = hs.slope;

${landscape ? `
    var biomeMicro = 0.0;
    if (baseH > uniforms.waterParams.y && terrainFeatureOn(TF_MICRO_DETAIL)) {
        let cover = landscapeCoverAt(baseH, slope, dir, uniforms.seed);
        biomeMicro = landscapeMicroM(cover, dir, uniforms.seed, slope);
    }
    let gain = clamp(getTerrainProfile().microGain, 0.0, 5.0);
    let delta = riverCarveMicroAt(dir, baseH * maxTerrainHeightM(), biomeMicro * gain * regionalBasinMicroKeep(dir));
    return softClampHeight(baseH + regionalValleyMicro(delta / maxTerrainHeightM(), dir), -1.1, 1.8, 0.25);
` : `
    var tileType: u32 = determineTileType(baseH, slope, wx, wy, dir, uniforms.seed);
    let profile = getTerrainProfile();

    var dispMeters = DISP_MICRO_GENERIC;
    if (isForestFloorTile(tileType)) {
        dispMeters = DISP_MICRO_FOREST;
    } else if (isGrassTile(tileType)) {
        dispMeters = DISP_MICRO_GRASS;
    } else if (isSandTile(tileType)) {
        let t = smoothstep(0.25, 0.65, slope);
        dispMeters = mix(DISP_MICRO_SAND_FLAT, DISP_MICRO_SAND_STEEP, t);
    } else if (tileType == SURFACE_WATER) {
        dispMeters = 0.0;
    }

    // if, not select(): select evaluates tileMicroDetail even when unused.
    var micro = 0.0;
    if (dispMeters > 0.0 && terrainFeatureOn(TF_MICRO_DETAIL)) {
        micro = tileMicroDetail(wx, wy, dir, uniforms.seed, slope, profile, tileType);
    }
    let microGain = clamp(profile.microGain, 0.0, 5.0);
    // No micro detail in river channels (it would raise the carved bed), none crossing the water's level beside them.
    let microH = regionalValleyMicro(riverCarveMicroAt(dir, baseH * maxTerrainHeightM(), micro * dispMeters * microGain * regionalBasinMicroKeep(dir)) / maxTerrainHeightM(), dir);
    return softClampHeight(baseH + microH, -1.1, 1.8, 0.25);
`}
}

// Stable base-height-only boundary sampler.
// Used at chunk texture edges instead of sampleMicroHeightProcedural to avoid
// cross-chunk normal seams. The micro-detail FBM is sensitive to sub-ULP UV
// differences that arise from the two different float-arithmetic paths each
// neighboring chunk uses to compute the same boundary UV. Using only the
// low-frequency base height (no micro) eliminates that sensitivity: the base
// functions vary slowly enough that ±1 ULP in u/v causes no perceptible error.
fn sampleBaseHeightProcedural(face: i32, u: f32, v: f32) -> f32 {
    let dir = getSpherePoint(face, u, v);
    let wx = dir.x;
    let wy = dir.z;
    let baseH = calculateTerrainHeight(wx, wy, uniforms.seed, dir);
    return softClampHeight(baseH, -1.1, 1.8, 0.25);
}

// Base height (no micro) at a border-band neighbour of the normal pass.
// - heightBase with the apron (tile generation): always read from it.
// Without the apron (heightBase requested as an output, diagnostics):
// - preferTexture and inside the tile: read heightBase (written by the base
//   pass for this very texel).
// - otherwise evaluate the terrain function at the texel's face UV, rebuilt
//   with main's chunk + pixel / (size - 1) arithmetic for the tile that owns
//   it (this tile, or the adjacent one beyond the edge).
// Shared-edge agreement: an edge texel and the adjacent tile's edge texel
// must see identical values for the two neighbours across the edge, so the
// caller passes preferTexture = false for those; both tiles then evaluate
// the same points in the same shader module. (The base pass is a different
// module and may round the terrain function differently.) Across a face edge
// it falls back to the caller's clamped u, v.
fn borderBaseHeight(face: i32, u: f32, v: f32, coord: vec2<i32>, maxC: vec2<i32>, preferTexture: bool) -> f32 {
${hasBaseHeightBinding ? `    // All neighbouring texels come from the same base pass. A wide splat
    // apron extends past a cube-face edge, where normals still clamp.
    let apron = (vec2<i32>(textureDimensions(baseHeightMap)) - (maxC + vec2<i32>(1))) / 2;
    if (all(apron > vec2<i32>(0))) {
        let outside = ((coord < vec2<i32>(0)) & (uniforms.chunkCoord <= vec2<i32>(0)))
            | ((coord > maxC) & (uniforms.chunkCoord >= vec2<i32>(uniforms.chunkGridSize - 1)));
        let sampleCoord = select(coord, clamp(coord, vec2<i32>(0), maxC), outside);
        return softClampHeight(textureLoad(baseHeightMap, sampleCoord + apron, 0).r, -1.1, 1.8, 0.25);
    }
    let inside = all(coord >= vec2<i32>(0)) && all(coord <= maxC);
    if (preferTexture && inside) {
        return softClampHeight(textureLoad(baseHeightMap, coord, 0).r, -1.1, 1.8, 0.25);
    }
    let usesPaddedSingleChunk = abs(uniforms.uvOffset.x) > 0.0 || abs(uniforms.uvOffset.y) > 0.0;
    let chunks = max(uniforms.chunkGridSize, 1);
    if (uniforms.chunkSize > 1 && !usesPaddedSingleChunk && maxC.x == uniforms.chunkSize - 1 && maxC.y == uniforms.chunkSize - 1) {
        let below = coord < vec2<i32>(0);
        let above = coord > maxC;
        let chunkShift = select(vec2<i32>(0), vec2<i32>(-1), below) + select(vec2<i32>(0), vec2<i32>(1), above);
        let local = select(select(coord, vec2<i32>(1), above), maxC - vec2<i32>(1), below);
        let chunk = uniforms.chunkCoord + chunkShift;
        if (all(chunk >= vec2<i32>(0)) && all(chunk < vec2<i32>(chunks))) {
            let chunkSizePx = vec2<f32>(f32(uniforms.chunkSize));
            let localUV = vec2<f32>(local) / max(chunkSizePx - vec2<f32>(1.0), vec2<f32>(1.0));
            let totalChunks = f32(chunks);
            let uvN = (vec2<f32>(f32(chunk.x), f32(chunk.y)) + localUV) / totalChunks + uniforms.uvOffset;
            return sampleBaseHeightProcedural(face, uvN.x, uvN.y);
        }
    }
` : ''}    return sampleBaseHeightProcedural(face, u, v);
}

fn computeNormalSlopeFromHeightMapSphere(
    face: i32, u: f32, v: f32, du: f32, dv: f32,
    coordC: vec2<i32>
) -> NormalSlope {
    return normalSlopeFromHeightMapSphere(face, u, v, du, dv, coordC, true);
}

// fadeEdges: the light's normal, faded to the base heights near the tile's edges (below); without, the ground's own
// from the tile's stored heights alone, one-sided on its edges, for what the ground is made of (tileNormalBand.js).
fn normalSlopeFromHeightMapSphere(
    face: i32, u: f32, v: f32, du: f32, dv: f32,
    coordC: vec2<i32>, fadeEdges: bool
) -> NormalSlope {
    let size = vec2<i32>(textureDimensions(heightMap));
    let maxC = size - vec2<i32>(1);

    let coordR = clamp(coordC + vec2<i32>(1, 0), vec2<i32>(0), maxC);
    let coordL = clamp(coordC - vec2<i32>(1, 0), vec2<i32>(0), maxC);
    let coordU = clamp(coordC + vec2<i32>(0, 1), vec2<i32>(0), maxC);
    let coordD = clamp(coordC - vec2<i32>(0, 1), vec2<i32>(0), maxC);

    let uR = min(u + du, 1.0);
    let uL = max(u - du, 0.0);
    let vU = min(v + dv, 1.0);
    let vD = max(v - dv, 0.0);

    let dirC = getSpherePoint(face, u, v);
    let dirR = getSpherePoint(face, uR, v);
    let dirL = getSpherePoint(face, uL, v);
    let dirU = getSpherePoint(face, u, vU);
    let dirD = getSpherePoint(face, u, vD);

    var hR = sampleHeightAt(coordR);
    var hL = sampleHeightAt(coordL);
    var hU = sampleHeightAt(coordU);
    var hD = sampleHeightAt(coordD);

    // Near tile borders, fade the normal computation back to the low-frequency
    // base height field. The stored micro-height is sensitive to tiny
    // cross-tile UV differences, which shows up as lighting seams exactly on
    // tile edges. A 2-texel band is enough to make the shared border normals
    // agree while keeping interior detail intact. (Flatter than the ground there: what the ground is made of reads its
    // slope inside the band, tileNormalBand.js.)
    let edgeDistX = min(coordC.x, maxC.x - coordC.x);
    let edgeDistY = min(coordC.y, maxC.y - coordC.y);
    let edgeDist = min(edgeDistX, edgeDistY);
    // blendT reaches 1 at edgeDist ${TILE_NORMAL_EDGE_TEXELS}: those texels use the height map only.
    if (fadeEdges && edgeDist < ${TILE_NORMAL_EDGE_TEXELS}) {
        let blendT = clamp(f32(edgeDist) / ${TILE_NORMAL_EDGE_TEXELS}.0, 0.0, 1.0);
        // On an edge column (row), the across-edge neighbours are evaluated,
        // not read, so the adjacent tile computes the same values (see
        // borderBaseHeight).
        let readX = coordC.x != 0 && coordC.x != maxC.x;
        let readY = coordC.y != 0 && coordC.y != maxC.y;
        let bR = borderBaseHeight(face, uR, v, coordC + vec2<i32>(1, 0), maxC, readX);
        let bL = borderBaseHeight(face, uL, v, coordC - vec2<i32>(1, 0), maxC, readX);
        let bU = borderBaseHeight(face, u, vU, coordC + vec2<i32>(0, 1), maxC, readY);
        let bD = borderBaseHeight(face, u, vD, coordC - vec2<i32>(0, 1), maxC, readY);
        hR = mix(bR, hR, blendT);
        hL = mix(bL, hL, blendT);
        hU = mix(bU, hU, blendT);
        hD = mix(bD, hD, blendT);
    }
    let nd = normalDisplacementScale();
    let pR = dirR * (1.0 + hR * nd);
    let pL = dirL * (1.0 + hL * nd);
    let pU = dirU * (1.0 + hU * nd);
    let pD = dirD * (1.0 + hD * nd);

    let dX = pR - pL;
    let dY = pU - pD;

    var n = normalize(cross(dY, dX));
    if (any(n != n) || length(n) < 0.1) {
        n = dirC;
    }

    var ns: NormalSlope;
    ns.n = n;
    ns.slope = slopeFromNormal(n, dirC);
    return ns;
}

fn computeNormalSlopeFromHeightMapFlat(coordC: vec2<i32>) -> NormalSlope {
    let size = vec2<i32>(textureDimensions(heightMap));
    let maxC = size - vec2<i32>(1);

    let coordR = clamp(coordC + vec2<i32>(1, 0), vec2<i32>(0), maxC);
    let coordL = clamp(coordC - vec2<i32>(1, 0), vec2<i32>(0), maxC);
    let coordU = clamp(coordC + vec2<i32>(0, 1), vec2<i32>(0), maxC);
    let coordD = clamp(coordC - vec2<i32>(0, 1), vec2<i32>(0), maxC);

    let hL = sampleHeightAt(coordL);
    let hR = sampleHeightAt(coordR);
    let hD = sampleHeightAt(coordD);
    let hU = sampleHeightAt(coordU);

    let nd = normalDisplacementScale();
    var n = normalize(vec3<f32>((hL - hR) * nd, 2.0, (hD - hU) * nd));
    if (any(n != n) || length(n) < 0.1) {
        n = vec3<f32>(0.0, 1.0, 0.0);
    }

    var ns: NormalSlope;
    ns.n = n;
    ns.slope = slopeFromNormal(n, vec3<f32>(0.0, 1.0, 0.0));
    return ns;
}
` : ''}
`,
    createNoiseLibrary(),
    createTerrainFeatureToggleWgsl(),
    erosionFilterWgsl,
    biomeLandscapeWGSL(landscape),
    createTerrainCommon(),
    createSurfaceCommon({
        tileCategories: options.tileCategories,
        tileTypes: options.tileTypes,
    }),
    createTerrainFeatureContinents(),
    createTerrainFeaturePlains(),
    createTerrainFeatureHills(),
    createTerrainFeatureMountains({
      rangeModel: options?.mountainRangeModel ?? 'legacy',
      rangeValleys: options?.landformDetails?.rangeValleys,
    }),
    createTerrainFeatureCanyons(),
    createTerrainFeatureLoneHills({ regionalRollingHills: options?.landformDetails?.regionalRollingHills }),
    createTerrainFeatureMicro(),
    createTerrainFeatureMesoDetail(),
    createTerrainFeatureRivers(),
    createTerrainFeatureErosionSeeds(),
    // options.waterCarve: the rivers' baked field in the height (group 1
    // bindings 1-2 and 4-6, riverCarve.wgsl.js; with riverBankDetail the shore
    // materials add the lakes, 7-9); otherwise pass-through stubs.
    createRiverCarveWgsl({ enabled: options?.waterCarve === true, bankDetail: options?.riverBankDetail === true }),
    createRegionalTerrainWgsl({ enabled: options.regionalTerrain === true, valleyFeature: options.regionalValleyFeature === true, shape: options.regionalShape === true,
      directMacro: !!options.planetCutMode }),
    options.regionalShape===true?createRegionalShapeWgsl():'',
    planetCutPreviewWgsl(options.regionalTerrain && options.planetCutMode, { lakeTable: options.lakeTable,
      erosion: options.proceduralErosion !== false ? options.erosionFilter : null, fields: options.oracleFields ?? null,
      relief: options.oracleRelief ?? null, stored: options.oracleStored ?? null }),
    terrainWetnessWgsl(options.regionalTerrain && options.planetCutMode, { wetness: options.oracleWetness === true }),
    base.base({ ...options, biomeLandscape: landscape, planetCutMode: options.regionalTerrain && options.planetCutMode }),
    `
const WATER_1: u32 = SURFACE_WATER;
const GRASS_SHORT_1: u32 = SURFACE_GRASS_BASE;
const ROCK_OUTCROP_1: u32 = SURFACE_ROCK_BASE;

const DISP_MICRO_FOREST: f32 = 10.0;
const DISP_MICRO_GRASS: f32 = 6.0;
const DISP_MICRO_SAND_FLAT: f32 = 3.0;
const DISP_MICRO_SAND_STEEP: f32 = 2.0;
const DISP_MICRO_GENERIC: f32 = 2.5;

fn decodeTileId(tileSample: vec4<f32>) -> u32 {
    let rawR = tileSample.r;
    let tileIdF = select(rawR * 255.0, rawR, rawR > 1.0);
    return u32(tileIdF + 0.5);
}

const SCALE_ROCK_LARGE: f32 = 8.0;
const SCALE_ROCK_MEDIUM: f32 = 2.0;
const SCALE_ROCK_SMALL: f32 = 0.5;

fn calculateRockProbability(
    wx: f32, wy: f32, unitDir: vec3<f32>,
    slope: f32, elevation: f32, seed: i32
) -> f32 {
    let slopeFactor = smoothstep(0.5, 0.85, slope);

    let largeNoise = fbmAuto(wx, wy, unitDir, SCALE_ROCK_LARGE, 2, seed + 7000, 2.0, 0.5);
    let largeRock = smoothstep(0.45, 0.65, largeNoise);

    let mediumNoise = fbmAuto(wx, wy, unitDir, SCALE_ROCK_MEDIUM, 2, seed + 7100, 2.0, 0.5);
    let mediumRock = smoothstep(0.5, 0.7, mediumNoise);

    let smallNoise = fbmAuto(wx, wy, unitDir, SCALE_ROCK_SMALL, 2, seed + 7200, 2.0, 0.5);
    let smallRock = smoothstep(0.55, 0.75, smallNoise);

    let steepRock = slopeFactor * mix(0.3, 1.0, largeRock * 0.5 + mediumRock * 0.3 + smallRock * 0.2);
    let flatRock = largeRock * mediumRock * 0.5;
    let result = mix(flatRock, steepRock, smoothstep(0.2, 0.5, slope));

    return clamp(result, 0.0, 1.0);
}

fn determineTileTypeAdvanced(
    h: f32, slope: f32, wx: f32, wy: f32,
    unitDir: vec3<f32>, seed: i32
) -> u32 {
    let oceanLevel = uniforms.waterParams.y;

    if (h <= oceanLevel) {
        return WATER_1;
    }

    var rockProb = calculateRockProbability(wx, wy, unitDir, slope, h, seed);

    if (rockProb > 0.5) {
        return ROCK_OUTCROP_1;
    }

    return GRASS_SHORT_1;
}


fn resolveAuthoredBiomeTileType(
    tileId: u32,
    variant: u32
) -> u32 {
    return resolveCatalogTileVariant(tileId, variant);
}

fn determineTileTypeFallback(
    h: f32, slope: f32, wx: f32, wy: f32,
    unitDir: vec3<f32>, seed: i32
) -> u32 {
    let oceanLevel = uniforms.waterParams.y;

    if (h <= oceanLevel) {
        return SURFACE_WATER;
    }

    let weights = computeSurfaceWeights(slope, h, wx, wy, unitDir, seed);
    return resolveTileTypeFromWeights(weights, wx, wy, unitDir, seed, h, slope);
}

fn authoredBiomeSpatialCoords(
    wx: f32, wy: f32, unitDir: vec3<f32>
) -> vec2<f32> {
    if (uniforms.face < 0) {
        return vec2<f32>(wx, wy);
    }

    // Feed authored biome scoring with planet-scale metric coordinates instead of
    // near-unit sphere axes, otherwise the deterministic selector collapses into a
    // handful of global cells on large planets.
    let refRadiusM = max(noiseReferenceRadiusM(), 1.0);
    let metricPos = unitDir * refRadiusM;
    return vec2<f32>(metricPos.x, metricPos.z);
}

// gTileDraw / gTileDrawValid (surfaceCommon): set by the fallback classifier
// or, below, by the authored-biome draw; not by water or the rock override.
${landscape ? `
fn landscapeIceCover(h: f32, slope: f32, climate: vec2<f32>, dir: vec3<f32>, seed: i32) -> f32 {
    ${options.landformDetails?.rangeValleys ? `
    let aboveSea = (h - uniforms.waterParams.y) * maxTerrainHeightM();
    let accumulation = biomeGlacierClimate(climate.x, climate.y, aboveSea, slope);
    if (accumulation > 0.001 && uniforms.face >= 0) {
        return accumulation * mountainGlacierValley(dir, seed);
    }
    ` : ''}
    return 0.0;
}

fn landscapeCoverAt(h: f32, slope: f32, dir: vec3<f32>, seed: i32) -> BiomeCover {
    let climate = biomeClimateAt(dir, h, seed);
    return biomeCover(climate.x, climate.y, slope, h * maxTerrainHeightM(), 0.0, terrainWetness(dir));
}

const LANDSCAPE_SURFACES: u32 = 8u;
fn landscapeTileIds() -> array<u32, LANDSCAPE_SURFACES> {
    return array<u32, LANDSCAPE_SURFACES>(SURFACE_GRASS_BASE, SURFACE_FOREST_FLOOR_BASE, SURFACE_SWAMP_BASE,
        SURFACE_TUNDRA_LICHEN_BASE, SURFACE_SNOW_BASE, SURFACE_DESERT_DRY_BASE, SURFACE_ROCK_BASE, SURFACE_SNOW_ICE_BASE);
}

fn landscapeCoverWeights(c: BiomeCover, ice: f32) -> array<f32, LANDSCAPE_SURFACES> {
    let land = 1.0 - ice;
    return array<f32, LANDSCAPE_SURFACES>(c.grass * land, c.forest * land, c.marsh * land, c.tundra * land,
        c.snow * land, c.sand * land, c.rock * land, ice);
}

fn selectLandscapeTile(c: BiomeCover, ice: f32, variant: u32, dir: vec3<f32>) -> u32 {
    let weights = landscapeCoverWeights(c, ice);
    let ids = landscapeTileIds();
    var a = 0u;
    var b = 0u;
    var wA = 0.0;
    var wB = 0.0;
    for (var i = 0u; i < LANDSCAPE_SURFACES; i++) {
        let w = weights[i];
        if (w > wA) {
            b = a; wB = wA;
            a = i; wA = w;
        } else if (w > wB) {
            b = i; wB = w;
        }
    }
    let tileA = resolveCatalogTileVariant(ids[a], variant);
    let tileB = resolveCatalogTileVariant(ids[b], variant);
    let share = wA / max(wA + wB, 0.00001);
    gTileDraw = vec3<f32>(f32(tileA), f32(tileB), share);
    gTileDrawValid = true;
    let cell = floor(dir * noiseReferenceRadiusM() * 0.20);
    let draw = fract(dot(fract(cell * vec3<f32>(0.1031, 0.1137, 0.1379)), vec3<f32>(17.1, 51.7, 23.3)));
    return select(tileB, tileA, draw < share);
}
` : ''}

fn determineTileType(
    h: f32, slope: f32, wx: f32, wy: f32,
    unitDir: vec3<f32>, seed: i32
) -> u32 {
    gTileDrawValid = false;
    let oceanLevel = uniforms.waterParams.y;

    if (h <= oceanLevel) {
        return SURFACE_WATER;
    }

    ${landscape ? `if (uniforms.face >= 0) {
        let cover = landscapeCoverAt(h, slope, unitDir, seed);
        let ice = landscapeIceCover(h, slope, biomeClimateAt(unitDir, h, seed), unitDir, seed);
        return selectLandscapeTile(cover, ice, selectTileVariant(wx, wy, unitDir, seed), unitDir);
    }` : ''}
    if (biomeConfigUniforms.biomeCount == 0u) {
        return determineTileTypeFallback(h, slope, wx, wy, unitDir, seed);
    }

    let climate = getClimate(wx, wy, unitDir, h, seed);
    let biomeSpatial = authoredBiomeSpatialCoords(wx, wy, unitDir);
    let biome = selectBiomeFromDefs(
        h,
        climate.precipitation,
        climate.temperature,
        slope,
        biomeSpatial.x,
        biomeSpatial.y,
        biomeConfigUniforms
    );
    if (biome.score <= 0.0) {
        // This re-enters the legacy path, which currently re-evaluates climate inside
        // computeSurfaceWeights(). Keep that in mind if authored biomes become sparse.
        return determineTileTypeFallback(h, slope, wx, wy, unitDir, seed);
    }

    let variant = selectTileVariant(wx, wy, unitDir, seed);
    let rockNoise = (fbmAuto(wx, wy, unitDir, 0.12, 2, seed + 7310, 2.0, 0.5) + 1.0) * 0.5;
    let rockSlope = smoothstep(0.48, 0.80, slope);
    let highland = smoothstep(oceanLevel + 0.04, oceanLevel + 0.20, h);
    let rockMask = rockSlope * mix(0.65, 1.0, highland) * mix(0.8, 1.05, rockNoise);
    let rockThreshold = select(0.72, 0.88, isSnowTile(biome.tileId));
    if (rockMask > rockThreshold) {
        return validateTileType(SURFACE_ROCK_BASE + variant);
    }

    gTileDraw = vec3<f32>(
        f32(resolveAuthoredBiomeTileType(u32(gBiomeTop2.x), variant)),
        f32(resolveAuthoredBiomeTileType(u32(gBiomeTop2.y), variant)),
        gBiomeTop2.z
    );
    gTileDrawValid = true;
    return resolveAuthoredBiomeTileType(biome.tileId, variant);
}

fn legacyTreeTileEligibility(tileId: u32) -> f32 {
    if (isForestFloorTile(tileId)) {
        return 1.0;
    }
    if (isGrassTile(tileId)) {
        return 0.001;
    }
    if (isDirtTile(tileId)) {
        return 0.0002;
    }
    return 0.0;
}

fn legacyClimateTreeEligibility(
    h: f32, wx: f32, wy: f32, unitDir: vec3<f32>, seed: i32
) -> f32 {
    let climate = getClimate(wx, wy, unitDir, h, seed);
    let coldFade = smoothstep(-0.3, 0.0, climate.temperature);
    let dryFade = smoothstep(0.05, 0.25, climate.precipitation);
    let desertFade = 1.0 - smoothstep(0.7, 0.9, climate.temperature)
                         * (1.0 - smoothstep(0.0, 0.15, climate.precipitation));
    return coldFade * dryFade * desertFade;
}

fn authoredTreeEligibility(
    h: f32, slope: f32, wx: f32, wy: f32, unitDir: vec3<f32>, seed: i32
) -> f32 {
    if (biomeConfigUniforms.biomeCount == 0u) {
        return -1.0;
    }

    let climate = getClimate(wx, wy, unitDir, h, seed);
    let biomeSpatial = authoredBiomeSpatialCoords(wx, wy, unitDir);
    let biome = selectBiomeFromDefs(
        h,
        climate.precipitation,
        climate.temperature,
        slope,
        biomeSpatial.x,
        biomeSpatial.y,
        biomeConfigUniforms
    );
    if (biome.score <= 0.0) {
        return -1.0;
    }
    return clamp(biome.treeWeight, 0.0, 1.0);
}

fn debugForcedTileType() -> u32 {
    if (uniforms.debugMode == 20) { return SURFACE_GRASS_BASE; }
    if (uniforms.debugMode == 21) { return SURFACE_SAND_BASE; }
    if (uniforms.debugMode == 22) { return SURFACE_FOREST_FLOOR_BASE; }
    if (uniforms.debugMode == 23) { return SURFACE_DIRT_BASE; }
    return 0xffffffffu;
}

const SMOOTH_SPLAT_WEIGHT_COUNT: u32 = 10u;
const AUTHORED_SMOOTH_MINORITY_FLOOR_MAX: f32 = 0.34;
const AUTHORED_SMOOTH_MINORITY_FLOOR_START: f32 = 0.12;
const AUTHORED_SMOOTH_MINORITY_FLOOR_FULL: f32 = 0.28;
const AUTHORED_SMOOTH_MINORITY_TIE_FADE_START: f32 = 0.36;
const AUTHORED_SMOOTH_MINORITY_TIE_FADE_END: f32 = 0.46;

fn smoothSplatRepresentativeTileId(weightIndex: u32) -> u32 {
    if (weightIndex == 0u) { return SURFACE_GRASS_BASE; }
    if (weightIndex == 1u) { return SURFACE_FOREST_FLOOR_BASE; }
    if (weightIndex == 2u) { return SURFACE_ROCK_BASE; }
    if (weightIndex == 3u) { return SURFACE_SAND_BASE; }
    if (weightIndex == 4u) { return SURFACE_DIRT_BASE; }
    if (weightIndex == 5u) { return SURFACE_SNOW_BASE; }
    if (weightIndex == 6u) { return SURFACE_TUNDRA_BASE; }
    if (weightIndex == 7u) { return SURFACE_MUD_BASE; }
    if (weightIndex == 8u) { return SURFACE_SWAMP_BASE; }
    if (weightIndex == 9u) { return SURFACE_VOLCANIC_BASE; }
    return 255u;
}

fn authoredSmoothSharpenedScore(probability: f32, halfWidth: f32) -> f32 {
    // Smoothstep over the probability range [0.5 - halfWidth, 0.5 + halfWidth].
    // Output is exactly 0 below the low edge and exactly 1 above the high edge.
    // halfWidth = 0.03 is snappy, 0.20 is gradual.
    // Biomes with isolated small patches need wider halfWidth to survive at low probability.
    let hw = clamp(halfWidth, 0.005, 0.5);
    return smoothstep(0.5 - hw, 0.5 + hw, clamp(probability, 0.0, 1.0));
}

fn authoredSmoothSourceGate(probability: f32, topProbability: f32) -> f32 {
    let p = clamp(probability, 0.0, 1.0);
    let floorEnd = min(
        1.0,
        AUTHORED_SPLAT_SOURCE_MIN_PROBABILITY + max(AUTHORED_SPLAT_SOURCE_MIN_PROBABILITY_FADE, 0.001)
    );
    let floorGate = smoothstep(AUTHORED_SPLAT_SOURCE_MIN_PROBABILITY, floorEnd, p);

    let winnerSnap = smoothstep(
        AUTHORED_SPLAT_SOURCE_WINNER_SNAP_START,
        AUTHORED_SPLAT_SOURCE_WINNER_SNAP_END,
        clamp(topProbability, 0.0, 1.0)
    );
    let loserDistance = clamp((topProbability - p) / max(topProbability, 0.0001), 0.0, 1.0);
    let loserGate = 1.0 - winnerSnap * smoothstep(0.20, 0.55, loserDistance);

    return clamp(floorGate * loserGate, 0.0, 1.0);
}

fn encodeSmoothSplatTileId(tileId: u32) -> f32 {
    if (tileId >= 255u) {
        return 1.0;
    }
    return f32(tileId) / 255.0;
}

fn insertSmoothSplatTop4(
    weightIndex: u32,
    weight: f32,
    topIndices: ptr<function, array<u32, 4>>,
    topWeights: ptr<function, array<f32, 4>>
) {
    if (weight <= 0.00001) {
        return;
    }

    var insertAt = 4u;
    for (var i = 0u; i < 4u; i = i + 1u) {
        let currentWeight = (*topWeights)[i];
        let currentIndex = (*topIndices)[i];
        if (
            weight > currentWeight ||
            (abs(weight - currentWeight) <= 0.000001 && weightIndex < currentIndex)
        ) {
            insertAt = i;
            break;
        }
    }
    if (insertAt >= 4u) {
        return;
    }

    var i = 3u;
    loop {
        if (i <= insertAt) {
            break;
        }
        (*topWeights)[i] = (*topWeights)[i - 1u];
        (*topIndices)[i] = (*topIndices)[i - 1u];
        i = i - 1u;
    }
    (*topWeights)[insertAt] = weight;
    (*topIndices)[insertAt] = weightIndex;
}

struct SmoothSplatPayload {
    tileIds: array<u32, 4>,
    weights: array<f32, 4>,
};

// Apply river sediment during tile generation. The render path samples the
// same cached material textures as other terrain; no fragment-time river
// search is added for beds or banks.
fn riverShoreTile(tileId: u32, shore: vec3<f32>) -> u32 {
    if (shore.y > 0.5 && shore.y > shore.x) { return SURFACE_ROCK_BASE; }
    if (shore.x > 0.5) { return SURFACE_MUD_BASE; }
    return tileId;
}

fn insertSmoothSplatTileTop4(
    tileId: u32,
    weight: f32,
    payload: ptr<function, SmoothSplatPayload>
) {
    if (weight <= 0.00001 || !isCatalogTile(tileId)) {
        return;
    }

    for (var i = 0u; i < 4u; i = i + 1u) {
        if ((*payload).tileIds[i] == tileId) {
            (*payload).weights[i] = (*payload).weights[i] + weight;
            return;
        }
    }

    var insertAt = 4u;
    for (var i = 0u; i < 4u; i = i + 1u) {
        let currentWeight = (*payload).weights[i];
        let currentTileId = (*payload).tileIds[i];
        if (
            weight > currentWeight ||
            (abs(weight - currentWeight) <= 0.000001 && tileId < currentTileId)
        ) {
            insertAt = i;
            break;
        }
    }
    if (insertAt >= 4u) {
        return;
    }

    var i = 3u;
    loop {
        if (i <= insertAt) {
            break;
        }
        (*payload).weights[i] = (*payload).weights[i - 1u];
        (*payload).tileIds[i] = (*payload).tileIds[i - 1u];
        i = i - 1u;
    }
    (*payload).weights[insertAt] = weight;
    (*payload).tileIds[insertAt] = tileId;
}

fn computeAuthoredSmoothSplatPayload(
    slope: f32,
    elevation: f32,
    wx: f32, wy: f32, unitDir: vec3<f32>,
    seed: i32
) -> SmoothSplatPayload {
    var payload = SmoothSplatPayload(
        array<u32, 4>(255u, 255u, 255u, 255u),
        array<f32, 4>(0.0, 0.0, 0.0, 0.0)
    );

    let count = min(biomeConfigUniforms.biomeCount, MAX_BIOMES);
    if (count == 0u) {
        return payload;
    }

    let climate = getClimate(wx, wy, unitDir, elevation, seed);
    let biomeSpatial = authoredBiomeSpatialCoords(wx, wy, unitDir);
    let biomeSeed = biomeConfigUniforms.worldSeed;
    var scores: array<f32, MAX_BIOMES>;
    var totalScore = 0.0;

    for (var i = 0u; i < count; i = i + 1u) {
        let def = biomeConfigUniforms.biomes[i];
        let envScore = scoreBiomeEnv(
            elevation,
            climate.precipitation,
            climate.temperature,
            slope,
            def,
            biomeSpatial.x,
            biomeSpatial.y,
            biomeSeed
        );
        let noise = biomeRegionalNoise(biomeSpatial.x, biomeSpatial.y, def, biomeSeed);
        let regional = max(0.0, 1.0 + noise * def.noiseStrength);
        let score = envScore * def.baseWeight * regional;
        scores[i] = score;
        totalScore = totalScore + score;
    }

    if (totalScore <= 0.00001) {
        return payload;
    }

    var topProbability = 0.0;
    var topIndex = 0u;
    for (var i = 0u; i < count; i = i + 1u) {
        let probability = scores[i] / totalScore;
        if (probability > topProbability) {
            topProbability = probability;
            topIndex = i;
        }
    }

    // Use only continuous sharpened scores — no per-cell stochastic selection
    // and no minority floor boost. Both introduced discrete spatial boundaries
    // at the biomeSelectionHash cell scale (8m) that appeared as blocky rims.
    var smoothScores: array<f32, MAX_BIOMES>;
    for (var i = 0u; i < count; i = i + 1u) {
        let probability = scores[i] / totalScore;
        if (USE_FIXED_MATERIAL_FAMILY_SPLATS) {
            smoothScores[i] = probability;
        } else {
            var sourceGate = authoredSmoothSourceGate(probability, topProbability);
            if (i == topIndex) {
                sourceGate = 1.0;
            }
            let biomeHalfWidth = biomeConfigUniforms.biomes[i].blendHalfWidth;
            smoothScores[i] = authoredSmoothSharpenedScore(probability, biomeHalfWidth) * sourceGate;
        }
    }

    for (var i = 0u; i < count; i = i + 1u) {
        insertSmoothSplatTileTop4(
            biomeConfigUniforms.biomes[i].tileId,
            smoothScores[i],
            &payload
        );
    }

    return payload;
}
`,
    options.includeMain === false ? '' : `
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
    let texSize = textureDimensions(outputTexture);
    if (global_id.x >= texSize.x || global_id.y >= texSize.y) { return; }

    let pixelCoord = vec2<f32>(f32(global_id.x), f32(global_id.y));

    var wx: f32 = 0.0;
    var wy: f32 = 0.0;
    var unitDir: vec3<f32> = vec3<f32>(0.0, 1.0, 0.0);

    var u: f32 = 0.0;
    var v: f32 = 0.0;
    var du: f32 = 0.0;
    var dv: f32 = 0.0;

    if (uniforms.face >= 0) {
        if (uniforms.chunkSize <= 0) {
            if (
                uniforms.chunkGridSize > 1 &&
                uniforms.outputType != 2 &&
                uniforms.outputType != 4 &&
                uniforms.outputType != 7 &&
                uniforms.outputType != 8
            ) {
                let texSize = textureDimensions(outputTexture);
                let totalChunks = f32(max(uniforms.chunkGridSize, 1));

                let chunkIdx = vec2<f32>(
                    floor((pixelCoord.x) * totalChunks / f32(texSize.x)),
                    floor((pixelCoord.y) * totalChunks / f32(texSize.y))
                );

                u = (chunkIdx.x + 0.5) / totalChunks;
                v = (chunkIdx.y + 0.5) / totalChunks;

                du = 1.0 / totalChunks;
                dv = 1.0 / totalChunks;
            } else {
                let texSize = textureDimensions(outputTexture);
                u = (pixelCoord.x + 0.5) / f32(texSize.x);
                v = (pixelCoord.y + 0.5) / f32(texSize.y);
                du = 1.0 / f32(texSize.x);
                dv = 1.0 / f32(texSize.y);
            }

            unitDir = getSpherePoint(uniforms.face, u, v);
            wx = unitDir.x;
            wy = unitDir.z;
        } else {
            let totalChunks = f32(max(uniforms.chunkGridSize, 1));
            let chunkSizePx = vec2<f32>(f32(max(uniforms.chunkSize, 1)));
            var localUV: vec2<f32>;
            let usesPaddedSingleChunk =
                abs(uniforms.uvOffset.x) > 0.0 || abs(uniforms.uvOffset.y) > 0.0;

            if (usesPaddedSingleChunk) {
                if (chunkSizePx.x < 2.0) {
                    localUV = vec2<f32>(0.5, 0.5);
                } else {
                    localUV = pixelCoord / max(chunkSizePx - vec2<f32>(1.0), vec2<f32>(1.0));
                }

                let chunkCoord = vec2<f32>(f32(uniforms.chunkCoord.x), f32(uniforms.chunkCoord.y));
                u = (chunkCoord.x + localUV.x) / totalChunks;
                v = (chunkCoord.y + localUV.y) / totalChunks;
            } else {
                // Use each neighbour's local UV arithmetic throughout the
                // apron. A wide apron also supplies splat samples beyond
                // the cube face, where splats extend the same projection.
                let n = max(uniforms.chunkSize, 1);
                let apron = (i32(texSize.x) - n) / 2;
                let hasApron = uniforms.outputType == 0 && apron > 0 && apron < n
                    && i32(texSize.x) == i32(texSize.y) && i32(texSize.x) == n + 2 * apron;
                var px = pixelCoord;
                var chunkShift = vec2<i32>(0);
                if (hasApron) {
                    let idx = vec2<i32>(global_id.xy) - vec2<i32>(apron);
                    let grid = max(uniforms.chunkGridSize, 1);
                    let below = idx < vec2<i32>(0);
                    let above = idx > vec2<i32>(n - 1);
                    chunkShift = select(vec2<i32>(0), vec2<i32>(-1), below) + select(vec2<i32>(0), vec2<i32>(1), above);
                    var local = idx - chunkShift * (n - 1);
                    let c = uniforms.chunkCoord + chunkShift;
                    let offFace = vec2<bool>(c.x < 0 || c.x >= grid, c.y < 0 || c.y >= grid);
                    let edge = select(idx, clamp(idx, vec2<i32>(0), vec2<i32>(n - 1)), apron == 1);
                    local = select(local, edge, offFace);
                    chunkShift = select(chunkShift, vec2<i32>(0), offFace);
                    px = vec2<f32>(local);
                }
                let localChunk = select(floor(px / chunkSizePx), vec2<f32>(0.0), hasApron);
                let localPixel = px - localChunk * chunkSizePx;

                if (chunkSizePx.x < 2.0) {
                    localUV = vec2<f32>(0.5, 0.5);
                } else {
                    localUV = localPixel / max(chunkSizePx - vec2<f32>(1.0), vec2<f32>(1.0));
                }

                let chunkCoord =
                    vec2<f32>(f32(uniforms.chunkCoord.x + chunkShift.x), f32(uniforms.chunkCoord.y + chunkShift.y))
                    + localChunk;
                u = (chunkCoord.x + localUV.x) / totalChunks;
                v = (chunkCoord.y + localUV.y) / totalChunks;
            }

            u += uniforms.uvOffset.x;
            v += uniforms.uvOffset.y;

            du = 1.0 / (totalChunks * max(chunkSizePx.x - 1.0, 1.0));
            dv = 1.0 / (totalChunks * max(chunkSizePx.y - 1.0, 1.0));

            unitDir = getSpherePoint(uniforms.face, u, v);
            wx = unitDir.x;
            wy = unitDir.z;
        }
    } else {
        if (uniforms.chunkSize > 0) {
            let chunkSizePx = vec2<f32>(f32(uniforms.chunkSize), f32(uniforms.chunkSize));
            let localChunk = floor(pixelCoord / chunkSizePx);
            let localPixel = pixelCoord - localChunk * chunkSizePx;
            let chunkStride = max(f32(uniforms.chunkSize) - 1.0, 1.0);
            let baseChunk = vec2<f32>(f32(uniforms.chunkCoord.x), f32(uniforms.chunkCoord.y));
            let worldChunk = baseChunk + localChunk;
            let worldTile = worldChunk * chunkStride + localPixel;
            wx = worldTile.x;
            wy = worldTile.y;
        } else {
            let chunkOrigin = vec2<f32>(f32(uniforms.chunkCoord.x), f32(uniforms.chunkCoord.y)) * f32(uniforms.chunkSize);
            let worldTile = chunkOrigin + pixelCoord;
            wx = worldTile.x;
            wy = worldTile.y;
        }
    }

    var output = vec4<f32>(0.0, 0.0, 0.0, 1.0);

if (uniforms.outputType == 0) {
    var h: f32;
    var stableSlope: f32 = 0.0;

    if (uniforms.debugMode == 1) {
        h = unitDir.y * 0.5;
    } else if (uniforms.debugMode == 2) {
        h = u - 0.5;
    } else if (uniforms.debugMode == 3) {
        h = v - 0.5;
    } else if (uniforms.debugMode == 4) {
        h = perlin3D(unitDir * 100.0, uniforms.seed) * 0.3;
    } else if (uniforms.debugMode == 5) {
        h = fract(u * 512.0) * 0.3;
    } else if (uniforms.debugMode == 6) {
        h = fract(v * 512.0) * 0.3;
    } else if (uniforms.debugMode == 7) {
        let chunkSizePx = vec2<f32>(f32(max(uniforms.chunkSize, 1)));
        let localPixel = pixelCoord - floor(pixelCoord / chunkSizePx) * chunkSizePx;
        if (localPixel.x < 1.5 || localPixel.y < 1.5) {
            h = 0.4;
        } else {
            h = 0.0;
        }
    } else if (uniforms.debugMode == 8) {
        let profile = getTerrainProfile();
        h = getContinentalMask(wx, wy, unitDir, uniforms.seed, profile) * 0.5;
    } else if (uniforms.debugMode == 11) {
        let profile = getTerrainProfile();
        h = rarityMaskAuto(wx, wy, unitDir, SCALE_CANYON_MAIN * 1.1, uniforms.seed + 2600, RARITY_VERY_RARE, profile.rareBoost) * 0.4;
    } else if (uniforms.debugMode == 12) {
        h = cellShapeAuto(wx, wy, unitDir, SCALE_CANYON_MAIN * 0.8, uniforms.seed + 2620, 0.28) * 0.4;
    } else if (uniforms.face >= 0) {
        // ── Compute LOD-stable slope ONCE here ───────────────────────
        // Passes 2 (tile) and 4 (micro) read this from heightBase.g
        // instead of each calling calculateTerrainHeight 4× for finite
        // differences. This is the single biggest win in the pipeline.
        let hs = baseHeightSlopeSphere(uniforms.face, u, v, unitDir);
        h = hs.h;
        stableSlope = hs.slope;
    } else {
        h = calculateTerrainHeight(wx, wy, uniforms.seed, unitDir);
        let ns = computeNormalSlopeFlat(wx, wy);
        stableSlope = ns.slope;
    }
    ${landscape ? `var sea: BiomeClimateD;
    if (gLandscapeSeaClimateValid) {
        sea = gLandscapeSeaClimate;
    } else {
        sea = biomeSeaClimate_d(unitDir, uniforms.seed);
    }
    let biome = biomeAtElevation_d(sea, dConst(h));
    output = vec4<f32>(h, stableSlope, biome.temperature.x, biome.humidity.x);` : 'output = vec4<f32>(h, stableSlope, 0.0, 1.0);'}

}  else if (uniforms.outputType == 1) {
        ${hasHeightBindings ? `
        let coordC = vec2<i32>(global_id.xy);
        var ns: NormalSlope;
        if (uniforms.face >= 0) {
            ns = computeNormalSlopeFromHeightMapSphere(uniforms.face, u, v, du, dv, coordC);
        } else {
            ns = computeNormalSlopeFromHeightMapFlat(coordC);
        }

        let n = ns.n;
        let slope = ns.slope;
        let up = select(unitDir, vec3<f32>(0.0, 1.0, 0.0), uniforms.face < 0);
        var reference = vec3<f32>(0.0, 1.0, 0.0);
        if (abs(dot(up, reference)) > 0.99) {
            reference = vec3<f32>(1.0, 0.0, 0.0);
        }
        let tangent = normalize(cross(up, reference));
        let bitangent = normalize(cross(up, tangent));
        let tangentNormal = normalize(vec3<f32>(dot(n, tangent), dot(n, bitangent), dot(n, up)));
        let tangentNormalUpper = select(-tangentNormal, tangentNormal, tangentNormal.z >= 0.0);
        let enc = hemiOctEncode(tangentNormalUpper) * 0.5 + 0.5;
        // Alpha: the ground's own slope (tileNormalBand.js), the light's normal not faded near the edges.
        var groundN = n;
        if (uniforms.face >= 0) { groundN = normalSlopeFromHeightMapSphere(uniforms.face, u, v, du, dv, coordC, false).n; }
        // b: the ground's wetness from the drainage, where the terrain has it (tileNormalBand.js)
        output = vec4<f32>(enc, groundWetEncode(terrainWetness(unitDir)), groundSineEncode(groundN, up));

        ` : `
        if (uniforms.face >= 0) {
            let uR = min(u + du, 1.0);
            let uL = max(u - du, 0.0);
            let vU = min(v + dv, 1.0);
            let vD = max(v - dv, 0.0);

            let dirC = unitDir;
            let dirR = getSpherePoint(uniforms.face, uR, v);
            let dirL = getSpherePoint(uniforms.face, uL, v);
            let dirU = getSpherePoint(uniforms.face, u, vU);
            let dirD = getSpherePoint(uniforms.face, u, vD);

            let hR = calculateTerrainHeight(dirR.x, dirR.z, uniforms.seed, dirR);
            let hL = calculateTerrainHeight(dirL.x, dirL.z, uniforms.seed, dirL);
            let hU = calculateTerrainHeight(dirU.x, dirU.z, uniforms.seed, dirU);
            let hD = calculateTerrainHeight(dirD.x, dirD.z, uniforms.seed, dirD);

            let nd = normalDisplacementScale();
            let pR = dirR * (1.0 + hR * nd);
            let pL = dirL * (1.0 + hL * nd);
            let pU = dirU * (1.0 + hU * nd);
            let pD = dirD * (1.0 + hD * nd);

            let dX = pR - pL;
            let dY = pU - pD;

            var n = normalize(cross(dY, dX));
            if (any(n != n) || length(n) < 0.1) {
                n = dirC;
            }

            let slope = slopeFromNormal(n, dirC);

            let up = normalize(dirC);
            var reference = vec3<f32>(0.0, 1.0, 0.0);
            if (abs(dot(up, reference)) > 0.99) {
                reference = vec3<f32>(1.0, 0.0, 0.0);
            }
            let tangent = normalize(cross(up, reference));
            let bitangent = normalize(cross(up, tangent));
            let tangentNormal = normalize(vec3<f32>(dot(n, tangent), dot(n, bitangent), dot(n, up)));

            let tangentNormalUpper = select(-tangentNormal, tangentNormal, tangentNormal.z >= 0.0);
            let enc = hemiOctEncode(tangentNormalUpper) * 0.5 + 0.5;
            output = vec4<f32>(enc, groundWetEncode(terrainWetness(unitDir)), groundSineEncode(n, up));
        } else {
            let eps = 1.0;
            let hL = calculateTerrainHeight(wx - eps, wy, uniforms.seed, unitDir);
            let hR = calculateTerrainHeight(wx + eps, wy, uniforms.seed, unitDir);
            let hD = calculateTerrainHeight(wx, wy - eps, uniforms.seed, unitDir);
            let hU = calculateTerrainHeight(wx, wy + eps, uniforms.seed, unitDir);

            let nd = normalDisplacementScale();
            var n = normalize(vec3<f32>((hL - hR) * nd, 2.0 * eps, (hD - hU) * nd));
            if (any(n != n) || length(n) < 0.1) {
                n = vec3<f32>(0.0, 1.0, 0.0);
            }

            let slope = slopeFromNormal(n, vec3<f32>(0.0, 1.0, 0.0));

            let up = normalize(unitDir);
            var reference = vec3<f32>(0.0, 1.0, 0.0);
            if (abs(dot(up, reference)) > 0.99) {
                reference = vec3<f32>(1.0, 0.0, 0.0);
            }
            let tangent = normalize(cross(up, reference));
            let bitangent = normalize(cross(up, tangent));
            let tangentNormal = normalize(vec3<f32>(dot(n, tangent), dot(n, bitangent), dot(n, up)));

            let tangentNormalUpper = select(-tangentNormal, tangentNormal, tangentNormal.z >= 0.0);
            let enc = hemiOctEncode(tangentNormalUpper) * 0.5 + 0.5;
            output = vec4<f32>(enc, groundWetEncode(-1.0), groundSineEncode(n, vec3<f32>(0.0, 1.0, 0.0)));
        }
        `}

} else if (uniforms.outputType == 2) {
    let oceanLevel = uniforms.waterParams.y;
    var tileType: u32 = SURFACE_GRASS_BASE;

    ${hasHeightBindings ? `
    let coordC = vec2<i32>(global_id.xy);
    // heightMap here is heightBase: .r = height, .g = cached stable slope.
    let heightSample = textureLoad(heightMap, heightInputCoord(coordC), 0);
    let h = heightSample.r;
    let slope = heightSample.g;
    ${hasBiomeClimateBinding || hasBiomeHeightBinding ? `
    var cover: BiomeCover;
    var ice = 0.0;
    if (h > oceanLevel) {
        cover = biomeCover(heightSample.z, heightSample.w, slope, h * maxTerrainHeightM(), 0.0, terrainWetness(unitDir));
        ice = landscapeIceCover(h, slope, heightSample.zw, unitDir, uniforms.seed);
    }
    ${hasBiomeClimateBinding ? 'textureStore(biomeClimateOut, coordC, packLandscapeClimate(heightSample, cover, ice, unitDir, uniforms.seed));' : ''}
    ${hasBiomeHeightBinding ? 'textureStore(biomeHeightOut, coordC, vec4<f32>(landscapeFinalHeight(h, slope, cover, unitDir)));' : ''}
    ` : ''}
    ${landscape ? `if (uniforms.face >= 0) {
        gLandscapeClimate = heightSample.zw;
        gLandscapeClimateValid = true;
    }` : ''}
    ` : `
    var h: f32;
    var slope: f32;
    if (uniforms.face >= 0) {
        let hs = baseHeightSlopeSphere(uniforms.face, u, v, unitDir);
        h = hs.h;
        slope = hs.slope;
    } else {
        h = calculateTerrainHeight(wx, wy, uniforms.seed, unitDir);
        let ns = computeNormalSlopeFlat(wx, wy);
        slope = ns.slope;
    }
    `}

    if (uniforms.debugMode == 24) {
        ${landscape ? 'let value = biomeClimateAt(unitDir, h, uniforms.seed).y;' : 'let value = getClimate(wx, wy, unitDir, h, uniforms.seed).precipitation;'}
        output = vec4<f32>(value, 0.0, 0.0, 1.0);
        textureStore(outputTexture, vec2<i32>(global_id.xy), output);
        return;
    }
    if (uniforms.debugMode == 25) {
        ${landscape ? 'let value = biomeClimateAt(unitDir, h, uniforms.seed).x;' : 'let value = getClimate(wx, wy, unitDir, h, uniforms.seed).temperature;'}
        output = vec4<f32>(value, 0.0, 0.0, 1.0);
        textureStore(outputTexture, vec2<i32>(global_id.xy), output);
        return;
    }

    // .gba: the dithered draw behind the id, (id A / 255, id B / 255, share
    // of A), for the flat-tier colour bake (TileGenerator, coarseColorSource
    // 'draw'); (id, id, 1) where the id is not a dithered draw (water, rock
    // override, river shore). Only that bake reads them, from this pass's rgba
    // staging texture; every tile id reader decodes .r only, and the resident
    // r8unorm copy keeps .r only.
    var draw = vec3<f32>(0.0, 0.0, 1.0);
    var drawValid = false;
    if (h <= oceanLevel) {
        tileType = SURFACE_WATER;
    } else {
        ${hasBiomeClimateBinding || hasBiomeHeightBinding ? `if (uniforms.face >= 0) {
            tileType = selectLandscapeTile(cover, ice, selectTileVariant(wx, wy, unitDir, uniforms.seed), unitDir);
        } else {
            tileType = determineTileType(h, slope, wx, wy, unitDir, uniforms.seed);
        }` : 'tileType = determineTileType(h, slope, wx, wy, unitDir, uniforms.seed);'}
        let drawnTile = tileType;
        drawValid = gTileDrawValid;
        draw = gTileDraw;
        if (riverCarveShoreEnabled()) {
            tileType = riverShoreTile(tileType, riverCarveShoreWeights(unitDir, h * maxTerrainHeightM(), slope));
        }
        drawValid = drawValid && tileType == drawnTile;
    }

    let forced = debugForcedTileType();
    if (forced != 0xffffffffu) {
        tileType = forced;
        drawValid = false;
    }
    if (!drawValid) {
        draw = vec3<f32>(f32(tileType), f32(tileType), 1.0);
    }

    output = vec4<f32>(f32(tileType) / 255.0, draw.x / 255.0, draw.y / 255.0, draw.z);

}

else if (uniforms.outputType == 7 || uniforms.outputType == 8) {
    let oceanLevel = uniforms.waterParams.y;
    // Both outputs come from the same sorted payload. A paired source pass
    // writes them together, avoiding a second biome/noise/top-four evaluation.
    var splatWeights: vec4<f32>;
    var splatIds: vec4<f32>;

    ${hasHeightBindings ? `
    let coordC = vec2<i32>(global_id.xy);
    let heightSample = textureLoad(heightMap, heightInputCoord(coordC), 0);
    let h = heightSample.r;
    let slope = heightSample.g;
    ${landscape ? `if (uniforms.face >= 0) {
        gLandscapeClimate = heightSample.zw;
        gLandscapeClimateValid = true;
    }` : ''}
    ` : `
    var h: f32;
    var slope: f32;
    if (uniforms.face >= 0) {
        let hs = baseHeightSlopeSphere(uniforms.face, u, v, unitDir);
        h = hs.h;
        slope = hs.slope;
    } else {
        h = calculateTerrainHeight(wx, wy, uniforms.seed, unitDir);
        let ns = computeNormalSlopeFlat(wx, wy);
        slope = ns.slope;
    }
    `}

    if (h <= oceanLevel) {
        splatWeights = vec4<f32>(1.0, 0.0, 0.0, 0.0);
        splatIds = vec4<f32>(
            encodeSmoothSplatTileId(SURFACE_WATER),
            encodeSmoothSplatTileId(255u),
            encodeSmoothSplatTileId(255u),
            encodeSmoothSplatTileId(255u)
        );
    ${landscape ? `} else if (uniforms.face >= 0) {
        let cover = landscapeCoverAt(h, slope, unitDir, uniforms.seed);
        let ids = landscapeTileIds();
        let ice = landscapeIceCover(h, slope, biomeClimateAt(unitDir, h, uniforms.seed), unitDir, uniforms.seed);
        let weights = landscapeCoverWeights(cover, ice);
        var payload = SmoothSplatPayload(array<u32, 4>(255u, 255u, 255u, 255u), array<f32, 4>(0.0, 0.0, 0.0, 0.0));
        for (var i = 0u; i < LANDSCAPE_SURFACES; i++) {
            insertSmoothSplatTileTop4(ids[i], weights[i], &payload);
        }
        let weight = vec4<f32>(payload.weights[0], payload.weights[1], payload.weights[2], payload.weights[3]);
        splatWeights = weight / max(dot(weight, vec4<f32>(1.0)), 0.00001);
        splatIds = vec4<f32>(
            encodeSmoothSplatTileId(payload.tileIds[0]), encodeSmoothSplatTileId(payload.tileIds[1]),
            encodeSmoothSplatTileId(payload.tileIds[2]), encodeSmoothSplatTileId(payload.tileIds[3]));
    ` : ''}
    } else if (biomeConfigUniforms.biomeCount > 0u) {
        let payload = computeAuthoredSmoothSplatPayload(slope, h, wx, wy, unitDir, uniforms.seed);
        let totalTop = payload.weights[0] + payload.weights[1] + payload.weights[2] + payload.weights[3];

        if (totalTop <= 0.00001) {
            splatWeights = vec4<f32>(0.0, 0.0, 0.0, 0.0);
            splatIds = vec4<f32>(
                encodeSmoothSplatTileId(255u),
                encodeSmoothSplatTileId(255u),
                encodeSmoothSplatTileId(255u),
                encodeSmoothSplatTileId(255u)
            );
        } else {
            splatWeights = vec4<f32>(
                payload.weights[0] / totalTop,
                payload.weights[1] / totalTop,
                payload.weights[2] / totalTop,
                payload.weights[3] / totalTop
            );
            splatIds = vec4<f32>(
                encodeSmoothSplatTileId(payload.tileIds[0]),
                encodeSmoothSplatTileId(payload.tileIds[1]),
                encodeSmoothSplatTileId(payload.tileIds[2]),
                encodeSmoothSplatTileId(payload.tileIds[3])
            );
        }
    } else {
        let weights = normalizeSurfaceWeights(
            computeSmoothSplatWeights(slope, h, wx, wy, unitDir, uniforms.seed)
        );

        var topIndices = array<u32, 4>(
            0xffffffffu,
            0xffffffffu,
            0xffffffffu,
            0xffffffffu
        );
        var topWeights = array<f32, 4>(0.0, 0.0, 0.0, 0.0);

        for (var i = 0u; i < SMOOTH_SPLAT_WEIGHT_COUNT; i = i + 1u) {
            insertSmoothSplatTop4(i, surfaceWeightAt(weights, i), &topIndices, &topWeights);
        }

        let totalTop = topWeights[0] + topWeights[1] + topWeights[2] + topWeights[3];
        if (totalTop <= 0.00001) {
            splatWeights = vec4<f32>(1.0, 0.0, 0.0, 0.0);
            splatIds = vec4<f32>(
                encodeSmoothSplatTileId(SURFACE_GRASS_BASE),
                encodeSmoothSplatTileId(255u),
                encodeSmoothSplatTileId(255u),
                encodeSmoothSplatTileId(255u)
            );
        } else {
            splatWeights = vec4<f32>(
                topWeights[0] / totalTop,
                topWeights[1] / totalTop,
                topWeights[2] / totalTop,
                topWeights[3] / totalTop
            );
            splatIds = vec4<f32>(
                encodeSmoothSplatTileId(smoothSplatRepresentativeTileId(topIndices[0])),
                encodeSmoothSplatTileId(smoothSplatRepresentativeTileId(topIndices[1])),
                encodeSmoothSplatTileId(smoothSplatRepresentativeTileId(topIndices[2])),
                encodeSmoothSplatTileId(smoothSplatRepresentativeTileId(topIndices[3]))
            );
        }
    }
    if (h > oceanLevel && riverCarveShoreEnabled()) {
        let shore = riverCarveShoreWeights(unitDir, h * maxTerrainHeightM(), slope);
        let coverage = clamp(shore.x + shore.y, 0.0, 1.0);
        if (coverage > 0.00001) {
            var payload = SmoothSplatPayload(
                array<u32,4>(255u,255u,255u,255u),
                array<f32,4>(0.0,0.0,0.0,0.0)
            );
            for (var k=0u; k<4u; k++) {
                insertSmoothSplatTileTop4(u32(round(splatIds[k]*255.0)), splatWeights[k]*(1.0-coverage), &payload);
            }
            // Bed mud fades into the terrain's existing biome at the waterline.
            insertSmoothSplatTileTop4(SURFACE_MUD_BASE, shore.x, &payload);
            insertSmoothSplatTileTop4(SURFACE_ROCK_BASE, shore.y, &payload);
            let total = max(payload.weights[0]+payload.weights[1]+payload.weights[2]+payload.weights[3], 0.00001);
            for (var k=0u; k<4u; k++) {
                splatWeights[k]=payload.weights[k]/total;
                splatIds[k]=encodeSmoothSplatTileId(payload.tileIds[k]);
            }
        }
    }
    output = select(splatIds, splatWeights, uniforms.outputType == 7);
    ${hasSmoothSplatIdsBinding ? 'textureStore(smoothSplatIdsTexture, vec2<i32>(global_id.xy), splatIds);' : ''}
}

${hasTileBindings ? `
else if (uniforms.outputType == 4) {
    let coordC = vec2<i32>(global_id.xy);
    // heightMap here is heightBase: .r = base height, .g = cached stable slope.
    let heightSample = textureLoad(heightMap, heightInputCoord(coordC), 0);
    let baseH = heightSample.r;
    let slope = heightSample.g;
    let tileSample = textureLoad(tileMap, coordC, 0);
    let tileId = decodeTileId(tileSample);

    let profile = getTerrainProfile();
${landscape ? `
    if (uniforms.face >= 0) {
        var cover: BiomeCover;
        if (baseH > uniforms.waterParams.y && terrainFeatureOn(TF_MICRO_DETAIL)) {
            cover = biomeCover(heightSample.z, heightSample.w, slope, baseH * maxTerrainHeightM(), 0.0, terrainWetness(unitDir));
        }
        textureStore(outputTexture, coordC, vec4<f32>(landscapeFinalHeight(baseH, slope, cover, unitDir), 0.0, 0.0, 1.0));
        return;
    }
` : ''}
    var dispMeters = DISP_MICRO_GENERIC;
    if (isForestFloorTile(tileId)) {
        dispMeters = DISP_MICRO_FOREST;
    } else if (isGrassTile(tileId)) {
        dispMeters = DISP_MICRO_GRASS;
    } else if (isSandTile(tileId)) {
        let t = smoothstep(0.25, 0.65, slope);
        dispMeters = mix(DISP_MICRO_SAND_FLAT, DISP_MICRO_SAND_STEEP, t);
    } else if (tileId == SURFACE_WATER) {
        dispMeters = 0.0;
    }

    // if, not select(): select evaluates tileMicroDetail even where it is
    // unused (water).
    var micro = 0.0;
    if (dispMeters > 0.0 && terrainFeatureOn(TF_MICRO_DETAIL)) {
        micro = tileMicroDetail(wx, wy, unitDir, uniforms.seed, slope, profile, tileId);
    }
    let microGain = clamp(profile.microGain, 0.0, 5.0);
    let microH = regionalValleyMicro(riverCarveMicroAt(unitDir, baseH * maxTerrainHeightM(), micro * dispMeters * microGain * regionalBasinMicroKeep(unitDir)) / maxTerrainHeightM(), unitDir);
    let finalH = softClampHeight(baseH + microH, -1.1, 1.8, 0.25);
    output = vec4<f32>(finalH, 0.0, 0.0, 1.0);
}
else if (uniforms.outputType == 5) {
    let coordC = vec2<i32>(global_id.xy);
    let h = sampleHeightAt(coordC);
    let tileSample = textureLoad(tileMap, coordC, 0);
    let tileId = decodeTileId(tileSample);

    var slope: f32 = 0.0;
    if (uniforms.face >= 0) {
        let ns = computeNormalSlopeFromHeightMapSphere(
            uniforms.face, u, v, du, dv, coordC);
        slope = ns.slope;
    } else {
        let ns = computeNormalSlopeFromHeightMapFlat(coordC);
        slope = ns.slope;
    }

    var eligibility: f32 = 1.0;

    let oceanLevel = uniforms.waterParams.y;
    if (h <= oceanLevel) {
        eligibility = 0.0;
    }

    if (eligibility > 0.0) {
        eligibility *= 1.0 - smoothstep(0.4, 0.7, slope);
    }

    if (eligibility > 0.0) {
        ${landscape ? `if (uniforms.face >= 0) {
            let cover = landscapeCoverAt(h, slope, unitDir, uniforms.seed);
            eligibility *= cover.forest + cover.grass * 0.002;
        } else {` : ''}
        let authoredEligibility = authoredTreeEligibility(h, slope, wx, wy, unitDir, uniforms.seed);
        if (authoredEligibility >= 0.0) {
            eligibility *= authoredEligibility;
        } else {
            eligibility *= legacyTreeTileEligibility(tileId);
            if (eligibility > 0.0) {
                eligibility *= legacyClimateTreeEligibility(h, wx, wy, unitDir, uniforms.seed);
            }
        }
        ${landscape ? '}' : ''}
    }

    if (eligibility > 0.0) {
        let treelineFade = 1.0 - smoothstep(0.4, 0.65, h);
        eligibility *= treelineFade;
    }

    eligibility = clamp(eligibility, 0.0, 1.0);
    if (eligibility < 0.05) {
        eligibility = 0.0;
    }

    output = vec4<f32>(eligibility, 0.0, 0.0, 1.0);
} else if (uniforms.outputType == 6) {
    // ═══ Climate bake for ground-cover scatter ═══════════════════
    // Bakes temperature + precipitation + vegetation suitability
    // into rgba8unorm so the per-frame scatter shader can skip the
    // expensive getClimate() FBM evaluation.
    //
    // r = temperature   [0,1]  (normalized, same as ClimateInfo.temperature)
    // g = precipitation  [0,1]  (same as ClimateInfo.precipitation)
    // b = vegetation suitability [0,1] (coldFade * dryFade * desertFade)
    // a = 1.0 (legacy); landscape stores the continuous bedrock field

    let coordC = vec2<i32>(global_id.xy);
    let h = sampleHeightAt(coordC);

    let climate = getClimate(wx, wy, unitDir, h, uniforms.seed);

    // Vegetation suitability: composite of the same climate gates that
    // the tree eligibility pass (outputType=5) and the scatter shader
    // use to suppress placement in hostile biomes.
    var vegSuitability: f32 = 1.0;

    let oceanLevel = uniforms.waterParams.y;
    if (h <= oceanLevel) {
        vegSuitability = 0.0;
    }

    if (vegSuitability > 0.0) {
        let coldFade    = smoothstep(-0.3, 0.0, climate.temperature);
        let dryFade     = smoothstep(0.05, 0.25, climate.precipitation);
        let desertFade  = 1.0 - smoothstep(0.7, 0.9, climate.temperature)
                              * (1.0 - smoothstep(0.0, 0.15,
                                       climate.precipitation));
        vegSuitability = coldFade * dryFade * desertFade;
    }

    vegSuitability = clamp(vegSuitability, 0.0, 1.0);

    output = vec4<f32>(
        climate.temperature,
        climate.precipitation,
        vegSuitability,
        1.0
    );
}
` : ''}

${landscape && hasHeightBindings && !hasTileBindings ? `
else if (uniforms.outputType == 6) {
    let ground = textureLoad(heightMap, heightInputCoord(vec2<i32>(global_id.xy)), 0);
    output = landscapeClimatePayload(ground, unitDir, uniforms.seed);
}
` : ''}
        else if (uniforms.outputType == 3) {
        let zoneScale = clampMacroScaleToPlanet(SCALE_REGIONAL_ZONES);
        let zoneNoise = fbmAuto(wx, wy, unitDir, zoneScale, 4, uniforms.seed + 400, 2.0, 0.5);
        let zoneMask = clamp(zoneNoise * 0.5 + 0.5, 0.0, 1.0);
        output = vec4<f32>(zoneMask, 0.0, 0.0, 1.0);
    }

    textureStore(outputTexture, vec2<i32>(global_id.xy), output);
}
`
  ].join('\n');
}
