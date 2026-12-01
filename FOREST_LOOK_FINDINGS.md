# Forest look: toward the GrassWorks forest demo

Branch `biome/forest-look`, from `main` at d19b307. This round compares our temperate forest with the
GrassWorks forest demo (`grassworks.techredux.co/forest-demo`) and closes the largest gaps. It uses our own
procedural methods; no code is copied.

## The reference, and where we stood

The demo is three.js WebGPU. Its trees are artist-made GLB meshes with photo textures, kept as separate branch
and leaf geometry. It also has bloom, god rays, a fisheye lens, falling leaves and spores. Its look comes from:

- **Bark you can read:** thick trunks with deep relief, a different bark per species (dark furrowed broadleaf,
  orange-plated pine).
- **A floor of tall grass:** knee-high and dense, with ferns, mossy rocks and logs, and dark earth where it parts.
- **Dark foliage against bright sky:** shafts of sun, and haze that fades distant trunks.

Our closest community is temperate `mixed` (oak and Scots pine). Before this round, at its stands
(`dir [-0.49349, 0.08788, -0.8653]`):

- **Trunks:** smooth brown cylinders with dark camouflage blotches. The "furrowed" pattern was an 11-cell value
  noise, about 10 cm wide, with no relief.
- **The pine's bark:** turned orange at a hard horizontal line.
- **The floor:** bright orange leaf litter with wood anemone, ferns and sparse plants. Forest grass was a 12–26 cm
  kind at 15 % weight.
- **Fallen logs:** pale grey tubes (beech and birch bark in an oak-pine wood).
- **Leaves:** flat kites in one colour. Looking up, the canopy read as green confetti.
- **Rocks:** smooth pale blobs.

The `mixed` stand is the right community for the demo's look: an oak-pine wood on acid soil is grassy (wavy
hair-grass) with bracken. So no new biome was needed. The stand's floor and bark are what changed.

## Changes

### Bark (`core/renderer/forest/forestShading.wgsl.js`)

Bark is now a height field over the branch's surface, in metres.

- **Coordinates:** around the branch, u × circumference; along it, metres. The circumference comes from the
  branch's radius at its start. Bark vertices carry it in place of a leaf's flutter (`barkRadiusOf`, log2-encoded).
  The pattern wraps a whole number of times around each branch.
- **What the shader returns:** `treeBarkSurface` gives albedo, cavity and slope (dH/dx, dH/dy).
- **Normal:** `treeBarkNormal` tilts the normal in the branch's own frame. The frame comes from screen derivatives,
  as in normal mapping without tangents (Schüler 2013).
- **Distance:** detail fades to each style's mean colour as its cells fall under about 3 pixels. Far meshes and the
  impostor bake (`treeBark`, a large footprint) wear the same mean.

Patterns, from cells that wrap around the branch:

| Style | Look |
| --- | --- |
| 0 oak | A net of ridges along the borders of tall warped cells (7 × 34 cm), around deep lens-shaped pits; fibrous ridge faces. Ridges on the borders and pits inside (the inverse of plates and furrows) is what reads as oak; the other way round read as crazy paving. |
| 8 pine, lower trunk | Broad plates (12 × 22 cm) between deep, steep-walled, red-brown fissures. The plates' faces flake in layers: stepped noise, each step edge a small rise. |
| 6 pine, upper trunk | Thin orange flakes with lifting edges. Pine's style code now carries a fraction where the trunk turns (8 + 0.9 × share), so orange breaks through in patches over about 3 m instead of at a line. |
| 1 birch | Lenticels as short dashes from cell seeds; a black fissured base (a fine oak-like net) whose height varies around the trunk. |
| 2 beech | Smooth grey with soft relief, and sparse round lichen crusts with frayed rims. Value-noise thresholds made square patches. |
| 3, 4, 5, 7 | Spruce scales, palm rings, dead wood cracks and tropical fibres, each with relief. |

Also changed:

- Old trees in the oak-pine wood: pine trunk radius 0.29 → 0.34 m, oak 0.55 → 0.64 m.
- A ring's closing vertex keeps u = 1 (`treeMesh.js pack`); it was 0, so the last facet ran the pattern backwards
  (a seam line).

### Leaves

- **Shape:** the nearest trees (LOD0) have a six-corner, obovate outline instead of the kite (`treeMesh.js leaf`,
  `round`). LOD1 and LOD2 keep the kite.
- **Face:** every broad leaf has uv. `treeLeaf` paints a paler midrib and side veins, darkens the margin, and folds
  the two halves slightly. The detail fades under about 12 pixels.
- **Light:** inner leaves, deep in the crown by its baked occlusion, take less sun: `mix(0.25, 1, ao^1.5)` instead
  of `mix(0.45, 1, ao)`. From below the canopy is now dark against the sky, as in the reference.

None of this uses alpha testing: `discard` turns off early depth on this GPU (TERRAIN_GROUND_FINDINGS.md).

### The oak-pine floor (`wizard_game/world/ecology.json`, `grassWgsl.js`)

- **Forest grass:** now grows as the meadow's blades in tussocks, 0.3–0.7 m tall. It has fine arching blades, airy
  seed heads, and 10–20 % last year's straw. It used to be 12–26 cm.
- **The `mixed` floor:** forest grass 2.6, bracken 0.3, fern 0.22, bramble 0.08, anemone 0.05, understory 0.12
  (weights are shares).
- **The `broadleaf` (beech-oak) floor:** unchanged. Entries that listed both stands were split per stand.
- **Leaf litter:** duller and darker (30 % toward its grey, × 0.85). Bright copper read as orange paint in shade.
- **The `mixed` canopy:** a little more open, cover 0.5–0.8 → 0.42–0.72 and top 16–28 → 18–30 m. This is an old wood
  where light reaches the grass.

### Logs and rocks

- **Logs:** a stand can name its own `deadfall.bark` (`GroundProps.js`, README). The oak-pine wood's logs are oak and
  pine, not beech and birch.
- **Rocks:**
  - A two-octave relief in the stone's own frame: a new `along` varying, faded by footprint.
  - Hollows are darker.
  - Stone is darker where moss grows on it (damp, under a canopy).

## Cost

Fenced frames, forest on, at the temperate site, 1280 × 760, interleaved runs, median of three alternations
(`tools/perf/forest/bench.mjs`).

| Pose | main | Shaders only (old ecology) | Kite leaves (shaders only) | This branch |
| --- | --- | --- | --- | --- |
| floor-backlit | 25.7–25.9 ms | 26.4–27.2 ms | 26.2 ms | 23.2 ms |
| floor-side | 25.0 ms | 25.0–25.1 ms | | 21.3–21.4 ms |

- **Bark and leaf shading:** about +0.4 ms at the heaviest view.
- **Rounded LOD0 leaves:** about another 0.2–0.3 ms, mostly in the shadow pass, which draws the same meshes.
- **This branch overall:** faster than `main` at these poses, because the oak-pine stand is more open (fewer trees;
  forest shadows 8.3 → 6.0 ms). That is a content change, not a speed-up.

