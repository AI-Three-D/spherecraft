# Refactoring Guide

This is the plan for paying down structural debt in Spherecraft. It covers everything except the engine/asset-pack split ([modularization.md](modularization.md)) and the Studio update ([studio-update.md](studio-update.md)).

Line references are for commit `9161fc0` and will drift; once modularization step M3 moves the files, the paths will change too. Find code by symbol name when they do.

## Overall order

1. **Phase 1: Preparation** (this document). Clean up the repository, fix the layer violations, and add the config and bootstrap structure that modularization builds on.
2. **Phase 2: Modularization** ([modularization.md](modularization.md), M1–M13).
3. **Phase 3: Studio update** ([studio-update.md](studio-update.md), U1–U12).
4. **Phase 4: Remaining improvements** (this document). Internal restructuring that doesn't block the split.

Studio is frozen until Phase 3. No step in this guide updates it, and it may stop working.

## How to use this guide

- Work through the catalog from top to bottom. Later steps assume the earlier ones are done.
- Each step has an ID by category:
  - `B`: fix bugs
  - `L`: remove legacy code
  - `C`: untangle cycles and layer violations
  - `S`: improve separation of concerns
  - `D`: decision
  - `V`: verify
- When you finish a step, set its status to `Done` and add the PR. Status values: `Todo`, `In progress`, `Done`, `Blocked`.
- **Every step must pass:**
  - `npm test`
  - `npm run lint`
  - `npm run typecheck` (run `npm run types:build` and commit the output if a checked public class changed)
  - a visual check of `planet/index.html` served by `python3 server.py`
  - Studio is exempt from these checks while it is frozen.
- Deletion steps must also show that nothing references the removed symbols: search the whole repo, including `planet/index.html` and `tools/`, and check the browser console.

## Catalog

| # | ID | Step | Effort | Status | PR |
|---|----|------|--------|--------|----|
| **Phase 1: Preparation** | | | | | |
| 1 | B1 | Remove the dead surface-tuning controls | S | Done | |
| 2 | B2 | Fix the missing `docs/renderer-modules.md` reference in AGENTS.md | S | Done | |
| 3 | L1 | Delete `terrain/legacy/` chunk loaders and `masterChunkLoader` getters | S | Done | |
| 4 | L2 | Delete unused `aerialTest` from Frontend | S | Done | |
| 5 | L3 | Delete the broken terrain-generator atlas path and `baseWorldGenerator.js` | S | Done | |
| 6 | L4 | Remove the disabled TileCache bridge | S | Done | |
| 7 | C1 | Break the near/field water surface WGSL cycle | S | Done | |
| 8 | C2 | Break the atmosphere LUT base/subclass cycle | S | Done | |
| 9 | C3 | Break the postprocessing `HDR_FORMAT` cycle | S | Done | |
| 10 | C4 | Stop core tests depending on `planet/` | S | Done | |
| 11 | L5 | Retire `AssetStreamer` | M–L | Blocked | Forest/grass must be on by default |
| 12 | C5 | Move GPU format helpers to a neutral `core/gpu/` layer | S–M | Done | |
| 13 | C6 | Move `buildSegmentArray` to `world/quadtree/lodSegments.js` | S | Done | |
| 14 | C7 | Move the whitewater buffer contract into `world/water` | S | Done | |
| 15 | C8 | Break the `quadtree` ↔ `terrain-generator` dependency | S | Done | |
| 16 | C9 | Move `PlanetTerrainModule` and world-system construction to a composition layer | M | Done | |
| 17 | C10 | Extract a shared `core/renderer/ground/` layer | M | Done | |
| 18 | C11 | Split hydrology primitives from orchestration | M | Done | |
| 19 | S1 | Move the inline code in `planet/index.html` into modules | M | Done | |
| 20 | S2 | Per-domain config sections; merge all layers, then validate once | M | Todo | |
| 21 | S3 | Extract a world bootstrap factory from `GameEngine.start()` | M | Todo | |
| 22 | C12 | Add ESLint import-boundary rules | S | Todo | |
| 23 | D1 | **Decision:** where do clustered lights and shadow cascades live for terrain? | — | Todo | |
| 24 | V1 | Phase 1 verification sweep, including features that are off by default | M | Todo | |
| **Phase 2: Modularization** | | | | | |
| 25 | — | Carry out [modularization.md](modularization.md), M1–M13 | XL | Todo | |
| **Phase 3: Studio update** | | | | | |
| 26 | — | Carry out [studio-update.md](studio-update.md), U1–U12 | L | Todo | |
| **Phase 4: Remaining improvements** | | | | | |
| 27 | S4 | Put a `TileResidency` facade over `tileStreamer._tileInfo` | S–M | Todo | |
| 28 | S5 | Turn quadtree diagnostics into collaborators instead of prototype patches | M | Todo | |
| 29 | S6 | Break up `GameEngine` | M–L | Todo | |
| 30 | S7 | Introduce `TerrainFrameState` | M | Todo | |
| 31 | L6 | Fence off or delete the legacy terrain material and atlas fragment path | L | Todo | Needs S7, D1 |
| 32 | S8 | Turn the terrain-generator mixins into real objects | M | Todo | |
| 33 | S9 | Split `tileGenerator._generateTileInternal` | M | Todo | |
| 34 | S10 | Move skinned-mesh WGSL out; share clustered-light structs and fallback resources | S–M | Todo | |
| 35 | S11 | Split `GameUI` into panels | M | Todo | |
| 36 | S12 | Move `QuadtreeGPU` debug readers and buffer creation into helpers | S–M | Todo | |
| 37 | S13 | Split `TileStreamer` | L | Todo | Needs S4, S5 |
| 38 | S14 | Add background, composite and update phases to the `RenderModule` contract | M | Todo | |
| 39 | S15 | Migrate `Frontend.render` phases to `RenderModule`s | L | Todo | Needs S14 |
| 40 | S16 | *(if L6 keeps the material path)* Generate the uniform struct and packer from one table | M | Todo | Needs L6 |

