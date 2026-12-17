# Ground cover: findings

The forest floor, built on the ecology foundation (`core/world/ecology`, `ECOLOGY_FOUNDATION_PLAN.md`). Branch
`ground/boreal-floor`. The first biome is the boreal forest: spruce and pine heath.

## How the floor is drawn

A stand's floor comes from the ground types its ecosystem lists in `wizard_game/world/ecology.json`. These are entries with `"where": "under"`, optionally limited to some `stands`. Two systems draw them:

- **Plants** are built by the grass system (`core/renderer/grass/floorPlants.js`, `grassWgsl.js` FLOOR).
  - Types: `bilberry`, `lingonberry`, `fern`, `broadleaf-understory`, `forest-grass`.
  - Each entry has a `weight` and an optional `light` band (the share of the noon sun the canopy lets through).
  - They take the place of the landscape's grass wherever the stand's trees stand at all (`floorPresence`: canopy cover 0.05 to 0.3). An open pine heath's floor is the heath's between its crowns too.
- **Surfaces** are drawn by the terrain (`core/renderer/terrain/materials/forestFloor.js`, `terrainPass.wgsl.js floorSurfaceOf`).
  - Types: `moss`, `lichen`, `leaf-litter` / `needle-litter`.
  - Each entry has a `cover` share. Litter takes the rest, and a stand with none listed is all litter.
  - The shares are baked into the terrain shader as a switch on the stand id when it is built. No binding is added.

Plants are built from parts:

- A dwarf shrub is a few shoots (STEM records). Bilberry shoots branch into two side twigs. Leaves (LEAF) lie on the shoots' curves, and berries (BERRY) appear where light reaches the floor.
- A fern is a crown of arching fronds with leaflets in pairs.
- Far off, a plant becomes one stroke.

The moss surface is a new ground layer, `moss` (`groundMaterials.js`, `groundMaterialGenerator.wgsl.js` bed 12). It has:

- feather-moss cushions over hummocks, with frond pieces lying over them;
- spruce needles where the moss is thin, over warm humus;
- twigs and a few birch leaves.

The lichen surface is a ground layer too, `lichen` (bed 13): pale reindeer-lichen cushions with dark humus and long pine needles where they part.

Under a canopy the grass system's blades also bend less: each patch stores a shelter factor (`1 - 0.75 * step3(0.1, 0.7, cover)`) and the blades' bend is multiplied by it.

## Budgets

Each plant writes many records: a bilberry plant writes about 50 near the camera, against the 13 its tuft budget (`perTuft`) assumed. Two limits overflowed:

- Band 1 (9.5 to 24 m) went over its capacity of 262,144. Blades were then dropped in whatever order the GPU wrote them, which flickers.
- In the pine heath the tuft store went over its capacity of 1,572,864, at 2.18 M records. Whole patches were then left incomplete, which showed as blocky holes in the floor.

Three changes fixed this:

1. **Leaves thin out by their own rank (chooseBlade, rule 3).**
   - All leaves are kept while one is 3.5 pixels long. Fewer are kept further out, down to 3 in 10.
   - The leaves left are enlarged by `1 / sqrt(share)`, so the plant keeps its cover. This is stochastic simplification.
   - A fern's leaflets are ranked in pairs.
2. **Only the leaves the patch can show are made.**
   - generateMain makes a leaf only if its rank is below the share at `reachD`, using the plant's largest leaf as the bound.
   - A patch is made again when it comes 15 % nearer, so the leaves drawn are always among the leaves made.
3. **Stems and twigs are made only near the camera.**
   - They are made to `STEMS_TO` = 0.5 of `frame.dist.w`, and narrowed out before that distance.
   - They are 2 to 3 mm thick, so further out they were under a pixel and only cost records.

Counts after the fixes, at the lab's 2400 × 1350 canvas:

| View | Band 0 | Band 1 | Band 2 | Kept |
| --- | ---: | ---: | ---: | ---: |
| Spruce, standing (eye 1.7 m) | 109,752 | 56,506 | 30,937 | 731 k |
| Spruce, from 6 m up, 30° down | 65,913 | 205,207 | 29,886 | 1.08 M |
| Pine heath, standing | 119,164 | 59,095 | 33,733 | 798 k |
| Pine heath, from 6 m up | 67,785 | 218,800 | 32,595 | 1.18 M |

There is about a fifth of band 1 and a quarter of the store left. A denser stand or a larger screen can still overflow. Dropping by rank rather than at random when a band fills would be the robust fix, and it is not done yet.