## Round 2: LOD faults, a Nordic pine forest, ages

The user's review at the boreal site (pine and spruce): a moving band with no trees where trees hand over to the
canopy mesh, a ragged cut where the canopy mesh met the terrain seen from higher up, poor branches, and trees too
uniform (no young, old or very old trees, little variance in trunks). References: photos of Scots pine bark and stands,
and pine forests from Unreal Engine 4 and 5.

### The LOD faults: the canopy mesh culled its own blocks

- **Cause:** `ForestCanopyLayer.prepare` tested each 32 × 32-quad block against the frustum at sea level only.
  - The site is at 1.85 km. From a camera over high ground, blocks under the view fell below the bottom plane at sea
    level and were culled.
  - With the trees fading out from 300 m, that left a band with no forest (red arrow), moving with the camera.
  - The same culling cut square holes into the canopy seen from 760 m (blue arrow).
- **How it was found:** debug views with trees only to their full reach, and with the canopy mesh alone with no near
  cut. The canopy's build had the crowns, read back with `debugLevel`; only the draw lacked them.
- **Fix:** a block is culled only when its whole height column, from 500 m under sea level to the highest ground,
  lies outside one plane. Both views now show continuous forest.

### Trees by age (`species.js FORMS`, `forestPlace.wgsl.js`)

- **Archetypes:** each species has five, by form: two mature trees, a young one, an old one and a dead snag. There are
  40 archetypes, 111 MB of meshes and 112 MB of impostors, built in 2.8 s.
- **Age shares:** per species (`AGES`, `speciesAges`). Scots pine has 14 % young, 20 % old and 4.5 % snags.
  - Young trees stand 9–55 % of the stand's top.
  - Old trees stand 100–120 % of it, with a 1.6× trunk.
  - Young trees and snags come on top of the Boolean-model density, so the canopy cover holds.
- **Form multipliers (`FORM_PARAMS`):** height, trunk and crown radius, crown base, attractor and limb counts. They
  act on every family, so broadleaves get young and old forms too.
- **Snags (`growSnag`):**
  - A trunk broken off with splinters.
  - Bark gone grey above the foot (dead-wood style).
  - Stubs and crooked dead branches, and surface roots.
  - Snags are left out of the canopy mesh's crowns.
- **Plumbing:** buckets for 40 archetypes did not fit the 8-bit bucket ids packed in a tree record. They are now
  16 bits (the record's free word), and the bucket table holds 320.

### Scots pine rebuilt (`treeSkeleton.js growPine`, `treeGenerator.js meshBrush`)

- **Needles:**
  - A pine's needles sit on its last few years' shoots: each shoot is now a brush, two crossed ribbons along the shoot
    with serrated edges.
  - Brushes have round normals and a darker core. `treeNeedles` paints the needles and the gaps between them, fading
    to its mean under about 2 pixels.
  - The old flat needle tufts are gone.
- **Pads:** shoots gather in pads, a branch end splitting into 3–4 arms with 6–25 shoots on them. The pads are dark
  beneath and lit on top, with sky between them.
- **Forms:**
  - **Young:** a narrow cone of whorls nearly to the ground, the orange bark low down.
  - **Mature:** a high crown of upturned branches with pads at their ends and on their outer halves.
  - **Old:** the stem gives out at about four fifths of its height into 2–3 leaders and 6–9 heavy, crooked limbs, each
    forking into pads (a flat, layered crown). It also has a leaning trunk and dead limbs.
- **Trunks:** lean, a bow and a gentle S. Self-pruned stubs and a few crooked dead branches on the bare trunk.
- **Foot:** root lobes at the base, and surface roots on mature and old trees (`addRoots`, also on snags).
- **Bark (`barkPineLower`):**
  - Long plates, cells three to four times taller than wide, wandering up the trunk.
  - Wide, deep fissures along the trunk and narrow cracks across it (the width follows each border's direction).
  - Plates flake in layers, grey-brown and paler on their crests. Fissures are red-brown inside, with faint lichen low
    on one side.
  - Detail fades to its mean where a cell spans under 8 pixels, because fissures a pixel wide alias.
  - The thin orange bark (style 6) now also covers limbs and shoots.
- **Cost:** mature pine LOD0 is 118–141 k triangles, LOD1 39–46 k, LOD2 17–20 k. Old pines are about 53 k and young
  ones about 14 k.

### Spruce

- Uneven branch lengths and lost branches, so the outline is ragged with gaps instead of a smooth cone.
- Lighter, more varied needles.

### Coarse levels (the forest from 300 m to kilometres)

- **Colour:** the statistical levels and the baked canopy take each stand's colour from its species (`forestStandColors`:
  foliage and young shoots by share), not a hashed green.
- **Brightness:** crown relief now fades to its pattern's mean, not to 1. The canopy brightened where its relief faded
  with distance.
- **Gaps:** statistical levels carry a crown-scale gap pattern (shaded gaps between crowns), which filters to its mean
  with the pixel's footprint.
- **Edges:** stand outlines are ragged at crown scale up close and smooth far off.
- **Pine LOD2:** keeps more of its brushes, so sparse pine stands read as crowns from above, not poles.
- **Still blotchy:** from 1.5–5 km the forest still reads as patches over pale ground. Most of that is the habitat
  itself at this site (alpine, with open grassland between stands), which the user attributes to the neighbouring
  unfinished biome.

### Shadows from the air

- **Before:** the far shadow cascade covered 240 m, but trees are drawn to 480 m. From the air nearly every visible tree
  stood on unshaded ground.
- **Now:** the far cascade covers ±500 m at 2048² (texels about half a metre as before), with a depth range of 600 m.
  Sparse pine stands seen from 120–300 m now show their shadows.
- **Next:** the user's direction is that dense stands need little ground shadow from the air (darken the lower trunks),
  while sparse ones that show through need it.

## Round 3: needles and bark up close, spruce, warm low sun

The user's review: needles looked "horrible" from a few metres, and bark looked weird closer than 3 m (good from a
distance). Spruce could not be told apart (brown bark, crocodile cells). A low sun did not change tone or saturation,
though real pine trunks glow warm and orange near sunset. Clouds should follow the same lighting model.

### Needles cut to needles (`forestShading.wgsl.js treeNeedleFace`)

Needle ribbons are now cut to their needles: the mesh's fragment shader discards between them. They are told apart by
their translucency (`params.w`).

- **A pine shoot (a brush):** three crossed ribbons. Each carries a third of the needles, 1.4 cm apart along a side,
  45 degrees forward, each needle its own length, so the outline is spiky.
- **A spruce spray:** side shoots leave the axis like a feather's barbs, 3.5 cm apart at 55 degrees. Each has short
  needles of its own, and the spray has a twig along its axis.
- **Distance:** needles thinner than a pixel stay about a pixel wide. As their spacing falls under a pixel or two the
  cut turns to the needles' outline and the colour to its mean, which the impostor bake also takes.
