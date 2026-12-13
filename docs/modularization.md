# Modularization Plan

The goal is to split Spherecraft into a public engine and private, project-specific asset packs.

- **The engine** contains the rendering machinery for every subsystem, the biome logic, the full land-shape stack, clouds, lighting, atmosphere, basic procedural texturing, the offline erosion simulator, diagnostics and Studio. It ships a **simplified default configuration**, so it runs without any asset pack.
- **An asset pack** gives a project its look: texture definitions, tree species, ground layers, mesh generators, world configurations, baked files (such as erosion simulator output), presets and shader extensions. Packs can live in their own (private) repositories.
- **A project** imports the engine and zero or more packs, overrides any asset selectively, and starts the engine in a few lines. After the Studio update, it can also use Studio to edit or create assets and to run offline jobs.

This plan runs after the [refactoring guide](refactoring-guide.md)'s Phase 1. The [Studio update plan](studio-update.md) follows it, and then the refactoring guide's remaining items.

## Content policy

Today's look moves out of the engine into the **project pack**. The engine keeps a simplified copy of each kind of content, so it still runs on its own; how much of that copy stays in the engine is decided later.

- **From M3 onward**, all new procedural asset work (trees, ground, props, textures, looks) goes into the project pack, never into the engine.
- **Until then**, keep new content in self-contained data modules, so M6 can move it without untangling it from code.

## Studio during modularization

Studio is outdated and is **frozen** until the [Studio update](studio-update.md).

- M3 moves it unchanged into `apps/studio`. That covers `tools/studio`, `planet/studio-entry.js`, `planet/studio.html` and `planet/WorldEditorView.js`.
- It is excluded from lint, typecheck and tests, and it may stop working.
- No modularization step updates it.
- The game does not depend on it.

The asset contract (M2) must still meet the Studio update's [requirements](studio-update.md#requirements), so that the Studio update builds on the contract instead of changing it.

## Catalog

| # | ID | Step | Effort | Status | PR |
|---|----|------|--------|--------|----|
| 1 | M1 | Write the content inventory: classify every content constant and file as engine or pack | S–M | Todo | |
| 2 | M2 | Define the asset contract (`.d.ts`), including file assets, and implement `AssetRegistry` | M | Todo | |
| 3 | M3 | Set up the workspace (`packages/engine`, `packages/pack-<name>`, `apps/planet`, frozen `apps/studio`) and boundary lint rules | M | Todo | |
| 4 | M4 | Add `createEngine()` that runs with zero packs, on top of the shared bootstrap factory | M | Todo | |
| 5 | M5 | Make world configuration an asset kind | M | Todo | |
| 6 | M6 | Move parameter content to data assets: current content to the project pack, a simplified copy in the engine | L | Todo | |
| 7 | M7 | Make biome classes data, with table-generated cover WGSL | M | Todo | |
| 8 | M8 | Add the WGSL library and style-function extension points | L | Todo | |
| 9 | M9 | Add the JS generator contract (mesh and texture-layer generators with parameter schemas) | M | Todo | |
| 10 | M10 | Add the landscape-bake file asset, consumed by the land-shape stack and hydrology | M | Todo | |
| 11 | M11 | Check the engine runs on its own: defaults for every kind, engine tests on the default pack only | M | Todo | |
| 12 | M12 | Add an example app, document the contract, version and publish the engine | M | Todo | |
| 13 | M13 | Move the project pack to its own private repository | S | Todo | |

---

## Design

### Layers and precedence

Assets come from three layers, resolved by a single `AssetRegistry`:

```
engine defaults   <   asset packs (in the order given)   <   project overrides
```

- **Engine defaults** are a built-in pack that uses the same contract as any other pack. This keeps the contract honest, and it means the engine runs with no packs.
- **Asset packs** are listed by the project. When two packs define the same asset, the later one wins.
- **Project overrides** are files in the project's overrides directory. They win over everything else. Until the Studio update they are written by hand or by scripts; after it, by Studio.

**Resolution rules:**
- An asset is identified by its **kind** and **id** (for example `treeSpecies` / `spruce`). A higher layer with the same kind and id **replaces** the lower one.
- `extends: '<id>'` **deep-merges** the asset's data onto the resolved lower-layer asset. This applies to data assets only.
- `disabled: true` removes an inherited asset.
- The registry records each asset's **provenance** (which layer and which file it came from).
- Numeric GPU ids are assigned by the registry when it compiles. Content never hard-codes them. Ids are stable hashes where persisted data depends on them, as `ecologyRegistry.standNumericId` already does.

### What the engine owns and what packs own