**Why this split.** Phase 1 holds the cleanup that removes code modularization would otherwise have to migrate (L1–L5), the layer fixes that the package boundaries depend on (C1–C12), and the config and bootstrap structure that becomes `createEngine()` and the `world` asset (S1–S3). D1 is decided in Phase 1 so modularization knows which terrain path is production. Phase 4 items are internal to the engine and don't change what packs see.

---

## 1. Fixing bugs

### B1: Surface-tuning controls do nothing
`planet/ui/GameUI.js:513-580` builds surface-tuning controls whose handler (`:535-542`) calls `engine.applySurfaceParams`. That method is defined nowhere, so the controls silently do nothing.

**Fix:** Delete the controls.

### B2: AGENTS.md points to a missing doc
`AGENTS.md` says "Start with `docs/renderer-modules.md`", but that file does not exist.

**Fix:** Add a short stub describing the current state (only terrain uses `RenderModule`). Modularization step M12 writes the full doc.

---

## 2. Removing legacy code

### L1: Terrain chunk-loader leftovers
`core/renderer/terrain/legacy/chunkLoadQueue.js` and `masterChunkLoader.js` are imported nowhere. The getters at `core/renderer/frontend/frontend.js:166-170` read `this.masterChunkLoader`, which is never assigned.

**Fix:** Delete the directory, the getters and their callers.

### L2: `aerialTest` in Frontend
`frontend.js:413-420` dynamically imports `tools/aerialPerspectiveTest.js` and initializes `this.aerialTest` on every startup. Nothing reads it.

**Fix:** Delete the block. Keep the tool file only if something under `tools/` still uses it.

### L3: Terrain-generator atlas path
These methods are referenced only by each other and by `core/world/baseWorldGenerator.js`, which nothing imports:
- `generateAtlasTextures`, `generateLODAtlasTextures` (`webgpuTerrainGeneratorAtlas.js:103`)
- `runTerrainPassAtlas`, `runLODTerrainPass`, `runSplatPassAtlas`, `runLODSplatPass`
- `extractChunkDataFromAtlas`, `_runBatchedLODTerrainPasses` (`webgpuTerrainGeneratorBatching.js:10`)

The path calls `getOrCreateAtlasTexture`, which is defined nowhere, so it would throw if run.

**Fix:** Delete `baseWorldGenerator.js`, the methods above, and any helpers and pipelines that become unused. That is about 1,100 lines.

### L4: TileCache bridge
`enableTileCacheBridge` is hard-coded to `false` (`GPUQuadtreeTerrain.js:267`), so `tileCache.js` only receives `clear()` and `tick()`. The bridge is also broken: it stores a size-0 wrapper (`tileStreamer.js:2504-2509`) and never releases entries on eviction.

**Fix:** Delete `tileCache.js` and the bridge code.

### L5: Retire `AssetStreamer`
The new `ForestPass`, `ForestCanopyLayer`, `GrassPass` and `GroundProps` systems replace the streamer.

**Blocked until:** those systems are enabled by default. Until then:
- `core/renderer/streamer` is frozen: bug fixes only, and no new dependencies on it.
- Modularization does not migrate any of its content.

**Steps:**
1. **Check coverage.** List every asset and prop type the streamer places. Confirm each one is covered by forest/grass or `GroundProps` (`grass/propMeshes.js`), or is intentionally dropped. Port any missing types first.
2. **Delete** `core/renderer/streamer/` entirely, plus:
   - `tools/MidNearDebugPanel.js`, `tools/LeafLODTestSuite.js`, and the prop and leaf texture managers
   - the prop-atlas startup in `gameEngine.js:644-700`
   - the streamer wiring in Frontend (`frontend.js:1182-1186`, `:1248-1258`)
   - the feature flags `streamedAssets`, `treesMid`, `treesFar` and related config
   - `?propReview` handling in `planet/index.html`
   - streamer-only debug UI in `GameUI`
   - `templates/streamer/**`, unless forest/grass reuse its geometry builders (in that case, move `AssetGeometryBuilder` to `shared/geometry`)
