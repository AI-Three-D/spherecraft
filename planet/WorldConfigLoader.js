/**
 * WorldConfigLoader — loads world JSON configs from a directory URL,
 * merges them with the base runtimeConfigs, and produces ready-to-use
 * engineConfig / gameDataConfig objects.
 *
 * Usage:
 *   const loader = new WorldConfigLoader('./world');
 *   const { engineConfig, gameDataConfig, postprocessing, raw } = await loader.load();
 *
 * After editing, export changed values:
 *   loader.exportJSON('terrain');   // triggers browser download
 *   loader.exportJSON('planet');
 *   loader.exportJSON('postprocessing');
 *
 * The loader does NOT write to the filesystem directly (browser constraint).
 * In dev mode, consider adding a POST /save-world endpoint to server.py.
 */

import { createEngineConfig, createGameDataConfig } from './runtimeConfigs.js';
import { buildWorldTextureConfig } from './WorldTextureOverrides.js';
import { DEFAULT_TILE_CATALOG } from '../templates/configs/defaultTileCatalog.js';
import { buildWorldAuthoringRuntime } from '../core/world/biomeRuntime.js';
import { buildAtmoBankAuthoringRuntime } from '../core/renderer/atmosphere-banks/AtmoBankAuthoringRuntime.js';
import { buildParticleAuthoringRuntime } from '../core/renderer/particles/ParticleAuthoringRuntime.js';
import { requireInt, requireNumber, requireNumberArray } from '../shared/requireUtil.js';
import { createAdaptiveQualityConfig } from '../core/AdaptiveQuality.js';
import { normalizeBiomeLandscape } from '../core/world/terrain-generator/biomeLandscapeConfig.js';
import { normalizeFoothillsConfig } from '../core/world/terrain-generator/foothillsConfig.js';
import { normalizeCalderaConfig } from '../core/world/terrain-generator/calderaConfig.js';
import { normalizeInlandLandforms } from '../core/world/terrain-generator/inlandLandformConfig.js';
import { normalizeLandformDetails } from '../core/world/terrain-generator/landformDetailsConfig.js';
import { normalizeTectonicRelief } from '../core/world/terrain-generator/tectonicReliefConfig.js';

function cloneJSONValue(value) {
    if (Array.isArray(value)) {
        return value.map(cloneJSONValue);
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, nested] of Object.entries(value)) out[key] = cloneJSONValue(nested);
        return out;
    }
    return value;
}

function mergePlainConfig(target = {}, source = {}) {
    if (!source || typeof source !== 'object') return target;
    for (const [key, value] of Object.entries(source)) {
        if (Array.isArray(value)) {
            target[key] = value.map(cloneJSONValue);
        } else if (value && typeof value === 'object') {
            target[key] = mergePlainConfig(
                target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
                    ? target[key]
                    : {},
                value
            );
        } else {
            target[key] = value;
        }
    }
    return target;
}

export class WorldConfigLoader {
    /**
     * @param {string} worldDir  URL base for the world folder, e.g. './world'
     */
    constructor(worldDir = './world') {
        this.worldDir = worldDir.replace(/\/$/, '');
        /** @type {{terrain: object, planet: object, postprocessing: object}|null} */
        this.raw = null;
    }

    // ── Load ─────────────────────────────────────────────────────────────