- **Uv:** a ribbon's uv now runs from 0 at one edge, through 0.5 on the axis, to 1 at the other.
- **Cost:** the discard turns off the GPU's early depth test for the whole tree mesh pipeline (its bark too)
  (TERRAIN_GROUND_FINDINGS.md). Not measured, by the user's rule (optimize last). The fix is a separate pipeline for
  needles.

### Bark up close

- **Pine, lower trunk:**
  - Steeper, darker fissures with jagged edges.
  - The plates break into 3 × 5 cm flakes split by thin dark cracks, each flake tilted its own way (a faceted,
    crumbly face), some shed to red-brown.
  - A fine rough grain over all.
  - The smooth terraces and noise bands read as melted plastic and are gone.
- **Pine, upper trunk:** thin papery flakes wider than tall, with pale curling edges and no dark outlines (the cells
  read as crocodile skin).
- **Thin branches (under 6 cm):** a fine grain along the branch instead of cells.
- **Spruce:**
  - Grey bark (0.115, 0.104, 0.097), thin rounded scales 4 × 3 cm on warped cells.
  - A shadow line only under a scale's lifted lower edge, and each scale tilted.
  - Moss at the foot, grey-green lichen above it.
- **Pine needles:** more blue-grey.
- **Tree gallery:** new views "Bark, a metre off" and "Needles, a metre or two".

### The sun through the air (`core/lighting/sunThroughAir.js`)

- **Before:** the scene's sun colour was the star's colour at every elevation.
- **Now:** the ground's sun (`sunLightColor`) is the star's colour times the transmittance through the air, at the
  camera (no higher than the highest ground).
  - This is the clouds' own model (cloudLuts.wgsl.js): the planet's medium along the path to the sun, the clouds'
    `sunsetDepth` (4 in the game) for a low sun, and their brightness recovery.
  - So terrain, trees, grass, props and water stand in the light the clouds do.
  - The sky and clouds keep the star's colour (`starColor`) and apply the air themselves.
- **Values:** at noon (0.98, 0.91, 0.87), at 8 degrees (0.97, 0.82, 0.74), at 4 degrees (1.04, 0.73, 0.59). Sunlit
  pine trunks turn warm orange at a low sun.
- **Knob:** the clouds' `sunsetDepth`, raised or lowered, moves the land and the clouds together.

## Round 4: a deciduous wood, a mixed wood, dusk skylight

### Birch-alder and mixed woods in the boreal band (`wizard_game/world/ecology.json`)

The user asked for a biome of mostly deciduous trees (birch, alder, a few maples) that alternates with the conifer
forest, and a mixed forest too, in the same climate band. Withered arctic forms come later and will share species such
as birch.

- **New boreal stands:**
  - `birch-alder`: birch 0.65, grey alder 0.28, Norway maple 0.07. Cover 0.38–0.7, so the wood is airy.
  - `mixed`: spruce 0.35, birch 0.3, pine 0.25, alder 0.1.
  - They sit beside `spruce` and `pine-heath`. Shares: spruce 0.3, pine 0.25, birch-alder 0.2, mixed 0.17, clearing
    0.08.
- **Floors:**
  - Birch-alder: leaf litter and moss under forest grass, ferns, wood anemone, herbs, some bracken and seedlings.
  - Mixed: moss, bilberry, some lingonberry and ferns.
  - Each stand names its own deadfall bark.
- **Woods by area (`ecoStandPick`, ecologyLattice.wgsl.js):** an ecosystem's stands were chosen by noise at 180 and
  60 m, which made patches of a couple of hundred metres. Now there are octaves of 1.5 km, 400 m and 120 m, stretched
  about the middle so shares hold. That gives woods a kilometre or two across with irregular edges. The ecology writer
  and the trees share the one function.

### Grey alder and Norway maple (`species.js`, forestShading.wgsl.js styles 9, 10)

- **Grey alder:**
  - A straight stem through a narrow, rounded crown with rounded, dark leaves.
  - Smooth dark grey bark with pale horizontal lenticels, small fissured plates at an old trunk's foot, and algae on one
    side.
- **Norway maple:**
  - A short stem forking into a broad, rounded crown.
  - Big palmate leaves: a five-lobed fan at LOD0 (`treeMesh.js leaf`, 'palmate').
  - Grey bark in shallow interlacing ridges, smooth on young stems.
- **Ages and buckets:** both have the five forms and age shares. There are 50 archetypes (143 MB of meshes, 140 MB of
  impostors, 3.5 s to build). Buckets were raised to 400.
- **Birch bark rewritten:**
  - Chalky white with cream and grey weathered patches and algae on one side.
  - Lenticels: many short, a few long.
  - Dark "eyes" (a chevron over a knot) where branches were shed.
  - The black fissured foot rises in ragged tongues, higher on some trees.

### Dusk skylight (`sunThroughAir.js skylightAtDusk`, uniformManager.js)

- **Before:** the ambient fill was the planet's normalized Rayleigh colour at a strength set by the twilight switch
  alone. It stayed full and blue until dusk while the sun turned warm.
- **The physical skylight here:** single scattering of this planet's air, over the hemisphere (`skyIrradiance`, the
  clouds' sky model). This thin, scaled air barely changes the skylight with the sun's height (about 0.88 at 4 degrees
  and still blue), so the old fill was "physical", and dull.
- **Earth's behaviour instead:** as the clouds take Earth's sunset depth, the ground's skylight takes how Earth's sky
  irradiance changes with the sun's height, against mid-day (37 degrees):
  - Strength: 0.79 at 12°, 0.6 at 6°, 0.43 at 3°, 0.2 at the horizon, nothing past −6°.
  - Colour: warmer and less blue toward dusk, half the single-scattering shift in log terms. Ozone and multiple
    scattering keep real dusk shadows bluish.
- **Tuning kept:** mid-day's colour and strength are as tuned.
- **Measured in the game (sun, ambient colour × strength):**
  - Noon: (0.98, 0.90, 0.86), (0.36, 0.40, 0.52) × 0.248.
  - 6°: (1.01, 0.77, 0.66), (0.41, 0.39, 0.44) × 0.156.
  - 2°: (1.07, 0.68, 0.50), (0.46, 0.38, 0.38) × 0.105.
- **The sky dome and clouds:** they already apply the air themselves (with the sunset depth) and are unchanged. The
  ground's sun and skylight now follow the same model.

## Round 5: optimization

The user asked for a tight optimization of the boreal woods, turning every stone (occlusion culling, shaders).

### Method

- **Comparison:** the whole working tree before this round was copied and served on its own port. Every change was
  timed against it with `tools/perf/forest/bench.mjs` (fenced frames, forest on − off, median of three alternations),
  interleaved in one session.
- **Splitting a cost:** a pass was left out, or a shader rebuilt with one piece stubbed out, and timed in the page.
  Each change was checked against screenshots of the baseline at the same poses.
- **Sites:**
  - Pine: dir [-0.94617, 0.14510, -0.28903].
  - Birch-alder: dir [-0.944864, 0.149942, -0.291118].