3. **Update AGENTS.md:** the "Assets, Meshes & Streaming" section and the `renderer/streamer` bullet.

### L6: Legacy terrain material and atlas fragment path
**Needs** S7 and D1.

Production terrain is drawn by `TerrainPass` + `terrainPass.wgsl.js`. The material chain (`TerrainMaterialBuilder`, `terrainChunkFragmentShaderBuilder` at 4,979 lines, and `terrainBindings`) now only serves:
- the fallback when the pass is unsupported or fails
- debug modes (110 `debugMode == N` branches)
- clustered point lights and shadow cascades

**Fix:**
1. Move `aerialFadeRange` (`terrainChunkFragmentShaderBuilder.js:500`, imported by `NearWaterRenderer.js:32`) to `terrain/terrainShaderConfig.js`.
2. Move the chain into `core/renderer/terrain/diagnostic/` and load it lazily, or delete it if D1 ports lights and shadows into the pass.
3. Prune unused debug modes (check `gameEngine._resolveTerrainDebugModes` and the GameUI list).
4. Delete the splat A/B reference samplers (modes 84–89) and the dead `productionDraw` / `enableGround` branches.

---

## 3. Untangling cycles and layer violations

**Target layering**, where arrows point at what a layer may import:

```
planet/ (app)  ──►  composition  ──►  core/renderer/*  ──►  core/gpu, shared
                          │                │ (reads WGSL/data contracts)
                          └──────────────► core/world/*   ──►  core/gpu, shared
tools/  ──►  anything            core/*  ──✗──►  planet/, tools/
```

`core/world` must never import `core/renderer/**`. Renderer → world imports of WGSL buffer layouts are allowed: they are the contract for data that world produces. Modularization step M3 turns these boundaries into package boundaries.

### C1: Water surface WGSL cycle
`fieldWaterSurface.wgsl.js:14` imports `commonWgsl`/`shadeWgsl` from `nearWaterSurface.wgsl.js`, which imports `fieldWaterLookupWgsl` back (`:24`).

**Fix:** Move all three to `core/renderer/water/waterSurfaceCommon.wgsl.js`.

### C2: Atmosphere LUT cycle
The base class `atmosphericScatteringLUT.js:198` dynamically imports its only subclass, `webGPUAtmosphericScatteringLUT.js`.

**Fix:** Move the `create` factory to `atmosphere/index.js`, or merge the two classes.

### C3: Postprocessing cycle
`BloomPass.js:9` and `DistortionPass.js:11` import `HDR_FORMAT` from `PostProcessingPipeline.js`, which imports both passes.

**Fix:** Move the constant to `postprocessing/formats.js`.

### C4: Core tests depend on `planet/`
- `core/renderer/sky/MoonRenderer.test.js:34` imports `planet/runtimeConfigs.js`.
- `terrainPass.test.js:53`, `terrainCompute.wgsl.test.js:21` and `ecologyField.test.js:16` read `planet/world/*.json`.

**Fix:** Move the config assertion into a `planet/` test. Give the others small fixtures; modularization step M11 replaces the fixtures with the engine default pack.

### C5: World imports `renderer/resources/texture.js`
These world files import it: `BiomeQuery.js:19`, `tileStreamer.js:81-95`, `tileGenerator.js:25`, `webgpuTerrainGeneratorPipelines.js:1` and `tileTransitionTableBuilder.js:17`.

**Fix:** Move the format helpers (`gpuFormatBytesPerTexel`, `gpuFormatIsFilterable`, `gpuFormatToWrapperFormat`, `gpuFormatSampleType`), `Texture` and `TextureFilter` to `core/gpu/`.

### C6: Quadtree imports the terrain geometry builder
`GPUQuadtreeTerrain.js:15,137` uses `TerrainGeometryBuilder` only for `buildSegmentArray`.

**Fix:** Move that function to `core/world/quadtree/lodSegments.js`; the renderer imports it from there.

### C7: Whitewater sim imports renderer layouts
`world/water/WhitewaterSim.js:31-32` and `whitewaterSim.wgsl.js:25` import buffer layouts from `renderer/water/whitewaterLook.wgsl.js` and `whitewaterProps.wgsl.js`. The sim owns those buffers.

**Fix:** Move `WHITE_UNIFORM_FLOATS`, `WHITE_FLAG_*`, `WHITE_UNIFORMS_WGSL` and `WHITE_SPRAY_WGSL/BYTES/PARTICLES` to `world/water/whitewaterContract.wgsl.js`.

### C8: `quadtree` ↔ `terrain-generator`
`quadtree/{GPUQuadtreeTerrain,tileGenerator,tileStreamer}.js` import `terrain-generator/biomeLandscapeConfig.js`, and `terrain-generator/regionalTerrain.js` imports `quadtree/tileAddress.js`.

**Fix:** Move `usesBiomeLandscape` and the tile-address math into `core/world/common/`.