A bug found on the way: the block bound took the floor's most weight at light 0 and at light 1 only. An entry with a middle light band, such as ferns at 0.1 to 0.5, was missed, which capped those spots below their intended density. It is now the sum of all the stand's entries (`floorMost`).

## The lab

1. Start the dev server and open `wizard_game/standalone.html`.
2. Import `tools/perf/grass/grassRig.js` and call `boot()`.
3. Use the `forest-floor` pose from `tools/perf/biomeLandscape/poses.json`.
4. On `qtr._ecology`, set `mockStand = 'boreal/spruce'` (or `'boreal/pine-heath'`) and `mockForest = true`.

The mock stand applies wherever the landscape is vegetated, whatever the climate. No natural boreal stand with forest was found near the spawn.

Set the stand once per page load: changing it between shots did not remake the field before the next shot.

## Props: instanced meshes (F10)

Mushrooms, stones, boulders, fallen logs, stumps and anthills are drawn by `GroundProps.js` as instanced meshes in shared buffers.

**Meshes** (`propMeshes.js`):

- Each mesh is made procedurally in three levels of detail. There are 13 meshes: four mushrooms, three stones, two boulders, a hollow log, a rotten log, a stump and an anthill. Together they are about 7,000 vertices.
- The fragment shader paints the surfaces (`groundProps.wgsl.js`):
  - **Rock**, by the local bedrock province (`biomeLithology`), with one stone in eight an erratic from elsewhere:
    - granite, speckled;
    - gneiss, banded and tilted per stone;
    - basalt;
    - sandstone, layered;
    - lichen on any of them.
  - **Bark:** spruce, pine or birch.
  - **Cut wood**, with year rings.
  - **Rot.**
  - **Ant mound:** needles.
  - **Fly agaric:** warts.
  - **Moss** on the tops of stones, logs and stumps, by an amount each instance carries.
- Fine patterns fade to their mean as a pixel spans a cycle, so nothing shimmers far off.

**Scatter** (`propsMain`):

- It is part of the grass's compute module, with its own pipeline layout. The grass's own layout already holds 9 storage buffers, and the device allows 10 per stage.
- It runs over this frame's patch table, with one thread per patch.
- Every finest patch holds its own candidates, hashed from its cell on `ECO_LAYERS.GROUND_COVER`. So a prop belongs to one patch, and it is the same however patches are grouped into blocks far off.
- Densities are per square metre of a stand's floor, from the registry: `rocks.stones`, `rocks.boulders`, `deadfall.logs`, `deadfall.stumps`, `fungi.mushrooms`, `fauna.anthills`. They are scaled by `floorPresence`.
- Mushrooms grow in clusters of one kind, where a noise of a few metres allows.

**Drawing:**

- A prop is seen to where it is 1.5 pixels across, or to the grass's reach of 240 m. Over the last fifth of that distance it sinks into the ground, so nothing pops.
- Its level of detail is chosen by its size in pixels: over 60 pixels, over 15, or less.
- It is written straight into its draw's region: 4,096 instances per mesh and level. The count goes in the indirect args, and anything over capacity is given back with `atomicSub`.
- There is one `drawIndexedIndirect` per mesh and level: 39 draws.
- Props are drawn opaque before the blades, lit by the patch's sun and sky under the canopy.

**Counts:** in the spruce lab view at the densities in `ecology.json`, the far level holds about 1,000 stones per mesh. That is a quarter of capacity.

## Three biomes

Each ecosystem in `ecology.json` now has a floor of its own:

| Ecosystem | Plants | Surface | Props |
| --- | --- | --- | --- |
| Boreal (spruce, pine heath) | bilberry, lingonberry, fern, forest grass | feather moss, lichen, needle litter | spruce, pine and birch logs and stumps; boletes, fly agarics, chanterelles, russulas; anthills |
| Temperate (beech and oak, mixed) | wood anemone (white flowers), fern, bracken, bramble (blackberries), broadleaf herbs, forest grass | leaf litter, some moss | beech, oak and birch deadwood; boletes, russulas, fly agarics; a few anthills |
| Tropical (rainforest, palm grove) | aroids (large leaves on long stalks), young palms, ferns, broadleaf herbs | leaf litter | pale smooth-barked logs; chanterelles, russulas; termite mounds |

How the plants are built:

