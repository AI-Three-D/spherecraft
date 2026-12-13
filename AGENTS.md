# AGENTS: Procedural planet, GPU quadtree, and WebGPU renderer
Short map of the current code so agents can jump to the right place and make safe changes.

## Runtime & Entry
- Launch via `planet/index.html` and serve with `python3 server.py`.
- `planet/index.html` contains a short inline module bootstrap: it builds `EngineConfig`/`GameDataConfig`, applies URL review switches (`planet/urlOverrides.js`), constructs `GameEngine`, and starts the frame loop (`planet/GameLoopDriver.js`).
- Around it: `planet/ui/LoadingScreen.js` (loading and failure screens) and `planet/ui/ReviewTogglesPanel.js` (review toggle buttons; their keys arrive through `GameInputManager.addKeyListener`).
- Console diagnostics live in `core/diagnostics/` (`qtDiag/installQuadtreeDiagnostics.js`, `worldDiagnostics.js`); the bootstrap loads them lazily and installs `window.qtDiag`.

## Core Loop (`planet/gameEngine.js`)
- Owns canvas setup, config validation, timekeeping, camera mode, input, UI, and high-level bootstrapping.
- Builds the active planet (`PlanetConfig`), star system (`StarSystem`), altitude zoning (`AltitudeZoneManager`), chunk mapping (`SphericalChunkMapper`), and environment snapshot (`EnvironmentState`).
- Creates shared GPU resources used across systems:
  - `Frontend` renderer
  - `WebGPUTerrainGenerator`
  - terrain/prop/leaf texture atlases
  - spaceship, camera, and gameplay controllers
- Update loop advances gameplay/time/camera/UI.
- Render loop delegates environment, terrain, atmosphere, water, clouds, and asset rendering to `Frontend`.

## Rendering Stack
- Start with `docs/renderer-modules.md` for the module boundaries, typed contracts, and ownership.
- `core/renderer/Renderer.js` is the scene-independent core. It manages module lifecycle, frame phases, viewport, and frame submission. It accepts zero modules and has no world/game dependencies.
- `core/renderer/contracts.d.ts` defines `RenderModule`, `RenderFrame`, camera and backend contracts.
- `core/renderer/terrain/TerrainModule.js` adapts a `TerrainSource`, `TerrainDraw`, and optional water layers. Contracts live in `core/renderer/terrain/contracts.d.ts`.
- `core/composition/PlanetTerrainModule.js` assembles the production quadtree world, its world systems (ecology field, obstacle table), terrain draw, and water renderers; the core does not construct them. `core/world` and `core/renderer` must not import `core/composition`.
- `core/renderer/frontend/frontend.js` is the existing game's composition layer. It runs terrain through the core and interleaves its other application extensions.
- Current main path is WebGPU via `core/renderer/backend/webgpuBackend.js`.
- The game composition coordinates:
  - lighting uniforms and clustered lighting
  - sky/moon/atmosphere setup
  - weather simulation and environment interpolation
  - GPU quadtree terrain
  - global ocean rendering
  - cloud rendering
  - GLTF/generic mesh rendering
  - streamed vegetation/props via `renderer/streamer`
- `core/renderer/terrain/QuadtreeTerrainRenderer.js` is the terrain draw path. It consumes buffers from the quadtree tile manager and owns terrain materials/geometries.
- `core/renderer/terrain/QuadtreeTerrainRenderer.d.ts` documents its typed configuration and source interface.
- Close and middle ground is drawn from generated surfaces (`ground/groundMaterials.js`, shader `terrain/shaders/webgpu/groundSurface.wgsl.js`, lab `terrain_lab/`), lit with `terrain/light/TerrainLightMap.js`. The old atlas path remains for diagnostics.
- `core/renderer/ground/` holds what terrain, grass and forest share: ground materials and floor layers, floor plants, ground light, the grass canopy optics, the ground lattices, terrain light WGSL and `TerrainAir`. Terrain, grass and forest import `ground/`; `ground/` imports none of them.
- Terrain does not construct grass or forest: `core/composition/terrainVegetation.js` builds them and `PlanetTerrainModule` passes the factories to `QuadtreeTerrainRenderer` (`options.vegetation`), which drives and disposes what it gets.
- `core/world/common/biomeCover.wgsl.js` is the climate texture's biome cover contract (read by terrain, ground surfaces, grass and the ecology writer); the generator's landscape shading stays in `templates/terrain-shaders/biomeLandscape.wgsl.js`.
- WGSL `discard` is not an early exit and costs hidden-surface removal in opaque draws: return zero in blended passes, and keep it out of the terrain shader.
- `core/renderer/terrain/materials/terrainBindings.js` owns terrain/water shader bindings and packing. Generic backend materials require an explicit binding specification or adapter.