### C9: `PlanetTerrainModule` is composition, not world
- `core/world/PlanetTerrainModule.js` imports `TerrainModule`, `QuadtreeTerrainRenderer` and `NearWaterRenderer`, and builds the ocean and lakes.
- `QuadtreeTerrainRenderer._createPass` (`:99-237`) constructs the world systems `EcologyField` and `ObstacleCells` (`:123,138`).

**Fix:**
1. Move `PlanetTerrainModule` to `core/composition/`.
2. Have it construct `EcologyField` and `ObstacleCells` and inject them into the terrain renderer.
3. Split the rest of `_createPass` into `_createVegetation()`, `_createTerrainPass()` and `_createGrass()`, with one try/fallback helper.

### C10: grass ↔ terrain and forest ↔ terrain
Grass and forest import terrain internals:
- `grassWgsl.js:21` imports `GRASS_CANOPY`, `GROUND_LIGHT_WGSL` and `lattices` from `terrainPass.wgsl.js`.
- `grassWgsl.js`, `floorPlants.js` and `forestPlace.wgsl.js` import `groundMaterials`, `floorLayers`, `terrainLight.wgsl` and `TerrainAir`.
- Terrain imports grass and forest to compose them.

**Fix:**
1. Create `core/renderer/ground/` with those shared pieces plus `floorPlants`.
2. Terrain, grass and forest all depend on `ground/`. Only the composition layer composes them.
3. Also remove the runtime import `grass/grassWgsl.js:23` → `templates/terrain-shaders/biomeLandscape.wgsl.js`.

This separates ground machinery from ground content, which is what modularization step M6 extracts.

### C11: hydrology ↔ terrain-generator ↔ water
`world/hydrology` mixes primitives used by the generator (`waterGraph`, `lakeRefine`, `riverRefine`, `waterCache`) with orchestration that consumes the generator (`lakeCellRivers.js`, `WaterService.js`).

**Fix:** Split into `world/hydrology/core/` (the primitives, `water/riverShapeNoise`, `water/riverSection` and `lakeCellShape`) and `world/hydrology/` (`lakeCellRivers`, `WaterService`, `HydrologyGrid`).

### C12: Lock in the boundaries
Add `no-restricted-imports` overrides to `eslint.config.mjs`:
- `core/**` must not import `planet/**`, `tools/**` or `*_lab/**`.
- `core/world/**` must not import `core/renderer/**`.
- `core/renderer/{Renderer,backend,contracts}*` must not import `core/world/**`, `core/planet/**` or `core/celestial/**`.

Add a CI check for runtime import cycles, for example with `madge --circular`.

---

## 4. Improving separation of concerns

### S1: Move the inline code in `planet/index.html` into modules

| Lines | Content | Target |
|---|---|---|
| 604–3887 | `installQuadtreeDiagnostics` / `window.qtDiag` | `core/diagnostics/qtDiag/*.js` (engine-side), loaded lazily |
| 3888–4064 | Lake, water, time and regional diagnostics; `runFastFlightTestMatrix` | `core/diagnostics/` |
| 4130–~4380 | URL-param → config overrides | `planet/urlOverrides.js`, a pure `applyUrlOverrides(params, raw)` with tests; feeds S2 |
| 4409–4550 | Game loop, FPS counter, loading screen, scripted camera moves | `GameLoopDriver` in `planet/`; the camera scripts go to diagnostics |
| 4551–4980 | Review toggles plus a global keydown handler | `planet/ui/ReviewTogglesPanel.js`; keys go through `GameInputManager` |

What remains in `index.html` is about 100 lines of bootstrap.

### S2: Per-domain config sections, merged then validated once
**Problems:**
- The `EngineConfig` constructor is 707 lines with 288 `require*` calls and 244 `??` defaults.
- It drops any key it doesn't copy explicitly.
- `createEngineConfig` (`planet/runtimeConfigs.js:77`, 595 lines) repeats the same default values.
- Three later layers mutate the validated object without checks: `WorldConfigLoader.js:172-260`, the URL overrides, and `applyDetailLevel` / `applyTerrainFixToConfig`.

**Fix:**
1. Write one module per domain (`core/config/rendering/terrainShader.js`, `lighting.js`, `lod.js`, `quadtree.js`, `clouds.js`, …), each exporting `DEFAULTS`, a schema and `normalize(raw)`. `createForestConfig` and its siblings (`EngineConfig.js:853-912`) already follow this pattern.
2. Defaults live only in the section module. `runtimeConfigs.js` keeps only the values that differ from them.
3. Merge the raw layers first (runtime → world JSON → URL → detail level), then validate once. Nothing mutates the config after validation.
4. Unknown keys are an error.
5. Apply the same pattern to `templates/configs/terrainGenerationConfig.js`.

These sections become the `world` asset kind in modularization step M5.

### S3: World bootstrap factory
`GameEngine.start()` (`planet/gameEngine.js:534-736`) builds the world services inline: `PlanetConfig` → `AltitudeZoneManager` → `SphericalChunkMapper` → `Frontend` → `TextureAtlasManager` → `WebGPUTerrainGenerator` → `EnvironmentState`.

**Fix:**
1. Add `createWorldRuntime(engineConfig, canvas)`, which returns these services.
2. Pass the texture managers to `Frontend.initialize` instead of assigning them to renderer fields afterwards.

