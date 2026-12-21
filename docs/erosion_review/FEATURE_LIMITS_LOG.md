# Carved features in the game: limits, needed changes, ideas

A running log, kept while the complex-terrain machinery (`core/world/carve/`) is joined to the erosion oracle's
terrain (plan: [INTEGRATION_PLAN_2026-12-19.md](INTEGRATION_PLAN_2026-12-19.md)). Each entry: what the limit is, where
it comes from, and what would lift it. Ideas go at the end as they come up. Newest entries last in each section.

## Direction (owner, 2026-12-20)

- Big carved features sparingly: landmarks, one now and then, the best of the records with wide spacing.
- Small features common: additive rock outcrops, slabs and loose blocks (the lab's `carve_lab/additive/`), placed by
  local rules (hard rock, slope, the outcropping beds) near the camera.
- Long canyons as a chain: carved segments only where walls are vertical or overhang, heightfield canyon between them
  (Ideas below).

Later the same night (owner, with reference photos: big overhangs over a river, cantilevered prows, rock shelters,
sea arches, an amphitheatre behind a waterfall): carving is for what VERY clearly reads as something other than
heightfield, at any size: overhangs, roofs, shelters, arches, undercut rock. Small cliffs and ledges a heightfield can
approximate are not worth carving (the stepped slopes and outcrops stay opt-in only). Texturing and lighting of the
carved geometry last.

## Survey of the gorge records in the game (2026-12-20)

`tools/perf/featureSurvey.mjs` at 8 random gorge records (seed 1), looking along the valley from 450 m, and 3 from
above: the valleys are broad (floors 100-300 m: 0012, 0234, 0236, 0247), one a narrow V between rock walls (0015),
one a deep V in snow (0163). No river at any of them: the export draws rivers from 4 m³/s (`rivers.json` qMin 4;
half the gorge records carry less) and has water only in its fine windows (355 rivers).

## Limits

### L1. Gorges are short slots; the records' gorges are river valleys of 0.3-19 km (2026-12-20)

- Records (`features.json`, from L1 `l1-t18k`, 252 gorges): length 268 m to 18.7 km, median 1.5 km, a quarter over
  3.4 km; relief 126-579 m (median 224 m); every one carries a river (Q 1-105 m³/s, median 3.3).
- The gorge generator (`features/gorge.js`): a slot cut into flat or rolling ground, closed at both ends; patch length
  48-512 m, rim 4-140 m, depth 3-90 m (the lab's ranges); runs along the patch's x or y, its own meander and a
  diagonal drift (no given path); a table of 256 stations along its length.
- The patch: a feature lives inside one patch-tree root tile (depth 6: 4.1 km on the 131 km planet, 2R/64, so 8.2 km
  at twice the radius) and must have terrain on every side (`holeInside`).
- Needed for 1 km+ gorges:
  - a plan from a path: the centre line from the record's polyline (resampled to stations), not an axis plus meander;
    a path that turns back on itself split where its direction along the patch reverses;
  - open ends: a valley gorge continues into the river valley above and below (ramps that meet the valley floor),
    not rounded closed ends;
  - longer than a patch: consecutive features along one path, each in its own patch, sharing a station at the joint
    (the same plan values there, so the walls meet), or a patch tree whose root is the path's bounding tile at a
    coarser depth (fewer, larger patches: the hole mask and the mesh budget grow with it);
  - the mesh budget (`meshBudget.js`) per feature, measured for a 2-4 km gorge at 8 m lattice;
  - water: see L2.

### L2. A gorge cut under a river leaves the river's surface where it was (2026-12-20)

- Every gorge record is a river (Q >= 1 m³/s), but the game draws only those from 4 m³/s, and only in the export's
  water windows (survey above). Where it draws one, it draws the oracle's rivers at their own surface heights (river field, carve
  of the bed at tile generation); a floor lowered by a carved feature is not known to the water, so a slot sunk under
  the river shows the water sheet in the air over it.
- Ways: (a) a gorge that keeps the valley floor where it is (walls rising from the existing floor and river: an inner
  box canyon, the V's lower slopes removed), which needs no change to the water; (b) the water told of the carved
  floor (its surface along the reach from the feature's floor; falls where the floor steps), which is also what
  waterfalls need.

### L3. The cliff generator needs the lab's stand-in landform (2026-12-20)

- `features/cliffs.js` cuts strips along wall lines that come from the lab's landform (`landform.js`: plateau, bench,
  floor and lines). The game's ground is the oracle's heightfield; it has no landform, so the generator cannot run.
- Records (4 612 cliff bands): length 0.6-49 km (median 1.2 km), outcrop height `outcropZ`, contrast, slope >= 0.45,
  caprock or not.
- Needed: a cliff generator on real ground: the wall's line from the record (the contour at the outcrop height on the
  measured ground), the hard bed above it standing, the soft rock below removed back under it (subtractive: undercuts,
  overhangs, hollows, as the soft layer erodes under the cap), talus below; long bands split into patches as in L1.

### L4. One feature drawn at a time (2026-12-20; lifted for features apart)

- Since: every feature whose cut is ready is drawn, nearest first, if its pinned tiles are none of a nearer drawn
  feature's (the same tile, or one inside or around it: their depths would contend in the traversal) and the draw
  list has room (128 cut tiles, 248 pins); the others stay held at their shaped tiles. Each has its own hole lists
  (kept list only in the game: the removed list served the lab's ghost view and doubled the memory; room for 8 tiles
  to start, growing), insert uniforms and bind group; the pin table is shared (an insert finds its tiles by face and
  place). So features about a carve-depth tile apart (1 km at an 8 m lattice, 512 m at 4 m) draw together; closer
  ones need one feature for both (a composite generator per patch: Ideas).
- Each cut tile costs a draw call per tile class (6): 100 cut tiles are 600 indirect draws a frame; a multi-draw (or
  one bucket per feature with an index offset per instance) would make it one per class.

- `carveSystem.js` draws the nearest feature whose cut is ready; pins 96 slots (`PIN_SLOTS`), cut tiles 32
  (`CUT_SLOTS`), one insert uniform block and one hole index set. Placement from records needs several near the
  camera at once.

### L5. Records are placed on L1 (201 m cells) (2026-12-20)

- Positions and paths are good to about a cell; a gorge's line along the real channel at runtime needs the finer
  ground (the stored L2, 50 m, once the planet run is done; or the measured ground at the site).

### L6. The trench changes colour where the cut takes over (2026-12-20; rock colour since matched)

- Since: the insert's rock is the land's (the province's lithology from the tile's climate, the terrain's rock tones;
  the feature's beds as its banding) and lit by the terrain's `lightAt` and the moon (no more black faces in shade,
  no tan rock in grey country). Still: glacier ice on the shaped coarse tiles against rock on the insert's faces.
- Coarse tiles are shaped (`TileShaper.shapeGenerated`) and drawn with the terrain's cover (at the test site glacier
  ice); the insert's walls with the lab's rock shading. One look needs the walls through the terrain's rock material
  (side-projected cliff layer) with their own normal, or the coarse tiles told the feature's rock. The splat of a
  shaped tile is made from shaped heights (refinement copies height from the pool), its tile ids from plain ones.

### L7. Lighting and occlusion of the features: later (owner, 2026-12-20)

- At night the insert's rock is black (the terrain's `lightAt` has a night floor the insert lacks). Lit by `lightAt`
  it matches at night, but by day its shaded walls lose their depth: neither has occlusion at a gorge's scale. Needed:
  sky visibility per mesher vertex (rays through the feature's solid), stored in a fourth vertex word (the 96 bits of
  `packVertex` are full), as `lightAt`'s `open`.