### Results (forest cost, ms; whole GPU frame in brackets)

| View | Before | After |
| --- | --- | --- |
| Pine floor, toward the sun | 24.2 (30.9) | 9.7 (16.2) |
| Pine floor, across | 20.0 (27.6) | 7.2 (14.6) |
| Pine, 70 m up | 28.5 (35.5) | 11.0 (17.6) |
| 600 m up | 6.5 (10.9) | 3.5 (8.5) |
| Birch-alder floor | 23.5 (29.0) | 9.0 (14.4) |
| Birch-alder, 70 m up | 20.5 (26.3) | 9.4 (15.1) |

Triangles at the pine floor: camera 12.2 M → 4.7 M, near shadow cascade 15.7 M → 1.5 M.

### What changed

- **Tree meshes in three parts** (`treeMesh.js pack`, `forestDraw.wgsl.js`, `ForestPass.js`):
  - Each LOD's triangles are sorted into bark, leaves and needles, each with its own index range, indirect draw
    (three per bucket) and pipeline.
  - Only the needles discard, so bark and leaves keep early depth testing. Each part's code is its own entry point,
    so leaves no longer carry the bark's registers.
  - Draw order: the opaque parts of every LOD first, needles last.
  - In shadows, bark draws depth only with no fragment shader (`meshDepthVS`), and foliage keeps its holes.
- **The new Scots pine was the outlier:**
  - LOD2 had 16–20 k triangles where other species have 2–5 k, and LOD1 had 38–46 k.
  - Brushes now have 3 rings at LOD0 and 2 at LOD1 and LOD2.
  - Far LODs keep half (LOD1) or a quarter (LOD2) of the brushes, wider, so needle area stays at 58 % and 53 % of
    LOD0's, as before; the shadows' density depends on it.
  - Mature pine: LOD0 168–201 k → 77–92 k, LOD1 → 11–13 k, LOD2 → 5–6 k.
- **Far-LOD branches:**
  - Branches under about a pixel are cut: thinner than 4.5 cm at LOD1 (was 3), 9 cm at LOD2 (was 6).
  - Every other ring on limbs and branches at LOD1, every third at LOD2. Fewer sides for limbs at LOD2.
  - This mattered for the broadleaves: their LOD1 bark had outweighed their leaves (birch 6.7 k bark against 4.7 k
    leaves).
