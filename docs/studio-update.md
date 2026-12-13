# Studio Update Plan

This plan rebuilds Studio on top of the modular engine, so a project that uses the engine can view, edit and create assets from its packs, write project overrides, preview shader extensions and run offline jobs such as the erosion simulator.

**This is a living document.** Update the catalog, the current-state table and the findings as the work proceeds. The first version is rough: U1 refines the steps after an in-depth review.

## Position in the overall plan

1. Refactoring guide, Phase 1 (preparation).
2. [modularization.md](modularization.md) (M1–M13).
3. **This plan** (U1–U12).
4. Refactoring guide, remaining improvements.

Studio is **frozen** until this plan starts. Modularization step M3 moves it unchanged into `apps/studio`, excluded from lint, typecheck and tests. It may stop working in the meantime.

**Prerequisites from modularization:**
- M2: asset contract and registry, including parameter schemas, provenance, change events and file manifests
- M4: `createEngine()`
- M8: style-function slots
- M9: the generator contract
- M10: landscape bakes

## Catalog

| # | ID | Step | Effort | Status | PR |
|---|----|------|--------|--------|----|
| 1 | U1 | Review Studio in depth; decide per view whether to rebuild, update or remove it; refine this plan | S–M | Todo | |
| 2 | U2 | Studio shell on `createEngine()` and the registry; move it to `packages/studio` | M | Todo | |
| 3 | U3 | Dev server with override persistence (JSON and binary) | M | Todo | |
| 4 | U4 | Asset browser and schema-driven inspector, with provenance, override, create and revert | L | Todo | |
| 5 | U5 | Hot reload of edited assets into running views | M | Todo | |
| 6 | U6 | World view on the `world` asset (replaces `WorldAuthoringView`) | L | Todo | |
| 7 | U7 | Procedural mesh view on the generator contract | M | Todo | |
| 8 | U8 | Shader extension previewer | M | Todo | |
| 9 | U9 | Offline jobs: job runner and erosion simulator | M | Todo | |
| 10 | U10 | Texture view on `terrainTexture` and `textureLayerType` | M | Todo | |
| 11 | U11 | Particle and model views on `particlePreset` and `model` | M | Todo | |
| 12 | U12 | Documentation: using Studio in a consuming project | S | Todo | |

Order rationale:
- Shell, persistence and the generic inspector (U2–U4) come first, because every view depends on them.
- Hot reload (U5) makes iterating on content practical.
- The views follow in order of value: world, meshes, shader previews, jobs, then the remaining asset kinds.

---

## Current state

This is an initial survey; U1 completes and corrects it.

| File | Lines | Last changed | State |
|---|---|---|---|
| `tools/studio/Studio.js`, `StudioView.js`, `studio-main.js` | 242, 224, 4 | 2026-11-10 | Shell and view base class |
| `tools/studio/StudioWorldEngine.js` | 700 | 2026-12-10 | Copies `GameEngine`'s world startup; to be replaced by `createEngine()` |
| `views/WorldViewBase.js`, `views/WorldView.js` | 620, 16 | 2026-12-10, 2026-11-10 | World-config sidebar, dirty tracking, JSON save/load by download |
| `views/WorldAuthoringView.js` | 3,562 | 2026-11-10 | The main working tool: live world authoring, hover and texture authoring. Game integrations are supplied by subclasses outside `tools/studio`. |
| `planet/WorldEditorView.js`, `planet/studio-entry.js`, `planet/studio.html` | 137, 5, — | 2026-12-10 | The game's Studio entry point; wires `WorldEditorView` into the shell |
| `views/ProceduralMeshView.js` | 224 | 2026-11-10 | Scaffold: header lists planned features; generator call is a TODO |
| `views/TextureView.js` | 291 | 2026-11-10 | Scaffold with planned features |
| `views/ParticleView.js` | 273 | 2026-11-10 | Scaffold with planned features; exports `.particle-asset.json` by download |
| `views/GlbAssetView.js` | 131 | 2026-11-10 | Scaffold with planned features |
| `views/ProfilerView.js` | 289 | 2026-11-10 | Scaffold with planned features (GPU timestamp queries) |