- They are made by one parametric builder (`floorForm` in `grassWgsl.js`). A form gives its stems, leaves alternate, paired or in a whorl, the leaves' sizes and leans, and its berries or flowers.
- A species is chosen by noise a few metres across, so each grows in patches, as clonal plants do.
- Records now hold a blade's width as its square root up to 40 cm, as heights already were. This lets a 30 cm aroid leaf and a 2 mm twig both keep their size.
- Band 1's capacity is 393,216 (it was 262,144), for the richer floors.

How the props differ by ecosystem:

- The registry names each ecosystem's kinds: `deadfall.bark`, `fungi.kinds`, and `fauna.anthills` or `fauna.termiteMounds`. They go to the GPU as bit masks in the props table.
- The forest understory no longer grows the meadow's dock, seed heads and flowers.

**Temperature bands.** On this planet forests grow thickly only from about 17 °C on the landscape's scale. The old boreal band, 5–13 °C, held only treeline land with forest suitability under 0.2, so there was nothing to visit. The bands are now 5–21 °C boreal, 21–26 °C temperate and 26 °C up tropical. Each has places of closed forest.

**Sea level.** The habitat writer did not know of the sea, so drowned land in a forest climate read as forest. Every boreal place found at first lay 2 km under water. The ecology field now takes the sea level each frame (`EcologyField.update`) and grows nothing below it. A change of sea level remakes every layer.

## Temperate to the boreal floor's level

The temperate broadleaf wood (beech and oak) now has the same layers of detail as the boreal floor.

- **A surface of its own:** `leafLitter` (bed 14), for ground type `leaf-litter`.
  - Fallen leaves in layers: beech's oval and copper, oak's lobed (a new `lobed` piece shape) and brown, some yellow, some dark and decaying.
  - Beech-mast husks, twigs, a fallen branch, humus, and moss in patches.
  - The terrain's floor now has four surface shares: moss, needle litter (the old forest layer), lichen and leaf litter.
- **More species,** on top of wood anemone, fern, bracken, bramble, herbs and forest grass:
  - Bluebells: strap leaves from the foot, and a stalk of blue bells drawn as a meadow spike (`FloorForm.fruitKind`). They grow in drifts.
  - Ivy: low runners with broad dark leaves.
  - Beech and oak seedlings.
- **The floor's weights are shares.** Plant density used to scale with the sum of a stand's weights, so a long list made a denser floor. The temperate list then overflowed the tuft store (2.28 M records), and whole patches were left bare in strips. The sum is now capped at `FLOOR_MOST` = 1.5: a longer list makes a richer floor, not a denser one. The temperate lab views now keep 0.5 to 0.85 M records.

## The forest tour

`wizard_game/ui/BiomeTour.js` is in Settings under "Forest floor tour". P goes to the next place of the chosen biome, and Shift+P to the next biome.

1. It turns on the mock forest from the habitat's own stands, since there are no trees yet.
2. It finds places with `EcologyField.findHabitat`. This reads back the field's stand hints, suitability and realized cover from the made layers.
3. The coarse tiles at depth 2 are resident over the whole planet, at a texel of about 1.6 km. They give distinct regions: the best texels at least 15 km apart, nearest first.
4. It sets the player down there (`GameEngine.teleportToDirection`, which works in the character, follow and manual camera modes). It holds the time of day with the sun up (`holdDaylightAt`); T resumes the day.
5. Once the finer tiles about the player are made, it moves to the nearest spot inside closed forest: the texel with the most closed-forest texels within 80 m.
6. It reads only layers made with their river and lake beds. Until then a lake's bed reads as forest, and one tour stop landed on a dry lake bed this way.

## Middle distance and light (against GrassWorks' forest)

Compared with the GrassWorks forest demo (`grassworks.techredux.co/forest-demo`), our floor fell short in three places:

1. **Continuity.** Their floor is one continuous mass of fine growth into the distance. Ours turned whole plants into single strokes, which read as blobs, and these stood out most for big plants.
2. **Light.** Dappled sun through their canopy gives their floor its depth. Ours was lit evenly at the canopy's mean transmission, dark and flat.
3. **The far floor** went to bare litter colour where the plants thinned away.

**Changes:**

- **A level-of-detail chain instead of strokes.**
  1. A floor plant's leaves now fade by their own size on screen (`floorLeafFade`, from `LEAF_FULL` 2 pixels to `LEAF_GONE` 1), through their rank.
  2. Each stem (frond, shoot, cane) then becomes one card (`KIND.CARD`): a strip along the stem with the species' frond outline, painted with its leaflets (`floorCardFill`). Cards fade in as the exact complement of the leaves.
  3. Cards thin away by rank as they fall under about a pixel.

  Big ferns keep their outline into the distance, and nothing pops. The per-plant strokes are gone, along with `FLOOR_STROKE_SCALE`.
