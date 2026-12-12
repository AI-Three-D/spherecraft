# Terrain geometry beyond the heightfield

Spherecraft's terrain is a heightfield: one height per point of a cube-sphere, generated per
quadtree tile and drawn as a displaced grid. That can't make vertical cliffs, deep ravines
with overhangs, caves or buildings. This plan adds them in three kinds of geometry:

1. **Subtractive.** A hole is cut into the heightfield and a mesh fills it, joined to the
   terrain without seams. It covers small features up to features of 128–256 m: undercut
   cliffs, ravines with leaning walls, arches, and cave entrances.
2. **Additive.** Meshes sit on the terrain without cutting it, the way the small rock
   props do: rock outcrops, cliff faces, overhangs.
3. **Buildings.** Procedural buildings first, authored ones later.

The quality bar is the volumetric cloud work: state of the art for a procedural engine, on
every detail tier. Rendering has little time to spare. Terrain generation has room. So the
work leans on generation and keeps draw cost close to today's.

Subtractive geometry comes first and is designed in detail below. Additive geometry and
buildings are preliminary notes for later.

## Constraints

- **The heightfield runs through more than the vertex shader.**
  - Tile data: height, normal, splat, climate and scatter are all 2D per tile.
  - LOD seam stitching. Terrain shadows reuse the grid.
  - `TerrainLightMap` is horizon-based, so it is 2.5D: no overhang can shade what's below it.
  - Ground materials are mapped in face-UV space.
  - About 34 height-texture reads in grass, props, actors and water.
  - Hydrology is a set of 2D fields.
  - Collision is a single scalar height.
- **Memory has to fit every tier.** Nominal allocation is about 2.2 GiB at default and
  about 250 MiB on Low (`docs/gpu-memory-profile-plan.md`). Dense voxels are ruled out:
  anything volumetric has to be sparse and near the camera.
- **No `discard` in the terrain shader.** It costs hidden-surface removal (AGENTS.md).
- **A point's height differs slightly between tiles.** A tile's fine detail is sensitive to
  rounding, and different tiles, or different shader modules, compute the same point
  differently (`advancedTerrainCompute.wgsl.js`, `sampleBaseHeightProcedural`). Seams are
  closed by sharing stored data, not by recomputing it. Production's stitching reads the
  neighbour's heights (`neighbourEdgeVertex`).
- **Tiles have 128 texels and 129 vertices.** Vertices interpolate between texels, and
  texel centres lie on the tile's edges.
- **The scale.** Planet radius 262,144 m. 128-segment tiles. 64 m leaf tiles at depth 13,
  with 0.5 m vertex spacing. Heights up to 5,000 m.

## Subtractive geometry

### The hole

A hole is a set of cells on one coarse **lattice**. The lattice spacing is a power of two
times the finest vertex spacing. It starts as a single config value (likely 8 m) and may
later depend on the feature's size. The rim runs only along lattice lines; there are no
angled segments.

