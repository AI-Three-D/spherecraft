# What complex terrain can make: a catalogue

Ideas for using the complex-terrain machinery on the erosion oracle's planet, kept as they come up. The limits and the
changes they need are in [FEATURE_LIMITS_LOG.md](FEATURE_LIMITS_LOG.md); the plan in
[INTEGRATION_PLAN_2026-12-19.md](INTEGRATION_PLAN_2026-12-19.md).

The aim (owner, 2026-12-20): every area has a distinct look and feel, and something of its own. Two forests of the same
biome 20 km apart should each have features the other has not. Big carved features are rare landmarks; smaller ones
(overhangs and cliffs on steep slopes, from a few metres up to the lab gorge's size) are common and vary; additive
rocks are everywhere they belong.

## The three tools

| Tool | What it is | Good for | Cost |
|---|---|---|---|
| Heightfield | the terrain's own tiles: the generator's heights, or tiles shaped after generation (`tileShaper.js`) | anything a slope can show: steep valley walls to about 60-70 degrees, benches, terraces, sinkholes, craters, cones, canyon reaches between carved segments | nothing at runtime beyond generation; seen from any distance |
| Subtractive insert | a hole cut in the tiles and a mesh in it (`core/world/carve/`): Surface Nets over a generator's solid | vertical and overhanging rock, undercuts, alcoves, arches, bridges, caves' mouths, slots | per feature: survey, meshing, a hole; near the camera only, the coarse tiles shaped |
| Additive mesh | instanced rock pieces on the ground (`carve_lab/additive/`: outcrops, slabs, loose blocks; the game's ground props) | outcrops, tors, boulders, erratics, hoodoos, columns, talus, ruins of rock | instances; a library built once |

Most features are a mix: a mesa is a heightfield plateau with a carved caprock rim and talus blocks; an arch is a fin
(heightfield or additive) with a carved window.

## Tiers

- Landmarks (rare: one per 15-30 km, `landmarks.py`): the best of their kind, seen from afar, worth a detour.
- Common carved features (several per km² where the ground suits them, few or none where it does not): a few metres to
  the lab gorge's size, never two alike (each from its place's seed and rock).
- Additive detail (dense near the camera): rocks that tell what the ground is made of.
- Curiosities (one or more per area of some 3-5 km): a small feature of note at the best-scoring spot of its area, so
  that every area has something to find (see Identity).

## Built so far (2026-12-20)

The rule since (owner): carve only what very clearly reads as not heightfield (overhangs, roofs, shelters, arches,
undercut rock), at any size. Bluffs (one tall wall, overhanging cap, rock shelters: `features/bluff.js`, cliff
landmarks) and arches (`features/arch.js`, `?arches=1`) follow it; the stepped slopes and outcrops below do not and
stay opt-in.

- Stepped slopes (`core/world/carve/features/steppedSlopes.js`): steep ground broken at hard beds into cliffs with
  undercuts, alcoves, buttresses and benches; beds at absolute heights per region. The base of the mountains' and
  valleys' common tier and of cliff and gorge landmarks.
- Outcrops (`core/world/carve/outcrops.js`, `?outcrops=1`): the common tier's first form, small cliff bands of 6-30 m
  on steep ground near the camera, one per 512 m tile, styles per region (12 tiles).
- Landmarks (`?landmarks=1`): gorge (stepped valley sides) and cliff (a tall riser at the record's outcrop).
- Tors and edges (`features/formation.js` kind `tor`, `?tors=1`): the hill's own rock at brows and tops, one body
  jointed into blocks, its top the hill behind it, soil in its foot, scree below faces, clitter downhill; 30-90 m
  long, faces 10-20 m. Rock country regions only (FEATURE_LIMITS_LOG L20).
- Knob fields (`features/knobs.js`, with `?tors=1`): up to 24 small knobs in one insert, on the ground's most convex
  places, blocks round them; common in rock country. 0.05 ms a drawn field.
- River falls (`?falls=1`): a steep reach's drop gathered at a lip (riverFeatures.js, in the oracle river records),
  kept sharp by the river field, free of rocks, a falling sheet's look; 82 on t18kcu9s, 4-12 m. No carved lip yet.

## Owner's references (2026-12-20 night)

- Gorges need not follow the oracle's slopes: a slot at a valley's bottom (Takachiho: columnar walls straight down to
  the river, a fall from the side), a rift on a plain, a basin with vertical edges in flat country with falls into a
  lake at its bottom, a deep canyon with walls of hundreds of metres and falls from its rim (Drakensberg-like), a U
  valley between huge walls (Gros Morne-like), a prow over a valley with a river below.
- Arches are weathered sandstone or limestone: a rounded span on rounded buttresses, an opening that leans, slickrock
  round about (Broken Arch); fins with domed tops in rows (Arches NP); a boulder on a narrow pedestal (Balanced Rock);
  a coastal bluff's arch with rough rock and trees (Arch Rock). Never sharp edges, flat faces or a flat floor.
- Cliffs: the line of a step must wander, up and down and in and out; not every wall has a lip; more kinds of wall.

## Prominence (designed in, the slider later)

Every generator takes a `prominence`: 1 realistic, below conservative, above surreal. It scales how far a feature goes
(a bluff's height, lip, shelters, prows, the bed's dip; a gorge's depth, width and undercut) but not where it is.
The tools' slider sets it per feature, per region or for the planet.

## By setting

What each setting suggests, with the tool and the oracle's data that place it. Hard and soft beds, caprock and bedding
come from the oracle's rock model (`tectonics.py` Rock: hardness, strata, plateau caprock; placement.py's outcrops); the
game knows the province's rock (`climate.a`, biomeLithology: basalt, granite, sandstone, ...).

### Arid, sandstone and layered rock (deserts, plateaus)
Owner (2026-12-20): fins and spires fit Arches / Monument Valley country, where the ground itself is red slickrock,
red sand and talus of broken blocks round the buttes. Our dry country draws as grey-yellow steppe: the terrain's
cover there must show the rock before these features can fit (an owner decision on the terrain's look).
- Fins and spires with domed tops, in rows along the joints; hoodoos and balanced rocks: a cap on a pedestal worn
  narrow under it (clearly not heightfield: the cap overhangs on all sides). Carved from a bench (subtractive: the
  rock around them cleared), or additive.
- Mesas and buttes: plateau of caprock (heightfield), its rim a carved wall with overhangs where the soft bed under it
  wears back, talus of fallen cap blocks (additive). Landmark: a lone butte; common: rimrock along every plateau edge.
- Arches and windows: in fins of bedded rock (fin heightfield or additive, window carved). Landmark: a big arch;
  curiosity: a small window in a fin.
- Alcoves and rock shelters: a soft bed under a hard one in a cliff, worn back metres to tens of metres (carved); where
  a seep comes out under the hard bed, a hanging garden.
- Slot canyons: a narrow slot in a bench, closed upstream by a dry fall (carved, short: the lab gorge's form fits here,
  in flat rock, not in a V valley).
- Hoodoos and pedestals: caprock blocks on soft columns (additive, from the bedding).
- Tafoni and honeycomb weathering on walls (fine detail in the wall's solid).
- Desert varnish streaks on walls (material).

### Limestone and karst
- Sinkholes and dolines (heightfield), collapse dolines with vertical walls (carved).
- Cave mouths and shelters at the foot of cliffs (carved; the cave a short dead end at first).
- Natural bridges where a river cut through a ridge (carved): landmark.
- Tower karst and limestone pavements with clints and grikes (heightfield towers, carved fissures, additive blocks).
- Springs at the base of cliffs (water: a source).

### Granite and gneiss
- Tors and boulder piles on crests (additive: blocks with rounded joints). Built: `tor` edges and knob fields; the
  owner's gritstone reference (Black Rocks-like): one massive body, joints narrow and deep, some blocks leaning.
- Domes with exfoliation sheets peeling off (heightfield dome, carved sheet edges and overhangs).
- Inselbergs: a lone dome in a plain (landmark).
- Balanced rocks (additive: curiosity).
- Tafoni hollows in boulders and walls.

### Basalt and volcanic
- Columnar joints in cliff faces and causeway pavements (carved walls with hexagonal prisms, additive column stubs).
- Volcanic plugs and necks (landmark: a tower with columns).
- Lava tubes: collapsed skylights in a lava plain (carved), a tube's mouth.
- Maars and cinder cones (heightfield), crater rims with carved walls.

### Mountains, glacial and alpine
- Overhangs and small cliffs on every steep slope with an outcropping hard bed (carved, common): the main common tier.
- Cirque headwalls and arêtes (heightfield from the simulator's ice; carved headwall).
- Hanging valleys with falls (the oracle makes none yet: simulator backlog).
- Roches moutonnées and glacially polished slabs (heightfield, additive).
- Erratics: lone boulders on the wrong rock (additive: curiosity).
- Talus cones and boulder fields under walls (additive).

### Rivers and falls
- Valley walls steepened from the floor in hard reaches (carved: the gorge record's form, L9).
- Waterfalls on hard beds with plunge pools and an undercut alcove behind (carved, with the water: L2). The water
  half built (`?falls=1`); next the carved lip: a caprock ledge across the river at the record's lip, an alcove
  under it behind the sheet, the pool's walls; placed from the river records' `waterfalls` so rock and water agree.
- Potholes in bedrock channels, undercut banks on meander bends (carved, small).
- Gorges headed by a fall that has retreated upstream (landmark: gorge and fall as one feature).

### Coasts
- Sea stacks, sea arches and sea caves in cliffed coasts (carved and additive): landmarks along the coast.
- Wave-cut platforms (heightfield) and notches at the waterline (carved).

### Forests and rolling land
- Outcrops breaking through the soil on ridges and slope breaks (additive, common), mossy boulders.
- Small cliffs and overhangs on stream banks and steep spurs (carved, small).
- Rock shelters under overhangs (curiosity).
- Glacial erratics in fields and woods (curiosity).

### Cold and ice
- Ice cliffs, crevasse fields, nunataks (rock islands through ice: heightfield and carved).

## Identity: every area its own

Each area (a cell of some 3-5 km, from the face's quadtree so it is stable) gets a signature, fixed by a hash of its
cell and the oracle's data there:
- its rock: the province's lithology, the bedding's thickness and dip, the joint spacing and the two joint directions.
  Every feature in the area breaks along the same joints and shows the same beds, as rock that broke in place does
  (rockShapes.js already shares joint directions within one rock; this extends it to the area);
- its palette: which kinds of common feature it has and how often, from its setting (the lists above), with one or two
  favoured and the others rare. Two forests of the same biome get different palettes;
- its curiosity: the best-scoring spot in the area for one notable small feature of its palette (a window in a fin, a
  balanced rock, a cave mouth, a spring, an erratic), so every area has at least one;
- its colour: the rock's tint, weathering and lichen within the province's range.

The signature is deterministic (same planet, same features), cheap to compute at runtime from the export, and can be
shown in a debug view to check that neighbours differ.

## Ideas to try later

- A feature's style from its place's climate history: wet rock rounds, dry rock stays angular; ice-polished rock is
  smooth below the trimline and broken above.
- Features that age: fresh rockfall scars (pale rock, a talus fan below) near an overhang that has failed.
- A trail of curiosities that leads to a landmark (falls upstream of a gorge, an erratic field below a cirque).
- Sound and light: a cave mouth that breathes cold air, light through an arch at a given hour (the sun's direction).