### L8. A feature must lie inside one patch tile (2026-12-20)

- The patch tree (`patchTree.js`) is one tile of the face's quadtree, and the hole must be inside it with terrain all
  around (`holeInside`). A hole across a tile boundary takes the coarser tile that holds both sides (landmarks.js tries
  root depths 6 to 1); across the face's centre lines (u or v = 0.5: a boundary at every depth) or a cube face's edge
  no tile holds it, and the feature is not placed.
- Needed: a patch of several root tiles (2 x 2 at the finest depth that holds the hole), or features split at face
  edges (two features meeting at the edge, as a chain: L1).

### L9. A slot cut into a valley's floor looks dug, not grown (2026-12-20)

- First landmark gorge in the game (landmark 7, record gorge/216: 4.4 km, relief 579 m, a narrow V between rock
  sides; `node tools/perf/landmarkProbe.mjs 7 OUT`): surveyed, placed, shaped and drawn without errors, but the
  feature is a trench 7 m deep along the floor (the valley falls about 1 % there, and the floor may not climb
  downstream), its rock tan against the valley's grey (L6). A dug moat, which the owner has ruled out.
- The cause is the form, not its size: a gorge record is the valley itself, deep and narrow at 200 m; the carve should
  make the valley's sides into walls rising from its floor (steepen the V from the floor up: vertical and
  overhanging walls, alcoves, ledges), the floor and the river left where they are. That needs no grade limit, keeps
  the water right by construction (L2), and is the same machinery as cliffs and overhangs on steep slopes (the
  catalogue's common tier). Next for gorges: a valley-wall generator in place of the slot.
- The rock's colour and bedding should come from the terrain's own lithology (`climate.a`, biomeLithology), not the
  lab's two themes: a feature's rock must be the land's rock.

### L10. Walls straight from a valley's floor need a floor as wide as they are high over the slope (2026-12-20)

- Subtractive only: a vertical wall H high in ground rising g metres a metre removes a wedge H / g wide, so walls
  rising from the floor of a V (`features/valleyWalls.js`) stand on a floor 2 H / g wide: in this valley (g about 0.5)
  20 m walls on a 70-130 m floor, a plinth along the foot of the slopes. Kept for slot canyons in flat benches and
  for wide-floored valleys.
- What works on slopes: steps (`features/steppedSlopes.js`): at the hard beds' tops the ground in the band below is
  cut to a bench falling at a share of the slope, a vertical face along the bed's contour; the beds horizontal at
  absolute heights, so they outcrop at one height on both sides of a valley. No line needed; fades where the slope
  is gentle (floors, plateau tops stay). Gorge landmarks use it now (risers 15-45 m from the record's depth).

### L11. A cut's tiles beyond the draw list's slots left holes; culled tiles' rim vertices made sheets (2026-12-20, fixed)

- Fixed at the root: the draw list's cut buckets hold one tile each (they had room for every tile: 7.9 MB for 32
  slots), so 128 cut slots and 248 pins cost a few kB (`terrainDrawList.wgsl.js listWords`); a cut that still does
  not fit is not drawn in part (the feature stays held at its shaped tiles, `stats.overflow`).
- A rim vertex joins a terrain tile's own vertex; where that tile was not drawn (culled off screen or behind land) the
  vertex was dropped to a fixed clip position, and triangles from it to visible inner vertices drew sheets across
  the view. Rim vertices now carry the ground's height they were meshed on (`packRim`'s third word) and stand there
  when their tile is not drawn.

