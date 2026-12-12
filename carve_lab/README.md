# Carve lab

Standalone harness for subtractive terrain geometry (`docs/terrain-geometry-plan.md`). It
streams a small patch of the real planet with the production terrain generator, cuts a hole
into it on a coarse lattice, fills the hole with a generated mesh (a gorge, with an optional
land bridge), and profiles the GPU work. It has no build step.

```sh
python3 server.py        # from the repo root
```

Open http://localhost:8000/carve_lab/index.html.

Drag to look · WASD fly · E/Space up · Q/C down · Shift ×6 · Alt ×0.15 · wheel scales
speed · 1–8 views · H hides the UI. Speed follows the height above the ground.
Nothing stops the camera going under the ground, so you can look up through the hole.

## What it shows

- **The patch.** One 4 km quadtree tile (depth 7) of the real planet, on plains found at
  start-up (**Site** switches to a mountain side). **New site** finds another one. Tiles are produced by production's
  `WebGPUTerrainGenerator` and `TileGenerator` from the game's world config, with
  production's geometry outputs, formats and tile size. They are copied into one
  texture-array layer per tile, as production's pool does.
- **Tile selection.** The selection follows production's screen-space error rule
  (`quadtreeTraversal.wgsl.js`) and adds the two hole rules under test:
  - **Equal depth.** Every tile whose closed footprint touches the hole decides from the
    hole's nearest point, so the whole region sits at one depth.
  - **Readiness gate.** The region only moves to a finer depth once all of its tiles there
    are resident and, where the hole is cut, its mesh for that depth is built.

  The rest of the patch is drawn coarser until a tile's four children are resident. The
  selection logic is `patchTree.js`.
- **Vertex placement.** It uses production's WGSL: the cube point, the height between
  texels, and the LOD seam stitching from `terrainChunkVertexShaderBuilder.js`. Stitch
  records use production's format. Positions are camera-relative and the view is
  rotation-only, as in `terrainPass.wgsl.js`.
- **The hole.** A set of cells on a lattice (1–32 m, a power of two times the 0.5 m vertex
  spacing). It is cut at every depth whose cells are no wider than the lattice, shown in
  the **Lattice** menu as "from depth N". Coarser than that it isn't cut.
  - A cut tile draws with the shared grid vertices and an index list of its own: the
    same cells in production's strip order (`stripGridIndices`), with removed cells
    blanked.
  - One compute pass builds the lists for every cut tile (`holeIndex.js`). There is no
    `discard`.
- **The feature.** A generator (`features/`) describes it and the mesher (`insert/`) builds
  one mesh per depth on the GPU, in segments of 64³ cells, joined to the terrain's own
  vertices at the rim. After a
  change, the old feature stays up until the new one is ready. When a setting can't be
  built, the generator adjusts it and says so under the HUD.
  - **Patch.** A rectangle, 48–512 m by 32–256 m, along x or y. **Trim to gorge** cuts only
    the cells the gorge needs.
  - **Gorge.** Width, depth, wall shape, undercut, meander, how diagonally it crosses the
    patch, and how long each end takes to reach full depth.
  - **Land bridge.** Position, width, thickness, arch, wear, flare and skew. Only where the
    gorge is at most 32 m wide and deep enough.
  - **Rock.** Layers, ledges, joints, buttresses, gullies, scree and boulders.
  - The **Empty hole** generator cuts without filling, in the shapes of `hole.js`.
- **The HUD** shows the depth the hole region wants, the depth it's ready at, and whether
  and where the hole is cut, and the mesh's size and build time.

Views: **Rim** sits beside the hole, **Grazing** is low across it, **From below** is under
the ground looking up through it, **Gorge floor** and **Land bridge** come from the
generator. Shading modes include faceted geometric normals, tile
depth, tile IDs, and **Cracks** (surfaces grey, everything else magenta: magenta seen from
above is a gap, or the edge of the patch), and **Segments** (a colour each). Overlays show triangles, tile edges (coloured by depth), lattice lines,
the rim and the hole region. **Show removed cells** draws the hole's cells as a translucent
ghost. **Draw undersides** turns off production's front-face culling, and **Mark
undersides** then colours surfaces seen from below. **Freeze selection** keeps the current
tiles so you can fly around them.

**Check mesh** reads the drawn segments back and checks that together every edge inside them
is shared and that the rim has exactly the hole's outline. `carveLab.countGaps()` counts magenta pixels
from the current camera.

## Adding a feature generator

Write a module like `features/gorge.js` and add it to `FEATURES` in `features/index.js`,
which documents the contract. The core of it is one WGSL function:

```wgsl
fn featureSolid(p: FeaturePoint) -> f32   // below zero in rock, above zero in air
```

Return `p.above` unchanged wherever the feature leaves the ground alone, which must include
the patch's outer lattice cell. Leave out detail that `p.cell` can't carry. Controls, views,
URL parameters, meshing and LODs follow from the module.

## Profiling

`gpuProfiler.js` times every compute and render pass on the lab's device, including the
generator's own passes, without changes to production code. It wraps `beginComputePass` and
`beginRenderPass` to add timestamp writes, and `queue.submit` to resolve and read them
back. Passes are named by their label, else their pipeline's label.