| Engine (public) | Engine default pack (simplified) | Project pack (private) |
|---|---|---|
| Renderer, passes, backend, quadtree, streaming | A simplified copy of each content kind; what stays is decided later | Today's look: species, ground layers, textures, biome looks, presets |
| Land-shape stack (`templates/terrain-shaders/**`), clouds, lighting, atmosphere, water | A default world | World configurations |
| Biome logic: climate, cover evaluation, ecology placement | Default biome classes | Biome classes and looks, ecology, tile catalog |
| Procedural texture machinery, mesh and texture generator contracts | A few basic generators | All further procedural asset work: tree, prop and texture generators |
| Offline erosion simulator | — | Landscape bakes (erosion output) |
| Shader extension slots and the WGSL helper library | Default style functions (bark, ground pieces) | Extra or replacement style functions |
| Config schemas and validation; diagnostics; Studio; labs | — | — |

### Ways to contribute assets

Packs contribute content in four forms. Prefer the earlier forms in this list:

1. **Data assets** (JSON, or plain JS objects). The engine validates and compiles them into GPU parameter tables, the way `core/world/ecology/ecologyRegistry.js` already works. This adds no cost per frame and cannot break shaders. Most content should be data.
2. **File assets**: binary or other non-JSON files (baked landscape data, images, `.glb` models).
   - Each file asset has a JSON **manifest** with: the asset kind and id, the file format and its version, the file path relative to the pack, size, and a content hash.
   - For produced files, the manifest also records how the file was made: the generator or tool id and version, the parameters and the seed, so the file can be re-made.
   - The registry resolves file paths per layer, loads files asynchronously, and caches them by content hash.
3. **Generator assets** (JS modules). A generator is a function plus a parameter schema. A **variant** (a generator id plus parameter values) is a data asset.
4. **Shader extensions** (WGSL functions in declared slots; see below). Use these only for appearance that parameters cannot express.

Initial asset kinds:

| Kind | Form | Replaces today |
|---|---|---|
| `world` | data (the config sections from the refactoring guide) | `planet/world/*.json`, `planet/runtimeConfigs.js` values |
| `landscapeBake` | file plus manifest | New: offline erosion simulator output (landscape shape and river placement) |
| `biomeClass` | data | `ECO_COVER_CLASSES`, `biomeCoverWGSL` rules |
| `biomeLook`, `ecosystem` | data | `biomes.json`, `ecology.json` |
| `tileCatalog` | data | `templates/configs/tileTypes.js`, `defaultTileCatalog.js` |
| `terrainTexture` | data (texture layer recipes) | `templates/textures/*.js` |
| `groundLayer` | data | `GROUND_LAYERS` in `groundMaterials.js` |
| `treeSpecies` | data | `SPECIES` in `forest/trees/species.js` |
| `meshGenerator`, `meshVariant` | generator, data | `grass/propMeshes.js`, `grass/floorPlants.js` |
| `model` | file (`.glb`) plus manifest | GLB files under `assets/` |
| `textureLayerType` | generator | `type === 'pinnate_veins'` and similar in `textureGenerator.js` |
| `particlePreset`, `weatherPreset`, `cloudLook`, `postFxLook`, `skyLook` | data | `templates/configs/{particle,weather,nightSky,…}Config.js` |
| `styleFunction` | shader extension | `barkStyle` and ground piece-shape switches |

### Biome classes

Biome classes are **logic owned by the engine, configured as data**.

- A `biomeClass` asset declares its climate rule: bands of temperature, humidity, aridity and elevation, a transition width and a priority.
- When the pipeline is built, the engine generates the cover WGSL from the resolved class table, up to a fixed maximum. The current hand-written `BiomeCover` struct (`grass, forest, marsh, tundra, snow, sand, rock`) becomes the default class set. Packs can add and modify classes.
- **Appearance stays in separate assets** (`biomeLook`, `ecosystem`, `groundLayer`), which reference classes by id.
- **Overhead:** the generated code is unrolled per class, so cost scales with the class count, as it does today. The one hard limit is storage. If per-texel cover weights are stored in texture channels, the channel budget caps the number of classes. M7 must check how cover is stored and set the maximum from that.

### Shaders: extension points, not overrides

The land-shape stack, clouds, lighting, atmosphere and water stay in the engine and cannot be overridden. Procedural detail that is coupled into engine shaders gets one of two treatments:

| Coupling | Example | Treatment |
|---|---|---|
| **Parameters baked into code** | colours, scales and densities in `species.js` and `GROUND_LAYERS`; `biomeCoverWGSL` thresholds | Move to data assets compiled into GPU tables. No shader change per pack. |
| **Enumerated styles** | `treeBarkSurface` switches on `barkStyle` 0–10 (`forestShading.wgsl.js:233`); ground piece shapes (`groundMaterialGenerator.wgsl.js:361`) | Turn into **style-function registries** (below). |

