# Terrain integration: the stored level and complex terrain in the game (branch terrain-integration)

Owner 2026-12-19: commit the codec work, merge erosion-rework with complex-terrain into a new branch, and implement both
in the game. The merge is `6c169ca` (see its message). This file tracks what is done and what is next.

## A. The stored level (L2 tied to L1) in the game

1. **Planet-wide tied L2** (running since 2026-12-19 evening): 698 windows, 12 x 12 a face, cores reaching the face
   edges, neighbours overlapping about 140 cells (`codec/plan_windows.py ... full`, `run_tied.sh`; about 25 h at 4 in
   parallel, about 24 GB). Output `spherecraft-erosion-data/oracle/codec-2026-12-19/planet/`.
2. **Planet pages**: the windows' res cross-faded where they overlap (each window weighted by its distance from its
   own edge, zero over its halo), faces included (windows cross face edges by their halo); coded with the page codec
   (2 m step) into `detail.bin` + a page directory. Check: no seam in the detail's gradient across window and face
   edges (region-wide: gradient-power ratio in overlap bands vs elsewhere).
3. **Runtime page cache**: the compressed planet (about 19 MB) loaded once; pages decoded in a worker around the
   camera and on demand by the tile generator, into an atlas of slots with a page table (LRU). A tile waits for its
   pages. Coarse tiles (texel over about 50 m) draw no stored detail and the detail fades in over two depths, as the
   per-tile micro detail does, so the coarse levels need no pages. The meso gullies are off in a stored export.
4. **Hydrology sampler and bakes** read the same function: pages for the sampled region resident first.
5. **Water**: the export's water solved again on the stored level (flowWater / fine export), then
   `waterAcceptance.mjs` planet-wide, `checkWater.mjs`, and a random survey of river and lake views.
6. Tile bench and frame timing against today (`tools/perf/tileStageBench.mjs`).

## B. Complex terrain (carve lab) in the game

1. **Plumbing into production** (independent of heights): cut-tile index lists and their draw bucket in
   `TerrainPass.js`; one depth across a rim and one-depth steps in `quadtreeTraversal.wgsl.js`; batches around holes in
   `tileStreamer.js`; the insert meshing and segment pool; `@invariant` on the terrain's vertex outputs.
