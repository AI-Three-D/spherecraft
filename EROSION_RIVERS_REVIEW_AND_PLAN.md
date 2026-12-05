# Erosion and rivers: review of the neural terrain lab, measurements, and plan

> **Update 2026-11-27:** Phase 2 (the planet top solve) has a first implementation and results in
> [PLANET_TOP_SOLVE.md](PLANET_TOP_SOLVE.md). Read it before continuing with the local lab.

2026-11-26. Machine: M1 Pro (10 cores, 32 GB), Chrome WebGPU (Metal) for sampling, Node 20 for everything else.
Reviewed: `neural_terrain_lab/` and `tools/neural-terrain/` (Codex, uncommitted). Nothing in the game was changed.
Images: [docs/erosion_review/](docs/erosion_review/). Experiment scripts: [docs/erosion_review/scripts/](docs/erosion_review/scripts/).

## 1. Summary

- **Goal (owner).** Terrain that reads as carved by water, and rivers that sit in the land they carved. That means
  varied riverbeds, gorges and narrow canyons where the land suits them, and rounded V valleys elsewhere. All of it
  must be tunable for a rich variety of rivers. The same result should place the rivers, or guide the river solver.
  A neural network is welcome where it earns its place, as it did for cloud lighting.
- **Verdict on the lab.** The failure is mostly the teacher, not the network. The erosion teacher blurs the land
  instead of carving it. Its answer changes with the size of the test window as much as the student's error, and it is
  not numerically converged. The student, a per-point MLP, copies that target, adds grid noise, and does not beat
  doing nothing on rivers or lakes. The cached-detail page compresses stored heights and stops trying to generate
  anything.
- **The idea is not dead.** A textbook landscape model (about 40 lines) on the same terrain and grid carves ravines
  and valley rivers and keeps the massifs and larger lakes. A whole-planet drainage solve is cheap. A compressed
  river network for a 500 km planet fits in about 1–5 MB.
- **Proposed approach (section 6).**
  - Aim for *plausible*, not *faithful*: land that looks eroded, with water flowing consistently through it. Do not
    try to reproduce what a big simulation would give at an exact place.
  - **A cascade of refinements:**
    - A coarse top solve (~1 km, the whole planet) decides watersheds, lake chains, big rivers, flow and the water
      balance.
    - Regional and local levels refine it down to a few metres. Each level has a fixed reach, so tiles are seamless
      by construction, and each adds only its own wavelength band.
    - A light RuneVision pass adds the finest band.
    - The existing 2 m river field draws the beds.
  - Each level starts as an erosion filter. A neural network replaces a level only where it is faster or looks better.
    Networks are trained on the chain's own output, so they inherit what the levels above invented.
  - **Three tiers:**
    1. Improved RuneVision plus today's planner (no wait).
    2. A 1 km solve in the browser plus the cascade (any seed, a few minutes once per planet).
    3. An offline 100 m bake plus the same cascade (fixed worlds, best small streams).
  - Variety comes from rock, climate and named style knobs at every level. Climate sets the water balance: lake
    chains in wet land, terminal lakes and dry washes in arid land.
  - First establish an offline research reference and a measured terrain reference (Phase 1a). Use both to judge
    the local erosion filters before revisiting runtime cost.
  - Every phase stops at a gate for the owner's visual sign-off.

## 2. Constraints set by the owner (this conversation)

| Item | Decision |
| --- | --- |
| Planet radius | 131 km today; capped at **500 km** for future growth |
| Download | Browser game: more than **20–40 MB** in total is questionable |
| Offline solve time | **Tens of hours** is acceptable |
| Disk for baking | Up to 40 GB can be freed (8.6 GB free on 2026-11-25) |
| Valley shape | Rounded V is fine; gorges and canyons are welcome where they fit |
| Variety | Varied erosion-carved riverbeds; tunable for a rich variety of rivers |
| Rivers without a big backbone | Small lakes joined by rivers that eventually drain to the sea |
| Climate | Biome-driven; arid land should have few or no rivers |
| Tile generation cost | A few extra ms per tile is acceptable if the visual gain is large |
| Cascade depth | Configurable |
| Finest detail | A light RuneVision pass on top of the networks is welcome |

Open questions for the owner:
- **Planets generated in the browser, or fixed worlds?** Undecided. The design in section 6 keeps both possible.
- **Lakes in arid land.** Lake cells and the river planner ignore climate today. Should arid lakes become salt pans or
  dry basins, or should lake placement itself depend on climate?

### 2.1 Visual target (owner, 2026-11-26)

![Target: mountain valley with a lake and river on a flat floor](docs/reference/erosion-target-valley.png)

[docs/reference/erosion-target-valley.png](docs/reference/erosion-target-valley.png) is the look to aim for in
mountain valleys. The source of the image is unknown, so check its licence before committing it to the public
repository. The owner also wants rivers through plains and between rolling hills, and narrower gorges with rivers.

What makes this picture, and what each feature needs:

| Feature | Likely process | Cascade level |
| --- | --- | --- |
| Wide, flat green valley floors, with water filling them as a river and lakes | Sediment fill and deposition up to a gentle grade; lakes and rivers as water levels on the floor | Top and regional levels; river field |
| Sharp break between the floor and steep walls | Valley widening (glacial or lateral erosion) plus scree aprons at the foot of the walls | Regional levels |
| Fine vertical streaks and chutes on the walls | Rills and debris chutes; thermal (talus) erosion at 1–4 m | Local levels, light RuneVision |
| Sharp ridges and peaks | Slopes held at a critical angle on both sides | Local levels |
| Rock knobs on floors and benches | Hard rock that survived erosion (rock contrast) | Regional and local levels |
| Benches and shoulders above the floor | Older, higher valley floors (terraces) or glacial benches | Regional levels |

How this differs from the reference runs so far (`valley_lab/ORACLE.md`):

- **The target's slopes split in two: flat floors and steep walls.** The runs have evenly dissected slopes everywhere,
  with a median of about 30° and gullies across every face. Add the slope distribution (share of land under 5° and over
  35°) to the measurements, and compare it with the target and with real glacial valleys.
- **Deposition matters as much as incision.** The floors are filled, not cut. Fastscape's stream-power runs only cut;
  sediment fill (SPACE, or a dedicated floor-fill step) is needed.
- **The look is partly glacial.** Real references should include glacial valleys (Lauterbrunnen is already one) next to
  fluvial ones. A cheap valley-widening step may stand in for real glacial physics.
- Pictures like this are often made with terrain tools such as Gaea or World Machine. Their chains typically combine
  hydraulic erosion with strong deposition, thermal erosion and several resolution passes. That is a look recipe, not
  physics, and it is a fair rival for the cascade to beat.

Other targets the owner named:

| Style | Look | Main processes |
| --- | --- | --- |
| Plains and rolling hills | Meandering rivers on wide floodplains between soft, low hills | Deposition, lateral erosion, strong creep, low relief |
| Narrow gorges | A river in a slot with steep rock walls | Hard rock, low creep, fast incision, rivers cutting through ranges |

#### More concept images

None of these is a complete target. Each shows one concept; take the concept, not the whole picture. Two are stock or
generated images (one has a watermark), so **use them for reference only and never commit them** to the public
repository.

