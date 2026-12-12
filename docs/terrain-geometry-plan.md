# Terrain geometry beyond the heightfield

Spherecraft's terrain is a heightfield: one height per point of a cube-sphere, generated per
quadtree tile and drawn as a displaced grid. That can't make vertical cliffs, deep ravines
with overhangs, caves or buildings. This plan adds them in three kinds of geometry:

1. **Subtractive.** A hole is cut into the heightfield and a mesh fills it, joined to the
   terrain without seams. It covers everything from a 50 m ravine to the walls of a valley
   many kilometres long: undercut cliffs, leaning walls, arches, cave entrances. Features
   beyond 128–256 m need [segments](#segments-lod-for-large-features), which are not built yet.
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

### Depths around a hole

Tiles that touch a hole can be at different depths, together with the segments that fill it.
Three rules keep the two in step (`carve_lab/insert/segmentCut.js`):

- **Rim.** A segment on the rim has the depth of the tile it stands in.
- **Across the rim.** Where the rim runs along a tile edge, the tiles on both sides have the
  same depth. Otherwise normal stitching would move the rim's vertices on one side only.
- **At least the carve depth.** A hole is cut as a whole or not at all, so every tile that
  touches it (even at a corner) is at the carve depth or finer.

The last rule limits the size of a feature to what can be at the carve depth at once: about
2 km from the camera with an 8 m lattice. Cutting only the near
part is possible now that the rest can be [heightfield](#beyond-the-carve-depth), but is not done.

### Batches instead of a gate

Production falls back tile by tile to ancestor data while streaming
(`preferCompleteMaterialLayers`). At a hole that would put a coarser rim next to the insert.
So changes there are made in batches. A batch is a valid set of depths a few changes closer to
the wanted one. It is drawn only when all its tiles and segments exist, then all at once. A
seam never waits for one of its sides, and what is drawn is always closed. This is the main
change to the streamer.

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

Each hole is filled by segments, built by `carve_lab/insert/`. Their outer boundary is exactly
the rim's vertices.

- **The rim joins by reference.** The insert's rim vertices store a reference, not a
  position: a column, and which quarter around it the terrain keeps. The insert's vertex
  shader finds the tile drawn in that quarter and resolves the vertex through the terrain's own vertex function, from the
  same shader module. Both outputs are marked `@invariant`. The lab finds no gap pixels at
  any depth; production's terrain shader will need `@invariant` too.
- **A fixed grid.** The mesher is Surface Nets. Its columns are the terrain's vertices at that
  depth and its levels are fixed heights above the planet's radius.
- **The chain along the rim.** Rim columns carry the plain ground. Between two neighbouring
  rim vertices the surface therefore runs through one chain of cells: from the cell one
  vertex lies in, up or down to the cell of the other. The polygon between the terrain's
  edge and the chain is filled with a fan from the first vertex, and a second fan closes the
  cells around each rim vertex. This works on any slope; the steepest patch tested falls
  249 m across 192 m.
- **The carve fades out before the rim.** Generators leave the outer lattice cell alone,
  and the mesher forces plain ground on the rim and the columns next to it.
- **One shape for all depths.** A feature is measured from a smoothed ground read from tiles
  of one fixed depth. Detail too fine for a mesh's cells is left out, and thin parts (the
  bridge, a narrow gorge) are thickened to about 1.6 cells, so they survive at coarse depths.
- **Segments.** The grid is meshed in cubes of 64³ cells, a few per frame, all appending to
  shared buffers. Cubes repeat the vertices they share. Cells that hold surface are listed
  first and placed with an indirect dispatch. Cubes without surface are dropped.
- **Vertices** take 12 bytes. Positions are whole steps of 1/512 cell from the cube's corner, so
  the copies in two segments are the same number, and the shader places both from the same
  inputs. Indices are 16-bit.
- **Precision.** Positions are turned into metres relative to an anchor on the ground, through a
  formula without large cancelling terms (`patchFrame.js`), so they are not limited to the
  3 cm steps of float32 planet positions.
- **One pool.** All segments of all depths share one vertex buffer, one index buffer, and one
  record and one indirect draw each (`segmentPool.js`).
- **Shading.** The insert looks up the tile under each point. The lab uses this for the
  ground's normal and tile id, blended by how far the surface has moved from the original
  ground. Splat and climate would work the same way. Walls need triplanar materials; the
  lab's rock is procedural.

### Feature generators

A generator is a module that describes one kind of feature (`carve_lab/features/index.js`
has the contract). It supplies controls, the cells to cut, how deep and high it reaches, and
a WGSL function that says whether a point is rock or air. Meshing, LODs, the join, streaming
and the UI are shared. `gorge` is the first; `open` (an empty hole) has no mesh.

The **gorge** is a closed ravine on flat or rolling ground, in a rectangular patch of any
length and width. Its plan (centre line, width, depth) is computed on the CPU once and given
to the shader as a table, so the cut, the mesh and the views agree. A **land bridge** is
allowed up to a 32 m span where the gorge is deep enough. It is at least a tenth of its span
thick. The generator clamps what doesn't fit and says why.

### Segments: LOD for large features

*Built in the lab.* Each segment has its own depth, by its own distance.

**Segments are cubes, not tiles.** A 600 m cliff stands in one or two 64 m tiles, but its
foot and its rim can be 600 m apart from the camera's point of view. So space is split in
height too: an octree lined up with the tile quadtree. A segment is a cube of 64³ cells, so
four of them cover a tile's footprint, and only cubes that can contain surface exist. The
number of segments follows the rock's area, not the volume or the size of the feature.

**A core and a shell.** Segments that touch, even at a corner, differ by one depth at most.
Each is two meshes:

- The **core** involves only cells 1 to 62. It depends on nothing outside the segment.
- The **shell** is the rest, with the seams. It depends on which of the 26 neighbours are
  coarser, equal or finer, and is built for that combination.

**Seams close by three rules.**

1. *The coarsest field wins.* A sample that touches a coarser segment takes that segment's
   field: its value where the coarse grid has a sample, the average of the coarse samples around
   it elsewhere. The field itself differs by depth, because each depth leaves out detail it can't
   carry and thickens thin parts. Without this rule the two sides would disagree about which
   points are rock, and no stitching could close the gap.
2. *The finest segment builds.* Each grid edge the surface crosses gives one polygon through the
   cells around it. The finest segments around the edge are the candidates, and a fixed order
   picks one. So a coarse segment leaves out what a finer neighbour builds, and its shell does
   depend on finer neighbours too.
3. *Copies are exact.* A shell computes the neighbours' vertices it needs, the coarser ones on
   the coarser grid, through the same code and from the same numbers as their owner. Positions
   are whole steps of 1/512 cell, and two steps are one of the coarser segment's.

Equal neighbours are the same case with nothing coarser.

**Still to do for landforms of many kilometres:**

- The reference ground is a grid measured per feature. It has to be one function for the whole
  world (the generator's height without its fine detail).
- A landform much larger than about 16 km needs several anchors, and two segments that share a
  vertex must then use the same one for it.

**At the rim** the terrain tile and the segments on the rim have the same depth, decided from
the tile's distance. On steep ground one tile's rim can span
several segments on top of each other, which must then all have the tile's depth. A rim vertex next to a coarser *terrain*
tile follows that tile's stitching, because it goes through the terrain's vertex function.

**One depth apart at most.** Production's traversal has no such rule. If a cube splits when it
is nearer than *k* times its size, *k* ≥ √3 guarantees it. A cube is half a tile, so production's
threshold gives about 3.7 at 1440 pixels height and 2.0 at 800 (75° field of view). The rim rule
can still force exceptions, so the cut enforces it.

**Popping** is milder than with one depth, because only a few segments change at a time and at
about the same pixel size. It has not been judged in motion yet. If it still shows, vertices can slide to the coarser surface over distance, where
both depths have the same topology.

#### Alternatives considered

- **A hierarchy of small triangle clusters** (as in Nanite). This is the better LOD mechanism
  for a finished mesh: finer-grained, no seams, any topology. But it is built upwards from the
  finest mesh, and a 10 km valley at 0.5 m can't exist all at once. It fits the *library
  pieces* of the additive work, which are finite and reused. Keep it for those.
- **Walls as heightfields on their side.** A wall's own grid follows the cliff and its height
  texture pushes outwards. It needs about a fifteenth of the memory per triangle and reuses
  tile LOD and stitching. But it can't do arches, caves or pillars, and the grids have to meet
  at every side canyon. It is the fallback if long plain walls cost too much as segments.
- **Small features only, with heightfield between them.** This needs no new LOD at all, but
  puts a ceiling of about 200 m on any continuous cliff. Mixing with heightfield is still
  right, as [composition](#large-landforms) rather than as a way around LOD.
- **Transition meshes per side** (as in Transvoxel). This is the same idea as the shell, with
  a variant of the whole segment for each combination of coarser sides.

### Large landforms

*The first large landform is [built](#the-valley-in-the-lab). The rest is design.* The targets are a valley in the gorge's style at the scale of the Grand
Canyon or Yosemite, then many other shapes.

**The heightfield carries the landform; replacement meshes carry the cliffs.** A valley's
plan, its depth and its floor are a change to the height function. Only the bands where the
land is steeper than a heightfield can show are replaced:

```
plateau (heightfield) │ cliff band (mesh) │ bench or floor (heightfield) │ cliff band │ plateau
```

- **Cost.** The replaced area follows the length of the cliffs, not the area of the valley.
- **Everything else keeps working.** Grass, trees, rivers and lakes live on the benches and
  the floor, and they need a heightfield.
- **Distance.** From far away the valley is still there, because the heightfield has it. The
  switch only adds overhangs and sharp edges.

With an 8 m lattice the cut reaches about 2 km from the camera (at 800 pixels height). A view
across a canyon is ten times that. Range grows with the spacing, so large cliffs should use a
32 m lattice (about 8 km) or 64 m (about 16 km), and small features keep 8 m.

**Cliff bands are the main building block.** A band is a cliff along a curve on the ground,
with a height, a profile and a rock style. The curve can be open or closed:

| Landform | Built from |
| --- | --- |
| Mesa, butte | one closed band facing outwards, heightfield on top |
| Yosemite-like valley | one long band facing inwards, heightfield floor |
| Grand Canyon-like valley | nested bands with heightfield benches between, branching into side canyons |
| Escarpment, sea cliff | one open band, fading out at its ends |
| Gorge | two bands so close that they merge (what the lab has) |

**Irregular, multiple and hollow areas.** The cut is already any set of lattice cells. The rim
code handles rings and islands today (checked with a ring around a separate island at depths
9, 11 and 13; not yet meshed or drawn). What has to go is the bounding rectangle around each
feature, and segments remove it.

**One field, not many meshes.** Features that meet should not be separate meshes that need
joining. Every segment collects the features that reach into it and evaluates them together,
in order, as one field. A side canyon then opens into the valley, and an arch stands on a
cliff, without any special case. The area to replace is the union of what each feature asks
for. The generator contract changes to match: a feature receives the field so far and returns
it changed.

**Shape and rock style are separate.** The gorge's layers, joints and ledges are mixed into
its shape today. Split apart, every shape can be made in every rock:

- *Layered sandstone*: ledges, undercut soft beds, terraces. The gorge's current style.
- *Granite*: smooth high walls, vertical cracks, peeling slabs, rounded domes.
- *Limestone*: pale, pitted, with caves and towers.
- *Basalt*: columns, stepped flows.

The style belongs to the region, not the feature, so layers run on from one cliff to the next.

**Library.** Roughly in order of what each adds:

| Shape | Kind | New problem it solves |
| --- | --- | --- |
| Cliff band: mesa, escarpment | replace | hollow areas, tall walls |
| Valley with side canyons | replace + heightfield | scale, branching, nested bands |
| Alcove, cave mouth, natural arch | replace | features on a vertical surface |
| Spires, fins, hoodoos | replace, or instanced pieces | many thin parts at coarse depths |
| Dome, exfoliating wall | replace | granite style, smooth large surfaces |
| Sinkhole, slot canyon | replace | narrow and deep; mostly covered by the gorge |
| Outcrops, boulders, talus cones | additive | quantity |

**Abundance** should come mostly from the last row. Replacement features are unique geometry
that has to be generated and stored. Instanced pieces are generated once and placed thousands
of times. A few large replaced landforms with many instanced pieces around them will look
richer than many replaced features, at less cost.

**Where the landform comes from.** Not from this work. The heightfield's generation is being
rebuilt separately:

- An **offline erosion simulation** models millions of years and takes long to run. Its result
  is a coarse land shape, stored on disk.
- **Rivers are routed and lakes placed on that stored shape**, so today's river placement code
  will be largely replaced. Nothing here should build on it.
- The simulation's **starting point**, and the **meso and micro detail** on top of its result,
  stay procedural.

Large valleys should therefore come out of the simulation, with their rivers already in them.
This work adds the cliffs that a heightfield can't show. How the two connect is
[left for later](#integration-deferred).

**In the lab, a suitable location is taken as given.** The lab either finds a site that already
fits or shapes one itself with a simple height change on its own tiles. That change is a
stand-in for the real land shape. It only has to be good enough to build cliffs on, and it
won't move to production.

To keep the later connection open, cliff bands should depend on little: a curve on the ground,
the heights at the top and foot, and the reference ground. They should not care whether those
came from the lab's stand-in, the simulation or a hand-placed feature.

### What the erosion data could provide

*Proposals for the separate erosion work. None is decided, and none has been tested here.*

**What exists already.** The `erosion-rework` branch (looked at briefly at `bebf681`; experimental,
incomplete, and behind main) has an offline simulator in `tools/erosion-oracle`. It covers more
of the list below than expected:

| Wanted | In the simulator | In its export to the game |
| --- | --- | --- |
| 1. Rock layers | Yes. Hardness is a function of height in the rock (`h - uplift_total`): formations about 200 m thick, beds about 40 m (only on grids of 100 m or finer), gently tilted, the lowest third of each hard. Plateaus have a 150 m caprock. Hard rock erodes slower and stands steeper. | Only the hardness at the surface, not where the layers are |
| 2. River bed and the land beside it | Partly. A cell in a channel holds the bed height; the land beside it only shows in the next cell | Heights |
| 3. Rivers as lines | Downstream links on every level. Bed, width and depth along lines only in the finest windows | Yes, rebuilt from the drawn ground |
| 4. Loose sediment | Yes (`alluvium`) | No |
| 5. How recently a valley was cut | Not directly. Ages of mountain belts and plateaus are known | No |
| 6. Ice | Yes (`ice_flux`), with widened troughs | No |
| 7. Finer regions | Yes: windows at 64 m and 16 m | Yes |

The planet is simulated with 1024 cells along a cube face at its finest whole-planet level. That is
256 m on the 131 km planet it was written for, and 512 m on today's 262 km planet.

**The one thing to ask for** is therefore small: export where the layers are. That is
`uplift_total` with the tilt, and the layer thickness. `uplift_total` is already saved per
level; the other two are broad noise (30–40 km). With them, a cliff generator can tell which
layer is at any height, at any resolution. The noise should be stored, not recomputed in WGSL,
where it would have to match the simulator's Python exactly.

The simulator does not make cliffs and need not. It limits slopes, so even hard rock ends as a
steep slope. Turning that slope into cliffs and benches is this work's part.

**Natural places** for mesas and canyons are its plateaus: blocks 8–20 km across on about a
thirtieth of the land, whose edges are cut by canyons.

**A conflict to expect:** its export to the game adds gullies to every slope above 4 %. They would
have to be left out where a cliff band replaces the slope.

**Assume the stored land shape is too coarse to show a cliff.** Its resolution is configurable,
but much larger planets are planned. On today's planet (262 km radius), one 16-bit value per
cell takes about 13 MB at 512 m cells and 200 MB at 128 m. Four times the radius is sixteen
times that. So the simulation should store smooth things from which sharp lines can be worked
out, not the sharp lines.

The reasoning behind the list:

1. **Rock layers, shared with the simulation.** The most useful item. Hardness is a function of
   position and height *within the rock*: hard and soft beds of varying thickness. The
   simulation and the cliff generators call the same function, so it needs no storage. What is
   stored is how far the layers have been lifted, tilted or folded at each point, which is
   smooth and survives coarse cells.
   - **Cliff lines follow from it at any resolution.** A cliff is where the land's surface
     crosses a hard layer. Both are smooth, so their crossing is a sharp curve even inside one
     cell. Meso detail in the height makes it irregular.
   - **Coarse slopes become steps.** Inside a cell the height is redistributed: steep through
     hard layers, gentle through soft ones. Plateau and river heights must stay where they are,
     or the routed water no longer fits.
   - The wall's colours and ledges come from the same layers.
   - The simulation has to let hard rock stand steeper and erode more slowly, or the
     layers leave no trace in its result.
2. **Two heights where a river has cut down**: the river bed and the land beside it. A 200 m
   canyon doesn't show in the average height of a 512 m cell. With both heights and the
   river's line, the canyon can be rebuilt at any width.
3. **Rivers as lines**, with bed height and catchment area along them. Lines don't depend on
   the cell size, and canyons and side canyons can follow them.
4. **Thickness of loose sediment.** It tells flat valley fill from bare rock, and where scree
   collects.
5. **How recently a valley was cut**: young ones are narrow with steep walls, old ones wide
   with debris at the foot.
6. **Where ice flowed, and how thick**, if glaciers are simulated. It separates a Yosemite
   (wide floor, high walls, hanging side valleys) from a river canyon.
7. **Finer runs for chosen regions**, started from the coarse result, for a few landmark areas.
   An addition, not something the rest should depend on.

The first two matter most, because they change what the simulation computes. The first is
there. The second matters for canyons narrower than a cell.

**The lab can test this before the simulation exists.** Its stand-in landform should be stored
the way the simulation would store it: a coarse grid (256–512 m) of heights, river bed heights
and layer offsets, plus a river line. Its layers should have the simulator's proportions:
formations of about 200 m with a hard third, beds of about 40 m inside them, and a 150 m
caprock on plateaus. If convincing cliffs can be built from that, the real data can be coarse
too.

**First result.** The lab's valley (`carve_lab/landform.js`) is stored this way: heights and layer
offsets on a grid, rivers and side canyons as lines with a bed height. It is 300 m deep with a
500 m floor.

- **From 256 m cells** the layers give continuous steep bands and benches along both walls, where
  cliffs can stand. The old surface and the valley floor keep their heights.
- **From 512 m cells** the floor and most of the benches are lost. The valley is only about three
  cells across. As a rule of thumb, a valley should be at least five cells wide, rim to rim.
- **Side canyons survive at both sizes**, because they come from lines. They are about 30 m wide
  at the bottom. This is the strongest argument for storing rivers as lines with bed heights.

The bed height in the lab is simply the valley's depth, and noise supplies the meso detail. Real
data will be less tidy.

### Rendering budget

The target is **1–1.5 ms** for all such geometry in production. Optimization comes later, but
these numbers decide how segments should be laid out now.

- The default gorge's 267,000 triangles cost about 0.5 ms on an M1 Pro before shading any
  pixels. At that rate 1 ms buys roughly half a million triangles and no shading.
- A wall seen at today's 2–4 pixels per cell needs on the order of 0.5–1 million triangles in
  view for a large valley (estimate). So it has to come down by two to four times.
- Filling the screen with rock costs far more than the triangles: 6.6 ms in the gorge, about
  3.6 ms of it the lab's procedural relief.

The large savings, in the order they are likely to matter:

1. Real rock materials from textures instead of noise per pixel.
2. Culling segments by view and by what hides them. Canyon walls hide a great deal.
3. Larger cells in pixels on rough rock, with the lost detail in normal maps.
4. Fewer vertex shader runs: indices in an order that reuses vertices.

Compact vertices are done, and segments sit in shared buffers with one indirect draw each,
ready for GPU culling. There should be no drawing pipeline per feature.

### Beyond the carve depth

*Built in the lab (`carve_lab/tileShaper.js`). How production does it is
[deferred](#integration-deferred).*

Coarser than the carve depth, the feature changes the heightfield instead: to its uppermost
solid surface at each point, averaged over the texel. A gorge narrower than a texel becomes a
shallower dent instead of a trench that comes and goes.

- **Two heights per tile.** The *ground* is the land without the feature. Features are measured
  from it and meshed against it. The *height* is what is drawn. So the mesher never sees its own
  hole, and changing a feature needs no new tiles. This costs a second height and normal texture.
- **Only where it shows.** The lab changes tiles down to the carve depth. While a hole isn't cut
  yet, tiles on it stay no finer than that, so the heightfield version stands in until the mesh
  is there. Production needs the change at every depth, because the data inside the hole still
  feeds `TerrainLightMap`, placement masks and collision.
- **The switch** is from 16 m texels to a mesh of 8 m cells, about 2 km away with an 8 m lattice.
  Place, size and colour match. The outline sharpens. It has not been judged in motion.

### Other systems

- **Vegetation and props.** Hole masks in the tile outputs keep grass, trees and props out
  of holes.
- **Water.** Water stays on the base heightfield.
- **Collision.** A query service reads back the displaced surface and the inserts around
  the player. The game has no ground collision today, so this replaces nothing.
- **Lighting.** Occlusion under overhangs needs either per-feature analytic occlusion or a
  3D-aware replacement for `TerrainLightMap`. Cascaded shadows (off by default today)
  matter for ravines.

## Additive geometry

Rock meshes that stand on the terrain without cutting it. They are like the existing rock props
(`RockGeometryBuilder.js`: displaced icospheres of up to 320 triangles, fading to billboards), but in a
different class: a 40 m outcrop is seen from kilometres away and forms the skyline.

### Foundations in the lab

*Built (`carve_lab/additive/`), but the rocks themselves missed the goal: too small, and they look man-made. See the
[follow-up](#follow-up-large-natural-formations).* Rock outcrops for mountains, and low slabs with soil on them.

- **A library of pieces**, each meshed once and drawn many times. 29 pieces: 7 crags (beds standing on end),
  8 ledges (tilted beds in steps), 4 tors (rounded piles), 6 slabs from level to uneven, 4 loose blocks.
- **A rock is a few convex blocks** that share the directions of one bedding and two sets of joints. That makes it
  look like one piece of rock that broke, rather than a pile. Beds, cracks and roughness are added to the field.
- **Sharp edges without teeth.** The mesher is Surface Nets, with each vertex moved to where the surface's tangent planes
  around it meet. It is affordable because pieces are built once.
- **Occlusion** is measured in the field and stored with each vertex.
- **Slabs** are plates about 1–4 m high. Soil lies on them as a mound that stops short of the edge, so the rock's rim
  shows, and higher plates stand out of it. How much of a vertex is soil is stored: this is where trees can go later.
- **Placement** is a deterministic function of place, seed and the land's shape. Rocks come in fields with bare land between.
  The strike is shared over about a kilometre, so beds line up from one outcrop to the next. Loose blocks lie below.
- **The contact.** Each rock keeps the ground's heights over its footprint (8 × 8). The foot of the mesh, with a low bank of
  earth around it, slides up or down to the ground in the vertex shader. Below the ground a rock goes straight down, so
  only the earth changes shape. Near the ground the colours and the normal are the terrain's.
- **Levels of detail**: 120, 60, 30 and 15 cells along the longest side, chosen by the size of a cell on screen.

**Measured** on an M1 Pro at 1280 × 800:

| | |
| --- | --- |
| Library | 116 meshes, 2.5 million triangles, 42 MiB. All closed except at the bottom, in the ground |
| Scattered, 1,400 m around the camera | about 4,300 rocks; 440–990 in view, 1.0–1.1 million triangles, about 50 draws |
| Choosing what to draw | 0.5 ms CPU per frame |
| Drawing | about 5 ms. The same with 0.5 or 1.4 million triangles, so it is the lab's procedural rock shading |

### Follow-up: large, natural formations

*Feedback on the foundations, and the direction for next time. Not built.*

**Feedback:**

- **Too small.** Rocks of this size could be made with the streamed props. This mechanism is for bigger features. The smallest
  should be about the size of the slabs, the largest huge formations of 50 to more than 100 m.
- **They look man-made.** The piles are rectangular, as if someone had stacked them. Looking natural was the whole point.

**Why they look stacked** (from the code):

- Every block is a box: three pairs of nearly parallel faces, turned by only a few degrees, with some corners cut off
  (`block` in `rockShapes.js`). Ledges are rows of such boxes on top of each other, like masonry. Tors are columns of them.
- Blocks in one rock are of similar size, and each is whole. Real outcrops have a few large masses and much small breakage.
- The shape is *put together from parts*. A natural outcrop is what is left of one mass after weathering.
- Detail is added evenly. Nothing depends on where water runs, what is sheltered, or which beds are soft.

**Why they are small.** A rock is one grid of 120 cells along its longest side. At 100 m a cell would be 0.8 m, too coarse up close.

**Direction** (proposals, to be discussed before building):

1. **Start from one mass and take away.** A large, irregular body with a clear overall form: a ridge, dome, fin, tower, leaning
   slab or arch. Then weather it. Soft beds retreat and leave overhangs, joints open into clefts and gullies of very different
   depth, corners round off more the more exposed they are, parts break away and leave fresh faces. Bedding and joints *guide*
   the breakage, but no block should be readable as a box.
2. **Three scales at least**, each with its own shapes: the form as a whole (50–100 m), masses and clefts (5–20 m), breakage
   (0.5–3 m). Large quiet faces next to broken parts.
3. **Sizes.** From about 15–35 m (slabs) to 50–100 m and more. Few of each kind, and each worth walking to. Smaller outcrops
   and loose blocks go to the streamed props, so that the large forms don't stand alone.
4. **Detail that holds up at 100 m.** Two candidates:
   - *Segments*, as for the holes: cubes at their own depth, built near the camera. Most of it exists and any size works. Nothing has
     to be joined to the terrain's vertices, as the formation only stands in the ground. It is unique geometry, stored per place.
   - *Library pieces made of several grids*, instanced. Cheaper to repeat, but large forms are recognised when they come again.

   Segments look like the better fit for the largest, and instancing for slabs. Try one large formation with segments first.
5. **Part of the land.** The heightfield rises towards a large formation, with talus and bare rock around it, so that it grows out of
   the mountain. It should follow the mountain's shape (a ridge continues a ridge).
6. **Slabs** keep their idea, soil and later trees on top, but with irregular outlines, worn edges and sides that vary in height.

**Order:** one large formation, about 80 m, on the mountain site. **It is reviewed for shape alone**, in plain shading, before there
are variants, placement rules or materials. Then a second of a different kind, then slabs, then placement.

**How to judge it.** From 300 m the outline should be recognisable and not repeat. From 50 m no boxes, rows or even spacing should
be visible. From 5 m there should still be detail. Check randomly picked viewpoints at eye level.

**What can be kept from the foundations:**

- Placing vertices where the tangent planes meet, for sharp edges without teeth; and occlusion stored per vertex.
- The foot that follows the ground, and colours and normals that blend into the terrain.
- Soil as part of the field, with its share stored per vertex.
- Deterministic placement with a shared strike; instancing and levels of detail, for slabs and repeated pieces.
- The gallery, the checks and the views in the lab.

The blocks in `rockShapes.js` should be replaced, not tuned.

**Still open from the foundations:**

- Materials from textures instead of noise per pixel.
- Levels of detail switch at once. Fading needs a way without `discard` in front of hidden surfaces.
- *A rough version in the heightfield*: a slightly shrunken version of the shape, so that the mesh can drop out far away and
  `TerrainLightMap` sees it as part of the land.
- Trees on slabs: places to plant, from the soil stored with the vertices.

### Later

- **Placement is world data**, read by the generator, the mesh streamer and collision alike.
- **Rendering.** GPU-driven draws with Hi-Z culling (building on `ForestHiZ`), shared with buildings.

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
   - The cost of equal depth, how visible the region's switch is, and a cap on fine-depth
     holes: dropped, because segments replace the region rule.
2. **The insert in the lab.**
   - Done: the gorge with an optional land bridge, rim-by-reference, GPU meshing with a LOD
     per depth, inserts drawn from the terrain shader module, plug-in generators.
   - Next, each step usable by itself in the lab:
     1. **Segments at one depth.** Done. Cubes on a fixed grid, the chain join at the rim,
        12-byte vertices, shared buffers. The gorge looks the same. Every mesh tried was closed
        across segments (82 with different settings, plus steep mountain sites), and 108 views
        showed no gaps.
     2. **Segments at mixed depths.** Done. Every mesh tried was closed: 88 with random depths
        falling from finest to coarsest as steeply as allowed, over six shapes and five lattice
        spacings, 25 on mountain sites, and 21 caught in the middle of a fly-through.
        108 views with three mixes of depths showed exactly the same empty pixels as without
        the hole.
     3. **A stand-in landform in the lab's heightfield.** Done. A valley made from coarse data
        ([first result](#what-the-erosion-data-could-provide)), and the gorge as a change to the
        heightfield beyond the carve depth, seen here from 3 km. Meshes were closed on the
        plateau, over the edge, on the walls, on the floor and across a side canyon, 18 in all
        with random depths included. 40 views straight down showed no gaps between tiles.
     4. **[A larger valley](#the-valley-in-the-lab).** Done, in a second version: walls in narrow strips, as one hole.
     5. **[Variety and 3D shapes](#follow-up-variety-and-shapes-a-heightfield-cant-show)** in the valley. Later, after the additive foundations.
     6. **The library**, one shape or style at a time, starting with the mesa (a closed band with
        heightfield on top).
3. **Production integration** and
4. **Integration with other systems.** Both [deferred](#integration-deferred).
5. **Additive geometry.** [Foundations in the lab](#foundations-in-the-lab) done. Next: [large, natural formations](#follow-up-large-natural-formations).
6. **Buildings.**

### The valley in the lab

*Built (`landform.js`, `features/cliffs.js`, `features/cliffLines.js`, `features/rock.js`). This is the
second version.* A 4 km valley with side canyons, in a brown layered and a grey massive theme.

**The heightfield carries the landform; the mesh only its walls.** The valley's side is three
surfaces, plateau, bench and floor, with a wall on a line between each two.

- The lines are contours of how far down the side a point is. How far apart they are varies along the
  valley. Where they meet it is **one wall from the plateau to the floor**. The bench's height varies too.
- The heightfield shows a wall as a ramp 20 m wide. The mesh replaces a strip of about 60 m around
  the line: below the plateau and behind the upper wall, or below the bench and behind the lower wall, or
  below the floor. Both sides evaluate the same surfaces (`VALLEY_WGSL`).
- **Talus** lies at the foot of walls. It is part of the surfaces, so it runs from the mesh into the heightfield.
- **A wall ends by getting lower.** Its surfaces sink into the slope over some 200 m.
- Anything steeper than about 45° is meshed, or not made.

**What was wrong with the first version** (worth knowing for other features):

- *Teeth* came from detail and edges narrower than the mesh's cells. Band-limiting by wavelength is not
  enough: the transitions inside a detail (a ledge's edge, a crack) also have to take at least one and a half
  cells, and corners have to be rounded by about two and a half cells.
- *Fading a cliff by blending two unrelated fields* makes folds and bare wedges. Change the shape's dimensions instead.
- *Walls derived from periodic rock layers* give the same steps everywhere.
- *Slopes of 60–70° in the heightfield* are jagged at every depth.
- A closed mesh says nothing about how it looks. Views at randomly picked points along the walls, at
  eye level, found most of the faults that chosen views had hidden.

**Walls** have buttresses with clefts between them, uneven steps at soft beds (`wallSteps`), alcoves and a
broken rim. **Rock** themes are shared with the gorge. **Stored pieces** (`features/rockPieces.js`, off by
default) are the reusable segments: four maps of 128 × 104 m, picked, mirrored, cropped by layer and joined.
They were 4–11 % cheaper than computing the rock in the first version, so their use is for shapes made by hand or
too expensive to compute per point.

**Measured** on an M1 Pro at 1280 × 800, near the tallest wall:

| | |
| --- | --- |
| Triangles | 2.4–4.6 million at all depths, 0.5–2.8 million in view. Up to 8 million with a 500 m deep valley |
| Terrain pass | 7–10 ms with the lab's shading |
| Choosing depths | 1.2–1.3 ms CPU per frame |
| Meshing | about 2 ms per piece of the finest depths: four times the first version's, because the surfaces take some 60 reads of the survey per sample. 1.6 ms per frame (median) while flying at 25 m/s, 9 ms at worst |

**Checked:** 11 meshes (five landforms, both themes, two lattices, six random mixes of depths) were
closed. 25 views straight down, of a million pixels each, had one gap pixel in all. Its cause is not known.

**Open:**

- **Triangles** are still about 1–6 times the target in view.
- **Meshing cost.** The surfaces depend only on the place, not the height: work them out once per column.
- On shaded walls next to sunlit talus the contact still looks slightly frayed, and thin ledges glitter. No
  shadows or antialiasing in the lab.
- Distant walls lose their small relief at once from 4 m cells on.
- **Culling by what is hidden**: not built. With whole-cube bounds a depth pyramid culled 0–16 % beyond the view test in the gorge.
  It needs two passes in production: a segment that appears one frame late is a hole in the land.
- One feature at a time; a gorge and cliffs can't share a cut. Valleys larger than about 4 km need sections.

### Follow-up: variety, and shapes a heightfield can't show

*Agreed direction for later, not built. The additive geometry's foundations come first.* The second version of the valley is
better but not good enough: drops are too equal in height, protrusions too alike, and there is little that needs a mesh
at all. The goal is vertical drops, overhangs, small caves and hollows, and rock arches, and above all
**a lot of variation in shape and proportions**.

**Decided:**

- The look ranges from realistic to slightly exaggerated. An arch of about 100 m is the upper limit.
- Hollows are large enough for the player to walk into. They don't need to be 30 m deep.
- No picture references for now.

**Why the walls look alike.** The drop is nearly a flat plateau minus a constant depth. The same noise, at the
same scale and strength, shapes every wall. And a wall is one offset from its line, at most 22 m: that can lean out a
little, but can't be an arch or a cave.

**1. Vary the large proportions** (`landform.js`).

- Relief on the plateau, and different rim heights on opposite sides of the valley.
- A floor that slopes and changes in width.
- Drops from about 40 to 400 m.

**2. Give stretches of wall a character** (`features/cliffs.js`). Stretches are 100 to 600 m long, of uneven length. Each
has its own scale and proportions, not just another seed, and runs into the next over some distance or at a corner:

| Character | Shape |
| --- | --- |
| Sheer | One vertical face, hardly any relief |
| Buttressed | Deep, with wide clefts |
| Overhanging | Leans out towards the top, or has large roofs |
| Broken | Collapsed, with blocks and much talus |
| Stepped | Ledges at uneven heights |

**3. Place real 3D features.** They are shapes of their own, added to or taken from the wall's field, not offsets of it:

- hollows and small caves, at the foot and on ledges. Those within reach have a floor and an entrance the player fits
  through. First guess at their depth: 5–15 m;
- overhanging roofs and deep alcoves;
- arches, mostly 10–40 m, rarely up to about 100 m;
- free-standing pillars, and fins.

Sizes vary widely within a kind, with a few large ones and many small. Quiet stretches between them keep them special.
The mesher takes any shape; the gorge's land bridge is an example. What is new:

- The cut has to widen where a feature needs room, and the bounds on where surface can be (`layers`) have to include it.
- Each segment should evaluate only the features that reach into it.
- Thin parts need thickening at coarse depths, as the land bridge has. Small openings close there.
- The heightfield version shows none of this, only the uppermost surface.

**4. Occlusion per vertex.** Hollows and roofs look flat without it. Sample the field a few times along the normal when a vertex is
placed, and store the result with the vertex. The rest of the lighting still waits.

**5. First fix the green sawtooth lines.** Probable cause, from reading the code and not yet confirmed: `featureMaterial` counts rock as land
near the height of the plateau, bench *or* floor, also where that surface isn't exposed. Ledges on a single wall then turn
green at the bench's height. Land is also stored per vertex, so its edge follows the triangles. Allow it only on the surface that
is exposed at that place, and decide grass per pixel from the slope.

**Order:**

1. The green lines.
2. One stretch of about 500 m with two or three characters, a few hollows, an overhang, an arch and occlusion. **It is reviewed
   before anything spreads to the rest of the valley.**
3. Large proportions and all characters along the valley, with rules for where features go.
4. Costs. Meshing already takes about 2 ms per piece, and features add to it. Work out the valley's surfaces once per column first.

**How to judge it.** At randomly picked points along the walls, at eye level and from across the valley, in both themes. No two
neighbouring views should look like the same wall, and most should show something a heightfield can't.

### Integration (deferred)

Connecting this to the rest of the terrain waits until the heightfield work has settled, and
may be outside the current work altogether. The lab experiments until then. Known so far:

- **Terrain streaming and drawing.** These don't depend on how heights are made:
  - One shared distance for rim tiles and their segments in `quadtreeTraversal.wgsl.js`, and
    at most one depth between neighbours there.
  - Batches around holes in `tileStreamer.js`.
  - The cut-tile bucket in `TerrainPass.js`.
- **Heights.** These depend on the new generation:
  - Where cliffs go: found in the stored land shape (steep, tall, long enough), or recorded by
    the simulation, or placed by rules.
  - The reference ground that features are measured from. The stored land shape is a natural
    candidate: it is the same at every depth and has no fine detail.
  - Features that change the land themselves, such as the gorge, and whether the water routing
    has to know about them.
- **Other systems.** Hole masks for vegetation, grass and water, collision queries, lighting
  under overhangs, shadows.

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

Insert meshing, default gorge (192 × 96 m patch, 30 m deep, with a bridge):

| Depth | Cell | Cores | Shells | Triangles | Mesh |
| --- | --- | --- | --- | --- | --- |
| 9 | 8 m | 1.6 ms | 2.5 ms | 1,204 | 0.02 MiB |
| 10 | 4 m | 7.8 ms | 6.8 ms | 4,406 | 0.06 MiB |
| 11 | 2 m | 8.8 ms | 9.8 ms | 17,026 | 0.2 MiB |
| 12 | 1 m | 14.7 ms | 11.5 ms | 68,004 | 0.9 MiB |
| 13 | 0.5 m | 65.8 ms | 49.9 ms | 276,588 | 3.4 MiB |

A piece takes about 1 ms at the finest depth. Shells hold about an eighth of the triangles but
cost nearly as much as cores, because their passes still run over the whole cube. That, and
cubes that turn out to be empty, are the first things to improve. Ten pieces are built per
frame by default.

A 512 × 256 m gorge, 70 m deep, at 800 pixels height:

| Camera | Triangles | Drawn |
| --- | --- | --- |
| All at the finest depth | 1.96 million | 24.6 MiB |
| From one end | 0.77 million | 9.5 MiB |
| From the middle | 1.55 million | 19.3 MiB |

The finest depth reaches about 130 m, half of this gorge, so the saving grows with the size of
the feature.

Lowering the heightfield to the gorge takes 1–3 ms per tile on average and up to about 8 ms, for
about five tiles, two per frame. It happens when the gorge changes or a tile arrives. Each texel
searches for the surface step by step, which is slow on a GPU and can be improved. The landform
takes 0.07 ms per tile.

Drawing at 1280 × 800: with the insert culled or off screen it costs about 0.5 ms. Seen from
the gorge floor, where it fills most of the screen, the terrain pass goes from 1.6 to 8.2 ms.
About 3.6 ms of that is the lab's procedural rock relief.

In the full output set the base height pass runs twice per tile. That's worth checking
separately. Rerun with `node tools/perf/carveLabBench.mjs`.

## Decided

- The gorge with an optional land bridge comes first.
- Features cross tile edges but not cube-face edges.
- Large features use real LOD per segment. They are not limited to small patches with
  heightfield between them.
- Replacement areas can be irregular, in several parts, and hollow with heightfield inside.
- The goal is a library of shapes. A large valley is the first big one, made of several patches
  with heightfield between them, in a brown and a grey theme.
- Large features are used sparingly. Distant ones are heightfield only.
- Reuse is of shapes, not of finished meshes.
- Additive geometry is for large features: from slabs up to formations of 50–100 m and more. Smaller rocks belong to the streamed props.
- Rock has to look natural: weathered from one mass, not assembled from blocks.
- The valley gets far more variety, and hollows, overhangs and arches, but later: the additive foundations come first.
- Water is out of scope for the lab for now. Dry riverbeds and lake basins are in.
- 1–1.5 ms of GPU time is the eventual budget. Optimization comes after the shapes.
- All lighting work, including shadows in deep valleys, comes in later sessions. Until then
  large walls are judged by their shape, and will look flatter than they should.
- Integration with the rest of the terrain is deferred. The lab assumes a suitable location.
- Large land shapes, rivers and lakes come from the separate offline erosion work, not from
  here.

## Open questions

For the lab:

- How many features can overlap in one segment before evaluating them gets too slow, and does
  one shader with every shape compile fast enough?
- Feature sizes are in face metres. The cube-sphere mapping shrinks these away from a face's
  centre, so features near a corner come out smaller and skewed. Should generators correct
  for it?

For later:

- How are small features placed (cell noise, regional fields, rules such as "a gorge deeper
  than X gets vertical walls")?
- Overhang lighting: is per-feature occlusion acceptable at first?
- Will the erosion simulation keep its rock layers, and can it
  [export where they are](#what-the-erosion-data-could-provide)? Its resolution is undecided;
  assume it is too coarse to show cliffs.