Modularization step M4 wraps this into `createEngine()`. `StudioWorldEngine` duplicates the same sequence; it is left alone and replaced in Studio update step U2.

### S4: Residency facade over `tileStreamer._tileInfo`
Files outside `tileStreamer.js` read its private `_tileInfo`:
- `TerrainLightMap.js:185`
- `CloudLandMap.js:225`
- `AtmoBankScatterPass.js:342`
- `EcologyField.js:166-238` (which also reads `_layerToKey` and `_preferCompleteMaterialLayers`)
- `GPUQuadtreeTerrain.js` and the quadtree diagnostics

**Fix:**
1. Add a `TileResidency` API: `has(key)`, `get(key)`, `entries()`, `layerOf(key)`, `keyOfLayer(layer)` and `onCommit` / `onEvict` events.
2. Switch every external reader to it.
3. Fix `getLoadedTiles` (`:3451`) to stop re-parsing string keys.

### S5: Quadtree diagnostics as collaborators, not prototype patches
`GPUQuadtreeTerrain.js:1031` unconditionally installs ~2,500 lines from `gpuQuadtreeTerrain{Runtime,Seam}Diagnostics.js` onto `QuadtreeTileManager.prototype`. Production logic depends on them:
- `update()` (`:878`) calls `_maybeReadbackVisibleTiles()`, which is defined in the diagnostics file (`:1013`). It drives residency and LRU through `markTilesVisible`, and it ignores its own errors.
- `getPerfHudSnapshot()` is filled by `_maybeLogLightweightDiagnostics`, which also calls the destructive `consumePressureWindow()`.

**Fix:**
1. Extract `VisibleTileReadback` (owned by the manager, errors logged rather than ignored).
2. Extract `StreamingTelemetry` (the HUD snapshot and pressure windows).
3. Turn the rest into `QuadtreeDiagnostics(manager)`, created only when diagnostics are enabled and using public accessors only.

### S6: Break up `GameEngine`
`planet/gameEngine.js` is 2,073 lines with 71 imports. Extract:

| Class | Source |
|---|---|
| `WorldPrecompute` | `:826-937`: hydrology, erosion seed verification, spawn and prewarm. Returns a result instead of mutating `planetConfig.terrainGeneration` |
| `WaterController` | `:1541-1784` |
| `DebugTools` | `:1371-1540`: teleports, daylight hold, lake probe, spawns |

Also:
- Route the debug keybindings (`:774-811`) through `GameInputManager`.
- Remove duplicated startup code (`:818-822` vs `:939-942`).
- Share `advanceClock()` / `updateCamera()` between the initial-load and main branches of `update()`.
- Replace the more than 40 reaches into Frontend internals with a narrow engine facade.

### S7: `TerrainFrameState`
`TerrainPass` gets its uniforms from the legacy material: `QuadtreeTerrainRenderer._passDraws` (`:223`) applies `mat0`'s uniforms and passes `mat.uniforms` to the pass.

**Fix:**
1. Extract a `TerrainFrameState`, owned by `QuadtreeTerrainRenderer`. It holds the camera, sun and ambient light, the transmittance LUT, aerial perspective, wetness, tier fade and debug mode.
2. Pass it to `TerrainPass` directly. The material path only adapts it.
3. Extend `terrainPass.test.js`.

### S8: Turn the terrain-generator mixins into objects
`webgpuTerrainGenerator{Atlas,Batching,Pipelines}.js` install methods onto one prototype and share `this` state. Batching makes about 25 cross-calls into the other two.

**Fix:**
1. Split into `TerrainPipelineCache(device, shaderOptions)`, `TerrainUniformWriter(config)` and `TilePassEncoder(device, pipelines, uniforms)`. The generator keeps the config and a facade.
2. Split `_runPaddedQuadtreeSplatPass` (`Batching.js:427`, 483 lines) into one method per encoded pass. Move its probe and prime passes into `SplatProbeDiagnostics`.

### S9: Split `tileGenerator._generateTileInternal`
`tileGenerator.js:374-874` (complexity 210) mixes four jobs: planning (`:383-523`), building passes (`:524-684`), submitting and fencing (`:685-776`), and wrapping outputs (`:777-831`).

**Fix:**
1. A pure, unit-testable `planTileGeneration(addr, requiredTypes, formats, flags)`.
2. Then `buildPasses(plan)`, `submit(plan, passes)` and a table-driven `wrapOutputs(plan)`.
3. Replace private access in both directions with `gpuFencesInFlight`, `releaseSplatBase(key)` and `regionalTerrainRevision`.

### S10: Skinned-mesh WGSL and shared fallback resources
`SkinnedMeshRenderer._buildPipeline` (`:1045`, 624 lines) is mostly inline WGSL.