| Image | Concept to take | What it implies |
| --- | --- | --- |
| [Alpine lake valley](docs/reference/erosion-target-alpine-lake.png) | Sharp, rocky upper ridges with scree; smooth, vegetated lower slopes; a lake lying flat in the valley trough | The slope split again: steep rock above a break in slope, gentle fill below. Water sits at a level in the lowest part of the trough. |
| [Scoured lowland river](docs/reference/erosion-target-scoured-lowland-river.png) | A wide river or long lake through low, knobbly, rocky ground; an irregular shoreline that follows the bumps of the land | Hummocky terrain of small rock knobs and hollows (ice-scoured land). The shoreline comes from water level meeting irregular ground, not from a carved channel. |
| [Floodplain meander](docs/reference/erosion-target-floodplain-meander.png) (stock, watermarked) | A meandering river on a wide, flat floodplain between rolling hills, with rock outcrops on the hill crests and mountains behind | Deposition builds the flat floor. Lateral erosion makes the bends. Hills stay soft (strong creep), and hard rock shows only on crests. |
| [Green valley river](docs/reference/erosion-target-green-valley-river.png) (likely generated) | A river with rapids in a narrower green valley; thin floodplain strips; long, smooth slopes rising on both sides | A confined valley. The floor is barely wider than the river, gradient gives rapids, and soft V-shaped slopes come from creep. |

What all five targets share, and the reference runs so far lack:

1. **Contrast between floors and slopes.** Flat or gentle floors where water collects, and clear breaks to steeper
   ground. Measure it with the share of land under 5° and over 35°, and how sharply slope changes at the floor edge.
2. **Water sits on the land at a level.** Lakes and wide rivers fill the low ground, and their outline comes from the
   ground's shape. Rivers are not a thin line in a trench.
3. **Different textures at different heights.** Rock and scree high up, smooth soil and vegetation lower down, and
   small knobs on scoured lowland. The process (and its strength) should vary with height, slope and rock.
4. **Fewer, larger valleys.** The gully density in the current runs (1.4–2.3 km/km²) is far busier than any of these
   images.

Use these images in the gallery next to the reference runs, and judge candidates by whether they show these four
features.

## 3. What the lab built