**Known problems:**
- All saving is by browser download; nothing writes back into a project.
- Views read world JSON and engine internals directly instead of an asset registry.
- `StudioWorldEngine` copies the game's startup code and imports game modules (`planet/gameTime.js`, `TerrainRaycaster`, `TerrainThemeFactory`).

---

## Requirements

The asset contract (modularization M2) must support these requirements, so this plan builds on it rather than changing it.

- **Runs in a consuming project.** `createStudio({ packs, overridesDir })` runs against the project's resolved asset registry, using the same packs as the project's game.
- **Asset-driven views.** Views are generated from asset kinds and parameter schemas, not from hard-coded content. Any pack's data assets, generators and file assets can be viewed and edited.
- **Provenance.** Each asset shows which layer it comes from (engine default, pack, project override), with **edit**, **override**, **create** (from a generator or by `extends`) and **revert to inherited**.
- **Persistence.** A small Node dev server (`npx spherecraft dev`) writes only to the project's overrides directory and accepts JSON and binary files. Download/export stays as a fallback. This replaces `server.py` for consuming projects.
- **Hot reload.** Registry change events rebuild only the affected GPU tables, pipelines, generated meshes and baked inputs.
- **Shader extension previewer.** Renders each style slot in isolation, with styles side by side, controls for the slot's context inputs, live reload while editing, and inline `naga` validation errors.
- **Offline jobs.** Long-running operations (the erosion simulator, and later other bakes) run in a worker or on the GPU, with progress and cancellation. They write their output and manifest to the overrides directory. Stale bakes can be re-run from their manifests.

## Target structure

```
packages/studio            @spherecraft/studio (same repository as the engine)
  createStudio.js          entry point; builds on createEngine()
  shell/                   layout, view registry, asset browser, inspector
  views/                   world, mesh, shader, texture, particle, model, profiler, jobs
  server/                  dev server and overrides write endpoint
```

Studio is a separate package rather than part of `@spherecraft/engine`, so games don't ship editor code. A project adds it as a dev dependency.

---

## Steps

### U1: Review
- Review the shell, every view, `StudioWorldEngine`, `WorldEditorView` and the world authoring flow against the engine as it is after modularization.
- For each view, decide whether to **rebuild**, **update** or **remove** it, and record the decision in the current-state table.
- Pay particular attention to `WorldAuthoringView`: list its features and decide which survive into U6.
- Update this plan's steps and effort estimates from the findings.

### U2: Studio shell
- Add `createStudio({ packs, overridesDir })` on top of `createEngine()`, and delete `StudioWorldEngine`.
- Move the shell into `packages/studio`.
- Bring Studio back under lint, typecheck and tests.

### U3: Dev server and persistence
- Add the Node dev server with a write endpoint restricted to the overrides directory, for JSON and binary files.
- Keep download/export as a fallback.

### U4: Asset browser and inspector
- Add an asset browser grouped by kind, with the provenance of each asset.
- Add an inspector generated from parameter schemas.
- Support the override, create, `extends` and revert actions, writing through U3.

### U5: Hot reload
Make the registry change events rebuild only the affected tables, pipelines, meshes and baked inputs in the running views.

### U6: World view
Rebuild world authoring on the `world` asset kind, keeping the features U1 selects from `WorldAuthoringView`.

### U7: Procedural mesh view
Preview and edit any registered mesh generator and its variants, with LODs and the engine's lighting.

### U8: Shader extension previewer
Build the previewer described in Requirements.

### U9: Offline jobs
- Add the job runner.
- Run the erosion simulator as a job that writes a `landscapeBake` and its manifest.
- Offer re-runs of stale bakes.

### U10: Texture view
Edit `terrainTexture` recipes and preview `textureLayerType` generators.

### U11: Particle and model views
Edit `particlePreset` assets and inspect and import `model` assets.

### U12: Documentation
Write a guide to adding Studio to a project, the overrides workflow, and adding a view for a new asset kind.

---

## Findings

Record review results and decisions made during implementation here.

## Open questions

- **Profiler view:** keep it in Studio, or fold it into the engine diagnostics? Decide in U1.
- **World view without an engine:** `WorldView` is a config-only mode with no viewport. Does a JSON-only mode still have a use once the inspector (U4) exists?