### L12. Steps on slopes at the threshold ran as kerbs (2026-12-20, fixed)

- A riser's height followed the slope's steepness down to nothing, so where a slope hovered at the threshold a riser
  of a metre or two ran along the contour: a kerb of rock on grass (survey, landmark 215). Risers now emerge only once
  their share would be 4 m, then grow to full height: a cliff tapers in or is not there.

### L13. Shaping coarse tiles for every feature at every depth (2026-12-20, fixed)

- Placing or dropping a feature made again the coarse tiles over it down to depth 0. Now only tiles fine enough to
  show it (its hole's narrower side two of their texels): fewer tiles made again as features come and go near the
  camera, which the common tier needs.

### L14. Most gorge landmarks' valleys are too gentle in the game for steps (2026-12-20)

- Random survey of gorge landmarks (seeded: 215, 236, 291; and 7), each with the same poses without landmarks and
  the difference (`tools/perf/landmarkProbe.mjs`, BASELINE=1): only landmark 7 (a narrow V between rock sides) gets
  stepped sides; at the others the steps add nearly nothing, because the valley sides within 250 m of the channel
  rise 0.3-0.5 m a metre: the record's relief (126-579 m within two L1 cells, 400 m) is spread over a wider valley
  than its 200 m cells suggest. What did appear were faults: a rock ribbon at a valley's foot (a tall bed's riser at a
  small share of the steps) and a thin raised line along a floor. Fixed: a riser stands only where the steps' share
  passes 0.35 (steep ground), then grows to full height.
- So a gorge landmark needs a gorge in the ground first: the canyon's cross-section in the terrain (the heightfield
  canyon of the Ideas, offline or in the tile generator), its steps and overhangs carved in that. Stepped slopes alone
  only dress valleys that are steep already.

### L15. Rock steps on ice-covered ground read as pencil lines (2026-12-20)

- Cliff landmark 69 on a snow dome: risers of a few metres, rock against the terrain's ice cover, look like dark
  strokes. Partly the gentle-ground fault above (fixed); and the insert's faces are bare rock where the terrain draws
  glacier ice. Needed: the land's cover on an insert's benches (snow, ice: the terrain's cover from the tile's
  climate, as the rock already is), and no landmarks or outcrops where the oracle has the ground under ice
  (placement.py's ice flux).

### L16. Bluffs and arches: what reads, what does not yet (2026-12-20 night)

- Bluffs (`features/bluff.js`, cliff landmarks): one wall of 40-90 m, a cap overhanging half its height, rock
  shelters at its foot as deep as the wall is high, prows and bays, its height varying along it. Seen from beside or
  below it reads as not heightfield (landmarks 128, 79, 22, 170); from far it is a band with a dark lip. Not yet: its
  benches and talus are smooth untextured surfaces (pale blobs: texturing, last; roughness added), its overhangs'
  undersides black (lighting, last); on snowy ground it shows little (landmark 5).
- Arches (`features/arch.js`, `?arches=1`): see-through openings, unmistakable. The game's ridges are broad (falls of
  0.3-0.6 a metre over 32 m), so openings are short tunnels of 15-45 m, rare. Needed for the reference look (fins,
  headlands): the fin carved as well as the opening (its flanks cut back to a thin wall), and sea arches where a
  headland meets the sea (the coast in the oracle's export).

### L17. Rifts at random places read as quarry pits (2026-12-20 night, strict review)

- Rift landmarks (landmarks.py: flat temperate land; landmarks.js riftSpec: the slot gorge with its own meander, or a
  short wide basin) in the game (landmarks 177, 179): a polygonal pit with straight vertical walls striped evenly, a
  flat pale floor with dots for boulders, grass to a knife edge. Out of place and man-made: no process would leave it,
  nothing around it says why it is there. Off in the game (?rifts=1 to look).
- The owner's rule: be a strict critic; every feature must be imaginable as the work of a process (tectonics,
  volcanism, ice, karst, impacts) and fit its place. So a plains feature starts from its process:
  - collapse sinkholes (karst over a cave system, or a lava tube's roof): roundish shafts, bell-shaped (overhanging
    all round), a broken rim with the ground sagging towards it, a debris cone or a lake on the floor; several in a row
    along the drainage underground. Where: humid layered country (prov_strata, hum).
  - fissure rifts (tectonic extension on a lava plain, Þingvellir): long nearly straight cracks, several parallel and
    offset (en echelon) at the region's stress direction, one side stepped down, columnar walls, blocky debris.
    Where: domes and swells (prov_dome, prov_swell).
  - slot canyons on caprock plateaus: along a drainage line, from a knickpoint, sinuous and water-smoothed, open
    downstream. Where: prov_plateau, along small channels.
