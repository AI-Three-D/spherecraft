# Erosion oracle (teacher)

An offline landscape-evolution model that runs millions of years on the whole planet and refines the result level
by level down to riverbeds. It is the reference ("oracle") for a hierarchical student: every level is a function
of the level above plus world-anchored fields, and its outputs are saved as training pairs.

It replaces the window-by-window lab in `tools/valley-lab/oracle/`. It shares no code with it.

## Levels

| Level | Grid (face centre) | Domain | History | Coupled to | Owns |
| --- | --- | --- | --- | --- | --- |
| L0 | 1024 m, 6 x 256^2 | whole planet | 20 Myr | game terrain, low-pass 6 km | continents' drainage, big rivers, lakes, basins |
| L1 | 256 m, 6 x 1024^2 | whole planet | 5 Myr | L0 upsampled, low-pass 768 m | regional valleys, rivers of a few km^2 and up |
| L2 | 64 m | windows (24.6 km core + 4 km halo) | 2 Myr | L1 upsampled, low-pass 192 m | side valleys, ridges |
| L3 | 16 m | windows (12.3 km core + 2 km halo) | 0.9 Myr | L2 upsampled, low-pass 48 m | gullies, valley walls, floors |
| L4 | 4 m | windows (8.2 km) | none | L3 river network | riverbeds (hydraulic geometry) |

The grids are the game's cube-sphere face grids (`getSpherePoint`, gnomonic), so level L is exactly
`chunksPerFace = 256 * 4^L` cells per face edge and lines up with the terrain quadtree (one level = two LODs).

The "Coupled to" column is the classic mode. In tectonic mode (below), no level is pulled toward anything: each
evolves under the planet's own uplift history.

## Tectonic mode (`run_level0.py --tectonic`)

The classic L0 is pulled toward the game's terrain, and each child toward its parent's low-pass. A coupling that
restores whatever a level erodes at large scales acts as an uplift equal to that erosion. Every region is then
cut down to threshold slopes, basins included, and canyons dominate the planet (2026-12-08: 90 % of L1 land
mountainous, 97.5 % of 32 km regions, flat valley floors under 1 %). Tectonic mode replaces the coupling with a
history (`oracle/tectonics.py`):

- **Provinces** are world-anchored functions of position, so every level and grid sees the same ones:
  - **Belts:** ridges of a warped 110 km noise, about a fifth of the planet. Each has an age: a young belt
    rises to the end, an old one stops early and wears down.
  - **Minor ranges:** lines of hills and mountains between the belts (fault blocks, old ranges lifted again):
    ridges of a second warped noise at 40 km, 4-6 km wide, raised on about half of that network in segments
    20-60 km long (about 6 % of the planet). A segment rises at 0.35 of a belt's rate until its own age (an old
    one stops at 40 % of the history).
  - **Plateaus:** blocks 8-20 km across on about a thirtieth of the land. Flat-lying strata with a hard caprock,
    lifted late as a block, each at its own time (70-90 % of the history), so canyons cut their edges and
    tablelands stay between them. Young plateaus are still whole; older ones are cut into mesas.
  - **Basins:** intermontane, 5-15 km across, on about a sixteenth of the land between belts. They sink slowly
    and fill with sediment.
  - **Swells:** the broad, slow uplift of the land between belts, at two scales (120 km and 35 km), varying
    in strength and in when it ended. At their fullest 0.3 of `u_upland` (`SWELL`).
  - **Hill country:** the land between belts never quite stops rising (the rebound of what is worn away, slow
    warping): 0.1-0.35 of `u_upland` (`CRATON` + `HILLS`) to the end of the history, varying at 22 and 9 km,
    so hills, rolling ground and small lowlands alternate.
  - **Domes:** about a twelfth of the land outside belts, plateaus and basins. A local upland rising at 2.5
    times `u_upland` from its own time (55-90 % of the history), so some hill country is young and sharp
    and some worn.
  - **Scale.** Every province scale is in metres on the ground, not a share of the planet: a planet of twice the
    radius has about the same shares of each, at the same sizes (`test_provinces_keep_their_size_on_a_bigger_
    planet`). The radius is `levels.R_PLANET` (`ORACLE_RADIUS_M`, default 131072); the runners stop when the
    game's input export or the parent level is for another radius. N per face sets the cell size.
  - **Why the hill country (t18).** Before it, land without a swell rose at a tenth of the swell rate and land
    whose swell ended early stopped rising; basins were 60 km fields covering a seventh of the land. All of these
    wore down to sea level and spread into plains: 20-25 % of the land under a 4 % slope at L1, flats up to
    30-50 km across (t14, t17). The owner's limit is 10-15 km, larger only on cold ground (as under an ice sheet).
    L0 measures (slope under 4 %, widest flat disc), land of 0 C and warmer: t16 26.6 km, t18 12.6 km, with no
    land in flats over 15 km; cold land 42.5 km before, 25.7 km now (outwash plains of the warm-based glaciers'
    sediment). The landform mix by relief within 4 km moved from plain 9 / rolling 45 / hilly 25 / low mountain
    15 / mountain 6 % to 4 / 38 / 30 / 21 / 7 %. More uplift everywhere (0.2-1.0 of the swell rate) cost rolling
    ground and barely shrank the cold plains, which are sediment fills; the ranges partition the lowlands
    instead.
  - **Why the swells are weaker (t19).** The whole-planet L1 of t18 (swells at the full `u_upland`, hill
    country at 0.5 of it) met the flat limit (widest warm flat 8.5 km) but was too rugged: median land slope
    24 % against 12 % in t14, rolling ground 18 % of the land. The land between belts kept 400-900 m of relief
    within 4 km, most of it from the swells. Calibrated on L1 windows at a fixed validation set (8 Fibonacci
    sites on warm land plus the owner's two example spots; the windows reproduce the whole-planet L1 within
    about 2 % on each class): hill country 0.5 → 0.25 alone moved rolling ground 17 → 21 %, swells 1 → 0.3
    with it 17 → 28 % and the median slope 23.5 → 18.9 %, the owner's "gentle rolling" example to 10 %
    (t14 there: 10 %). A higher floor (`CRATON` 0.2-0.3) made all land steeper and did not shrink the widest
    flats, which lie where hill country is absent and the swell ended early. The remaining steep windows are
    belts, their flanks, ranges and domes.
