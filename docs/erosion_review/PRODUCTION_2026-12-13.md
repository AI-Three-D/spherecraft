# The erosion oracle, production state: 2026-12-13 (finished 2026-12-14)

From Claude, for the owner. It finishes the items the owner chose after seeing t18 ("I liked the one with
variability"): the river at image 34, mires placed by drainage, and the zipper. It also makes the build
reproducible and checkable. **Nothing is committed.** The working tree holds the changes on top of the owner's
commit `bebf681`.

**The export to look at:** `?planetCut=4&oracle=t18f`, at
`wizard_game/standalone.html?planetCut=4&oracle=t18f`. It is the t18 ground (unchanged) with the new water and
wetness. The game's default (`current` → v9-flow10) is untouched; pointing it at t18f is the owner's call.

## 1. What changed

| Item | Cause found | Fix | Where |
|---|---|---|---|
| Angular river (34) | The course's valley seek pushed each point to the lowest sample across it; on ground sloping one way across, that is the window's edge, so points walked half a cell sideways each pass and left 45° corners | Seek only a low inside the window (a valley floor), smooth last in each pass, every point within a cell of its own | `flowRivers.mjs refineCourse` |
| Ruled rivers across plains | On level ground the routing fell back to the flood's own way in: straight lines at the grid's eight angles, up to 9.6 km | Flat drainage: toward the flat's lower edge, away from its higher one (Garbrecht and Martz 1997; Barnes et al. 2014) | `flowGraph.mjs drainFlats` |
| Mires on hilltops, pools dotted evenly (33, 36) | Mires grew on all flat, cool ground; pools from uniform noise | Mires where the drainage keeps the ground wet through (TOPMODEL); pools in the wettest of it | `wetness.mjs`, the export's `wetness.bin.gz`, `biomeCover`, the ecology writer |
| Zipper (36, 37) | The meso gullies: a regular comb of equal-length gullies, all ending on one line at the hill's foot. Rock comes only from their walls, so the material is honest and the fix belongs in the gully geometry | Spacing varies faster and widens down a slope; depth varies within several hundred metres; each gully begins below the crest and ends above the foot at heights of its own | `oracleDetail.wgsl.js` |
| Mire edges straight and blocky (36) | A sharp threshold on the bilinear share of 256 m nodes: edges along the node grid | A node's share becomes that share of its ground, ranked by a 0.3 km noise fixed to the planet; the value says how deep into wet ground (0.5 the edge, 1 deep); pools only from 0.5 to 1 | `planetCutPreview.wgsl.js terrainWetness`, `ecologyWriter.wgsl.js` |
| Rivers not drawn on exports with wetness (my own regression, found in validation) | The wetness (binding 7) was among the height inputs that the water's terrain sampler binds through its own `'auto'` layout, which has no binding 7. The bind group was invalid, every sample read 0 m, and each river bake saw no ground (no river widened; 7,844 texels spilled at 34 against 24) | The wetness is the shading's input only: it is added to the generator's own bind group, never to the height inputs. The sampler now logs a `[Water]` error if its group does not bind, instead of returning zeros | `regionalTerrain.js`, `HydrologyGrid.js` |
| The slope read from the wrong channel | `BiomeQuery.js` (the studio's biome query) and an unused `sampleSlope` read the normal texture's blue as the slope's sine; blue now holds wetness | Both read alpha squared, as the game does (`groundSineOf`) | `BiomeQuery.js`, `terrainChunkFragmentShaderBuilder.js` |
| Build | Steps run by hand, no fixed views | `build_export.sh` (L0 → L1 → atlas → water → checks), a fixed validation pose set and contact sheet | `build_export.sh`, `game/poses.json`, `game/renderPoses.mjs` |

## 2. Rivers

**Course corners** (all reaches, resampled every 50 m; `courseStats.mjs` in the session scratchpad):

| Export | Routing | Course | Turns over 35° per km | Turn, 90th percentile | Course above the valley floor, 99th percentile | Straight over 1 km on level ground |
|---|---|---|---|---|---|---|
| t18 | D8 | old | 0.32 | 16° | 1.13 m | 150 km (longest 9.1 km) |
| t18ltd | LTD | old | 0.48 | 19° | 0.93 m | (not measured) |
| t18w | LTD | new | 0.11 | 8° | 0.76 m | 163 km (longest 9.6 km) |
| **t18f** | LTD + flats | new | **0.11** | **8°** | **0.76 m** | **98 km (longest 5.7 km)** |

- LTD (least transversal deviation, committed in `bebf681`) alone made corners worse: they came from the course,
  not the routing.
- The tests pin both causes:
  - a course down a plain whose cells step E and NE in turn must come out with every inner turn under 8° (the old
    code gave 63°);
  - a path across an L-shaped level corridor must keep to its middle (the flood's way touched the edge).

**Image 34.** On t18f the river no longer passes the camera at 34. The flat drainage takes it down the middle of
the valley floor, about 800 m north (red t18w, blue t18f; yellow is level ground); from 34 it shows far off on the
right. A thirteenth pose, `p34b-plain-river`, looks along the new course.

![The course at 34](production_2026_12_13/course-34.png)

![The river at 34 before, and at 34b after](production_2026_12_13/river-before-after.jpg)

**Water against the drawn ground** (`checkWater.mjs`; the same on t18, t18ltd, t18w, t18f within a few hundredths):

| Check | t18f |
|---|---|
| Reaches, length | 5,670, 14,051 km; one ends nowhere (as in t18) |
| Lakes | 4,096 (the game's cap), 5,309 km² |
| Lakes drawn in pieces | 6, 3.4 km² cut off |
| Outlet sills more than 1 m under their lake | 1 |
| Water more than 1 m under its level / hidden more than 2 m / more than 5 m (Q ≥ 1) | 0.05 % / 0.05 % / none |

## 3. Mires

`tools/erosion-oracle/game/wetness.mjs`. The ground is wet through where the water arriving from upslope is more
than the soil can carry down the slope (TOPMODEL, Beven and Kirkby 1979):
- flow per metre of contour over the slope it drains by, q / tan β, against the soil's transmissivity
  T = 1e-3 m²/s, from dry to wet over one decade;
- the flow spreads to every lower neighbour (multiple flow directions, Quinn et al. 1991, 1995), not down the
  rivers' single paths;
- T is a soil's value, the same at any radius; the result depends on the climate's runoff, so a wetter planet gets
  blanket bog on its flat summits (a test).

The export carries each atlas node's share of wet ground (`wetness.bin.gz`, 6.3 MB raw, 1.4 MB gzipped). The game
reads it in planet-cut mode 4 and keeps it in the tile normal texture's blue channel. An export without it draws
mires the old way.

A share becomes ground, not a blurred field. The game ranks the ground by a 0.3 km noise fixed to the planet and
makes that share of it wet. The value it keeps says how far into the wet ground a point lies: 0.5 at the edge,
1 deep in it. Mire grows out to the edge; pools lie only deep in it, so they keep to the wet floors and water
tracks instead of dotting the whole stand. Before this, mire and pools began where the bilinear share
passed a threshold, so their edges ran straight along the 256 m node grid (seen at 36).

**On the whole planet** (the game's mire terrain term; climate terms left out):

| | Before: flat ground | After: wet through |
|---|---|---|
| Area | 46,563 km² (29 % of land) | 22,858 km² (14 %) |
| Within 2 m of the drainage (HAND) | 19 % of it | 36 % |
| More than 30 m above the drainage | 33 % | 16 % (headwater hollows) |

![Mire before and after, round poses 33-37](production_2026_12_13/mires-before-after.png)

(The map is from t18w's fields: wet ground on 14.73 % of the land against t18f's 14.67 %, but t18w's rivers,
among them the straight line across the plain at the lower right that the flat drainage removed.)

## 4. Gullies

The meso detail's gullies (`oracleDetail.wgsl.js`) no longer comb a flank alike:
- the spacing varies within 1.6 km instead of 4 km, and widens lower on a slope where the gullies have gathered;
- the depth varies within 0.8 km (0.3-1.5 times) instead of 1.8 km (0.45-1.4 times);
- each gully begins below the crest and dies out above the valley floor, at topographic positions that vary
  over 0.6 km.

The rock still comes only from the gully walls, so the material follows the new geometry with no change of its own.

**Before and after at ground level** (left: the committed code with t18; right: the working tree with t18f):

![Poses 33, 35, 36 and 37, before and after](production_2026_12_13/ground-before-after.jpg)

At 33 and 35 the knoll's bog and pools are gone: a knoll top drains. At 36 the pools keep to the wet valley band;
inside a fully wet floor they still lie evenly (see the limitations). At 37 the comb of equal gullies that ended
on one line at the hills' foot is gone: the outcrops differ in size and height, and the footslopes are smooth.

## 5. Build and validation

```sh
tools/erosion-oracle/build_export.sh NAME            # L0, L1, atlas, water + wetness, checks
node tools/erosion-oracle/game/renderPoses.mjs OUT 'planetCut=4&labNoClouds=1&oracle=NAME'
```

- **Reproducible.** L0 rebuilt from scratch with today's code and defaults (`l0-repro-t18c`) is bit-for-bit
  identical to `l0-t18c`, the parent of t18: every field (`h`, `uplift_total`, `rock`, climate, lakes, discharge,
  alluvium). L1 was not rebuilt (1.5 h); it records and checks its parent's forcing.
- **Checks.** The script runs `checkWater.mjs`, `oracle.flats` and `oracle.landform` and stops on failure.
- **Validation poses.** `game/poses.json`: thirteen poses, each naming what it checks (33-37 and the plain's river at
  ground level, three aerial flats, three landform provinces, one overview). A pose with `aboveGroundM` stands that
  high over the export's own drawn ground: three of the old poses were under the t18 ground or in cloud.
  `renderPoses.mjs` renders them, writes each pose's game errors and river-field state, and a labelled contact
  sheet. Every render logs one 404 and "river segment buffer full: ~180 far rivers not drawn"; both predate this
  work.
- **Tests:** the repo's vitest, 901 in 161 files, and the oracle's Python tests, 49. One perf prototype
  (`tools/perf/riverBanks/fieldGroupsPrototype.test.js`, untouched) passes alone in 3.7 s but can run past its
  5 s limit when all the files run at once (5.6 s once).

**All twelve poses on t18f** (34b is in section 2). The aerial and province poses show the same snow on the
committed code; they lie on cold ground.

![Contact sheet, t18f](production_2026_12_13/sheet-t18f.jpg)

## 6. Known limitations

- **Rivers on level plains** run straight along the plain's middle (98 km in runs over 1 km, 0.7 % of the rivers):
  the ground gives them nothing to bend round, and meanders are not modelled.
- **The lake cap.** The game holds 4,096 lakes; 8,347 hollows qualify. All river-fed hollows are kept; the dropped
  ones are unfed, so no river ends in a missing lake.
- **L1's regular spurs.** The scalloped coast (image 30) and the evenly spaced parallel valleys come from L1's
  drainage density, not from the meso detail. The fix belongs in the oracle (varied channel-head area), as in the
  owner's planned refinement.
- **Wetness at L1 resolution.** The wet share is a mean over 256 m nodes. Where a node is wet through, all of it
  is deep wet ground, so the pools lie evenly over a broad wet floor (36). A pattern within one mire, pools in its
  middle and few at its edge, would need a finer wetness than the nodes. A summit's flow area on the 50 m grid
  depends on the cell size (TOPMODEL's own sensitivity); T was chosen at that grid.
- **The gully reach** uses the oracle's topographic position (8 bits at the planet nodes) and leaves the position's
  own gradient out of the dual: the normal is slightly off where a gully begins or ends, under a node's span.
- **The river poses follow t18f's courses.** Another export's rivers may lie elsewhere at 34 and 34b; the
  checks then fall to the overview and the aerial poses.
- **Not measured:** the generation cost of the gully reach (two 2-octave noise fields per height sample); the
  render bench covers the terrain pass only.

## 7. Files

Changed: `core/renderer/grass/grassWgsl.js`, `core/renderer/terrain/shaders/webgpu/{groundSurface.wgsl.js,
terrainPass.wgsl.js, terrainChunkFragmentShaderBuilder.js}`, `core/world/BiomeQuery.js`,
`core/world/ecology/ecologyWriter.wgsl.js`, `core/world/hydrology/HydrologyGrid.js`,
`core/world/shaders/webgpu/{advancedTerrainCompute.wgsl.js, terrainCompute.wgsl.test.js, tileNormalBand.js}`,
`core/world/terrain-generator/{oracleDetail.wgsl.js, planetCutPreview.js, planetCutPreview.wgsl.js,
regionalTerrain.js, webgpuTerrainGeneratorPipelines.js}`, `templates/terrain-shaders/biomeLandscape.wgsl.js`,
`tools/erosion-oracle/{README.md, game/flowGraph.mjs, game/flowGraph.test.mjs, game/flowRivers.mjs,
game/flowRivers.test.mjs, game/flowWater.mjs}`, the handoff's 6.C (a correction note; the handoff itself is not
committed). `PLANET_TOP_SOLVE.md` also differs from `bebf681`, but not by me (dated 2026-12-08).

New: `tools/erosion-oracle/{build_export.sh, game/wetness.mjs, game/wetness.test.mjs, game/poses.json,
game/renderPoses.mjs}`, this document and its images (`production_2026_12_13/`).

Data (outside the repo, nothing overwritten): `game/t18ltd`, `game/t18w`, `game/t18f`, `l0-repro-t18c`.