- The deep gorge landmarks in valley floors pass this test (a river's gorge where the valley is); the bluffs mostly.

### L18. Review of the night's last round (2026-12-20, strict)

- Owner: geometry first, then texturing once the geometry convinces; lighting out of scope. The purple-starred bluff
  (landmark 22, from the side) is a real-world-like layered exposure: refine its texture, its surroundings' and its
  geometry a little. Gorges and rifts as they are fit a sandstone desert (Arches-like), not green or snowy land.
- Done: gorge and rift landmarks only in dry warm layered country (oracle hum < 0.4, temp > 4, strata or plateau);
  slot landmarks along desert washes (the oracle's own drainage, Q 0.05-2); gorges vary along their length (bays,
  narrows, floor steps); rims slump into rounded shoulders; sinkholes as collapse shafts.
- Still not convincing (landmark 177, a slot along a wash): its course is natural, but its walls are smooth grey
  vertical panels and its rim a cut edge (now slumping, not yet seen); the "dry" country is steppe grass in the game,
  not slickrock: the land's own look must match (sandstone where slots are: the texturing step, and the terrain's
  cover). Sinkholes: bedded walls with grass on the ledges read as a collapse; the beds too evenly spaced.
- Next: additive formations (owner's references: sandstone fins in rows with domed tops, jointed tors and outcrops
  of rounded blocks, a boulder with a cave under it, gritstone edges): the lab's additive rocks (carve_lab/additive:
  convex blocks sharing bedding and joint planes, meshed into a library) brought to the game and grown to 10-40 m
  formations with rounded weathering.

### L19. Additive formations through the carve machinery; and features need their landscape (2026-12-20, strict)

- Additive works in the game with no new renderer: a feature's solid is the ground's union with rock
  (`features/formation.js`): meshed above the ground, the terrain cut away under it, coarse tiles shaped with its top.
- Fins: first as separate slabs (a row of tombstones: man-made), then as a sandstone bench cut by joint slots (a toast
  rack), then narrower with each fin its own height and rounded tops: from the side a fin group like the reference
  (Arches). From their ends a smooth rounded mass. Tors (stacked rounded boxes: crates) and hoodoos (a box on a stub:
  a table) fail and are not placed.
