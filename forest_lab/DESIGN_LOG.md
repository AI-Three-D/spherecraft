# Forest research and decision log

This is a working record for review, not a claim that the target quality or
performance has been reached. The target is a seamless, procedural planet,
currently about 130 km in radius and potentially 300–500 km, with forests
visible from orbit through to forest-floor views. The user's reference images
set a much higher quality bar than the existing tree streamer. Grass is being
developed separately in `../../spherecraft`; avoid editing that checkout or
making the forest depend on its unmerged changes.

## 2026-11-27: research and first experiment

### Research: what to take from the references

* [Horizon Zero Dawn procedural placement](https://www.guerrilla-games.com/read/gpu-based-procedural-placement-in-horizon-zero-dawn)
  establishes a practical precedent for locally stable, deterministic,
  data-driven placement. Its [vegetation talk](https://ubm-twvideo01.s3.amazonaws.com/o1/vault/gdc2018/presentations/gilbert_sanders_between_tech_and.pdf)
  also illustrates how much visual quality depends on authoring, translucency,
  lighting and LOD; it is not evidence that any one implementation will be fast
  on this engine or hardware.
* [Bruneton and Neyret, Real-time Realistic Rendering and Lighting of Forests](https://hal.science/hal-00650120/document)
  tackles forest-scale lighting and transitions across representations. It
  specifically notes that ignoring canopy thickness causes errors at terrain
  silhouettes. This is relevant to the orbital-to-aircraft transition.
* [The SGGX microflake distribution](https://research.nvidia.com/labs/rtr/publication/heitz2015sggx/)
  offers a filterable model for anisotropic participating media. It is a useful
  candidate for foliage, not a complete forest renderer or evidence that a
  particular step count will suffice.
* [Deep Appearance Prefiltering](https://civc.ucsb.edu/graphics/Papers/TOG2022_DAP/)
  and [Neural Prefiltering for Correlation-Aware Levels of Detail](https://doi.org/10.1145/3592443)
  motivate learned aggregate appearance and visibility for complex geometry.
  Neither establishes that their performance transfers to WebGPU on an M1.
* [Synthetic Silviculture](https://storage.googleapis.com/pirk.io/projects/synthetic_silviculture/index.html)
  motivates growth, competition, species and age variation. Use it as a source
  of ecological behavior, not a requirement to run its full simulation online.

### Decision 1: investigate a shared forest field

**Alternatives:** independently scatter each rendering tier; store every tree on
the planet; use a deterministic field whose fine candidates and coarse summaries
refer to the same ecological world.

**Choice:** investigate the third. Each tree needs stable identity, position,
species, age/size and a crown description. Aggregate coverage, height, species
and optical properties should be derived from that same population, not generated
from unrelated noise. Continental fields still need to describe climate and
patch structure at much larger scales. The lab's present cover is only noise and
its cells are not a planet-wide solution.

**Unresolved:** cube-face seams, exact meter-based placement on a curved surface,
stable tile-boundary ownership and summaries, planet-size independence, resource
budgets, updates when terrain/hydrology changes, and whether summaries can be
obtained cheaply enough without enumerating individual trees at orbital scale.
Shared inputs alone do not guarantee a seamless LOD: filtering, coverage,
occlusion, depth, and representation transitions still need explicit tests.

### Decision 2: test multiple representations instead of committing to one

**Alternatives:** stretch the old hulls and cards to the horizon; render every
tree geometrically; use a canopy medium/heightfield for aggregate distant cover
plus individual trees closer to the viewer; test neural appearance encoding.

**Choice:** prioritize a distant canopy experiment and keep geometry, volumes and
learned prefiltering as competing hypotheses. Compare matched silhouettes,
coverage, lighting, depth, views through gaps, animation, temporal stability,
and GPU time at ground, edge, aircraft and orbit. Distances like 60 m or 500 m
are proposed test cases, not fixed design decisions. A thin heightfield shell
cannot express arbitrary undercuts or branches seen from below; a volume has
different cost and filtering constraints. The initial lab renders analytic
crowns as surfaces and is only a placement/silhouette control, **not** a medium.

The cloud renderer is useful infrastructure to study, but directly putting
forest into its march is not yet justified. Clouds composite after scene geometry
and use cloud-specific depth, reprojection and neural-lighting inputs. A canopy
must intersect terrain and other geometry correctly, cast ground shadows, and
participate in water reflections and aerial perspective. Its teacher, optical
properties and temporal motion differ from clouds. Reusing cloud weights would
be unsupported. Crossfading densities is not automatically a pop-free transition:
the integrated transmittance, visibility, lighting and depth must agree.

### Decision 3: establish a repeatable visual laboratory

**Alternatives:** modify the production streamer immediately; implement an
integrated forest pass before understanding its representation; use a small,
isolated WebGPU representation lab with fixed views, then validate promising
approaches on the real planet.

**Choice:** isolate the earliest experiment in `forest_lab/`. The current
synthetic terrain is deliberate: it makes the field and silhouettes easy to
change without affecting production or Claude's grass. It does **not** validate
planet curvature, real terrain/climate, orbit, depth integration, real tree
assets, shadows from the production renderer, performance, or visual quality.
The lab must graduate to real terrain before those claims can be made.

First capture: [surface aerial](results/2026-11-27/01-surface-aerial.png). The forest distribution
has clearings, but the egg-shaped crowns resemble lollipops, the forest floor
has holes from exhausting the march, and there is no meaningful branch detail,
sunlight transmission or rich understory. This fails the references decisively.
The [second iteration](results/2026-11-27/02-conifer-aerial.png) tests tapered,
irregular conifer crowns and a coarse direct-light visibility probe. It gives
some forest shape and ground shadow, but the regularly stacked tiers look like
toy Christmas trees, broadleaf crowns are still smooth, and shadows are hard.
These are deliberately brute-force controls, not a shipping architecture.

The third iteration compares the same candidate field with a crude volumetric
extinction march. [Aerial](results/2026-11-27/03-density-aerial.png) and
[ground](results/2026-11-27/03-density-ground.png) show that the smooth envelope
becomes blurry, uniform foliage; it has no branch-scale structure, self-shadowing
or realistic material. The distance march still exhausts its budget and leaves
sky-colored gaps near the horizon. Accumulated volume lacks proper aerial
perspective. This fails the visual gate; it is not evidence against a more
faithful volume or proof that volumetric foliage is sufficient. Keep both
controls available for comparison, and replace the density representation in
the next experiment rather than polishing these tree shapes into production.

[Lab timestamps](results/2026-11-27/lab-timings.json), at 1280×760 on an Apple
Metal 3 adapter, report medians of ~231 ms for opaque aerial and ~257 ms for
volume aerial (seven samples each). The shader re-evaluates nine candidate trees
at almost every march step, plus visibility and normal probes, so these values
are **not** estimates for a baked canopy field. The difference between controls
is also affected by ray termination and shading. They show that this brute-force
experiment is unsuitable for runtime; no optimization claim is made.

### Production baseline and measurement limits

Production `features.streamedAssets` and all tree tiers are disabled by default.
The existing `patchTier` in `runtimeConfigs.js` is explicitly deferred. The
review query `?propReview=all` opts in to the existing path before the quadtree
is created; normal game defaults are unchanged. Run `tools/perf/forest/review.mjs`
with `off` and `all` to capture matching fixed game views and fenced frames.
These are whole-frame spans, not isolated forest render pass costs. On the first
run, the `all` forest-floor median was ~32.5 ms, aerial ~7.2 ms, and 30 km
altitude ~6.0 ms at 1280×760. With `off`, medians were ~5.1, ~6.5 and ~4.9 ms
respectively. These are separate runs on an Apple Metal 3 adapter; enabling
assets also changes terrain residency and related work, so subtraction is not
an isolated forest pass measurement. The [old forest-floor screenshot](results/2026-11-27/legacy-forest-floor.png)
shows sparse, bright trees without the reference's structure or lighting.
Tile work, scene differences and measurement noise must be considered before
attributing a delta to any particular pass. Exact adapter details, errors,
residency and timings are in [all](results/2026-11-27/legacy-all.json) and
[off](results/2026-11-27/legacy-off.json).

### Acceptance gates and next experiments

1. Inspect the updated control images. Improve or replace the representation;
   test an actual optical-density canopy against a much more detailed teacher.
2. Establish deterministic fine-tree candidates and filtered coarse summaries,
   including repeatability across tile boundaries and cube faces. Large forests
   need varied, connected regions, forest edges, gaps, water avoidance and treeline.
3. Compare a detailed near geometry control, medium/voxel candidate and distant
   canopy from matched poses. Test slow camera movement, transition boundaries,
   ridgelines, backlighting and dense ground views.
4. A neural experiment needs its own procedural high-quality teacher and a
   measurable residual or compressed appearance target. Compare it against a
   cheap analytic or tabulated baseline, on held-out seeds, view/light angles
   and species. Preserve transmittance, color, depth and temporal stability.
5. Integrate the best candidate with the real planet, weather, shadows and
   hydrology. Measure whole-frame and attributable pass costs with timestamps;
   test 130 km and 500 km radii. Performance budgets are targets, not guarantees.

### Verification

Chrome WebGPU compiled and rendered both controls in all three fixed views;
the capture harness checks GPU errors. The game baseline initialized the legacy
streamer successfully and both game runs reported settled terrain and no captured
GPU errors. `npm test` hit unrelated 5-second terrain/river test timeouts under
parallel load. The two timed-out files passed separately; the full suite passed
with `npx vitest run --testTimeout 20000` (131 files, 752 tests).

## 2026-11-28: near-geometry control and first game integration

The user's [Grassworks forest demo](https://grassworks.techredux.co/forest-demo), viewed at High, is a minimum
ground-level reference. Dense foliage above, varied trunk sizes, deep shaded space,
fine understory, and sunlight through haze contribute together. The demo is a
reference for visual evaluation, not a source of copied assets or performance claims.

**Near-geometry control.** Alternatives were more analytic smooth crowns, legacy
tree assets, and procedural opaque geometry. The first two already failed the
visual comparison. The separate `geometry/` lab tests a handmade procedural
conifer, branch-level polygons, fern-like shapes and a shadow map. Its initial
silhouettes were extremely sparse. A second iteration adds more individual
foliage polygons, ground variation and MSAA. [Ground](results/2026-11-28/geometry-ground.png),
[edge](results/2026-11-28/geometry-edge.png), and [aerial](results/2026-11-28/geometry-aerial.png)
are still far below the reference: crowns repeat, branches read as flat strips,
the ground is synthetic, and there is no atmosphere or realistic forest ecology.
The lab is not yet a high-quality teacher. [Timing samples](results/2026-11-28/geometry-report.json)
are exploratory, not a target or a production measurement.

**First in-game near pass.** The branch now includes main's shared ecology and
grass foundation. `?forest=1` explicitly enables a first forest in the game;
normal defaults remain off until the missing representations and interaction
are implemented. Candidate positions and random values use the shared lattice;
the pass reads habitat suitability, skips unknown data and sea, reconstructs
the visible ground, and writes camera-relative positions. Trees use opaque
procedural conifer geometry and the shared wind's direction and gusts. Candidates
are regenerated into an indirect draw each frame. This is a simple test path,
not yet the final streamer or an optimized design.

The [first game capture](results/2026-11-28/game-near-first.png) verifies that
trees and new grass can appear together on the planet. It also shows serious
limitations: a single repeated tree archetype, hard low-detail foliage and bark,
no cast tree shadows, no forest-floor exclusion, no realized ecology producer,
abrupt distance cutoff, and no canopy or orbit representation. The producer and
the obstacle table are intentionally not filled with guesses unrelated to the
actual population. Cross-face competition, forest edges, temporal transitions and
the requested visual quality remain to be built. The forest candidate lattice
uses a local cell-area approximation; it has not yet passed the cross-face and
planet-scale density/identity acceptance tests described above. A subsequent
revision computes the density factor at each candidate instead of using the
moving camera anchor; this removes one source of camera-dependent placement,
but does not replace the missing seam and LOD tests.

The first smoke run ([report](results/2026-11-28/game-near-first.json)) loaded
the game and ecology, settled the selected forest pose, emitted 398 visible
trees and captured no GPU errors. GPU load can be shared with other development,
so no performance conclusion is drawn. `tools/perf/forest/smoke.mjs` repeats the
visual and validation check without recording benchmark timings.

**Following iteration: stands and stability.** A hard-coded species mixture
would put conifers into the foundation's tropical stands and ignore clearings.
Instead, the pass translates the ecology registry's `standHint` and species
shares into three provisional meshes: spruce-like, pine-like and broadleaf.
Unknown species and empty stands produce no trees; birch, oak, beech and the
tropical species currently share the broadleaf proxy, including palms. That is
explicitly a placeholder, not a botanical model. A world-seeded, planet-fixed
large stand mask and a finer patch mask vary density independently of the
camera. The cell-area approximation is evaluated at the candidate cell, avoiding
the camera-anchored probability used in the first implementation.

The [next capture](results/2026-11-28/game-stand-proxy.png) is a tropical site;
its broadleaf trees remain visibly repetitive, undershaded and lack detailed
bark. [The smoke report](results/2026-11-28/game-stand-proxy.json) records a
one-metre camera move: 246 common candidate IDs with less than 0.05 mm horizontal
root movement in that one settled view. This does not validate tile subdivision,
cross-face competition, cache eviction, or the 500 km planet. No GPU timings
were collected, because other GPU work may be running.

**Shared tree field, near-to-mid control, and cast light.** The independent
scatter was factored into `forestCandidate`/`forestAccept` so later canopy and
obstacle work can refer to the same world-seeded candidates, instead of inventing
a second unrelated forest. It is still a stochastic candidate field, not an
already-filtered canopy representation. Near and mid use the same candidate IDs
and a deterministic choice across a 90–150 m overlap. Mid uses a sparser mesh
with enlarged leaves. This is a useful test of density and identity; the choice
can still pop and is not the optical-density blend described in the research.
The local GroundFrame limits the current reach on some parts of a cube face.

For the next ground control, the alternatives were neutral lighting, broad
analytic canopy attenuation, and shadows from the trees actually drawn. Broad
attenuation from suitability would imply trees where none have been realized,
and would conflict with the shared ecology contract. This iteration therefore
renders the candidate trees into a camera-relative, directional depth map before
terrain and grass. Terrain samples it per pixel and grass per patch; both use
actual scattered trees, including offscreen candidates that can cast into the
view. The tree and grass passes update a single wind field once per frame. The
shadow-map size, extent, depth range and bias are configurable. This is a simple
near-field control, not the final shadow architecture: it draws a lot of tree
geometry twice, is view-centred and can shimmer, has finite coverage, and does
not supply diffuse sky occlusion. Grass samples at patch resolution. The shared
foundation expects future broad canopy light and near shadow detail not to apply
the same average extinction twice; this experimental direct multiplication
must be revised when a real canopy producer exists.

[Ground capture](results/2026-11-28/game-near-shadow-ground.png) and
[80 m aerial capture](results/2026-11-28/game-near-shadow-aerial.png) show real
cast shade and denser trees, but also the large remaining quality gap: repetitive
thin trunks, artificial crowns and nearly uniform spacing, no understory or
forest-floor variation, and an obvious boundary at the limit of the near
representation. They are **not** comparable to the Grassworks demo or the
user's low-aerial reference yet. Broadleaf proxies at this tropical test site
are particularly provisional. The [smoke report](results/2026-11-28/game-near-shadow-unsettled.json)
shows no captured WebGPU errors and stable roots in a one-metre move, but the
run failed its own settled-terrain gate with 133 pending generations, so it is
not a passing visual acceptance or GPU performance test. Other development was
using the GPU; no timing conclusion is drawn.

Next acceptance work is to construct and validate a filtered, realized canopy
from the same population across tile boundaries, then draw it beyond the near
range through aircraft and orbit views. The forest also needs different ages,
species-specific crowns, understory, soft diffuse shade and integration with
obstacles. Fixed-camera, moving, altitude and seam comparisons must precede any
claim of meeting the supplied references.

**Verification of this iteration.** The focused forest, ecology, grass and
terrain shader tests passed (65 tests), including the new shadow-enabled WGSL
variants; `npm run typecheck` passed. A parallel full run passed 777 of 780
tests and timed out on three unrelated water and terrain-generation tests.
All three files then passed when rerun with one worker and a 60-second timeout
(31 tests). The WebGPU capture above did not pass its terrain-settled gate;
it is recorded rather than silently treated as a successful smoke run.

## 2026-11-29: review, and the forest rebuilt at every distance (Claude)

### Review of the first pass (measured)

The 11-28 near pass drew every candidate within 350 m in all directions (no frustum culling), as non-indexed
40-byte vertices, twice (camera and shadow), with no LOD beyond a 12k-vertex "mid" mesh. At the floor pose that was
~2,870 trees and ~40 M vertices a pass. Fenced A/B frames on this machine: **18.8 ms** of forest (whole frame 23.3 ms
against 4.5 ms off), 9.7 ms of it the shadow pass. Nothing was drawn past 350 m: at 600 m altitude there was no forest.
The brute-force canopy lab (231–257 ms) never baked a canopy. Ferns were ground cover, which is not this lane; they are
removed. Grass and ground cover stay with the ground-layer branch; this branch adds no ground cover.

### Architecture: one ecological field, four representations

Following the user's direction and current practice (Epic's Nanite Foliage: opaque geometry near, voxels far; Bruneton
& Neyret 2012: precomputed views near, a view/light-dependent terrain shader far):

| Distance | Representation | Files |
| --- | --- | --- |
| 0 – ~150 m | Opaque procedural trees, 3 mesh LODs by projected size | `trees/` (generator, species), `forestDraw.wgsl.js` |
| ~150 m – 1.4 km | Octahedral impostors (8×8 hemi-octahedral views, depth, normal, AO), baked on the GPU at start | `ForestImpostors.js`, `forestDraw.wgsl.js` |
| ~0.3 km – orbit | Realized canopy on the terrain: slant-dependent gap fraction, crown mottling that filters with footprint, hotspot, no canopy on cliffs | `forestCanopy.wgsl.js`, ecology writer producer |
| planned 0.5 – 4 km | Canopy voxel medium (terrain-following clipmap, baked light, raymarched like the clouds) | not built yet |

All of them read one camera-independent field (`core/world/forest/forestField.wgsl.js`): `forestCanopy` gives a
stand's cover and top at a place; `forestTreeAt` (in `forestPlace.wgsl.js`) decides species, size class and acceptance
of a lattice candidate at the Boolean-model density that realizes that cover with the archetype's crowns
(λ = −ln(1 − cover) / crown area). The ecology writer makes the realized field from `forestCanopy`
(`EcologyField.setRealizedProducer`), so the far canopy, the light under it and the drawn trees agree.

Per frame on the GPU: place (nested lattice bands: all trees to 400 m, one in four cells to 800 m, one in sixteen to
1.4 km; a tree drawn far is always one drawn near) → frustum and Hi-Z culling → LOD → bucket counts → prefix → scatter →
indirect draws (16 archetypes × 7 buckets). Shadows: two cascades in one atlas, snapped; near (±40 m, 2048²) every
frame, far (±240 m, 1024²) every 4th frame with its matrix moved by the camera's travel in between.

### Shared plumbing for the ground layer (merge contracts)

- `nearShadowAt(rel)` (ecology contract) is now the forest's real cascaded shadow (`forestShadow.wgsl.js`); terrain and
  grass already include it. It replaces the ground branch's dapple pattern where it applies (README's contract).
- Hi-Z of the last frame: `forest.hiz.resources` + `buildHiZWGSL` → `hizOccluded(centre, radius)` for ground cover and
  props (`ForestHiZ.js`). Built after the opaque scene (`TerrainModule.renderTransparent` → `afterOpaque`).
- Trunks in the obstacle table (`ForestObstacles.js`, priority TREES, kind TRUNK), from the same `forestTreeAt`.
  Verified in game: 14.6k trunk discs over 65 cells.
- **Bug fix in the foundation** (`obstacles.wgsl.js` `before`): empty staging slots (all ones) read as priority 15 and
  sorted before any writer below 15, so tree (10) and deadfall (5) records were dropped. They now sort last. The
  ground branch has the same comparator and will need this when it adds writers.
- Realized canopy: `EcologyField.setRealizedProducer(code)`; the writer takes `realized` WGSL in place of the mock.

Files the ground branch also changed (expect small merge conflicts): `ecologyWriter.wgsl.js`, `EcologyField.js`,
`obstacles.wgsl.js`, `terrainPass.wgsl.js`, `QuadtreeTerrainRenderer.js`, `TerrainModule.js`. The 11-28 edits to
`GrassPass.js`/`grassWgsl.js` (binding the forest shadow) remain; the wind coupling between forest and grass is removed
(each updates its own `WindField`).

### Measurements (fenced frames, forest on − off, median of 3 alternations, 1280×760, Apple M-series)

| Pose | Forest (ms) | Frame on/off (ms) | Trees | Mesh tris | Impostors | Shadow tris |
| --- | --- | --- | --- | --- | --- | --- |
| floor, toward sun | 3.15 | 7.92 / 4.76 | 1,897 | 200 k | 1,833 | 242 k |
| floor, side | 2.87 | 7.83 / 4.96 | 2,794 | 162 k | 1,836 | 617 k |
| low aerial (70 m) | 2.04 | 6.63 / 4.59 | 2,248 | 110 k | 1,489 | 458 k |
| aircraft (600 m) | 2.44 | 5.82 / 3.39 | 548 | 0 | 548 | 0 |
| high (4 km), orbit | ~0.45 | | | | | |

Per-pass timestamps overlap on tile-based GPUs; the on−off difference is the number to trust (±~1 ms noise while other
GPU work runs). `node tools/perf/forest/bench.mjs OUT [poses]` reproduces it (FOREST_REVIEW_URL, FOREST_SHOT_OFF=1 for
off screenshots, FOREST_ECO_DEBUG=2 for realized cover).

### Not done / next

- **The canopy voxel medium** for 0.5–4 km (the "forest as a medium" step): impostors thin there and the terrain canopy
  carries the look, which reads as blotches from aircraft altitude. This is the next big piece.
- Tree looks, brightness and crowns are placeholders by decision (plumbing first). Leaves read pale; crowns are sparse.
- The test site is open woodland (realized cover mostly low): judge density at a forest site (the ground branch's tour).
- Dithered mesh→impostor transition; two-phase Hi-Z (now one frame late on disocclusion); impostor wind; the
  ecology/terrain canopy uses a hashed stand tint, not the species mix.
- `forest_lab/trees/` is the tree gallery (`node forest_lab/trees/capture.mjs OUT "view:species:lod:sun,..."`).

Screenshots and the bench report of this entry: [results/2026-11-29](results/2026-11-29/) (`before-floor-backlit.png` is the 11-28 pass at the same pose).

## 2026-11-29 (later): dense stands, and the forest as one mesh past its trees

User review of the first rebuild: sparse sticks, trees appearing as the camera nears (the band thinning), and a flat
baked canopy that only works from far orbit. The bar is Grassworks' density and immersion at every distance; frame
rate may drop to 10–20 fps for now. Changes:

- **Stands, not savanna** (`forestField.wgsl.js forestCanopy`): suitability decides how much land is forest, as
  planet-fixed patches (700 m and 190 m octaves) with soft edges; inside a stand the cover is the stand's own
  (closed canopy) with small gaps. Placement density realizes it (Boolean model), so stands close.
- **No thinning**: every tree to `reach` (480 m) at full density; meshes to ~260 m, impostors beyond; from `fadeStart`
  (300 m) trees dither out exactly where the canopy mesh dithers in (complementary dither on the same pixel pattern).
- **The canopy mesh** (`ForestCanopyLayer.js`): a terrain-following clipmap of canopy heights, 5 levels of 1024² texels
  (1, 2, 4, 8, 16 m), drawn as a displaced grid in 32×32-quad blocks (CPU-culled), each level where its texel is
  0.6–1+ px. Levels 0–2 splat every tree's crown (species profile, highest wins) from the same `forestTreeAt`; 3–4 take
  the realized field. Heightfield normals, self-shadow by a short march toward the sun, occlusion from neighbouring
  crowns, trunks in shade on a stand's side walls, the terrain's air; edges cut at the crowns' outline. It writes
  depth (occludes ground, ground cover, trees behind: Hi-Z). Past ~8 km the terrain's baked canopy takes over.
  A level is rebuilt when the camera has gone a quarter of its half span, or as the ecology fills in (≤2 a frame).
- **Denser crowns** (more attraction points, larger and more leaf clusters, inner foliage): LOD0 30–73 k triangles.
- **Forest interior**: sky under a closed canopy ~10 % of the open sky's; darker tropical bark; stronger forest haze.

Measured at the user's own positions (fenced frames, forest on/off):

| Pose | Frame on / off (ms) | Forest | Trees | Mesh tris | Impostors | Canopy tris |
| --- | --- | --- | --- | --- | --- | --- |
| inside a stand (floor) | 19.6 / 3.8 | 15.8 | 2,317 | 3.69 M | 1,731 | 0.96 M |
| low aerial over the river | 13.1 / 4.0 | 9.1 | 2,224 | 0.94 M | 1,923 | 1.29 M |
| aerial (~300 m) | 8.4 / 3.9 | 4.5 | 1,186 | — | 1,185 | 1.26 M |
| hills (~1 km) | 7.1 / 6.2 | ~1 | 0 | — | — | 1.11 M |
| 4 km | 7.5 / 5.6 | 1.9 | 0 | — | — | 0.56 M |

Known now: the dither between impostors and canopy reads as a stipple without TAA; shadows flicker; stand edges of
the canopy mesh are walls (trunk-shaded); some coarse habitat texels put canopy on rock the terrain draws as rock; the
mesh trees at the floor are the main cost (3.7 M triangles: occlusion and cluster culling next). Screenshots:
[results/2026-11-29b](results/2026-11-29b/).

## 2026-11-29 (evening): LOD levels and their hand-overs

User review: sections of forest missing until very near; the forest-as-one-mesh gone too soon; no baked canopy to take
over when it went; rectangular patterns. Causes found and fixed:

- **Missing sections (rectangles)**: the canopy mesh's CPU block culling compared horizontal distances with level
  spans that are 3D distances. From a camera hundreds of metres up, the finest level's span ended (3D) inside its
  square while the next level's blocks over that square were culled: neither drew. The cull now bounds the block's 3D
  distance with the camera's height over the lowest and highest ground. Ecology status and suitability were checked
  in the field's debug views and were fine there.
- **Levels switch without seams**: a level now draws wherever the finer one has no data (outside its square, or past
  its reach), so a level that has not re-centred yet is covered by the coarser one; the two cross over in a 48-texel
  band with a complementary dither. Crown shade (neighbour occlusion) is in metres, so levels shade alike.
- **Further**: 8 levels (1 m … 128 m texels), the mesh to ~48 km; the baked canopy from 38–48 km.
- **Mesh buried from high up**: the mesh kept the ground height of its build while the terrain draws coarser meshes
  from altitude; its vertices now take the ground the terrain draws this frame (`groundDrawnAt`), with a forest-side
  fallback through every tile depth (the shared lookups stop 3–7 levels above the deepest, and far terrain from
  orbit is drawn from coarser tiles; with no ground found the build left no canopy).
- **Coarse levels**: per-texel random canopy made salt and pepper at 32–128 m texels. They now use one patch field
  (`forestPatchRank`, octaves of 420/150/45 m, finer octaves dropped by footprint) shared with the terrain's baked
  canopy, which is lit as the mesh lights its canopy and in its colours.
- **Stable trees**: tree decisions read the ecology field at one fixed depth (four above the deepest, ~32 m texels),
  and pick their stand at their own place with the ecology writer's noise, so tile refinement no longer moves stands.
- **Mesh LODs**: trees within 12 % of a LOD threshold are in both buckets; the two draws split pixels by dither.
- Sun self-shadow of the canopy is baked in its build (rebuilt when the sun turns 1.5°), not marched per vertex.

Measured (fenced frames, forest on − off; the machine was shared with other GPU work, ±1–2 ms):

| Pose | Forest (ms) | Frame on/off | Mesh tris | Impostors | Canopy tris |
| --- | --- | --- | --- | --- | --- |
| forest floor | 24.2 | 28.1 / 3.9 | 4.35 M | 1,808 | 1.44 M |
| 120 m over the shore | 22.8 | 27.0 / 4.2 | 1.29 M | 7,489 | 1.87 M |
| 450 m | 4.4 | 8.9 / 4.5 | — | 446 | 1.82 M |
| 3 km | 1.7 | 7.7 / 6.1 | — | — | 1.21 M |
| 25 km | 1.3 | 7.8 / 6.5 | — | — | 0.88 M |

Open: coarse levels are smooth patches without crown relief; the baked canopy reads as dark smudges; dither stipple
(no TAA); shadows flicker; tree and canopy brightness still differ slightly; 120 m–floor is heavy (impostors in both
LOD bands, 4 M mesh triangles at the floor). `tools/perf/forest/diag.mjs` toggles parts at a pose and reads levels
back; `FOREST_SHOTS_ONLY=1` makes the bench a screenshot series. Results: [results/2026-11-29c](results/2026-11-29c/).

## 2026-11-29 (late): matching the representations, and cost

- **Trees against canopy, measured**: `FOREST_COMPARE=1` in the bench screenshots one pose with the forest off, trees
  alone (no fade) and the canopy mesh alone, and compares mean colours where both show forest. Findings and fixes:
  - trees alone did not close the canopy (crowns fill about 60 % of their disc seen from above): `density` 1 → 1.6;
  - the canopy mesh was greener (sRGB G 110 against 100) and its crowns too large: a tint for what shows among real
    crowns (`CANOPY_TINT`), crowns splatted at 0.85 of their leaf-area radius; now within about 5 %;
  - isolated crowns stood on walls down to the ground ("lollipops"): fine levels cut fragments under 55 % of the
    crowns about them (a trunk is under a pixel past 300 m);
  - the forest's shadow map stayed on the ground when the forest was off: cleared on disable.
- **Crown texture** on the canopy mesh: crowns (~7 m) and leaf clumps (~2 m) as relief in the light, from value noise
  with its analytic gradient, octaves dropped by pixel footprint; the baked canopy is mottled by the same octaves.
- **Cost** (forest, ms; others' GPU jobs ran meanwhile, ±2 ms):
  - impostors write no fragment depth for the camera (early depth test; shadows keep exact depth), reject empty
    billboard pixels with one sample of the nearest view, and take one shadow tap: 11.6 → ~3–5 ms at 120 m;
  - crown relief by analytic gradient: canopy at 450 m ~3 ms cheaper;
  - the drawn ground under the canopy's vertices cached per level (`Canopy ground now`, two levels a frame and any
    rebuilt level at once) instead of a tile-table search per vertex per frame;
  - drawing the forest before the terrain made no difference (left as `forestFirst`, off).
  - Totals now: 450 m ~6.5, 120 m ~18–20, forest floor ~16–21 (frames 10.6, ~24, ~25 ms).
- `FOREST_PARTS=1` in the bench measures each part (impostors, meshes, canopy, air, shadows) by leaving it out.

Results: [results/2026-11-29d](results/2026-11-29d/).

## 2026-11-29 (night): the open items

- **No more stipple**: every transition is now per tree, not per pixel. A tree between two mesh LODs takes one of
  them by its own hashed rank (so the LOD change is spread across the band, each tree switching once); a tree fading
  into the canopy mesh goes when the fade passes its 4-bit rank, and the canopy mesh keeps that same rank with the
  crown it splatted (`Canopy sun` texture, g), showing the crown exactly when its tree has gone. Impostors and meshes
  no longer dither.
- **Shadow stability**: the far cascade casts impostors only (no mesh/impostor switch as trees cross a LOD).
- **Light through crowns**: foliage leaves holes in the shadow maps (cells ~15 cm on the light's snapped texels,
  stable while moving), so sun flecks reach the floor; impostor shadows cut thinner parts.
- **Interior light**: the forest's cascaded shadows now *replace* the ecology field's broad canopy transmission where
  the cascades hold every tree (`nearShadowCoverage`), instead of multiplying with it (it was darkened twice); sky
  under a closed canopy 20 %; forest air shafts from the far cascade with 4-tap filtering (beams, not hairs), more of
  the haze's light in the shafts than flat.
- **Brightness**: canopy tint re-measured against trees with `FOREST_COMPARE` after the density change (within 3 %).
- **Canopy mesh**: coarse levels draw every fourth texel (half the triangles); soft patch edges; a texel outside the
  forest still carries a colour (black wall faces gone); vertices with no ground found take a neighbour's.
- **Baked canopy**: sharper patch edges.

Measured (fenced, forest on − off; others' jobs ran meanwhile):

| Pose | Forest (ms) | Frame on/off | Mesh tris | Impostors | Canopy tris |
| --- | --- | --- | --- | --- | --- |
| forest floor | 13.6 | 17.5 / 3.9 | 5.47 M | 789 | 0.92 M |
| 50 m | 15.0 | 19.2 / 4.2 | 3.52 M | 5,989 | 1.34 M |
| 120 m | 13.1 | 17.2 / 4.2 | 1.55 M | 7,138 | 1.33 M |
| 250 m | 8.7 | 12.5 / 3.8 | 37 k | 5,505 | 1.31 M |
| 450 m | 4.4 | 8.7 / 4.3 | — | 25 | 1.27 M |
| 1.5–3 km | 0.8–2.1 | ~7 | — | — | 0.6–1.0 M |
| 25–42 km | 1.7–2.4 | ~6 | — | — | 0.2–0.3 M |

Still open: the floor's terrain material under the trees is the grass branch's (dark, grassy); god rays read in the
forest but the floor brightness is still below the Grassworks look; the 120 m–floor band is the heaviest.
Results: [results/2026-11-29e](results/2026-11-29e/).

## 2026-11-29 (last push of the day)

- **Organic stand outlines at every altitude**: coarse canopy levels (16–128 m texels) cut their outline per pixel
  from the shared patch field (`forestPatchRank` at the pixel's footprint) against the level's bilinear cover (kept in
  the `Canopy sun` texture's b channel), instead of stepping texel by texel.
- **No speckle from altitude**: coarse levels vary height, colour and occlusion with noise a few texels across
  (a per-texel hash was pixel noise at 64 m texels).
- **No halo around forests from altitude**: from ~1 km the terrain applies the canopy's broad shade only inside the
  patches the mesh and baked canopy draw; the field's area-average cover had darkened the open gaps between them,
  which made the 25–42 km views read as smudges.
- **Floor**: foliage passes more light in the shadow maps (more sun flecks); palm bark rings faint and uneven.

Forest cost (ms, forest on − off, others' jobs running): floor 13.5, 120 m 14.1, 450 m 5.6, 1.5 km 2.7, 25 km 1.8.
Results: [results/2026-11-29f](results/2026-11-29f/).

**Fix (user report, 19:05): dark boxes on near trees.** With per-tree hand-over ranks, canopy texels without a crown
of their own (the mesh's slope from a crown down to the gap beside it) had rank 1, "always shown", so near trees had
the canopy's slopes drawn about them, shaded as stand walls. Such texels now take the rank of the highest crown within
three texels (they go with that tree), and the canopy mesh draws nothing nearer than where trees begin to hand over
(`fadeStart`). Before/after: `user-meadow-boxes-before.png`, `user-meadow-fixed.png`; ground views across the
300–480 m band: `ground-views.png`.

## 2026-11-29 (evening, user review): density varies, and clearings

User: dense and impressive, but almost too dense at times; the density seen was about the top, the lower end should be
half of it, varying with noise of varying frequency; occasional clearings.

- **Stocking** (`buildForestStockingWGSL`, core/world/forest/forestField.wgsl.js): a stand carries 0.5–1 of its full
  number of trees (evenly spread, mean 0.75), from noise whose dominant scale drifts between ~400 m and ~110 m under a
  1.8 km swell. Applied in `forestCanopy` as cover' = 1 − (1 − cover)^stocking, which is exactly λ · stocking in the
  Boolean-model placement, so trees, trunks in the obstacle table, the realized ecology field, canopy mesh and baked
  canopy all follow.
- **Clearings**: ~1.5 % of the forest, 60–250 m across, more in some regions (tuned on a CPU mirror of the noise:
  scratch `density.mjs`; 3 % looked frequent from altitude).
- **Extent and density apart** for the coarse representations: canopy mesh levels ≥ 3, the terrain's baked canopy and
  the terrain's patch-local shade undo the stocking (`fpExtent`/`forestExtent`) to decide where forest is; thinner
  stocking only lightens the canopy there. The fine levels splat the actual (thinner) trees.

Cost unchanged within noise (floor 12.9, 120 m 11.7, 450 m 6.1, 1.5 km 2.4 ms). Results: [results/2026-11-29g](results/2026-11-29g/).

## 2026-11-29 (pre-merge polish)

- **Canopy levels geomorph** instead of a dithered hand-over: in a level's hand-over band (last 48 texels of its
  square, last 12 % of its reach) its vertices move onto the coarser level's surface (bilinear heights), and colour,
  sun visibility and normals blend to the coarser level's, so at the cut the two are one surface. No stipple remains
  between canopy levels (the only dither left is the canopy → baked canopy hand-over at 38–48 km).
- **Statistical levels as bright as crown levels**: their occlusion now matches crown tops (0.86–1); a darker band
  showed where per-tree levels hand over (~5 km).
- **Mesh LODs** switch over a ±25 % band of projected size (was ±12 %): each tree still switches once, spread wider.
- Lint clean for the forest's files (Node scripts declare `process`; unused code removed).

Cost (forest, ms): floor 13.1, 120 m 12.2, 450 m 5.5, 1.5 km 2.9, 25 km 1.8. Results: [results/2026-11-29h](results/2026-11-29h/).

### For the merge

- Forest-only: `core/renderer/forest/`, `core/world/forest/`, `forest_lab/`, `tools/perf/forest/`.
- Shared files touched: `core/EngineConfig.js` (forest config), `core/renderer/terrain/{QuadtreeTerrainRenderer,TerrainModule}.js`,
  `contracts.d.ts` (`afterOpaque`), `draw/TerrainPass.js` + `terrainPass.wgsl.js` (forest shadows, baked canopy,
  patch-local canopy shade), `core/world/ecology/{EcologyField.js, ecologyField.wgsl.js, ecologyWriter.wgsl.js,
  obstacles.wgsl.js}` (realized producer, `nearShadowCoverage`, obstacle sort fix), `wizard_game/{runtimeConfigs.js,
  standalone.html}` (`?forest=1`), and from Codex's first pass `core/renderer/grass/{GrassPass.js, grassWgsl.js}`
  (grass samples the forest's shadows through `nearShadowAt`).
- The ground-cover branch changed `terrainPass.wgsl.js`, `ecologyField.wgsl.js`, `ecologyWriter.wgsl.js`,
  `EcologyField.js`, `QuadtreeTerrainRenderer.js` and the grass files too: expect conflicts there. It needs the
  obstacle sort fix for its own writers.
- The working tree also shows 26 deleted screenshots at the repository root (caldera-, coast-, valley-, rolling-hills-
  PNGs) that are not the forest's work: leave them out of the forest's commit unless intended.

## 2026-11-30: the forest's air, tuned (branch forest/fog-tuning)

User: the fog is plain distance fog and far too thick; it should already clear near a forest's edge, where one starts
to see out, and thicken gradually deeper in. Method kept (a ray march of uniform haze per pixel); where it applies
and its colour changed:

- **Where**: the placement counts trees about the camera in 8 directions and 3 rings (0–40, 40–100, 100–200 m;
  counters past the draw buckets, `FOREST_ENCLOSURE_BASE`), while the camera stands among them (not over the canopy).
  A direction is enclosed when trees stand close in it and go on deep into it; the camera is among trees when they
  stand close all about it. Haze density = deep-stand extinction × among × this direction's enclosure (sectors
  interpolated by the view's azimuth). The old count (trees within 45 m / 22) saturated anywhere near any forest.
  Result: none outside the forest, thin looking out past an edge, thick looking into a deep stand.
- **Start and height**: the haze starts 4 m out (near trunks crisp) and thins from 10 to 28 m over the camera (the
  crowns' air is clearer than the trunks'; looking up shows the canopy).
- **Colour and amount**: extinction 0.016 → 0.0085 /m deep in a stand; sky light under the canopy tinted green
  (0.78, 0.96, 0.74) at 0.12 of the ambient (was 0.18, untinted); shafts 1.5 → 1.25, forward scattering 0.72.
- Shafts sample the far cascade once per step (hardware-filtered; the march's jitter spreads it): same cost, crisper.
- The bench's stand finder uses the enclosure's first ring; new poses `deep-floor`, `deep-floor-side`.

Cost unchanged (forest 12–13 ms on the floor, its air ~4–6 ms by pass timestamps).