- **Fern and bracken leaflets are pinnae** (`KIND.PINNA`), with their lobes painted on: 15 pairs a frond, narrower. Close up, a frond now reads as a fern rather than a cycad.
- **Every floor leaf has veins:** a paler midrib and side veins, which fade with blur.
- **Sun flecks** (`canopyDapple` in `ecologyField.wgsl.js`):
  - Until the forest provides its near shadows (`nearShadowAt`), the realized canopy's gaps make a dapple of sun.
  - Its lit share is the gap fraction. The threshold is fitted to a three-octave noise to within 1 %. Crowns pass their own transmission between, so the mean is the broad transmission as before.
  - The pattern is the canopy seen along the sun, so it moves as the sun does.
  - Terrain, blades and props all use it. Each blade reads its patch's gap and crown transmission, packed beside the shelter. The terrain fades it by the pixel's ground footprint, because a slope seen at a slant showed the flecks as dashes; blades and props fade it by distance.
- **The terrain takes the floor plants' colour where they thin away** (`floorPlantsOf`, from `FLOOR_LOOKS`), from 8 to 40 m. Near, the plants stand on it themselves.

Frame time at a 2400 × 1350 lab view is about 17 ms with the forest floor on and off alike (the frame loop's 60 Hz cap).

**Where it stands, honestly:**

- The floor plants hold up close and in the middle distance: ferns, moss, bilberry, anemone carpets, light patches.
- The whole image is not at GrassWorks' level, and the floor alone cannot get it there:
  - With no trees, the open bright sky contradicts the canopy's shade on the floor.
  - There is no haze under a canopy, and no colour grading.
  - These come with the forest (Codex) and the atmosphere.
- Tropical aroids still look a little plastic.
- The mock dapple is noise, not the real crowns' shadows.

## Open ground: a marsh and two deserts

Three ecosystems have no trees. Their stands are "open communities", drawn from the habitat alone.

| Ecosystem | Stands | Plants | Surface | Props |
| --- | --- | --- | --- | --- |
| Marsh (cover marsh) | reed bed, sedge fen, bog | reed, cattail, sedge, marsh marigold, cotton grass | sphagnum (new layer 15), moss | stones, birch and spruce deadwood, russulas |
| Cold desert (sand, under 18 °C) | sagebrush steppe, rocky scrub | sagebrush, dune grass, desert flowers | desert pavement (new layer 16), gravel | many stones, boulders, bleached logs |
| Hot desert (sand, 18 °C up) | cactus scrub, dune field | creosote, agave, desert flowers (two colours), dune grass | desert pavement, sand | cacti (barrel, column, armed: new swept meshes), stones, bleached logs |

How open communities work:

- **The habitat realizes them.** A stand of trees needs the mock forest (or the forest) to stand. An open stand is set wherever its ecosystem matches (`ecologyWriter.wgsl.js`: `hintTrees`).
- **Their floor follows the landscape.** Plants and surfaces grow as much as the landscape holds of the ecosystem's cover class (marsh, sand), not by canopy cover. `stands[s].w` and `floorOpenOf` carry the class.
- **They take the open ground's own surface.** Floor shares replace sand and marsh ground under an open stand, not just grass and litter.
- **`match.minShare`.** The habitat needs at least this share of the class (default 0.2): marsh 0.35, deserts 0.45. Without it the cold desert landed on steppe that was mostly grass.
  - The floor grows in from that share to full over the next 0.2 (`floorLayers.js floorOpenWord`, `floorFrom`), so it does not end in an edge on the habitat's texels.
- **Land below the sea grows nothing.** The ecosystem match is gated by `dry`; before that, the marsh and the hot desert were found on the sea floor.
- **Wet moss only where it is wet.** Moss on stones, logs and stumps scales with humidity (`damp`), so desert boulders are bare.

**Where the sand is.** On this planet sand lies only between about 12 and 24 °C on the landscape's scale. The first hot-desert band, 24 °C up, matched nothing. A probe registry with one ecosystem per 4 °C band counted 75 / 226 / 31 depth-2 texels at 12–16 / 16–20 / 20–24 °C, and none above. The deserts now split at 18 °C, Köppen's line between cold and hot desert.

**The tour finds open ecosystems too.** It ranks them by how much of the ecosystem lies within 5 km, not by suitability (an open stand has no canopy). For the marsh and the cold desert, the refinement to the middle often falls back to "roughly".

**Seen and left for the visual round:**

- Stand edges still follow the ecology field's texels (5–80 m).
  - The floor's stand lookup is moved by up to a texel by the ground's own patterns, which roughens the staircase a little.
  - A smoother stand pick or a finer field is the real fix.
- The cold desert at its edges reads as grassland with stones.
- A marsh place borders tropical forest and shows its ferns and termite mounds.

## Cost (2026-11-29)

Measured with `tools/perf/grass/groundCoverBench.mjs` at the first tour place of each ecosystem: high detail, 2592×1350, whole GPU frames, arms interleaved in one session. Times are medians in ms; p90 stayed within 0.3 ms of them.

Each part's cost, from the first run:

| Ecosystem, view | bare frame | terrain floor terms | blades (grass and floor plants) | props |
| --- | --- | --- | --- | --- |
| boreal, standing | 10.14 | +1.25 | +3.29 | +0.74 |
| boreal, follow camera | 10.94 | +1.71 | +2.99 | +0.97 |
| temperate, follow camera | 11.81 | +1.94 | +2.25 | +0.69 |
| marsh, follow camera | 11.69 | +1.87 | +2.34 | +0.62 |
| tropical, follow camera | 11.75 | +1.38 | ~0 | +0.76 |
| cold desert, follow camera | 12.32 | +4.08 | +0.35 | +0.02 |
| hot desert, follow camera | 10.03 | +3.81 | +0.25 | +0.32 |

**The terrain's floor terms are the largest part, and it is their content, not their code.** A second run split them. The arm "code" compiles in the floor's lookups (stand switches, shares, open-ground class) with no stand having a floor. It costs −1.0 to +0.3 ms against none at all: nothing measurable. Its static count is +20% instructions (3239 → 3876, registers 92 → 96, no spills), but each pixel runs only one case of each switch. Drawing the floors themselves costs +1.1 to +3.9 ms:

| Ecosystem, view | code over bare | floor over code |
| --- | --- | --- |
| boreal, standing / follow | −0.08 / −0.57 | +1.09 / +3.02 |
| temperate, standing / follow | −0.83 / −1.01 | +2.69 / +3.48 |
| cold desert, standing / follow | +0.24 / +0.27 | +2.79 / +3.85 |
| hot desert, standing / follow | +0.18 / +0.26 | +2.33 / +3.50 |

**Why, most likely.** The terrain shades its two largest layers in fine detail within 150 m (`fineAt`), the second one only where it holds more than 13% of the pair. The landscape's own layers come in patches by noise, so one usually stands alone. A stand's floor shares are constant fractions everywhere (pavement 0.45, sand 0.3, gravel 0.2), so nearly every pixel shades two fine layers.

**The fix is written but not measured.** `TerrainPass` `options.floorPatches` lays each floor layer out in patches by a pattern of its own. Each of the 8 layers takes one of the ground's 8 mosaic and field channels; the last four take the first four's patterns turned over. Shares hold on average, and the second fine surface is drawn only where two layers meet. It is off until the bench's `patches` arm is run against `floor`, and until it has been looked at: it also changes the look, from even mixes to patches.

**The rest:**

- **Blades:** the grass's two per-frame steps. "Patches" (which also scatters the props) is 0.42–0.93 ms; "copy" (selection per blade) is 0.05–1.05 ms, following the records kept (17 k in the hot desert, 1.08 M in the boreal wood).
- **Props:** 2,500–5,400 instances in the deserts cost 0.02–0.32 ms, and 1,300–3,000 in the forests 0.6–1.0 ms. So the forest cost is not the count. Nearly all instances are at the far LOD.
  - Not split yet between scatter and draw. Suspects: the forest props' fragment shading (moss, bark, the dapple) and the per-cell ecology lookups of a forest's mushroom clusters.

Next, in order: the `patches` A/B, then props scatter against draw (a draw-off switch), then the props fragment shader on forest scenes. Run these with the GPU to itself: other sessions on the GPU make whole-frame times unreliable, though interleaved arms stay fair to each other.

## Not done yet

- Rock formations and outcrops. They are seen from far beyond the ground layer's 240 m, so they belong with geology or the terrain's far tiers, not with these props.
- Props do not cast shadows, and are not yet in the obstacle table. Trees and logs should not overlap once the forest exists.
- No per-stand props yet: a whole ecosystem shares one set of densities.
- The leaves do not follow the stems in wind: the leaves are placed on the stems' curves without wind, and each bends by itself.
- Dropping by rank when a band fills.