2. **Where features go, from the oracle** (an export of landform-feature records: kind, line or point, frame,
   parameters):
   - gorges: rivers whose stream power is high where they cut through hard rock or a plateau's caprock;
   - cliff bands: steep ground where the surface crosses a hard layer (the layer position exported: `uplift_total`
     and the bedding's tilt and thickness, smooth fields);
   - waterfalls: knickpoints, where a river's bed steps over a hard layer or a hanging valley joins a trough.
   The stored L2 is the reference ground the features are measured from.
3. **Better features**: walls with hollows, alcoves and real overhangs (the 3-D `featureSolid`), not a plain cut.
4. **Waterfalls in the water**: the river's level steps at the fall; a falling sheet (its own mesh), plunge pool,
   foam and mist; the water solve knows the step.

## Done

- A3, A4: the stored level streams (`storedDetailCache.js`: coded pages in an export's `detail.bin`, decoded in workers
  into an atlas with a page table, least recently used out; tiles and the hydrology sampler hold the pages they read;
  coarse tiles none, by the texel-size weight in `storedDetail_d`; the meso gullies compiled out in a stored export).
  Checked: a bake with the stored level less one without equals the quantised res at every land cell of a window
  (max 0.002 m); tile bench (35 sites, 4 LODs, both arms twice): full tile 0.83 -> 0.53 ms GPU at top clock, wall
  4.6 -> 3.7 ms, page waits included. Tests: `storedDetailCache.test.js`, `storedDetailCodec.test.js`.
- A2 tooling: `build_stored.py` cross-fades overlapping windows and writes the v2 export (`buildStoredDetail.mjs`).
- The planet-cut setup is shared (`planet/oracleTerrainConfig.js`): the carve lab draws the oracle's ground
  (`carve_lab/index.html?planetCut=4&oracle=NAME&face=F&u=U&v=V&search=0`) and cuts its gorge into it.

- B2, first pass (2026-12-20): `tools/erosion-oracle/features/placement.py` on L1 planet-wide, from the oracle's own
  rock model (a formation's hard base over the softer rock below, a plateau's caprock; Rock.hardness at rock-frame
  elevation): 4 612 cliff bands (2 897 over 1 km, 7 450 km; plateaus 27 % of their cells, domes, alpine; hills and
  coasts rare, gentle ground none), 252 gorge reaches (682 km, depth p50 224 m; plateaus first), 104 waterfalls on hard
  beds (drops 12 / 31 / 73 m). Records in `spherecraft-erosion-data/oracle/features-2026-12-20/features.json`
  (directions, lengths, contrast, outcrop height, score). [Planet map](features-2026-12-20/planet-features.png),
  [cliffs](features-2026-12-20/sheet-cliff.png), [gorges](features-2026-12-20/sheet-gorge.png),
  [waterfalls](features-2026-12-20/sheet-waterfall.png). Open: the oracle makes no hanging valleys (tributary junction
  drops p99 5 m: the trunk glacier does not over-deepen; simulator backlog); mountain blocks give speckled bands (the
  game instantiates by score near the camera); refine on the stored L2 (50 m) once the planet run is done.

- B1, first version in the game (2026-12-20): the lab's machinery in `core/world/carve/` (the lab imports it); pins
  in the GPU traversal (`QuadtreeGPU.setCarvePins`); cut tiles routed by the draw list to buckets of their own with
  the hole's index lists, and the instance of every pinned tile recorded (`TerrainPass.setCarveCuts`); the terrain
  vertex placement shared (`terrainVertexPlace`, `@invariant`); the streamer requests and keeps a feature's tiles
  (`setCarveTiles`); `carveSystem.js` runs the cut before the traversal each frame and draws the insert in the
  terrain pass (`insertDraw.wgsl.js`, rims through the terrain's own vertices). One feature from the URL:
  `planet/index.html?planetCut=4&oracle=t18kcu9s&carve=gorge&carveAt=2,0.3896,0.3844`; probe
  `tools/perf/carveGameProbe.mjs`. Checked: gorge with its bridge cut and drawn, no gap at the rim at 12-90 m; the
  terrain's render unchanged without a feature (against 917713c served apart). Fixed on the way: the carve table had
  taken the draw list over the 10 storage buffers a stage may bind (the pass had fallen back to the materials).
  Since: the insert's ground shaded by the terrain's own fragment (`terrainShade`), indistinguishable beside it.
  Coarse tiles lowered to the feature (2026-12-20): tiles coarser than the carve depth on the feature are shaped as
  they are generated (`TileGenerator.tileShapers`, `TileShaper.shapeGenerated`: the feature's uppermost surface into
  height and normals, the ground's slope in the normal's alpha made again), and the resident ones made again once
  the feature is measured (the terrain-input version, `markTerrainInputChanged`, so tiles in flight are redone
  too); the finer tiles the mesher reads stay plain. The hole is cut from where its nearest point wants the carve
  depth (the lab's rule, in place of a fixed 2.5 km); until the cut is drawn the tiles at the hole are pinned one
  depth coarser, where they are shaped. Checked: a 512 m gorge reads as a trench at 4 km before any cut, at the same
  place and shape the cut then draws; about 0.17 ms per shaped tile, 8 tiles per feature.
  Open: the trench changes colour where the cut takes over (the insert's walls in the lab's rock shading, the shaped
  tiles in the terrain's cover: glacier ice at the test site); to be one look, the insert's walls should go through the
  terrain's rock material with their own normal (which would also give them moonlight). One feature at a time;
  placement records not yet read.
  Lighting and occlusion of the features: later (owner, 2026-12-20). Found: at night the insert's rock is black (the
  terrain's `lightAt` has a night floor of 0.30 the insert lacks); lit with `lightAt` it matches the terrain at night,
  but by day its shaded walls lose their depth (the terrain has no occlusion at a gorge's scale). The way: sky
  visibility per mesher vertex, rays through the feature's own solid (a fourth vertex word: the 96 bits are full),
  as `lightAt`'s `open`. Probe at night: `SUN_UP=-0.5 node tools/perf/carveGameProbe.mjs ...`.

- B2, landmarks (2026-12-20): big carved features sparingly (owner): `tools/erosion-oracle/features/landmarks.py`
  takes the best records of each kind 15 km apart (and any two 4 km apart): 299 on the planet (58 gorges, 231 cliff
  bands, 10 falls), `landmarks.json` beside the export's rivers. In the game with `?landmarks=1`: a gorge landmark
  within 8 km is surveyed on the game's ground (`core/world/carve/landmarks.js`: cross-sections along the record, the
  channel's line, a floor that only falls, the reach of most relief up to 1.2 km) and placed as a gorge on that line
  (`gorge.js`: heading, path, valley floor; `CarvedFeature` measure hook), dropped past 12 km. Works end to end
  (`tools/perf/landmarkProbe.mjs`), but the slot it cuts in a V valley's floor looks dug (limits log L9): the gorge's
  form must change to walls rising from the floor. Survey tool for any kind of record: `tools/perf/featureSurvey.mjs`.
  Limits and needed changes: [FEATURE_LIMITS_LOG.md](FEATURE_LIMITS_LOG.md); ideas by setting and the identity of
  areas: [COMPLEX_TERRAIN_CATALOGUE.md](COMPLEX_TERRAIN_CATALOGUE.md).
  Since (2026-12-20 night): gorge landmarks are stepped valley sides (`features/steppedSlopes.js`: cliffs and
  benches at hard beds at absolute heights, no line needed, fading where gentle), cliff landmarks a tall riser at the
  record's outcrop; several features drawn at once; the common tier `?outcrops=1` (`core/world/carve/outcrops.js`:
  one per 512 m tile on steep ground, regional styles). Random survey: landmark 7 and cliff 182 good; most gorge
  landmarks' valleys too gentle for steps (L14); rock lines on ice (L15). Fixed on the way: holes from culled tiles'
  rim vertices, the draw list's cut buckets (one tile each), kerbs and ribbons on gentle ground.

## Order

A1 runs in the background from the start. A2-A4 next (they make the stored level usable and testable in the game),
then B1 (plumbing), B2 (placement), A5 (water on the stored level, once A1 is complete), B3-B4.