- **Rock hardness** combines several sources:
  - domains at 25 km;
  - a belt's folded rock, in bands about 4 km apart along its axis (ridge-and-valley ground, trellis drainage);
  - intrusions (knobs, inselbergs);
  - meso noise at 8 km;
  - bedding and caprock in the rock's own frame (`rock_z = h - uplift so far`).

  Hardness sets every process parameter at once (`node_params`): erodibility, threshold slope, diffusion,
  deposition, lateral erosion and channel-head area.
- **Climate follows the surface** (`climate.relief_climate`), recomputed every step: lapse rate, and orographic
  rain from 0.35 mm per m of height up to 1 m/yr.
- **Cold air is dry** (`climate.cold_air`). The game's humidity gives warm air's precipitation; below 10 °C it
  falls by 4.5 % a degree, about what Earth's does toward the poles (0.9 m/yr at 10 °C, 0.25 at −15 °C, 0.05 at
  −50 °C). The erosion and glacier climates use it; today's water keeps the game's rules. Before (to t15), humid
  cold ground got a rainforest's precipitation with no evaporation: beyond 40° the erosive runoff was 2.2-2.5
  m/yr against 0.6 in the tropics, and the cold land was worn to flat lowlands near the sea (mean 30-140 m against
  470-510 m in the tropics, under the same uplift). These were the huge snowy flats. Routing the snow as ice
  instead, to run off where it melts, was tried: with glaciers that do not cut down, cold land then hardly
  eroded, and young belts there rose past 11 km in 8 Myr.
- **Lateral erosion** follows Langston & Tucker (2018), with two changes. It acts with at least a 10 % slope, so
  a gentle river keeps swinging into its banks. It is damped by bank height (half at 30 m). Where a river cuts
  down slowly its floor widens (V, then U, then a broad bowl); where it cuts fast it stays a V.
- **Glaciers** (`tectonics.GlacierClimate`), computed every step from the climate at the surface:
  - **Mass balance.** Temperature is the game's, adjusted by the lapse rate and a seasonal cycle of ±10 °C.
    The history is 3 °C warmer before the ice ages and 5 °C colder through them (from 87 % of the history).
    Snow is the climate's own precipitation in the part of the year below 1 °C. Melt is 5 mm per positive
    degree-day. So wet heights grow vigorous glaciers and dry polar ground only thin ice. The equilibrium line
    is not a parameter.
  - **Flow and basal temperature.** The ice is routed down the drainage and lost where it ablates. Ice erodes
    only where it is warm at its bed: fully above −6 °C mean air temperature, not at all below −18 °C, where
    it is frozen to its bed.
  - **Troughs.** Where a glacier flows it widens its trough: lateral erosion is up to 9 times stronger, with
    no bank damping once a node is half glaciated (`ice_flux` is saved).
  - **Down-cutting where the ice is warm at its bed** (`ICE_EROSION = 10`): the ice flux erodes as ten times
    the same water would. Temperate glaciers erode some 10-100 times faster than rivers (Hallet et al. 1996);
    this is the glacial buzzsaw that keeps cold mountains from rising without end. With cold air dry, rivers
    alone let young belts in the cold reach 10-12.5 km (`l0-t16`); 3 left 6.4 km at the 99.9th percentile, 10
    leaves 4.4 km (one polar peak under ice frozen to its bed at 7.6 km). It was 0 while cold ground had a
    rainforest's runoff: then 3 lowered a young polar belt by 400 m, and a D8 grid still cannot hold a trough's
    cross-section (the widening above makes the trough).

  Measured in 2026-12-08 windows: in a young polar belt, relief was kept (median 1100 m) and the flat-floored
  share of valleys rose from 4 % to 14 %. At L0 (1 km cells) the change is within noise.