    async load() {
        const [terrain, planet, postprocessing, engine, textures, biomes, assets, atmosphereBanks, particles, ecology] = await Promise.all([
            this._fetchJSON('terrain.json'),
            this._fetchJSON('planet.json'),
            this._fetchJSON('postprocessing.json'),
            this._fetchJSON('engine.json').catch(() => ({})),
            this._fetchJSON('textures.json').catch(() => ({ overrides: {} })),
            this._fetchJSON('biomes.json').catch(() => ({ biomes: [] })),
            this._fetchJSON('assets.json').catch(() => ({ profiles: [] })),
            this._fetchJSON('atmosphere_banks.json').catch(() => ({})),
            this._fetchJSON('particles.json').catch(() => ({})),
            // What grows where (core/world/ecology/ecologyRegistry.js).
            this._fetchJSON('ecology.json').catch(() => null),
        ]);

        if (!biomes.tileCatalog) {
            biomes.tileCatalog = cloneJSONValue(DEFAULT_TILE_CATALOG);
        }

        this.raw = { terrain, planet, postprocessing, engine, textures, biomes, assets, atmosphereBanks, particles };

        const engineConfig   = this._buildEngineConfig(terrain, planet, engine);
        if (ecology) engineConfig.ecology = { ...(engineConfig.ecology ?? {}), registry: ecology };
        const gameDataConfig = this._buildGameDataConfig(terrain, planet, textures, biomes, assets, atmosphereBanks, particles);

        const worldAuthoring = gameDataConfig?.planets?.[0]?.worldAuthoring ?? null;
        const summary = worldAuthoring?.summary ?? null;
        const shouldLogWorldAuthoring = !!summary && (
            summary.biomeCount > 0 ||
            summary.assetProfileCount > 0 ||
            summary.tileCatalogTileCount > 0 ||
            summary.unresolvedTileRefCount > 0 ||
            summary.outOfTextureRangeTileRefCount > 0 ||
            summary.unknownAssetBiomeRefCount > 0 ||
            summary.tileCatalogWarningCount > 0
        );
        if (shouldLogWorldAuthoring) {
            console.info(
                `[WorldConfigLoader] world authoring ready: ` +
                `${summary.biomeCount} biomes, ${summary.assetProfileCount} asset profiles, ` +
                `${summary.tileCatalogTileCount ?? 0} tile refs`
            );
            if (
                summary.unresolvedTileRefCount > 0 ||
                summary.outOfTextureRangeTileRefCount > 0 ||
                summary.unknownAssetBiomeRefCount > 0 ||
                summary.tileCatalogWarningCount > 0
            ) {
                console.warn(
                    `[WorldConfigLoader] authoring warnings: ` +
                    `${summary.unresolvedTileRefCount} unresolved tile refs, ` +
                    `${summary.outOfTextureRangeTileRefCount ?? 0} tile refs outside texture lookup range, ` +
                    `${summary.unknownAssetBiomeRefCount} unknown asset biome refs, ` +
                    `${summary.tileCatalogWarningCount ?? 0} tile catalog warnings`
                );
            }
        }
        const atmoSummary = gameDataConfig?.planets?.[0]?.atmoBankAuthoring?.summary ?? null;
        if (atmoSummary) {
            console.info(
                `[WorldConfigLoader] atmosphere banks ready: ` +
                `${atmoSummary.typeCount} types, ${atmoSummary.scatterRuleCount} scatter rules`
            );
            if ((atmoSummary.warningCount ?? 0) > 0) {
                console.warn(`[WorldConfigLoader] atmosphere bank warnings: ${atmoSummary.warningCount}`);
            }
        }
        const particleSummary = gameDataConfig?.particleAuthoring?.summary ?? null;
        if (particleSummary) {
            console.info(
                `[WorldConfigLoader] particles ready: ` +
                `${particleSummary.typeOverrideCount} type overrides, ` +
                `${particleSummary.emitterPresetOverrideCount} emitter preset overrides, ` +
                `${particleSummary.leafEmitterCount} leaf emitters ` +
                `(source=${particleSummary.leafSource ?? 'spawn_offsets'})`
            );
            if ((particleSummary.warningCount ?? 0) > 0) {
                console.warn(`[WorldConfigLoader] particle warnings: ${particleSummary.warningCount}`);
            }
        }

        return { engineConfig, gameDataConfig, postprocessing, raw: this.raw };
    }