- Fin fields as landmarks (landmarks.py: 247 in dry layered country, joints one way per 40 km region): in the game
  they stand alone on flat steppe grass: a rock dropped on a meadow. The oracle's dry layered country is golden
  steppe in the game, not sandstone; real fins rise from a sandstone country (slickrock benches, sand, other
  outcrops). No carving fixes that: the terrain around must show the geology (its cover and exposed rock by
  lithology, the land's own colours), which is the terrain's cover and texturing, after geometry.
- Root cause for several failures tonight (rifts, slots, fins): features placed by the oracle's fields into a terrain
  whose look does not express those fields. Next: place by the game's own look as well (where it draws bare rock),
  or give the terrain's cover the oracle's lithology (sandstone country drawn as such).

### L20. Tors and edges: the hill's own rock, not objects on it (2026-12-20, strict, owner's references)

- Rejected: sandstone fins on a meadow, a lone spire on a smooth mountain slope (poles), and a first tor of stacked
  slab boxes. All three read as objects set on the ground: nothing round them says the rock belongs there. Spires are
  off (`?spires=1` to look); fins wait for sandstone country (L19, and the owner's Arches / Monument Valley pictures:
  red slickrock ground, red sand, talus of broken blocks round the buttes).
- What works (owner's gritstone reference): `formation` kind `tor` as an *edge*. One body of rock whose top is the
  hill behind it plus a few metres, its front breaking down where the slope steepens, cut by its joints (upright ones
  across and along the edge, beds as grooves near the surface) into blocks, each at its own height, reach, lean and
  rounding; soil banked into its foot and joints, scree in streaks only below a face, fallen blocks (clitter) spread
  downhill. On a flat top the same rule gives a free-standing tor. Placed by `?tors=1` (outcrops.js readTors) at convex
  places (brows, tops) with slope under 0.55, in tor-country regions. On 40-degree all-rock slopes it added nothing
  (slits in busy rock): those slopes have the bluffs and stepped outcrops.
- Still weak: on dead-flat land a long edge can look like a ship (its band is long and its top level); the pale
  joint faces read a little like drips; clitter is one shape of boulder.
- Rules learnt: (1) an additive feature must be continuous with the ground's surface (its top the hill's, soil over
  its low parts), not a solid set on it; (2) its surroundings carry the process (scree under faces only, blocks
  downhill); (3) no straight continuous lines: every joint and bed varies along its length and between blocks;
  (4) judge in the game at brows and tops, not in the lab's bare ground.
- Small ones are worth it only in numbers (owner): dozens in a few hundred metres, in some areas. Done as
  `features/knobs.js`: one insert per site (224 m) with up to 24 knobs placed by measure() on the ground's most
  convex places (biggest on the most convex), each the edge's rule small (jointed body, part level and part the
  ground's top, soil in its foot), blocks round them; its hole only round each knob. Rock country regions get tors
  now and then and knob fields commonly (outcrops.js regionStyle, one joint direction per region). Cost: 0.05 ms for a
  drawn field (carveCostBench). Not on slopes over 0.6 (bare rock there already: knobs vanish into it). The lab's
  plane slope has no convex places: judge them in the game. Turf meets rock at a ragged but sharp line; still a 1 m
  blend from the vertex interpolation (insertDraw's smoothstep on the land share).

### L21. Waterfalls: the river's own drop at a lip, then the look (2026-12-20)

- The water worker had a fall bake (riverFeatures.js: an isolated steep reach's drop gathered into a lip with a
  plunge pool; never more drop than the reach has) but it was off, and the oracle's rivers never passed through it.
  The oracle's own 104 waterfall records are all on streams under 2.5 m3/s, which the game does not draw (from 4).
- Now: `oracleRiverRecords(..., { falls })` bakes before anything reads the points (82 falls on t18kcu9s, drops 4-12
  m), `?falls=1`. Three things undid a fall on the way to the screen, each fixed at its cause:
  (1) the river field smooths the level over 32 m (the accordion bands): a fall's own drop is kept out of it
  (`fallSlope` 0.5; the oracle's reaches top out at 0.38); (2) rocks are densest on the steepest bed (the cascade
  sequence), so the fall was a boulder chute: a fall has no bed under its water, no rocks on it; (3) the water's
  look took the planet's up as the surface's normal: it now gets the field's tilt (`whiteFallSteep`), and a steep
  sheet streams with aerated water.
- Seen from downstream it reads as a waterfall in a rock cleft (the bank cut below the lip is the gorge a fall
  makes); from below in shade the sheet is grey-white.
- The rock (`features/falls.js`, with `?falls=1`): placed from the water's own fall records (WaterService.fallsNear:
  lip, course, width, levels), reading the water's carved ground (CarveSystem.setWater, `carvedGround`: the channel
  kept inside the insert; L2's root for features on rivers). An alcove under a caprock behind the sheet; the cleft
  below squared into upright, ragged walls that follow the river's course (its record's centreline, 16 points), stand
  only on dry ground (the carved ground above the river's level there: rock never covers water), rise to the least
  of three ground samples behind them (no fins) as a rim band that comes down to the slope behind, turfed back from
  the edge. Rock texture only where the surface moved off the ground. Fall 5 reads as a fall heading a slot; where
  the banks are low (fall 2) the walls stay away and the river is left as it was.
- Mistakes on the way (each a rule now): walls on a straight line left the bending river under rock; rock material
  by steepness painted untouched slopes; walls filled out to the bank top as a pale platform; walls rose to a bank
  sample beyond a falling ground as fins.
- Open: the alcove is hard to see from downstream (it is behind the sheet: needs a side or close view and mist);
  one far wall from the side may still stand a little proud of the ground behind; no mist; region-wide water checks
  (checkWater.mjs) not run, so falls stay opt-in.

### L22. Cascades, not single falls; a falling curtain (2026-12-20, owner: "moats too uniform, the fall not a fall")

- Owner: the carved river walls read as man-made moats (one cross-section along the whole length); the fall was not
  a waterfall (a 50-degree ramp of white water); foam does not wrap rocks into eddies. Wanted: width, depth and shape
  varying all along; small, large, tall and stepwise falls; pools opening into ponds between.
- Bake (riverFeatures.js riverCascades): a steep reach (slope >= 0.06 over 60 m, >= 40 m long, cut at 260 m) is a
  cascade: 80 % of its drop in steps of long-tailed heights (typical 3-9 m a cascade, max 30), some staircases of
  2-3 close steps; each step near upright (length 0.1 x drop, at least 1.2 m); a level pool after each, widened
  (into a pond when long) and deepened at the plunge; the lip narrowed. t18kcu9s: 159 cascades, 319 steps (p50 3.3 m,
  p90 6.3, max 15), +3 % river points. The pools' foam is their own slope's (the reach's steep slope had made every
  cascade white all over), concentrated where each sheet plunges.
- Rock (falls.js, one insert a cascade): walls along the course whose clearance wanders at two scales per side,
  notched at lips, bayed round pools, undercut at the water line, ledged by beds, broken into jointed blocks (each at
  its own distance and height, some broken down); only where the gorge is 3-6 m deep or more (a low rock bank along
  a shallow channel was the moat); none in stretches; dry ground only; an alcove behind each step.
- Water (fallCurtain.wgsl.js, NearWaterRenderer.setFalls from WaterService.fallsNear): each step of 1.5 m or more a
  ballistic sheet off the lip (the river's speed there, gravity), glassy over the lip then aerated strands pouring
  down at the speed gained, split into tongues with the rock showing between, ragged edges, mist billowing at the
  foot.
- Foam (owner: it should flow round rocks into eddies and turbulence): the near simulation's foam field (water debug
  view 12, fallProbe DEBUG_MODES) was at its cap over the whole channel of a rapid, structure only as thin rims at
  rocks. Causes: the oracle rivers' foam hint was white from a 3.4 % slope (now stream power, rho g Q S / width:
  whitewater from 100 W/m2, white from 2000); the solver made foam wherever the flow was supercritical (now from Fr
  1.6: smooth supercritical sheets are glassy) and the reach's foam evenly (now 0.6 of it, its work contrast
  squared). The look gained some clear water round rocks; the field is still capped down a fast channel's middle.
  Open: eddies need the solver to resolve recirculation behind rocks and the look to draw foam as streaks carried
  along the flow, not threshold blotches (a deeper piece of the whitewater work).