**Fix:**
1. Move the shaders to `mesh/shaders/skinnedMesh.wgsl.js` and `skinnedShadow.wgsl.js`.
2. Import `ClLight` / `ClCluster` / `ClParams` from `core/lighting/shaders/clusteredLighting.wgsl.js` instead of copying them.
3. Merge the dummy-resource helpers repeated in `SkinnedMeshRenderer.js:997-1044`, `webgpuBackend.js` and `terrainBindings.js` into one backend fallback-resources module.

### S11: Split `GameUI`
`planet/ui/GameUI.js` (1,232 lines) becomes four panels:
- `HudView` (`:638-1003`)
- `SettingsPanel` (`:144-330`)
- `DebugPanel` (`:375-637`, plus the review toggles from S1)
- `PostFxPanel` (`:24-66`, `:1024-1206`)

### S12: `QuadtreeGPU` helpers
**Fix:**
1. Move about 84 debug and readback references (`debugReadMetaBuffer`, `debugReadTraversalParams`, `debugReadTraversalDebugCounters`, …) into `QuadtreeGPUDebugReader(quadtreeGPU)`.
2. Split `_createBuffers` (`:1233`, 252 lines) by concern: traversal, instances, loaded table, indirect args.

### S13: Split `TileStreamer`
**Needs** S4 and S5.

`tileStreamer.js` is 4,046 lines with about 90 fields. Target collaborators, each owning its fields:

| Class | Responsibility | Key members today |
|---|---|---|
| `TileStorage` | Array pool, hash table, copies, deferred destruction | `TileArrayPool` (`:237`), `TileHashTable` (`:607`), `_flushArrayPoolCopies`, `_uploadDirtyHashSlots` |
| `TileResidency` | Committed tiles, LRU, eviction, visibility (from S4) | `_commitTile` (`:2404`), `_evictTile`, `markTilesVisible` (`:2848`) |
| `GenerationScheduler` | Admission, refinement and regeneration queues; budgets | `tickGeneration` (`:1568`), `_queueTile` (`:2071`), `_queueRefinement` (`:2574`), `_queueRegeneration` |
| `FeedbackReader` | GPU feedback readback → missing addresses | `begin/resolveFeedbackReadback` (`:1808-1918`) |
| `StreamingStats` | Event sink for counters and windows | `consumePressureWindow` (`:3294`), `_record*Stats` |
| `TileStreamerDebug` | Debug readback | `:3523-3995` |

- Replace the AO and scatter commit queues and the `tileGenerator._discardSplatBase` call (`:2275`) with `onCommit` / `onEvict` subscribers.
- `TileStreamer` remains as a coordinator of about 300 lines.

### S14: Extend the `RenderModule` contract
**Fix:**
1. Add a pre-scene background phase, a post-scene composite phase over the HDR target, and an `update(frame)` hook to `contracts.d.ts` and `Renderer.js`.
2. Add a renderer-owned way to run compute in the middle of a frame. This replaces `endRenderPassForCompute` / `resumeRenderPass` and direct access to `backend._renderPassEncoder` / `_commandEncoder` (`frontend.js:902-933,1248-1276`).

### S15: Migrate `Frontend` to `RenderModule`s
**Needs** S14.

Only terrain is registered with the core renderer (`frontend.js:190`). Migrate the hand-sequenced phases of `render()` (`:726-985`) and `renderTerrain()` (`:1231-1278`), roughly from easiest to hardest:
1. `MeshModule` (skinned and generic)
2. `ParticlesModule`
3. `SkyModule` (star, sky and moon, `:812-850`)
4. `CirrusModule`
5. `ShadowModule`
6. `AtmoBankModule`
7. Volumetric clouds and postprocessing, using the S14 phases

**Also:** move the weather update and fog boost (`:777-797`) into `update(frame)`, and put the 60-frame diagnostics log behind a flag.

### S16: One field table for terrain uniforms *(if L6 keeps the material path)*
`packFragmentUniforms` (`terrainBindings.js:499`) writes `f32` / `i32` offsets by hand to mirror the WGSL `FragUniforms` struct.

**Fix:** Generate both the struct and the packer from one field table. `createTerrainBindGroups` (`:183`) takes its binding slots from the same table.

---

## 4b. Verifying Phase 1

### V1: Phase 1 verification sweep
**Why.** The per-step checks cover less than they appear to:
- The visual check is one camera at the spawn point, with the default configuration and random weather. It does not show water up close, night lighting, other altitudes, or any feature that is off by default: `shadows`, `clusteredLighting`, `treesNear` / `treesMid` / `treesFar`, `streamedAssets`, `particles`, `actors`, `lowClouds` / `midClouds`, `cloudParticles`, `fogParticles` and `rendering.forest`.
- Unit tests mostly validate WGSL and pure functions, not the running renderer.
- Steps C1–C8 moved code that only runs behind those flags. As an interim check, every runtime module changed since the start of Phase 1 is imported in the browser after each step. That proves the modules resolve and evaluate, not that the features still work.

**Do this after S1–S3 and C12**, so it can use `planet/urlOverrides.js` and the config sections, and before modularization.