    async _fetchJSON(filename) {
        const url = `${this.worldDir}/${filename}`;
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`WorldConfigLoader: failed to fetch ${url} (${resp.status})`);
        const text = await resp.text();
        // `_comment` keys are left intact; downstream builders ignore them.
        return JSON.parse(text);
    }

    // ── Build EngineConfig ────────────────────────────────────────────────

    _buildEngineConfig(terrain, planet, engine = {}) {
        const base = createEngineConfig();
        if (engine.rendering?.pixelRatio != null) {
            const pixelRatio = requireNumber(engine.rendering.pixelRatio, 'rendering.pixelRatio');
            if (pixelRatio <= 0) throw new Error('EngineConfig rendering.pixelRatio must be > 0');
            base.rendering.pixelRatio = pixelRatio;
        }
        if (engine.rendering?.maxFps != null) {
            base.rendering.maxFps = requireInt(engine.rendering.maxFps, 'rendering.maxFps', 0);
        }
        if (engine.rendering?.adaptive) {
            base.rendering.adaptive = createAdaptiveQualityConfig({ ...base.rendering.adaptive, ...engine.rendering.adaptive });
        }
        // Seed from terrain JSON
        if (terrain?.seed != null) base.seed = terrain.seed;
        // macroConfig
        if (engine?.macroConfig) Object.assign(base.macroConfig, engine.macroConfig);
        if (engine?.splatConfig) {
            base.splatConfig = mergePlainConfig(base.splatConfig ?? {}, engine.splatConfig);
        }
        // nightSky
        if (engine?.nightSky) Object.assign(base.nightSky ?? {}, engine.nightSky);
        // camera
        if (engine?.camera) {
            const cam = base.manualCamera ?? {};
            if (engine.camera.moveSpeed != null) cam.baseSpeed = engine.camera.moveSpeed;
            if (engine.camera.maxBoost  != null) cam.maxBoost  = engine.camera.maxBoost;
            base.manualCamera = cam;
            const cam2 = base.camera ?? {};
            if (engine.camera.fov  != null) cam2.fov  = engine.camera.fov;
            if (engine.camera.near != null) cam2.near = engine.camera.near;
            if (engine.camera.far  != null) cam2.far  = engine.camera.far;
            base.camera = cam2;
        }
        // lighting ambient
        if (engine?.lighting?.ambient) {
            const a = base.rendering?.lighting?.ambient ?? {};
            Object.assign(a, engine.lighting.ambient);
        }
        if (engine?.lighting?.sun) {
            const s = base.rendering?.lighting?.sun ?? {};
            Object.assign(s, engine.lighting.sun);
        }
        if (engine?.lighting?.fog) {
            const f = base.rendering?.lighting?.fog ?? {};
            Object.assign(f, engine.lighting.fog);
        }
        // terrainShader overrides
        if (engine?.terrainShader) {
            const ts = base.rendering?.terrainShader ?? {};
            Object.assign(ts, engine.terrainShader);
        }
        if (engine?.atmoBankParticles) {
            const atmo = base.rendering?.atmoBankParticles ?? {};
            if (engine.atmoBankParticles.offscreen) {
                atmo.offscreen = {
                    ...(atmo.offscreen ?? {}),
                    ...engine.atmoBankParticles.offscreen,
                };
            } else {
                Object.assign(atmo, engine.atmoBankParticles);
            }
            base.rendering.atmoBankParticles = atmo;
        }
        if (engine?.terrainAO) {
            const ao = base.terrainAO ?? {};
            Object.assign(ao, engine.terrainAO);
            base.terrainAO = ao;
        }
        if (Number.isFinite(engine?.terrainShader?.ambientScale) && !Number.isFinite(base.terrainAO?.sampleStrength)) {
            const ao = base.terrainAO ?? {};
            ao.sampleStrength = Math.max(0, Math.min(1, engine.terrainShader.ambientScale / 1.3));
            base.terrainAO = ao;
        }
        // gpuQuadtree overrides
        if (engine?.gpuQuadtree) {
            const q = base.gpuQuadtree ?? {};
            Object.assign(q, engine.gpuQuadtree);
            base.gpuQuadtree = q;
        }
        if (engine?.weather) {
            base.weather = mergePlainConfig(base.weather ?? {}, engine.weather);
        }
        if (engine?.features) {
            const features = base.features ?? {};
            Object.assign(features, engine.features);
            base.features = features;
        }
        if (engine?.ui?.initialLoad) {
            Object.assign(base.ui.initialLoad, engine.ui.initialLoad);
        }
        if (engine?.ui?.updateIntervalMs != null) {
            base.ui.updateIntervalMs = engine.ui.updateIntervalMs;
        }
        return base;
    }

    // ── Build GameDataConfig ──────────────────────────────────────────────

    _buildGameDataConfig(
        terrain,
        planet,
        textures,
        biomes = { biomes: [] },
        assets = { profiles: [] },
        atmosphereBanks = {},
        particles = {}
    ) {
        const base = createGameDataConfig();
        base.particleAuthoring = buildParticleAuthoringRuntime(particles ?? {});

        // The base factory returns a GameDataConfig whose planet list we patch.
        const activePlanet = base.planets[0];
        if (!activePlanet) return base;

        if (biomes && typeof biomes === 'object' && !biomes.tileCatalog) {
            biomes.tileCatalog = cloneJSONValue(DEFAULT_TILE_CATALOG);
        }

        const worldAuthoring = buildWorldAuthoringRuntime(
            biomes ?? { biomes: [] },
            assets ?? { profiles: [] },
            { tileCatalog: biomes?.tileCatalog ?? DEFAULT_TILE_CATALOG }
        );
        activePlanet.worldAuthoring = worldAuthoring;
        activePlanet.tileCatalog = worldAuthoring.tileCatalog;
        activePlanet.biomeDefinitions = worldAuthoring.biomes;
        activePlanet.assetProfiles = worldAuthoring.assetProfiles;
        activePlanet.atmoBankAuthoring = buildAtmoBankAuthoringRuntime(atmosphereBanks ?? {});

        // ── Terrain ──────────────────────────────────────────────────────
        const t = activePlanet.terrain;
        if (t && terrain) {
            if (terrain.noiseProfile)         Object.assign(t.noiseProfile,  terrain.noiseProfile);
            if (terrain.continents)           Object.assign(t.continents,   terrain.continents);
            if (terrain.tectonics)            Object.assign(t.tectonics,    terrain.tectonics);
            if (terrain.volcanism)            Object.assign(t.volcanism,    terrain.volcanism);
            if (terrain.erosion)              Object.assign(t.erosion,      terrain.erosion);
            if (terrain.impacts)              Object.assign(t.impacts,      terrain.impacts);
            if (terrain.water)                Object.assign(t.water,        terrain.water);
            if (terrain.climate)            Object.assign(t.climate, terrain.climate);
            if (terrain.biomeLandscape)    t.biomeLandscape = normalizeBiomeLandscape(terrain.biomeLandscape);
            if (terrain.surface)              Object.assign(t.surface,      terrain.surface);
            if (terrain.erosionFilter)        Object.assign(t.erosionFilter, terrain.erosionFilter);
            if (terrain.foothills != null) {
                if (typeof terrain.foothills !== 'object' || Array.isArray(terrain.foothills)) {
                    throw new Error('foothills must be an object');
                }
                t.foothills = normalizeFoothillsConfig({ ...t.foothills, ...terrain.foothills });
            }
            if (Object.hasOwn(terrain, 'landformDetails')) {
                t.landformDetails = normalizeLandformDetails(terrain.landformDetails);
            }
            if (Object.hasOwn(terrain, 'tectonicRelief')) {
                t.tectonicRelief = normalizeTectonicRelief(terrain.tectonicRelief);
            }
            if (terrain.calderas != null) {
                if (typeof terrain.calderas !== 'object' || Array.isArray(terrain.calderas)) throw new Error('calderas must be an object');
                t.calderas = normalizeCalderaConfig({ ...t.calderas, ...terrain.calderas });
            }
            if (terrain.inlandLandforms != null) {
                if (typeof terrain.inlandLandforms !== 'object' || Array.isArray(terrain.inlandLandforms)) {
                    throw new Error('inlandLandforms must be an object');
                }
                t.inlandLandforms = normalizeInlandLandforms({ ...t.inlandLandforms, ...terrain.inlandLandforms });
            }
            if (Object.hasOwn(terrain, 'fjords')) {
                if (typeof terrain.fjords !== 'boolean') throw new Error('fjords must be a boolean');
                t.fjords = terrain.fjords;
            }
            if (terrain.mountainRangeModel != null) {
                if (!['legacy', 'directional'].includes(terrain.mountainRangeModel)) {
                    throw new Error(`Unknown mountain range model: ${terrain.mountainRangeModel}`);
                }
                t.mountainRangeModel = terrain.mountainRangeModel;
            }
            if (terrain.features)             t.features = { ...(t.features ?? {}), ...terrain.features };
            if (terrain.regionalTerrain)      t.regionalTerrain = mergePlainConfig(t.regionalTerrain, terrain.regionalTerrain);
            if (terrain.waterGraph)           t.waterGraph = mergePlainConfig(t.waterGraph, terrain.waterGraph);
        }

        // ── Planet ───────────────────────────────────────────────────────
        if (planet) {
            if (planet.maxTerrainHeight != null)       activePlanet.maxTerrainHeight    = planet.maxTerrainHeight;
            if (planet.hasAtmosphere   != null)        activePlanet.hasAtmosphere       = planet.hasAtmosphere;
            if (planet.atmosphereHeightRatio != null)  activePlanet.atmosphereHeightRatio = planet.atmosphereHeightRatio;
            if (planet.atmosphereOptions)              Object.assign(activePlanet.atmosphereOptions ?? {}, planet.atmosphereOptions);
            if (planet.macroTileSpan   != null)        activePlanet.macroTileSpan       = planet.macroTileSpan;
            if (planet.macroMaxLOD     != null)        activePlanet.macroMaxLOD         = planet.macroMaxLOD;
            if (planet.altitudeZones)                  Object.assign(activePlanet.altitudeZones, planet.altitudeZones);
            if (planet.starSystem?.sunIntensity != null) {
                // Propagate sun intensity through the star system config
                base.starSystem.sunIntensity = planet.starSystem.sunIntensity;
            }
        }

        activePlanet.atlasConfig = buildWorldTextureConfig(
            textures,
            activePlanet.atlasConfig,
            { tileCatalog: worldAuthoring.tileCatalog }
        );

        // ── Time / spawn ─────────────────────────────────────────────────
        if (planet?.time) {
            Object.assign(base.time, planet.time);
        }
        if (planet?.spawn) {
            const { lakeCellDirection, cameraPosition, cameraTarget, ...spawn } = planet.spawn;
            Object.assign(base.spawn, spawn);
            if (cameraPosition != null || cameraTarget != null) {
                base.spawn.cameraPosition = requireNumberArray(cameraPosition, 'spawn.cameraPosition', 3);
                base.spawn.cameraTarget = requireNumberArray(cameraTarget, 'spawn.cameraTarget', 3);
                if (base.spawn.cameraPosition.length !== 3 || base.spawn.cameraTarget.length !== 3 ||
                    base.spawn.cameraPosition.every((value, i) => value === base.spawn.cameraTarget[i])) {
                    throw new Error('spawn camera position and target must be distinct 3D vectors');
                }
            }
            if (lakeCellDirection != null) {
                const direction = requireNumberArray(lakeCellDirection, 'spawn.lakeCellDirection', 3);
                const [x, y, z] = direction;
                const length = Math.hypot(x, y, z);
                if (direction.length !== 3 || !Number.isFinite(length) || length === 0) {
                    throw new Error('spawn.lakeCellDirection must be a nonzero 3D vector');
                }
                base.spawn.lakeCellDirection = direction.map(component => component / length);
            }
        }

        return base;
    }

    // ── Patch a running engine with real-time-safe values ────────────────

    /**
     * Apply real-time (no-regen) overrides to a running GameEngine instance.
     * Safe to call while the world is rendered.
     *
     * @param {object} gameEngine  Running GameEngine instance
     * @param {object} [postprocessing]  Postprocessing JSON (uses this.raw if omitted)
     * @param {object} [planet]          Planet JSON (uses this.raw if omitted)
     * @param {object} [engine]          Engine JSON (uses this.raw if omitted)
     */
    applyRealtime(gameEngine, postprocessing, planet, engine) {
        postprocessing = postprocessing ?? this.raw?.postprocessing;
        planet         = planet         ?? this.raw?.planet;
        engine         = engine         ?? this.raw?.engine;

        // ── Post-processing ──────────────────────────────────────────────
        const pp = gameEngine?.renderer?.postProcessing;
        if (pp && postprocessing) {
            if (postprocessing.enabled != null) {
                pp.enabled = !!postprocessing.enabled;
            }
            if (postprocessing.exposure != null) {
                pp.exposure = postprocessing.exposure;
            }
            if (postprocessing.bloom) {
                const b = postprocessing.bloom;
                if (b.enabled     != null) pp.bloomPass.enabled     = !!b.enabled;
                if (b.threshold   != null) pp.bloomPass.threshold   = b.threshold;
                if (b.knee        != null) pp.bloomPass.knee        = b.knee;
                if (b.intensity   != null) pp.bloomPass.intensity   = b.intensity;
                if (b.blendFactor != null) pp.bloomPass.blendFactor = b.blendFactor;
            }
            if (postprocessing.distortion && pp.distortionPass) {
                const d = postprocessing.distortion;
                if (d.enabled  != null) pp.distortionPass.enabled  = !!d.enabled;
                if (d.strength != null) pp.distortionPass.strength = d.strength;
            }
        }

        const renderer = gameEngine?.renderer;
        const uniformManager = renderer?.uniformManager;
        const lightingController = renderer?.lightingController;
        if (uniformManager && engine?.lighting) {
            if (engine.lighting.ambient) {
                uniformManager.applyAmbientConfig(engine.lighting.ambient);
            }
            if (engine.lighting.sun && lightingController) {
                lightingController.applyConfig(engine.lighting.sun);
            }
            if (engine.lighting.fog) {
                uniformManager.applyFogConfig(engine.lighting.fog);
            }
            if (lightingController) {
                uniformManager.updateFromLightingController(lightingController);
            }
        }

        // ── Atmosphere ───────────────────────────────────────────────────
        // TODO: expose atmosphere uniform updates when Frontend supports them
        // const atmo = gameEngine?.renderer?.atmospherePass;
        // if (atmo && planet?.atmosphereOptions) { ... }
    }

    // ── Export helpers ────────────────────────────────────────────────────

    /**
     * Download one of the three JSON config files via browser download.
     * @param {'terrain'|'planet'|'postprocessing'|'engine'} key
     * @param {object} [data]  Override data to export (defaults to this.raw[key])
     */
    exportJSON(key, data) {
        const content = data ?? this.raw?.[key];
        if (!content) { console.warn(`WorldConfigLoader.exportJSON: no data for '${key}'`); return; }
        const json = JSON.stringify(content, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url  = URL.createObjectURL(blob);
        const a    = Object.assign(document.createElement('a'), {
            href: url,
            download: `${key}.json`
        });
        a.click();
        URL.revokeObjectURL(url);
    }
}