- Still: a narrow tall fall reads as a waterfall now (cascade 134); the pools' near water is the field's surface with
  the simulation's foam, not yet boiling; some walls still a continuous bank, small spikes on some bank tops and
  stretched texture on broken block tops; foam wrapping rocks (eddies) not looked at yet in plain rapids.

### L23. Iterated to production quality: what was wrong underneath (2026-12-20 late, owner: "iterate until top indie level")

- Foam: the near solver's foam was at its cap over a rapid's whole channel (debug view 12). Made only where the water
  works clearly harder than round it (squeezed past rocks, chutes) and breaking measured against the reach's own
  Manning slope: foam runs in lines round rocks, clearer water in wakes. Handover at 120 m unseen.
- Cascade levels: the bake raised the water upstream of each step over its banks (clamped by the field: the step
  smeared, curtains floating). Lips now sit on the river's old level and pools are cut below it to the next lip
  (worst rise over the old water 7 mm). The river field's level limit (no walls of water at low banks) turned every
  fall back into a ramp starting upstream of its lip; falls now pass it (S.fall). tools/perf/fallsCheck.mjs (random
  survey, field level vs record at lips and pools): lips median 1.64 -> 0.42 m, the rest whole-reach containment
  offsets; the curtains take their lip and drop from the field itself, so they leave the drawn water by construction.
- Walls: filled to a flat level per place (plates with straight edges where a valley side crosses); now they put back
  the natural ground the channel's carve took (the feature samples it), an upright face, the land's surface on top.
- Curtain: its index grid was built from quad counts (gridIndices takes vertices): a sawtooth down both edges;
  streaks now plain noise stretched down the fall (ridged noise drew crackled ice), band-limited; the river field's
  and the near simulation's near-upright faces draw nothing under it.
- Knobs, tors, cascades: their land share drawn with a sharp antialiased edge (crispLand). Tors on flat tops domed,
  uneven stacks, no front fall (the "ship").
- Open: falls stay opt-in (?falls=1) for the owner's look; small steps under 1.5 m have no curtain (the field's
  surface, under 60 degrees, draws them); low knobs read as flush slabs.

### L24. Falls: one cause each for the owner's arrows (2026-12-21, owner: specks, man-made walls, seams, black spot)

- Flat walls left and right of a fall: the river field banked the valley on the cascade's pool level, so a 15 m pool
  dug a trough out to the bank's full width (to 160 m) below every fall, its head a straight cliff across the valley
  (top views: a rock band through the fall, an X at fall 4). Now the valley's bank stands on the river's old level
  (point field 8, which the bake leaves) and the gorge is a slot under it (riverField.js `gorgeSlope`, test "cuts a
  cascade's gorge narrow"). The insert (falls.js) only takes rock away inside the slot (air between walls over a
  shelf at the water) and fills back the few metres of slope the field's raster draws, its top the ground just
  beyond: the walls' top is the land's own surface by construction. Walls keyed to the gorge's depth (old level over
  the pool), not to the land's height over the water (a V valley gave moats); faces shared by walls and air (no
  slivers); blocks eased (no sawtooth); rock only on faces and their top edge; relief in proportion to the walls.
- White lines and dashes across falls (insert closed: insertCheck open 0, rim edges = outline): each insert vertex
  was shaded from the drawn tile under it with uv clamped; a triangle across a tile edge swept its uv over the whole
  tile, a squeezed copy of its ground along every tile edge (insertDraw.wgsl.js: non-rim vertices take their
  segment's tile, uv unclamped). Also found: pieces meshed against tiles that were made again later (the river carve
  arriving) were never meshed again (104 stale at fall 0): now rebuilt by the tiles' content version
  (tileStreamer carveContentOf, carveSystem _dropStale).
