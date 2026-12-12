# Carve lab

Standalone harness for subtractive terrain geometry (`docs/terrain-geometry-plan.md`). It
streams a small patch of the real planet with the production terrain generator, cuts a hole
into it on a coarse lattice, fills the hole with a generated mesh (a gorge with an optional
land bridge, or cliffs along a valley), and profiles the GPU work. It has no build step.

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
  (`quadtreeTraversal.wgsl.js`, here `patchTree.js`). A tile is drawn coarser until its four
  children are resident. Tiles that touch the hole are decided together with the segments
  that fill it (`insert/segmentCut.js`):
  - each segment goes by its own distance, and segments that touch differ by one depth at
    most;
  - on the rim, segments and the tiles on both sides have the same depth;
  - changes are made in batches that are drawn only when complete.
- **The landform.** Under **Landform**, a valley can be laid over the generated terrain. It is a
  stand-in for the erosion simulation's land shape and is made from data as coarse as that may be
  (`landform.js`): a grid of 128–512 m cells, side canyons and streams as lines. **Cliffs** is how much
  of the sides are walls rather than slopes, **Benches** how often a wall is split by one (0: all
  walls drop to the floor). **Place at view centre** puts a gorge where you look. `patchDepth=6` gives
  the patch 8 km.
- **Beyond the cut.** Where the hole is too far away to be cut, the heightfield is lowered to the
  feature's surface instead (`tileShaper.js`).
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
  segments of 64³ cells on the GPU, each at its own depth, joined to each other and to the
  terrain's own vertices at the rim. After a change, the old feature stays up until the new one is ready. When a setting can't be
  built, the generator adjusts it and says so under the HUD.
  - **Patch.** A rectangle, 48–512 m by 32–256 m, along x or y. **Trim to gorge** cuts only
    the cells the gorge needs.
  - **Gorge.** Width, depth, wall shape, undercut, meander, how diagonally it crosses the
    patch, and how long each end takes to reach full depth.
  - **Land bridge.** Position, width, thickness, arch, wear, flare and skew. Only where the
    gorge is at most 32 m wide and deep enough.
  - **Walls and floor.** Buttresses, gullies, scree and boulders.
- **Valley cliffs** (`?feature=cliffs`, which turns the valley on) puts rock where the landform has
  walls. The heightfield has the plateau, benches, floor and talus, and steep ramps for the walls. This
  cuts a strip of about 60 m along each wall, all in one hole, and fills it from the same surfaces.
- **Rock** is shared by all generators. **Theme** is brown and layered, or grey and massive.
  **From stored pieces** builds walls from four stored pieces of 128 × 104 m, picked, mirrored,
  cropped and joined, instead of computing the rock everywhere (`features/rockPieces.js`).
  - The **Empty hole** generator cuts without filling, in the shapes of `hole.js`.
- **Rocks** (`additive/`) stand on the terrain without cutting it: crags, tilted ledges, tors, low slabs
  with soil on top, from level to uneven, and loose blocks. Under **Rocks**, or by URL:
  - `?rocks=gallery` shows every piece of the library side by side, a row per kind.
  - `?rocks=scattered` places them on a mountain side: outcrops on slopes and where the land stands
    out, slabs on gentler ground.
  - Views **9** and **0** go to an outcrop and to a slab. **Check mesh** checks the library when no
    feature is drawn. The **Tile depth** shading shows levels of detail, **Insert** soil and rock.
- **The HUD** shows whether and where the hole is cut, what is being prepared, and the
  insert's segments by depth, triangles and memory.

Views: **Rim** sits beside the hole, **Grazing** is low across it, **From below** is under
the ground looking up through it, **Gorge floor** and **Land bridge** come from the
generator. Shading modes include faceted geometric normals, tile
depth, tile IDs, and **Cracks** (surfaces grey, everything else magenta: magenta seen from
above is a gap, or the edge of the patch), and **Segments** (a colour each). Overlays show triangles, tile edges (coloured by depth), lattice lines,
the rim and the tiles at the hole. **Show removed cells** draws the hole's cells as a translucent
ghost. **Draw undersides** turns off production's front-face culling, and **Mark
undersides** then colours surfaces seen from below. **Freeze selection** keeps the current
tiles and segments so you can fly around them.

**Cull to view** leaves out segments outside the view and draws the rest nearest first.
**Meshing (ms / frame)** limits GPU time for new segments, from measured costs. **Coarser at the
cut** lets segments and the tiles on the rim switch to coarser depths sooner than other terrain.