Pass categories:
- `generation`: terrain generation.
- `lab`: lab compute, such as `lab hole index` and `lab insert mesh d13`.
- `draw`: `lab draw terrain`.

The panel shows:
- Frame pacing, and GPU time per category.
- Generation throughput and latency: queue wait, encode, and GPU plus pool copy.
- The costliest passes over the last 5 s.

Benchmarks pause drawing and streaming so they have the GPU to themselves:

- **Bench generation.** Generates tiles one at a time at every depth below the patch root,
  around the camera. For each depth it reports the GPU time per tile (the sum of its
  passes), the CPU time in `generateTile()`, and the latency until the GPU is done. It also
  reports the average time of each pass per tile. `carveLab.benchGeneration({ outputs: 'FULL' })`
  times production's full output set instead of the geometry outputs; the other presets
  are `EMERGENCY` and `MATERIAL`.
- **Bench hole index.** Rebuilds the current cut tiles' index lists 50 times.
- **Bench insert.** Meshes the current feature 5 times at every depth that is ready.

Results are kept in `carveLab.lastResult`; **Copy last result** copies them as JSON. On
GPUs that run passes concurrently, a tile's summed pass time can exceed its latency.

Chrome rounds timestamps to 0.1 ms unless
chrome://flags/#enable-webgpu-developer-features is on; the panel warns when samples look
rounded.

### Scripted runs

```sh
node tools/perf/carveLabBench.mjs http://localhost:8000/carve_lab/index.html out/
```

The script opens the lab in headless Chrome with full-precision timestamps. For each view
it waits for streaming to settle, checks the mesh and saves a screenshot. Then it runs the benchmarks and
writes `out/carve-lab-report.json`. Lab URL parameters pass through. Environment variables
choose the views, presets and tile counts (see the script's header).

### URL parameters

| Parameter | Effect |
| --- | --- |
| `face`, `u`, `v` | Where the site search starts. Add `search=0` to use the point as is. |
| `terrain` | `plains` (default) or `mountain`. |
| `slope` | The slope the site search prefers, in degrees (default 1.5 on plains, 32 on mountains). |
| `patchDepth` | Patch size: 7 is 4 km, 6 is 8 km. |
| `feature` | `gorge` (default) or `open`, the empty hole. |
| `patchLength`, `topWidth`, `bridge=0`, ... | Any control of the generator, by its key in the generator's `sections` (`holeX`, `holeY` and `shape` for `open`). |
| `lattice`, `hole=0` | Lattice spacing in metres; no hole at all. |
| `equalDepth=0` | Every tile picks its own depth, to compare against the rule. |
| `inflight`, `cubes` | Tiles generated at once; mesh cubes built per frame. |
| `layers` | Pool size. |
| `dpr` | Pixel ratio. |

`window.carveLab` exposes:
- the world, tree, pool, streamer, profiler, camera, selection and hole;
- `feature`, `mesher`, `segmentPool`, and `insert` (the mesh being drawn);
- `setFeature({ topWidth: 40, ... }, 'gorge')`, `setHole({ lattice, ... })`,
  `placeHole('camera'|'view')`, `goTo(view)` and `settle()`;
- `checkInsert(depth)` and `countGaps()`;
- the benchmarks.

## Files

| File | What it does |
| --- | --- |
| `main.js` | Start-up, site search, frame loop, controls, views, benchmarks, API. |
| `tileSource.js` | The world config and generator, the tile pool, generation queue and telemetry, and CPU heights. |
| `patchTree.js` | Tile selection, the hole region rules, and stitch records. |
| `hole.js` | Lattice holes: shapes, touch and overlap tests, nearest point, cut cells. |
| `features/index.js` | The generator contract and the list of generators. |
| `features/gorge.js` | The gorge and its land bridge. |
| `features/openHole.js`, `features/noise.wgsl.js` | The empty hole; WGSL helpers for generators. |
| `carvedFeature.js` | One placed feature: its hole, the ground it is measured from, its meshes. |
| `patchFrame.js` | Precise positions around a point on the planet. |
| `insert/insertMesh.wgsl.js` | The mesher's shaders. |
| `insert/insertMesher.js` | Runs builds over several frames. |
| `insert/insertCubes.js` | Which cubes a feature can have surface in. |
| `insert/segmentPool.js` | The shared buffers all segments live in. |
| `insert/insertRim.js` | The rim's terrain vertices. |
| `insert/insertCheck.js` | The closed-mesh check across segments. |
| `holeIndex.js` | The hole index lists: a GPU build plus a CPU reference. |
| `labTerrain.wgsl.js` | The draw shader for terrain and insert: production vertex placement, the lab's shading and overlays. |
| `terrainDraw.js` | Pipelines and draw calls. |
| `gpuProfiler.js` | Device-wide pass timing. |
| `profilePanel.js` | The performance panel. |
| `flyCamera.js` | The fly camera in metres. |
| `carveLab.test.js` | Hole maths, selection rules, stitch records and index order against production, the rim, the frame, the gorge's limits, plus WGSL validation. |