- Blue specks beside the curtain, and the blotched sheet over the whole fall: the water's own surface down the step
  at 45-60 degrees (the near solver smooths a step over a few cells), drawn with the reach's foam; faces from ~46
  degrees now draw nothing (the curtain is the falling water), the curtain spans the lip's whole width.
- The black spot in the rapid: no NaN; a small stone seen from its shaded side, lit by the ambient alone (the
  stones' shade was black beside the hills' grey). Stones now take the ground's own daylight (terrainPass lightAt:
  sky and bounce); under the water darker and olive with depth. Rocks: cascade boulders 0.1 -> 0.04 per m2,
  radius to 3.0 m (owner: a rapid read as a boulder field with no rocks round it).
- Foam: the solver's 0.5 m foam field read bilinearly drew its cells as diamond contours ("pixellated"): clamped
  Catmull-Rom; streaks along the current inside and at the edges of patches (whitewaterLook.wgsl.js).
- Open: the alcove behind the sheet is small now (it hollowed the walls into plates); submerged stones still read as
  smooth teal discs (no refraction of what lies under the water); the curtain up close is a flat sheet.

### L25. Butte (prototype, 2026-12-21, owner's Monument Valley reference): not yet good

- `features/butte.js` (?carve=butte&carveAt=F,U,V&lattice=2; never placed on its own): an upright fluted sandstone
  block with a shoulder, soft beds worn into recesses, a jutting cap, an optional spire, on a gullied talus pedestal
  with fallen blocks; its own red rock in bands. First look in the game (beside river 211, a V valley): a small
  round cylinder on a huge flat apron cut off by the footprint's circle, pale uniform sand; wrong place.
- Fixed since (not looked at again): the talus falls to the land within 2 L (concave, ~35 degrees at its top); its
  foot over the median ground under the plan.
