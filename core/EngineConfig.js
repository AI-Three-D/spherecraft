// js/config/EngineConfig.js
import { DataTextureConfig } from './world/dataTextureConfiguration.js';
import { createAdaptiveQualityConfig } from './AdaptiveQuality.js';
import { requireBool, requireInt, requireIntArray, requireLogLevel, requireNumber, requireNumberArray, requireObject } from '../shared/requireUtil.js';

function clonePlainConfig(value) {
  if (Array.isArray(value)) return value.map(clonePlainConfig);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, nested] of Object.entries(value)) out[key] = clonePlainConfig(nested);
    return out;
  }
  return value;
}

export class EngineConfig {
  constructor(options = {}) {

    this.trees = options.trees;
    this.logLevel = requireLogLevel(options.logLevel, 'logLevel');
    this.seed = requireInt(options.seed, 'seed', 0);
    const nightSky = options.nightSky || {};
    this.nightSky = {
        detailLevel: nightSky.detailLevel || 'medium'  // 'low', 'medium', 'high'
    };
    // ==================== GEOMETRY SAMPLING (AUTHORITATIVE) ====================
    // chunkSizeMeters = vertexSpacingMeters * chunkSegments
    this.vertexSpacingMeters = requireNumber(options.vertexSpacingMeters, 'vertexSpacingMeters');
    this.chunkSegments = requireInt(options.chunkSegments, 'chunkSegments', 1);

    // ==================== LOD (ENGINE-WIDE) ====================
    const lodOptions = requireObject(options.lod, 'lod');
    this.lod = {
      distancesMeters: requireNumberArray(lodOptions.distancesMeters, 'lod.distancesMeters', 1, true),
      radiusCaps: requireIntArray(lodOptions.radiusCaps, 'lod.radiusCaps', 1),
      maxChunks: requireIntArray(lodOptions.maxChunks, 'lod.maxChunks', 1),
      maxVisibleSelection: requireInt(lodOptions.maxVisibleSelection, 'lod.maxVisibleSelection', 1),
      autoScalePoolToVisible: requireBool(lodOptions.autoScalePoolToVisible, 'lod.autoScalePoolToVisible'),
      blockWhenPoolFull: requireBool(lodOptions.blockWhenPoolFull, 'lod.blockWhenPoolFull')
    };
    this.splatConfig = requireObject(options.splatConfig, 'splatConfig');
    this.macroConfig = requireObject(options.macroConfig, 'macroConfig');
    this.weather = clonePlainConfig(options.weather ?? {});

    // ==================== RENDERING ====================
    const rendering = requireObject(options.rendering, 'rendering');
    const terrainShader = rendering.terrainShader || {};
    const lighting = rendering.lighting || {};
    const ambient = lighting.ambient || {};
    const sun = lighting.sun || {};
    const fog = lighting.fog || {};
    const distortion = rendering.distortion || {};
    const sourceCutoffs = distortion.sourceCutoffs || {};
    const atmoBankParticles = rendering.atmoBankParticles || {};
    const atmoBankOffscreen = atmoBankParticles.offscreen || {};
    const pixelRatio = requireNumber(rendering.pixelRatio ?? 1.0, 'rendering.pixelRatio');
    if (pixelRatio <= 0) throw new Error('EngineConfig rendering.pixelRatio must be > 0');
    this.rendering = {
      // Canvas pixels per CSS pixel, independent of the display's Retina scale.
      pixelRatio,
      // 0 follows the display refresh rate without an additional cap.
      maxFps: requireInt(rendering.maxFps ?? 0, 'rendering.maxFps', 0),
      adaptive: createAdaptiveQualityConfig(rendering.adaptive),
      maxPoolSlots: requireInt(rendering.maxPoolSlots, 'rendering.maxPoolSlots', 1),
      terrainShader: {
        groundMaterials: requireBool(terrainShader.groundMaterials ?? false, 'rendering.terrainShader.groundMaterials'),
        landLight: requireBool(terrainShader.landLight ?? false, 'rendering.terrainShader.landLight'),
        groundDeepEndMeters: requireInt(terrainShader.groundDeepEndMeters ?? 16, 'rendering.terrainShader.groundDeepEndMeters', 0),
        groundFineEndMeters: requireInt(terrainShader.groundFineEndMeters ?? 150, 'rendering.terrainShader.groundFineEndMeters', 1),
        skipHiddenMaterial: requireBool(terrainShader.skipHiddenMaterial ?? false, 'rendering.terrainShader.skipHiddenMaterial'),
        aerialFadeStartMeters: requireInt(terrainShader.aerialFadeStartMeters ?? 0, 'rendering.terrainShader.aerialFadeStartMeters', 0),
        aerialFadeEndMeters: requireInt(terrainShader.aerialFadeEndMeters ?? 0, 'rendering.terrainShader.aerialFadeEndMeters', 0),
        fullMaxLOD: requireInt(terrainShader.fullMaxLOD ?? 0, 'rendering.terrainShader.fullMaxLOD', 0),
        nearMaxLOD: requireInt(terrainShader.nearMaxLOD ?? 2, 'rendering.terrainShader.nearMaxLOD', 0),
        midMaxLOD: requireInt(terrainShader.midMaxLOD ?? 4, 'rendering.terrainShader.midMaxLOD', 0),
        nearToMidFadeStartChunks: requireNumber(
          terrainShader.nearToMidFadeStartChunks ?? 2.5,
          'rendering.terrainShader.nearToMidFadeStartChunks'
        ),
        nearToMidFadeEndChunks: requireNumber(
          terrainShader.nearToMidFadeEndChunks ?? 4.0,
          'rendering.terrainShader.nearToMidFadeEndChunks'
        ),
        lodEdgeFadeEnabled: requireBool(
          terrainShader.lodEdgeFadeEnabled ?? false,
          'rendering.terrainShader.lodEdgeFadeEnabled'
        ),
        lodEdgeAOFadeEnabled: requireBool(
          terrainShader.lodEdgeAOFadeEnabled ?? terrainShader.lodEdgeFadeEnabled ?? false,
          'rendering.terrainShader.lodEdgeAOFadeEnabled'
        ),
        lodEdgeFadeMaxLod: requireInt(
          terrainShader.lodEdgeFadeMaxLod ?? 4,
          'rendering.terrainShader.lodEdgeFadeMaxLod',
          -1
        ),
        lodEdgeFadeWidth: requireNumber(
          terrainShader.lodEdgeFadeWidth ?? 0.04,
          'rendering.terrainShader.lodEdgeFadeWidth'
        ),
        lodEdgeColorStrength: requireNumber(
          terrainShader.lodEdgeColorStrength ?? 0.0,
          'rendering.terrainShader.lodEdgeColorStrength'
        ),
        lodEdgeResolvedColorEnabled: requireBool(
          terrainShader.lodEdgeResolvedColorEnabled ?? false,
          'rendering.terrainShader.lodEdgeResolvedColorEnabled'
        ),
        enableMacroLayer: requireBool(
          terrainShader.enableMacroLayer ?? true,
          'rendering.terrainShader.enableMacroLayer'
        ),
        forceMacroOverlay: requireBool(
          terrainShader.forceMacroOverlay ?? false,
          'rendering.terrainShader.forceMacroOverlay'
        ),
        macroBlend: requireNumber(
          terrainShader.macroBlend ?? 0.7,
          'rendering.terrainShader.macroBlend'
        ),
        macroNoiseWeight: requireNumber(
          terrainShader.macroNoiseWeight ?? 0.3,
          'rendering.terrainShader.macroNoiseWeight'
        ),
        lodEdgeAOStrength: requireNumber(
          terrainShader.lodEdgeAOStrength ?? 1.0,
          'rendering.terrainShader.lodEdgeAOStrength'
        ),
        lodEdgeNormalStrength: requireNumber(
          terrainShader.lodEdgeNormalStrength ?? 1.0,
          'rendering.terrainShader.lodEdgeNormalStrength'
        ),
        lodEdgeShadowStrength: requireNumber(
          terrainShader.lodEdgeShadowStrength ?? 1.0,
          'rendering.terrainShader.lodEdgeShadowStrength'
        ),
        lodEdgeToSolidColorStrength: requireNumber(
          terrainShader.lodEdgeToSolidColorStrength ?? 0.0,
          'rendering.terrainShader.lodEdgeToSolidColorStrength'
        ),
        lodEdgeToSolidColorFadeStartMeters: requireNumber(
          terrainShader.lodEdgeToSolidColorFadeStartMeters ?? 3000.0,
          'rendering.terrainShader.lodEdgeToSolidColorFadeStartMeters'
        ),
        lodEdgeToSolidColorFadeEndMeters: requireNumber(
          terrainShader.lodEdgeToSolidColorFadeEndMeters ?? 6000.0,
          'rendering.terrainShader.lodEdgeToSolidColorFadeEndMeters'
        ),
        pointSampleLodStart: requireInt(terrainShader.pointSampleLodStart ?? 2, 'rendering.terrainShader.pointSampleLodStart', 0),
        macroStartLod: requireInt(terrainShader.macroStartLod ?? 2, 'rendering.terrainShader.macroStartLod', 0),
        splatTop2MaxLod: requireInt(terrainShader.splatTop2MaxLod ?? 2, 'rendering.terrainShader.splatTop2MaxLod', -1),
        splatTop2MinWeight: requireNumber(terrainShader.splatTop2MinWeight ?? 0.75, 'rendering.terrainShader.splatTop2MinWeight'),
        splatDominantMinWeight: requireNumber(terrainShader.splatDominantMinWeight ?? 0.85, 'rendering.terrainShader.splatDominantMinWeight'),
        resolvedColorEnabled: requireBool(terrainShader.resolvedColorEnabled ?? true, 'rendering.terrainShader.resolvedColorEnabled'),
        resolvedColorStartLod: requireInt(terrainShader.resolvedColorStartLod ?? 0, 'rendering.terrainShader.resolvedColorStartLod', -1),
        // Solid-color tier: a flat color from the tile's raw classification
        // (geometry-pass output, always ready — no refinement wait), lit by
        // the same ambient/diffuse/shadow/AO pipeline every other tier uses.
        // Disabled (Infinity) unless a planet config opts in with an actual
        // LOD, so this is a no-op everywhere until explicitly turned on.
        solidColorTierEnabled: requireBool(terrainShader.solidColorTierEnabled ?? false, 'rendering.terrainShader.solidColorTierEnabled'),
        solidColorStartLod: requireInt(terrainShader.solidColorStartLod ?? 99, 'rendering.terrainShader.solidColorStartLod', 0),
        // In-tile blend into the solid-color tier: the LOD just before the
        // tier ramps its color to the tier's averaged color across the part
        // of each tile that borders a coarser (solid-tier) neighbor. When
        // enabled it replaces the camera-distance fade above
        // (lodEdgeToSolidColor*) for that LOD.
        solidColorTierEdgeBlendEnabled: requireBool(
          terrainShader.solidColorTierEdgeBlendEnabled ?? false,
          'rendering.terrainShader.solidColorTierEdgeBlendEnabled'
        ),
        // Fraction of the tile (0..1, tile UV) the ramp spans, measured from
        // the shared edge. 0.5 = half the tile, 1.0 = the whole tile.
        solidColorTierEdgeBlendWidth: requireNumber(
          terrainShader.solidColorTierEdgeBlendWidth ?? 0.5,
          'rendering.terrainShader.solidColorTierEdgeBlendWidth'
        ),
        solidColorTierEdgeBlendStrength: requireNumber(
          terrainShader.solidColorTierEdgeBlendStrength ?? 1.0,
          'rendering.terrainShader.solidColorTierEdgeBlendStrength'
        ),
        // Camera-distance ramp into the solid-color tier, evaluated the same
        // way by every LOD below the tier. Its start/end are derived each
        // frame from the traversal's LOD metric by QuadtreeTerrainRenderer.
        solidColorTierDistanceFadeEnabled: requireBool(
          terrainShader.solidColorTierDistanceFadeEnabled ?? false,
          'rendering.terrainShader.solidColorTierDistanceFadeEnabled'
        ),
        solidColorTierDistanceFadeBandFraction: requireNumber(
          terrainShader.solidColorTierDistanceFadeBandFraction ?? 0.3,
          'rendering.terrainShader.solidColorTierDistanceFadeBandFraction'
        ),
        solidColorTierDistanceFadeHeightMarginMeters: requireNumber(
          terrainShader.solidColorTierDistanceFadeHeightMarginMeters ?? 1000,
          'rendering.terrainShader.solidColorTierDistanceFadeHeightMarginMeters'
        ),
        solidColorTierDistanceFadeEndSafety: requireNumber(
          terrainShader.solidColorTierDistanceFadeEndSafety ?? 1.0,
          'rendering.terrainShader.solidColorTierDistanceFadeEndSafety'
        ),
        // World-size averaging window (m) of the solid-tier color; 0 keeps
        // the legacy window of 35 % of each tile.
        // Samples per axis of the flat-color average in the terrain shader
        // (N x N texture loads per pixel, 1-8).
        // Bake the flat-tier color per tile (mipmapped) instead of
        // averaging tile ids per pixel; false = per-pixel average.
        solidColorBakedTexture: requireBool(
          terrainShader.solidColorBakedTexture ?? true,
          'rendering.terrainShader.solidColorBakedTexture'
        ),
        solidColorSampleGrid: requireInt(
          terrainShader.solidColorSampleGrid ?? 8,
          'rendering.terrainShader.solidColorSampleGrid',
          1
        ),
        solidColorAverageWindowMeters: requireNumber(
          terrainShader.solidColorAverageWindowMeters ?? 0,
          'rendering.terrainShader.solidColorAverageWindowMeters'
        ),
        // Flat-tier color fixes (TERRAIN_FLAT_TIER_FINDINGS.md).
        // 'draw': bake the flat color as the expected colour of the dithered
        // tile draw (a function of position: no window, so no tile-edge seams,
        // the same at every LOD); 'window': the window average above.
        coarseColorSource: (() => {
          const v = terrainShader.coarseColorSource ?? 'window';
          if (v !== 'window' && v !== 'draw') {
            throw new Error(`rendering.terrainShader.coarseColorSource must be 'window' or 'draw', got ${v}`);
          }
          return v;
        })(),
        lod0ResolvedColorEnabled: requireBool(
          terrainShader.lod0ResolvedColorEnabled ?? false,
          'rendering.terrainShader.lod0ResolvedColorEnabled'
        ),
        lod0ResolvedColorFadeStartMeters: requireNumber(
          terrainShader.lod0ResolvedColorFadeStartMeters ?? 8,
          'rendering.terrainShader.lod0ResolvedColorFadeStartMeters'
        ),
        lod0ResolvedColorFadeEndMeters: requireNumber(
          terrainShader.lod0ResolvedColorFadeEndMeters ?? 40,
          'rendering.terrainShader.lod0ResolvedColorFadeEndMeters'
        ),
        // Chunk-relative fade window actually used by the LOD4->5
        // resolved-color blend (see computeLod0ResolvedColorFade) — the
        // meters fields above remain only as lod0AOFade's fallback default,
        // an unrelated LOD0 contact-AO feature.
        lod0ResolvedColorFadeStartChunks: requireNumber(
          terrainShader.lod0ResolvedColorFadeStartChunks ?? 10,
          'rendering.terrainShader.lod0ResolvedColorFadeStartChunks'
        ),
        lod0ResolvedColorFadeEndChunks: requireNumber(
          terrainShader.lod0ResolvedColorFadeEndChunks ?? 25,
          'rendering.terrainShader.lod0ResolvedColorFadeEndChunks'
        ),
        lod0AOFadeEnabled: requireBool(
          terrainShader.lod0AOFadeEnabled ?? false,
          'rendering.terrainShader.lod0AOFadeEnabled'
        ),
        lod0AOFadeStartMeters: requireNumber(
          terrainShader.lod0AOFadeStartMeters ?? terrainShader.lod0ResolvedColorFadeStartMeters ?? 8,
          'rendering.terrainShader.lod0AOFadeStartMeters'
        ),
        lod0AOFadeEndMeters: requireNumber(
          terrainShader.lod0AOFadeEndMeters ?? terrainShader.lod0ResolvedColorFadeEndMeters ?? 40,
          'rendering.terrainShader.lod0AOFadeEndMeters'
        ),
        variantRotationMaxLod: requireInt(terrainShader.variantRotationMaxLod ?? 2, 'rendering.terrainShader.variantRotationMaxLod', -1),
        nearMipSharpenMaxLod: requireInt(terrainShader.nearMipSharpenMaxLod ?? 0, 'rendering.terrainShader.nearMipSharpenMaxLod', -1),
        nearMipSharpenScale: requireNumber(terrainShader.nearMipSharpenScale ?? 0.6, 'rendering.terrainShader.nearMipSharpenScale'),
        nearMipSharpenFadeStartMeters: requireNumber(terrainShader.nearMipSharpenFadeStartMeters ?? 60, 'rendering.terrainShader.nearMipSharpenFadeStartMeters'),
        nearMipSharpenFadeEndMeters: requireNumber(terrainShader.nearMipSharpenFadeEndMeters ?? 120, 'rendering.terrainShader.nearMipSharpenFadeEndMeters'),
        nearDetailEnabled: requireBool(terrainShader.nearDetailEnabled ?? true, 'rendering.terrainShader.nearDetailEnabled'),
        nearDetailMaxLod: requireInt(terrainShader.nearDetailMaxLod ?? 1, 'rendering.terrainShader.nearDetailMaxLod', -1),
        nearDetailStrength: requireNumber(terrainShader.nearDetailStrength ?? 0.085, 'rendering.terrainShader.nearDetailStrength'),
        nearDetailScaleMeters: requireNumber(terrainShader.nearDetailScaleMeters ?? 0.32, 'rendering.terrainShader.nearDetailScaleMeters'),
        nearDetailCreviceWidth: requireNumber(terrainShader.nearDetailCreviceWidth ?? 0.045, 'rendering.terrainShader.nearDetailCreviceWidth'),
        nearDetailCreviceCoverage: requireNumber(terrainShader.nearDetailCreviceCoverage ?? 0.38, 'rendering.terrainShader.nearDetailCreviceCoverage'),
        nearDetailFadeStartMeters: requireNumber(terrainShader.nearDetailFadeStartMeters ?? 45, 'rendering.terrainShader.nearDetailFadeStartMeters'),
        nearDetailFadeEndMeters: requireNumber(terrainShader.nearDetailFadeEndMeters ?? 80, 'rendering.terrainShader.nearDetailFadeEndMeters'),
        clusteredMaxLod: requireInt(terrainShader.clusteredMaxLod ?? 1, 'rendering.terrainShader.clusteredMaxLod', 0),
        aerialMaxLod: requireInt(terrainShader.aerialMaxLod ?? 6, 'rendering.terrainShader.aerialMaxLod', 0),
        normalMapMaxLod: requireInt(terrainShader.normalMapMaxLod ?? 2, 'rendering.terrainShader.normalMapMaxLod', -1),
        // These 4 were previously missing here entirely — EngineConfig
        // builds its output object field-by-field, so any raw
        // planet/runtimeConfigs.js value not explicitly listed gets
        // silently dropped, regardless of what's set there. That meant
        // terrainChunkFragmentShaderBuilder.js's own hardcoded fallbacks
        // (4500/1000/28000/2500, matched here) always won — confirmed via
        // observation: raising normalMapDistanceMaxMeters in runtimeConfigs
        // had zero visible effect at any altitude.
        normalMapDistanceBaseMeters: requireNumber(terrainShader.normalMapDistanceBaseMeters ?? 4500, 'rendering.terrainShader.normalMapDistanceBaseMeters'),
        normalMapDistanceAltitudeScaleMeters: requireNumber(terrainShader.normalMapDistanceAltitudeScaleMeters ?? 1000, 'rendering.terrainShader.normalMapDistanceAltitudeScaleMeters'),
        normalMapDistanceMaxMeters: requireNumber(terrainShader.normalMapDistanceMaxMeters ?? 28000, 'rendering.terrainShader.normalMapDistanceMaxMeters'),
        normalMapDistanceFadeMeters: requireNumber(terrainShader.normalMapDistanceFadeMeters ?? 2500, 'rendering.terrainShader.normalMapDistanceFadeMeters'),
        altitudeNormalMinMeters: requireNumber(terrainShader.altitudeNormalMinMeters ?? 8000, 'rendering.terrainShader.altitudeNormalMinMeters'),
        altitudeShadowMinMeters: requireNumber(terrainShader.altitudeShadowMinMeters ?? 12000, 'rendering.terrainShader.altitudeShadowMinMeters'),
        shadowDistanceMaxMeters: requireNumber(terrainShader.shadowDistanceMaxMeters ?? 1000, 'rendering.terrainShader.shadowDistanceMaxMeters'),
        ambientScale: requireNumber(terrainShader.ambientScale ?? 1.3, 'rendering.terrainShader.ambientScale'),
        sunWrap: requireNumber(terrainShader.sunWrap ?? 0.18, 'rendering.terrainShader.sunWrap')
      },
      lighting: {
        ambient: {
          intensityMultiplier: requireNumber(
            ambient.intensityMultiplier ?? 1.0,
            'rendering.lighting.ambient.intensityMultiplier'
          ),
          minIntensity: requireNumber(
            ambient.minIntensity ?? 0.028,
            'rendering.lighting.ambient.minIntensity'
          ),
          maxIntensity: requireNumber(
            ambient.maxIntensity ?? 0.30,
            'rendering.lighting.ambient.maxIntensity'
          ),
          sunContributionScale: requireNumber(
            ambient.sunContributionScale ?? 0.22,
            'rendering.lighting.ambient.sunContributionScale'
          ),
          moonContributionScale: requireNumber(
            ambient.moonContributionScale ?? 0.05,
            'rendering.lighting.ambient.moonContributionScale'
          ),
          moonNormalizationIntensity: requireNumber(
            ambient.moonNormalizationIntensity ?? 0.15,
            'rendering.lighting.ambient.moonNormalizationIntensity'
          )
        },
        sun: {
          twilightStartDot: requireNumber(
            sun.twilightStartDot ?? -0.14,
            'rendering.lighting.sun.twilightStartDot'
          ),
          twilightEndDot: requireNumber(
            sun.twilightEndDot ?? 0.04,
            'rendering.lighting.sun.twilightEndDot'
          )
        },
        fog: {
          densityMultiplier: requireNumber(
            fog.densityMultiplier ?? 0.40,
            'rendering.lighting.fog.densityMultiplier'
          ),
          maxBaseDensity: requireNumber(
            fog.maxBaseDensity ?? 0.00055,
            'rendering.lighting.fog.maxBaseDensity'
          ),
          dayDensityScale: requireNumber(
            fog.dayDensityScale ?? 0.85,
            'rendering.lighting.fog.dayDensityScale'
          ),
          nightDensityScale: requireNumber(
            fog.nightDensityScale ?? 0.42,
            'rendering.lighting.fog.nightDensityScale'
          ),
          minBrightness: requireNumber(
            fog.minBrightness ?? 0.05,
            'rendering.lighting.fog.minBrightness'
          ),
          maxBrightness: requireNumber(
            fog.maxBrightness ?? 0.82,
            'rendering.lighting.fog.maxBrightness'
          ),
          moonBrightnessScale: requireNumber(
            fog.moonBrightnessScale ?? 0.10,
            'rendering.lighting.fog.moonBrightnessScale'
          ),
          sunTintStrength: requireNumber(
            fog.sunTintStrength ?? 0.12,
            'rendering.lighting.fog.sunTintStrength'
          )
        }
      },
      distortion: {
        sourceCutoffs: {
          campfire: requireNumber(
            sourceCutoffs.campfire ?? 10.0,
            'rendering.distortion.sourceCutoffs.campfire'
          ),
          shockwave: requireNumber(
            sourceCutoffs.shockwave ?? 200.0,
            'rendering.distortion.sourceCutoffs.shockwave'
          )
        }
      },
      atmoBankParticles: {
        offscreen: {
          enabled: requireBool(
            atmoBankOffscreen.enabled ?? true,
            'rendering.atmoBankParticles.offscreen.enabled'
          ),
          resolutionScale: Math.max(0.25, Math.min(1.0, requireNumber(
            atmoBankOffscreen.resolutionScale ?? 0.5,
            'rendering.atmoBankParticles.offscreen.resolutionScale'
          )))
        }
      },
      volumetricClouds: createVolumetricCloudsConfig(rendering.volumetricClouds),
      grass: createGrassConfig(rendering.grass),
      forest: createForestConfig(rendering.forest),
      skyColorContrast: requireNumber(rendering.skyColorContrast ?? 0, 'rendering.skyColorContrast'),
      moonDisc: {
        brightness: requireNumber(rendering.moonDisc?.brightness ?? 0.3, 'rendering.moonDisc.brightness'),
        angularDiameterScale: Math.max(0.01, requireNumber(rendering.moonDisc?.angularDiameterScale ?? 1, 'rendering.moonDisc.angularDiameterScale'))
      },
      // Night look in the tonemap (0 = off): at full night colour moves `grade` (0..1) of the way
      // toward blue night vision, and exposure changes by `exposure` (+1 doubles, -0.2 is 20 % darker).
      nightLook: {
        grade: requireNumber(rendering.nightLook?.grade ?? 0, 'rendering.nightLook.grade'),
        exposure: requireNumber(rendering.nightLook?.exposure ?? 0, 'rendering.nightLook.exposure'),
        // Brightness of the moonlit sky (1 = physical share of the moon), separate from the scene.
        sky: requireNumber(rendering.nightLook?.sky ?? 1, 'rendering.nightLook.sky'),
        // Brightness of moonlit clouds (scales their moonlight and night fill; 1 = as lit by the moon).
        clouds: requireNumber(rendering.nightLook?.clouds ?? 1, 'rendering.nightLook.clouds'),
      },
    };


    // ==================== UI ====================
    const ui = requireObject(options.ui, 'ui');
    const initialLoad = ui.initialLoad || {};
    this.ui = {
      updateIntervalMs: requireInt(ui.updateIntervalMs, 'ui.updateIntervalMs', 1),
      initialLoad: {
        enabled: requireBool(initialLoad.enabled ?? true, 'ui.initialLoad.enabled'),
        minOverlayMs: requireInt(initialLoad.minOverlayMs ?? 1500, 'ui.initialLoad.minOverlayMs', 0),
        maxWaitMs: requireInt(initialLoad.maxWaitMs ?? 12000, 'ui.initialLoad.maxWaitMs', 1),
        stableFramesRequired: requireInt(
          initialLoad.stableFramesRequired ?? 12,
          'ui.initialLoad.stableFramesRequired',
          1
        ),
        residentVisibleRatio: requireNumber(
          initialLoad.residentVisibleRatio ?? 0.92,
          'ui.initialLoad.residentVisibleRatio'
        ),
        exactVisibleRatio: requireNumber(
          initialLoad.exactVisibleRatio ?? 0.55,
          'ui.initialLoad.exactVisibleRatio'
        ),
        minVisibleTiles: requireInt(initialLoad.minVisibleTiles ?? 48, 'ui.initialLoad.minVisibleTiles', 1),
        maxPendingGenerations: requireInt(
          initialLoad.maxPendingGenerations ?? 24,
          'ui.initialLoad.maxPendingGenerations',
          0
        ),
        maxActiveGenerations: requireInt(
          initialLoad.maxActiveGenerations ?? 8,
          'ui.initialLoad.maxActiveGenerations',
          0
        ),
        maxPendingCopies: requireInt(initialLoad.maxPendingCopies ?? 0, 'ui.initialLoad.maxPendingCopies', 0)
      }
    };

    const player = requireObject(options.player ?? {}, 'player');
    this.player = {
      baseMoveSpeed: requireNumber(player.baseMoveSpeed ?? 4.0, 'player.baseMoveSpeed'),
      sprintMultiplier: requireNumber(player.sprintMultiplier ?? 1.75, 'player.sprintMultiplier'),
      staminaMax: requireNumber(player.staminaMax ?? 100, 'player.staminaMax'),
      staminaRegenPerSec: requireNumber(player.staminaRegenPerSec ?? 6, 'player.staminaRegenPerSec'),
      staminaSprintDrainPerSec: requireNumber(player.staminaSprintDrainPerSec ?? 18, 'player.staminaSprintDrainPerSec'),
      staminaTemperaturePenaltyMax: requireNumber(
        player.staminaTemperaturePenaltyMax ?? 3.25,
        'player.staminaTemperaturePenaltyMax'
      ),
      sprintResumeThreshold: requireNumber(player.sprintResumeThreshold ?? 12, 'player.sprintResumeThreshold'),
      hungerMax: requireNumber(player.hungerMax ?? 100, 'player.hungerMax'),
      hungerDrainPerSec: requireNumber(player.hungerDrainPerSec ?? 0.2, 'player.hungerDrainPerSec'),
      temperatureMin: requireNumber(player.temperatureMin ?? 0, 'player.temperatureMin'),
      temperatureMax: requireNumber(player.temperatureMax ?? 100, 'player.temperatureMax'),
      temperatureNeutral: requireNumber(player.temperatureNeutral ?? 50, 'player.temperatureNeutral'),
      temperatureRecoverPerSec: requireNumber(
        player.temperatureRecoverPerSec ?? 1.0,
        'player.temperatureRecoverPerSec'
      ),
      temperatureColdWarn: requireNumber(player.temperatureColdWarn ?? 35, 'player.temperatureColdWarn'),
      temperatureColdDanger: requireNumber(player.temperatureColdDanger ?? 20, 'player.temperatureColdDanger'),
      temperatureHotWarn: requireNumber(player.temperatureHotWarn ?? 65, 'player.temperatureHotWarn'),
      temperatureHotDanger: requireNumber(player.temperatureHotDanger ?? 80, 'player.temperatureHotDanger'),
      exhaustedAnimationSpeed: requireNumber(
        player.exhaustedAnimationSpeed ?? 1.0,
        'player.exhaustedAnimationSpeed'
      ),
      exhaustedFallbackDurationSec: requireNumber(
        player.exhaustedFallbackDurationSec ?? 1.6,
        'player.exhaustedFallbackDurationSec'
      ),
      exhaustedRegenMultiplier: requireNumber(
        player.exhaustedRegenMultiplier ?? 2.5,
        'player.exhaustedRegenMultiplier'
      )
    };

    // ==================== CAMERA ====================
    const camera = requireObject(options.camera, 'camera');
    this.camera = {
      fov: requireNumber(camera.fov, 'camera.fov'),
      near: requireNumber(camera.near, 'camera.near'),
      far: requireNumber(camera.far, 'camera.far'),
      distance: requireNumber(camera.distance, 'camera.distance'),
      height: requireNumber(camera.height, 'camera.height'),
      lookAtSmoothing: requireNumber(camera.lookAtSmoothing, 'camera.lookAtSmoothing'),
      lookAheadDistance: requireNumber(camera.lookAheadDistance, 'camera.lookAheadDistance'),
      lookAheadHeight: requireNumber(camera.lookAheadHeight, 'camera.lookAheadHeight'),
      characterFollow: (() => {
        const follow = camera.characterFollow || {};
        return {
          followHeight: requireNumber(follow.followHeight ?? 6, 'camera.characterFollow.followHeight'),
          followDistance: requireNumber(follow.followDistance ?? 5, 'camera.characterFollow.followDistance'),
          walkFollowPitchDeg: requireNumber(follow.walkFollowPitchDeg ?? 30, 'camera.characterFollow.walkFollowPitchDeg'),
          walkPitchApproachSpeed: requireNumber(
            follow.walkPitchApproachSpeed ?? 0.8,
            'camera.characterFollow.walkPitchApproachSpeed'
          ),
          stopPitchApproachSpeed: requireNumber(
            follow.stopPitchApproachSpeed ?? 0.4,
            'camera.characterFollow.stopPitchApproachSpeed'
          ),
          stopPitchReturnFraction: requireNumber(
            follow.stopPitchReturnFraction ?? 0.2,
            'camera.characterFollow.stopPitchReturnFraction'
          ),
          snapBackOnRelease: requireBool(
            follow.snapBackOnRelease ?? true,
            'camera.characterFollow.snapBackOnRelease'
          ),
          snapBackSpeed: requireNumber(follow.snapBackSpeed ?? 3.0, 'camera.characterFollow.snapBackSpeed'),
          orbitSensitivity: requireNumber(
            follow.orbitSensitivity ?? 0.005,
            'camera.characterFollow.orbitSensitivity'
          ),
          smoothing: requireNumber(follow.smoothing ?? 8.0, 'camera.characterFollow.smoothing'),
          maxTotalPitchDeg: requireNumber(
            follow.maxTotalPitchDeg ?? 75,
            'camera.characterFollow.maxTotalPitchDeg'
          )
        };
      })(),
      dynamicFarPlane: (() => {
        const dyn = camera.dynamicFarPlane || {};
        return {
          enabled: requireBool(dyn.enabled ?? true, 'camera.dynamicFarPlane.enabled'),
          minMeters: requireNumber(dyn.minMeters ?? 2000, 'camera.dynamicFarPlane.minMeters'),
          horizonFactor: requireNumber(dyn.horizonFactor ?? 1.25, 'camera.dynamicFarPlane.horizonFactor'),
          altitudeFactor: requireNumber(dyn.altitudeFactor ?? 0.5, 'camera.dynamicFarPlane.altitudeFactor'),
          maxRadiusFactor: requireNumber(dyn.maxRadiusFactor ?? 2.5, 'camera.dynamicFarPlane.maxRadiusFactor')
        };
      })()
    };

    // ==================== MANUAL CAMERA ====================
    const manualCamera = requireObject(options.manualCamera, 'manualCamera');
    this.manualCamera = {
      baseSpeed: requireNumber(manualCamera.baseSpeed, 'manualCamera.baseSpeed'),
      maxBoost: requireNumber(manualCamera.maxBoost, 'manualCamera.maxBoost'),
      accelerationRate: requireNumber(manualCamera.accelerationRate, 'manualCamera.accelerationRate'),
      decelerationRate: requireNumber(manualCamera.decelerationRate, 'manualCamera.decelerationRate')
    };

    // ==================== DEBUG ====================
    const debug = requireObject(options.debug, 'debug');
    this.debug = {
      disableQuadtree: requireBool(debug.disableQuadtree, 'debug.disableQuadtree'),
      terrainFragmentDebugMode: requireInt(debug.terrainFragmentDebugMode ?? 0, 'debug.terrainFragmentDebugMode', 0),
      terrainVertexDebugMode: requireInt(debug.terrainVertexDebugMode ?? 0, 'debug.terrainVertexDebugMode', 0)
    };

    // ==================== FEATURES ====================
    // Toggle major rendering subsystems on/off for performance profiling.
    // All default to true (fully enabled). Set to false to skip initialization.
    const features = options.features || {};
    this.features = {
      shadows:          requireBool(features.shadows          ?? true, 'features.shadows'),
      clusteredLighting:requireBool(features.clusteredLighting ?? true, 'features.clusteredLighting'),
      treesNear:        requireBool(features.treesNear        ?? true, 'features.treesNear'),
      treesMid:         requireBool(features.treesMid         ?? true, 'features.treesMid'),
      treesFar:         requireBool(features.treesFar         ?? true, 'features.treesFar'),
      streamedAssets:   requireBool(features.streamedAssets   ?? true, 'features.streamedAssets'),
      particles:        requireBool(features.particles        ?? true, 'features.particles'),
      rainParticles:    requireBool(features.rainParticles    ?? false, 'features.rainParticles'),
      actors:           requireBool(features.actors           ?? true, 'features.actors'),
      clouds:           requireBool(features.clouds           ?? true, 'features.clouds'),
      lowClouds:        requireBool(features.lowClouds        ?? true, 'features.lowClouds'),
      midClouds:        requireBool(features.midClouds        ?? true, 'features.midClouds'),
      highClouds:       requireBool(features.highClouds       ?? true, 'features.highClouds'),
      volumetricClouds: requireBool(features.volumetricClouds ?? true, 'features.volumetricClouds'),
      cloudParticles:   requireBool(features.cloudParticles   ?? true, 'features.cloudParticles'),
      fogParticles:     requireBool(features.fogParticles     ?? true, 'features.fogParticles'),
      skyEffects:       requireBool(features.skyEffects       ?? true, 'features.skyEffects'),
      lakes:            requireBool(features.lakes            ?? true, 'features.lakes'),
    };

    // ==================== GENERATION QUEUE (ENGINE-WIDE) ====================
    const generationQueue = requireObject(options.generationQueue, 'generationQueue');
    this.generationQueue = {
      maxConcurrentTasks: requireInt(generationQueue.maxConcurrentTasks, 'generationQueue.maxConcurrentTasks', 1),
      maxStartsPerFrame: requireInt(generationQueue.maxStartsPerFrame, 'generationQueue.maxStartsPerFrame', 1),
      timeBudgetMs: requireNumber(generationQueue.timeBudgetMs, 'generationQueue.timeBudgetMs'),
      maxQueueSize: requireInt(generationQueue.maxQueueSize, 'generationQueue.maxQueueSize', 1),
      minStartIntervalMs: requireNumber(generationQueue.minStartIntervalMs, 'generationQueue.minStartIntervalMs'),
      staleRequestAgeMs: requireNumber(generationQueue.staleRequestAgeMs ?? 200, 'generationQueue.staleRequestAgeMs'),
      staleRequestMinDepth: requireInt(generationQueue.staleRequestMinDepth ?? 5, 'generationQueue.staleRequestMinDepth', 0),
      priorityRefreshIntervalMs: requireNumber(generationQueue.priorityRefreshIntervalMs ?? 100, 'generationQueue.priorityRefreshIntervalMs'),
      replaceLowerPriority: requireBool(generationQueue.replaceLowerPriority ?? true, 'generationQueue.replaceLowerPriority')
    };

    // ==================== GPU QUADTREE (WEBGPU) ====================
    const gpuQuadtree = options.gpuQuadtree || {};
    this.gpuQuadtree = {
      enabled: requireBool(gpuQuadtree.enabled ?? false, 'gpuQuadtree.enabled'),
      tileTextureSize: requireInt(gpuQuadtree.tileTextureSize ?? 1024, 'gpuQuadtree.tileTextureSize', 1),
      minTileSizeMeters: requireNumber(
        gpuQuadtree.minTileSizeMeters ?? this.lodAtlas.worldCoverage,
        'gpuQuadtree.minTileSizeMeters'
      ),
      maxVisibleTiles: requireInt(gpuQuadtree.maxVisibleTiles ?? 8192, 'gpuQuadtree.maxVisibleTiles', 1),
      queueCapacity: requireInt(gpuQuadtree.queueCapacity ?? 16384, 'gpuQuadtree.queueCapacity', 1),
      tilePoolSize: requireInt(gpuQuadtree.tilePoolSize ?? 2048, 'gpuQuadtree.tilePoolSize', 1),
      tilePoolMaxBytes: requireNumber(gpuQuadtree.tilePoolMaxBytes ?? 512 * 1024 * 1024, 'gpuQuadtree.tilePoolMaxBytes'),
      tileHashCapacity: requireInt(gpuQuadtree.tileHashCapacity ?? 4096, 'gpuQuadtree.tileHashCapacity', 1),
      visibleTableCapacity: requireInt(gpuQuadtree.visibleTableCapacity ?? 16384, 'gpuQuadtree.visibleTableCapacity', 1),
      feedbackCapacity: requireInt(gpuQuadtree.feedbackCapacity ?? 4096, 'gpuQuadtree.feedbackCapacity', 1),
      lodErrorThreshold: requireNumber(gpuQuadtree.lodErrorThreshold ?? 512, 'gpuQuadtree.lodErrorThreshold'),
      // Draw each visible tile from the nearest layer whose material is
      // complete (own or ancestor) instead of the nearest resident one, so
      // tiles never flash a geometry-only placeholder. See TileStreamer.
      preferCompleteMaterialLayers: requireBool(
        gpuQuadtree.preferCompleteMaterialLayers ?? true,
        'gpuQuadtree.preferCompleteMaterialLayers'
      ),
      // Tiles drawn by the flat solid-color tier skip the splat and
      // prebaked-color refinement outputs (they keep scatter/climate).
      solidTierSkipsDetailMaterial: requireBool(
        gpuQuadtree.solidTierSkipsDetailMaterial ?? true,
        'gpuQuadtree.solidTierSkipsDetailMaterial'
      ),
      // Tile streamer behaviour switches (runtime: tileStreamer.setStreamerFlags).
      // Defaults are the current behaviour; false restores the previous one.
      streamerFlags: (() => {
        const sf = gpuQuadtree.streamerFlags || {};
        return {
          // Visibility questions (refinement relevance, dropped-refinement
          // retries) answered from an integer index rebuilt per visibility
          // readback, and dropped refinements re-queued when their tile shows
          // up in a readback. false = scan the visible list per question and
          // the whole retry map every frame.
          indexedVisibility: requireBool(
            sf.indexedVisibility ?? true,
            'gpuQuadtree.streamerFlags.indexedVisibility'
          ),
          // Refinement's fence budget subtracts the geometry jobs started in
          // the same frame (so the two queues can't both take a reserve slot).
          refinementBudgetCountsGeometryStarts: requireBool(
            sf.refinementBudgetCountsGeometryStarts ?? true,
            'gpuQuadtree.streamerFlags.refinementBudgetCountsGeometryStarts'
          ),
          // Keep refinement's queue-full retries running in frames where
          // geometry has no fence budget (admission itself is still gated).
          refinementTickWhenGeometryBlocked: requireBool(
            sf.refinementTickWhenGeometryBlocked ?? true,
            'gpuQuadtree.streamerFlags.refinementTickWhenGeometryBlocked'
          ),
          // Don't refine detail tiles drawn entirely past the end of the
          // distance ramp into the flat solid-color tier: the flat color
          // replaces their material on every pixel. Only applies when nothing
          // else reads refinement output (no streamed assets, no terrain AO
          // at that LOD); such tiles are refined once they come within range.
          skipRefinementBeyondFlatFade: requireBool(
            sf.skipRefinementBeyondFlatFade ?? true,
            'gpuQuadtree.streamerFlags.skipRefinementBeyondFlatFade'
          ),
          // Extra distance, as a fraction of the fade end, a tile must lie
          // beyond before its refinement is skipped.
          flatFadeSkipMarginFraction: requireNumber(
            sf.flatFadeSkipMarginFraction ?? 0.1,
            'gpuQuadtree.streamerFlags.flatFadeSkipMarginFraction'
          ),
          // Per-readback and per-eviction diagnostic scans and their logs
          // ([QT-VisMarkD3], [QT-Pipeline-Oscillation], [QT-FallbackEvict-*],
          // [QT-Stitch-Evict], visible-copy-state samples).
          diagnostics: requireBool(
            sf.diagnostics ?? false,
            'gpuQuadtree.streamerFlags.diagnostics'
          ),
        };
      })(),
      workgroupSize: requireInt(gpuQuadtree.workgroupSize ?? 64, 'gpuQuadtree.workgroupSize', 1),
      adaptiveLod: (() => {
        const al = gpuQuadtree.adaptiveLod || {};
        return {
          enabled: requireBool(al.enabled ?? true, 'gpuQuadtree.adaptiveLod.enabled'),
          speedFloorMps: requireNumber(al.speedFloorMps ?? 150, 'gpuQuadtree.adaptiveLod.speedFloorMps'),
          speedRefMps: requireNumber(al.speedRefMps ?? 600, 'gpuQuadtree.adaptiveLod.speedRefMps'),
          maxScale: requireNumber(al.maxScale ?? 3.0, 'gpuQuadtree.adaptiveLod.maxScale'),
          // Speed adaptation can still drive streaming diagnostics/prefetch, but
          // visible traversal defaults to a stable threshold to avoid LOD popping
          // while the camera moves. Raise this only for deliberate moving-quality
          // degradation.
          visibleSelectionMaxScale: requireNumber(
            al.visibleSelectionMaxScale ?? 1.0,
            'gpuQuadtree.adaptiveLod.visibleSelectionMaxScale'
          ),
          smoothUp: requireNumber(al.smoothUp ?? 0.15, 'gpuQuadtree.adaptiveLod.smoothUp'),
          smoothDown: requireNumber(al.smoothDown ?? 0.03, 'gpuQuadtree.adaptiveLod.smoothDown'),
          holdWhenGpuBacklogged: requireBool(
            al.holdWhenGpuBacklogged ?? true,
            'gpuQuadtree.adaptiveLod.holdWhenGpuBacklogged'
          )
        };
      })(),
      predictiveStreaming: (() => {
        const ps = gpuQuadtree.predictiveStreaming || {};
        return {
          enabled: requireBool(ps.enabled ?? false, 'gpuQuadtree.predictiveStreaming.enabled'),
          speedThresholdMps: requireNumber(
            ps.speedThresholdMps ?? 50,
            'gpuQuadtree.predictiveStreaming.speedThresholdMps'
          ),
          lookAheadTimeMaxSec: requireNumber(
            ps.lookAheadTimeMaxSec ?? 1.5,
            'gpuQuadtree.predictiveStreaming.lookAheadTimeMaxSec'
          ),
          lookAheadSpeedScale: requireNumber(
            ps.lookAheadSpeedScale ?? 0.0025,
            'gpuQuadtree.predictiveStreaming.lookAheadSpeedScale'
          ),
          velocitySmoothAlpha: requireNumber(
            ps.velocitySmoothAlpha ?? 0.15,
            'gpuQuadtree.predictiveStreaming.velocitySmoothAlpha'
          ),
          neighborRadiusCoarse: requireInt(
            ps.neighborRadiusCoarse ?? ps.neighborRadius ?? 4,
            'gpuQuadtree.predictiveStreaming.neighborRadiusCoarse',
            0
          ),
          depthMin: requireInt(ps.depthMin ?? 4, 'gpuQuadtree.predictiveStreaming.depthMin', 0),
          depthMax: requireInt(ps.depthMax ?? 11, 'gpuQuadtree.predictiveStreaming.depthMax', 0)
        };
      })(),
      enableFrustumCulling: requireBool(gpuQuadtree.enableFrustumCulling ?? true, 'gpuQuadtree.enableFrustumCulling'),
      enableHorizonCulling: requireBool(gpuQuadtree.enableHorizonCulling ?? true, 'gpuQuadtree.enableHorizonCulling'),
      horizonCulling: (() => {
        const hc = gpuQuadtree.horizonCulling || {};
        return {
          groundCos: requireNumber(hc.groundCos ?? -0.05, 'gpuQuadtree.horizonCulling.groundCos'),
          blendScale: requireNumber(hc.blendScale ?? 1.25, 'gpuQuadtree.horizonCulling.blendScale')
        };
      })(),
      visibleReadbackInterval: requireInt(
        gpuQuadtree.visibleReadbackInterval ?? 0,
        'gpuQuadtree.visibleReadbackInterval',
        0
      ),
      visibleReadbackMax: requireInt(
        gpuQuadtree.visibleReadbackMax ?? 0,
        'gpuQuadtree.visibleReadbackMax',
        0
      ),
      feedbackReadbackInterval: requireInt(
        gpuQuadtree.feedbackReadbackInterval ?? 1,
        'gpuQuadtree.feedbackReadbackInterval',
        0
      ),
      feedbackReadbackRingSize: requireInt(
        gpuQuadtree.feedbackReadbackRingSize ?? 3,
        'gpuQuadtree.feedbackReadbackRingSize',
        1
      ),
      textureFormats: (() => {
        const tf = gpuQuadtree.textureFormats || {};
        return {
          height: tf.height || 'r32float',
          normal: tf.normal || 'rgba8unorm',
          tile: tf.tile || 'r8unorm',
          splatData: tf.splatData || 'rgba32float',
          resolvedColor: tf.resolvedColor || 'rgba8unorm',
          macro: tf.macro || 'rgba8unorm',
          scatter: tf.scatter || 'r8unorm'
        };
      })(),
      diagnosticsEnabled: requireBool(
        gpuQuadtree.diagnosticsEnabled ?? false,
        'gpuQuadtree.diagnosticsEnabled'
      ),
      diagnosticsIntervalFrames: requireInt(
        gpuQuadtree.diagnosticsIntervalFrames ?? 120,
        'gpuQuadtree.diagnosticsIntervalFrames',
        1
      ),
      diagnosticSnapshotIntervalFrames: requireInt(
        gpuQuadtree.diagnosticSnapshotIntervalFrames ?? 0,
        'gpuQuadtree.diagnosticSnapshotIntervalFrames',
        0
      ),
      logStats: requireBool(
        gpuQuadtree.logStats ?? false,
        'gpuQuadtree.logStats'
      ),
      diagnosticsSampleInstances: requireInt(
        gpuQuadtree.diagnosticsSampleInstances ?? 64,
        'gpuQuadtree.diagnosticsSampleInstances',
        1
      ),
      // ── Performance profiling: selective feature freeze ──────────────
      // Set debugProfile.enabled = true and configure which subsystems to
      // freeze after an initial warm-up period.  See QuadtreeTileManager
      // for the runtime logic.
      debugProfile: (() => {
        const dp = gpuQuadtree.debugProfile || {};
        return {
          enabled:          !!(dp.enabled),
          warmupFrames:     Math.max(0, Math.floor(dp.warmupFrames ?? 300)),
          freezeGeneration: !!(dp.freezeGeneration),
          freezeFeedback:   !!(dp.freezeFeedback),
          freezeTraversal:  !!(dp.freezeTraversal),
          freezeInstances:  !!(dp.freezeInstances),
          freezeUniforms:   !!(dp.freezeUniforms),
        };
      })(),
    };

    // ==================== DATA TEXTURE CONFIG (ENGINE-WIDE) ====================
    const dataTextureOptions = requireObject(options.dataTexture, 'dataTexture');
    this.dataTexture = dataTextureOptions instanceof DataTextureConfig
      ? dataTextureOptions
      : new DataTextureConfig(dataTextureOptions);
  }