## TypeScript Interfaces
- Run `npm run typecheck` alongside `npm test` when changing public contracts. It checks the new JavaScript implementations, TypeScript consumers with JavaScript inference disabled, negative contract examples, and generated declaration freshness.
- Run `npm run types:build` after changing a checked public class, and commit the generated `.d.ts`. Keep the core free of concrete world imports.

## Shared GPU Layer (`core/gpu`)
- `core/gpu/texture.js` holds `Texture`, `TextureFormat`/`TextureFilter`/`TextureWrap` and the GPU format helpers (`gpuFormatBytesPerTexel`, `gpuFormatIsFilterable`, `gpuFormatSampleType`, `gpuFormatToWrapperFormat`).
- Both `core/world` and `core/renderer` import it; it imports neither. `core/renderer/resources` re-exports `Texture` for the public renderer API.

## World & Terrain Generation (`core/world`)
- Terrain generation is compute-driven in `core/world/webgpuTerrainGenerator.js`.
- GPU terrain shaders live under `core/world/shaders/webgpu`.
- The active terrain streaming path is the GPU quadtree under `core/world/quadtree`:
  - `GPUQuadtreeTerrain.js` is the tile manager/streaming coordinator
  - `QuadtreeGPU.js` handles traversal/selection buffers
  - `tileStreamer.js` manages tile residency, array textures, and generation queue integration
  - `tileGenerator.js` runs per-tile generation
- Keep the split clear:
  - world/quadtree = tile visibility, residency, streaming, GPU data management
  - renderer/terrain = geometry, materials, and draw calls
- `core/world/features` contains terrain feature placement logic used for biome/feature decisions.
- `core/world/hydrology/core/` holds the water primitives the terrain generator and the water data use (`waterGraph`, `lakeRefine`, `riverRefine`, `waterCache`, `riverShapeNoise`, `riverSection`, `lakeCellShape`); it imports nothing else in `core/world`. `core/world/hydrology/` (`WaterService`, `lakeCellRivers`, `HydrologyGrid`, ...) orchestrates them and may use the generator; the generator and `water/` import only `hydrology/core/`.
- `core/world/common` holds what the quadtree and the terrain generator both need, so neither imports the other: `tileAddress.js` (tile addressing on a cube face) and `biomeLandscape.js` (`usesBiomeLandscape`).

## Planet & Coordinates (`core/planet`)
- `PlanetConfig` in `templates/configs/planetConfig.js` stores radius, atmosphere, terrain scaling, chunk sizing, origins, and cloud band radii.
- `SphericalChunkMapper` maps world positions to cube-face chunk/tile addresses.
- `AltitudeZoneManager` tracks surface vs orbital zones and drives altitude-based behavior.
- Cube-sphere helpers live in `cubeSphereFace.js`, `cubeSphereCoords.js`, and related address utilities.

## Environment, Time & Lighting
- `core/environment/EnvironmentState.js` is now a lightweight mutable snapshot for weather, wind, cloud coverage/layers, fog, and water state.
- `core/renderer/environment/WeatherController.js` drives the live environment update logic and GPU weather simulation.
- `planet/gameTime.js` controls day progression.
- `core/celestial/StarSystem.js` drives sun/moon/body directions and can sync to game-time day length.
- `core/lighting/lightingController.js` computes lighting directions and writes results into `UniformManager`.
- Clustered lighting lives in `core/lighting`.

