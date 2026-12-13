# Renderer modules

This is a short description of the current state. Modularization step M12 ([modularization.md](modularization.md)) replaces it with the full guide.

## Core

- `core/renderer/Renderer.js` is the scene-independent core. It owns the backend, the viewport and the frame phases, and it accepts zero modules. It must not import world, planet or game code.
- `core/renderer/contracts.d.ts` defines the contracts: `RenderModule`, `RenderFrame`, `RenderCamera`, `RendererBackend` and `RendererOptions`.
- A frame runs `update → compute → render → renderTransparent → afterSubmit`. Modules run in registration order in each phase. `renderFrame(input)` runs the whole frame; `beginFrame` / `compute` / `render` / `renderTransparent` / `endFrame` let a composition layer interleave its own passes.
- Compute records into the encoder the core supplies, and only the core submits it.

## Registered modules

Only terrain uses `RenderModule` today:

- `core/renderer/terrain/TerrainModule.js` adapts a `TerrainSource`, a `TerrainDraw` and optional water layers. Its contracts are in `core/renderer/terrain/contracts.d.ts`.
- `core/composition/PlanetTerrainModule.js` builds the production terrain module (quadtree world, ecology field and obstacle table, `QuadtreeTerrainRenderer`, ocean and lake layers).
- `core/renderer/frontend/frontend.js` registers it with `rendererCore.addModule(terrain)`.

Everything else (sky, clouds, meshes, particles, shadows, atmosphere banks, postprocessing) is still sequenced by hand in `Frontend.render()`. Steps S14 and S15 of the [refactoring guide](refactoring-guide.md) move those phases into modules.
