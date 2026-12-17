# Planet top solve: drainage, lakes and climate for the whole planet

The [watershed teacher trials](valley_lab/WATERSHED.md) add fine-to-coarse saddle constraints and check the lowland spill against two planet grids. They also record the offline integration of the game river field with the warm floodplain.

Date: 2026-11-27. Context: [EROSION_RIVERS_REVIEW_AND_PLAN.md](EROSION_RIVERS_REVIEW_AND_PLAN.md) (the plan) and
[valley_lab/ORACLE.md](valley_lab/ORACLE.md) (Codex's local erosion lab). This document picks up after Codex's
"reference specification and connected floors" round. It builds Phase 2 of the plan: the top of the cascade.

## 1. Summary

- **Codex's last round closed Phase 1a.** It fixed the reference at 16 m water routing and 500-year steps. It then
  joined river floors across whole 8 km test areas, connecting junctions, lakes and the sea, and fitted two
  alpine troughs. The local rivers still start and end at the edge of each test area, because nothing above
  them knows where the planet's rivers run.
- **New: a whole-planet top solve** (`tools/planet-solve/`). It is pure JavaScript and runs unchanged in Node or a
  browser worker. It takes the game's own heights, temperature and humidity on the cube-sphere grid of
  `waterGraph.js`. It returns, for the whole planet:
  - flow and discharge per cell;
  - lakes with a water balance: overflowing, terminal, or dry salt pans;
  - drainage basins, separating sea-draining from inland basins;
  - perennial rivers and dry washes;
  - a bounded erosion displacement that joins up the drainage.
- **Cost on today's 131 km planet:**
  - one drainage solve at 1 km takes 0.1 s;
  - 1 Myr of top-level erosion takes 2.5 s;
  - sampling the planet takes 38 s, mostly shader compile;
  - memory is 190 MB.
- **Cost on a 500 km planet at 1 km:** about 2 s per solve, about 50 s of erosion, and 1.3 GB in Node. The memory
  is easy to cut (section 7).
- **The reference setting gives an Earth-like planet:**
  - 17% of land drains inland (Earth: about 18%);
  - 334 lakes, 293 of them overflowing in chains to the sea, plus 41 terminal lakes and 213 dry pans;
  - 9,400 km of perennial rivers and 4,300 km of dry washes;
  - the median land cell is lowered by only 16 m. Big valleys are cut to 350–400 m.
- **Resolution gate:** main rivers at 1 km vs 0.5 km. The plan's target is 90% of length within 2 km.
  - With the declared 1 km process scale (section 5), the match is **88% and 92%**. One direction passes and the
    other is close.
  - Lakes are the least stable part across resolutions.
- **The test sites' climates change what the local lab should build** (section 6):
  - the "Alpine massif" is semi-arid, at 10 °C and humidity 0.37, and no top-level river enters it;
  - the "Steep coast" sits at −13.6 °C, inside the glacier zone, so its valleys should be glacial fjords;
  - a 6.3 m³/s river from a 1,143 km² catchment enters the lake district's 8 km test area.

## 2. Review of Codex's last round

Gallery: http://localhost:8000/valley_lab/network.html (needs `python3 server.py`).
Notes: [ORACLE.md, reference and connected floors](valley_lab/ORACLE.md#reference-specification-and-connected-floors).

**Good**
- **The reference is now declared, as asked.** It uses a 16 m hydraulic grid and 500-year steps. Halving the step
  changes heights by 0.62 m, and 98% of channels match within one cell.
  - Codex audited what remains: 83 of the 100 exact-mask differences come from the catchment threshold.
  - It rejected a variant that improved one score but worsened heights.
- **Floors now cover whole networks** in the lowland, lake district and coast, with every junction, lake inlet,
  spillway and sea mouth wet.
  - The lake district is the best image the lab has produced:
    [overview](valley_lab/gallery/network/lakes/water-overview.jpg),
    [ground](valley_lab/gallery/network/lakes/water-ground.jpg). It shows a meandering trunk, lakes joined by
    rivers, and a flat plain against the massif.
  - The doubled floor edges are gone. In the matched control, double slope peaks fell from 5 to 1 in 60 banks.
- **The alpine trough is finished and documented:**
  [ground](valley_lab/gallery/network/alpine/variable-ground.jpg). It has a different wall height and rock on each
  side, and the channel sits toward the lower bank.

**Still wrong**
1. **Rivers start and end at the edge of the test area** ([lake district](valley_lab/gallery/network/lakes/water-overview.jpg)).
   The massif's gullies do not join the plain's rivers. The meanders have one wavelength everywhere.
   - The first point is the missing top level, which this document adds.
   - The meanders need a wavelength set by discharge. Bend wavelength is roughly 10–14 river widths.
2. **The lowland still has diagonal facets** ([lowland](valley_lab/gallery/network/lowland/water-overview.jpg)). They are
   inherited from the source surface, and the floors do not hide them.
3. **The coast cuts go 172 m deep** ([coast](valley_lab/gallery/network/coast/water-overview.jpg)), and its ground view
   is snow on round hills ([ground](valley_lab/gallery/network/coast/water-ground.jpg)). The site is in the glacier zone
   (section 6). River floors are the wrong process there; fjords and troughs are the right one.
4. **The alpine valley has a zig-zag rock ribbon on its floor**
   ([ground](valley_lab/gallery/network/alpine/variable-ground.jpg), left of the river), and only a short hooked reach
   is wet ([overhead](valley_lab/gallery/network/alpine/variable-overhead.jpg)).
5. **The massif is still a fluted cone** ([lake district](valley_lab/gallery/network/lakes/water-overview.jpg)). The
   "fewer, larger valleys" target needs drainage that is joined up over tens of kilometres. A 49 km parent around an
   8 km test area cannot supply that; the top level must.

## 3. What was built

| File | Purpose |
| --- | --- |
| [tools/planet-solve/sample.mjs](tools/planet-solve/sample.mjs) | Samples the production terrain shader for height (mean of 4×4 sub-samples per cell), temperature in °C and humidity, on the `waterGraph.js` cube grid. |
| [tools/planet-solve/planetSolve.js](tools/planet-solve/planetSolve.js) | The solver. Pure JS, worker-safe. |
| [tools/planet-solve/run.mjs](tools/planet-solve/run.mjs) | Runs the solve, writes fields and maps. |
| [tools/planet-solve/compare.mjs](tools/planet-solve/compare.mjs) | The gate: main-river routes at two resolutions. |
| [tools/planet-solve/sites.mjs](tools/planet-solve/sites.mjs) | 60 km zooms around the lab sites, with the rivers that enter each 8.192 km test area. |

How it works, in plain terms:

1. **Rain and evaporation from the game's climate.** The game reports temperature as `normalised × 70 − 30` °C and
   humidity from 0 to 1, with desert at 0.35 and forest at 0.64.
   - Rainfall rises with humidity: 50 mm/yr in the driest places, about 300 mm at the desert threshold, about
     1,200 mm at the forest threshold, and 2,600 mm at most.
   - Potential evaporation rises with temperature: 55 mm per °C above −5 °C.
   - Runoff is what is left after evaporation, using the Budyko curve (Fu's form). That curve is the standard
     hydrology rule for how much rain becomes river water in a given climate. Deserts give almost nothing, even
     over huge catchments.
2. **Where water goes.** A priority flood from the sea finds every basin's spill level and gives every cell a
   downhill receiver, with no cycles.
3. **Lakes with a water balance.**
   - Every closed basin collects its inflow, upstream lakes first.
   - If inflow beats evaporation from the full lake surface, the lake overflows and the surplus continues
     downstream, so lake chains form naturally.
   - Otherwise the lake is terminal. Its level settles where evaporation equals inflow, and it becomes a dry salt pan
     if even one cell of water is too much. Dry ground inside a terminal basin drains into the lake, not toward the
     old spill point.
4. **Basins and rivers.**
   - Every land cell is tagged with the sea mouth or terminal lake it ends in.
   - Rivers are cells draining more than 25 km² (the top level's share). They are perennial above 0.25 m³/s and
     dry washes below. Strahler order is recorded.
   - Every river ends at the sea or in a lake. This is checked: 0 dead ends.
5. **Top-level erosion (optional, recommended).** This is stream-power incision on discharge, solved implicitly
   (Braun–Willett), with five knobs:

| Knob | Meaning | Effect, measured |
| --- | --- | --- |
| `channel` (km²) | Only the top level's own channels cut; the land between them is left to the finer levels | Without it, every 1 km cell erodes and the whole planet drops: median −229 m, worst −4.3 km. With 10 km², the median is −16 m and valleys go to about −350 m |
| `maxcut` (m) | The deepest the top level may cut | Protects the authored relief; 400 m used |
| `gorge` (0–1) | How readily a river leaving a lake cuts through the sill that holds it | 0 keeps 376 lakes (310 in chains); 1 keeps 182 and adds about 900 km of perennial river |
| `youth` (0–1) | Formerly glaciated (cold) land has had little time to join up its drainage, so its basins stay as lake districts, as in Finland or Canada | Keeps lakes in the cold belts while warm land joins up |
| `pluvial` | Erosion runs under a wetter (+humidity), 3 °C cooler past climate. Today's climate then decides which basins hold water | Deserts keep valley networks from wetter times (wadis) instead of thousands of closed pits. Inland drainage falls from 45% to 17% |

6. **Process scale.** `smooth` is a Gaussian low-pass in metres applied before routing, so the top level sees the
   same surface at any grid pitch. This mirrors Codex's 16 m hydraulic grid one level up.

Output per cell (float32/int32/u8 files):
- height and erosion displacement;
- discharge (m³/yr) and catchment;
- receiver, basin, river class (none, dry wash or perennial);
- water class (overflowing lake, terminal lake or dry pan).

There is also `lakes.json` (level, area, inflow and outflow in m³/s, terminal flag, exit cell), `summary.json` and
`sites.json`.

## 4. Results

Planet: 131 km radius, 143,170 km² of land, 1 km cells (6 × 206² = 254,616 cells).

| Setting | Lakes drawn: total (overflowing / terminal) | Lake area | Land draining inland | Perennial rivers | Dry washes | Lowering: median / 5th pct |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Raw terrain, no erosion | 1,088 (863 / 225) | 22,148 km² | 45.5% | 2,671 km | 2,520 km | — |
| Full erosion, K 2e-5, 1 Myr | 36 (14 / 22) | 460 km² | 19.6% | 6,151 km | 5,172 km | not recorded |
| Erosion K 1.2e-5 + youth 0.95 | 234 (175 / 59) | 3,288 km² | 26.3% | 8,859 km | 4,085 km | −229 / −981 m |
| Channels only (≥ 10 km²), cut cap 300 m | 489 (286 / —) | 7,152 km² | 44.8% | 6,705 km | 2,881 km | −14 / −231 m |
| **Reference: + pluvial +0.1, cap 400 m** | **334 (293 / 41), 213 pans** | **3,638 km²** | **16.9%** | **9,423 km** | **4,251 km** | **−16 / −352 m** |
| Reference + 1 km process scale | 115 (96 / 19), 80 pans | 1,866 km² | 9.9% | 9,680 km | 4,677 km | −7 / −361 m |

Maps (equirectangular, 1 km cells). Colour key:

| Colour | Meaning |
| --- | --- |
| Blue | Perennial rivers and overflowing lakes |
| Brown | Dry washes |
| Teal | Terminal lakes |
| Cream | Dry salt pans |
| White | Frozen land (below −4 °C) |
| Tan | Arid land |

- [Raw terrain](docs/planet_solve/1-raw-drainage.jpg): lakes everywhere, about 15% of the land.
- [Full erosion](docs/planet_solve/2-full-erosion.jpg): almost no lakes left.
- [**Reference drainage**](docs/planet_solve/3-reference-drainage.jpg) · [basins](docs/planet_solve/3-reference-basins.jpg)
  (inland basins tinted orange) · [runoff](docs/planet_solve/3-reference-runoff.jpg)
- [Reference with 1 km process scale](docs/planet_solve/4-smoothed-1km.jpg)
- Gorge knob: [0, lakes kept](docs/planet_solve/5-gorge-0.jpg) · [1, lakes drained through gorges](docs/planet_solve/5-gorge-1.jpg)

Rivers by Strahler order (reference): order 1 9,709 km, order 2 3,330 km, order 3 635 km. The largest basins are
10,483, 6,645, 6,081, 5,013 and 3,167 km², all draining to the sea.

What I see in the maps:
- The cold belts have dense networks with lake chains.
- The warm belt mixes river networks with salt pans and washes.
- The arid mid-latitudes are cut by dry valley networks rather than speckled with pits.

The equirectangular projection stretches the polar caps, and the cube-face seams show as hillshade arcs there.
That is rendering only; the solve has no seams.

## 5. Resolution gate (plan Phase 2)

Main rivers are those draining more than 100 km². The score is the share of one run's main-river length that lies
within 2 km of the other run's main rivers.

| Setting | 1 km → 0.5 km | 0.5 km → 1 km | Counting lakes as a match |
| --- | ---: | ---: | ---: |
| Raw terrain | 73% | 80% | — |
| Erosion + youth | 75% | 84% | 78.5% |
| Reference | 81% | 85% | 84% |
| **Reference + 1 km process scale** | **88%** | **92%** | **92%** |

- **The fine sampling is sound.** The 0.5 km grid's 2×2 means match the 1 km cells to 0.57 m on average.
- **Most remaining mismatch is lake decisions.** The 1 km run keeps 115 lakes and the 0.5 km run 187, because
  smaller pits survive the smoothing at 0.5 km. Route differences in steep, joined-up terrain are small.
- **Recommendation: declare the top level's scale and let everything below inherit it.** The cascade then never
  re-decides lakes or main rivers at a finer pitch; that is the "ownership by catchment size" rule. A world is
  defined by its top-level run, and the gate becomes a quality signal rather than a correctness requirement.
  - Codex's Phase 1a reached the same conclusion one level down.
  - If both directions must pass 90%, try a 1.5 km process scale, or decide lakes on the coarse grid and carry them
    to the fine one.

## 6. What the planet says about the lab sites

60 km around each site. The red square is the lab's 8.192 km test area. Rivers are drawn from cell to receiver,
with width by discharge. Temperature and humidity are the game's values at the site centre.

| Site | Temperature | Humidity | Top-level rivers entering the test area | Consequence for the local lab |
| --- | ---: | ---: | --- | --- |
| [Lake district](docs/planet_solve/site-lakes.jpg) | 27.3 °C | 0.64 | **6.3 m³/s (1,143 km²)**, plus three dry washes of 31–64 km² | Warm, moderately humid. Feed the 6.3 m³/s trunk in at its real entry point; it should be the biggest river in the test area |
| [Alpine massif](docs/planet_solve/site-alpine.jpg) | 10.4 °C | 0.37 | None | Semi-arid, near the desert threshold. Few perennial streams; washes, scree and sharp gullies. A wide green U-shaped valley with a river does not fit this climate unless it was glaciated in the past |
| [Lowland](docs/planet_solve/site-lowland.jpg) | −4.5 °C | 0.55 | 0.46 m³/s (31 km²) | Cold and frozen part of the year, likely recently deglaciated: lake district and drumlin country more than meander belts |
| [Steep coast](docs/planet_solve/site-coast.jpg) | −13.6 °C | 0.74 | 2.7 m³/s (56 km²) into the sea | Glacier zone (below the −10 °C threshold). The right look is fjords and troughs, not fluvial floors |
| [Plateau](docs/planet_solve/site-plateau.jpg) | 12.7 °C | 0.25 | A dry wash of 111 km² | Desert: canyons and dry washes, no water |

This is the biggest steer from this round. Two of the five test sites are being tuned for a process that the
planet's climate rules out there.

## 7. Cost

| Planet | Cells | Sampling (GPU) | Grid build | One drainage + water balance | 20 erosion steps (1 Myr) | Memory (Node, peak) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 131 km, 1 km cells | 254,616 | 38 s incl. shader compile | 0.17 s | 0.10–0.17 s | 2.5 s | 190 MB |
| 131 km, 0.5 km cells | 1,018,464 | — | 0.65 s | 0.5–0.6 s | 11 s | 390 MB |
| 500 km, 1 km cells (timing only, upsampled heights) | 3,706,776 | — | 3.2 s | 2.3 s | about 50 s (2.5 s/step) | 1.34 GB |

- **For the browser:** `buildGrid` keeps one small array per cell while building, and lakes hold JS arrays and Sets.
  Building the neighbour list in one pass, plus typed lake storage, should bring 500 km under about 400 MB.
- **What would be cached per planet:** about 20 MB of float32 fields at 500 km, or under 2 MB if only rivers, lakes
  and the displacement are kept as vectors and quantised arrays.

## 8. What is not done, and what to try next

Open, in order of value:
1. **Hand the top level to the local lab.**
   - Replace the 49 km parent runoff in `network_floor.py` with the top solve's inflows, using
     `sites.mjs`/`sites.json` entry points and discharge.
   - Rivers then enter and leave the 8 km test areas where the planet says, and the massif's gullies have a trunk
     to join.
2. **Apply the top-level displacement in the terrain shader.** This is cascade level A.
   - Today it is a 1 km field of valley cuts (median −16 m, down to −400 m).
   - Sample it bilinearly, or better, as distance to the river polyline with a valley cross-section, so valleys do
     not look like 1 km blocks.
3. **Glacial process for cold land.**
   - Troughs and fjords where it is below −10 °C, or was in a cold past (the `youth` zone).
   - Codex's `alpine_trough.py` is the local half of this.
4. **Reconcile with the game's water system.** `core/world/hydrology/waterGraph.js` (N = 512) has no evaporation, so
   every lake overflows. Its lakes would take their terminal or overflowing state and level from this solve, and
   `lakeCellRivers.js` its routes.
5. **Worker port and memory cut** (section 7).
6. **Owner decisions:**
   - arid lakes are implemented as terminal lakes plus dry salt pans (the plan asked the owner first; change it if
     wrong);
   - glacier-zone rivers are drawn as rivers today.

## 9. Prompt for Codex (next round)

````
Read PLANET_TOP_SOLVE.md first, then EROSION_RIVERS_REVIEW_AND_PLAN.md section 7 ("How to work") again.

Goal: connect the planet top solve (tools/planet-solve/) to the local lab, so each test area's rivers come from the
planet, and the local look matches each site's climate.

1. Inflow from the top level. Replace the 49 km parent runoff in network_floor.py and the oracle with the top
   solve's rivers: entry points, discharge, basin and whether the reach is perennial or a dry wash. Rivers must
   enter and leave the test area where sites.json says. Try at least three ways to bring a top-level river into the
   local domain:
   (a) a point source of discharge at the entry cell;
   (b) a prescribed corridor along the top-level route, with the local solve free inside it;
   (c) a boundary condition along the whole edge, taken from the top level's discharge field.
   For each, report whether the local trunk follows the top-level route within 2 km, and how the massif's gullies
   join it.
2. Per-site process by climate (PLANET_TOP_SOLVE.md section 6).
   - Coast at -13.6 C: fjord/trough.
   - Plateau and alpine: semi-arid, so washes, canyons and scree, with water only where the top level has
     perennial flow.
   - Lowland at -4.5 C: young post-glacial land with lakes.
   - Lake district: warm humid floodplain, whose 6.3 m3/s trunk is the main river.
   For each, try at least three looks and compare against docs/reference and the measured DEMs.
3. Meander wavelength from discharge (about 10-14 river widths, width from discharge), not one wavelength
   everywhere. Remove the zig-zag rock ribbon on the alpine floor and the lowland's diagonal facets; report what
   causes each.
4. Top-level displacement in the terrain shader, as cascade level A, behind a key switch in
   wizard_game/standalone.html with the current terrain as baseline. Try (a) bilinear 1 km displacement,
   (b) distance to the river polyline with a valley profile, (c) both. Report seams, cost per tile, and screenshots.

For every failure, state what was tried, the measurement that shows it failed, and the next thing to try. Keep the
exploration log. Do not commit without the owner's OK.
````

## 10. Reproduce

With `python3 server.py` running (sampling needs Chrome with WebGPU):

```sh
out=/tmp/planet
node tools/planet-solve/sample.mjs 206 $out 4          # 1 km; use 412 for 0.5 km
node tools/planet-solve/run.mjs $out 206 $out/ref --erode 20 --K 1.2e-5 --gorge 0.5 --youth 0.95 \
    --maxcut 400 --channel 10 --pluvial 0.1                 # the reference; add --smooth 1000 for the 1 km process scale
node tools/planet-solve/sites.mjs $out 206 $out/ref 60
node tools/planet-solve/run.mjs $out 412 $out/ref412 --erode 20 --K 1.2e-5 --gorge 0.5 --youth 0.95 \
    --maxcut 400 --channel 10 --pluvial 0.1                 # same settings at 0.5 km, for the gate
node tools/planet-solve/compare.mjs $out/ref 206 $out/ref412 412 131072 100 2
```

Each knob is a flag: `--K`, `--dt` (years per step), `--erode` (steps), `--gorge`, `--youth`, `--maxcut`,
`--channel` (km²), `--pluvial`, `--pluvialcool` (°C) and `--smooth` (m). Climate constants are in
`PLANET_SOLVE_DEFAULTS` in `planetSolve.js`.

## 11. Planet-to-valley teacher

[Climate and terrain gallery](http://localhost:8000/valley_lab/cascade.html) · [Live comparison](http://localhost:8000/wizard_game/standalone.html) · [Isolated GPU timing and cube-node checks](valley_lab/gallery/cascade/shader-audit.json)

### Pass actual upstream discharge and geometry down the cascade

The handoff exports directed crossings in the fine sampler's east/south projection. It clips each global edge at the actual boundary and retains the basin, water class, discharge and downstream node. The 16.384 km warm domain gets 5.88 m³/s on its western boundary. The corresponding incoming edge on the older central 8.192 km crop carries 6.28 m³/s. The route gains runoff between those crossings. The local source uses the planet's precipitation and evaporation formula from the fine climate samples.

Point inflows inject river discharge at the fine entry cell. Distributed boundary flux apportions every entering coarse edge along its corresponding stretch of fine boundary. A third control pins a low-cost path between the two global ports and lets terrain outside that path drain into it. Its search penalizes crossings above surrounding ground and uphill moves. The basin hierarchy chooses the major trunk, and additional fine reaches still follow the local routing. The exported top-level heights are hundreds of metres below the retained land at some ports. The handoff uses the parent topology and lets the fine terrain set the local grade.

| Site | Planet route within 2 km, point / edge / corridor | Corridor outlet offset |
| --- | ---: | ---: |
| Lake district | 10% / 10% / 100% | 8 m |
| Coast | 19% / 19% / 100% | 1,263 m, at the sampled sea |
| Dry massif | 100% / 100% / 100% | 2 m |
| Arid plateau | 18% / 18% / 100% | 4 m |
| Cold lowland | 98% / 98% / 100% | 2 m |

At the warm site the unrestricted traces return to the western edge with an outlet error of 16.4 km. The warm corridor averages 42 m from the directed planet line. Its east port carries 6.71 m³/s in the fine solve and 8.10 m³/s on the crossing parent edge, so the handoff still misses some of the upstream flux. On the dry massif the short coarse segment makes the 2 km score uninformative by itself. The point and edge variants miss the intended terminal by 7.4 km. The pinned route reaches the top solve's terminal lake cell, whose footprint has no counterpart in the authored fine lake data. The dry terrain trial retains the authored water and ends the wash locally. That discrepancy remains visible in the terminal counts.

### Climate controls and visual results

- **Lake district.** The broad alluvial fit, a 1.2 Myr bedrock-evolution run and a later wall-retreat and fan treatment all use the same upstream trunk. The bedrock control creates some real headwater capture, which the gallery metrics count separately from wet channels. Its upper surface still reads as one domed massif. Widening the captured gullies makes a few openings clearer from the ground and can shift contributing areas away from the trunk. The rendering still lacks the breadth and relief variation of the owner’s floodplain concept. The river model uses an estimated width from annual discharge, adjustments for confinement and rock, and local wavelength between 10 and 14 widths. The wider unconfined reaches still produce recognizably repeated bends. [Lake district trials](http://localhost:8000/valley_lab/cascade.html?site=lakes) · [Width and meander measurements, USGS](https://www.usgs.gov/publications/river-meanders-and-channel-size)
- **Coast.** A shallow abrasion control adds 0.12 km² of new connected seawater. The stronger U-profile adds 2.20 km² and extends about 3.8 km inland from the sampled sea connection. The hanging-valley trial adds shallow tributary cuts while maintaining that inlet. The initial walls had sawtooth bands because elevations and wall widths switched at the nearest route vertex. Interpolating cross-sections along a continuous segment and smoothing the cut over 28 m removes the prominent band on the right shore. This is a geometric glacial candidate. The deepest cut is 628 m, and the smooth shoulders and deep incision still need calibration against a real fjord. The independent control is the Copernicus N62 E007 elevation tile at Geirangerfjord, sampled at 32 m with the same material renderer. [Coast trials](http://localhost:8000/valley_lab/cascade.html?site=coast) · [Glacial valley cross-section model](https://doi.org/10.1130/0016-7606%281992%29104%3C1364%3ANMOTDO%3E2.3.CO%3B2)
- **Dry massif and plateau.** The wash, scree and episodic incision controls keep the new channels dry at both sites. The plateau uses a separate dated base-level drop for the bench control. The canyon and badlands profiles still read as isolated narrow trenches or rock bands in several views. The earlier wet Alpine fit remains a useful geometry control. Smoothing its wall foot reduces the serration while the inherited pale rock ribbon remains apparent. [Dry massif](http://localhost:8000/valley_lab/cascade.html?site=alpine) · [Plateau](http://localhost:8000/valley_lab/cascade.html?site=plateau) · [Wet trough control](valley_lab/gallery/cascade/alpine-bank/variable-ground.jpg)
- **Cold lowland.** Isotropic scour, directional smoothing and outwash preserve the authored lakes. Using the unfiltered land avoids importing the earlier SPACE surface's prominent facets. The new geometry still has straight channel segments and raster-scale water interruptions. The three controls remain visually close to one another. [Cold lowland trials](http://localhost:8000/valley_lab/cascade.html?site=lowland)

An additional bend migration control uses local curvature, bank asymmetry and an exponential upstream response. On an 896 m section of the warm trunk, the width-scaled formula has four bends with a median half-wavelength of 144 m. The short-response migration makes ten bends at 64 m and reads as a zigzag. Broader curvature support and a longer response recover four bends with more varied spacing, but grid-aligned corners are still apparent where the trunk changes bearing. [Measured bends](valley_lab/gallery/cascade/lakes/bend-audit.json) · [Rejected short-response image](valley_lab/gallery/cascade/lakes/migration-short-detail.jpg) · [Bend migration model](https://www.cambridge.org/core/journals/journal-of-fluid-mechanics/article/abs/bend-theory-of-river-meanders-part-1-linear-development/EAE7F1CD6803CC4F4F61148CB4FE96B3)

The four-millennium bedrock trials use a different experimental process from the verified 500-year Phase 1a bake. The style gallery still needs a local overlap check and visual sign-off before its terrain becomes training data.

### Live height lookup

**Alt+Shift+B** (Shift+B before the grass took it) in the standalone game cycles the current terrain, coarse displacement, river profile, and their blend. Each mode reloads the same world so caches and geometry initialize for one terrain definition. The profile is baked as distance to directed river segments before upload. The shader interpolates the resulting ~500 m atlas and takes its directional derivatives. Caps and shore protection keep the demo atlas out of the authored lake grading path. The preview uses 0.89 MiB compressed and 3.90 MiB resident for both fields on the 131 km world.

4,972 shared cube-border node comparisons give a maximum height difference of 0 m. This checks the shared atlas values. Local teacher windows still need a separate overlap check. Median GPU timings for the isolated 128² height evaluation were 0.0057 ms for the baseline, 0.0093 ms for coarse displacement, 0.0094 ms for the river profile and 0.0112 ms for the combination. The live combined capture took 78 s to settle at its camera, compared with 32 s for baseline, and had lower exact initial residency. The in-game blend creates visible cuts where the existing runtime rivers do not align with the experimental guides. Keep it as an opt-in comparison. [Matched camera baseline and blend](valley_lab/gallery/cascade/game/mode-0.jpg) · [Blend screenshot](valley_lab/gallery/cascade/game/mode-3.jpg) · [GPU audit](valley_lab/gallery/cascade/shader-audit.json)

### Reproduce

```sh
node tools/planet-solve/handoff.mjs PLANET_SAMPLES PLANET_RUN VALLEY_SAMPLES HANDOFF
oracle_python=/private/tmp/spherecraft-oracle-env/bin/python
"$oracle_python" -B tools/valley-lab/oracle/planet_cascade.py VALLEY_SAMPLES/lakes.f32 HANDOFF/lakes.json LAKE_RUN \
    --archive PRIOR_LAKE_BAKE --years 1200000 --step 4000
node tools/valley-lab/oracle/render.mjs LAKE_RUN LAKE_FRAMES proto archive alluvial bedrock fans
node tools/planet-solve/cutAtlas.mjs PLANET_SAMPLES PLANET_RUN valley_lab/gallery/cascade
node tools/planet-solve/cutBench.mjs valley_lab/gallery/cascade/shader-audit.json
```

The displayed precipitation and runoff use the pluvial +0.1 planet run described above. The fine climate trials outside the warm and coastal sites used 360,000 years and 4,500-year exploratory steps where land was evolved. The Geirangerfjord crop uses Copernicus DSM N62 E007 at 62.106° N, 7.176° E, UTM 32N. The input SHA-256 and projection are stored with that comparison's data.
