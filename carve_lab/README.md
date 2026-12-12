# Carve lab

Standalone harness for subtractive terrain geometry (`docs/terrain-geometry-plan.md`). It
streams a small patch of the real planet with the production terrain generator, cuts a hole
into it on a coarse lattice, and profiles the GPU work. It has no build step.

```sh
python3 server.py        # from the repo root
```

Open http://localhost:8000/carve_lab/index.html.

Drag to look · WASD fly · E/Space up · Q/C down · Shift ×6 · Alt ×0.15 · wheel scales
speed · 1–5 views of the hole · H hides the UI. Speed follows the height above the ground.
Nothing stops the camera going under the ground, so you can look up through the hole.

## What it shows

- **The patch.** One 4 km quadtree tile (depth 7) of the real planet, on a mountain side
  found at start-up. **New site** finds another one. Tiles are produced by production's
  `WebGPUTerrainGenerator` and `TileGenerator` from the game's world config, with
  production's geometry outputs, formats and tile size. They are copied into one
  texture-array layer per tile, as production's pool does.
- **Tile selection.** The selection follows production's screen-space error rule
  (`quadtreeTraversal.wgsl.js`) and adds the two hole rules under test:
  - **Equal depth.** Every tile whose closed footprint touches the hole decides from the
    hole's nearest point, so the whole region sits at one depth.
  - **Readiness gate.** The region only moves to a finer depth once all of its tiles there
    are resident.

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
- **The HUD** shows the depth the hole region wants, the depth it's ready at, and whether
  and where the hole is cut.

Views: **Rim** sits beside the hole, **Grazing** is low across it, **From below** is under
the ground looking up through it. Shading modes include faceted geometric normals, tile
depth and tile IDs. Overlays show triangles, tile edges (coloured by depth), lattice lines,
the rim and the hole region. **Show removed cells** draws the hole's cells as a translucent
ghost. **Draw undersides** turns off production's front-face culling, and **Mark
undersides** then colours surfaces seen from below. **Freeze selection** keeps the current
tiles so you can fly around them.

## Profiling

`gpuProfiler.js` times every compute and render pass on the lab's device, including the
generator's own passes, without changes to production code. It wraps `beginComputePass` and
`beginRenderPass` to add timestamp writes, and `queue.submit` to resolve and read them
back. Passes are named by their label, else their pipeline's label.

Pass categories:
- `generation`: terrain generation.
- `lab`: lab compute, such as `lab hole index`.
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
it waits for streaming to settle and saves a screenshot. Then it runs the benchmarks and
writes `out/carve-lab-report.json`. Lab URL parameters pass through. Environment variables
choose the views, presets and tile counts (see the script's header).

### URL parameters

| Parameter | Effect |
| --- | --- |
| `face`, `u`, `v` | Where the site search starts. Add `search=0` to use the point as is. |
| `slope` | The slope the site search prefers, in degrees (default 32). |
| `patchDepth` | Patch size: 7 is 4 km, 6 is 8 km. |
| `holeX`, `holeY`, `lattice`, `shape`, `seed`, `hole=0` | The hole. |
| `equalDepth=0` | Every tile picks its own depth, to compare against the rule. |
| `inflight` | Tiles generated at once. |
| `layers` | Pool size. |
| `dpr` | Pixel ratio. |

`window.carveLab` exposes:
- the world, tree, pool, streamer, profiler, camera, selection and hole;
- `goTo(view)`, `setHole({...})`, `placeHole('camera'|'view')` and `settle()`;
- both benchmarks.

## Files

| File | What it does |
| --- | --- |
| `main.js` | Start-up, site search, frame loop, controls, views, benchmarks, API. |
| `tileSource.js` | The world config and generator, the tile pool, generation queue and telemetry, and CPU heights. |
| `patchTree.js` | Tile selection, the hole region rules, and stitch records. |
| `hole.js` | Lattice holes: shapes, touch and overlap tests, nearest point, cut cells. |
| `holeIndex.js` | The hole index lists: a GPU build plus a CPU reference. |
| `labTerrain.wgsl.js` | The draw shader: production vertex placement, the lab's shading and overlays. |
| `terrainDraw.js` | Pipelines and draw calls. |
| `gpuProfiler.js` | Device-wide pass timing. |
| `profilePanel.js` | The performance panel. |
| `flyCamera.js` | The fly camera in metres. |
| `carveLab.test.js` | Hole maths, selection rules, stitch records and index order against production, plus WGSL validation. |