**Steps:**
1. **Harness.** Add URL (or config) overrides for: each feature flag, `rendering.forest.enabled`, a fixed weather preset, a fixed time of day, and a camera position (lat/lon/altitude or a named viewpoint). Add a script under `tools/` that drives `planet/index.html` through a list of cases in headless Chrome and records console errors, `pageerror`s, WebGPU validation errors, screenshots and the FPS/HUD counters.
2. **Reference run.** Run the same cases on the commit before Phase 1 (`12f9ce9`). Features that were already broken there are recorded as such, not blamed on Phase 1. Cases the old commit cannot express (no overrides yet) use the closest equivalent config edit.
3. **Cases**, each on the reference commit and on the Phase 1 head:
   - default config at `detail=low`, `medium` and `high`;
   - each off-by-default feature switched on alone, and all of them together;
   - fixed weather (clear, overcast, rain) at noon, sunset and night;
   - viewpoints: spawn, lake shore, river with whitewater, coast and ocean, mountains, low orbit; this covers the water layers from C1 and C7;
   - every terrain debug mode listed in GameUI and `gameEngine._resolveTerrainDebugModes` (L6 prunes these later; record what each shows now).
4. **Compare.** No new console or WebGPU errors in any case. Screenshots compared pairwise per case with a fixed seed and time; differences are explained or fixed. Large differences are expected only where a step changed behaviour on purpose.
5. **Tests.** Run the full suite at least 10 times with the JSON reporter. Record each test's duration and any failure messages. List every test that fails at least once or runs above 70 % of its timeout, with its cause, rather than rerunning it until it passes.
6. **Report.** Record results and any new findings in section 6; fix regressions caused by Phase 1 before Phase 2 starts.

D1 changes terrain lighting. If it ports clustered lights and shadows into `TerrainPass`, run the shadow, light and night cases for that step too, not just in V1.

## 5. Decisions

### D1: Terrain lights and shadows
Clustered point lights and shadow cascades exist only in the legacy material path. With lights on, `TerrainPass.ready()` returns false and terrain falls back to that path.

Choose between:
- porting lights and shadows into `TerrainPass`, which lets L6 delete the legacy path, or
- accepting the fallback, in which case L6 only fences the path off.

Decide this in Phase 1, so modularization treats only the production terrain path as engine API.

---

## 6. Follow-up findings

Findings made while working through the catalog. They are not scheduled yet; each lists the step that found it.

| ID | Finding | Effort | Status | Found in |
|----|---------|--------|--------|----------|
| F1 | Delete the unused `core/atmosphere/AtmosphericScatteringLUT.js` | S | Todo | C2 |
| F2 | Remove the unread `textureCache` argument from `WebGPUTerrainGenerator` | S | Todo | L3 |
| F3 | Compile the terrain shader with the game's own `terrain.json` in a `planet/` test | S | Todo | C4 |
| F4 | Fix the failing baseline: `tools/perf` lint errors and the `fieldGroupsPrototype` timeout | S | Todo | B1 |
| F5 | Share the spray `Particle` struct between the sim and the spray draw | S | Todo | C7 |
| F6 | Move `Frontend` out of `core/renderer` into the composition layer | M | Todo | C9 |
| F7 | Stop the terrain shader importing grass and forest WGSL | M | Todo | C10 |
| F8 | Fix stale `tools/perf` imports and the core test that imports `tools/perf` | S | Todo | C11 |
| F9 | Give lakes stable ids instead of arrival-order slots | S–M | Todo | C11 |
| F10 | Split `installQuadtreeDiagnostics` into modules by concern | M | Todo | S1 |

### F1: Dead copy of the atmosphere LUT base class
`core/atmosphere/AtmosphericScatteringLUT.js` is an older copy of `core/renderer/atmosphere/atmosphericScatteringLUT.js`. Nothing imports it.

**Fix:** Delete it.

### F2: Unread `textureCache` in the terrain generator
After L3, `WebGPUTerrainGenerator` still requires and stores its `textureCache` constructor argument, but nothing reads it.

**Fix:** Drop the argument and update `GameEngine.start()`. `StudioWorldEngine` passes it too; leave it until Studio update step U2, or remove it there in the same change.

### F3: No shader check of the game's terrain settings
C4 moved core shader tests onto a fixture with every landform on. `planet/worldData.test.js` only checks that `TerrainGenerationConfig` accepts the game's `terrain.json`, so a combination of game settings that fails to compile would no longer be caught by `npm test`.

**Fix:** Add a `planet/` test that compiles `createAdvancedTerrainComputeShader` with the game's settings. It needs the terrain shader bundle, which today is assembled inside `gameEngine.js` (`TERRAIN_SHADER_BUNDLE`) and copied in `terrainCompute.wgsl.test.js`; move it to a module both can import.