Under **LOD & streaming**, **Segment depths** replaces the distance rule for testing: one depth
everywhere, or **random**, which is finest around a few random points and falls off as steeply
as the rules allow. The **Tile depth** shading shows the result.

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
- `lab`: lab compute, such as `lab hole index`, `lab insert mesh`, `lab landform` and
  `lab feature in heightfield`.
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
- **Bench insert.** Builds the current feature's cores and shells 3 times at every depth whose
  tiles are loaded.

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
| `feature` | `gorge` (default), `cliffs`, or `open`, the empty hole. |
| `theme`, `stored` | Rock theme (0 brown, 1 grey); 1 for walls from stored pieces. |
| `patchLength`, `topWidth`, `bridge=0`, ... | Any control of the generator, by its key in the generator's `sections` (`holeX`, `holeY` and `shape` for `open`). |
| `landform=valley`, `landDepth`, `landCell`, ... | The landform, and its controls by their keys in `landform.js`. |
| `rocks`, `rockTheme`, `rockOutcrops`, `rockSlabs`, ... | Rocks (`gallery`, `scattered`), and their controls by their keys in `additive/rocks.js`. They switch the hole off unless `feature` is given, and scattered rocks choose the mountain site. |
| `lattice`, `hole=0` | Lattice spacing in metres; no hole at all. |
| `depths`, `depthSeed` | 0 by distance, 1 random, else one depth for all segments; the random seed. |
| `batch` | Changes of depth per batch. |
| `inflight` | Tiles generated at once. |
| `meshMs`, `pieces` | GPU milliseconds for meshing per frame, and the most pieces. |
| `rockScale` | How much sooner the cut's tiles and segments get coarser (1.5). |
| `layers` | Pool size. |
| `dpr` | Pixel ratio. |

`window.carveLab` exposes:
- the world, tree, pool, streamer, profiler, camera, selection and hole;
- `feature`, `mesher`, `segmentPool`, and `insert` (the pieces being drawn);
- `setLandform({ landShape: 1, landDepth: 200, ... })`, which generates the tiles again;
- `setFeature({ topWidth: 40, ... }, 'gorge')`, `setHole({ lattice, ... })`,
  `placeHole('camera'|'view')`, `goTo(view)` and `settle()`;
- `checkInsert()`, `checkRocks()` and `countGaps()`;
- the benchmarks.

## Files

| File | What it does |
| --- | --- |
| `main.js` | Start-up, site search, frame loop, controls, views, benchmarks, API. |
| `tileSource.js` | The world config and generator, the tile pool, generation queue and telemetry, and CPU heights. |
| `landform.js` | The stand-in landform: its coarse data, the survey made from it, and the valley's surfaces (`VALLEY_WGSL`), which the heightfield and the cliffs share. |
| `tileShaper.js` | Changes tile heights after generation: the landform, and the feature in the heightfield. |
| `patchTree.js` | Tile selection and stitch records. |
| `hole.js` | Lattice holes: shapes, touch and overlap tests, nearest point, cut cells. |
| `features/index.js` | The generator contract and the list of generators. |
| `features/gorge.js` | The gorge and its land bridge. |
| `features/cliffs.js`, `features/cliffLines.js` | Rock walls for the landform's valley; the lines they stand on. |
| `features/rock.js`, `features/rockPieces.js` | Rock themes for all generators; stored pieces of wall. |
| `features/openHole.js` | The empty hole. |
| `features/noise.wgsl.js`, `features/noise.js` | WGSL helpers for generators; the same noise on the CPU. |
| `carvedFeature.js` | One placed feature: its hole, the ground it is measured from, the pieces built for it. |
| `patchFrame.js` | Precise positions around a point on the planet. |
| `insert/insertMesh.wgsl.js` | The mesher's shaders. |
| `insert/insertMesher.js` | Runs builds over several frames. |
| `insert/insertCubes.js` | Which cubes a feature can have surface in. |
| `insert/segmentPool.js` | The shared buffers all segments live in. |
| `insert/segmentCut.js` | Which segments and tiles are drawn at what depth, and batches. |
| `insert/insertCheck.js` | The closed-mesh check across segments. |
| `segmentCull.js`, `meshBudget.js` | Segments in view; pieces to mesh per frame. |
| `holeIndex.js` | The hole index lists: a GPU build plus a CPU reference. |
| `labTerrain.wgsl.js` | The draw shader for terrain and insert: production vertex placement, the lab's shading and overlays. |
| `terrainDraw.js` | Pipelines and draw calls. |
| `additive/rockShapes.js` | What each rock is made of: blocks that share bedding and joints. |
| `additive/rockField.wgsl.js`, `additive/rockMesher.js` | The field of a rock, with soil; its meshes at four levels of detail. |
| `additive/rockLibrary.js` | All pieces in shared buffers, and the closed-mesh check. |
| `additive/rockPlacement.js` | Where rocks stand, and how each is put on the ground. |
| `additive/rocks.js`, `additive/rockDraw.js` | Rocks around the camera and their levels; the instanced draws. |
| `gpuProfiler.js` | Device-wide pass timing. |
| `profilePanel.js` | The performance panel. |
| `flyCamera.js` | The fly camera in metres. |
| `carveLab.test.js` | Hole maths, selection rules, stitch records and index order against production, the rim, the frame, the gorge's limits, plus WGSL validation. |