  // ==================== DERIVED (DO NOT SET DIRECTLY) ====================

  /** meters per chunk edge */
  get chunkSizeMeters() {
    return this.vertexSpacingMeters * this.chunkSegments;
  }

  /** vertices per chunk edge (including shared edge) */
  get chunkVertices() {
    return this.chunkSegments + 1;
  }

  /** distance->LOD helper */
  getLODForDistance(distanceMeters) {
    const d = Math.max(0, requireNumber(distanceMeters, 'distanceMeters'));
    const arr = this.lod.distancesMeters;
    for (let i = 0; i < arr.length; i++) {
      if (d < arr[i]) return i;
    }
    return Math.max(0, arr.length - 1);
  }
}

/** The forest (core/renderer/forest/ForestPass.js FOREST_DEFAULTS): off unless enabled; unset fields take the defaults. */
function createForestConfig(raw = {}) {
  const config = requireObject(raw ?? {}, 'rendering.forest');
  const out = { enabled: requireBool(config.enabled ?? false, 'rendering.forest.enabled') };
  const numbers = ['reach', 'fadeStart', 'geometryEnd', 'density', 'treeCapacity', 'standScale', 'standLow', 'standHigh', 'standDetailScale',
    'standDetailStrength', 'shadowNear', 'shadowFar', 'shadowMapSize', 'shadowDepth', 'shadowBiasNear', 'shadowBiasFar', 'impostorAlpha'];
  for (const key of numbers) if (config[key] !== undefined) out[key] = requireNumber(config[key], `rendering.forest.${key}`);
  for (const key of ['lodPixels']) {
    if (config[key] === undefined) continue;
    if (!Array.isArray(config[key]) || config[key].length !== 3 || !config[key].every(Number.isFinite)) {
      throw new Error(`EngineConfig rendering.forest.${key} must be three numbers`);
    }
    out[key] = [...config[key]];
  }
  if (out.reach !== undefined && out.fadeStart !== undefined && out.fadeStart >= out.reach) throw new Error('EngineConfig rendering.forest.fadeStart must be below reach');
  if (out.standLow !== undefined && out.standHigh !== undefined && out.standLow >= out.standHigh) {
    throw new Error('EngineConfig rendering.forest stand thresholds must satisfy standLow < standHigh');
  }
  if (config.atmosphere !== undefined) out.atmosphere = requireObject(config.atmosphere, 'rendering.forest.atmosphere');
  return out;
}