### F4: The baseline does not pass the checks
At the start of Phase 1, before any change:
- `npm run lint` reports 232 errors: 231 `no-undef` in `tools/perf/**` (Node globals such as `process` and `__dirname`, which `eslint.config.mjs` only enables for `tools/types`) and one in `core/world/terrain-generator/terrainFeatureToggles.test.js` (`__dirname`).
- `npm test` fails `tools/perf/riverBanks/fieldGroupsPrototype.test.js`, which exceeds vitest's 5 s timeout.
- `core/renderer/forest/forest.test.js` ("builds repeatable archetypes…") failed twice in full-suite runs, during C8 and S1. Neither failure message was captured, so the cause is not known. In 22 instrumented full-suite runs since, it passed every time, taking 4.1–4.9 s against the 5 s limit (about 3.2 s alone). None of the files changed in C5–C8 are in its import graph. A timeout is plausible but not confirmed, and nondeterminism has not been ruled out. The per-step checks now record the failure message of any failing test.

Every step so far has been held to "no new failures" against this baseline.

**Fix:** Give `tools/perf/**` and test files Node globals in `eslint.config.mjs` (or use `import.meta.url` in the test), and give the prototype test an explicit timeout or move it out of the default run. For the forest test, first find the cause: rerun it in a loop under full-suite load with the failure message recorded, and check its inputs for unseeded randomness, before raising its timeout.

### F5: Spray particle layout is declared twice
`WHITE_SPRAY_WGSL` (now in `world/water/whitewaterContract.wgsl.js`) declares `struct Particle`, and `buildSprayVertexShader` (`renderer/water/whitewaterProps.wgsl.js`) declares the same struct again by hand. `SPRAY_SEC` (32 bytes) is a third copy of the layout.

**Fix:** Export the struct from the contract module and use it in both shaders.

### F6: `Frontend` is composition but lives in the renderer
`core/renderer/frontend/frontend.js` is the game's composition layer (AGENTS.md says so), but it sits under `core/renderer` and imports `core/composition/PlanetTerrainModule.js` (before C9, `core/world/PlanetTerrainModule.js`). It also constructs world-side systems such as `WeatherController`. A `core/renderer/** must not import core/composition/**` boundary rule in C12 would flag it.

**Fix:** Move `Frontend` to `core/composition/` (or to `planet/`), or give C12 an explicit exception for `core/renderer/frontend/**` until S15 dissolves it into `RenderModule`s.

### F7: Terrain shading imports grass and forest WGSL
After C10, grass and forest no longer import terrain, and terrain no longer constructs them. But terrain's own shading still reads grass and forest WGSL for the far grass look and forest shadow and canopy:
- `terrain/shaders/webgpu/terrainPass.wgsl.js` imports `grassHue.wgsl`, `grassGrain`, `grassPortraits`, `grassMedium.wgsl`, `grassSlices`, `grassField.wgsl`, `forestShadow.wgsl` and `forestCanopy.wgsl`.
- `terrain/draw/TerrainPass.js` imports `forestCanopy.wgsl`.

So the `terrain` package would still depend on `grass` and `forest` when M3 draws package boundaries.

**Fix:** Decide per piece. Either it is shared ground machinery and moves to `ground/` (as `GRASS_CANOPY` did), or the composition injects it into the terrain shader as WGSL snippets, the way `biome` is passed today.

### F8: Stale imports in `tools/perf`, and a core test importing it
Found while checking that every specifier rewritten in C11 resolves. These were already broken before Phase 1:
- 28 scripts under `tools/perf` (the `lakeCells/` scripts and most `structured*.mjs`) import `terrain-lab/labsetup.mjs` or `terrain-lab/png.mjs` through a path that leaves the repository; there is no `terrain-lab` directory in it (the lab here is `terrain_lab/`). `terrainRework/landformLab.mjs` also imports `terrain-lab/node_modules/webgpu/index.js`.
- `tools/perf/riverBanks/shoreProbe.js` imports `./transectProbe.js`, which does not exist.

Separately, `core/world/hydrology/core/riverSection.test.js` imports `tools/perf/riverMetrics/sectionMetrics.js`, a core → tools dependency that C12's rule would flag.

**Fix:** Repoint or delete the broken scripts. Move `sectionMetrics.js` into core (or a test helper there), or move that test under `tools/`.

### F9: Lake ids are arrival-order slots
`WaterService.lakes[i].id` is `0..n-1` in the order lakes arrive with streamed terrain, so which lake has which id differs between runs of the same build (C11 checks: the lake set is identical by position and level, but the id → lake mapping differs from run to run). Anything that keys data by lake id across sessions, and any V1 comparison, must match lakes by position.

**Fix:** Derive the id from something stable (the lake cell or its centre), or document that ids are per-session and audit what keys by them.

### F10: `installQuadtreeDiagnostics` is still one 3,300-line function
S1 moved it out of `planet/index.html` unchanged into `core/diagnostics/qtDiag/installQuadtreeDiagnostics.js`. Its roughly 150 helpers (tile inspection, terrain and splat picking, splat generation windows, coverage and seam checks, capture, benchmarks) share one closure: the engine, its getters and two pieces of state. Splitting them into the `qtDiag/*.js` modules S1 describes means turning that closure into an explicit context object first, which nothing tests today.

**Fix:** Do it together with S5 (quadtree diagnostics as collaborators): one context object built from the public accessors S4/S5 add, then one module per concern, with the `window.qtDiag` member list checked unchanged.