- **Spruce LOD1:** 40 % of the side sprays, wider.
- **Maple:** palmate leaves of 6 triangles (were 8), 9 a cluster (were 11).
- **Near shadow cascade:**
  - Casters past LOD 1.5 draw LOD2 meshes (the far cascade's unused LOD2 bucket).
  - A caster is left out when the capsule its crown sweeps along the sun's rays to the ground misses the view frustum
    (`shadowInView`). This is safe because the near cascade is redrawn every frame; the far one is not, and is
    untouched.
  - `nearShadowAt` skips the far cascade's four taps where the near cascade answers alone. Terrain, grass and props
    share it.
- **Canopy mesh: GPU culling** (`ForestCanopyLayer.js buildCullWGSL`):
  - Each frustum-culled block's bounding sphere, from a 3 × 3 sample of its surface, is dropped when it lies wholly
    nearer than where trees hand over (all its fragments would be discarded) or wholly behind last frame's Hi-Z
    (trees, hills, nearer canopy).
  - The survivors go to an indirect draw per level.
  - The mesh's fragment shader discards, which turns off hidden-surface removal on this GPU, so culled blocks are the
    saving.
- **Canopy mesh: fragment shader:**
  - Five neighbour-height loads for the normal → one texel of a slope texture (`Canopy slopes`, rgba8: slope east,
    north, highest crown about it), made with the level. This was the largest piece: 2.7 ms at 70 m.
  - Coarse levels test the stand outline once (it was twice) and draw the crown pattern with a one-hash value noise.
  - Crown relief uses a one-hash noise (`fpHashFast`), 8 PCG steps instead of 24 per octave.
  - Canopy at 70 m: 7.2 → 3.3 ms. At 600 m: 3.9 → 0.85 ms.
- **Canopy ground refresh:** one level a frame (was two, 0.5 ms).
- **Impostors:** the camera's impostors are lit at the billboard's point; the shadow pass keeps the exact depth. The
  reconstruction cost 2 ms at 70 m.
- **Needle cut:** skips the per-needle pattern once needles fall under a pixel; the outline is used then.

### Tried and left out (measured)

- **A needle depth pre-pass** (cut writes depth, then each pixel shaded once at equal depth): 1.5 ms slower on the
  floor. Rasterizing the needles twice cost more than the overdraw saved.
- **Bark shader specialized to one style:** no change.
- **Impostors from the nearest view only (small mips):** no change.
- **One shadow tap for needles:** no change.

### Where the time goes now (pine floor, about 9 ms of forest)

- Tree fragment shading about 4 ms: bark detail about 1, needles 1.5–2 (their cut and overdraw), leaves and the
  rest.
- Canopy mesh 1.5–2 ms.
- Shadows about 1.2 ms.
- Placement compute 0.6 ms.
- Tree geometry (vertex and raster) about 0.3 ms.

## Round 6: mires and oak woods (branch `biome/marsh-oak`)

The user asked for a marsh biome and a somewhat more southern one with oak, maple and alder, at the same standard.

### Where a mire can be (`templates/terrain-shaders/biomeLandscape.wgsl.js`)

- **Problem:** the landscape made marsh only on flat wet ground under about 1 km. On this planet that ground is
  equatorial lowland, above 26 C. The boreal forests stand on uplands at 1.5–2.3 km. A search of every loaded tile found
  no cool marsh anywhere, so a northern bog could not occur.
- **Change:** in a cool climate (below 19–25 C), wet flat ground also turns to marsh on uplands, up to 2.6–4 km. Little
  evaporates there, so peat builds wherever it is flat and wet.
- **Result:**
  - Mires now appear in valley floors and on flat ground among the boreal woods. The nearest is 2–4 km from the
    user's pine site.
  - The landscape's cover changes only on very flat ground (under about 6°).

### Ecosystems (`wizard_game/world/ecology.json`)

- **`mire`** (marsh cover, up to 26 C, least share 0.22):
  - `reed-bed`, `sedge-fen` and `bog` without trees.
  - `pine-bog`: stunted Scots pine and birch, cover 0.03–0.12, tops 4–9 m.
  - `carr`: grey alder and birch, cover 0.22–0.45.
  - Treed stands carry `"floor": "open"`: they stand on the mire's own floor.
  - Every stand has pools: ground type `pool`, whose `cover` is the share of its floor under water.
- **`marsh`** (above 26 C): reed beds and sedge fens round pools. Before, one marsh matched every climate, so a "pine
  bog" grew beside palms.
- **`hemiboreal`** (forest, 21–23.5 C): oak, small-leaved lime, Norway maple, birch and hazel (`oak-lime`, `oak-maple`),
  an `alder-carr` with pools, and glades. Its floor is leaf litter, wood anemone, forest grass, ferns and bramble.
- **`temperate`** moved to 23.5–26 C.

### Trees on a mire (`ecologyWriter.wgsl.js`, `ecologyRegistry.js`)

- **Growth:** an ecosystem of another cover class grows its trees by that class's share × 1.4, not by the forest's.
  A mire's share runs 0.3–0.7, under the grove threshold of `forestCanopy` without the factor.
- **Floor:** the registry's stand row 3 `.y` holds the open-floor flag. A stand that has it is realized as an open
  community where its trees leave the ground.
- **Stunted growth (`forestPlace.wgsl.js`):** a stand whose canopy tops out low (8–14 m) mixes three kinds of tree:
  - A third grow in the young form (branched to the ground) at the stand's height.
  - The rest are mature and old forms kept small. Their thin, sparse crowns are nearer a real bog pine than the young
    form, which reads as a stylised Christmas tree when it is the majority.
  - Snags are more common.
- **Stand table fixes (ForestPass.js `_standTable`):**
  - It held 4 species per stand and 4 stands per ecosystem. It now holds 8 of each (`FOREST_STAND_ROWS` 5).
  - **Visible fix in the boreal band:** trees in a boreal `clearing` (its 5th stand) used to re-pick the 4th stand and
    grew birch-alder there. Clearings are now empty.
  - Hazel, the 5th species of `oak-lime`, was dropped before.

### Pools (`floorLayers.js floorPool`, terrainPass.wgsl.js, grass, props)

- **Shapes:**
  - Three octaves of the ecology noise (23, 8, 2.7 m). The threshold is calibrated so the share is the area.
  - The finer octaves fade by footprint, and far off the water is the share as a tint.
- **Where they are drawn:**
  - The share is blended between the field's texels, so pools are not cut square where stands meet.
  - Pools form only on flat ground (sine of the slope 0.03–0.1).
- **Shading:**
  - Fresnel and ripples (game time in the terrain frame's old `pad1`).
  - A peat-dark body.
  - The sun's glint.
  - The sky's reflection darkens to the treeline's below about 25°, because a mire lies among woods. Without that,
    grazing pools read as white paint.
- **What stays out of the water:**
  - Reeds, cattails and sedges grow into the shallows, up to a water weight of 0.8. Other plants and props stay where
    it is under 0.3 and 0.15.
  - Grass and props must use the planet radius (`frame.up.w`) for the pool noise. Sea level (`frame.camera.w`) gave a
    different pattern.

### The mire's floor

- **Open floors cover the whole marsh:** an open community's floor now also takes the marsh's bare peat share. Before,
  up to 75 % stayed pebbly mud.
- **Unbroken main layer:** its main layer (a bog's sphagnum) lies unbroken. The mosaic used to draw it in patches over
  half the ground, which looked like polka dots.
- **Sphagnum material:**
  - A wet olive lawn in the hollows, with ochre and rust hummocks and muted wine-red caps, all moss.
  - Before it was saturated red on bare peat.
  - From afar, a broad mosaic over tens of metres: green hollows, ochre lawns, rust fields.
- **Plants:**
  - The grass reads a mire's whole marsh share (`Growth.mire`). The share net of peat kept the plants under their
    threshold.
  - Cotton grass heads are soft white tufts, without the daisy eye that white blossoms get.

### A silent failure to watch for

The props pipeline now binds the floor community (binding 12). While it lacked that binding, `GrassPass.initialize`
threw, and the warning went through the muted Logger. The game ran with no grass at all and no error in the console.
After touching grass bindings, check that `quadtreeTerrainRenderer.grass` is not null.

### Open

- **Grid rows:** tall sparse plants (cotton grass) still show the lattice's rows at 5–20 m.
- **Stand edges:** the floor's edge between a mire and the forest beside it is a hard line, one ecology texel wide.
- **Bog pines:** they are the young pine form. Real ones are flat-topped, crooked and thin-needled.
- **Oak from above:** the crowns read as generic broadleaf. Close up, the lobed leaves and the hazel layer work.
- **Hillside carr:** the hemiboreal alder carr is picked by area, not wetness, so it also lies on slopes (without pools
  there).
- **Sites:**
  - Pine bog: dir [-0.943556, 0.149504, -0.295552].
  - Bog: [-0.943619, 0.149975, -0.295111].
  - Oak-lime: [-0.94051, 0.155565, -0.302061].
  - Warm reed marsh: [-0.675667, 0.016374, 0.737025].
  - Shift+P now tours a mire as an open ecosystem, by its whole habitat.

## Round 7: the forest from the air (branch `forest/altitude-flicker`)

The user's review climbing over the boreal woods: flicker as trees change while rising, moving seams and bands, glitching
hard edges higher up, a forest that looks flat green at 14 km. A second review on the first fix:
- a sparse pine heath became a dense forest a little further off, and kept "growing" when backing away;
- the coarse forest was a smooth green unlike the granular forest beside it (it should look like the same forest a
  level coarser, smooth only from orbit);
- far woods were lit differently from the hills under them.

The user's principle for the fix: the forest's density varies widely by type (and will be lower than now), so every
level has to follow the trees as they are drawn, not an assumed density.

None of the reported views draws individual trees (they reach 480 m): every symptom was a hand-over between the canopy
mesh's levels, or their lighting.

### What each symptom was

- **The statistical levels (L3+) drew another forest.**
  - Solid canopy in noise patches (`forestPatchRank`, 45-420 m) with openings the trees do not have.
  - The last crown level (L2) morphed its crowns onto that surface. Crowns sank into the openings, and the flattened
    band caught the sun as a bright strip.
- **The crown levels drew crowns too wide.**
  - The surface between a crown's texels and a gap's slopes over a whole quad, which added about half a quad around
    every crown. Over a sparse pine heath that is 1.5-1.7 times the ground its trees hide: the forest "grew" where the
    trees handed over.
  - A fixed size per crown fill radius cannot follow the species either: a pine as drawn hides less than its fill
    radius, a spruce more.
- **The crown levels' colours were not the trees'.** They used the bare foliage colour. Seen from above, the trees as
  drawn show their shoots and, for pines, mostly orange limbs.
  - The impostors' frames are 0.4 m texels. A pine's needle brushes are a few centimetres wide, so their coverage falls
    under the 0.42 cut and the pine is a near-bare skeleton from a few hundred metres.
- **Smooth paint far off.** The statistical levels faded their crown pattern out once a pixel covered about 7 m.
- **Lighting:**
  - The canopy marched its own hill shadows per vertex at 64-256 m quads: stair-stepped lit and shaded triangles
    (purple arrow). It ignored the land light and barely shaded with the hills.
  - Its haze took the scene's sun (about 3) where the terrain's takes the atmosphere's (transmittance x 20), so far woods
    had a sixth of the haze of the ground beside them. That made them dark, saturated and "differently lit" on a hazy
    hill. The trees' haze had the same fault.
- **Tile patches:** coarse levels read cover and stand from ecology tiles of whatever depth was loaded.
- **Pops:** every rebuild re-anchored a level's grid at the camera. Ecology changes as tiles stream trigger one every
  1.5-5 s per level, and the sun one every 1.5°.

### Changes

- **Every level follows the trees as drawn:**
  - Crown levels splat each tree at the size it hides from above as drawn: its impostor's frames about the zenith,
    through the camera's cut, read back once at start (`ForestImpostors.topView`).
  - Crowns are cut at their splatted texels' bilinear occupancy (0.5, 0.45, 0.38 by texel size, area-preserving for a
    crown a texel wide), not the interpolated surface.
  - Every species' crown colour is its mature forms' mean colour seen from above in the same frames
    (`ForestPass.speciesTopColors`). The crown levels, the statistical levels and the baked canopy all take it
    (`forestStandColors`).
- **Statistical levels draw the trees' statistics:**
  - Cover and top come from the trees' own field, in the stand the trees pick (`forestStandAt`, shared with
    `forestTreeAt`).
  - Crowns hide the cover's share of the ground (more at a slant), blended over the terrain. The terrain shades the ground
    under a stand by its cover at every distance.
  - The patch noise is gone everywhere.
- **The grain of a coarser forest** (`crownGrain`):
  - While a clump of crowns spans more than about 1.5 pixels: procedural domes. They lie on a jittered grid fixed to the
    planet's cube face, so every level and rebuild draws the same ones, at the density that hides the cover. Each is lit
    through its normal, darker to its rim, and casts its shadow on the ground between.
  - Past that: world cells of one to two pixels, each varying about the mean as a count of the crowns in it would
    (spread sqrt(p(1 - p)) over the crowns across the cell), blended between octaves.
  - The forest keeps its grain far off and smooths only where a pixel holds hundreds of crowns.
- **Hand-overs:** L2 to L3 by dither over L2's last 30 %. The crown levels still morph onto each other, keeping the
  coarser level's relief.
- **One light and one air for forest and land:**
  - The land light is read per fragment.
  - The ground's slope to the sun scales the crowns' sunlight.
  - The canopy's sun march covers only its own relief.
  - The haze takes the terrain's sun on the air (`sunOnPath`; for the trees, the atmosphere's sun over the scene's).
- **Stable grids:** in-place rebuilds keep their anchor; moved, a level goes by whole quads.
- **Less waste:** fine-level blocks out of 3D reach are not drawn.

### Band check (`tools/perf/forest/bandMatch.mjs`)

- **Method:** each hand-over is seen where it happens. Both sides are drawn alone over the same ground
  (`ForestCanopyLayer.soloLevel`).
  - Views: straight down from 0.9 of the hand-over distance, and 50° down at 0.75-1.0 of it.
  - The trees: rows at 200-300 m.
- **Measures:** mean luminance; coverage (between opaque levels); grain (each pixel's luminance against its 3 x 3
  neighbourhood's).
- **Sites:** boreal conifers, birch-alder, and the user's sparse pine heath.

| Hand-over | Conifers | Birch-alder | Pine heath |
| --- | --- | --- | --- |
| Trees to L0 | -4.2 / +0.6 | -2.7 / -13.8 | +17.9 / +22.7 |
| L0 to L1 | -3.2 / -3.9 | -0.4 / -0.5 | -6.1 / -7.0 |
| L1 to L2 | -0.7 / -0.9 | +1.2 / +1.7 | +0.2 / +1.1 |
| L2 to L3 | +3.6 / +2.4 | +3.8 / +4.6 | +1.9 / +3.1 |
| L3 to L4, L4 to L5, L5 to L6 | within 0.2 | within 0.2 | within 0.2 |

Values are % mean luminance (straight down / 50° down); a negative value means the far side is brighter.

- **Before (main, conifers):** L2 to L3 -3.7 / -9.0, forest pixels -15 / -22. Its openings and the crowns' gaps also lay
  in different places.
- **Grain, L2 to L3:** L2 13.8 / 15.0 against L3 12.9 / 13.0 (conifers). It was about 3 times apart with the first
  statistical texture.
- **Grain further off:** about 5-7 at 4 km, 4.5 at 8 km, 4 at 17 km (was 3, 2, 1.8 when the spread fell with the pixel's
  size).
- **The worst cases:**
  - Trees to L0 at the heath: the pines as drawn are skeletons (see Open).
  - Birch-alder trees against L0 at a slant: their look there depends on view and sun more than one factor per crown
    shape can follow.
- **When measured:** before the last cost changes (dome shadows within a cell, cells at grazing views), which leave
  these views alike.

### Third pass: granules, the lens, the pop

The user's review of the second pass (2400-pixel-high screen):
- a visible pop moving forward, where a large area turns granular at once;
- a faint circular "lens" (slightly lighter) that grows and shrinks with altitude;
- the coarse forest still a smooth carpet from about 1 to 5 km. Fine far off, where the forest is a few pixels a grove.

- **Granules a few pixels wide:**
  - The grain cells were one to two pixels: from 1-5 km that reads as grass, not forest.
  - The domes now come in scales: a few crowns, groups of trees, groves (6.5 m x 2^k, k up to 3). Each pixel takes the
    scale whose clumps are about three to four pixels across, with the next scale blended over the middle fifth of the
    step.
  - The one-to-two-pixel cells take over only past groves of about 50 m (pixels of about 30 m), where the user found
    the carpet good.
- **The lens:**
  - L0 hands over to L1 on a sphere about the camera, so its edge grows and shrinks with altitude.
  - L1 was 4-7 % lighter there: its coverage was short.
  - The crown occupancy cuts are now 0.5, 0.34, 0.31 for L0, L1, L2.
- **The pop:**
  - At a tall screen L2 reaches its square's edge (4 km), not its distance end. Its square recentred in 512 m jumps,
    and each jump swapped a strip between L2's crowns and L3's texture.
  - L2 now recentres by an eighth of its half span (256 m), and L3's granules now match L2's crowns.
  - Not verified in motion here.

Band check after these (near hand-overs, two sites):
- L0 to L1: -2.3 / -2.6 (conifers), -3.9 / -4.0 (pine heath).
- L1 to L2: within 1.2.
- L2 to L3: +1.4 to +3.0.
- L3 to L4: within 0.3.
- Grain from L3 is now 11 (was 4-5), against L2's 14-15.

### Fourth pass: trees that change while rising, streaked crowns

The user's review: the near band still flickers when rising or sinking (thinning, also deciduous trees), and close
trees show streaks.

`tools/perf/forest/treeLods.mjs` draws the same view (50° down, rows at 150-290 m) with every tree forced to LOD1, LOD2
or impostor, and compares coverage and colour. A tree changes to the next level at its own distance, so rising sweeps
a band of trees across each step: any difference between levels is a flicker.

- **The impostors were baked from LOD0 but stand in for LOD2.** Their needles were also cut as if seen from 2 cm away,
  where in fact they are seen at 0.4 m texels.
  - Pine heath, LOD2 to impostor: coverage 0.52 to 0.40, colour (48, 63, 44) to (73, 73, 48). The green crown became an
    orange skeleton of limbs.
  - Birch-alder: the impostor was 20 % darker (its leaf clusters differ from LOD2's merged ones).
- **Impostors read their sun shadow on the billboard.** That is a plane through the crown's middle, under the tree's own
  top, so they read their own shadow. It made them a fifth darker, and banded where the plane cut through the shadow
  map's depths: the streaks (main shows them; this branch does not).
- **A fixed coverage cut (0.42)** drops every texel of a porous crown under it.
- **The canopy's crowns were smooth domes** two to four times smoother than the speckled trees beside them (grain 4-10
  against 15-19). Each tree turned to a blob where it handed over.

Changes:
- **Impostor bake:** from LOD2, with needles cut at the frame's texel size (`ForestImpostors.js`).
- **Impostor draw:**
  - A texel is drawn with the chance of its coverage (hashed alpha testing, Wyman and McGuire 2017). The hash is fixed
    to the tree's reconstructed surface point, and two levels blend with the distribution kept uniform, so it holds
    still and does not pop (`forestDraw.wgsl.js coverageCut`).
  - The sun's shadow is read at that surface point, a little out along the normal.
- **Crown sizes:** from the impostors' summed coverage seen from above, as they are now drawn.
- **Leaf speckle for every canopy level:** cells fixed to the world, the impostors' texel or the pixel (whichever is
  larger), a quarter of them looking into the dark inside, brightness 1 on average (`leafSpeckle`).
- **Cost:**
  - The ground's slope to the sun is made with the level (canopy slopes alpha), not read per vertex.
  - The crown levels draw without blending: they are opaque, and blending cost 1.4 ms at 70 m.

Results:

| Step | Pine heath | Conifers | Birch-alder |
| --- | --- | --- | --- |
| LOD1 to LOD2 | +1.8 % | +4.7 % | +5.8 % |
| LOD2 to impostor, before | -11.5 % | +3.4 % | +20.3 % |
| LOD2 to impostor, now | -5.2 % | -0.7 % | +5.4 % |
| Trees to L0, grain (trees / L0), before | 18 / 10 | 15 / 7 | 17 / 5 |
| Trees to L0, grain, now | 18 / 14 | (not rerun) | 17 / 16 |
| L1 to L2, brightness / grain, now | +0.8 / +4 % | (not rerun) | +1.3 / -0.2 % |
| L2 to L3, brightness / grain, now | +2.0 / +6 % | (not rerun) | +2.6 / +4 % |
| L3 to L4, now | within 0.1 / 1 % | (not rerun) | within 0.1 / 1.3 % |

At 50° down the pine heath's L1 covers 0.42 against L2's 0.51; its brightness differs by 2 %.

Still open:
- **Pine heath impostors** cover 0.44 against the meshes' 0.52.
- **Pine heath trees against L0** differ by about 8 % in brightness.
- **Not seen in motion.** The flicker fix is checked level against level in still frames, not while flying.

### Fifth pass: the band that boiled while moving, a sparser and more varied forest

The user's sequence of five frames, 5-10 m apart, showed the forest changing in a band at mid distance.

**The cause** was my first pass's hand-over from the last crown level (L2) to the first statistical one (L3): a
screen-space dither decided each pixel.
- Moving even a few metres slid the world under the pattern, so every pixel of a band hundreds of metres wide flipped
  between the two levels.
- Still frames could not show it. `.claude/tmp/ditherProbe.mjs` (not committed) found it: shifting the dither pattern
  by a few pixels changed 2.6-5 % of the frame, all of it that band.
- **Ruled out by a motion probe:** nothing changed while standing still after a 5 m step, and returning to the start
  reproduced the first frame exactly. So it was neither streaming, nor rebuilds, nor history.

**The fix:** L2 now hands over crown by crown, as the trees hand over to the crown levels.
- A crown goes when the blend passes its rank, which is fixed to its tree.
- L3 comes in by coverage only over the share of the ground the departed crowns leave.
- Pixels depending on the screen dither: 0 % (was 2.6-5 %).

**Density (the user: too dense and homogeneous for a game; sparser, varying inside, ragged and sparser toward the
edges):**
- **Stand cover ranges lowered** (`wizard_game/world/ecology.json`):

| Stand | Was | Now |
| --- | --- | --- |
| Spruce | 0.6-0.9 | 0.4-0.68 |
| Pine heath | 0.3-0.6 | 0.14-0.38 |
| Mixed (boreal) | 0.5-0.85 | 0.3-0.6 |
| Birch-alder | 0.38-0.7 | 0.22-0.48 |
| Broadleaf | 0.7-0.95 | 0.45-0.72 |

  The others are lowered alike; bogs and rainforest are as they were.
- **Groves and glades inside a stand** (`forestField.wgsl.js forestCanopy`): noise at 75 and 210 m from 0.45 to 1.2 of
  the stand's cover.
- **Ragged edges that thin out:**
  - The stand's outline is moved by noise at 55 and 160 m.
  - The mask thins over a wide margin, 0.12 outward and 0.05 inward in noise units (was 0.035 both ways).
  - The cover falls faster than the mask, so the margin is groups and single trees.
- **Every representation takes this field** (trees, crown and statistical levels, the baked canopy, the realized cover
  and the shade under it), so they stay one forest.
- **Density is a live setting:**
  - Settings panel, "Forest": sparse 0.5×, open 0.75×, as authored 1×, dense 1.3×.
  - Any value from 0.05 to 2: `gameEngine.renderer.quadtreeTerrainRenderer.forest.setDensity(x)` (`ForestPass.js`,
    `FOREST_DENSITY_TIERS`).
  - It scales every stand's cover range for the trees (stand table), the canopy mesh (rebuilt at once), and through
    `EcologyField.setCoverScale` the ecology's realized field (made again), the baked canopy and the shade under it.
    The change shows within a few seconds.
- **The statistical crowns' brightness** (`FOREST_STAT_CROWNS`) is now 0.72, re-matched for sparser stands, whose
  ground shows more between the crowns.
- **Band check after these:**
  - As authored (pine heath, birch-alder): trees to L0 +5 / +9 %, L0 to L1 within 2.6 %, L2 to L3 +2.8 to +5.5 %, L3 to
    L4 within 0.2 %.
  - At 0.5× (`BAND_DENSITY=0.5`): within 5.8 %.

### Sixth pass: the bubbling, a forest you can walk under, first person

The user's review: the mid-distance flicker was as bad as ever, "bubbling" at the bottom of the screen; one tree was a
ring from one place and a full crown 10-20 m away. Sparse density breaks down at the coarse levels. They want:
- a nearly closed canopy with clearings rather than scattered trees;
- an airy floor to walk and see through, crowns high on thick trunks, as in the GrassWorks forest;
- the pine forest left as it is;
- a first-person mode.

**The bubbling** was mine, from the fourth pass.
- The impostors' cut by chance was keyed on the reconstructed surface point. That point jumps whenever the view crosses
  from one baked frame to the next, so moving reshuffled which texels were drawn.
- The shadow lookup at that point flipped crown patches between lit and shaded the same way.
- The LOD2 bake hollowed broadleaf crowns into rings seen from some frames.
- **The probe** (`.claude/tmp/flipProbe.mjs`, not committed): the camera stepped 0.5 m along the user's path, and the
  share of the lower screen changing between steps is counted.

| Version | Lower screen changing per step |
| --- | --- |
| With the cut by chance | 7.8 % |
| A fixed cut (main's) | 4.6 % |
| Now | 3.2 % |
| Trees off (parallax alone) | 1.4-1.8 % |

**Impostor changes:**
- A fixed cut, scaled up by mip level (coverage-preserving).
- Baked from LOD1, whose leaf clusters are whole.
- The shadow read at the billboard moved toward the sun by the crown's radius, with the crown's own shade from its
  baked normal.
- Albedo matched to LOD2: the step is now within 3.4 % (heath), 1.1 % and 0.2 %.

**The forest's structure:**
- **Trees are placed by the area their crowns hide as drawn** (the impostors' top view), not the radius their foliage
  fills. A spruce's drawn crown is half again as wide as its fill radius, so a spruce wood had half as many trees again
  as its cover needed.
- **Forest-grown forms** (`species.js FOREST_GROWN`): mature and old trees of broadleaves and spruce shed their lower
  branches.
  - Crowns start at 0.42-0.52 of the height (oak 0.34), on trunks 1.15-1.25 times as stout.
  - A spruce's second mature form keeps its branches low, so some spruces still branch to the ground.
  - Pine is not touched.
- **Trees in closed stands spread 1.25 times wider** (crown and trunk). The same roof comes from fewer, stouter stems.
  The canopy mesh and the trunk obstacles take the same width.
- **Under a closed canopy only a quarter of the saplings stay**; they stand in its gaps and at its edges.
- **Closed stands keep a roof:**
  - Cover 0.6-0.82: spruce 0.62-0.82, mixed and birch-alder about 0.6-0.8, oak woods 0.6-0.85.
  - A ragged but defined edge, and clearings of tens of metres (about a tenth of the stand).
- **Open stands thin out to groves and single trees** at their edges, as in the fifth pass.
- **The pine heath keeps its density:** its cover is reset to 0.116-0.324, which gives the same trees per area under
  the new crown measure.

**First person:**
- F in the game: walk the floor at 1.7 m eye height. WASD walks (1.6 m/s), Shift runs (4.5 m/s). Click the view to
  capture the mouse and look; Esc releases it. F again returns to the free camera.
- In `wizard_game/FirstPersonWalker.js`. The ground comes from the terrain's height function; the walker follows the
  forest tour's teleports.
- Checked in the game: 4.9 m in 3 s, eye 1.7 m over the ground.

**Band check after these** (three woods):
- Brightness: trees to L0 within 7.3 % (heath) and 3.3 % elsewhere; L0 to L1 within 2.8 %; L2 to L3 within 2.9 %; L3
  to L4 within 0.2 %.
- Grain: the canopy's leaf speckle is softened (`LEAF_SPECKLE` 0.6), since the fixed cut leaves the impostors smoother.
  Trees to L0 is now within 2-23 %.

**Open:**
- Open stands (bogs, carrs, the heath's neighbours) still end in scattered single trees, which the coarse levels draw
  less well than closed woods.
- The flicker fix is checked in still frames 0.5 m apart, not in a real flight.
- The forest-grown forms raise the crowns of broadleaves and spruce; low spruce branches stay on one mature form in two.

### Cost

- **Method:** whole GPU frame with the forest on, ms, interleaved with main twice. Pine site dir [-0.94617, 0.14510,
  -0.28903].

| Pose | main | Branch |
| --- | --- | --- |
| Floor | 17.2-17.8 | 16.8 |
| 70 m | 19.5-20.5 | 22.4-23.4 |
| 600 m | 8.8 | 9.5-9.7 |
| 4 km | 7.2-7.6 | 8.3-8.4 |

- **What costs:**
  - The granular coarse forest (clump domes) from 600 m to 4 km.
  - At 70 m, the impostors' cut by chance (0.9 ms; it reconstructs each pixel's point) and the canopy's crown levels.
- **Ways tried to bring it down:**
  - Separate pipelines for crown and statistical levels.
  - No blending on the crown levels (1.4 ms at 70 m).
  - Slope-to-sun made with the level (0.6 ms).
  - Crown occupancy as one filtered sample.
  - Dome shadows from the same cells.
  - A narrower dome blend.
- **Next if needed:**
  - Bake the clumps into the statistical levels' textures at build time.
  - Draw the impostors' cut by chance only past LOD2's reach, keeping the fixed cut where impostors are few pixels.

### Open

- **Pines from a few hundred metres** are near-bare skeletons (the needle brushes are thinner than the impostors'
  texels). The canopy now matches them, so there is no step, but the pine forest itself looks thinner and more orange
  than a real one.
  - The fix belongs in the trees: needle pads as wider cards at LOD2 and in the impostor bake.
- **Ecosystem boundaries:** the long straight lines between a lighter and a darker wood are boundaries in the climate
  field (ecology debug view 3), not LOD.
- **Realized-cover seams:** the ecology's realized cover still has tile seams (debug view 2), and the terrain's shade
  under a stand reads it.
- **The 17 km straight-down views** of the band check change the reference frame itself (coverage 1): read them as
  noise.

## Still short of the reference

- **Silhouettes:**
  - Trunks are smooth cylinders at their edges; relief is shading only.
  - Leaves are opaque geometry. The demo's leaf cards carry real leaf outlines (lobes, gaps).
- **Young pines:** under the canopy they read as stylised Christmas trees. The pine archetype's tufts in whorls need
  work at small sizes.
- **Atmosphere and grade:**
  - The demo is darker and moodier, with bright distance haze that turns trunks at 50–100 m into pale silhouettes,
    plus bloom.
  - Our forest air was retuned today (`forest/fog-tuning`) to be thin near stand edges. It is left as it is.
  - Distance haze and a grade are the next step for the overall image.
- **Aliasing:** there is no MSAA or TAA anywhere in the renderer. Bark, leaf edges and grass shimmer in motion past a
  few metres. The detail fades by footprint, but edges cannot.
- **Rocks:** still round blobs in shape.
- **The haze's jitter:** reads as a fine screen-door pattern in still frames (half-resolution march, no TAA). It was
  there before this round.

## Reproducing

- **Tree gallery:** `forest_lab/trees/` has new views `bark`, `barkup` and `barkrow` (every species' trunk, the sun
  grazing them).
  - `?debug=1|2|3` shows the bark's normal, slope or albedo.
  - `node forest_lab/trees/capture.mjs OUT "barkrow:oak:0:30"`.
- **Game:** `standalone.html?forest=1`, then the camera at the temperate site above, 1.7 m over the ground. The bench
  takes `FOREST_DIR='[-0.49349,0.08788,-0.8653]'` with poses `floor-backlit` and `floor-side`.