/**
 * Grass blades over the ground (core/renderer/grass/GrassPass.js GRASS_DEFAULTS). Off unless enabled; drawn only with
 * the terrain pass.
 */
function createGrassConfig(raw = {}) {
  const config = requireObject(raw ?? {}, 'rendering.grass');
  const out = { enabled: requireBool(config.enabled ?? false, 'rendering.grass.enabled') };
  for (const key of ['distance', 'density', 'thinFrom', 'minPixels', 'maxWiden', 'thinPixels']) {
    if (config[key] !== undefined) out[key] = requireNumber(config[key], `rendering.grass.${key}`);
  }
  if (config.bands !== undefined) {
    if (!Array.isArray(config.bands) || config.bands.length !== 2) throw new Error('EngineConfig rendering.grass.bands must be [near, mid] metres');
    out.bands = config.bands.map((x, i) => requireNumber(x, `rendering.grass.bands[${i}]`));
  }
  return out;
}

/**
 * Volumetric cloud options. `settings` overrides DEFAULT_CLOUD_SETTINGS in
 * core/renderer/volumetricClouds/VolumetricCloudsModule.js (distances in km).
 * `coverageFromWeather` maps the weather's cloudCoverage (0..1) onto the cloud
 * coverage range { min, max }; false keeps settings.coverage fixed.
 */
function createVolumetricCloudsConfig(raw = {}) {
  const config = requireObject(raw ?? {}, 'rendering.volumetricClouds');
  const weather = config.coverageFromWeather ?? { min: 0.22, max: 0.78 };
  return {
    settings: { ...requireObject(config.settings ?? {}, 'rendering.volumetricClouds.settings') },
    coverageFromWeather: weather === false ? false : {
      min: requireNumber(weather.min, 'rendering.volumetricClouds.coverageFromWeather.min'),
      max: requireNumber(weather.max, 'rendering.volumetricClouds.coverageFromWeather.max'),
    },
    brightness: requireNumber(config.brightness ?? 1, 'rendering.volumetricClouds.brightness'),
    shadowStrength: requireNumber(config.shadowStrength ?? 0.6, 'rendering.volumetricClouds.shadowStrength'),
    shadowFloor: requireNumber(config.shadowFloor ?? 0.45, 'rendering.volumetricClouds.shadowFloor'),
    nightAmbient: requireNumber(config.nightAmbient ?? 1, 'rendering.volumetricClouds.nightAmbient'),
    moonlight: requireNumber(config.moonlight ?? 1, 'rendering.volumetricClouds.moonlight'),
  };
}