**Style functions:**
- The engine declares named **slots**, each with a fixed WGSL signature, for example:
  ```wgsl
  fn bark(ctx: BarkContext, p: vec4f) -> BarkSurface
  ```
- The engine's default pack registers its styles. Other packs add styles or replace them by id.
- When building the pipeline, the engine assigns each resolved style a numeric index and generates the dispatch `switch` from the registry. Assets refer to styles by id; their style parameters travel in the data table.
- The slot's context struct is the only input. Style functions cannot add bindings or sample textures beyond what the context provides. This keeps bind-group layouts fixed and avoids WGSL uniformity problems.
- The engine exports a versioned **WGSL helper library** (noise, hashing, colour, SDF helpers, gathered from `groundMaterialGenerator.wgsl.js`, `surfaceCommon.wgsl.js` and similar) that style functions may call.
- **Pipeline cache key:** a hash of the resolved extension set.
- **Validation:** pack shaders are validated with `naga-wasm` (already a dev dependency), and slots are covered by pack tests.

**Whole-shader overrides are not supported.** They would bind packs to the engine's internal bindings and pass structure, so every engine change would break packs. If a project needs a capability that no slot provides, the fix is to add a slot to the engine.

### JS generators

A mesh generator is a module like this:

```js
export default defineMeshGenerator({
  id: 'mushroom',
  params: { capRadius: { type: 'range', min: 0.01, max: 0.2, default: 0.05 }, /* … */ },
  lods: 3,
  generate(params, rng, lod) { return { positions, normals, uvs, indices, attributes }; },
});
```

- The engine owns the `MeshData` format, LOD handling, atlasing, impostor baking and GPU upload. Generators only produce geometry.
- Generators must be deterministic for a given `(params, seed)` and free of side effects, so their results can be cached and previewed.
- Texture-layer generators follow the same pattern. The existing layer types in `textureGenerator.js` become the default registrations.

### Landscape bakes

The offline erosion simulator is engine machinery. Its output is a project asset.

- **The asset:** a `landscapeBake` is a file asset holding the general shape of the landscape and the placement of rivers. Its manifest records the simulator version, the parameters, the seed and the world it was baked for.
- **Consumers:** the land-shape stack uses the bake as its large-scale input. Hydrology and river placement use its river data instead of, or in addition to, the current regional drainage. The integration points are `core/world/terrain-generator/regional*` and `core/world/hydrology`.
- **Stale bakes:** the registry reports a bake whose simulator version or world parameters have changed.
- **Until the Studio update (U9):** the simulator runs from its own script and writes the bake and manifest to the overrides directory.

### Packaging and the contract

**Workspace layout** (npm workspaces):

```
packages/engine        @spherecraft/engine     (engine, default pack, erosion simulator, diagnostics)
packages/pack-<name>   project pack            (moves to a private repo in M13)
apps/planet            the current game        (GameEngine, actors, spaceship, UI)
apps/studio            Studio                  (frozen; rebuilt as packages/studio in the Studio update)
```

**The contract:**
- The contract is written in TypeScript declarations: `AssetPack`, the per-kind asset types, the file-asset manifest, `defineAssetPack`, `defineMeshGenerator`, the parameter schema types, the style-slot signatures and the GPU limits. The engine stays JavaScript and checks the contract surfaces with `checkJs`, as `contracts.d.ts` does today. Packs can be TS, or JS with JSDoc.
- The contract has its own semver version. Each pack declares a compatible range (`engine: '^1.0'`), and the registry rejects incompatible packs with a clear error. Slot signatures, table limits, asset schemas and file formats are all part of the contract.

**Target startup:**

```js
import { createEngine } from '@spherecraft/engine';
import nordic from '@studio/nordic-pack';

const engine = await createEngine({ canvas, packs: [nordic], overrides: './assets/overrides', world: 'default' });
```

---

## Steps

### M1: Content inventory
List every content constant and content file in `core/`, `templates/` and `planet/`, and classify each one as **engine** or **pack content**. Pack content moves to the project pack in M6, with a simplified copy left in the engine.

Known entries to start from:
- `forest/trees/species.js`
- `GROUND_LAYERS` and `GROUND_WIDE` (`groundMaterials.js`)
- `grass/propMeshes.js`, `grass/floorPlants.js`
- `forestShading.wgsl.js` bark styles
- the `groundMaterialGenerator.wgsl.js` piece shapes
- `templates/textures/*`, `templates/configs/*`, `templates/clouds`, `templates/features`, `templates/world`
- `planet/world/*.json`, `planet/runtimeConfigs.js`
- the `textureGenerator.js` layer types
- GLB and other files under `assets/`

Also:
- Look for other enumerated-style switches (cloud types, foliage shapes, particle shapes) that should become style slots.
- Record which production paths still consume `templates/textures` (the legacy terrain atlas path may be the only consumer).
- Do not migrate content that only the asset streamer uses; refactoring-guide step L5 deletes it.