At any depth whose cells are no wider than a lattice cell, a lattice cell is an exact
block of 2ᵏ × 2ᵏ tile cells. So the hole is cut at that depth's own resolution, and its rim
consists of that depth's own vertices, with full detail. The coarsest such depth is the
feature's **carve depth**. Coarser than that, the hole isn't cut. Instead the feature
displaces the heightfield as an approximation (see [below](#beyond-the-carve-depth)).

### One depth for the whole hole region

Every tile whose **closed** footprint touches the hole makes its subdivision decision from
the hole's nearest point to the camera, not from its own centre. They all decide the same
way at every depth, so the region ends at one depth, D. Production's traversal
(`shouldSubdivideWithCenter`) only needs a different distance for these tiles.

- "Closed" matters. A rim can run exactly along a tile edge. The tile on the other side
  must then be at depth D too, or normal stitching would move its edge vertices.
- The cost: a 256 m hole at the finest depth forces about 5×5 64 m tiles to full
  resolution, including its far side. A per-frame cap on fine-depth holes will be needed.
- A distance-based scheme with smoother transitions may come later. The first version
  splits by the nearest distance.

### Readiness gate

The region moves to a finer depth only when every tile it needs there is resident. Until
then it keeps drawing the previous depth. Production instead falls back tile by tile to
ancestor data (`preferCompleteMaterialLayers`). Inside a hole region that fallback would
put a coarser rim next to the insert, so the region has to switch as a whole.

This gate is the main change to the streamer. The lab implements it (`carve_lab/patchTree.js`).

### Cutting the terrain: index lists

Terrain draws all tiles as instances from one shared `uint16` index buffer with
`drawIndexedIndirect`. The vertex shader derives each vertex's grid position from
`vertex_index`. A tile that contains part of a hole gets its **own index list**: the same
cells in production's strip order, with each removed cell's two triangles written as
degenerate.

- The vertex shader, the vertices and the stitching don't change.
- No `discard` and no collapsed vertices.
- About 192 KiB per cut tile, built once per tile per depth by a compute pass.
- Cut tiles draw in their own bucket. A compacted list, with the removed cells left out,
  is an option if the degenerate triangles ever show up in profiles.

### The insert

Each hole has **one insertion mesh** per depth (not one per tile). Its boundary is exactly
the rim's vertices at that depth.

- **The rim joins by reference.** The insert's rim vertices store a reference, not a
  position: a hole tile and a grid vertex in it. The insert's vertex shader resolves a
  reference through the terrain's own vertex path: the same height texels, the same
  `getCubePoint`, the same camera-relative maths. It should be drawn from the terrain's
  shader module (a second entry point), so both sides round alike. The lab has to confirm
  this produces no cracks. The fallback is a small compute pass that writes the rim
  positions once for both draws.
- **Interior vertices carry their own positions.** They come from a 3D carve shape: the
  heightfield as a signed distance, plus the feature's carve. Its LOD chain is built per
  depth.
- **The carve fades out before the rim.** It is zero for at least one lattice cell inside
  the rim, so the insert's outer band is plain terrain and the outline doesn't show.
- **Meshing.** Surface Nets or dual contouring, zipped onto the fixed rim band. This is
  the riskiest part. But it runs once per feature per depth, on the GPU where we control
  every value, not at draw time.
- **Shading.** The insert looks up the terrain's materials (splat, climate, normal)
  through each point's sphere direction, so its shading continues across the rim. Walls
  blend to triplanar mapping by slope.

### Beyond the carve depth

Coarser than the carve depth, the feature displaces the heightfield instead. The plan is to
apply that displacement **at every depth**, not only coarse ones:

- There is then one height function, so there's no second version to keep consistent.
- Inside the hole the heightfield isn't drawn, but its data still feeds `TerrainLightMap`,
  placement masks and collision. With the displacement applied, they see a plausible
  surface instead of the uncarved one.

The approximation is the carved shape's uppermost solid surface at each point, smoothed.
The insert's coarsest version is meshed against the same surface, so the switch at the
carve depth doesn't pop.

### Other systems

- **Vegetation and props.** Hole masks in the tile outputs keep grass, trees and props out
  of holes.
- **Water.** Water stays on the base heightfield.
- **Collision.** A query service reads back the displaced surface and the inserts around
  the player. The game has no ground collision today, so this replaces nothing.
- **Lighting.** Occlusion under overhangs needs either per-feature analytic occlusion or a
  3D-aware replacement for `TerrainLightMap`. Cascaded shadows (off by default today)
  matter for ravines.

## Additive geometry (preliminary)

These are rock meshes placed on the terrain: outcrops, cliff faces, overhangs. They are
like the existing rock props (`RockGeometryBuilder.js`: displaced icospheres of up to 320
triangles, fading to billboards), but in a different class. A 40 m outcrop is seen from
kilometres away and forms the skyline. Notes so far:

- **Placement is world data.** It is one deterministic function of position and seed, read
  by the generator, the mesh streamer and collision.
- **Hide a rough version in the heightfield.** The generator raises the heightfield to a
  slightly shrunken version of each outcrop's shape. Up close the mesh covers it without
  z-fighting. Far away the mesh LODs morph down to that shape and drop out, so the
  silhouette stays roughly right. `TerrainLightMap` then sees outcrops as part of the land.
- **The contact.** The generator paints rock and scree around each placement and keeps
  vegetation off it. The rock shader blends to the terrain's colour and normal near the
  ground.
- **The meshes.** A library of procedural variants per rock type (layered sandstone,
  granite, columnar basalt), meshed from 3D shapes, simplified into LOD chains with baked
  AO. They are instanced with rotation, scale and a world-space detail material. Large
  cliffs are built from overlapping pieces, which gives overhangs naturally.
- **Rendering.** A GPU-driven instanced draw path with Hi-Z culling (building on
  `ForestHiZ`), shared with buildings.

## Buildings (preliminary)

Procedural first, authored later. Buildings sit on **terrain modifiers**: flatten, pad, cut
and ramp operations, placed from sparse lists instead of noise cells. Roads and
settlements will need the same modifiers. Buildings reuse the additive work's instanced
mesh path, placement and collision queries. Building grammars and interiors are their own
design topic.

## Phases

0. **Lab** (done, `carve_lab/`). A 4 km patch of the real planet with production tiles,
   production vertex placement and stitching, the hole region rules, hole cutting by index
   lists, and device-wide GPU profiling with benchmarks.
1. **Hole studies in the lab.**
   - Lattice spacing against feature size.
   - The cost of equal depth (tile counts, generation bursts when the region switches).
   - How visible the region's depth switch is.
   - A cap on fine-depth holes.
2. **The insert in the lab.**
   - Carve shapes (undercut cliff, leaning ravine wall, arch).
   - Rim-by-reference, verified crack-free from every angle.
   - GPU meshing and LODs per depth, with generation cost per feature and per depth.
   - Inserts drawn from the terrain shader module.
3. **Production integration.**
   - Hole region distance in `quadtreeTraversal.wgsl.js`.
   - The region readiness gate in `tileStreamer.js`.
   - The cut-tile bucket in `TerrainPass.js`.
   - Feature placement as world data.
   - The heightfield approximation in the generator.
4. **Integration with other systems.** Hole masks for vegetation, grass, water; collision
   queries; overhang occlusion; shadows.
5. **Additive geometry.**
6. **Buildings.**

## Measurements so far

On an Apple M1 Pro with Chrome headless and full-precision timestamps, at a mountain-side
site. Times are the sum of a tile's passes; generation ran one tile at a time with nothing
else on the GPU.

| Work | GPU time |
| --- | --- |
| Geometry outputs (height, normal, tile ids), any depth 8–13 | 2.9–3.3 ms per tile |
| ↳ the base height pass (`Tile terrain 0`) | 2.8 ms of that |
| Full production output set | 8.4–8.8 ms per tile |
| Hole index lists | about 0.013 ms per cut tile |

In the full output set the base height pass runs twice per tile. That's worth checking
separately. Rerun with `node tools/perf/carveLabBench.mjs`.

## Open questions

- Which carve shapes come first, and how are features placed (cell noise, regional fields,
  rules such as "a gorge deeper than X gets vertical walls")?
- Can features cross tile edges in the first version? Can they cross cube-face edges? The
  lab's patch stays inside one face.
- How far will the cap on fine-depth holes let a player see carved detail at once?
- Overhang lighting: is per-feature occlusion acceptable at first?