- **Proto sampling.** `neural_terrain_lab/gpu.js` samples the game's spherical height shader. The RuneVision filter
  is compiled out (`proceduralErosion: false`, a new switch in `advancedTerrainCompute.wgsl.js`).
  `gen._applyTerrainFeatures({ lakeBasins: false, erosionSeeds: false, riverCarve: false })` turns off lake cells, erosion
  seeds and river carving ([gpu.js:108](neural_terrain_lab/gpu.js#L108)).
- **Patches.** 161 × 161 cells at 32 m (5.12 km). The central 4.1 km is scored, with a 16-cell (512 m) halo.
  40 training regions and 8 held-out regions (`tools/neural-terrain/regions.json`).
- **Teacher.** `neural_terrain_lab/landscape.js` `evolve()`:
  - Priority-Flood with multiple-flow routing (slope³ weights).
  - Implicit stream power: `290 · rock · dt · sqrt(A km²)`, n = 1.
  - Sediment capacity and deposition; deposition in lakes.
  - Explicit nonlinear hillslope diffusion, D = 11,000 m²/Myr, with a per-step number clamped at 0.20.
  - Uplift 0, patch rim and ocean as fixed base level.
  - Default 1.6 Myr in 80 steps; about 0.66 s per patch in the browser.
- **Student.** `neural_terrain_lab/model.js`: a 20-24-16-2 MLP (938 parameters, leaky ReLU) that predicts a height
  residual × age and a river score.
  - Its 20 inputs include features from one drainage solve on the proto: discharge, distance to channel, height above
    channel, grade and fill depth.
  - They also include slope and curvature at 3 scales, rainfall, distance to the patch edge, and a land flag.
  - Trained in JS (`train.mjs`) on 304,000 points (40 regions × 4 ages × 1,900), 24 epochs, with a height-only loss.
- **Cached detail page.** `detail.html`, `train_detail.py`, `train_upsampler.py`. These reconstruct teacher or
  RuneVision heights from 128 m or 64 m anchors, with cubic interpolation, a 6-coefficient neural block decoder, or
  a 32-unit neural interpolator.
- **Changes to core and game files** (uncommitted): `proceduralErosion` switch in `advancedTerrainCompute.wgsl.js`;
  `TERRAIN_THEME` moved from `gameEngine.js` to `wizard_game/TerrainTheme.js`; README link.
  20 vitest files (104 tests) pass, and lint gives 0 errors and 2 old warnings.

![Codex lab, Highland ridges](docs/erosion_review/codex-lab.png)

## 4. Review findings

All numbers are means over the 8 held-out regions at 1.6 Myr unless stated. My reproduction of the README's table
matches it exactly.

### 4.1 The teacher blurs instead of carving

RMS relief per wavelength band on land (5 km window, central region). "Ringing" is the RMS of a 4th-difference
filter, which measures grid-scale noise.

| Surface | Ringing (m) | < 130 m | 130–350 m | 350–900 m |
| --- | ---: | ---: | ---: | ---: |
| Proto (unfiltered) | 0.044 | 1.894 | 6.997 | 26.196 |
| RuneVision | 0.348 | 3.562 (+88 %) | 9.388 (+34 %) | 29.260 (+12 %) |
| Codex teacher | 0.508 | 1.629 (−14 %) | 5.305 (−24 %) | 21.750 (−17 %) |
| Teacher, rivers off (K = 0) | 0.529 | 1.505 | 4.733 | 21.473 |
| Teacher, hillslopes off (D = 0) | 4.184 | 10.420 | 9.534 | 26.765 |
| Teacher, no deposition | 0.520 | 1.635 | 5.371 | 22.472 |
| Student | 1.307 | 3.434 | 5.912 | 21.761 |

- The teacher lowers relief in every band, and the river term adds almost nothing to valley-scale relief
  (5.3 m against 4.7 m with rivers off).
- At site 0 (20 km domain), river cells sit a median **1 m** below the land 160 m to each side (90th percentile
  42 m). There are no valleys.
- Reasons, compared with the textbook model that does carve (section 5.1):
  - Incision is 3.4 times weaker: K ≈ 2.9e-7 /yr with A in m², against 1e-6.
  - Multiple-flow routing (slope³ weights) spreads that incision over several cells.
  - There is no uplift, so the landscape only decays.
  - The rim is frozen at noise heights.
  - Creep is the same in both (0.011 vs. 0.012 m²/yr), so it is not the cause.
- Images: [hillshades of sites 0, 1, 2](docs/erosion_review/hillshade-sites-0-1-2.png) and
  [sites 6, 7, 4](docs/erosion_review/hillshade-sites-6-7-4.png). Columns: proto, RuneVision, teacher, student.
  [Ablation at site 1](docs/erosion_review/teacher-ablation-site1.png). Top row: proto, teacher, K = 0, D = 0.
  Bottom row: no deposition, D = 0 without deposition, student.

![Columns: proto, RuneVision, Codex teacher, student](docs/erosion_review/hillshade-sites-0-1-2.png)

### 4.2 The teacher's answer depends on the window, not only the place

Same centre, scored on the same central 4.1 km (8 sites):

| Comparison | Height MAE | Slope error | River F1 | Lake IoU |
| --- | ---: | ---: | ---: | ---: |
| Student vs. 5 km teacher (the lab's score) | 7.5 m | 0.094 | 0.54 | 0.25 |
| 10 km teacher vs. 5 km teacher | 7.9 m | 0.048 | 0.60 | 0.28 |
| 20 km teacher vs. 5 km teacher | 8.9 m | 0.055 | 0.60 | 0.26 |
| 20 km teacher vs. 10 km teacher | 2.0 m | 0.017 | 0.95 | 0.87 |
| 5 km window shifted 1.28 km vs. 5 km (shared interior) | 2.6 m | – | 0.81 | – |

- The student is about as close to the teacher as the teacher is to itself. The README's claim that the halo moves
  open boundaries away from the comparison is false for a 512 m halo.
- The largest catchment that reaches the window averages 10.7 km² (rain-weighted) in a 5 km window, 42 km² in
  10 km and 107 km² in 20 km.
- The student has the same problem. Fed a 20 km drainage solve instead of 5 km, it differs from itself by **8.8 m**
  (river F1 0.65). In a tiled game that means seams.
- The edge-distance input is not the cause. Setting it to "far from the edge" changes the student's error only from
  7.5 to 7.6 m.

### 4.3 The teacher is not converged

80 steps (default) against 160 and 640 steps:

| Site | 160 steps: MAE / F1 / lake IoU | 640 steps: MAE / F1 / lake IoU |
| --- | --- | --- |
| 0 | 2.2 m / 0.99 / 0.78 | 5.8 m / 0.81 / 0.09 |
| 1 | 3.5 m / 0.54 / 0.78 | 6.5 m / 0.48 / 0.65 |
| 2 | 1.7 m / 0.95 / – | 2.6 m / 0.93 / – |
| 6 | 4.0 m / 0.70 / 0.17 | 6.6 m / 0.69 / 0.09 |

- Grid ringing comes partly from an unstable explicit diffusion. The nonlinear mobility makes the effective
  diffusion number about 0.2 × 1.65, above the 2D stability limit of 0.25.

  | Run | Ringing RMS | Worst cell |
  | --- | ---: | ---: |
  | Full teacher, 80 steps | 0.508 m | 16 m |
  | Full teacher, 160 steps | 0.209 m | |
  | Full teacher, 320 steps | 0.208 m | |
  | Rivers off, 80 steps | 0.529 m | 27 m |
  | Rivers off, 160 steps | 0.266 m | |

- The clamp `Math.min(11000 · dt / spacing², 0.20)` silently changes the physics with spacing and step:

  | Spacing, steps | Requested number | Clamped | Effective D (m²/Myr) |
  | --- | ---: | ---: | ---: |
  | 32 m, 80 | 0.215 | 0.200 | 10,240 |
  | 32 m, 160 | 0.107 | 0.107 | 11,000 |
  | 16 m, 80 | 0.859 | 0.200 | 2,560 |

### 4.4 The teacher's scale cannot hold rivers

- A 5 km window holds at most about 26 km² of catchment. At `RIVER_AREA_KM2 = 0.3`, its "rivers" are creeks.
- Game rivers are 10–40 m wide (`lakeCellRivers.js` half-width 5–20 m); cells are 32 m. There is no riverbed to
  learn.
- The sampler turned off the game's lake cells and river carving, so the teacher works on land the game never shows.

### 4.5 The student

- A per-point MLP with no neighbourhood and a height-only loss averages over possible drainage outcomes. Routing is
  global and unstable.
- Its grid noise is 2.6 times the teacher's and 30 times the proto's (ringing 1.31 m).
- Reproduced scores against the teacher:

| Height field | MAE | Slope error | River F1 | Lake IoU |
| --- | ---: | ---: | ---: | ---: |
| Proto | 26.5 m | 0.120 | 0.50 | 0.36 |
| RuneVision | 31.0 m | 0.185 | 0.45 | 0.35 |
| Student | 7.5 m | 0.094 | 0.54 | 0.25 |
| Teacher, rivers off | 22.8 m | 0.066 | 0.45 | 0.44 |
| Teacher, hillslopes off | 14.9 m | 0.201 | 0.62 | 0.59 |
| Teacher, 1 step (13 ms) | 18.0 m | 0.133 | 0.55 | 0.38 |
| Teacher, 4 steps (37 ms) | 17.7 m | 0.153 | 0.54 | 0.40 |
| Teacher, 10 steps (86 ms) | 15.6 m | 0.129 | 0.55 | 0.43 |
| Chance (another region's rivers) | – | – | 0.09 | – |

- River F1 per site, proto → student: 0.46 → 0.74, 0.37 → 0.35, 0.56 → 0.52, 0.52 → 0.54, 0.58 → 0.54,
  0.48 → 0.45, 0.52 → 0.52, 0.55 → 0.62.
  - The mean gain comes from the alpine site. Without it: student 0.507, proto 0.511.
- Lake IoU gets worse than doing nothing (0.36 → 0.25).
- A single teacher step (13 ms CPU) matches the student on river F1 and beats it on lakes, but not on height error.
- The "0.14 ms" inference excludes the CPU drainage and feature preparation: 24–31 ms in the README, 29–39 ms
  measured here. It also excludes a 2 MB upload per patch.
- "RuneVision error vs. teacher" is not a meaningful baseline: RuneVision never tried to match this teacher. At
  5 of the 8 sites RuneVision is almost a no-op (for example 15.593 m vs. 15.595 m).
- The river guide's 58 % recall at a 10 % budget is real but weak evidence. The teacher's own rivers move by
  F1 0.6 with the window.

### 4.6 The cached-detail page

- It reconstructs stored heights; it does not generate anything. Every region needs its own offline teacher run.
- Plain 64 m cubic anchors tie or beat the neural versions: 0.23 m vs. 0.26 m (6 coefficients) and 0.23 m
  (32-unit interpolator) on teacher heights. On RuneVision heights: 0.35 m vs. 0.81 m and 0.41 m.
- The teacher is easy to compress because it is smooth. RuneVision at the alpine site: cubic 64 m error 1.21 m
  against 0.36 m for the teacher.

### 4.7 What is fine

- The held-out split is geographic and clean. The README is fairly candid about its limits, and the tests cover
  routing conservation and resumable checkpoints.
- The lab samples the real game height function. The core and game edits are clean.
- Ruled out as causes:
  - Aliasing in 32 m point sampling: 0.14 m RMS of sub-32 m content, measured on a 4 m patch.
  - The edge-distance input (section 4.2).

### 4.8 Why neural lighting worked and this did not

| | Cloud lighting | Erosion lab |
| --- | --- | --- |
| Teacher | Path tracer on the game's own density; step-size check < 2 % | Never checked; depends on window and step |
| Target | Mostly local, smooth, low ambiguity | Global routing, unstable outcomes |
| Network's share | Only multiple scattering and sky; single scattering stayed exact | Everything, including where water goes |
| Rivals | Conventional fixes first (shadow map), then networks | No conventional rival; worse than doing nothing on lakes |
| Judged by | Image error against the path tracer, held-out scenes, the owner's eye | Mean height error |

Lesson: keep the part that is global and unstable (routing) exact and computed. A network may learn only a local,
smooth residual.

## 5. New experiments (this review)

### 5.1 A textbook landscape model on the same terrain

`scripts/lem2.mjs`:
- Implicit D8 stream power (n = 1, m = 0.5), Braun–Willett style.
- Priority-Flood with a 1e-5 minimum slope.
- Stable linear diffusion.
- Uplift from the smoothed proto height.
- Steepest-descent slopes jittered ±40 % to break grid alignment.
- 20 km domain, central 12.8 km shown.

| Run | Settings | Result |
| --- | --- | --- |
| First settings | K = 2e-6 /yr, D = 0.003 m²/yr, uplift up to 5.7e-4 m/yr, 80 × 25 kyr, no jitter | Dense dissection, but straight parallel gullies, and the lakes were erased ([image](docs/erosion_review/textbook-first-settings-site0.png)) |
| **Version B** | K = 1e-6, D = 0.012, uplift up to 2.6e-4, 160 × 10 kyr, jitter 0.8 | Ravines, fan valleys, valley rivers; massifs and larger lakes kept ([site 0](docs/erosion_review/textbook-site0.png), [site 1](docs/erosion_review/textbook-site1.png)) |

![Proto, Codex teacher, textbook version B](docs/erosion_review/textbook-site1.png)

Relief per band (20 km domain, central 5 km, 8 sites):

| Surface | Ringing | < 130 m | 130–350 m | 350–900 m |
| --- | ---: | ---: | ---: | ---: |
| Proto | 0.044 | 1.894 | 6.997 | 26.196 |
| Codex teacher | 0.523 | 1.996 (+5 %) | 5.894 (−16 %) | 22.280 (−15 %) |
| Textbook B | 0.552 | 2.977 (+57 %) | 8.054 (+15 %) | 26.456 (+1 %) |

- At site 0, river cells sit a median 19 m below the land 160 m away (90th percentile 100 m), against 1 m and 42 m
  for the Codex teacher.
- Caveats:
  - Judged by eye on two sites.
  - No sediment and no convergence test.
  - Its grid-scale ringing equals the Codex teacher's, so it is not clean either.
  - 18–24 s per 20 km domain in Node.

### 5.2 Canyon attempt (failed)

`scripts/canyon.mjs`: K = 3e-6, D = 0.0005, slopes capped at 1.2 everywhere (walls fail back to the cap), uplift up to
6.6e-4, with and without hard layers (resistant 45 m bands every 180 m).

Site 0, 20 km domain:

| Run | River cells below rims 160 m away: median / 90th percentile | Land steeper than 45° |
| --- | --- | ---: |
| Codex teacher | 1 m / 42 m | 3.2 % |
| Rounded valleys (version B) | 19 m / 100 m | 4.0 % |
| Threshold walls | 177 m / 255 m | 97.1 % |
| Walls + hard layers | 181 m / 254 m | 96.3 % |

Deep valleys, but the whole land turned into sawtooth walls, and the layers made no visible difference
([image](docs/erosion_review/canyon-attempt-site0.png)). Canyons need calibrated walls applied only where rock and
incision allow, as a regional style, not a global cap.

### 5.3 Whole-planet drainage on the current planet

Cube faces, gnomonic cells, neighbours across face edges, ocean as base level; version B parameters with
25 kyr steps (`scripts/global.mjs`, `scripts/g2.mjs`). The planet: 215,889 km², 142,977 km² land, peak 5.8 km.

| Grid | Cells | Graph build | One flood + route | Per step | Memory (RSS) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 512 per face (~400 m) | 1.57 M | 0.8 s | 1.1 s | 0.71 s (60 steps 43 s) | – |
| 724 per face (~260 m) | 3.1 M | 1.5 s | 2.6 s | 1.81 s | 0.64 GB |
| 1448 per face (~130 m) | 12.6 M | 6.1 s | 12.6 s | 8.70 s | 1.77 GB |

- At about 400 m after 60 steps: land in closed depressions deeper than 2 m fell from 28 % to 2 %.
- River length with catchment > 26 km²: 19,350 km; > 200 km²: 6,508 km; > 1000 km²: 2,048 km.
- Largest basins (proto flood), km²: at about 0.9 km cells (205 per face) 10,523 / 8,844 / 7,326 / 6,752; at about
  130 m 10,177 / 8,516 / 7,586 / 5,828. Within 3–16 %. Only sizes were compared, not routes.
- Image: [six faces at about 400 m](docs/erosion_review/planet-400m.png); rivers drawn above 40 km², relief exaggerated.

### 5.4 Can a small window be made place-determined?

Reference: version B on a 20 km domain at 32 m. Each window shares the same centre and is scored on the central
4.1 km. "Parent" is a coarse solve of the same domain. It supplies:
- rim heights that follow the parent's change;
- inflow where parent rivers cross into the window;
- parent water levels at the rim, so lakes are not drained to their beds.

Flow jitter is hashed from world position, so every run sees the same noise (`scripts/w2.mjs`).

| Halo | Window alone | + 128 m parent, bed outlet | + 128 m parent, water outlet | + 512 m parent, water outlet |
| --- | --- | --- | --- | --- |
| 0.5 km | 9.6 m, F1 0.66, catchment 0.41 | 8.2 m, 0.66, 0.84 | 7.6 m, 0.67, 0.80 | 8.8 m, 0.65, 0.79 |
| 1.5 km | 5.2 m, 0.78, 0.60 | 4.8 m, 0.81, 0.67 | 4.7 m, 0.81, 0.60 | 4.9 m, 0.79, 0.64 |
| 3.1 km | 2.3 m, 0.91, 0.81 | 2.0 m, 0.93, 0.79 | 1.9 m, 0.92, 0.79 | 2.2 m, 0.91, 0.88 |

("Catchment" is the window's largest catchment divided by the reference's.)
- The parent restores most of the missing catchment but barely moves the rivers. A large halo does more.
- Sites 2 and 4 stay 5–6 m off even with a 3.1 km halo. Letting each window choose its own trunk routes is not good
  enough. The trunk routes must be fixed by a planet-wide solve.

### 5.5 How big is a shipped river network?

The solved network at about 130 m was encoded as chain codes (`scripts/pack.mjs`):
- per source: delta-coded start cell;
- per step: a direction byte and the bed drop in 0.5 m units;
- per reach: the log of its end discharge.

The result was brotli-compressed (quality 11).

| Rivers kept | Length (131 km planet) | Nodes | Compressed | Bytes per km | Scaled to 500 km radius |
| --- | ---: | ---: | ---: | ---: | ---: |
| Catchment > 1000 km² | 1,881 km | 11,847 | 6 KB | 3.04 | 0.1 MB |
| Catchment > 100 km² | 9,069 km | 57,314 | 28 KB | 3.21 | 0.4 MB |
| Catchment > 26 km² | 18,863 km | 119,589 | 63 KB | 3.43 | 0.9 MB |
| Catchment > ~1 km² (extrapolated) | ~110,000 km | – | – | ~3.4 | **~5 MB** |

- The extrapolation uses the measured length scaling (×2.08 per ×3.85 in catchment, exponent about 0.54).
- Scaling assumes the current terrain's style and land fraction, by area (×14.55 for 500 km).
- Per-reach style data would add a little.

### 5.6 Scaling for a 500 km planet (3.14 M km²)

| Grid | Cells | Lean solver memory (~32 B/cell, estimate) | Time, current JS, 100 steps (estimate) | Full heights, 16-bit |
| --- | ---: | ---: | ---: | ---: |
| 1 km | 3.1 M | 0.1 GB (0.64 GB measured with my script) | ~3 min | 6 MB |
| 200 m | 78.5 M | ~2.5 GB | ~1.5 h | 157 MB |
| 100 m | 314 M | ~10 GB | ~6 h | 628 MB |
| 32 m | 3.07 G | ~98 GB | days | 6.1 GB |

- My script uses about 140 bytes per cell (explicit neighbour lists). A lean solver with implicit neighbours is
  needed for 100 m in 32 GB.
- Native, multi-threaded code should be much faster than the JS timing, but that is not measured.
- Full heights cannot be shipped at any useful resolution. The river network can.

## 6. Proposed approach

This section is the design. It grew out of the review and a design discussion with the owner. Nothing in it is
tested unless it points to a measurement in section 5.

### 6.1 Principles

1. **Plausible, not faithful.**
   - The game needs land that looks eroded and water that flows consistently through it. It does not need what a
     big simulation would have produced at this exact place.
   - Faithful reproduction is impossible locally anyway: today's land depends on what happened upstream and
     regionally over millions of years. The lab tried exactly this and failed (section 4).
   - Score by look (the owner's eye, relief per band, valley depth, drainage density) and self-consistency (rivers in
     valley bottoms, seamless tiles), never by error against a teacher alone.
2. **Routing is computed; networks learn local residuals.** This is the cloud recipe (section 4.8): exact single
   scattering plus a learned multiple-scattering term.
3. **Erosion is local, except for how much water there is.**
   - Water runs downhill. It cuts in proportion to discharge and slope, and steep slopes crumble into shallower V's.
     All of this is local, except discharge, which adds up everything upstream.
   - Run as a local filter, water travels about one cell per pass, so a filter run N times gathers water from about
     N cells away.
   - **A fixed reach makes a filter seamless by construction.** Two tiles that each carry an N-cell border give the
     same answer in their overlap. Open-ended simulations do not (section 5.4).
   - Anything wider than the reach comes from a coarser level, which passes its flow down as an ordinary input. The
     local level then carves as if all that water arrived, without having to see where it came from.
4. **Inherit, don't overrule.** Each level adds only its own wavelength band. Its output is the level above, smoothly
   scaled up, plus a residual with no coarse content. It keeps the rivers, divides and broad shapes decided above.
5. **Variety is a first-class output.** Every level takes rock, climate and style knobs as inputs.

### 6.2 The cascade

```
top solve (~1 km)        drainage of the whole planet: watersheds, lake chains, big rivers, flow per point,
                         water balance. The same code runs offline and in the browser (section 6.3).
  → level A  1 km → 256 m     regional valleys; streams of roughly 1–10 km²
  → level B  256 m → 64 m     side valleys; streams of roughly 0.1–1 km²
  → level C  64 m → 16 m      gullies, valley walls
  → level D  16 m → 4 m       rills, bank shape
  → light RuneVision          finest band, held against the water level (section 6.6)
  → river field (2 m)         riverbeds and water (core/world/water/riverField.js)
```

- **One level's job.**
  - Input: the level above (scaled up), coarse flow per point, river and lake positions, basin IDs, rock, climate
    and style knobs.
  - Output: a residual in its own band, and the streams it owns (section 6.4).
- **Each level starts as the erosion filter itself.** Use the fixed-reach filter, run on the tile and its border. A
  network replaces a level only if the filter is too slow, or the network looks better at equal cost.
- **Small reach per level.** Each level gets the large-scale context from its input, so it only needs to look about
  8–16 of its own cells around each point. 4× per level is a safer ratio than 8×. Adjust the levels if the jumps
  are too large.
- **Training rule, if networks are used.**
  - Train each level on what the chain actually produces. Its teacher is the fine local filter, started from the
    real output of the levels above, with the coarse rivers held fixed.
  - Each level then learns "given what the levels above invented, add believable detail", and inherits those
    inventions.
  - Training on clean simulation data and running on the chain's imperfect output would compound errors.
  - The cost: changing one level means retraining every level below it.
- **Configurable depth.**
  - Cut levels from the bottom, never from the middle. A level has never seen input with a skipped level above it.
  - Dropped bands fall to RuneVision or today's noise.
  - Depth can be set per device, per LOD, or by a quality setting.
- **Mapping to the terrain quadtree.**
  - Tiles have 129 × 129 vertices. LOD 0 tiles are 128 m with 1 m spacing (`wizard_game/runtimeConfigs.js`), and each
    LOD up doubles the spacing.
  - A level that is 4× finer maps to a tile two LODs down, so a child tile refines its parent's stored output.
  - **Main engineering cost:** a tile's border needs its neighbours' parent output, which adds a loading dependency.
    The alternative is to compute levels on a fixed lattice of regions and cache them.

Cost per tile (estimates, except where marked measured):

| Item | Value | Source |
| --- | --- | --- |
| Today's height generation per refined tile | 2.1–4.3 ms | Measured (NEURAL_BEYOND_CLOUDS_REPORT.md) |
| Small network speed on this GPU | ~1 ns per 1,000 multiply-adds | Measured for MLPs in the cloud work. Convolutional layers may be up to 2× slower; not measured |
| One network level: 5 layers of 3×3, 16 channels | ~10,000 multiply-adds per point → ~10–20 ns | Estimate |
| One level at full tile resolution (129² plus border, ~20k points) | ~0.2–0.4 ms | Estimate |
| Finest level at 4 m in a 128 m LOD 0 tile (~1–2k points) | ~0.02 ms | Estimate |
| Inputs | Nearly free if everything stays on the GPU (parent heights, analytic rock and climate, river and lake lookups) | The lab was slow because it ran drainage on the CPU (24–39 ms) and uploaded 2 MB per patch |
| The erosion filter itself on the GPU | Unknown; a few hundred passes per level may cost about as much as a network | Measure first |

The owner accepts a few extra ms per tile if the visual gain is large. That budget allows wider networks, more
levels, or running the filters directly.

### 6.3 Three tiers, and planets generated in the browser

The networks are trained once offline on many seeds and ship as weights (tens of KB, like the cloud networks). They
work on any planet. Only the top of the cascade is per planet.

| Tier | Top of the cascade | Below | Per-planet cost | Use |
| --- | --- | --- | --- | --- |
| 1. RuneVision improved + today's planner | None | Light RuneVision, today's river planner | None | Fallback: first minutes of a new planet, weak devices, first version |
| 2. Browser solve + cascade | 1 km planet solve in a worker | Cascade | ~2–3 min once per planet in JS at 500 km (3.1 M cells at 1.8 s/step measured; WebAssembly or GPU likely faster), cached in IndexedDB (~6 MB of heights) | Any seed |
| 3. Offline bake + cascade | 100 m bake (hours), shipped as a river network of ~1–5 MB | Same cascade | Hours offline, re-bake when terrain code changes | Fixed worlds; streams between 100 m and 1 km are computed rather than invented |

- **Use the same top-solve code offline and in the browser, and train the networks on its output.** The networks then
  cannot tell a baked planet from a generated one. The 100 m bake becomes an optional upgrade for the main world, and
  the source of teacher data.
- The owner has not decided whether planets are generated in the browser. This design keeps both options open.
- The cost of keeping them open is that tier 2 needs the regional levels to give seamless rivers from a 1 km top. That
  is what Phase 3 of the prompt tests.

### 6.4 Rivers, lakes and watersheds

**Who decides which rivers: ownership by catchment size.** A level cannot move rivers decided above it. It can add
smaller rivers of its own, inside its reach.

| Level | Owns |
| --- | --- |
| Top solve | Rivers with catchments above roughly 10 km², lake-to-lake chains, the way to the sea, watersheds |
| Regional levels (A, B) | Streams of roughly 0.1–10 km², and the valleys around the bigger rivers |
| Local levels (C, D) | Gullies, rills, valley walls, bank shape |

- **Streams need water, not only valleys.** After each level, a quick routing inside that level's reach finds the
  streams it owns and passes them to the river field to draw. The same reach rule keeps them seamless. New and untested.
- **Lake chains with no big rivers.**
  - The top solve routes every cell somewhere. In lake country the backbone is simply the chain of lake outlets:
    lake → spill point → next lake → … → sea.
  - Lakes smaller than a top-solve cell enter as explicit nodes, with their spill level from the lake table
    (`core/world/terrain-generator/lakeTable.js`).
  - Today's planner (`core/world/hydrology/lakeCellRivers.js`) does this one lake at a time, within 40 km of the camera,
    on a 128 m grid. The planet solve makes every chain complete, and sizes rivers by real catchments.
- **Watersheds come free from the top solve.** Every cell gets the basin it drains into, and the divides are the
  borders between basins. Uses:
  - *Constraint.* Lower levels may carve and add streams, but never move water across a coarse divide.
  - *Nested basins that match the cascade.* Basins split into sub-basins and then sub-sub-basins; hydrologists
    number them this way (Pfafstetter codes). Each level owns the sub-basins of its size.
  - *Inland vs. sea-draining basins.* These come from the water balance (section 6.5).
  - *Gorges.* Divides do not always follow mountain crests. A river older than the range it crosses cuts straight
    through it and leaves a gorge. Today's planner already crosses ridges at the lowest saddle within a cut budget
    (`maxChannelCutM`). Expose it as a knob ("how readily rivers cut through ranges") to get gorges where geology would
    put them.

### 6.5 Climate and the water balance

Climate enters through the water balance, not a switch.

- **Rainfall** from the humidity field (`biomeSeaClimate_d`, `biomeAtElevation_d`) sets how much water each
  catchment collects.
- **Evaporation** from temperature and lake area decides whether a lake overflows.
  - A humid lake spills and chains toward the sea.
  - An arid lake keeps its water and becomes a terminal lake, a salt pan or a dry playa, and its rivers end inland.
- **What is drawn depends on discharge after losses:**
  - permanent rivers in wet land;
  - narrow or seasonal streams in between;
  - in arid land, dry beds: sandy or gravelly washes, often braided, with no water.
- **Arid does not mean uneroded.** Deserts keep their valleys and often have sharp canyons, because little vegetation
  protects the ground. Only the water is missing.
- The levels get climate as an input, so they learn dense branching drainage in wet regions and sparse, wide washes in
  dry ones.
- **Today:** lake cells and the river planner ignore climate. Only the older `ErosionSeedVerifier.js` suppresses desert
  lakes. How arid lakes should behave is an open question for the owner (section 2).

### 6.6 RuneVision on top

Use a light RuneVision as the finest band, in place of today's generic micro noise. Its strength is fine-scale
texture: it raises relief under 130 m by 88 % (section 4.1).

- It adds only the bands below the deepest network level, so it cannot undo what the levels above decided.
- It is held against the water level the way micro detail already is ("kept beside water but never crossing its
  level", RIVERS_AND_LAKES.md section 3), so it never fills a channel or perches water.
- It uses one or two octaves instead of four. The full filter costs roughly 0.3–1 ms per 26,000 points in the lab.
- It is analytic and local, so it is seamless and works for baked and generated planets alike.

### 6.7 Variety and tuning

Two scales, each with its own knobs:

- **Valley shape** (top solve and levels): V valleys, gorges and canyons, wide floodplains, terraces, fans and
  deltas, and later U-shaped glacial valleys.
- **Bed shape** (2 m field): width varying with discharge and by reach, cross-sections, pools and riffles, rapids and
  step-pools, bars, braids, bends, and dry washes. Each reach picks its bed style from its slope, discharge, valley
  confinement, rock, sediment supply and climate.

The erosion parameters vary by place, driven by fields the terrain already has:
- rock erodibility, wall strength and layering from `biomeLithology` / `biomeProvince_d` (basalt, granite, sediment);
- rainfall from humidity, evaporation from temperature;
- uplift from `tectonicConvergence_d`;
- glacial valleys where `biomeGlacierClimate` is high.

Knobs: 5–8 named controls, each with one sentence on its visible effect, plus 3–5 named presets, cycled by a key in
`standalone.html`. Starting hypotheses for what produces each style (verify by eye):

| Style | Likely drivers |
| --- | --- |
| V valleys | Incision balanced by hillslope creep |
| Gorges, canyons, caprock steps | Resistant rock, low creep, walls failing at a critical slope only where incision outruns them, base-level fall, hard layers, rivers older than the range |
| Wide floors, floodplains | Low gradient, high discharge, deposition, lateral erosion |
| Terraces | Incision in pulses |
| Fans, deltas | Sediment dropped where slope falls |
| Braided reaches, dry washes | High sediment supply, moderate slope, wide unconfined floor; arid climate |
| Meandering reaches | Low slope, cohesive banks, unconfined |
| Rapids, step-pools, waterfalls | Steep reaches, hard layers, knickpoints |

Section 5.2 shows the trap: a global wall-slope cap turned 97 % of the land into sawtooth walls. Each style must apply
only where its drivers are present.

### 6.8 What ships, and the neural-field idea

- **Fixed world:**
  - the river network, ~1–5 MB at 500 km (measured encoding about 3.4 bytes per km of river, section 5.5);
  - optionally a 1 km change map, 6 MB raw;
  - the network weights, tens of KB.
- **Generated planet:** the weights only.
- **Streaming relaxes the budget.** The 20–40 MB limit is what loads up front. Data could also sit on the server and
  arrive about 1 MB per region visited.

**The neural-field idea (from the owner).** Ship the erosion change (eroded minus original terrain) as a coarse latent
grid on a world-space lattice plus a small decoder, like neural texture compression.

- *For:* it is the right kind of neural use. Decoding is local and tied to world position, so it is seamless and
  deterministic, and the routing stays computed. The cached-detail result (section 4.6) is weak evidence against it,
  because that test compressed a blurred teacher, where cubic interpolation is bound to win.
- *The bit budget:*
  - A 500 km planet has about 207 million land cells at 100 m. 10 MB is about **0.4 bits per land cell**.
  - That is the same information as one 16-bit height every **~630 m**, while realistic gullies are 100–300 m across.
  - Neural texture compression mostly gains from correlated channels and repeated patterns; a single, never-repeating
    height channel has neither.
  - At that rate the decoder would invent plausible gullies rather than reproduce the bake's. That makes it
    synthesis, and synthesis conditioned on the river network, slope, rock and knobs needs no stored data.
- *Other catches:*
  - Near channels the explicit river carve must win.
  - Distant tiles need a smoothed version.
  - The latent grid needs care where cube faces meet.
- *Test, once a real bake exists:* a rate–distortion comparison at 5, 10 and 20 MB. Compare the neural field against
  a conventional codec (wavelets plus entropy coding) and against zero-byte synthesis conditioned on the network.
  Judge by eye and by relief per band.

### 6.9 Workflow

- Tune the knobs on 20 km regions, which take seconds. Bake or re-train only for approved settings.
- Label each bake and each trained network with a fingerprint of the seed, the parameters and the terrain code
  version. Any change to the base terrain makes them stale. The game detects a stale bake and falls back to tier 2
  or tier 1.

### 6.10 Risks and untested points

- **Seamless tiles.** A fixed-reach filter is seamless in principle. Whether it looks eroded with a reach short
  enough to be affordable is unknown.
- **Seamless rivers from a 1 km top.** Whether the regional levels give seamless rivers from a 1 km top solve is
  untested. My open-ended window tests failed (section 5.4); fixed reach plus imposed coarse rivers is the hypothesis.
- **Stream extraction** per level is untested.
- **Costs:** the GPU cost of filters and convolutional networks is unmeasured. Network size below 26 km² of catchment
  is extrapolated, and bake memory and time are estimates.
- **Canyons and terraces** have not been produced convincingly yet (section 5.2).
- **Compounding errors** down the cascade: mitigated by training on the chain's output, not verified.
- **Climate and lake cells** must agree (section 6.5).
- **Lake cells stay as authored.** The rejected regional placement of lakes and coarse drainage (RIVERS_AND_LAKES.md
  section 4) must not come back. The top solve routes rivers and carves channels, and never places or reshapes lakes.
- The visual target PNG linked from RIVERS_AND_LAKES.md section 1 is missing from `docs/reference/`.

### 6.11 Ideas not yet explored

Starting points, not a limit:

- **Particle (droplet) hydraulic erosion** as the local filter, common in games, against grid stream power.
- **Routing variants:** multiple-flow vs. single-flow routing, and irregular point grids, to remove grid bias without
  smearing channels.
- **Valley-floor processes:** lateral erosion for meanders and floodplains; sediment transport for fans and deltas;
  pulsed incision for terraces.
- **Glacial valleys** where `biomeGlacierClimate` is high.
- **River capture and divide migration** inside the cascade.
- **Fast published methods**, worth reading but not verified here: GPU stream-power erosion for large-scale terrain
  authoring (Schott et al., ACM Transactions on Graphics 2023), and analytical stream-power erosion (Tzathas et al.,
  2024).
- **Replacing today's noise octaves** with cascade levels to save generation time.
- **WebAssembly or GPU** for the top solve in the browser.
- **The neural-field compression test** (section 6.8).

## 7. Prompt for Codex

````markdown
# Task: erosion-carved terrain and natural rivers for SphereCraft

## Goal (owner's intent)
Terrain that reads as carved by water, with rivers that flow naturally through the
land they carved.
- Variety is the point. Rounded V valleys are fine. The owner also wants gorges and
  narrow canyons where the land suits them, wide floodplains, terraces, fans, rapids,
  braided and meandering reaches, dry washes in arid land, small lakes joined by
  rivers that drain to the sea, varying widths, and rocky and soft beds.
- Everything must be tunable by a person: a few named knobs with predictable visible
  effects, plus rock and climate maps that decide where each style appears.
- Plausible, not faithful: land that looks eroded, with water flowing consistently
  through it. Do not try to reproduce a simulation at an exact place.
- Neural networks are welcome where they earn their place. They are not the goal.

## How to work (read this twice)
The owner wants broad, creative exploration. A previous attempt tried one approach,
saw it fail, and concluded the idea would not work. Do not do that.
- For each open question, name at least three substantially different approaches
  before starting, and try them before drawing a conclusion.
- When something fails:
  - measure why;
  - list the next two or three things that could fix it, and try them.
  A failure report must contain what was tried, the measurement that shows why it
  failed, and what you would try next.
- Propose your own ideas. The review's section 6.11 lists starting points, not a
  limit.
- Keep a running log in neural_terrain_lab/EXPLORATION_LOG.md: ideas tried, results
  with pictures, and ideas not yet tried.
- Look at the pictures yourself before reporting numbers. If it looks wrong, it is
  wrong.
- Within a phase, keep iterating until the gate passes, or until the listed ideas and
  your own are exhausted. Then stop at the gate for the owner.

## Read first
- EROSION_RIVERS_REVIEW_AND_PLAN.md, all of it. Section 6 is the design. Sections 4
  and 5 hold the measurements, and explain why the neural terrain lab failed.
- RIVERS_AND_LAKES.md sections 1 (owner's bar) and 4 (failed, do not repeat)
- WATER_STATUS.md, LAKE_CELLS_PLAN.md
- NEURAL_CLOUD_LAB_FINDINGS.md sections 1-5 (how the successful neural work was run)
- templates/terrain-shaders/biomeLandscape.wgsl.js (lithology, province, climate,
  glacier climate)
- templates/terrain-shaders/features/featureTectonicRelief.wgsl.js
- core/world/hydrology/lakeCellRivers.js and core/world/water/riverField.js
- docs/erosion_review/scripts/lem2.mjs, w2.mjs, pack.mjs (reference experiments;
  paths hard-coded)

## Fixed constraints
- Planet radius at most 500 km (131 km today). Take the radius from the planet config.
- Browser game: at most 20-40 MB loaded up front in total. Erosion and river data
  should aim for 5-10 MB.
- Offline compute of tens of hours is acceptable.
- A few extra ms per tile is acceptable if the visual gain is large.
- Planets generated in the browser are undecided. Keep both paths possible
  (review section 6.3).
- Lake cells stay as authored. Never place, lower or reshape lakes.

## Phase 1a: offline reference and measured terrain

Start with the alpine owner site. Show a pilot and its limits before scaling up to the full reference set.
The initial results and reproduction commands are in [the reference pilot](valley_lab/ORACLE.md).

- Compare established models. Fastscapelib's implicit stream power and multiple-flow routing give a
  detachment-limited control. Landlab's SPACE gives a separate sediment-bearing reference with its supported
  single-receiver routing. Check the documented Fortran FastScape sediment model for a multiple-flow sediment
  comparison. Choose processes by the features they produce in the gallery.
- Sample the same SphereCraft land, authored lakes, humidity, lithology and tectonic convergence. Evolve 40–80 km
  parent domains over millions of years, with 8–16 m nested interiors. Pass elevations and incoming discharge from
  the parent. Preserve the authored lake beds, water levels and footprints. Record how routing handles spillways,
  reservoir sediment and boundary fluxes.
- Cover the five owner sites and a tectonically active control. Build reference runs for rounded valleys, confined
  gorges, alluvial floors and dated incision pulses, with wet and arid controls. Add threshold hillslopes and test
  lateral erosion where the solver supports them. Keep glacial landforms as a separate reference class.
- Use projected public DEMs as an independent check. Start with Copernicus GLO-30 in the Alps, then include canyon
  country, an arid basin and a glacial lake district. Score at matched physical spacing and area, and show the
  reference beside the game samples in consistently lit hillshade and ground views. Compare distributions of
  whole-area relief, drainage density, slope and valley-floor geometry. Keep deep-trunk measurements secondary.
- Report runtime, peak memory, model settings, lake invariance, timestep and domain sensitivity. Record disagreement
  between solvers and between simulated and measured terrain. Use those differences to define the reference's
  valid styles and scales.

Phase 1a uses a fixed 16 m hydraulic process grid. At that scale the numerical acceptance test is less than 1 m
mean absolute height change when halving the timestep, and channel F1 of at least .95 within one 16 m cell.
Report exact-cell F1 as a diagnostic. Refining the output terrain samples preserves the 16 m hydraulic process.

Close Phase 1a for the verified offline reference configuration in
[the lab specification](valley_lab/ORACLE.md#reference-specification-and-connected-floors). Continue to use the
owner's concept images and measured DEMs to judge the valley and river styles in Phase 1.

## Phase 1: local erosion filter with a fixed reach
Lab only.
Setup:
- A tile plus a border, at 4-16 m spacing.
- Inputs:
  - the game's land with lake cells on;
  - a coarse flow per point (from a quick coarse solve of a 20+ km area, or from
    today's river planner);
  - rock and climate fields;
  - style knobs.
Filter designs, at least three, for example:
- grid stream power plus hillslope creep, with flow gathered over passes;
- particle (droplet) erosion;
- a multiple-flow variant.
Include RuneVision and the unfiltered land as baselines. Show the approved Phase 1a references beside the candidates.
Checks:
- two overlapping tiles agree exactly in their overlap;
- it looks eroded at the owner's sites (alpine, plateau, lowland, coast, lake
  district), in hillshade and the game's shading, from above and from the ground;
- relief at 130-350 m and 350-900 m is not below the unfiltered land;
- no combing, sawtooth facets, axis-aligned channels or rims around lakes;
- the result is stable: halving the step changes it only slightly, with no grid
  ringing;
- GPU cost per tile (WebGPU) against the number of passes.
Variety gallery:
- the knobs swept low, mid and high at one site;
- 3-5 named presets;
- cycle by one key in wizard_game/standalone.html, with the baselines.
Gate 1 (all needed):
- the owner prefers it to RuneVision;
- tiles are seamless;
- at least four clearly different styles;
- every knob does what its sentence promises;
- cost is reported.

## Phase 2: top solve, watersheds, climate
- A ~1 km whole-planet solve. Use the same code offline and in a browser worker.
- Lakes enter as explicit nodes with spill levels from the lake table.
- Outputs:
  - flow per point;
  - river and lake chains;
  - basin IDs and divides;
  - inland vs. sea-draining basins.
- Water balance: rainfall from humidity, evaporation from temperature and lake area.
  Humid lakes overflow and chain to the sea; arid ones end inland.
- A knob for how readily rivers cut through ranges, for gorges.
- Report time and memory at 131 and 500 km, in Node and in a browser worker, and the
  size cached in IndexedDB.
- Ask the owner how arid lakes should behave before implementing it.
Gate 2 (all needed):
- every river ends at the sea or in a terminal lake;
- trunk routes (catchment > 100 km2) at 1 km lie within 2 km of the 0.5 km routes for
  >= 90 % of their length;
- a planet map of basins, rivers and wet and arid drainage that the owner accepts.

## Phase 3: the cascade, with filters
- Build levels as in review section 6.2: each refines the level above using the
  Phase 1 filters, seeded with the upper level's output and given coarse flow,
  basin IDs and the knobs.
- Each level adds only its own band. Rivers are owned by catchment size, each level's
  streams are found by routing inside its reach, and no level moves water across a
  coarse divide.
- Configurable depth, cut from the bottom only.
- Light RuneVision on top (review section 6.6).
Tests:
- seams between tiles;
- seams between LODs (no popping);
- rivers sit in valleys, and lake chains are complete;
- cost per tile per level.
Gate 3:
- the owner prefers it in the game's shading;
- seamless;
- cost per tile within a few ms.

## Phase 4: networks, only where they pay
- First benchmark convolutional layers in WebGPU, as neural_lab/inferenceBench.js
  does for MLPs.
- Distil a level into a small convolutional network only where the filter is too
  slow, or a network looks better.
- Train each level on the chain's own output (review section 6.2), with the knobs as
  inputs. Use world-space inputs, identical in both tiles that share a point.
- Rivals: the filter level itself, and RuneVision.
Gate 4:
- the owner cannot tell it from the filter, or prefers it;
- every knob still works;
- cost is lower.

## Phase 5: rivers and beds in the game
- Feed river ownership into lakeCellRivers.js, regionalRiverCourse.js and
  riverField.js.
- Add bed styles per reach: width by discharge, pools, rapids, bars, braids, bends,
  dry washes.
- One river first, behind a key switch; then a varied set: a gorge, a floodplain
  river, a braided reach, a steep stream, an arid wash, a lake chain.
- No water perched on a hillside, and no raised banks to hold water.
- Prefilter the carve for far tiles; near tiles have 1 m vertices.
- Check seams, streaming and frame cost.

## Phase 6 (optional, fixed worlds): offline 100 m bake
- Bake at 100 m with the same top-solve code. Ship the river network (<= 5 MB).
- Fingerprint the bake and handle stale bakes.
- Run the neural-field compression test (review section 6.8).

## Rules
- The owner's eye decides. Numbers support a claim and never replace looking.
- Report per site with the worst case, the do-nothing baseline, full cost, and what
  failed. Mean height error alone is not evidence.
- Change one thing at a time and keep a baseline to switch back to.
- Visual candidates are cycled by a key in wizard_game/standalone.html with a status
  line and a baseline entry. Check GameInputManager.js and gameEngine.js for unused
  keys.
- Do not commit without the owner's OK. The tree has uncommitted work. Do not
  overwrite it.
- Stop extending the old neural student and cached decoder. Ask before deleting them.
- Stop at each gate, post the pictures and numbers, and wait.

## First deliverable
Phase 1a first: one research-model pilot, one measured terrain pilot, the matched views and the measurements. Review
the pilot before baking the full set of styles and sites.
````

## 8. Reproduce

With `python3 server.py` running:

```sh
S=/tmp/erosion-review            # any scratch directory
node tools/neural-terrain/collect.mjs $S/data                       # 48 patches, 161 x 161 at 32 m (about 45 s)
i=0                                                                 # 20 km patches around the 8 held-out sites
for site in "4.122 -66.172" "21.062 139.185" "-53.43 122.741" "23.774 21.739" \
            "-57.206 17.694" "-54.035 -14.767" "1.253 -86.234" "62.175 169.837"; do
  read lat lon <<< "$site"
  node tools/neural-terrain/collect.mjs $S/big/$i --patch $lat $lon 641 32
  i=$((i+1))
done
node tools/neural-terrain/collect.mjs $S/fine --patch 21.062 139.185 1025 4   # aliasing check
node tools/neural-terrain/review.mjs $S/lab.png                     # Codex lab screenshots
```

The scripts in [docs/erosion_review/scripts/](docs/erosion_review/scripts/) hard-code the scratch paths and the
repository path. Change the scratch-path constant (`B`, or `S` in `e1.mjs`) and the absolute `waterGraph.js` imports
before running. `global.mjs` writes `global-N.f32` (whole-planet heights, N cells per face edge) for `g2.mjs` and
`pack.mjs`.

| Script | Produces |
| --- | --- |
| `landscape.mjs` | Codex's teacher with K, D and deposition exposed (otherwise identical) |
| `e1.mjs` | Reproduced scores, chance level, ablations, few-step teacher (4.5) |
| `e2.mjs` | Window dependence (4.2) |
| `e3.mjs`, `e6.mjs` | Band relief, ringing, step consistency, diffusion clamp (4.1, 4.3) |
| `e4.mjs` | Aliasing check |
| `e5.mjs` | Student window dependence and edge input |
| `v1.mjs` | Hillshade sheets |
| `lem.mjs`, `lem2.mjs` | Textbook model (first settings, version B) |
| `e7.mjs`, `e7b.mjs`, `e8.mjs` | Textbook images and band relief (5.1) |
| `canyon.mjs` | Canyon attempt (5.2) |
| `global.mjs`, `g2.mjs` | Whole-planet sampling and solve (5.3) |
| `w1.mjs`, `w2.mjs` | Window and parent tests (5.4) |
| `pack.mjs` | River network size (5.5) |
| `png.mjs` | PNG and hillshade helpers |

## 9. Side notes

- Hard-coded radius: `core/world/terrain-generator/regionalShape.wgsl.js` lines 104–107 (`131072.0`) and
  `planetWaterPlacement.js` (`planetRadius = 131072` default). Check these before growing the planet.
- River field page keys (`face · PE² + pj · PE + pi`, `riverField.wgsl.js`) fit in u32 up to about 1,090 km radius.
  Safe at 500 km.