## Atmosphere, Sky, Clouds & Water
- Atmosphere implementations live in `core/renderer/atmosphere`; `Frontend` wires the active LUTs/renderers into terrain and sky.
- `core/renderer/sky/SkyRenderer.js` and `core/renderer/sky/MoonRenderer.js` handle sky dome and moon rendering.
- `core/renderer/clouds` is the cirrus layer (a textured shell drawn with the sky, before terrain; `features.clouds`). `core/renderer/volumetricClouds` holds the volumetric cumulus layer (`features.volumetricClouds`): `VolumetricCloudsModule` raymarches it into its own target and `CloudCompositePass` blends it (with ground shadows and the host's aerial perspective) into the HDR scene after opaque and transparent geometry. `Frontend` drives coverage from the weather's `cloudCoverage`; options are under `rendering.volumetricClouds`. `cloud_lab/` is a standalone tuning harness.
- `PlanetTerrainModule` plugs ocean, river simulation, lake surfaces, near-water and simulated-water draw layers into the optional terrain module. Blended water follows opaque geometry. Shared water data is owned by the application.

## Assets, Meshes & Streaming
- GLTF loading lives under `shared/gltf`.
- Generic mesh rendering is handled by `core/renderer/mesh/genericMeshRenderer.js` and `core/renderer/mesh`.
- Terrain renderer geometry/material helpers are under `core/renderer/terrain`.
- The vegetation/prop system lives in `core/renderer/streamer`:
  - `AssetStreamer` is the main orchestrator
  - it handles baked/scattered asset placement, LOD, geometry atlases, and mid/near rendering paths
- Texture atlas builders/managers live in `core/texture`.

## Gameplay & UI
- `planet/GameInputManager.js` handles keys/mouse input.
- `planet/game` contains spaceship, altitude control, and gameplay-side controllers.
- `planet/ui/GameUI.js` owns HUD/debug panels, including terrain debug mode controls and mid/near asset debug UI.

## Config Knobs (`templates/configs`)
- `planet/runtimeConfigs.js` is the main assembly point for `EngineConfig` and `GameDataConfig`.
- Prefer adding/changing knobs in config classes instead of hardcoding values in runtime systems.
- Important config domains include:
  - rendering and lighting
  - GPU quadtree limits/budgets
  - terrain generation and splat settings
  - camera/manual camera
  - planet presets and atmosphere settings
  - texture/tile/transition settings

## Diagnostics & Debugging
- `window.qtDiag` in the browser console exposes GPU quadtree inspection helpers from `core/diagnostics/qtDiag/installQuadtreeDiagnostics.js`, plus `qtDiag.water` / `.time` / `.regional` and `runFastFlightTestMatrix` from `core/diagnostics/worldDiagnostics.js`.
- Terrain debug mode is split between:
  - generator debug modes in `WebGPUTerrainGenerator`
  - fragment debug modes in the terrain renderer/material path
- `GameUI` exposes debug controls for terrain modes, teleporting, and mid/near asset debugging.

## General Instructions For Agents
- Keep changes config-driven: prefer editing `planet/runtimeConfigs.js`, `EngineConfig`, `GameDataConfig`, and planet config builders over sprinkling constants.
- Run locally with `python3 server.py` and open `planet/index.html`; browser console logging is a primary debug channel.
- WebGPU is the supported backend. The old backend preference flag and material-name layout inference have been removed.
- Preserve the world/render split:
  - world modules decide data, generation, residency, and selection
  - renderer modules decide materials, passes, and draw calls
- Do NOT use the question mark operator for conditional statements in WebGPU shaders. It is incorrect syntax.
- Be careful with WGSL uniform control flow and bind group layout assumptions; these are common failure points.
- Do not revert unrelated user changes in this repo.