- **Levels share one history.** A tectonic level keeps a snapshot (`h_snap`, `uplift_snap`) where its child's
  run begins (`levels.child_start_frac`: L1 starts at 75 % of L0's 20 Myr). The child starts from it and evolves
  under the same uplift for the rest of the history, with its fixed nodes (the sea, a window's rim) following
  the parent from the snapshot to its end (`Forcing.boundary_fn`). Nothing pulls it toward the parent's heights.

Province shares at L0 (32 km regions, relief within 2 km): plains 27 %, rolling 16 %, hilly 30 %,
mountainous 28 %. L1 sits 50-100 m above its parent in hill country and has about 1.5 times its relief (it
resolves slopes the parent cannot).

`python -m oracle.landform DIR...` reports relief classes, regional spread and valley cross-sections (V, flat
floor) for whole-planet levels and windows. A tectonic level also saves `rock_hard` (the hardness at the
surface) and `prov_*` (the provinces), which the game export packs for the meso detail.

## Processes (all levels)

Native core `native/lemcore.c` (C, OpenMP), on a generic cell graph (cube-sphere with cross-face neighbours,
or a planar window):

- **Routing.** Priority flood from the sea (or window rim); closed depressions become lakes that drain through
  their spill point. D-infinity in channels, multiple flow (exponent 1.1) on hillslopes.
- **No grid directions.** Every process runs with node positions jittered within each cell (+-0.35 cell, a hash
  of world position, so every graph that holds a node agrees): distances, slopes and flow directions have no
  preferred grid direction (valley-direction bias 1.26 max/min against 1.56 without jitter, alpine L2 window).
  The heights are then samples at the jittered positions; at the end of a run they are moved to the regular
  cell centres (first order, h - grad h . jitter, exact on planes), which is what is saved and what the next
  level is coupled to.
- **Lakes.** Water balance from the game's climate: a lake overflows if inflow beats evaporation, otherwise it is
  terminal (or a dry pan) and its basin drains inland. Sediment that reaches a lake settles from the bottom up
  (level fill); what does not fit passes on through the outlet.
- **Fluvial incision with sediment.** Implicit stream power (n = 1, m = 0.45) with deposition (Yuan et al. 2019,
  G = 1): alluvial floors, fans, deltas. Each step erodes along the drainage network of the surface before that
  step's uplift, so rivers keep their course and cut through the uplift increment instead of being dammed by it.
- **Hillslopes.** Implicit linear diffusion and a threshold slope: no gradient above the critical one in any
  direction, under lakes too. The limit surface is solved by fast marching (eikonal, triangle updates), so
  threshold slopes are Euclidean, not octagonal cones. Removed material is handed to the rivers as debris.
- **Rock.** Two world-anchored fields: a regional rock field (16 km and finer) changes erodibility (x0.55 to
  x1.8) and the threshold angle; a hillslope-scale strength field (1 km down to 2 cells, zero at level 0)
  scales the threshold slope by 1 +- 0.45 and erodibility by exp(-s), so steep faces are not uniform planes.
- **Climate.** Runoff from game humidity and temperature (Budyko, same rules as `tools/planet-solve`); erosion
  runs under a slightly wetter, cooler past climate, water shown is today's.
- **Coupling to the level above (projection = rock uplift).** After every step the low-pass of the surface is
  pulled back to the low-pass of its target, so the level keeps its parent's shape at large scales and builds
  everything shorter by erosion:
  - L0: target the game terrain, Gaussian 6 km;
  - L1+: target the parent upsampled (bicubic), Gaussian 0.75 parent cells (`levels.SIGMA_PARENT_CELLS`). The
    child matches the parent within a few metres over 2 to 4 parent cells and is free inside a single one.
  The amount added back is the rock uplift; it is saved (`uplift.npy`).

  Exact 4x4 block means (`coupling="block"`, `BlockProjector`) are kept as an option but not used. A parent
  height is a point value (a channel floor or a crest at coarse resolution), not a cell mean: held to the
  parent's own heights, blocks forced the child's valley floors far below the parent's and strung lakes up to
  270 m deep along valleys (whole-planet L1: 895 lakes, 392 deeper than 50 m); held to the means of the parent
  upsampled, the lakes mostly went, but a box constraint cannot see a pattern at exactly the block period and
  resists slightly longer ones, so the child's valleys locked onto the parent grid (a coherent 2-5 m pattern
  inside every block at L1). The low-pass coupling has neither: on two L1 test windows, lakes in the core 18
  and 25 (block, deepest 158 and 175 m) became 6 and 4 (deepest 33 and 12 m), the in-block pattern 4.3 and
  1.6 m became 1.6 and 0.9 m.
- **End of a run.** Heights move from the jittered positions to the cell centres, then one last coupling step
  follows: every step adds the coupling increment and then erodes, so without it the saved level would sit one
  step's erosion below its target (a uniform -6.5 m at L1, measured the same from 2 to 33 km). Outlets are
  then cut through any depression that this step dammed (a cut at most 1 m + twice the step's own size; deeper
  ones stay lakes).
- **Sea.** A cell is sea when the game has it at or below sea level and it is connected to the parent's sea
  (L0: to one of the game's seas of at least 1000 km^2). The oracle owns all other water: an inland spot below
  sea level is land, and a lake if it holds water. (Fixed at sea level, a one-cell pit in 1150 m mountains made
  a crater 1 km deep at L1.)
- **Windows** (L2, L3) have a fixed rim at the parent's height and receive the parent's discharge and sediment
  where parent rivers cross the rim, so rivers that start outside arrive with their full flow. The rim is a base
  level everywhere except within two parent cells of an inflow of at least 0.25 m³/s: there it is free, so a
  river cannot drain straight back out where it enters. (With the whole rim open, the parent's floor at the rim
  could sit below the child's aggraded floor a few cells in; at the spawn lake district the 41 m³/s river left
  the L2 window where it entered, and its valley became a chain of ponds fed by 2 m³/s of local runoff.)
- **Final conditioning.** Depressions shallower than 2 m or of at most 4 cells are filled (sediment), so valley
  floors carry no strings of ponds. Deeper ones stay as lakes.

Everything is deterministic and independent of the thread count (tested).

## Run

```sh
python3 server.py &                                   # the game, for sampling
node tools/planet-solve/sample.mjs 512  ../spherecraft-erosion-data/oracle/inputs 4
node tools/planet-solve/sample.mjs 1024 ../spherecraft-erosion-data/oracle/inputs 4
tools/erosion-oracle/run_all.sh                       # L0 ~20 min, L1 ~1.5 h, five sites ~1.5 h
```

Single steps: `run_level0.py`, `run_level1.py`, `run_site.py --site NAME`, `run_riverbed.py`, `review_site.py`,
`export_training.py`. Sites come from `valley_lab/sites.json`, or `--site dir:x,y,z`.

Training set: `run_batch.py --l1 DATA/l1 --game DATA/inputs/planet-1024.f32 --out DATA/batch --count 40` runs
the L2 -> L3 -> L4 chain at deterministic land locations (Fibonacci lattice, fixed seed, at least 60 % land),
three at a time, resumable; `BATCH=40 run_all.sh` does it after the sites. `export_training.py --planet-l1`
also cuts the whole-planet L1 into 256 x 256 face tiles.

Checks: `diagnostics.region_report` (windows) and `diagnostics.planet_report` (L0, L1) write
`diagnostics.json`: difference from the parent upsampled over 1, 2 and 4 parent cells, in-block grid pattern, residual range, lake depths, deep-lake count, parent
and child river agreement, sinks and dead ends. `check_windows.py` solves a level in two windows offset by a
quarter window and compares the shared core (window dependence).

Tests: `neural_terrain_lab/.venv/bin/python -m unittest discover -s tools/erosion-oracle/tests`

## Outputs (per level directory)

`h` heights (m), `target` parent upsampled, `alluvium` sediment thickness, `uplift` mean rock-uplift rate,
`rock`, `temp`, `hum`, `Q_erosion` and `qs` (erosion-climate discharge and sediment flux, m^3/yr),
`Q_m3s` today's discharge, `lake_depth`, `lake_label`, `lakes.json` (level, kind, outlet), `receiver`
(single-flow river tree), `river_width`, `to_sea`, `meta.json` (settings, history, water summary),
`review.png`. L4: `h`, `water_depth`, `channel`, `rivers_L3.npz` (reach vectors with discharge, bed, water
surface, width, depth, Strahler order).

Training pairs: `export_training.py` writes one `.npz` per (level, window) with the inputs a runtime cascade has
(parent upsampled, parent discharge, world fields, game climate and coastline) and the level's outputs.

## In the game (`?planetCut=4`)

The oracle's terrain and water replace the game's, behind an opt-in URL option; the normal game is untouched.

### Building a game export

```sh
tools/erosion-oracle/build_export.sh NAME            # L0, L1, the atlas, the water and wetness, the checks
node tools/erosion-oracle/game/renderPoses.mjs OUT 'planetCut=4&labNoClouds=1&oracle=NAME'
```

`build_export.sh` runs the chain below into `DATA/l0-NAME`, `DATA/l1-NAME` and `DATA/game/NAME`, keeping a step
whose output is there (L0 about 8 min, L1 about 1.5 h, the water about 15 min and 24 GB), and logs to
`DATA/logs/NAME-*.log`; the checks (`checkWater.mjs`, `oracle.flats`, `oracle.landform`) go to
`NAME-checks.log` and stop it on failure. Every level records its forcing and radius and each later step refuses
a parent or game sample made under others (`meta.json` forcing, `oracle/levels.py forcing_record`, `check_radius`; `game/levelGrid.mjs checkPlanet`). Builds go to a new NAME; an export the game is
shown with is not rebuilt in place. `renderPoses.mjs` renders the fixed validation poses (`game/poses.json`: each
names what it checks) and a labelled contact sheet, with the game's errors per pose in `summary.json`; compare
sheets of two exports, never tune for one pose. The game opens an export at
`wizard_game/standalone.html?planetCut=4&oracle=NAME`.

### Water from the drawn ground (`flowWater.mjs`)

The water can come from the terrain the game draws instead of from the oracle's own water: the exporter writes
the ground alone, then the flow on that ground makes the lakes and rivers. Nothing is fitted to anything and the
ground is not moved for the water: lakes stand in the drawn hollows, rivers run down the drawn valleys.

```sh
GROUND_ONLY=1 node tools/erosion-oracle/game/exportAtlas.mjs DATA/l1 DATA/inputs/planet-1024.json DATA/game/NAME DATA/sites
node --max-old-space-size=24000 tools/erosion-oracle/game/flowWater.mjs DATA/game/NAME DATA/l1 DATA/inputs/planet-1024.json
```

- `flowGraph.mjs`: one flow grid over the planet at four cells to each of the terrain's node spacings (M = 4N,
  4096 cells to a face's edge: about 50 m) with each window in it at four times (L2: 12.6 m) or twice (L3: 6.3 m)
  its own resolution; only the finest cells of a place take part, linked across the grids' edges both ways. Heights
  are the drawn ground (`levelGrid.mjs drawn`) at the cells' centres. The drawn ground is a smooth spline between
  its nodes, and a grid samples it: a pass between two cell centres lies under both, by an error that falls with the
  square of the cell size. At two cells to a node spacing (100 m) the grid held lakes up to 4.5 m over the drawn
  ground's passes (median 0.6 m) and their rivers missed the water; at four, up to 1 m (median 0.2 m).
  Priority-Flood (Barnes 2014) fills it from the sea; each cell drains down the fall of the filled ground by the
  least transversal deviation (D8-LTD, Orlandini et al. 2003: a path keeps to the fall line within about a cell,
  where D8 runs straight at the nearest of the eight directions and turns in corners; `FLOW_ROUTING=d8` for the
  steepest fall). Across a filled hollow or ground left level, where the ground gives no fall, a cell drains toward
  the flat's lower edge and away from its higher one (`drainFlats`: twice the steps to the lower edge plus the steps
  from the higher counted down; Garbrecht and Martz 1997, Barnes et al. 2014), so a river crosses a plain down its
  middle and bends with its shores. Before, it followed the flood's own way in, ruled lines at the grid's eight
  angles: on the t18 ground 163 km of river ran in straight lines over 1 km on level ground, the longest 9.6 km; with
  it 98 km, the longest 5.7 km (the rest along a flat's middle: rivers do not meander here). A filled flat at one level is one hollow, however
  shallow some of its cells; it leaves by the cell the most water leaves by.
- `flowLakes.mjs`: the hollows the flood filled are the lakes, in balance with the climate (steady fill-spill-merge
  after Barnes et al. 2020). The rain is the oracle's present climate (`oracle/climate.py water_balance`: runoff by
  Budyko from the game's temperature and humidity); a lake loses what open water evaporates over the land
  (PET - AET). A hollow whose inflow beats that loss at its brim is full and passes the rest on from its spill; one
  whose loss wins is closed: the pools in its pits rise until each loses what it gets, a full pool spills over its
  saddle into its neighbour, two full neighbours rise on as one. Inside a closed hollow the water runs down the
  ground to its pool. Hollows at least 1.5 m deep and 4000 m^2 at the brim, at most 4096 (the game's limit): first
  those a drawn river runs into, deepest first, then the largest. The others are no lake, and a river through one
  keeps falling (the game cuts its channel through the rim): on the planet run, river-fed hollows deeper than about
  5 m are all lakes, so no cut is deeper than that.
- `flowRivers.mjs`: river cells carry at least 0.25 m^3/s (0.1 in L2 windows, 0.05 in L3 windows, so a stream that
  leaves a finer grid runs on until it joins), cut into reaches at springs, junctions and lake outlets; each ends in
  the sea, a lake or the reach it joins. The course (`refineCourse`) is the cell path pulled to the floor of the
  drawn valley across it, then smoothed, three passes: each point moves to the lowest drawn ground within 0.6 cell
  to either side only where that low lies inside the reach (on ground sloping all one way across, the lowest sample
  is the window's edge, and following it walked the points sideways into corners), then the course is averaged
  (1-2-3-2-1) last, so it leaves as a curve; every point stays within a cell of its own (LTD keeps a path within
  about a cell of the fall line) and never ends higher than it. On a 600-reach sample of the planet: bends over 35
  degrees 1.44 to 0.20 per km, the 90th percentile turn 29 to 8 degrees, the course's 99th percentile height above
  the valley floor across it 0.39 to 0.35 m; width 3.5 Q^0.5, at least 3 m, depth 0.30 Q^0.35, at least 0.4 m (a
  narrower or shallower stream fell between the game's carve and water samples and showed as a row of dots), the
  level a quarter depth under the drawn ground, never rising downstream (`riverNetwork.mjs networkLevels`), springs
  tapered.
- A lake's level and mask come from the drawn ground itself (`lakeRecord`): from the lake's floor the water rises
  over the drawn ground at the mask's texels (half a cell apart, finer for a smaller lake: up to 128 texels across,
  which the game's 64^2 mask slots still hold) until it would run out over a pass to ground that drains elsewhere.
  The flow grid samples the ground at cell centres and misses passes between them (above: up to about a metre), so
  where the pass is lower the lake's level comes down to it (5 cm under). The
  water may also reach the mask's edge (three cells past the lake's cells, each of its own size): ground the grid
  held apart from the lake. The mask is the water so reached and a texel of dry shore round it, but not at a pass,
  where the ground falls away beyond: every edge of the water is a shore, at the outlet too, and no mask edge cuts
  through standing water.
- The flow runs in rounds (`FLOW_ROUNDS`, default 3): after each, the cells along a lowered lake's way over its
  pass come down to the pass (never lower, never under the sea), and the next round's flow finds that way itself:
  the lake spills there, its river leaves from there, two basins of a lake the lower pass parted join again, and the
  rivers meet the water at its new level. On the default grid one round leaves 13 lakes drawn in pieces and 6
  outlets 64-144 m from their lake; three leave 4 and 1, for 2.5 times the run. A lake still lowered after the last
  round leaves by its own sill in a cut the game carves.
- `wetness.mjs`: where the ground stays wet through, for mires (TOPMODEL, Beven and Kirkby 1979). The rain of
  the last round spreads over the filled ground to every lower neighbour by its fall and the contour it crosses
  (Quinn et al. 1991, 1995, exponent 1.1), not down the rivers' single paths; a cell is wet through where the flow
  per metre of contour over the slope it drains by, q / tan(b), reaches the soil's transmissivity T = 1e-3 m^2/s
  (from dry to wet over one decade of the ratio; lakes count as wet, the sea not at all). A flat hilltop gets only
  its own rain and stays dry; a valley floor or footslope gathering a catchment is wet; in a wet enough climate a
  flat summit is too (blanket bog). The export's `wetness.bin.gz` holds each atlas node's share of wet ground (u8,
  the face-edge nodes merged as the atlas's), `wetness.json` the rule's constants and the radius. The game reads it
  in planet-cut mode 4 (`planetCutPreview.js loadOracleWetness`, binding 7 of the regional group: a shading input,
  bound only in the generator's own layout, never in the height-only passes' `bindGroupEntries`). A node's share
  becomes ground, not a blurred field: `planetCutPreview.wgsl.js terrainWetness` ranks the ground by a 0.3 km
  noise fixed to the planet and makes that share of it wet, graded by how far the share outruns the rank (0.5 at
  the wet ground's edge, 1 deep in it, 0 out of it). Thresholding the bilinear share itself gave straight,
  grid-aligned edges at the 256 m nodes. The value rides in the tile normal texture's blue channel
  (`tileNormalBand.js groundWetOf`; the slope's sine is alpha squared): `biomeCover` grows mire on wet ground
  out to its edge, fading out from 8 to 20 % slope, instead of on all flat ground, and the ecology writer's pools
  lie deep in it (from 0.5 to 1), not dotted over the stand. An export without the file draws mires the old way
  (flat and cool).
- `FLOW_Q_MIN`, `FLOW_Q_MIN_L2`, `FLOW_Q_MIN_L3`, `FLOW_EVAP` (0: every hollow full), `FLOW_HW_MIN` and
  `FLOW_DEPTH_MIN` (the least half width and depth, m) change those choices;
  `FLOW_CACHE=DIR` keeps the drawn heights of the flow grid between runs on the same ground (the first run takes
  about 28 minutes, later ones about 14; 6.4 GB at most).
- On the 2026-12-07 ground (`checkWater.mjs`, Q >= 0.25; v9-flow10): 7,572 reaches, 13,100 km, every one ending in
  the sea, a lake or another reach; 4,096 lakes, 2,520 km^2 of water (one closed lake, 55 km^2). The first round
  lowers 2,396 lakes to a pass the grid missed (median 0.2 m, at most 1.0 m); after the third, 28 are still under
  the grid's level (at most 0.5 m), and no outlet's sill stands more than 0.7 m above its lake (44 rivers start
  more than 1 m under it, where the ground falls away past the pass). 4,061 of 4,065 outlets and 5,180 of 5,183 inflows reach the water within 25 m (1 outlet 64-144 m
  out, inside the 64-144 m the game carries a river into its lake). 4 lakes the game draws in pieces (masks from the
  lake's cells: 672); the mask's edge stands in water over 35 km of shore, all but 0.3 km within 400 m of an outlet
  where the lake runs out into its river, none over 1 m deep (cells: 464 km, 205 km over 1 m); the game's river
  more than 1 m under the drawn ground on 0.54% of its length, its water hidden more than 5 m on 0.20% (on the
  100 m grid: 3.1% and 0.36%; the fitted oracle water: 0.88% hidden). The game's lake mask atlas is 28 MB (25 MB
  on the 100 m grid: smaller lakes' masks are finer).
- On the t18 ground (2026-12-13, `t18f`: LTD, the courses and flats above, wetness): 5,670 reaches, 14,051 km,
  one ending nowhere; 4,096 lakes, 5,309 km^2 drawn (347 hollows closed by the climate, 904 km^2); after the third
  round 63 lakes still lowered (at most 0.31 m). `checkWater.mjs`: 6 lakes drawn in pieces (3.4 km^2 cut off), one
  outlet sill more than 1 m under its lake; the game's water more than 1 m under its level on 0.05% of the 11,526
  km of Q >= 1, hidden more than 2 m on 0.05%, none more than 5 m. Course corners (turns over 35 degrees between 50 m
  steps) 0.11 per km (the D8 export, t18: 0.32), the course on the valley floor across it within 0.04 m at the 90th
  percentile and 0.76 m at the 99th (t18: 0.10, 1.13).
- Remaining: 3,427 of the 4,065 outlets run into another lake, half of them within 700 m, about 70 lakes to 100 km
  of river over 5 m^3/s. The water is right for the ground it is given: the hollows are the drawn spline's, which
  raises a valley floor where the valley narrows (the `oracle.bin.gz` notes below), not the oracle's eroded ground.

### Meso detail (`?oracleDetail=0` turns it off)

Between the planet nodes (256 m) and the per-tile micro detail (metres), the game draws the oracle's ground with
the game's own erosion filter. That filter is RuneVision's stacked faded gullies,
`templates/terrain-shaders/features/featureErosionFilter.wgsl.js`, run here only at the octaves the oracle does
not hold (`core/world/terrain-generator/oracleDetail.wgsl.js`):
- **Scale:** three octaves from a first gully spacing that changes across a range: 260 m (soft rock) to 420 m
  (hard rock), as drainage density does, wider lower on a slope where they have gathered, and leaned by a 1.6 km
  noise; both are drawn where it changes. Their depth does not follow the spacing, and changes within several
  hundred metres (0.3-1.5 times, an 0.8 km noise), so neighbouring gullies differ.
- **Reach:** a gully begins some way below the crest, where enough water has gathered to cut one, and dies out
  some way above the valley floor, where the slope eases and it drops its load. Both lie at a topographic
  position that differs from gully to gully: the head below position 0.7, the foot above -0.55 (-1 the valley
  floor, 1 the crest), each moved by an 0.6 km noise (0.35 and 0.3).
- Without the last two a flank was a comb of equal gullies, the same length and depth, ending on one line at the
  hill's foot, and where both flanks' gullies met at a crest they interlocked like a zipper (2026-12-13, images 36
  and 37).
- **Where:** on slopes only, from a 4 % slope, in full from 35 %. None on valley floors, summits or saddles,
  where the water's levels are set, so lakes and rivers made from the ground without it still fit. A lake's
  shore gains the bays and spurs of the slope it lies against.
- **Rivers:** it stops short of a river's water by the micro detail's rule.
- **Site windows:** it fades under them, since they hold their own finer valleys.

The oracle's rock drives it: hard rock gets jagged, deeper gullies and soft rock rounded, shallower ones. A
ground-only export of a tectonic level packs the rock into the atlas's second channel. Each planet node holds
hardness (5 bits), strata (3 bits) and topographic position (8 bits, from valley floor to crest within two
level cells), and `oracle.json` then says `"fields": "hard5-strata3-pos8"`. An export without them gets medium
rock at mid slope.

### Ground relief (`core/world/terrain-generator/groundRelief.js`)

On gentle ground the spline is perfectly smooth below its nodes, so a lake's shore was the spline's own contour:
blobs, straight sides, smooth edges (owner 2026-12-14). The relief adds knolls and hollows a few metres high and
40-640 m across where the ground is gentle (full below a 2 % slope, none above 10 %, where the gullies take over).
It is higher on hard rock (x1.25) than on soft (x0.6), and runs from smooth to hummocky in 4 km patches (x0.25-1).
The fbm has five octaves at Hurst ~0.7. It is part of the ground the water is computed on. `levelGrid.mjs drawn`
adds it, so the export's lakes lie in its hollows, and the game adds the same function to the ground it draws
(`planetCutPreview.wgsl.js oracleHeight_d`). `noiseLibraryJs.js` is the shaders' noise in JS, checked against values
the GPU gave. An export built with it records the parameters in `oracle.json` (`"relief": {...}`, format
`ground-relief-v1`), and the game draws that export's relief from them. An export without them (t18f and older)
gets none, so its water still fits.

### Face edges

Each cube face draws its own B-spline right to its edges: the taps beyond an edge read the neighbouring face's
ground there (bilinear), and within a node of an edge the faces are averaged with weights that depend only on the
direction (`levelGrid.mjs planetTaps`, `PLANET_EDGE_BLEND`; `planetCutPreview.wgsl.js` the same in the shader).
The two faces then agree to the edge and smooth alike on both sides. Before (2026-12-09), the game drew the
B-spline in a face's interior and bilinear within two nodes of its edge: the two disagreed by up to 22 m, a
trench along the face edges where the water made chains of ponds.

### The drawn ground: prefilter, finer nodes, breach

The game draws an approximating cubic B-spline over nodes that are the corner means of the oracle's cells, so a
valley one cell wide is drawn well above its floor, and by more where it narrows: the river meets a rise, and a
lake. Two exporter options (with `GROUND_ONLY=1`) draw the oracle's ground more nearly as it is, and one flow
option cuts the shallowest of what is left:

- `ORACLE_PREFILTER=1` (`splinePrefilter.mjs`): the nodes become B-spline coefficients, so the drawn ground passes
  through the node values: per row then per column, `(c[i-1] + 4 c[i] + c[i+1]) / 6 = value[i]`. A face's edge
  keeps its value, blended in over the next three nodes (written for the earlier bilinear edge; the game now draws
  the B-spline to the edge, see "Face edges" above, so a prefiltered export keeps the spline's smoothing in that
  strip); windows clamp their ends as the shader does. It undoes the spline's smoothing, not the corner means'.
- `ORACLE_NODES=2`: the planet has twice the nodes to a face's edge (2049^2 a face; the atlas 285 MB on the GPU
  against 71 MB), each the level's bilinear ground at the node, so a node odd in both directions is a cell's centre and
  holds the cell's own value. With the prefilter as well, the drawn ground passes through every cell's value.
- `FLOW_BREACH_M=B` (`flowWater.mjs`): a hollow a river runs into that is shallower than B is no lake; the river
  cuts through its rim, as through the hollows under 1.5 m. B at most the game's carve past the wet channel
  (`RIVER_CARVE_DEFAULTS.bankCutM`, 6 m) less a metre: 5.

The drawn ground against the level's cells on land, away from windows and face edges (`v11-*`, 2026-12-08;
valley floors: cells at least 3 m under both opposite neighbours; the step: the difference in lift between
neighbouring valley cells):

| ground | at cell centres (mean, p1..p99) | valley floor lift (mean, p99) | lift step (median, p99) | off the 3x3 cells' range by over 0.5 m |
|---|---|---|---|---|
| corner means (v9-ground) | -9.0 m, -62..29 | 35.7 m, 92 | 7.4 m, 65 | 35 of 1.35 M |
| prefilter | -6.3 m, -45..18 | 24.9 m, 68 | 6.4 m, 48 | 55 |
| finer nodes | -3.2 m, -22..10 | 12.7 m, 36 | 3.1 m, 23 | 21 |
| finer nodes + prefilter | 0.0 m, -0.07..0.07 | 0.0 m, 0.07 | 0.04 m, 0.12 | 934 (0.07%) |

The water on them (`flowWater.mjs` defaults; `v11-prefilter-breach` is `FLOW_BREACH_M=5` on the prefilter's ground):

| ground | hollows | river-fed | deepest fed hollow cut through | lakes to 100 km of trunk river | lake to lake under 250 m |
|---|---|---|---|---|---|
| corner means (v9-flow10) | | | about 5 m | 68.8 | 401 |
| prefilter | 26,832 | 11,994 | 12.5 m | 60.1 | 637 |
| finer nodes | 73,117 | 22,734 | 23 m | 43.5 | 1,055 |
| finer nodes + prefilter | 159,745 | 28,513 | 43 m | 31.4 | 1,722 |

Every one keeps the 4096 lakes the game holds, all of them river-fed, so the breach changes nothing (`v11-prefilter-breach`
is the prefilter's water): the cap already leaves every fed hollow under 12.5 m without a lake. The closer the drawn
ground is to the oracle's, the more hollows: the oracle's level drains by D8 (`h.npy`: 227 pits in 4.16 M land
cells, 29 of them no lake), and 181,529 land cells drain only diagonally, lower than their four sides. A continuous
ground through the cells' values has a saddle at the corner each such step passes (two higher cells beside it):
the lake chains' links under 250 m are one diagonal step (283 m) long. The corner means hid part of that, raising the
valley instead. The cause is the oracle's routing against any drawn ground, not the spline.

The game picks an export with `?oracle=NAME` (`tools/erosion-oracle/game-data/NAME`, default `current`).

```sh
node tools/erosion-oracle/game/exportAtlas.mjs DATA/l1 DATA/inputs/planet-1024.json DATA/game/NAME DATA/sites
ln -sfn NAME DATA/game/current          # tools/erosion-oracle/game-data -> DATA/game (git-ignored)
# open wizard_game/standalone.html?planetCut=4  (Alt+Shift+B cycles the planet-cut modes)
node tools/erosion-oracle/game/preview.mjs OUT DATA/l1 DATA/inputs/planet-1024.json 0,4   # site screenshots
```

- `oracle.bin.gz`: the planet level as the game's cube-node atlas (rg16uint, 6 faces of (N+1)^2 nodes, metres as
  `(m + 4096) * 4`); the oracle's ground on land, the game's sea floor under the sea. With a sites directory the
  L2 and L3 windows follow (layer 6 their table, then one layer each); the game blends each in over its halo,
  coarse first (`planetCutPreview.wgsl.js oracleHeight_d`). The game draws an approximating B-spline through
  node values that are corner means of the cells, so the drawn ground is smoother than the oracle (17 m mean
  absolute difference on land) and fills narrow valley floors. The exporter therefore moves nodes, never below the
  lowest oracle ground beside them:
  - `lowerUnderWater`: each lake cell drawn under its water by half its depth, and each land cell beside a lake held
    0.3 m over the lake's level (its nodes up by at most 5 m): the spline drew outlets under their lake, and the
    game's lake then ran on down the outlet valley. Where a lake narrows to a cell or two between high land (a
    neck), the land's nodes outweighed the lake's and the game drew the lake in two pieces with dry ground between;
    there every node of the drawn value, through the windows' blend, may go down (at most 20 m, never more than 1 m
    under the level), so the lake comes out a little wider at the neck instead of broken. A lake's mask holds every
    one of its cells (an arm narrower than a mask texel fell between the texel centres).
  - `lowerUnderRivers`: along every dry stretch of river the drawn ground is held between the water level plus a
    quarter of the depth and 0.5 m under that (on the planet and window nodes together, through the game's own
    blend). One-sided lowering dug the ground between nodes 200 m apart far under the water, and the game followed
    the dug banks down (its containment) and lost the river under the next hump.
  - In rounds with it, `riverNetwork.mjs containedLevels` brings the river levels down to what the game's
    containment keeps on that ground (`core/world/water/riverField.js`: the ground 1-8 m beyond each edge at least
    0.25 m over the water, notches under 8 m ignored, never rising downstream), so the exported level is the
    game's level and the ground is fitted under it.

  Face-edge nodes, which every face holds a copy of, are set equal after each step (`syncFaceEdges`).
  `node tools/erosion-oracle/game/checkWater.mjs DATA/game/NAME` checks an export: river ends, lake outlets, lakes
  the game draws in pieces, and the game's water level along every river against the export's level and the drawn
  ground (`CHECK=ends,outlets,lakes,level` picks sections).
- `lakes.json`: each lake from the finest grid that owns its centre, as the game's lake record (centre, water
  level, 64 x 64 tangent-plane mask). At most 4096, the largest.
- `rivers.json`: the oracle's reaches (`oracle/rivers.py extract`: Q >= 0.25 m^3/s, source or junction to the
  next junction, lake or sea), width 3.5 Q^0.5, depth 0.30 Q^0.35, water surface a quarter depth under the
  ground the game draws, non-increasing downstream through every junction, never below the lake or sea it runs
  into, never above the lake it leaves (`game/riverNetwork.mjs networkLevels`). A spring starts at an eighth of its
  width and widens over its first 80 m or 25 widths (`taperSpring`). Where a river crosses from one grid's ground
  to another's (planet to window, L2 to L3), the two grids' reaches are joined into one course (`stitchHandovers`);
  one with no partner runs into, or out of, the nearest published lake. Every reach ends in the sea, a lake or
  another reach. Where a reach runs (`game/riverCourse.mjs`): its grid nodes move onto the valley floor of the
  drawn terrain (held toward their neighbours on the main stem), a curve runs through them (a main stem keeps its
  direction through a junction), meanders of the river's own noise (wavelength 22 widths, at least 2.5 cells;
  amplitude up to a fifth of it, less on steep ground) stay where the ground beside rises no more than about a
  metre, and the ends stop at the drawn shore. The game carves the channels and draws the water from them as
  structured river records (`core/world/hydrology/oracleWater.js`).

The game's own lake hollows, erosion pits and channels are off in this mode; `?oracleRivers=0` shows the
oracle's terrain and lakes without rivers. Between the sites the terrain is the planet level (about 200 m):
smooth up close. The river courses cost about four times the points of the grid paths (L1: about 330k points,
15 MB); the game builds their records in about a second (`oracleWater.js segmentSubCells` lists the sub-cells
a segment reaches on its cube face).