**Output:** an inventory table appended to this document, plus the confirmed list of asset kinds and style slots.

### M2: Asset contract and registry
- Write the `.d.ts` contract described under Design, including the file-asset manifest and parameter schemas. Check the contract against the [Studio requirements](studio-update.md#requirements).
- Implement `AssetRegistry`: layered registration, replace / `extends` / `disabled`, provenance, schema validation, asynchronous file loading with a content-hash cache, compilation to GPU tables per kind, change events, and the contract-version check.
- Unit-test the precedence and merge rules.
- **Rule from this step on:** engine modules get content from the registry, never by importing content constants.

### M3: Workspace layout
- Move the engine (`core/`, `shared/`, engine-side `templates/` such as the land-shape shaders and config schemas, the diagnostics, the labs) into `packages/engine`.
- Move the game into `apps/planet`.
- Move Studio unchanged into `apps/studio`, and exclude it from lint, typecheck and tests.
- Create an empty `packages/pack-<name>` and register it in `apps/planet`. From this step on, new procedural asset work goes there.
- Replace the old lint boundaries with package boundaries:
  - the engine never imports from `apps/` or any pack
  - `apps/planet` never imports from `apps/studio`
- Keep the moves mechanical. Do no content extraction in this step.

### M4: `createEngine()` with zero packs
- Wrap the shared bootstrap factory from the refactoring guide into `createEngine({ canvas, packs, overrides, world })`. The engine default pack is always registered first.
- `apps/planet` starts through it.
- **Acceptance:** a blank page with no packs starts the engine and renders a planet.

### M5: World configuration as an asset
- Each config section from the refactoring guide becomes part of the `world` asset kind, with its schema.
- The current world JSON moves to the project pack, and the engine keeps a simplified default world.
- The URL overrides become a final overrides layer applied before validation, not afterwards.
- `WorldConfigLoader` turns into a registry source.

### M6: Parameter content to data assets
Convert one kind at a time:
1. `treeSpecies`
2. `groundLayer`
3. `biomeLook` / `ecosystem`
4. `tileCatalog`
5. `terrainTexture`
6. `model`
7. the presets (`particlePreset`, `weatherPreset`, `cloudLook`, `postFxLook`, `skyLook`)

For each kind:
- Define the schema, compile it to a table, and switch the consuming system to the registry.
- Move today's content to the project pack, and leave a simplified copy in the engine default pack.
- `apps/planet` with the project pack must render exactly as before. Compare screenshots at fixed camera positions.

### M7: Biome classes as data
- Replace the fixed `BiomeCover` struct and `ECO_COVER_CLASSES` with a `biomeClass` table and generated cover WGSL.
- Check how cover is stored and set the class maximum from that.
- The default classes reproduce today's seven.

### M8: WGSL library and style functions
- Extract the WGSL helper library, then implement the style-slot mechanism.
- Migrate `barkStyle` first, then the ground piece shapes, then any slots M1 found.
- Today's styles go to the project pack, and simplified styles stay in the engine.
- Add pipeline cache keys by extension hash, and `naga-wasm` validation of pack shaders in tests.

### M9: JS generator contract
- Add `defineMeshGenerator` and `defineTextureLayerType`, the `MeshData` format, and parameter schemas.
- Port `propMeshes.js`, `floorPlants.js` and the texture layer types.
- Mesh variants are data assets that reference a generator.

### M10: Landscape bakes
- Define the `landscapeBake` file format, version 1, together with the erosion simulator work.
- Implement the loader, stale-bake reporting, and the inputs to the land-shape stack and hydrology.
- Add a script entry point that runs the simulator and writes the bake and manifest.
- A world without a bake keeps today's procedural regional terrain.
- Schedule this step alongside the simulator work, not strictly in catalog order.

### M11: The engine on its own
- Confirm that every asset kind has a simplified default.
- Confirm that a blank page with no packs renders a complete planet.
- Make the engine's tests use only the default pack. This replaces their dependency on `planet/world/*.json`.

### M12: Example, docs, publishing
- Add `apps/example`: a minimal project of about 20 lines with one pack and one override.
- Write the contract reference and a guide to authoring packs.
- Add `docs/renderer-modules.md`.
- Version the contract and publish `@spherecraft/engine`.
- Update AGENTS.md for the new layout, the content policy and the frozen Studio.

### M13: Private repository
Move `packages/pack-<name>` (and, optionally, `apps/planet`) into their own repository, consuming the published engine.

---

## Open questions

- **Engine defaults:** how much of the simplified content stays in the engine long-term. To be decided later; until then M6 leaves a minimal copy per kind.
- **Bake format:** the `landscapeBake` format follows the erosion simulator's output.