- Later the same day: a site where it belongs, found from the oracle (tools/perf/flatScan.mjs for relief; L1 hum <
  0.35, strata or plateau province, |dir.y| < 0.3, no lake within 3 cells): face 5 (0.058594, 0.300781), dry
  country with cacti (the game's dry biome). Plan 220 x 110 m, massive rock style (the layered style's grid read as
  brickwork). From 330 m it reads as a butte: upright fluted red walls, a jutting cap, a pedestal with blocks. Still
  wrong: the talus a pale peach skirt with a hard edge (the material change to red streaked rubble fading into the
  plain did not show: find which of loose/land/rock decides it there); far views backlit dark; the land around is
  grassy steppe, not red sand (owner's call).
- Needed before it is shown: placement in flat dry plateau country only (the oracle's plateaus and aridity: a
  butte on a hillside or in a green or snowy valley is out of place); desert ground cover round it (owner's call on
  the terrain's look); plan proportions (long block, not a drum: check halfL/halfW reach the screen); talus colour
  in streaks below the cliff, darker shale bands, varnish streaks on the faces; views from 0.3-2 km where buttes are
  seen, not only close.

### L26. Falls round 3 (2026-12-21 evening, owner: "nowhere near presentable"; water starts from solid rock)

- Done: the curtain's level was read 0.5 m above the lip from the river field, whose 2 m raster smears a 15 m step
  over metres (3 m low: a band of the step's face between the river and the sheet); now 4 m upstream (never past a
  staircase's previous step), the sheet whole and opaque at the brink, rolling over from 1.5 m upstream. Curtain
  streaks: integer hash, periodic noise advected by the water's age. Insert rock texture blended over three
  projections (smearing). Shelf at the water broken rubble, its edge wandering (straight cut). Caves behind the
  water a rare extra (caveShare 0.12, `globalThis.__fallsCaveShare` for tools; fallProbe VIEW=cave); the rest no
  hollow. Butte: incomplete, disabled (URL only).
- Owner's critique list, open: gorge reads dropped in (rim a sharp grass-to-rock edge with no rounding, soil lip or
  scree; the river upstream not incised); wrong shape (no amphitheatre: the plunge pool should be wider than the
  fall, the headwall undercut, a hard cap over softer beds in horizontal ledges; ours has parallel planar walls and a
  flat floor); the sheet a flat curtain (straight lip, even thickness, straight down, vertical streaks; real water
  shoots out from an uneven lip, breaks into tongues, throws spray); boulders like loose spheres (one floating at a
  lip, pool ones as lumps under the water); bedding not aligned between slabs; the gorge as bright as the meadow
  (lighting later); diversity wanted in width, height and steps; a rare slot-under-an-arch variant; the cave view
  (site 4 low and flat, site 0's camera outside); the terrain's steep banks beside gorges striped.

- Round 4 (8ce59fa and after): pools above tall falls (bake), plunge pools wider with the drop; amphitheatre bays
  per side; gorge side slope by depth (riverGorgeSlope: banks when shallow); walls lean back past the plunge basin
  (fallsLean, 0.8 drop + 6 m upright) and collapse into scree stretches; rims notched and rounded; jointed massive
  rock (rock.js in fallsFace, theme 1); material edge from the drawn face (no snow holes); uneven lip in plan; no
  stones within 8 m above a brink or in water over 1.6 m. Owner's bar: 5/5, report only when production-grade.
  Next, by the latest sheet: a smooth grey "concrete" ramp on site 4's downstream right bank (find: insert lean face
  or the field's gorge bank outside the insert: debugHideInserts); stones in cascades as emergent only (pool lumps);
  the sheet's volume (tongues separating, thickness, spray thrown out); moss/lichen on rock tops (references).

- Round 5 (0e0e9f5 and after): rim holds its water (no sheet in the air), lip rock after all offsets, sheet from the
  brink in the river's colour, opaque aerated body; shallow gorges gentle (riverGorgeSlope 0.1 + 0.2 G), fill capped
  at the gorge's depth (no fins), glassy top fades from above. Survey of 6 more cascades (cascades2 1,2,3,5,6,7):
  tall ones read as gorges with amphitheatres (1 still a wide quarry-like box with flat-topped walls); small ones
  (drops 4-9 m) read as rock-lined ditches the length of the cascade. Cause (design): every pool runs under the old
  level to the next lip, so a cut drop/slope long (50-150 m) follows each step. Options: (a) the valley floor itself
  stepped, banked on the new level with a lateral blend of 3-5 G and the headwall curved by the amphitheatre (not
  the old valley-wide trough: limited width, curved, broken); (b) steps placed where the old profile is steepest,
  drops capped by local slope x 30-40 m; (c) small steps (< 4 m) as ledges with no cut at all. Also open: a sheet
  seen from straight behind/above (fall 5) still a plate; moss/lichen; variety in width.

- Round 6 (to 7aca29d): survey of all 8 (cascades2) now coherent: tall falls in gorges with amphitheatres, small
  falls in pools in gentle dips (walls only from 5-9 m of gorge depth, shallow sides under 30 deg), steps under 2.5 m
  chutes (no sheet), upper pools narrowing to the lip, rims follow the hillside, near-upright faces rock. Open:
  fall 1 a wide dark box (tall amphitheatre in a V valley); stones in pools below falls read as smooth teal blobs
  (stone shape: domes, not jointed blocks; moss); rock texture's dark streaks; sheet close up; cave view (site 0),
  slot-under-arch variant; variety in width; owner's bar 5/5 before reporting.

- Round 7 (to cdfbd4d and after): gorge cut after the field's blur (no flat water out to the brink beside a sheet);
  stones as jointed blocks; glassy top darker/shorter. Caves: carved (mouths seen from the front with the sheet
  hidden, rounder now), but the view from inside draws only the roof: floor and walls missing, the sea seen through
  the terrain's hole. Not the near plane (0.5 m), not culling (insert cullMode none, no segment frustum cull in the
  game). Suspect: the mesher's cubes under the river bed not built (segmentCut heightRange / empty-cube estimate from
  extent: the cave lies under the ground the extent is measured from), or rim/pins with the camera under the
  heightfield. fallProbe VIEW=cave with PRE='globalThis.__fallsCaveShare=1' reproduces (cascades2 0).

## Ideas

- An amphitheatre with a waterfall: a deep shelter under a caprock where a stream goes over the lip (the reference
  photo of a recess cave behind a fall): bluff shelters placed where a river crosses the bed, the water system's fall
  drawn over the lip (needs the water work, L2).

- A composite feature per patch: the union of several generators' solids in one hole and one cut (code generation of
  one featureSolid from components, each with its own uniforms and table), so that features closer than a carve-depth
  tile (small cliffs, an arch, a landmark's reach) can share tiles. Needed for a dense common tier.

- Long canyons as a chain (owner, 2026-12-20): carved segments only where the walls are vertical or overhang
  (narrows, undercuts, bridges, falls), and heightfield canyon between them, where steep walls (to some 60-70 degrees)
  are what the terrain's tiles can show. That makes 19 km+ manageable: the carved share is a few short segments.
  The heightfield part made offline, with the export: the canyon's path and cross-section profile from the record
  (the export holds those, not heights), evaluated in the tile generator at every depth as the river carve is
  (`core/world/water/riverCarve.wgsl.js`, from the river field's pages). The stored level (L2, 50 m cells; L3 is
  not stored) is too coarse for a canyon 50-300 m wide with steep walls. Floor at the river's own level and walls
  rising from it (never below the water's surface), so the water solved without the canyon stays right by
  construction; or the canyon in the oracle's water solve, if it should move the river. At runtime then the same as
  any terrain (physics, water, tiles), and the carved segments placed on ground and water that already agree.

- A gorge headed by a waterfall: gorges in hard rock grow upstream by the fall at their head retreating (Niagara);
  gorge and waterfall records on one river could be one feature (the fall at the upstream end of the inner gorge).
- Hanging valleys: the oracle makes none (tributary junctions are graded); glaciated troughs would give them, with
  falls from the side valleys (simulator backlog).
- Caprock cliffs as the soft layer's erosion under a hard bed: the overhang depth from the two rocks' hardness
  contrast (the record's `contrast`), the talus volume from what was removed.
